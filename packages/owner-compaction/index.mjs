import { isDeepStrictEqual } from 'node:util';
import { isHistoryMetadata, OWNER_WEB_CHANNEL_ID, SOURCE_DESKTOP_PET, SOURCE_QQ, SOURCE_ROOM_VOICE } from '@zhaoyue-soul/shared/channel-hints';
import { importDshPackage } from '@zhaoyue-soul/shared/hostdeps';
import { INBOX_DOC_TOOL, qqDocument } from '@zhaoyue-soul/shared/qq-document';
import {
  activeOwnerAnchor, beginModelCall, conversationDefaults, delegatedAgent, independentOwnerAgent, isOwnerAnchorRow,
  mayFallback, ownerTurn, onLoopRequest,
  projectCompanionSearch, qqTimingFor, readConversation, readOwnerBrain, siwcChoice, siwcSummaryAvailable, subscriptionBase,
  solCacheAvailable, stableQuestions, streamOwnerSummary, useFocusedHistory,
} from '@zhaoyue-soul/core/compaction';
import { compactionBudget } from '@zhaoyue-soul/core/conversation';
import { idleWindow, projectHistory, projectDeliveryReceipts } from './history.mjs';
import { liveHistory, retireQqDrafts } from './live-history.mjs';
import { documentHistory, summaryMessages } from './document-history.mjs';
export { reconcileRuntimeHistory } from './live-history.mjs';

const [{ BasicCompactionEngine }, { BlockAssembler, LlmError, contentHasImage, freezeMessage }, {
  PRUNE_MARKER, codePointLength, resolveConfig: resolvePruneConfig,
}] = await Promise.all([
  importDshPackage('dsh-compaction-basic'),
  importDshPackage('dsh-llm'),
  importDshPackage('dsh-compaction-tool-result-pruner'),
]);

export const name = 'dsh-owner-chat-compaction';
export const inject = ['fishSoulGateway', 'llm', 'tokenMeter', 'sessions'];

const settings = (gateway) => readConversation(gateway?.getConfig?.());
const pruneTriggerTokens = 16_000;
const oversizedResultChars = 4_000;
const defaultKeepRecentTurns = 1;
const emergencyThresholdRatio = conversationDefaults.emergencyPercent / 100;
const { retainTokens, summaryTokens: maxTokens } = conversationDefaults;

function checkWindow({ size, reply }, used) {
  if (used + reply > size)
    throw new LlmError(`主会话预计输入 ${used} token，预留回复 ${reply}，超过上下文上限 ${size}。请缩短输入、手动 /compact 或调整上限。`, 'OWNER_CONTEXT_LIMIT');
}

// DSH measures the durable surface (including tools and its provider usage
// baseline). A temporary visual message may be added after that measurement.
function extraInput(scope, request, messages) {
  if (request.messages === messages) return 0;
  const original = new Map(request.messages.map(m => [m.id, m]));
  let extra = 0;
  for (const message of messages) {
    const before = original.get(message.id);
    if (message === before) continue;
    extra += Math.max(0, scope.tokenMeter.estimateMessage(message) -
      (before ? scope.tokenMeter.estimateMessage(before) : 0));
  }
  return extra;
}
export function ownerRequestBudget(config, gateway, previousLimit, catalogDefault) {
  if (config.provider === 'chatgpt-siwc') {
    const { maxTokens, temperature, stop, ...supported } = config;
    return supported;
  }
  const cap = Number.isSafeInteger(catalogDefault) && catalogDefault > 0 ? catalogDefault : undefined;
  if (config.maxTokens !== undefined && config.maxTokens !== cap && config.maxTokens !== previousLimit) return config;
  return { ...config, maxTokens: settings(gateway).replyTokens };
}
const retryDelay = 5 * 60_000;
const idleSummaryTimeout = 5 * 60_000;

export const COMPANION_COMPACTION_INSTRUCTION = `请把上面的长期陪伴聊天整理成一份聊天交接记录，让接下来和主人说话时能接得自然，也记得该记住的事。
按以下顺序保留所有标题和要点，空节写“（无）”。通常控制在 600 至 1200 个汉字，约定、纠错和关键限定较多时可以超出。合并重复事实，不逐轮复述，不抄录模型切换、运行状态、工具流水或图片引用清单。

## 当前在聊与情绪氛围
- 记下正在聊的话题、情绪基调，以及影响接下来互动的关系细节。

## 约定、提醒与具体日期
- 保留所有尚未兑现的约定、定时提醒、明确日期和时间点，以及能核对的原话依据。

## 对方近期状态、偏好与纠错
- 记下主人的近期状态、称呼、新近偏好，以及主人明确纠正过的事实。新事实覆盖旧事实，丢弃已取消的旧待办。

## 进行中的事务与关键信息
- 如有正在帮主人查或做的事，保留关键结论、链接、路径或待确认项。没有就写“（无）”。

## 接下来自然接续点
- 写下顺着最近话题可以自然接着聊的内容，避免重新追问已经说清的事。

用简洁自然的中文要点书写，保留准确的人名、称呼、日期和原话承诺。只输出交接记录，严禁提及“压缩”或“总结指令”，严禁调用任何工具。
只把用户确认过的事或可核对记录写成经历，保留明确纠错。
主人纠正过你时，保留原判断、被否定的误读、修正后的意思和仍有效的限定。区分转述、玩笑和确认。不要把你的推测、思考或未发送草稿当作主人说过的话。
若前文已有 <compacted-summary> 旧检查点，只保留仍有效的事实与约定，合并新进展，淘汰已过期或已取消的条目。`;

// DSH builds the summary from durable events. Live chat may have shortened
// time hints, dropped notices or projected images in the outbound copy only.
// Filtering invalidates positional matching. Never match ambiguous IDs.
const projected = new WeakMap();
function uniqueMessages(messages) {
  const byId = new Map();
  for (const m of messages) if (m.id) byId.set(m.id, byId.has(m.id) ? null : m);
  return byId;
}

