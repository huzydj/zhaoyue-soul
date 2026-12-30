import { importDshPackage, localHint, onLoopRequest, ownerTurn, SOURCE_DESKTOP_PET } from '@zhaoyue-soul/core/sdk';
import { localHistoryPrefix } from '@zhaoyue-soul/shared/channel-hints';
import { shared } from '../bridge.mjs';

const { createUserMessage } = await importDshPackage('dsh-llm');
const expired = () => new Error('共享提问已失效。');

// Keep one request-only block immediately after the verified question. A
// tool continuation can refresh the last snapshot without moving this block.
function withEvidence(request, messages, id, body, share, vision) {
  // Compaction is optional. Verify the complete question in either representation.
  const original = localHint + '\n' + body;
  const projected = localHistoryPrefix(SOURCE_DESKTOP_PET) + body;
  const input = messages.findLastIndex(m => m.role === 'user' && m.id === id &&
    m.source?.kind === SOURCE_DESKTOP_PET && m.source.rpcId === id && m.source.principal === undefined &&
    m.content.length === 1 && m.content[0]?.type === 'text' &&
    (m.content[0].text === original || m.content[0].text === projected));
  if (input < 0) throw expired();
  if (!share.context && !share.frame) return messages;
  // Re-authorize the actual destination on every attempt. Only the pinned
  // subscription or the separately approved PI reader can see this frame.
  const frame = share.frame;
  if (frame && request.provider === 'chatgpt-siwc' && request.model === frame.route.info.model &&
      request.reasoningEffort === frame.route.info.reasoningEffort) {
    if (!frame.route.valid()) throw expired();
    if (!frame.used) frame.route.onSend(request.model);
    frame.used = 'direct';
    return messages.toSpliced(input + 1, 0, frame.message);
  }
  if (frame && vision) {
    if (!vision.matches(request)) throw expired();
    frame.used = 'fallback';
    return messages.toSpliced(input + 1, 0, frame.message);
  }
  if (frame) frame.used = false;
  share.evidence ??= createUserMessage({ source: { kind: 'runtime-context' },
    content: [{ type: 'text', text: share.context }] });
  return messages.toSpliced(input + 1, 0, share.evidence);
}

export function installShareContext(ctx, bridge, gateway) {
  ctx.effect(() => ctx.on('agent/pre-step', async ({ agent, turn, signal, messages }, next) => {
    const active = bridge.active.get(String(agent.id));
    if (!shared(active?.id)) {
      // A restored inbox can wake before the bridge has finished recovery.
      if (messages?.some(m => m.source?.kind === SOURCE_DESKTOP_PET && shared(m.id))) return { kind: 'reject' };
      return next();
    }
    const share = bridge.shares.get(active.id);
    const valid = () => !signal.aborted && share?.agent === agent && active.turn === turn &&
      bridge.isVerifiedDesktopRequest(active.session, active.id, `${localHint}\n${active.body}`, turn);
    if (!valid()) return { kind: 'reject' };
    const decision = await next();
    if (!valid()) return { kind: 'reject' };
    // Only ACP consumes a refreshed prompt without a native prepared call.
    // A native retry clears this before DSH refreshes its durable snapshot.
    const brain = ownerTurn(gateway, signal);
    if (decision.kind === 'enter' && brain.route === 'acp' && !brain.fallback) share.acpSignal = signal;
    return decision;
  }, { prepend: true }), 'desktop-companion: recheck share');

  ctx.effect(() => onLoopRequest(ctx, gateway, async (event, next, plan) => {
    const { agent, turn, signal } = event;
    const active = bridge.active.get(String(agent.id));
    if (!shared(active?.id)) return next();
    const { session, id, body } = active;
    const share = bridge.shares.get(id);
    if (share?.agent !== agent || active.turn !== turn) throw expired();
    delete share.acpSignal;
    const config = await next();
    const valid = () => bridge.shares.get(id) === share && share.agent === agent && !signal.aborted &&
      bridge.active.get(session) === active &&
      bridge.isVerifiedDesktopRequest(session, id, `${localHint}\n${body}`, turn, true);
    const api = share.frame?.route.retryApi;
    if (api?.available) {
      plan.prepareEvidence = (host, selection) => api.prepareFrame(host, selection, share.frame, signal, valid);
    }
    plan.evidence = (request, messages, vision) => {
      if (request.sessionId !== session || !valid()) throw expired();
      return withEvidence(request, messages, id, body, share, vision);
    };
    return config;
  }), 'desktop-companion: transient evidence');
}
