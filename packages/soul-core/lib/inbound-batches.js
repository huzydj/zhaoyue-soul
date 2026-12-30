// Timers own a channel batch until handoff. Pending owner batches remain
// visible to DSH's stopping hook through attachment admission and followup.
import { warmBge } from './qq-bge.js';
import { quickOwnerMs } from './qq-batch.js';
import { deliveryFor } from './delivery-state.js';
import { clearOwnerTyping, typingBindingActive, typingDelay, waitForOwnerTyping } from './qq-input-status.js';
import { warmOwnerCatalog } from './siwc-gate.js';
import { batchTiming } from './qq-timing.js';
import { computeBatchDelayMs } from './gateway-util.js';
import { OWNER_BATCH_HANDOFF_MS } from './gateway-constants.js';
import { inboundRoute } from './chat-route.js';

const MAX_BATCH = 20;
const size = batch => batch.items.length + Number(batch.continuation);
const pending = (gateway, batch) => !gateway.stopped && gateway.inbound.batches.get(batch.channelId) === batch;

export function cancelActiveSends(gateway, channelId) {
	deliveryFor(gateway).cancelSends(channelId);
}

export function recallInbound(gateway, channelId, messageId, userId) {
	if (!messageId) return;
	gateway.inbound.revoke(channelId, messageId);
	gateway.replies?.recall(channelId, messageId);
	deliveryFor(gateway).recallInput(channelId, messageId);
	// A quick first line has already left batches, including when a
	// supplement is now queued. Honor its original recall window.
	const window = gateway.inbound.quick;
	if (window?.channelId === channelId && window.messageId === messageId && Date.now() < window.until) {
		window.recalled = true;
		clearOwnerTyping(gateway, channelId);
		gateway.note('recalled', { channelId, who: userId, reason: '短句已撤回，不单独回复' });
		return;
	}
	const batch = gateway.inbound.batches.get(channelId);
	if (!batch) return;
	const before = batch.items.length;
	batch.items = batch.items.filter(({ m }) => m.messageId !== messageId);
	if (batch.items.length === before) return;
	gateway.inbound.shadow?.finish(gateway, batch, true);
	gateway.note('recalled', { channelId, who: userId, reason: '对方撤回了，这条不回了' });
	if (batch.items.length === 0) {
		clearOwnerTyping(gateway, channelId);
		gateway.inbound.discard(batch);
	}
}

function handoff(gateway, batch, ownerPrivate) {
	const { channelId } = batch;
	gateway.inbound.handoff(batch);
	if (ownerPrivate && (batch.items.length >= 2 || batch.continuation)) gateway.inbound.lastBurst = { channelId, at: Date.now() };
	const timing = batchTiming(batch.items, batch.bge);
	if (timing && batch.quickMs) timing.values.quickMs = batch.quickMs;
	if (timing && batch.continuation) timing.values.quickFollow = 1;
	if (timing && batch.typingHeld) timing.values.typingHeld = 1;
	if (timing && batch.typingFollow) timing.values.typingFollow = 1;
	void gateway.dispatch(channelId, batch.items, timing, batch).then(delivered => {
		if (!delivered) batch.onDrop?.();
	}).catch((error) => {
		timing?.dispatchFailed();
		gateway.log('error', `[fish-soul] 转入会话失败（${channelId}）：${String(error instanceof Error ? error.message : error)}`);
		batch.onDrop?.(String(error));
	}).finally(() => gateway.inbound.finish(batch));
	gateway.inbound.shadow?.finish(gateway, batch);
}

function schedule(batch, delayMs, fn) {
	clearTimeout(batch.timer);
	batch.timer = setTimeout(fn, delayMs);
	batch.timer.unref?.();
}