function rememberProjection(session, original, sent, window) {
  const changes = new Map();
  if (original !== sent) {
    const outbound = uniqueMessages(sent);
    for (const [id, message] of uniqueMessages(original)) {
      const replacement = outbound.get(id);
      if (!message || replacement === null || replacement === message) continue;
      if (!replacement && message.source?.kind !== 'model-selection') continue;
      changes.set(id, { original: message, sent: replacement });
    }
  }
  projected.set(session, { changes, window });
}

// DSH builds recent quotations from unprojected events, after summarize()
// returns. Only unrelated sessions without QQ documents may use that path.
function containsInboxDocument(session, start, end) {
  const nodes = session.surface.nodes;
  const last = nodes.indexOf(end);
  for (let i = nodes.indexOf(start); i >= 0 && i <= last; i++) {
    const { type, data } = session.eventAt(nodes[i]);
    if (type === 'user/message' && qqDocument(data.source)) return true;
    if (type === 'assistant/message' &&
        data.message.content.some(b => b.type === 'tool-call' && b.name === INBOX_DOC_TOOL)) return true;
  }
  return false;
}

function summaryPrefix(session, messages, prefs, focused) {
  const changes = projected.get(session)?.changes;
  if (!changes) {
    // On resume there is no prepared call to reuse. Rebuild from the real
    // turn boundary so old attachment bytes do not re-enter the summary.
    for (let seq = session.seq - 1; seq >= 0; seq--) {
      const event = session.eventAt(seq);
      if (event?.type === 'turn/start') {
        // The previous route describes the history representation only.
        // Choosing or authorizing the summary route is a separate check.
        const liveWindow = session.requestHeader?.()?.config?.provider === subscription;
        return projectHistory(messages, session, event.data.turn, prefs, { focused, liveWindow });
      }
    }
    return messages;
  }
  messages = projectDeliveryReceipts(messages, session);
  const unique = uniqueMessages(messages);
  return messages.map(message => {
    const entry = changes.get(message.id);
    return entry && unique.get(message.id) && isDeepStrictEqual(entry.original, message) ? entry.sent : message;
  }).filter(Boolean);
}

const subscription = 'chatgpt-siwc';
const astra = /(?:^|[^a-z0-9])astra(?:$|[^a-z0-9])/i;
const deferred = () => new LlmError('主人摘要暂缓，已保留原对话。', 'SUMMARY_DEFERRED');
function apiModel(choice) {
  if (!choice?.provider || !choice.model || choice.provider === subscription ||
      choice.provider === 'antigravity-acp' || astra.test(choice.model)) return;
  const { provider, model, reasoningEffort } = choice;
  return { provider, model, ...(reasoningEffort ? { reasoningEffort } : {}) };
}

// A stale owner row must still use the guarded summary path. Otherwise the
// native engine could submit it as an unrelated chat on the ordinary API.
function ownerRow(gateway, agent) {
  if (delegatedAgent(agent)) return;
  const row = gateway?.chatForSession?.(agent.id);
  if (row && (row.channel_id === OWNER_WEB_CHANNEL_ID || gateway.isMasterChannel(row.channel_id))) return row;
}

function anchorAvailable(gateway, row) {
  return row && !gateway.isPaused?.(row.channel_id) &&
    (row.channel_id === OWNER_WEB_CHANNEL_ID || !gateway.masterQq || gateway.qqConfig?.().enabled === true);
}

// Pin the activation that received the turn, including an unbound start.
// A cold hub has no such pin. Only a gateway-stamped admission can tie
// the completed exchange to this activation after a restart.
const ownerTurns = new WeakMap();
function idleSubscriptionInput(session, row) {
  const turn = ownerTurns.get(session);
  if (turn) return turn.id === row.id && !turn.restricted;
  if (row.channel_id !== OWNER_WEB_CHANNEL_ID) return true;
  for (let seq = session.seq - 1; seq >= 0; --seq) {
    const event = session.eventAt(seq);
    if (event.type === 'turn/start' || event.type === 'compaction/summary') break;
    if (event.type !== 'user/message') continue;
    const source = event.data.source;
    if (isHistoryMetadata(source)) continue;
    return source?.kind === SOURCE_QQ && source.chatBindingId === row.id;
  }
  return false;
}

function summaryModels(gateway, channel, subscriptionRoute, source) {
  const selected = gateway.chatModelFor(channel, { hostDefault: true });
  if (!subscriptionRoute) return { api: selected == null ? source : apiModel(selected) };
  // Only an explicit selection, the actual DSH default or a configured fallback
  // may select an owner subscription. The last request header is not a grant.
  const fallback = apiModel(readOwnerBrain(gateway.getConfig()).fallbackApi);
  const api = apiModel(selected);
  const anchor = subscriptionBase(api, fallback);
  return { api: anchor ? fallback ?? api : api ?? fallback, anchor };
}

