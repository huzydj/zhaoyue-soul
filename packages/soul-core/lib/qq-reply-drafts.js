// One per-turn record for unattempted QQ answers. The admitted identity stays
// separate: a child report can revoke tools while QQ delivery remains valid.
import { SOURCE_QQ, SILENT_RE } from './gateway-constants.js';
import { parseClosing } from './gateway-util.js';
import { boundSession, matchesOwnerQq } from './session-binding.js';
import { stripModelTags } from './behavior.js';
import { parseCollect, onlyStickerRefs } from './stickers.js';
import { admittedOwner, holdForSupplement, plainAnswer, stickerSupplement } from './qq-reply-gate.js';

function draftTurn(st) {
	if (!st.qqInput || st.lastStepSource !== 'chat' || !st.fromUs || st.foreignMixed || st.mixedInputs ||
		st.proactive || st.replyBinding) return;
	if (st.qqAdmitted) return st.qqAdmitted.turn;
	if (st.liveOwnerQq && st.reminderClaim?.origin === 'mixed') return st.reminderClaim.turn;
}

// A claim may still be rejected. Only preview the whole batch for the prompt;
// the first correction vetoes holding the previous answer for all its members.
export function previewQqSteer(gateway, st, prev, claim, message) {
	const draft = st.qqDraft;
	if (!draft || !st.qqInput || !st.fromUs || st.foreignMixed || message.source.channelId !== st.channelId ||
		prev?.turn !== claim.turn || st.lastStepSource !== 'chat' ||
		(!draft.held && !st.images.length && (!st.text.trim() || SILENT_RE.test(st.text)))) return;
	const canHold = !st.shortInput?.recalled && (!draft.steers.size || st.stepNotice === 'qq-answer-held') &&
		holdForSupplement(st, message, gateway.masterQq(), st.channelId, gateway.behavior().outFilter, claim);
	draft.steers.set(message.id, claim);
	st.stepNotice = canHold ? 'qq-answer-held' : 'draft-replaced';
}

// ACP needs this preview before its independent context receives user/message.
export function replacingQqDraft(st, turn, id) {
	return st?.qqDraft?.events.length && st.qqDraft.steers.has(id) && st.stepNotice === 'draft-replaced' &&
		st.qqAdmitted?.turn === turn && !st.foreignMixed && !st.mixedInputs;
}

// Only an admitted user/message can move the last working answer into a hold.
// The legacy sticker fallback cannot authorize ordinary text supplements.
export function admitQqSupplement(gateway, sessionId, st, msg, kind) {
	if (kind !== SOURCE_QQ && !st.qqDraft) return;
	const draft = st.qqDraft ??= { events: [], steers: new Map() };
	const claim = draft.steers.get(msg.id) ?? st.reminderClaim;
	const bound = boundSession(gateway, sessionId);
	const held = !st.shortInput?.recalled && kind === SOURCE_QQ && st.stepNotice === 'qq-answer-held' && st.reminderClaim?.verified &&
		holdForSupplement(st, msg, gateway.masterQq(), bound, gateway.behavior().outFilter, claim);
	const prior = st.qqAdmitted;
	st.qqAdmitted = kind === SOURCE_QQ && admittedOwner(claim, msg, bound, gateway.masterQq()) ? claim : undefined;
	if (held) {
		if (held.text) (draft.held ??= { kind: 'final', parts: [] }).parts.push({ ...held, origin: draft.seq });
	} else {
		const reaction = !st.shortInput?.recalled && st.qqAdmitted && prior?.turn === claim.turn && prior.requestId !== claim.requestId &&
			stickerSupplement(msg, claim) && st.qqInput && !st.foreignMixed && !st.proactive &&
			st.channelId === msg.source.channelId && st.lastStepSource === 'chat' && !st.priorReplies.length && !st.images.length;
		if (reaction && draft.phase === 'legacy' && plainAnswer(st.text)) {
			draft.held = { kind: 'reaction', parts: [{ text: st.text, voiceRequested: st.askedVoice || st.voiceIn, origin: draft.seq }] };
		} else if (!reaction || draft.held?.kind !== 'reaction' || (st.text && !onlyStickerRefs(st.text))) draft.held = undefined;
	}
	draft.phase = undefined;
	draft.seq = undefined;
	return held;
}