// The short-message path is provisional. If its inputs change, return to
// the original deadline instead of extending the owner's wait.
function scheduleQuick(gateway, batch, quick, delayMs, { batchMs, batchMaxMs }, flush) {
	batch.quickMs = quick;
	gateway.inbound.embedding?.schedule(gateway, batch, quick);
	const until = Date.now() + delayMs;
	schedule(batch, quick, () => {
		if (!pending(gateway, batch)) return;
		const current = gateway.qqConfig();
		if (!batch.quickMs || (batch.bge?.started && !batch.bge.ready) ||
			!current.enabled || current.adaptiveBatch === false || current.batchMs !== batchMs ||
			current.batchMaxMs !== batchMaxMs || gateway.isPaused(batch.channelId) || quickOwnerMs(gateway, batch, false) !== quick) {
			batch.quickMs = 0;
			schedule(batch, Math.max(0, until - Date.now()), flush);
			return;
		}
		flush(until);
	});
}

export function enqueue(gateway, m, person, cfg, { interject = false, backfill = false, received, interrupted, preparing } = {}) {
	if (gateway.stopped) return;
	const delivery = deliveryFor(gateway);
	const wasSending = interrupted || delivery.isSending(m.channelId);
	const ownerInput = !backfill && m.chatType === 'private' && m.channelId === 'private:' + m.userId &&
		m.userId === gateway.masterQq();
	const ownerBili = m.chatType === 'private' && m.channelId === 'bili:' + m.userId && m.userId === cfg.masterUid;
	const draft = !backfill && wasSending &&
		delivery.cancelSends(m.channelId, undefined, ownerInput || ownerBili ? m.messageId : undefined);
	const ownerPrivate = ownerInput && cfg.adaptiveBatch !== false && cfg.batchMs > 0;
	let batch = gateway.inbound.batches.get(m.channelId);
	if (batch?.route && /^(private|bili):/.test(m.channelId) && !batch.route.current(batch.items)) {
		gateway.inbound.pause(m.channelId);
		batch = undefined;
	}
	if (batch === undefined) {
		const now = Date.now();
		const window = gateway.inbound.quick;
		const continuation = Boolean(ownerPrivate && window?.channelId === m.channelId && now < window.until);
		// The first line may already be in DSH. Keep the original burst
		// deadline and rhythm without ever queuing that line a second time.
		batch = { channelId: m.channelId, items: [], timer: null, route: inboundRoute(gateway, m.channelId),
			firstAt: continuation ? window.firstAt : now, continuation };
		if (m.inboxId) {
			const inbox = gateway.douyin?.inbox;
			batch.onDrop = (reason = '消息转入会话前已暂停或授权变更，请核实') => {
				batch.onDrop = undefined;
				try { inbox?.settle(batch.items.map(x => x.m.inboxId).filter(Boolean), false, reason); }
				catch (error) { gateway.log('warn', '[fish-soul] 抖音收件状态保存失败：' + String(error)); }
			};
		}
		gateway.inbound.batches.set(m.channelId, batch);
	}
	if (draft) batch.biliDraft = draft;
	if (ownerPrivate) {
		batch.ownerDelivery ??= Promise.withResolvers();
		batch.ownerDeadline = batch.firstAt + Math.max(cfg.batchMs, cfg.batchMaxMs ?? 20000);
		gateway.inbound.pendingOwner.add(batch);
		// A stopping hook can already be waiting on the input that was
		// transcribing when generation finished. Transfer it to this handoff.
		if (preparing) preparing.handoff = batch.ownerDelivery.promise;
	}
	const liveOwner = ownerInput && Number.isFinite(received);
	if (liveOwner && gateway.inbound.typing?.observed <= received) clearOwnerTyping(gateway, m.channelId);
	if (liveOwner && batch.typingHeld) batch.typingFollow = true;
	if (liveOwner && !batch.items.length && cfg.batchMs > 0) {
		warmOwnerCatalog(gateway, m.channelId);
		batch.bge = {};
		batch.bgeWarm = warmBge(gateway.getConfig()?.embedding, batch.bge);
	}
	batch.items.push({ m, person, interject, backfill, received: liveOwner ? received : undefined, queuedAt: performance.now() });
	if (batch.timer !== null) clearTimeout(batch.timer);
	batch.quickMs = 0;
	const flush = (quickUntil = 0) => {
		if (!pending(gateway, batch)) return;
		if (batch.typingHeld && !typingBindingActive(gateway, batch.typingHeld)) {
			gateway.inbound.cancelTypingWait(m.channelId);
			return;
		}
		if (ownerPrivate && liveOwner && size(batch) < MAX_BATCH) {
			const extra = typingDelay(gateway, m.channelId, batch.ownerDeadline);
			if (extra > 0) {
				batch.typingHeld = gateway.inbound.typing;
				batch.quickMs = 0;
				schedule(batch, extra, flush);
				return;
			}
		}
		if (quickUntil && batch.quickMs) {
			gateway.inbound.quick = { channelId: m.channelId, messageId: m.messageId, firstAt: batch.firstAt, until: quickUntil };
		}
		handoff(gateway, batch, ownerPrivate);
	};
	if (size(batch) >= MAX_BATCH || cfg.batchMs <= 0) { flush(); return; }
	const delayMs = cfg.adaptiveBatch === false ? cfg.batchMs : computeBatchDelayMs(batch.items, {
		baseMs: cfg.batchMs,
		maxTotalMs: cfg.batchMaxMs ?? 20000,
		chatType: m.chatType,
		ownerPrivate,
		ownerContinuation: batch.continuation,
		recentOwnerBurst: gateway.inbound.lastBurst?.channelId === m.channelId && Date.now() - gateway.inbound.lastBurst.at < 30_000,
		firstAt: batch.firstAt
	});
	if (delayMs <= 0) { flush(); return; }
	if (ownerPrivate && liveOwner && !batch.continuation && batch.items.length === 1) {
		const quick = quickOwnerMs(gateway, batch, wasSending);
		if (quick && quick < delayMs) {
			scheduleQuick(gateway, batch, quick, delayMs, cfg, flush);
			return;
		}
	}
	if (liveOwner) gateway.inbound.embedding?.schedule(gateway, batch, delayMs);
	schedule(batch, delayMs, flush);
	gateway.inbound.shadow?.queued(gateway, batch, delayMs, wasSending);
}