function summaryRoute(gateway, agent, signal, native) {
  const row = ownerRow(gateway, agent);
  const header = agent.session.requestHeader()?.config;
  // Standalone engine users have no Fish Soul binding or subscription rights.
  if (!gateway?.chatForSession) {
    const api = apiModel(header?.provider && header.model ? header : agent.options);
    if (!api) throw deferred();
    return { api, validate: () => !signal.aborted };
  }
  const { session } = agent;
  if (!isOwnerAnchorRow(gateway, row) || !independentOwnerAgent(agent)) throw deferred();
  const { id, channel_id: channel } = row;
  const route = readOwnerBrain(gateway.getConfig()).route;
  const open = hasOpenTurn(session);
  if ((!native && route === 'acp') || (open && ownerTurn(gateway, signal).route !== route)) {
    throw deferred();
  }
  const source = apiModel(header) ?? apiModel(agent.options);
  const selection = () => summaryModels(gateway, channel, route === 'siwc', source);
  const models = selection();
  const { api, anchor } = models;
  const turn = ownerTurns.get(session);
  if ((turn && turn.id !== id) || (anchor && !open && !idleSubscriptionInput(session, row))) throw deferred();
  const validate = () => !signal.aborted && !gateway.stopped && agent.session === session &&
    independentOwnerAgent(agent) && ownerTurns.get(session) === turn &&
    readOwnerBrain(gateway.getConfig()).route === route &&
    ownerBinding(gateway, agent.id, id)?.channel_id === channel && anchorAvailable(gateway, row) &&
    isDeepStrictEqual(models, selection());
  if (!validate()) throw deferred();
  // Stale headers (especially one left by an earlier SIWC turn while Neon
  // is active) do not select or authorize a subscription.
  return { api, validate, route, ...(anchor ? { choice: { provider: subscription, ...siwcChoice(anchor) } } : {}) };
}

// DSH holds the session's compaction lock until summarize() settles. Some
// adapters only notice abort on their next chunk. Drop that late result,
// and let DSH close the transaction before waiting for the network.
async function streamSummary(stream, idleSignal) {
  if (!idleSignal) return collectSummary(stream);
  const stopped = Promise.withResolvers();
  const cancel = () => stopped.reject(new LlmError(idleSignal.reason?.name === 'TimeoutError'
    ? '空闲摘要超时。' : '空闲摘要已取消。', 'SUMMARY_DEFERRED'));
  if (idleSignal.aborted) { cancel(); return stopped.promise; }
  idleSignal.addEventListener('abort', cancel, { once: true });
  try {
    return await Promise.race([collectSummary(stream, idleSignal), stopped.promise]);
  } finally {
    idleSignal.removeEventListener('abort', cancel);
  }
}

async function collectSummary(stream, idleSignal) {
  const assembler = new BlockAssembler();
  let finished = false;
  for await (const chunk of stream) {
    idleSignal?.throwIfAborted();
    assembler.push(chunk);
    if (chunk.type === 'finish') finished = true;
  }
  const finish = assembler.finish;
  if (finish.kind === 'error') {
    throw new LlmError(finish.failure.message, finish.failure.code, finish.failure);
  }
  return { assembler, finished };
}

export class CompanionCompactionEngine extends BasicCompactionEngine {
  // In 0.4 the native manual command has no retention argument. Pin the
  // already priced, whole-turn boundary for this one maintenance operation.
  idleWindows = new WeakMap();

  async compactIdle(agent, signal, window) {
    if (this.idleWindows.has(agent)) return null;
    this.idleWindows.set(agent, window);
    try {
      return await super.compactNow(agent, signal);
    } finally {
      this.idleWindows.delete(agent);
    }
  }

  // The attempt may be a fallback with a different window. Reuse the
  // native guarded pressure transaction, pricing against the prepared route
  // instead of the previous header or a second, possibly stale, lookup.
  async compactPrepared(agent, signal, header, prefs, { size, threshold, reply }, incoming, before) {
    // Oversized past turns can exceed the entire tail budget. Let native
    // selection reach the latest answer when the next request would fail.
    // compactRange always protects the unfinished turn.
    const urgent = before + incoming + reply > size;
    const target = Math.max(1, (urgent ? size - reply : threshold) - incoming);
    const headroomTokens = size - target;
    const config = { ...this.config, headroomTokens, thresholdRatio: prefs.emergencyPercent / 100,
      minSummaryTokens: Math.min(this.config.minSummaryTokens, Math.floor(headroomTokens / 2)),
      retainTokens: urgent ? 0 : Math.min(prefs.retainTokens, Math.floor(target / 2)) };
    const ctx = { tokenMeter: this.ctx.tokenMeter, logger: this.ctx.logger,
      llm: { resolveModelInfo: () => ({ context: { contextWindow: size } }) } };
    const scoped = Object.create(this, {
      config: { value: config }, ctx: { value: ctx },
      compactPressure: { value: BasicCompactionEngine.prototype.compactPressure },
      compactRange: { value: this.compactRange.bind(this) },
    });
    return super.compactStepPressure.call(scoped, agent, header, signal);
  }

  // On DSH 0.4 compactRange is the common transaction entry for manual,
  // pressure and overflow summaries. Narrow the span only. The native
  // engine still owns locking, tool pairing, cancellation and durability.
  async compactRange(start, end, agent, options, signal) {
    const gateway = this.ctx.get('fishSoulGateway');
    const owner = ownerRow(gateway, agent);
    const idle = options.owner === null && this.idleWindows.get(agent);
    if (idle && !owner) throw deferred();
    if (options.quoteTokens && (owner || containsInboxDocument(agent.session, start, end))) {
      options = { ...options, quoteTokens: 0 };
    }
    if (owner) {
      const session = agent.session;
      const nodes = session.surface.nodes;
      if (idle) {
        const through = nodes.indexOf(idle.through);
        if (session.surface.replaceGeneration !== idle.generation || through < nodes.indexOf(start)) return null;
        if (through < nodes.indexOf(end)) end = idle.through;
      }
      // A clock or tool result can follow the question. Keep the whole
      // unfinished turn even when more than one step has already run.
      const boundary = openTurnStart(session);
      if (boundary !== undefined) {
        const current = nodes.findIndex(seq => seq > boundary &&
          ['user/message', 'assistant/message'].includes(session.eventAt(seq).type));
        if (current !== -1 && current <= nodes.indexOf(end)) {
          if (current <= nodes.indexOf(start)) throw deferred();
          end = nodes[current - 1];
        }
      }
    }
    return super.compactRange(start, end, agent, options, signal);
  }

