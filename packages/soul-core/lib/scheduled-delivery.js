// QQ schedule delivery has two distinct receipts. A literal reminder is queued
// once per occurrence. A morning handoff can authorize the registered draw tool
// only after the DSH scheduler has committed the delivery to the original session.
import { civilStamp } from './civil-time.js';
import { resolveImageFile } from './gateway-media.js';
import { findChatSessionBySessionId } from './storage/sessions.js';
import { getKv, setKv } from './storage/kv.js';
import { extractInlineImages } from './channels/vendor/qq-bridge.js';
import { service } from './gateway-util.js';
import { recentConfirmedShare } from './owner-social.js';
import { activeOwnerBinding, matchesOwnerQq } from './session-binding.js';
import { OWNER_WEB_CHANNEL_ID, QQ_REMINDER_PREFIX, QQ_REMINDER_HISTORY_MS } from './gateway-constants.js';
import { dailyMorningRecord, isScheduleId, legacyReminderBinding, missingTarget, pinnedReminderTarget, reminderTarget, scheduleSession } from './reminder-targets.js';

function morningDraw(gateway) {
	let selected;
	for (const tool of gateway.extensions?.ownerTools() ?? []) {
		if (tool.role !== 'draw' || !tool.allowInMorning || !tool.morningScheduleId) continue;
		try {
			const id = tool.morningScheduleId();
			if (!isScheduleId(id)) continue;
			if (selected) return; // One morning slot per instance. Never choose by registration order.
			selected = { id, tool };
		} catch { return; }
	}
	return selected;
}

export function morningTaskId(gateway) {
	return morningDraw(gateway)?.id;
}

function dailyMorning(task, sessionId) {
	if (task?.status !== 'active' || scheduleSession(task) !== sessionId) return false;
	return dailyMorningRecord(task.record);
}

function morningMatch(gateway, message) {
	const entries = scheduledQqReminders(message);
	if (!message?.id || !entries.length) return;
	// DSH batches simultaneous rules for the same session into one message.
	// Only the configured daily task can supply the drawing receipt.
	const draw = morningDraw(gateway);
	if (!draw) return;
	const matches = entries.filter(entry => entry?.schedule_id === draw.id);
	if (matches.length !== 1) return;
	const [item] = matches;
	if (typeof item.reminder_prompt !== 'string' || !Number.isFinite(Date.parse(item.occurrence_at))) return;
	return { item, drawTool: draw.tool };
}

export function morningCandidate(gateway, message) {
	return morningMatch(gateway, message)?.item;
}

export async function morningReceipt(gateway, sessionId, message, signal) {
	const match = morningMatch(gateway, message);
	if (!match) return;
	const { item, drawTool } = match;
	const schedule = service(gateway.ctx, 'schedule');
	const binding = gateway.chatForSession(sessionId)?.id;
	if (!schedule?.getDomain || !Number.isSafeInteger(binding) || signal?.aborted) return;
	let timer;
	try {
		const domain = await Promise.race([schedule.getDomain(), new Promise(resolve => {
			timer = setTimeout(resolve, 1500);
		})]);
		const tasks = domain?.table('tasks');
		if (!tasks?.get) return;
		const proof = { tasks, item, messageId: message.id, binding };
		// Only this live claim can use the registration. Keep it out of copied or serialized receipts.
		Object.defineProperty(proof, 'drawTool', { value: drawTool });
		// The host queues the message, flushes its session, then commits lastDelivery.
		for (let i = 0; i < 40 && !signal?.aborted; i++) {
			const task = tasks.get(item.schedule_id);
			if (!dailyMorning(task, sessionId) ||
				task.record?.prompt !== item.reminder_prompt) return;
			if (task.lastDelivery?.messageId === message.id) return proof;
			await new Promise(resolve => setTimeout(resolve, 50));
		}
	} catch { /* A failed scheduler lookup is not a delivery receipt. */ }
	finally { clearTimeout(timer); }
}