/** 先让已入队的新消息用 steer 续上，避免 DSH 在合批计时期间把旧草稿当最终回复。 */
export async function waitForOwnerBatch(gateway, { agent, signal }) {
	const turn = gateway.replies.get(agent.id);
	if (gateway.stopped || !turn?.fromUs || !turn.qqInput || turn.desktopPet || signal.aborted ||
		turn.channelId !== `private:${gateway.masterQq()}` || typeof agent.steer !== 'function') return;
	// Begin generation early, but a very fast answer must still allow a
	// second line in the original window to steer this same turn.
	const window = gateway.inbound.quick;
	if (window?.channelId === turn.channelId && window.until > Date.now()) {
		if (!await gateway.sleepAbortable(window.until - Date.now(), signal) || gateway.stopped) return;
	}
	if (signal.aborted || gateway.replies.get(agent.id) !== turn) return;
	if (gateway.inbound.typing && !gateway.inbound.pendingOwner.size) {
		await waitForOwnerTyping(gateway, turn, agent.id, signal);
		if (gateway.stopped || signal.aborted || gateway.replies.get(agent.id) !== turn ||
			turn.channelId !== 'private:' + gateway.masterQq()) return;
	}
	const batches = gateway.inbound.ownerHandoffs(turn.channelId);
	if (batches.length === 0) return;
	// 图片和视频等预处理不能把旧轮无限挂起。
	const remaining = Math.max(...batches.map((batch) => batch.ownerDeadline)) + OWNER_BATCH_HANDOFF_MS - Date.now();
	if (remaining <= 0) return;
	await new Promise((resolve) => {
		const finish = () => {
			clearTimeout(timer);
			signal.removeEventListener('abort', finish);
			resolve();
		};
		const timer = setTimeout(finish, remaining);
		timer.unref?.();
		signal.addEventListener('abort', finish, { once: true });
		void Promise.all(batches.map((batch) => batch.ownerDelivery.promise)).then(finish);
	});
}