  async summarize(input, agent, signal = new AbortController().signal, native = false) {
    const gateway = this.ctx.get?.('fishSoulGateway');
    // An interim receipt is suitable for a live question, never a permanent summary.
    const pending = gateway?.delivery?.pendingDelivery?.(agent.session);
    if (pending && input.messages.some(m => pending.has(m.id))) throw deferred();
    const { api, validate, choice, route } = summaryRoute(gateway, agent, signal, native);
    const idle = this.idleWindows?.get(agent);
    const prefs = idle?.prefs ?? settings(gateway);
    const focused = useFocusedHistory(prefs, choice ?? api);
    const instruction = focused
      ? COMPANION_COMPACTION_INSTRUCTION + '\n遇到容易听反的限定、否定或指代，按需在对应条目中摘录一至三句简短原话，标明说话人、时间和所指。只摘录确实出现的文字，保留仍成立的条件，旧说法已被纠正时标明已作废。不要重复展开无关往事，不摘录密钥或私人号码。'
      : COMPANION_COMPACTION_INSTRUCTION;
    const request = {
      messages: [...summaryMessages(summaryPrefix(agent.session, input.messages, prefs, focused)), freezeMessage({
        role: 'user',
        content: [{ type: 'text', text: instruction }],
      })],
      toolHistory: agent.session.toolHistory(),
      ...(input.tools === undefined ? {} : { tools: [...input.tools] }),
      sessionId: agent.session.id,
      purpose: 'compaction',
      signal,
    };
    let options, result;
    if (choice) {
      options = { ...request, ...choice };
      try {
        result = await streamSummary(streamOwnerSummary({ gateway, agent, options, validate }), idle && signal);
      } catch (error) {
        // Idle maintenance and /compact own no open turn. They must never
        // silently incur an API charge when the subscription is unavailable.
        const failure = error?.failure ?? error;
        if (!validate() || (!mayFallback(failure) && failure?.code !== 'CONTEXT_WINDOW_EXCEEDED')) throw error;
        if (!hasOpenTurn(agent.session)) throw deferred();
      }
    }
    if (!result) {
      if (!api || !validate()) throw deferred();
      options = { ...request, ...api, maxTokens: Math.min(this.config.maxTokens, prefs.summaryTokens) };
      const complete = beginModelCall(gateway?.db, 'summary', {
        ...api, route: 'api', tier: choice ? 'fallback' : 'primary',
        cause: choice ? 'summary' : route === 'acp' ? 'manual' : undefined,
      });
      try {
        result = await streamSummary(this.ctx.llm.stream(options), idle && signal);
      } finally {
        const kind = result?.assembler.finish.kind;
        complete?.(signal.aborted || kind === 'aborted' ? 'cancelled' :
          result?.finished && kind === 'stop' ? 'success' : 'failed');
      }
    }
    if (!validate()) throw deferred();
    const { assembler, finished } = result;
    const finish = assembler.finish;
    if (finish.kind === 'aborted') {
      throw new LlmError(finish.failure.message, finish.failure.code, finish.failure);
    }
    if (!finished || finish.kind === 'max-tokens') {
      throw new LlmError('compaction summary ended before completion', finished ? 'MAX_TOKENS' : 'INCOMPLETE_SUMMARY');
    }
    const rawOutput = assembler.blocks();
    if (rawOutput.some((block) => block.type === 'tool-call')) {
      throw new LlmError('compaction summary cannot contain tool calls', 'UNSUPPORTED_CONTENT');
    }
    if (contentHasImage(rawOutput)) {
      throw new LlmError('compaction summary cannot contain image output', 'UNSUPPORTED_CONTENT');
    }
    const summary = rawOutput.filter((block) => block.type === 'text');
    if (!summary.some((block) => block.text.trim().length > 0)) {
      throw new Error('summarization produced no text summary content');
    }
    return {
      summary,
      rawOutput,
      llmStreamCall: true,
      provider: options.provider,
      model: options.model,
      ...(options.maxTokens === undefined ? {} : { maxTokens: options.maxTokens }),
      ...(assembler.usage === undefined ? {} : { usage: assembler.usage }),
    };
  }
}

// The companion preset also owns DSH's /compact command and overflow retry.
// Keep the native policy for unrelated chats. Owner pressure is already
// checked by the isolated plugin, so a second pressure hook must not run.
export class WebCompanionCompactionEngine extends CompanionCompactionEngine {
  async compactPressure(agent, header, signal, switching) {
    // 0.4 calls this directly on switches, bypassing compactIfNeeded.
    if (ownerRow(this.ctx.get('fishSoulGateway'), agent)) return null;
    return BasicCompactionEngine.prototype.compactPressure.call(this, agent, header, signal, switching);
  }

  async summarize(input, agent, signal) {
    const gateway = this.ctx.get('fishSoulGateway');
    if (!gateway?.chatForSession || gateway.stopped) throw deferred();
    if (ownerRow(gateway, agent))
      return super.summarize(input, agent, signal, true);
    if (agent.session.requestHeader()?.config?.provider === subscription) throw deferred();
    return BasicCompactionEngine.prototype.summarize.call(this, { ...input, messages: summaryMessages(input.messages) }, agent, signal);
  }
}

function measureContent(blocks) {
  let chars = 0;
  for (const block of blocks) {
    if (block.type === 'text') chars += codePointLength(block.text);
  }
  return chars;
}

function* olderToolResults(session, thresholdChars, keepRecentTurns) {
  const nodes = [...session.surface.nodes];
  let end = nodes.length;
  let remaining = keepRecentTurns;
  // A user message starts the exchange, including all ensuing assistant and tool steps.
  while (end > 0 && remaining > 0) {
    const event = session.eventAt(nodes[--end]);
    const source = event?.data?.source;
    if (event?.type === 'user/message' && source?.kind !== 'compact-checkpoint' && !isHistoryMetadata(source)) {
      remaining -= 1;
    }
  }
  for (let index = 0; index < end; index += 1) {
    const seq = nodes[index];
    const event = session.eventAt(seq);
    if (event?.type !== 'tool/result' || event.data?.error !== undefined || event.data?.message?.isError === true) continue;
    const original = session.deriveEventMessage(event);
    const charsBefore = measureContent(original.content);
    if (charsBefore > thresholdChars) yield { seq, event, original, charsBefore };
  }
}

