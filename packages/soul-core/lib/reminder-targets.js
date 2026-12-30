// DSH keeps the schedule id through edits and session moves. Its task schema
// is strict and the prompt is visible to the model, so keep the address here.
import { getKv, setKv } from './storage/kv.js';
import { masterQq } from './channel-settings.js';
import { QQ_REMINDER_PREFIX } from './gateway-constants.js';

const originsKey = 'qq.reminder-origins';
const targetKey = id => 'qq.reminder-target.' + id;
const privateQq = /^private:\d{5,12}$/;
export const isScheduleId = id => typeof id === 'string' && /^schedule-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id);
export const missingTarget = '无法确认原 QQ 收件人，未投递。请核对原定时任务，取消旧单后在目标 QQ 私聊重新设置。';

// A reserved new_once id and involvedSessionIds are not delivery authority.
// Like the host decoder, only consult the old binding if target is absent.
export function scheduleSession(task) {
	if (task?.target === undefined) return task?.sessionId;
	if (task.target?.kind === 'session') return task.target.sessionId;
}

const dailyFields = new Map([
	['FREQ', /^DAILY$/], ['INTERVAL', /^1$/], ['BYHOUR', /^(?:[01]?\d|2[0-3])$/],
	['BYMINUTE', /^[0-5]?\d$/], ['BYSECOND', /^[0-5]?\d$/]
]);

// The Web editor spells out the local hour and minute. Accept a single
// time every day, not COUNT=1 alarms, multiple runs or a filtered calendar.
export function dailyMorningRecord(record) {
	if (record?.kind === 'daily') return true;
	if (record?.kind !== 'rrule') return false;
	const rule = /^DTSTART[^\r\n]+\r?\nRRULE:([^\r\n]+)$/.exec(record.rrule)?.[1];
	if (!rule) return false;
	const fields = new Set();
	for (const part of rule.split(';')) {
		const [key, value, extra] = part.split('=');
		if (extra !== undefined || fields.has(key) || !dailyFields.get(key)?.test(value)) return false;
		fields.add(key);
	}
	return fields.has('FREQ');
}

// For OwnerBindings' serialized handoff. A delivery already made stays on
// its historical session. Only future deliveries follow the new binding.
export function movedOwnerSchedule(task, ownerIds, sessionId) {
	const previous = scheduleSession(task);
	if (task?.status !== 'active' || !previous || previous === sessionId ||
		!ownerIds.has(previous) || !ownerIds.has(sessionId)) return;
	if (task.target === undefined) return { ...task, sessionId };
	const now = Date.now();
	return {
		...task, target: { kind: 'session', sessionId },
		involvedSessionIds: [...new Set([...(task.involvedSessionIds ?? []), previous, sessionId])],
		updatedAt: new Date(task.updatedAt ? Math.max(now, Date.parse(task.updatedAt) + 1) : now).toISOString()
	};
}

// A configured but temporarily disconnected QQ can still queue reminders.
export function qqReminderAddress(gateway, config = gateway.getConfig()) {
	const target = 'private:' + masterQq(config);
	return config.qq?.enabled === true && privateQq.test(target) && !gateway?.isPaused?.(target, { cleanup: false }) ? target : '';
}

export function qqReminderReady(gateway, claim, target = qqReminderAddress(gateway)) {
	if (!target || !claim?.reminderChannelId) return false;
	// A QQ request keeps its physical origin. Local requests must never acquire
	// a QQ address that was absent or different at admission.
	return target === claim.reminderChannelId || (claim.origin === 'qq' && !gateway.isPaused(claim.reminderChannelId, { cleanup: false }));
}

export const qqReminderPrompt = prompt => typeof prompt === 'string' && prompt.trimStart().startsWith(QQ_REMINDER_PREFIX);

function pinReminderTarget(db, id, channelId) {
	if (!isScheduleId(id) || !privateQq.test(channelId)) return false;
	db.prepare('INSERT OR IGNORE INTO kv (key, value) VALUES (?, ?)').run(targetKey(id), JSON.stringify(channelId));
	return getKv(db, targetKey(id)) === channelId;
}

// A create can already be due when it reaches DSH's write queue. Its inbox
// event may run before the tool returns the new id. Only delay a matching
// envelope until the write settles. The prompt never identifies a recipient.
const creating = new WeakMap();

