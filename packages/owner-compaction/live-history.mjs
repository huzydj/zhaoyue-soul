import { isDeepStrictEqual } from 'node:util';
import { importDshPackage } from '@zhaoyue-soul/shared/hostdeps';
import { limitSiwcImages, noteOwnerProjection, useFocusedHistory } from '@zhaoyue-soul/core/compaction';
import { handoffSnapshot } from './document-history.mjs';
import { beforeTurn, projectHistory, visibleImages } from './history.mjs';

const { createDeveloperMessage, createUserMessage } = await importDshPackage('dsh-llm');

const defaultRuntimeSnapshotBatch = (() => {
  const n = Number(process.env.FISH_RUNTIME_SNAPSHOT_BATCH);
  return Number.isInteger(n) && n >= 1 && n <= 20 ? n : 6;
})();

/** Retire superseded loop-owned snapshots on the live surface in batches.
 * Empty developer messages derive to null; their source references preserve
 * the immutable audit log and adjacent shadow prices keep token projections
 * in sync. Keeping a bounded window avoids mutating the cached prefix (and
 * breaking SIWC incremental continuation) on every turn, while sweeping
 * immediately on actual surface replacement. DSH 0.4 normally appends
 * system changes at the tail, leaving the earlier prefix intact. */
export function reconcileRuntimeHistory(session, tokenMeter, turn, step, { maxSnapshots = defaultRuntimeSnapshotBatch, force = false } = {}) {
  const retired = new Map();
  const snapshots = [];
  const trailingSnapshots = [];
  const handoffs = new Set();
  const soleInput = new Set();
  let lastInExchange;
  let hasOtherInput = false;
  const markBoundary = () => {
    if (!hasOtherInput && lastInExchange !== undefined) soleInput.add(lastInExchange);
    lastInExchange = undefined;
    hasOtherInput = false;
  };
  for (const seq of session.surface.nodes) {
    const message = session.deriveEventMessage(session.eventAt(seq));
    if (!message) continue;
    if (message.role === 'assistant') {
      markBoundary();
      trailingSnapshots.length = 0;
    }
    if (message.role === 'user' && message.source.kind === 'runtime-context' &&
        (message.source.form === undefined || message.source.form === 'snapshot')) {
      snapshots.push(seq);
      // Interrupted answers are for the next human turn only. A tool step
      // may still need them. Do not wait for the normal six-snapshot sweep.
      if (handoffSnapshot(message)) handoffs.add(seq);
      trailingSnapshots.push(seq);
      lastInExchange = seq;
    } else if (message.role === 'tool' || (message.role === 'user' && message.content.length)) {
      hasOtherInput = true;
    }
  }
  markBoundary();
  if (snapshots.length <= 1) return retired;
  const limit = Number.isInteger(maxSnapshots) && maxSnapshots >= 1 ? maxSnapshots : defaultRuntimeSnapshotBatch;
  const stepLimit = step > 1 ? limit + 4 : limit;
  const sweepAll = force || snapshots.length > stepLimit;
  const toRetire = sweepAll ? snapshots.slice(0, -1) : trailingSnapshots.slice(0, -1);
  if (!sweepAll && handoffs.size) {
    const boundary = beforeTurn(session, turn);
    for (const seq of handoffs) {
      if (seq < boundary && seq !== snapshots.at(-1) && !toRetire.includes(seq)) toRetire.push(seq);
    }
  }
  for (const seq of toRetire) {
    const original = session.deriveEventMessage(session.eventAt(seq));
    const range = { start: seq, end: seq };
    session.append('compaction/prune', {
      shadowedRange: range,
      shadowedSeqs: [seq],
      shadowedTokenCount: tokenMeter.estimateMessage(original),
    });
    const intent = { surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq }, sourceEventSeqs: [seq] };
    if (soleInput.has(seq)) {
      // A context-only step needs its user boundary for historical developer/tool updates.
      const replacement = createUserMessage({
        source: { kind: 'owner-context-retired' }, content: [{ type: 'text', text: '[运行状态更新]' }],
      });
      session.append('user/message', replacement, intent);
      retired.set(original.id, replacement);
    } else {
      session.append('developer/message', {
        turn, step, message: createDeveloperMessage({ source: { kind: 'owner-context-retired' }, content: [] }),
      }, intent);
      retired.set(original.id, null);
    }
  }
  return retired;
}

