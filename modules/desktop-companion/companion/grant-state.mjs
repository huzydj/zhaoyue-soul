import { randomUUID } from 'node:crypto';
import { bounded } from './sanitize.mjs';

export const heartbeatMs = 12000;
const MAX_OPEN_ENDED_MINUTES = 240;
export const CHATTINESS_REFILL_MS = { quiet: 15 * 60_000, normal: 6 * 60_000, chatty: 2 * 60_000 };
export const interruptions = new Set(['expired', 'locked', 'disconnected', 'closed', 'lease_lost']);

export class CompanionError extends Error {
  constructor(status, code, message = code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function waitWithSignal(promise, signal) {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const cancel = () => reject(signal.reason);
    signal.addEventListener('abort', cancel, { once: true });
    Promise.resolve(promise).then(resolve, reject).finally(() => signal.removeEventListener('abort', cancel));
  });
}

export function cancelTurn(grant, tag, error = new CompanionError(410, 'companion_closed')) {
  grant.controllers.get(tag)?.abort(error);
}

export function discard(grant) {
  grant.discard = true;
  for (const tag of grant.controllers.keys()) cancelTurn(grant, tag);
}

export function createGrant({ goal, minutes, chattiness = 'normal', deliveryVersion, displayAck, voice, localObservation }, stop) {
  if (![0, 15, 30, 60, 120].includes(minutes)) throw new CompanionError(400, 'invalid_duration');
  const mode = Object.hasOwn(CHATTINESS_REFILL_MS, chattiness) ? chattiness : 'normal';
  const id = randomUUID();
  const effectiveMinutes = minutes === 0 ? MAX_OPEN_ENDED_MINUTES : minutes;
  const now = Date.now();
  const grant = {
    id,
    startedAt: now,
    local: localObservation === true && deliveryVersion === 2 && displayAck === true,
    localText: '', localTextTruncated: false, previousText: '', older: [],
    openEnded: minutes === 0,
    chattiness: mode,
    v2: deliveryVersion === 2,
    displayAck: deliveryVersion === 2 && displayAck === true,
    voice: deliveryVersion === 2 && voice === true,
    speech: null,
    offers: [],
    attentionEpoch: 0,
    sourceEpoch: 0,
    view: 0,
    liveHighlights: [],
    game: null,
    recentLines: [],
    goal: bounded(goal, 120),
    records: [],
    timeline: [],
    exchanges: [],
    digest: '',
    spoken: false,
    observeBusy: false,
    chatBusy: false,
    lastNoteAt: 0,
    tokens: 1.5,
    lastTokenAt: now,
    refillMultiplier: 1,
    snoozedUntil: 0,
    pausedReason: '',
    degradedUntil: 0,
    failStreak: 0,
    pendingSay: null,
    noteSeq: 0,
    userState: { typing: false, idleSec: 0, sharedFg: true, titleSensitive: false },
    controllers: new Map(),
    discard: false,
  };
  grant.expiresAt = now + effectiveMinutes * 60000;
  grant.until = setTimeout(() => void stop(id, false, 'expired').catch(() => {}), effectiveMinutes * 60000);
  return grant;
}

export function renewLease(grant, stop) {
  // Recheck the old lease, binding and visual route even while the owner
  // model or a tool approval is waiting without producing events.
  if (grant.validateChat && !grant.validateChat()) cancelTurn(grant, 'chat');
  clearTimeout(grant.lease);
  grant.leaseUntil = Date.now() + heartbeatMs;
  grant.lease = setTimeout(() => void stop(grant.id, false, 'lease_lost').catch(() => {}), heartbeatMs);
}

export function releaseGrant(grant) {
  clearSpeech(grant);
  grant.game = null;
  clearTimeout(grant.lease);
  clearTimeout(grant.until);
  for (const tag of grant.controllers.keys()) cancelTurn(grant, tag);
}

export function grantState(grant) {
  const now = Date.now();
  if (grant.pausedReason || grant.userState.titleSensitive || grant.userState.sharedFg === false || now < grant.snoozedUntil) {
    return 'paused';
  }
  if (now < grant.degradedUntil) return 'degraded';
  return 'active';
}

export function clearSpeech(grant) {
  grant.speech?.controller?.abort(new CompanionError(409, 'companion_voice_cancelled'));
  grant.speech = null;
}

export function clearObservationBackoff(grant) {
  grant.failStreak = 0;
  grant.degradedUntil = 0;
}

export function speechAllowed(grant, answer) {
  // The pet's input box itself can be foreground while asking about a game.
  return !grant.pausedReason && !grant.userState.titleSensitive && Date.now() >= grant.snoozedUntil &&
    grant.userState.idleSec < 600 && (answer || grant.userState.sharedFg);
}

// Source changes can race the previous HTTP request. Invalidate its result
// before checking the busy flag, even when the next image has to wait.
export function resetView(grant) {
  clearSpeech(grant);
  if (grant.localText) {
    grant.previousText = [...new Set([grant.previousText, grant.localText].filter(Boolean).join('\n').split('\n'))].join('\n').slice(-1200);
    grant.localText = '';
  }
  grant.localTextTruncated = false;
  grant.view++;
  grant.attentionEpoch++;
  if (grant.observeBusy) cancelTurn(grant, 'observe', new CompanionError(409, 'companion_busy'));
  if (grant.chatBusy) cancelTurn(grant, 'chat', new CompanionError(409, 'companion_busy'));
  grant.pendingSay = null;
  grant.liveHighlights = [];
  grant.game = null;
}

export function checkSource(grant, epoch) {
  if (epoch === undefined) return; // Clients predating source epochs.
  if (!Number.isSafeInteger(epoch) || epoch < 0) throw new CompanionError(400, 'invalid_source_epoch');
  if (epoch < grant.sourceEpoch) throw new CompanionError(409, 'companion_busy');
  if (epoch > grant.sourceEpoch) {
    grant.sourceEpoch = epoch;
    if (grant.pausedReason !== 'sensitive') grant.rejectedSource = false;
    resetView(grant);
  }
}