function pruneContent(blocks, totalChars, { headChars, tailChars }) {
  const removedEnd = totalChars - tailChars;
  const pruned = [];
  let consumed = 0;
  let markerInserted = false;
  for (const block of blocks) {
    if (block.type !== 'text') {
      pruned.push(block);
      continue;
    }
    const points = Array.from(block.text);
    const blockEnd = consumed + points.length;
    const headEnd = Math.min(points.length, Math.max(0, headChars - consumed));
    const tailStart = Math.min(points.length, Math.max(0, removedEnd - consumed));
    const marker = consumed < removedEnd && blockEnd > headChars && !markerInserted ? PRUNE_MARKER : '';
    if (marker) markerInserted = true;
    const text = points.slice(0, headEnd).join('') + marker + points.slice(tailStart).join('');
    if (text) pruned.push({ ...block, text });
    consumed = blockEnd;
  }
  return pruned;
}

function openTurnStart(session) {
  // Match DSH's turnBoundary projection, which only changes on turn/start and turn/end.
  for (let seq = session.seq - 1; seq >= 0; seq -= 1) {
    const type = session.eventAt(seq)?.type;
    if (type === 'turn/start') return seq;
    if (type === 'turn/end') return;
  }
}

export function hasOpenTurn(session) {
  return openTurnStart(session) !== undefined;
}

export function pruneOldToolResults(session, tokenMeter, {
  thresholdChars = 2500, headChars = 1000, tailChars = 400, keepRecentTurns = defaultKeepRecentTurns,
} = {}) {
  if (!hasOpenTurn(session)) return { pruned: [], charsRemoved: 0, skipped: 'no-open-turn' };
  const config = resolvePruneConfig({ thresholdChars, headChars, tailChars });
  if (!Number.isInteger(keepRecentTurns) || keepRecentTurns < 0) {
    throw new RangeError('keepRecentTurns must be a non-negative integer');
  }
  const pruned = [];
  let charsRemoved = 0;
  for (const { seq, event, original, charsBefore } of olderToolResults(session, thresholdChars, keepRecentTurns)) {
    const content = pruneContent(original.content, charsBefore, config);
    const charsAfter = measureContent(content);
    const message = freezeMessage({ ...original, content });
    session.append('compaction/prune', {
      shadowedRange: { start: seq, end: seq },
      shadowedSeqs: [seq],
      shadowedTokenCount: tokenMeter.estimateMessage(original),
    });
    const replacement = session.append('tool/result', { ...event.data, message }, {
      surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq },
      sourceEventSeqs: [seq],
    });
    pruned.push({
      originalSeq: seq,
      replacementSeq: replacement.seq,
      callId: event.data.message.source.callId,
      charsBefore,
      charsAfter,
    });
    charsRemoved += charsBefore - charsAfter;
  }
  // A previously folded reader result keeps the same placeholder after
  // pruning. Advance only over that exact batch of replacements. Any other
  // surface edit must still expire the live window and its retained images.
  const last = projected.get(session)?.window;
  if (pruned.length && last?.documents && last.generation + pruned.length === session.surface.replaceGeneration &&
      pruned.every(({ originalSeq }) => last.documents.folded.has(session.eventAt(originalSeq).data.message.id))) {
    last.generation = session.surface.replaceGeneration;
  }
  return { pruned, charsRemoved };
}

function ownerBinding(gateway, sessionId, bindingId) {
  const id = String(sessionId);
  return activeOwnerAnchor(gateway, id, bindingId === undefined ? gateway.chatForSession(id)?.id : bindingId);
}

export function isActiveOwner(gateway, sessionId) {
  return Boolean(ownerBinding(gateway, sessionId));
}

// Project only admitted owner history. Request-only additions are applied by
// the loop adapter afterwards and never become a durable compaction source.
function historyProjection(scope, gateway, primaryOwner, event, bindingId) {
  const { agent, turn: number, step, signal } = event;
  return request => {
    if (!primaryOwner(agent, bindingId)) return;
    const session = agent.session;
    // Apply the current audience before pricing images. An invisible
    // QQ quote must never displace an ordinary picture on another end.
    const claim = gateway.reminderAuthority?.(agent.id);
    const allowed = claim?.verified && claim.origin === 'qq' && claim.turn === number &&
      (claim.bindingId === undefined || claim.bindingId === bindingId);
    const owner = allowed ? { bindingId, channelId: 'private:' + gateway.masterQq?.() } : undefined;
    const pending = gateway.delivery?.pendingDelivery?.(session);
    const input = pending ? projectDeliveryReceipts(request.messages, session, pending) : request.messages;
    const { messages: current, documents } = documentHistory(input, session, owner);
    const view = liveHistory(current, { session, tokenMeter: scope.tokenMeter, turn: number, step,
      bindingId, documents, signal, prefs: settings(gateway), previous: projected.get(session)?.window,
      discarded: gateway.replies?.get(agent.id)?.discardedQqDrafts });
    let messages = view.messages;
    if (request.tools?.some(tool => tool.name === 'web_search') &&
        gateway.soul?.companionSearchChannel?.({ agent, signal, turn: number })) {
      messages = projectCompanionSearch(messages);
    }
    rememberProjection(session, view.original, messages, view.window);
    return { messages, breakpoints: final => stableQuestions(final, session, number, 'private:' + gateway.masterQq?.()) };
  };
}