// Keep the same array until owner-compaction has consumed the exact event IDs.
// A control-only [仅发前答] event belongs to the held answer on replacement.
function discard(st) {
	const draft = st.qqDraft;
	draft.held = undefined;
	if (!draft.events.length) return;
	(st.discardedQqDrafts ??= []).push(...draft.events);
	draft.events.length = 0;
}

export function settleQqInput(st, id, queued) {
	const draft = st.qqDraft;
	if (!draft) return;
	const steer = draft.steers.get(id);
	draft.steers.delete(id);
	if (!draft.events.length || !st.fromUs || st.foreignMixed || st.mixedInputs) return;
	if (st.lastStepSource === 'subagent') {
		// A settlement queues the current answer, a relay can replace it.
		// Earlier held answers never enter priorReplies.
		if (st.priorReplies[queued]?.text) draft.events.pop();
		discard(st);
	} else if (steer?.turn != null && draftTurn(st) === steer.turn && !draft.held &&
		st.stepNotice === 'draft-replaced') discard(st);
}

// Decide before step/end. Delivery consumes this decision without making a
// second content decision after the host has already closed the step.
export function settleQqAnswer(st, { seq, data }, { text, final, hasImages, hasTools } = {}) {
	const draft = st.qqDraft;
	if (!draft) return text;
	draft.steers.clear();
	draft.phase = undefined;
	// The last tracked event can belong to an earlier held answer. Never
	// infer the working draft's origin from that list or from matching text.
	draft.seq = undefined;
	if (data.interrupted) {
		discard(st);
		return '';
	}
	if (st.qqInput && !hasTools && !hasImages && text) {
		if (final) draft.phase = 'final';
		else if (!['chatgpt-siwc', 'openai'].includes(data.message?.source?.provider)) draft.phase = 'legacy';
	}
	// Match the visible text used by mergeReplySteps, including a silence
	// directive preceded by sticker collection or a closing marker.
	const controlText = st.qqAdmitted ? parseClosing(parseCollect(text).text).text : '';
	const directive = controlText.match(/^\[(整轮重答|仅发前答)\]/);
	if (directive) {
		if (directive[1] === '整轮重答') discard(st);
		text = text.replace(directive[0], '').trim();
	}
	if (draft.held && hasTools && draft.held.kind === 'final') {
		st.stepNotice = 'qq-answer-held';
		return text;
	}
	const silent = SILENT_RE.test(directive ? controlText.slice(directive[0].length) : controlText);
	if (draft.held) {
		const legacyAck = draft.phase === 'legacy' && (onlyStickerRefs(text) ||
			(draft.held.kind === 'final' && controlText === '[仅发前答]'));
		const adopt = draft.held.kind === 'final' && draft.phase === 'final';
		if ((!adopt && !legacyAck) || silent || stripModelTags(text).changed) discard(st);
	}
	// Only this turn's replaceable prose may be retired. Tool traffic and
	// progress have their own history and must never run twice after a steer.
	if (!silent && !hasTools && data.turn != null && draftTurn(st) === data.turn && Number.isSafeInteger(seq) && seq >= 0 &&
		(text || draft.held)) {
		draft.seq = seq;
		draft.events.push(seq);
	}
	return text;
}

export function takeQqPrefix(gateway, sessionId, st, row) {
	const held = st.qqDraft?.held;
	if (!held || !st.qqDraft.phase || !st.qqAdmitted || st.qqAdmitted !== st.reminderClaim ||
		!st.qqInput || st.foreignMixed || st.mixedInputs || st.recalled || st.shortInput?.recalled ||
		st.priorReplies?.length || st.channelId !== row.channel_id) return [];
	const bound = boundSession(gateway, sessionId);
	if (bound?.status !== 'active' || bound.id !== row.id || bound.session_id !== sessionId ||
		(st.qqAdmitted.bindingId != null && st.qqAdmitted.bindingId !== bound.id) ||
		!matchesOwnerQq(bound, st.channelId, gateway.masterQq())) return [];
	// The collapsed view can poll while a sticker is still being resolved.
	st.heldReceipt = gateway.inbound?.heldReceipts?.begin(st.qqAdmitted.requestId, sessionId, bound, st.channelId);
	return held.parts;
}