export async function createQqReminder(gateway, exec, channelId, next) {
	const pending = creating.get(gateway.db) ?? new Set();
	creating.set(gateway.db, pending);
	const write = { sessionId: exec.agent.id, prompt: exec.arguments.prompt.trim(), early: new Set() };
	pending.add(write);
	let pinned = false;
	try {
		const result = await next();
		const value = result?.value;
		if (result?.isError || !value?.id || value.code) return result;
		pinned = scheduleSession(value) === write.sessionId && value.prompt === write.prompt &&
			pinReminderTarget(gateway.db, value.id, channelId);
		if (pinned) return result;
		gateway.log?.('warn', '[fish-soul] ' + missingTarget);
		return { isError: true, error: { message: missingTarget }, content: [{ type: 'text', text: missingTarget }] };
	} finally {
		pending.delete(write);
		if (pinned) {
			for (const message of write.early) gateway.queueScheduledQqReminder(write.sessionId, message);
		}
	}
}

// Called inside the same transaction that promotes proven private owner
// rows to hub. Never reconstruct this link from the current account settings.
export function rememberReminderOrigins(db, legacy) {
	const origins = getKv(db, originsKey, []);
	for (const row of legacy) {
		if (row.channel === 'qq' && privateQq.test(row.channel_id)) {
			origins.push({ sessionId: row.session_id, bindingId: row.id, channelId: row.channel_id, pending: true });
		}
	}
	if (origins.length) setKv(db, originsKey, origins);
}

export function legacyReminderBinding(db, channelId) {
	const bindings = db.prepare(`SELECT session_id AS sessionId, id AS bindingId FROM chat_session
		WHERE channel='qq' AND channel_id=? LIMIT 2`).all(channelId);
	bindings.push(...getKv(db, originsKey, []).filter(origin => origin.channelId === channelId));
	if (bindings.length === 1) return bindings[0];
}

export function pinnedReminderTarget(db, id) {
	const saved = getKv(db, targetKey(id), null, '');
	if (saved === null) return null;
	return typeof saved === 'string' && privateQq.test(saved) ? saved : '';
}

export function reminderTarget(db, id, sessionId, prompt, message) {
	const saved = pinnedReminderTarget(db, id);
	if (saved !== null) return saved;
	for (const write of creating.get(db) ?? []) {
		if (write.sessionId !== sessionId || write.prompt !== prompt) continue;
		if (message) write.early.add(message);
		return;
	}

	// The first delivery can precede startup sync. A per-task receipt can
	// also survive an earlier upgrade that already discarded the QQ row.
	const candidates = new Set();
	for (const origin of getKv(db, originsKey, [])) {
		if (origin.pending && origin.sessionId === sessionId) candidates.add(origin.channelId);
	}
	for (const { key } of db.prepare("SELECT key FROM kv WHERE key GLOB 'qq.scheduled-reminders.*'").all()) {
		const receipt = getKv(db, key)?.[id];
		if (Number.isSafeInteger(receipt?.outboxId) && receipt.outboxId > 0 && Number.isFinite(receipt.at)) {
			candidates.add('private:' + key.slice('qq.scheduled-reminders.'.length));
		}
	}
	const [target] = candidates;
	if (candidates.size === 1 && pinReminderTarget(db, id, target)) return target;
	// Conflicting evidence must not turn into a unique match when a receipt
	// ages out or the migration finishes.
	if (candidates.size > 1) setKv(db, targetKey(id), '');
	return '';
}

// Consume legacy evidence before moving any task. A later task created on
// this hub must never inherit the former private chat's address.
export function recoverReminderTargets(db, tasks, ownerIds, log) {
	for (const [id, task] of tasks.entries()) {
		const session = scheduleSession(task);
		if (task?.status !== 'active' || !ownerIds.has(session) ||
			typeof task.record?.prompt !== 'string' || !task.record.prompt.startsWith(QQ_REMINDER_PREFIX) || !isScheduleId(id)) continue;
		if (reminderTarget(db, id, session, task.record.prompt) === '') log('warn', `[fish-soul] ${id} ${missingTarget}`);
	}
	const origins = getKv(db, originsKey, []);
	if (origins.some(origin => origin.pending)) {
		for (const origin of origins) origin.pending = false;
		setKv(db, originsKey, origins);
	}
}
