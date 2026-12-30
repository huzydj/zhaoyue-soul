import { isDeepStrictEqual } from 'node:util';
import { isHistoryMetadata, localHistoryPrefix, localRequestText, SOURCE_QQ as qq } from '@zhaoyue-soul/shared/channel-hints';
import { importDshPackage } from './hostdeps.mjs';
const pi = await importDshPackage('dsh-llm-pi-ai');

const sol = 'gpt-6.2-sol';

function channel(message, owner) {
  const s = message.source;
  if (s?.kind === qq && /^private:\d+$/.test(owner) && s.chatType === 'private' && s.channelId === owner &&
      'private:' + s.userId === owner && Array.isArray(s.speakers) && s.speakers.length === 1 &&
      'private:' + s.speakers[0]?.userId === owner) return qq;
  if (localHistoryPrefix(s?.kind) && s.rpcId && s.rpcId === message.id) return s.kind;
}

// Only use an actual owner input in this turn. A reconciled snapshot, tool
// continuation or old question in a shared session cannot start a new channel.
export function stableQuestions(messages, session, turn, owner) {
  let kind, found;
  const current = new Set();
  for (let i = session.seq - 1; i >= 0; i--) {
    const event = session.eventAt(i);
    if (event.type === 'turn/start') {
      found = event.data.turn === turn;
      break;
    }
    if (event.type !== 'user/message' || isHistoryMetadata(event.data.source)) continue;
    const source = channel(event.data, owner);
    if (!source || (kind && kind !== source)) return;
    kind = source;
    current.add(event.data.id);
  }
  if (!found || !kind) return;
  const users = messages.filter(m => m.role === 'user');
  const questions = [];
  // The host can reuse the last snapshot for several turns. In that case
  // even the two newest questions may follow a block that will disappear.
  const mutable = Math.min(...['runtime-context', 'time-context'].map(name => {
    const i = users.findLastIndex(m => m.source?.kind === name);
    return i < 0 ? users.length : i;
  }));
  let sawCurrent = false;
  let cursor = session.seq;
  for (let i = users.length - 1; i >= 0; i--) {
    const m = users[i];
    if (isHistoryMetadata(m.source)) continue;
    if (channel(m, owner) !== kind) break;
    if (current.has(m.id)) sawCurrent = true;
    const block = m.content[0];
    if (m.content.length !== 1 || block?.type !== 'text' || !block.text) {
      if (kind !== qq) break;
      continue;
    }
    // The first request now has the same short label as a replay. Check the
    // corresponding durable input, including its body, before using either.
    if (kind !== qq) {
      if (!block.text.startsWith(localHistoryPrefix(kind))) break;
      let original;
      while (cursor > 0) {
        const event = session.eventAt(--cursor);
        if (event.type === 'user/message' && event.data.id === m.id) { original = event.data; break; }
      }
      if (!original || !isDeepStrictEqual(original.source, m.source) || localRequestText(original) !== block.text) return;
    }
    if (questions.length === 2 && i >= mutable) continue;
    questions.push({ index: i, text: block.text });
    if (questions.length >= 2 && i < mutable) break;
  }
  if (sawCurrent && questions.length) return { kind, count: users.length, questions };
}

// An old time or runtime hint can move behind both recent questions.
// Use a spare SIWC write slot at the start of the same uninterrupted QQ run.
export function siwcQuestions(messages, session, turn, owner) {
  const plan = stableQuestions(messages, session, turn, owner);
  if (plan?.kind !== qq || plan.questions.length !== 2) return plan;
  const users = messages.filter(m => m.role === 'user');
  let oldest;
  for (let i = plan.questions.at(-1).index - 1; i >= 0; i--) {
    const m = users[i];
    if (isHistoryMetadata(m.source)) continue;
    if (channel(m, owner) !== qq) break;
    const block = m.content[0];
    if (m.content.length === 1 && block?.type === 'text' && block.text)
      oldest = { index: i, text: block.text };
  }
  if (oldest) plan.questions.push(oldest);
  return plan;
}