export function apply(ctx) {
  const gateway = ctx.get('fishSoulGateway');
  // A resumed session can have a new agent. Only carry a completed turn
  // from session/event to agent/status, never budgets, backoff or controllers.
  const finished = new WeakMap();
  const agents = new WeakMap();
  function stateFor(agent) {
    let state = agents.get(agent);
    if (!state) {
      state = {};
      agents.set(agent, state);
    }
    return state;
  }
  const isolated = ctx.isolate('compaction');
  isolated.plugin(CompanionCompactionEngine, {
    auto: false,
    thresholdRatio: emergencyThresholdRatio,
    headroomTokens: maxTokens,
    minSummaryTokens: 2048,
    retainTail: true,
    retainTokens,
    quoteTokens: 0,
    maxTokens,
    maxOverflowRetries: 0,
  });
  isolated.inject(['compaction'], (scope) => {
    const engine = scope.compaction;
    const pressure = (agent) => scope.tokenMeter.measure(agent.session).totalTokens;
    const primaryOwner = (agent, bindingId = ownerTurns.get(agent.session)?.id) => {
      if (!independentOwnerAgent(agent)) return;
      return ownerBinding(gateway, agent.id, bindingId);
    };
    const eligible = (agent, bindingId) => {
      const route = agent.session.requestHeader()?.config;
      if (route?.provider && route.model) return primaryOwner(agent, bindingId);
    };
    const managed = (agent, bindingId) => {
      const row = eligible(agent, bindingId);
      if (row && readOwnerBrain(gateway.getConfig?.()).route !== 'acp') return row;
    };

    const catalogDefaultCache = new Map();
    const resolveCatalogDefault = async (provider, model) => {
      if (!provider || !model || typeof scope.llm?.resolveModelInfo !== 'function') return undefined;
      const cacheKey = `${provider}/${model}`;
      if (catalogDefaultCache.has(cacheKey)) return catalogDefaultCache.get(cacheKey);
      try {
        const info = await scope.llm.resolveModelInfo(provider, model);
        const value = Number.isSafeInteger(info?.defaultMaxTokens) && info.defaultMaxTokens > 0 ? info.defaultMaxTokens : undefined;
        catalogDefaultCache.set(cacheKey, value);
        return value;
      } catch {
        return undefined;
      }
    };
    if (solCacheAvailable(scope.llm)) console.info('[owner-chat-compaction] Sol API cache breakpoints ready');
    scope.effect(() => onLoopRequest(scope, gateway, async (event, next, plan) => {
      const { agent, signal } = event;
      const config = await next();
      const bindingId = primaryOwner(agent)?.id;
      if (bindingId === undefined || signal?.aborted) return config;
      // The DSH loop reuses the last request header after the first step.
      // Only reclaim a persisted value that this instance set on that agent.
      const header = agent.session.requestHeader?.()?.config;
      const state = stateFor(agent);
      const inherited = header?.maxTokens === state.appliedBudget ? header?.maxTokens : undefined;
      let catalogDefault;
      if (config.provider && config.model && config.provider !== 'chatgpt-siwc' && config.maxTokens !== undefined) {
        catalogDefault = await resolveCatalogDefault(config.provider, config.model);
        if (signal?.aborted || !primaryOwner(agent, bindingId)) return config;
      }
      const result = ownerRequestBudget(config, gateway, inherited, catalogDefault);
      state.appliedBudget = result !== config ? result.maxTokens : undefined;
      const prefs = settings(gateway);
      // Retries already have the claimed input in DSH. Keep only a price
      // between pre-step and the prepared route, never a copy of the input.
      const pending = state.pending;
      state.pending = undefined;
      const incoming = pending?.turn === event.turn && pending.step === event.step ? pending.tokens : 0;
      plan.budget = async handle => {
        const { turn } = event;
        const budget = compactionBudget(prefs, handle.context?.contextWindow, handle.config.maxTokens);
        // Reject a single impossible question before DSH admits it. Without
        // a local ceiling leave the adapter's native overflow recovery intact.
        if (prefs.contextLimit) checkWindow(budget, incoming);
        if (header && Number.isFinite(budget.size) && primaryOwner(agent, bindingId) &&
            readOwnerBrain(gateway.getConfig()).route !== 'acp') {
          const proposed = { ...agent.session.requestHeader(), config: handle.config, adapterDefaults: handle.adapterDefaults };
          const before = scope.tokenMeter.measure(agent.session, proposed).totalTokens;
          const over = before + incoming + budget.reply > budget.size;
          const first = state.lastEmergencyTurn !== turn;
          // Allow a narrower fallback to rescue the request once. Repeated
          // steps and retries on the same budget must not loop on a summary.
          if (before + incoming >= budget.threshold && (first || (over && budget.size < state.lastWindow))) {
            state.lastEmergencyTurn = turn;
            state.lastWindow = budget.size;
            const timing = qqTimingFor(signal);
            timing?.mark('pressure');
            await tryCompact(agent, 'emergency', before, () =>
              engine.compactPrepared(agent, signal, proposed, prefs, budget, incoming, before));
            timing?.mark('pressureEnd');
          }
          if (prefs.contextLimit && over)
            checkWindow(budget, scope.tokenMeter.measure(agent.session, proposed).totalTokens + incoming);
        }
        if (prefs.contextLimit)
          return (request, messages) => checkWindow(budget, pressure(agent) + extraInput(scope, request, messages));
      };
      plan.history = historyProjection(scope, gateway, primaryOwner, event, bindingId);
      return result;
    }), 'owner-chat-compaction: bound owner response budget');

    async function tryCompact(agent, mode, before, run, signal) {
      const surface = agent.session.surface;
      const generation = surface.replaceGeneration;
      let result = null;
      try {
        result = await run();
        if (result != null) console.info(`[owner-chat-compaction] ${mode} pressure ${before} -> ${pressure(agent)}`);
      } catch (error) {
        if (mode === 'after turn' && signal?.aborted) {
          const reason = signal.reason?.name === 'TimeoutError' ? 'timed out' : 'cancelled';
          console.info(`[owner-chat-compaction] idle summary ${reason}, pressure ${before}`);
          return;
        }
        if (surface.replaceGeneration > generation) {
          console.info(`[owner-chat-compaction] ${mode} trimmed history; waiting for provider measurement`);
        } else {
          console.warn(`[owner-chat-compaction] ${mode} ${error?.cause?.code ?? error?.code ?? error?.name ?? 'Error'}, pressure ${before}`);
        }
      } finally {
        if (result != null || surface.replaceGeneration > generation) {
          try {
            gateway.soul?.markCompacted?.(agent.id);
          } catch (error) {
            console.warn(`[owner-chat-compaction] markCompacted ${error?.name ?? 'Error'}`);
          }
        }
      }
      return result != null || surface.replaceGeneration > generation;
    }

    // Provider usage may still describe the pre-summary window. Also check
    // this boundary on delayed callbacks in case /compact ran during backoff.
    function completedSinceSummary(session) {
      for (let seq = session.seq - 1; seq >= 0; seq--) {
        const event = session.eventAt(seq);
        if (event.type === 'turn/start' || event.type === 'compaction/summary') return false;
        if (event.type === 'turn/end') return event.data.reason?.kind === 'completed';
      }
      return false;
    }

    async function maintainIdle(agent, state, signal, bindingId, since) {
      const canCompact = () => {
        if (signal.aborted || gateway.stopped || agent.status !== 'idle' || agent.inbox?.hasPending ||
            !completedSinceSummary(agent.session)) return false;
        const row = managed(agent, bindingId);
        if (!anchorAvailable(gateway, row)) return false;
        if (readOwnerBrain(gateway.getConfig?.()).route === 'siwc' && summaryModels(gateway, row.channel_id, true).anchor)
          return siwcSummaryAvailable() && idleSubscriptionInput(agent.session, row);
        return true;
      };
      if (!canCompact()) return;
      const measurement = scope.tokenMeter.measure(agent.session);
      const before = measurement.totalTokens;
      const prefs = settings(gateway);
      const limits = compactionBudget(prefs, agent.session.requestContext?.()?.contextWindow,
        agent.session.requestHeader()?.config.maxTokens);
      const delay = before >= limits.pressureThreshold ? limits.pressureDelayMs : prefs.idleDelayMs;
      if (before < limits.idleThreshold && !prefs.reasoningChars) return;
      if (since + delay > Date.now()) return scheduleIdleCheck(agent, bindingId, since, delay);
      const plan = idleWindow(agent.session, measurement, { ...prefs, idleThreshold: limits.idleThreshold });
      if (!plan) return;
      const window = { ...plan, prefs, generation: agent.session.surface.replaceGeneration };
      try {
        await gateway.soul?.flushBeforeCompaction?.(agent.id, { timeoutMs: 5000 });
      } catch (error) {
        console.warn(`[owner-chat-compaction] flushBeforeCompaction ${error?.name ?? 'Error'}`);
      }
      if (!canCompact()) return;
      state.nextRoutineAt = Date.now() + retryDelay;
      const budget = AbortSignal.any([signal, AbortSignal.timeout(idleSummaryTimeout)]);
      const changed = await tryCompact(agent, 'after turn', before, () => engine.compactIdle(agent, budget, window), budget);
      if (changed && !signal.aborted) state.nextRoutineAt = undefined;
    }

    // Synchronous host settlement also fires for a terminal rewrite or silence.
    scope.effect(() => scope.on('agent/step-settling', ({ agent, turn, step }) => {
      const session = agent.session;
      if (ownerTurns.get(session)?.id == null) return;
      const discarded = gateway.replies?.get(session.id)?.discardedQqDrafts;
      if (discarded?.length) retireQqDrafts(session, scope.tokenMeter, turn, step, discarded);
    }), 'owner: settle discarded drafts before step close');

    scope.effect(() => scope.on('session/event', (session, event) => {
      if (event?.type === 'compaction/summary') {
        // Never carry replay substitutions over a checkpoint. Only keep the
        // occurrence keys long enough to count exits on the next live step.
        const last = projected.get(session);
        if (last) projected.set(session, { window: { images: last.window.images } });
      }
      if (event?.type === 'turn/start') {
        ownerTurns.set(session, { id: ownerBinding(gateway, session.id)?.id ?? null });
        finished.delete(session);
      }
      const turn = ownerTurns.get(session);
      // Skip the flush and backoff for ineligible input. Web authorization
      // expires at turn/end. The subscription gate checks the actual exchange.
      if (event?.type === 'user/message' && turn?.id != null) {
        const source = event.data.source;
        if (source?.kind === SOURCE_QQ) {
          if (source.channelId !== 'private:' + gateway.masterQq?.()) turn.restricted = true;
        } else if (source?.kind !== SOURCE_ROOM_VOICE && source?.kind !== SOURCE_DESKTOP_PET &&
          !isHistoryMetadata(source)) turn.restricted = true;
      }
      if (event?.type !== 'turn/end') return;
      const row = event.data?.reason?.kind === 'completed' && ownerBinding(gateway, session.id, turn?.id);
      if (row) finished.set(session, row.id);
      else finished.delete(session);
    }), 'owner-chat-compaction: completed turns');

    // Pending timers must remain enumerable for plugin disposal.
    const timers = new Map();
    const disposed = new AbortController();
    scope.effect(() => () => {
      disposed.abort();
      for (const { timer } of timers.values()) clearTimeout(timer);
      timers.clear();
    }, 'owner-chat-compaction: cancel pending idle checks');
    function cancelIdle({ agent }) {
      clearTimeout(timers.get(agent)?.timer);
      timers.delete(agent);
      agents.get(agent)?.routineAbort?.abort();
    }
    scope.effect(() => scope.on('agent/inbox/inserted', cancelIdle), 'owner-chat-compaction: yield to new messages');
    scope.effect(() => scope.on('agent/disposed', cancelIdle), 'owner-chat-compaction: cancel released agent');

    function scheduleIdleCheck(agent, bindingId, since = Date.now(), delay) {
      if (disposed.signal.aborted) return;
      clearTimeout(timers.get(agent)?.timer);
      // A completed turn during backoff gets exactly one recheck. Changing
      // the delay preserves both the original idle time and the backoff.
      // Wait until the earliest possible check before measuring a long
      // conversation. The regular tier then waits out the remaining time.
      const prefs = settings(gateway);
      delay ??= Math.min(prefs.idleDelayMs, prefs.pressureDelayMs);
      const due = Math.max(since + delay, agents.get(agent)?.nextRoutineAt ?? 0);
      const timer = setTimeout(() => {
        timers.delete(agent);
        const state = stateFor(agent);
        const pending = state.routineAbort;
        if (pending && !pending.signal.aborted) return;
        const controller = new AbortController();
        state.routineAbort = controller;
        const signal = AbortSignal.any([disposed.signal, controller.signal]);
        void maintainIdle(agent, state, signal, bindingId, since)
          .catch((error) => {
            if (!signal.aborted) console.warn(`[owner-chat-compaction] idle maintenance ${error?.name ?? 'Error'}`);
          })
          .finally(() => {
            if (state.routineAbort === controller) state.routineAbort = undefined;
          });
      }, Math.max(0, due - Date.now()));
      timers.set(agent, { timer, bindingId, since });
      timer.unref();
    }

    scope.effect(() => scope.on('fish-soul/idle-delay-changed', event => {
      if (event.gateway !== gateway) return;
      for (const [agent, { bindingId, since }] of timers) scheduleIdleCheck(agent, bindingId, since);
    }), 'owner-chat-compaction: update pending idle deadlines');

    scope.effect(() => scope.on('agent/status', ({ agent, status }) => {
      if (status !== 'idle') return;
      const bindingId = finished.get(agent.session);
      if (finished.delete(agent.session)) scheduleIdleCheck(agent, bindingId);
    }), 'owner-chat-compaction: idle maintenance');

    // A restart can leave an oversized conversation idle with no new turn/end event.
    function checkResumed(agent, bindingId) {
      const state = agents.get(agent);
      if (timers.has(agent) || state?.routineAbort || state?.nextRoutineAt !== undefined) return;
      const row = eligible(agent, bindingId);
      if (row && completedSinceSummary(agent.session)) scheduleIdleCheck(agent, row.id);
    }
    scope.effect(() => scope.on('agent/created', ({ agent, source }) => {
      if (source === 'resume') checkResumed(agent);
    }), 'owner-chat-compaction: check resumed owner');

    // DSH resumes ordinary sessions lazily. Recover an idle subscription chat
    // after a service restart without creating a session or submitting a turn.
    scope.inject?.(['sessionController'], ready => {
      async function resumeOwner() {
        if (gateway.stopped || readOwnerBrain(gateway.getConfig()).route !== 'siwc' ||
            !siwcSummaryAvailable()) return;
        const row = gateway.ownerAnchorSession?.({ remember: false });
        if (!isOwnerAnchorRow(gateway, row) || !anchorAvailable(gateway, row) ||
            !summaryModels(gateway, row.channel_id, true).anchor ||
            ownerBinding(gateway, row.session_id, row.id)?.channel_id !== row.channel_id) return;
        const bindingId = row.id;
        const { agent } = await ready.sessionController.resolveAgent(row.session_id);
        if (agent && agent.status === 'idle' && !disposed.signal.aborted) checkResumed(agent, bindingId);
      }
      ready.effect(() => {
        const timer = setTimeout(() => {
          void resumeOwner().catch(error => console.warn(`[owner-chat-compaction] resume ${error?.name ?? 'Error'}`));
        }, 8000);
        timer.unref();
        return () => clearTimeout(timer);
      }, 'owner-chat-compaction: recover idle subscription owner');
    });

    scope.effect(() => scope.on('agent/pre-step', async ({ agent, signal, turn, step }, next) => {
      const session = agent.session;
      if (signal.aborted) return next();
      // A first request has no header yet. It still needs a ceiling check
      // on its pending input before admission.
      const bindingId = primaryOwner(agent)?.id;
      if (bindingId === undefined) return next();
      const state = stateFor(agent);
      if (state.lastPruneTurn !== turn && hasOpenTurn(session)) {
        const before = pressure(agent);
        if (before >= pruneTriggerTokens || !olderToolResults(session, oversizedResultChars, defaultKeepRecentTurns).next().done) {
          state.lastPruneTurn = turn;
          const beforeGen = session.surface.replaceGeneration;
          try {
            pruneOldToolResults(session, scope.tokenMeter);
          } finally {
            if (session.surface.replaceGeneration > beforeGen) {
              await scope.sessions.flush(session);
              console.info(`[owner-chat-compaction] pre-step pruning pressure ${before} -> ${pressure(agent)}`);
            }
          }
        }
      }
      const decision = await next();
      if (decision?.kind === 'enter') state.pending = { turn, step, tokens:
        decision.messages.reduce((n, m) => n + scope.tokenMeter.estimateMessage(m), 0) };
      return decision;
    }), 'owner-chat-compaction: prune tools and price new input');
    const prefs = settings(gateway);
    console.info(`[owner-chat-compaction] pre-step pruning at ${pruneTriggerTokens}, idle targets ${prefs.idleThreshold}/${prefs.pressureThreshold}, emergency at up to ${prefs.emergencyPercent}% of the active window`);
  });
}