export function verifiedMorning(gateway, sessionId, proof, bindingId) {
	if (!proof || proof.binding !== bindingId) return false;
	const row = activeOwnerBinding(gateway, sessionId, bindingId);
	if (!row) return false;
	const { tasks, item, messageId } = proof;
	const draw = morningDraw(gateway);
	if (!draw || draw.tool !== proof.drawTool || draw.id !== item.schedule_id) return false;
	let task;
	try { task = tasks.get(item.schedule_id); }
	catch { return false; } // The scheduler may have stopped since the turn was admitted.
	const receipt = task?.lastDelivery;
	const deliveredTo = receipt?.targetSessionId ?? (task?.target === undefined ? task?.sessionId : undefined);
	const age = Date.now() - Date.parse(receipt?.deliveredAt);
	const bound = 'private:' + gateway.masterQq();
	const active = gateway.replies.channel(sessionId);
	return Boolean(matchesOwnerQq(row, bound, gateway.masterQq()) && (!active || active === bound) &&
		gateway.qqConfig().enabled && !gateway.isPaused(bound) && gateway.sessionOpenFor(bound) &&
		dailyMorning(task, sessionId) && deliveredTo === sessionId &&
		task.record.id === item.schedule_id &&
		task.record.prompt === item.reminder_prompt && receipt?.messageId === messageId &&
		receipt.scheduledAt === item.occurrence_at && Date.parse(item.occurrence_at) <= Date.now() &&
		age >= 0 && age <= 3600_000);
}

export function queueScheduledQqReminder(gateway, sessionId, message) {
	const reminders = scheduledQqReminders(message);
	if (gateway.stopped || reminders.length === 0) return;
	const row = gateway.ownerAnchorSession();
	if (!row || row.session_id !== sessionId) return;
	const master = gateway.masterQq();
	const now = Date.now();
	const key = `qq.scheduled-reminders.${master}`;
	gateway.db.exec('BEGIN IMMEDIATE');
	try {
		const receipts = getKv(gateway.db, key, {});
		for (const [id, receipt] of Object.entries(receipts)) {
			if (now - receipt.at > Math.max(QQ_REMINDER_HISTORY_MS, gateway.outbox.windowMs())) delete receipts[id];
		}
		let added = 0;
		for (const entry of reminders) {
			const id = entry?.schedule_id;
			const prompt = entry?.reminder_prompt;
			if (!isScheduleId(id) || typeof prompt !== 'string' || !prompt.startsWith(QQ_REMINDER_PREFIX)) continue;
			const rawText = prompt.slice(QQ_REMINDER_PREFIX.length).trim();
			const at = Date.parse(entry.occurrence_at);
			if (!rawText || !Number.isFinite(at) || at > now || now - at > gateway.outbox.windowMs()) continue;
			const channelId = reminderTarget(gateway.db, id, sessionId, prompt, message);
			if (channelId === undefined) continue; // Waiting for a create receipt.
			if (!channelId || channelId !== 'private:' + master || !gateway.qqConfig().enabled || gateway.isPaused(channelId)) {
				const reason = !channelId ? missingTarget : '原 QQ 不可用，未投递。请恢复原主人 QQ 和通道，核对本次提醒后按需重设。';
				gateway.log?.('warn', `[fish-soul] ${id} ${reason}`);
				gateway.note?.('failed', { title: 'QQ 定时提醒', reason: `${id} ${reason}` });
				continue;
			}
			if ((receipts[id]?.at ?? 0) >= at) continue;
			const payload = buildScheduledQqReminder(gateway, rawText, row.workspace_path);
			if (payload.segs.length === 0) continue;
			const outboxId = gateway.outbox.enqueue({
				channelId, title: row.title, text: payload.text, segs: payload.segs,
				meta: { kind: 'qq-reminder', scheduleId: id, sessionId, bindingId: row.id, occurrenceAt: at }
			});
			receipts[id] = { at, outboxId };
			added++;
		}
		if (added > 0) setKv(gateway.db, key, receipts);
		gateway.db.exec('COMMIT');
		return added;
	} catch (error) {
		gateway.db.exec('ROLLBACK');
		throw error;
	}
}

export function buildScheduledQqReminder(gateway, rawText, workspacePath) {
	const picked = extractInlineImages(rawText);
	const images = [];
	for (const g of picked.图) {
		const seg = resolveImageFile(gateway, g.value, workspacePath);
		if (seg !== null) images.push(seg);
	}
	const text = picked.净文字;
	const segs = [...(text ? [{ type: 'text', data: { text } }] : []), ...images];
	return { text: text || (images.length > 0 ? '[图片]' : ''), segs };
}