// The SDK builds new input_text objects. Verify the final user sequence before
// annotating a copy. Never match by text alone or modify DSH's stored messages.
export function withBreakpoints(body, plan) {
  if (!plan || body?.model !== sol || !body.prompt_cache_key || !Array.isArray(body.input) ||
      body.prompt_cache_options || body.prompt_cache_retention || body.previous_response_id) return body;
  const positions = [];
  for (const [index, item] of body.input.entries()) {
    if (item?.role === 'user') positions.push(index);
    if (Array.isArray(item?.content) && item.content.some(b => b?.prompt_cache_breakpoint)) return body;
  }
  if (positions.length !== plan.count) return body;
  const input = body.input.slice();
  for (const {index, text} of plan.questions) {
    const pos = positions[index];
    const item = input[pos];
    if (!Array.isArray(item?.content) || item.content.length !== 1 ||
        item.content[0]?.type !== 'input_text' || item.content[0].text !== text) return body;
    // The last user message already gets an implicit write unless followed
    // by a tool result. No need to write the exact same boundary twice.
    if (index === positions.length - 1 && !input.slice(pos + 1).some(m => m?.type === 'function_call_output')) continue;
    input[pos] = { ...item, content: [{ ...item.content[0], prompt_cache_breakpoint: { mode: 'explicit' } }] };
  }
  return { ...body, input };
}

function scopedModels(models, plan) {
  return new Proxy(models, {
    get(target, prop) {
      if (prop !== 'streamSimple') return Reflect.get(target, prop);
      return (model, context, opts) => {
        if (model.api !== 'openai-responses' || model.id !== sol || model.provider !== 'openai' ||
            !/^https:\/\/api\.openai\.com\/v1\/?$/.test(model.baseUrl) || opts?.onPayload ||
            opts?.cacheRetention === 'none') return target.streamSimple(model, context, opts);
        return target.streamSimple(model, context, { ...opts, onPayload: body => withBreakpoints(body, plan) });
      };
    },
  });
}

function registration(llm) {
  if (process.env.FISH_SOL_CACHE_BREAKPOINTS === '0' || typeof llm.registration !== 'function' ||
      typeof llm.streamWithRegistration !== 'function' || typeof pi.PiAiAdapter !== 'function') return;
  const entry = llm.registration('openai');
  const adapter = entry?.adapter;
  if (adapter instanceof pi.PiAiAdapter && typeof adapter.streamWithSnapshot === 'function' &&
      typeof adapter.current === 'function') return entry;
}

export function solCacheAvailable(llm) {
  try { return Boolean(registration(llm)); } catch { return false; }
}

// The DSH adapter doesn't expose pi-ai's onPayload. Scope the two receivers to
// this one preparation. Keep DSH's original adapter identity at dispatch for
// replay-state filtering, and the exact snapshot captured by prepareCall.
export function prepareOwnerCall(llm, args, policy) {
  const [config] = args;
  const solEntry = config.provider === 'openai' && config.model === sol && registration(llm);
  const entry = policy.vision?.entry ?? solEntry;
  if (!entry) return llm.prepareCall(...args);
  const adapter = entry.adapter;
  const receiver = Object.create(adapter, {
    current: { value: () => adapter.current() },
    streamWithSnapshot: { value: (options, snapshot) => {
      const plan = policy.plan;
      const models = plan && snapshot.models?.streamSimple ? scopedModels(snapshot.models, plan) : snapshot.models;
      if (policy.vision) return policy.vision.stream(options, snapshot, models);
      return adapter.streamWithSnapshot(options, models === snapshot.models ? snapshot : { ...snapshot, models });
    } },
  });
  const scoped = Object.create(llm, {
    registration: { value: () => ({ ...entry, adapter: receiver }) },
    streamWithRegistration: { value: (options, prepared) =>
      llm.streamWithRegistration(options, { ...prepared, registration: entry }) },
  });
  policy.supported = !!solEntry;
  return llm.prepareCall.call(scoped, ...args);
}
