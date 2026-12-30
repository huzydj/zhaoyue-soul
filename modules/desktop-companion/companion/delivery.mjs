import { randomUUID } from 'node:crypto';
import {
  CHATTINESS_REFILL_MS, clearSpeech, grantState, heartbeatMs, resetView, speechAllowed,
} from './grant-state.mjs';
import { VALID_EMOTES, bounded, normalizeForDedupe } from './sanitize.mjs';
import { gameStep, pushTimeline, updateObservations } from './timeline.mjs';

function refillTokens(grant) {
  const now = Date.now();
  const baseMs = CHATTINESS_REFILL_MS[grant.chattiness] ?? CHATTINESS_REFILL_MS.normal;
  const elapsed = Math.max(0, now - grant.lastTokenAt);
  grant.tokens = Math.min(2, grant.tokens + elapsed / (baseMs * grant.refillMultiplier));
  grant.lastTokenAt = now;
}

export function applyFeedback(grant, feedback) {
  if (!Array.isArray(feedback)) return;
  for (const fb of feedback.slice(0, grant.displayAck ? 16 : 5)) {
    if (grant.displayAck) {
      const offer = grant.offers.find(item => item.id === fb?.noteId);
      if (!offer) continue;
      if (grant.speech?.id === offer.id && ['suppressed', 'expired', 'dismissed', 'replied'].includes(fb.action))
        clearSpeech(grant);
      if (offer.state === 'offered') {
        // ttlMs limits rendering. A receipt can take another heartbeat or
        // a retry to come back. Never re-offer a line whose response was lost.
        if (Date.now() >= offer.expiresAt + heartbeatMs ||
            !['shown', 'suppressed', 'expired'].includes(fb.action)) continue;
        offer.state = fb.action;
        if (fb.action === 'shown') commitLine(grant, offer);
        continue;
      }
      if (offer.state !== 'shown' || !['dismissed', 'replied'].includes(fb.action)) continue;
      // Only one reaction to a shown line, even if chat races a heartbeat.
      offer.state = fb.action;
    }
    if (fb?.action === 'dismissed' && Number.isFinite(fb.afterMs) && fb.afterMs >= 0 && fb.afterMs <= 2500) {
      grant.refillMultiplier = Math.min(4, grant.refillMultiplier * 2);
      pushTimeline(grant, { kind: 'signal', text: '主人很快关掉了气泡' });
    } else if (fb?.action === 'replied') {
      grant.tokens = Math.min(2, grant.tokens + 1);
    }
  }
}

export function deliverHeartbeat(grant, signals) {
  if (signals && typeof signals === 'object') {
    if (typeof signals.typing === 'boolean') grant.userState.typing = signals.typing;
    if (Number.isFinite(signals.idleSec)) grant.userState.idleSec = Math.max(0, signals.idleSec);
    if (typeof signals.sharedFg === 'boolean') grant.userState.sharedFg = signals.sharedFg;
    if (typeof signals.titleSensitive === 'boolean') {
      if (signals.titleSensitive && !grant.userState.titleSensitive) resetView(grant);
      grant.userState.titleSensitive = signals.titleSensitive;
      // Send the visual privacy warning at least once before admitting a fresh sample.
      if (!signals.titleSensitive && grant.pausedReason === 'sensitive' && grant.warnedSensitive) {
        grant.pausedReason = '';
        grant.warnedSensitive = false;
      }
    }
    if (typeof signals.snoozeMinutes === 'number' && signals.snoozeMinutes > 0) {
      grant.snoozedUntil = Date.now() + Math.min(signals.snoozeMinutes, 120) * 60_000;
      grant.pendingSay = null;
      pushTimeline(grant, { kind: 'signal', text: `主人开启静音 ${signals.snoozeMinutes} 分钟` });
    }
    if (!grant.userState.titleSensitive && grant.pausedReason !== 'sensitive')
      updateObservations(grant, signals.observations);
    applyFeedback(grant, signals.feedback);
  }

  const now = Date.now();
  if (grant.speech && (!speechAllowed(grant, grant.speech.answer) ||
      (!grant.speech.controller && now >= grant.speech.expiresAt))) clearSpeech(grant);
  if (grantState(grant) === 'paused' || grant.chatBusy || grant.userState.idleSec >= 600) {
    grant.pendingSay = null;
    grant.attentionEpoch++;
  }
  let say = null;
  if (grant.pendingSay) {
    if (now >= grant.pendingSay.expiresAt) {
      grant.pendingSay = null;
    } else if (!grant.userState.typing && grantState(grant) === 'active') {
      say = { id: grant.pendingSay.id, text: grant.pendingSay.text, emote: grant.pendingSay.emote };
      if (grant.displayAck) {
        say.ttlMs = grant.pendingSay.expiresAt - now;
        grant.offers.push({ ...grant.pendingSay, state: 'offered', sentAt: now });
        if (grant.offers.length > 6) grant.offers.shift();
      } else if (grant.v2) commitLine(grant, grant.pendingSay);
      if (grant.voice && !grant.speech?.controller) {
        grant.speech = { id: say.id, text: say.text, emote: say.emote, expiresAt: grant.pendingSay.expiresAt };
      }
      grant.pendingSay = null;
    }
  }
  const state = grantState(grant);
  const observeHint = {
    paused: state === 'paused' || (grant.openEnded && grant.userState.idleSec >= 600),
    minIntervalMs: state === 'degraded' ? Math.max(15000, grant.degradedUntil - now)
      : grant.v2 ? ({ quiet: 12000, normal: 8000, chatty: 5000 })[grant.chattiness] : 8000,
  };
  const sensitive = grant.pausedReason === 'sensitive';
  if (sensitive) grant.warnedSensitive = true;
  return { state, say, observeHint, ...(grant.v2 ? { sensitive } : {}) };
}