export function validateScheduledQqDelivery(gateway, row) {
	let meta = row.meta;
	if (meta?.kind !== 'qq-reminder') {
		// 旧版队列只在提醒收条里保存 outboxId。只有唯一的历史绑定可以补出原会话。
		const unverified = '旧消息没有原会话凭据，请核实后重新发送';
		if (meta?.kind || !row.channel_id.startsWith('private:')) return unverified;
		const stored = getKv(gateway.db, `qq.scheduled-reminders.${row.channel_id.slice(8)}`, {});
		const receipts = Object.values(stored).filter(entry => entry?.outboxId === row.id);
		if (receipts.length !== 1) return unverified;
		const binding = legacyReminderBinding(gateway.db, row.channel_id);
		if (!binding) return '旧 QQ 提醒的原会话无法确认，请核实后重新设置';
		meta = { ...binding, occurrenceAt: receipts[0].at };
	}
	const master = gateway.masterQq();
	const current = gateway.ownerAnchorSession();
	if (gateway.stopped || !master || row.channel_id !== `private:${master}` || !gateway.qqConfig().enabled ||
		gateway.isPaused(row.channel_id) || !current) {
		return 'QQ 提醒已暂停或收件人已变更，请恢复原主人 QQ 并核对提醒';
	}
	const original = findChatSessionBySessionId(gateway.db, meta.sessionId);
	if (!original || (meta.bindingId !== undefined && original.id !== meta.bindingId)) return 'QQ 提醒原绑定已失效';
	if (meta.scheduleId !== undefined && (!isScheduleId(meta.scheduleId) || !Number.isSafeInteger(meta.bindingId) ||
		pinnedReminderTarget(gateway.db, meta.scheduleId) !== row.channel_id)) return missingTarget;
	// A queued literal can survive an owner handoff, but never a reused
	// activation id, an unproven route, or an unrelated private session.
	if (current.session_id !== meta.sessionId && !(meta.scheduleId && original.status === 'retired' &&
		original.channel === 'hub' && original.channel_id === OWNER_WEB_CHANNEL_ID)) {
		return 'QQ 提醒的主人会话已变更';
	}
	const age = Date.now() - meta.occurrenceAt;
	if (!Number.isFinite(age) || age < 0 || age > gateway.outbox.windowMs()) return 'QQ 提醒超过投递时限';
	return '';
}

export function recentQqShare(gateway, channelId) {
	const master = gateway.masterQq();
	if (!master || channelId !== `private:${master}`) return '';
	const row = recentConfirmedShare(gateway.db, channelId);
	if (!row) return '';
	const time = civilStamp(row.receipt_real_at).slice(0, 16).replace('T', ' ');
	return `${time}，QQ 接口已确认发出，正文 ${JSON.stringify(row.reason)}，链接 ${row.share_url}`;
}

export function recentQqReminder(gateway, channelId) {
	const master = gateway.masterQq();
	if (!master || channelId !== `private:${master}`) return '';
	const receipts = Object.values(getKv(gateway.db, `qq.scheduled-reminders.${master}`, {}));
	const latest = receipts.sort((a, b) => b.at - a.at || b.outboxId - a.outboxId)[0];
	if (!latest || Date.now() - latest.at > QQ_REMINDER_HISTORY_MS) return '';
	const row = gateway.db.prepare('SELECT status, text FROM outbox WHERE id = ? AND channel_id = ?').get(latest.outboxId, channelId);
	if (!row) return '';
	const status = {
		queued: '已入队，等待 QQ 发送',
		sending: '发送中，未确认',
		sent: 'QQ 接口已确认发送（未确认已读）',
		expired: '超时未发送',
		cancelled: '已取消投递',
		gave_up: '发送未确认，已停止重试',
		unknown: '发送结果不确定'
	}[row.status];
	return status ? `${civilStamp(latest.at).slice(0, 16).replace('T', ' ')}，${status}，正文 ${JSON.stringify(row.text.slice(0, 120))}` : '';
}

/** Only the DSH scheduler's JSON fields can opt in to a literal QQ reminder. */
function scheduledQqReminders(message) {
	if (message?.role !== 'user' || message.source?.kind !== 'schedule' || !Array.isArray(message.content) || message.content.length !== 1) return [];
	const [block] = message.content;
	if (block?.type !== 'text' || typeof block.text !== 'string') return [];
	const [header, origin, ...fields] = block.text.split('\n');
	if (origin !== 'This is a scheduled message from the user') return [];
	const readField = (line, prefix) => {
		if (!line?.startsWith(prefix)) throw new Error('Unexpected schedule framing');
		return JSON.parse(line.slice(prefix.length));
	};
	try {
		if (header === '[SCHEDULE REMINDER]' && fields.length === 3 && fields[1].startsWith('occurrence_at: ')) {
			return [{
				schedule_id: readField(fields[0], 'schedule_id_json: '),
				occurrence_at: fields[1].slice('occurrence_at: '.length),
				reminder_prompt: readField(fields[2], 'reminder_prompt_json: ')
			}];
		}
		if (header === '[SCHEDULE REMINDER BATCH]' && fields.length === 1) {
			const entries = readField(fields[0], 'reminders_json: ');
			return Array.isArray(entries) ? entries : [];
		}
	} catch { /* A changed or malformed host envelope has no QQ destination. */ }
	return [];
}
