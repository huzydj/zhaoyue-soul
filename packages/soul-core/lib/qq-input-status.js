import { ownerQqBinding } from './qq-owner-binding.js';
import { bindingSnapshot, boundSession, sameBinding } from './session-binding.js';

// In the phone trace the next message followed the typing notice by 3258 ms.
// Type 2 was duplicated, sometimes still labelled "typing", and could precede
// delivery. Only type 1 is positive evidence. Silence never shortens a timer.
const HOLD_MS = 4500;

function enabled(cfg) {
	return process.env.FISH_QQ_TYPING_WAIT !== '0' && cfg.enabled &&
		cfg.adaptiveBatch !== false && cfg.batchMs > 0;
}

function binding(gw, channelId) {
	if (gw.stopped || channelId !== 'private:' + gw.masterQq() ||
		gw.isPaused(channelId, { cleanup:false })) return;
	const row = ownerQqBinding(gw, channelId);
	if (!Number.isSafeInteger(row?.id)) return;
	if (sameBinding(boundSession(gw, row.session_id), bindingSnapshot(row))) return row;
}

export function typingBindingActive(gw, state) {
	try {
		if (!gw.qqConfig().enabled) return false;
		return sameBinding(binding(gw, state.channelId), state);
	} catch { return false; }
}

export function clearOwnerTyping(gw, channelId) {
	gw.inbound?.clearTyping(channelId);
}

export function noteOwnerTyping(gw, ev, cfg) {
	if (!enabled(cfg) || ![1, '1'].includes(ev.event_type) ||
		![null, undefined, 0, '0'].includes(ev.group_id)) return;
	const owner = gw.masterQq(), self = String(gw.channel.selfId ?? '');
	if (!owner || !self || owner === self || String(ev.user_id) !== owner ||
		(ev.self_id != null && String(ev.self_id) !== self)) return;
	const now = Date.now();
	if (ev.time != null && (!Number.isFinite(Number(ev.time)) || Math.abs(now - Number(ev.time) * 1000) > HOLD_MS)) return;
	const channelId = 'private:' + owner;
	const row = binding(gw, channelId);
	if (!row) return;
	const turn = gw.replies.get(row.session_id);
	// dispatch removes a batch from batches before attachment admission. It
	// stays pending until handoff, then the payload id bridges the inbox wait.
	const live = [...gw.inbound.pendingOwner].some(batch => batch.channelId === channelId &&
		batch.items.length && batch.items.every(({ m, backfill, received }) =>
			!backfill && Number.isFinite(received) && m.channel === 'qq' && m.chatType === 'private' &&
			m.channelId === channelId && m.userId === owner));
	const queued = gw.inbound.payload?.session === row.session_id && gw.inbound.payload.until > now;
	const generating = turn?.liveOwnerQq && turn.fromUs && turn.qqInput && turn.channelId === channelId &&
		!turn.foreignMixed && !turn.desktopPet && !turn.proactive && !turn.shortInput?.recalled;
	if (!live && !queued && !generating) return;
	let state = gw.inbound.typing;
	if (state?.channelId !== channelId || !sameBinding(row, state)) {
		clearOwnerTyping(gw);
		state = gw.inbound.typing = { channelId, ...bindingSnapshot(row), wake: new AbortController() };
	}
	state.until = now + HOLD_MS;
	state.observed = performance.now();
}

export function typingDelay(gw, channelId, deadline, session) {
	const state = gw.inbound.typing;
	if (!state || state.channelId !== channelId || (session && session !== state.session)) return 0;
	const ms = Math.min(state.until, deadline) - Date.now();
	if (ms <= 0 || !enabled(gw.qqConfig())) return 0;
	return typingBindingActive(gw, state) ? ms : 0;
}

// Run while DSH can still accept a steer. The first real enqueue wakes us
// only after registering ownerDelivery. Never abort a send on a notice.
export async function waitForOwnerTyping(gw, turn, session, signal) {
	const start = Date.now(), deadline = start + HOLD_MS;
	while (!signal.aborted && !gw.stopped && gw.replies.get(session) === turn && turn.liveOwnerQq &&
		!turn.foreignMixed && !turn.proactive && !turn.shortInput?.recalled && !gw.inbound.pendingOwner.size) {
		const ms = typingDelay(gw, turn.channelId, deadline, session);
		if (!ms) break;
		turn.typingHeld = gw.inbound.typing;
		const wake = gw.inbound.typing.wake.signal;
		if (!await gw.sleepAbortable(ms, AbortSignal.any([signal, wake]))) break;
	}
	const elapsed = Date.now() - start;
	if (turn.typingHeld && elapsed > 0 && turn.qqTiming) {
		turn.qqTiming.values.typingWaitMs = (turn.qqTiming.values.typingWaitMs ?? 0) + elapsed;
	}
}