function commitLine(grant, { text, emote, cost, view, activity }) {
  grant.tokens = Math.max(0, grant.tokens - cost);
  grant.lastNoteAt = Date.now();
  grant.recentLines.push(normalizeForDedupe(text));
  if (grant.recentLines.length > 6) grant.recentLines.shift();
  pushTimeline(grant, { kind: 'said', view, activity, text, emote });
}

export function processObservation(grant, text, roundId, mark) {
  let result;
  try { result = JSON.parse(text.replace(/^```(?:json)?\s*|\s*```$/gi, '')); } catch {
    mark('failed');
    return { state: grantState(grant) };
  }
  if (result?.sensitive === true) {
    // Do not fold a caption for a rejected frame back into the next summary.
    grant.localText = '';
    grant.rejectedSource = true;
    resetView(grant);
    grant.pausedReason = 'sensitive';
    grant.warnedSensitive = false;
    pushTimeline(grant, { kind: 'signal', text: '检测到敏感页面，已暂停观察' });
    return { state: 'paused', sensitive: true };
  }
  const activity = bounded(result?.activity, 20) || 'unknown';
  if (gameStep(grant, activity, result?.gameEvent, roundId))
    return { activity, state: grantState(grant) };
  const record = activity === 'unknown' ? '' : bounded(result?.record, 100);
  const salience = Number.isFinite(Number(result?.salience)) ? Math.max(0, Math.min(3, Number(result.salience))) : (record ? 2 : 1);
  const emote = VALID_EMOTES.has(result?.emote) ? result.emote : 'neutral';

  if (record && normalizeForDedupe(grant.records.at(-1)) !== normalizeForDedupe(record)) {
    grant.records.push(record);
    if (grant.records.length > 8) grant.records.shift();
    pushTimeline(grant, { kind: 'obs', view: grant.view, activity, text: record, salience });
  }

  const silent = { activity, state: grantState(grant) };
  if (grant.v2 && emote !== 'neutral') silent.emote = emote;
  const rawNote = bounded(result?.note, 100);
  if (!rawNote || /^(game|watching|work|study|unknown|other|\[PASS\])$/i.test(rawNote)) return silent;

  // A note can be worth offering even if there is no new timeline record.
  refillTokens(grant);
  const now = Date.now();
  const normalized = normalizeForDedupe(rawNote);
  const isDup = grant.recentLines.includes(normalized) ||
    grant.offers.some(offer => normalizeForDedupe(offer.text) === normalized);
  const cooldownMs = grant.chattiness === 'chatty' ? 45_000 : grant.chattiness === 'quiet' ? 300_000 : 120_000;
  // Reserve the gap during uncertain delivery, without recording speech
  // or charging tokens. A definite rejection allows a different line.
  const latest = grant.offers.at(-1);
  const last = latest?.state === 'offered' ? latest.sentAt : grant.lastNoteAt;
  const minGapOk = last === 0 || now - last >= cooldownMs;
  const cost = salience >= 3 ? 0
    : grant.userState.typing ? Infinity
      : activity === 'watching' ? 0.5 : 1;

  if (isDup || !minGapOk || grant.tokens < cost || now < grant.snoozedUntil ||
      (grant.v2 && (grant.userState.typing || grant.userState.idleSec >= 600))) {
    return silent;
  }

  const line = { text: rawNote, emote, cost, view: grant.view, activity };
  if (grant.v2) {
    grant.pendingSay = { ...line, id: grant.displayAck ? randomUUID() : `n${++grant.noteSeq}`, expiresAt: now + 7_000 };
    return { activity, state: grantState(grant) };
  }
  // Older clients display observe.note immediately. Only v2 consumes a heartbeat offer.
  commitLine(grant, line);
  return { activity, note: rawNote, emote, state: grantState(grant) };
}