// DSH records every completed step, including answers QQ never attempted.
// Retire only events rejected by the delivery state machine. Do not infer
// delivery from text, repeated prompts, or the number of messages in a turn.
export function retireQqDrafts(session, tokenMeter, turn, step, discarded) {
  if (!discarded?.length) return;
  const ids = new Set();
  const edits = [];
  const active = new Set(session.surface.nodes);
  for (const seq of discarded) {
    if (!active.delete(seq)) continue;
    const event = session.eventAt(seq);
    const data = event?.data;
    if (event?.type !== 'assistant/message' || data.turn !== turn || data.step > step || data.interrupted) continue;
    const message = data.message;
    if (!message?.id || message.role !== 'assistant' || message.content.some(b => b.type === 'tool-call')) continue;
    edits.push(['compaction/prune', {
      shadowedRange: { start: seq, end: seq }, shadowedSeqs: [seq],
      shadowedTokenCount: tokenMeter.estimateMessage(message),
    }], ['developer/message', {
      turn, step, message: createDeveloperMessage({ source: { kind: 'qq-draft-retired' }, content: [] }),
    }, { surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq }, sourceEventSeqs: [seq] }]);
    ids.add(message.id);
  }
  if (edits.length) session.append(edits);
  discarded.length = 0;
  return ids;
}

// Preserve request-only additions (desktop evidence in particular). Rebuilding
// the entire request from the durable surface would silently drop them.
function applyRetirements(messages, retired) {
  if (!retired.size) return messages;
  return Object.freeze(messages.map(m =>
    m.role === 'user' && m.source?.kind === 'runtime-context' && retired.has(m.id)
      ? retired.get(m.id) : m
  ).filter(Boolean));
}

// A quiet interval ends the extra grace given to already projected pictures.
// This is a local retention policy, independent of the provider's cache TTL.
const idleImageGraceMs = 10 * 60_000;

export function liveHistory(original, { session, tokenMeter, turn, step, bindingId, documents, signal, prefs, previous, discarded }) {
  const header = session.requestHeader();
  const subscription = header?.config?.provider === 'chatgpt-siwc';
  const focused = useFocusedHistory(prefs, header?.config);
  const now = performance.now();
  const prior = previous?.documents;
  const collapsed = prior && documents ? prior.inline.intersection(documents.folded).size : 0;
  const reopened = prior && documents ? prior.folded.intersection(documents.inline).size : 0;
  const reads = documents ? documents.reads.difference(prior?.reads ?? new Set()).size : 0;
  const sameSeries = previous && previous.bindingId === bindingId &&
    session.surface.replaceGeneration === previous.generation &&
    !collapsed && !reopened &&
    previous.keep === prefs.imageTurns && previous.focused === focused &&
    previous.compactHints === prefs.compactHistoryHints && isDeepStrictEqual(header, previous.header);
  const retainImages = sameSeries && subscription && prefs.imageTurns && now - previous.time < idleImageGraceMs
    ? previous.images : undefined;
  const render = (original, keep) => {
    const view = projectHistory(original, session, turn, prefs, { focused, retainImages: keep, liveWindow: subscription });
    return subscription ? limitSiwcImages(view) : view;
  };
  let messages = render(original, retainImages);
  let images = visibleImages(messages);
  const dropped = () => previous ? previous.images.difference(images).size : null;
  // A route change, host rewrite or mandatory offload already breaks the
  // prefix. Retire stale snapshots and any expired images on the same call.
  const force = !!previous && (!sameSeries || dropped() > 0);
  // Retiring the old answer joins its pending-input snapshots. Keep only
  // the newest notice so a discarded answer is never also shown as held.
  const drafts = retireQqDrafts(session, tokenMeter, turn, step, discarded);
  if (drafts?.size) original = Object.freeze(original.filter(m => m.role !== 'assistant' || !drafts.has(m.id)));
  const retired = reconcileRuntimeHistory(session, tokenMeter, turn, step, { force });
  if (drafts?.size || retired.size || (force && retainImages?.size)) {
    original = applyRetirements(original, retired);
    messages = render(original, retired.size || force ? undefined : retainImages);
    images = visibleImages(messages);
  }
  if (subscription) noteOwnerProjection(signal, {
    imagesDropped: dropped(), snapshotsRetired: retired.size,
    documentsCollapsed: previous ? collapsed : null,
    documentsRestored: previous ? reopened + reads : null,
  });
  return {
    original, messages,
    window: { header, bindingId, documents, generation: session.surface.replaceGeneration, time: now, images,
      keep: prefs.imageTurns, compactHints: prefs.compactHistoryHints, focused },
  };
}
