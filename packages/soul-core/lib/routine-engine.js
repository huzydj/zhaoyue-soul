import { SOURCE_DESKTOP_PET, SOURCE_QQ, SOURCE_ROOM_VOICE } from '@zhaoyue-soul/shared/channel-hints';
// These routines use the owner's real local clock, independent of the persona's virtual clock.
// The caller must verify the claimed speaker and source before passing a turn to observeRoutineInput.
import { zonedTime, shiftDate } from './civil-time.js';
import { randomUUID } from 'node:crypto';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const WAKE = 'workdayWakeup';
const EVENING = 'eveningWinddown';
const authorizedOrigins = new Set(['qq', 'web', 'room-voice', 'desktop-pet', SOURCE_QQ, SOURCE_ROOM_VOICE, SOURCE_DESKTOP_PET]);
const schemaReady = new WeakSet();

export function ensureRoutineSchema(db) {
	if (schemaReady.has(db)) return;
	db.exec(`
		CREATE TABLE IF NOT EXISTS routine_occurrence (
			occ_key TEXT PRIMARY KEY, routine TEXT NOT NULL, service_date TEXT NOT NULL,
			state TEXT NOT NULL DEFAULT 'armed', touched_at INTEGER NOT NULL,
			claim_id TEXT, chat_at INTEGER, chat_day TEXT, chat_result TEXT,
			push_at INTEGER, push_result TEXT, response_at INTEGER
		);
		CREATE INDEX IF NOT EXISTS idx_routine_chat_at ON routine_occurrence(chat_at);
		CREATE INDEX IF NOT EXISTS idx_routine_push_at ON routine_occurrence(push_at);
		CREATE TABLE IF NOT EXISTS routine_preference (
			routine TEXT PRIMARY KEY, disabled INTEGER NOT NULL DEFAULT 0, push_paused INTEGER NOT NULL DEFAULT 0, resumed_at INTEGER NOT NULL DEFAULT 0
		);
		CREATE TABLE IF NOT EXISTS routine_shadow_log (
			occ_key TEXT NOT NULL, reason TEXT NOT NULL, at INTEGER NOT NULL,
			PRIMARY KEY (occ_key, reason)
		);
	`);
	// If the caller rolls back its transaction the tables may disappear with it.
	if (!db.isTransaction) schemaReady.add(db);
}

function transaction(db, fn) {
	ensureRoutineSchema(db);
	const nested = db.isTransaction;
	db.exec(nested ? 'SAVEPOINT fish_routine' : 'BEGIN IMMEDIATE');
	try {
		const result = fn();
		db.exec(nested ? 'RELEASE fish_routine' : 'COMMIT');
		return result;
	} catch (err) {
		db.exec(nested ? 'ROLLBACK TO fish_routine; RELEASE fish_routine' : 'ROLLBACK');
		throw err;
	}
}

function minutes(value) {
	if (typeof value !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value)) return null;
	return Number(value.slice(0, 2)) * 60 + Number(value.slice(3));
}

function localTime(now) {
	const t = zonedTime(now);
	return { date: t.toPlainDate().toString(), minute: t.hour * 60 + t.minute };
}

export function windowFor(cfg, routine, now) {
	const setting = cfg?.[routine];
	if (setting?.enabled !== true) return null;
	const start = minutes(setting.start), end = minutes(setting.end);
	if (start === null || end === null || start === end) return null;
	const { date, minute } = localTime(now);
	const wraps = end < start;
	const serviceDate = wraps && minute < end ? shiftDate(date, -1) : date;
	const inside = wraps ? minute >= start || minute < end : minute >= start && minute < end;
	if (routine === WAKE) {
		const weekday = new Date(serviceDate + 'T00:00:00Z').getUTCDay();
		const hasDate = dates => Array.isArray(dates) && dates.includes(serviceDate);
		if (hasDate(setting.skipDates) || ((weekday === 0 || weekday === 6) && !hasDate(setting.extraDates))) return null;
	}
	return { routine, inside, minute, start, end, serviceDate, occKey: routine + ':' + serviceDate };
}

// Only direct, present-tense owner speech counts. Quoted material, questions and accounts of other people are common here.
const quotedOrQuestion = /[“”「」『』"‘’？?]|(?:[：:]|(?:说|问|唱|读)(?:了)?[，,])|(?:怎么|是不是|要不要|[吗么嘛][。！!]*$)/;
const indirectTime = /昨天|昨晚|上次|当时|以前我|明早|明天|要是|如果/;
const otherSpeaker = /他说|她说|我(?:爸|妈|朋友|同事|室友)|同事说|有人说|比如说|(?:听|你)说过/;
const absorbed = /难受|委屈|烦死|烦透|焦虑|崩溃|生气|受气|好烦|认真说|还想(?:说|聊)|还没(?:说|讲)完|先听我说|别打断|还要接着|还得搞清楚|报错|调试|堆栈|接口|驱动|固件|电路|编译|这个问题|https?:\/\/|\x60/;
const wakeStuck = /^(?:(?:我|人|我人)(?:现在|今天)?|现在|今天)?(?:又|还|真的|实在)?(?:在(?:床上|被窝(?:里)?)(?:躺着|赖着|起不来|不想动)?|赖(?:床|在床上)|起不来(?:床)?|不想起床|躺着不想动)[呢啊呀了啦哦]*$/;
// A common spoken sentence puts the alarm and the present-tense self-report in one clause.
const wakeAlarm = /^(?:完了)?(?:我(?:的)?)?闹钟(?:都|又|已经)?响(?:过|了)?(?:[一二两三四五六七八九十几\d]+(?:次|遍)|好几(?:次|遍))(?:了)?(?:我|人|我人)?还(?:在(?:床上|被窝里?)(?:躺着|赖着)?|没起(?:床)?)[呀啊呢啦了]*$/;
const wakeDone = /^(?:我(?:现在)?|人)?(?:已经|刚刚|刚|早就)?(?:起了|起来了|起床了|出门了|到公司了|在找袜子)[呢啊呀啦哦]*$/;
const closing = /^(?:我(?:现在)?|现在)?(?:准备(?:关电脑|收工|收摊|去洗漱)(?:了)?|收工了|收摊了|(?:先|打算)收工|关电脑了|困死了|好困|眼睛睁不开了|玩完这把(?:就)?去洗(?:漱)?)[呢啊呀啦哦]*$/;
const eveningDone = /^(?:我(?:现在)?|现在)?(?:已经|刚刚|刚)?(?:洗漱完了?|洗完了|上床了|躺下了|晚安|睡了|去睡了)[呢啊呀啦哦]*$/;
const forever = /^(?:你)?(?:以后|今后)(?:早上|晚上)?(?:都)?(?:别|不要|不用)(?:再)?(?:催|叫|提醒|管)(?:我)?(?:起床|睡觉|睡不睡|洗漱)[啦了吧哦。！!]*$/;
const restore = /^(?:以后)?(?:恢复|重新开启|重新打开)(?:早上|晚间|晚上)?(?:起床|收尾|睡觉)(?:的)?提醒[啦了吧哦。！!]*$/;
const muteEvening = /^(?:今天晚上|今晚|今夜)(?:你)?(?:先)?(?:别|不要|不用)(?:再)?(?:催|管|提醒)(?:我)?(?:睡觉|收尾|洗漱)?[啦了吧哦。！!]*$/;
const muteWake = /^(?:今天早上|今早|今天)(?:你)?(?:先)?(?:别|不要|不用)(?:再)?(?:催|叫|提醒)(?:我)?起床[啦了吧哦。！!]*$/;

// Only apply a general stop to the occurrence that was just offered, not to all future conversations.
const stopCurrent = /^(?:好了|行了|知道了)?[，, ]*(?:先)?(?:别再说了|别说了|别催了|别管我了|别催我了|我知道了别催)[。！!啦]*$/;

function directControls(speech) {
	// QQ batches are joined with newlines. Users also put a second sentence after
	// a direct stop. Keep controls independent of the surrounding small talk,
	// while treating quotes and a preceding reported/hypothetical clause as context.
	if (/[“”「」『』"'‘’`]/.test(speech)) return [];
	const parts = speech.split(/[，,。.!！；;\n]+/).map(s => s.trim()).filter(Boolean);
	return parts.filter((part, index) => {
		const previous = parts[index - 1] || '';
		const following = parts[index + 1] || '';
		if (/如果|假设|比如|举例|要是|转述|引用|(?:说|问|写|唱|读)(?:了|的是|的是这句)?[：:]?$/.test(previous) ||
			/^(?:是什么意思|这句啥意思|你听过吗|你觉得这句话|这几个字)/.test(following)) return false;
		return forever.test(part) || restore.test(part) || muteEvening.test(part) || muteWake.test(part);
	});
}

function applyControl(db, cfg, command, now) {
	const routine = muteWake.test(command) || command.includes('起床') ? WAKE : EVENING;
	const disable = forever.test(command), resume = restore.test(command);
	if (disable || resume) {
		db.prepare(`INSERT INTO routine_preference(routine,disabled,resumed_at) VALUES (?,?,?)
			ON CONFLICT(routine) DO UPDATE SET disabled=excluded.disabled, push_paused=0,resumed_at=excluded.resumed_at`).run(routine, disable ? 1 : 0, now);
	}
	if (!resume) {
		const win = windowFor(cfg, routine, now);
		if (win) closeOccurrence(db, win, 'muted_today', now);
	}
}

function enabled(db, routine) {
	return !db.prepare('SELECT disabled FROM routine_preference WHERE routine=?').get(routine)?.disabled;
}

function occurrence(db, win, now) {
	db.prepare('INSERT OR IGNORE INTO routine_occurrence(occ_key,routine,service_date,touched_at) VALUES (?,?,?,?)')
		.run(win.occKey, win.routine, win.serviceDate, now);
	return db.prepare('SELECT * FROM routine_occurrence WHERE occ_key=?').get(win.occKey);
}

function logShadow(db, cfg, win, reason, now) {
	if (cfg.mode !== 'shadow') return;
	db.prepare('INSERT OR IGNORE INTO routine_shadow_log(occ_key,reason,at) VALUES(?,?,?)').run(win.occKey, reason, now);
	// At most a few tags per occurrence, with no conversation text or speaker/device identifiers.
	db.prepare('DELETE FROM routine_shadow_log WHERE at < ?').run(now - 30 * DAY);
}

function closeOccurrence(db, win, state, now) {
	occurrence(db, win, now);
	db.prepare('UPDATE routine_occurrence SET state=?,touched_at=?,response_at=CASE WHEN push_result=\'sent\' THEN ? ELSE response_at END WHERE occ_key=?')
		.run(state, now, now, win.occKey);
}

function chatBudget(db, now) {
	const statuses = "chat_result IN ('reserved','nudged','skipped','unknown','shadow')";
	const withinFourHours = db.prepare('SELECT 1 FROM routine_occurrence WHERE ' + statuses + ' AND chat_at > ? LIMIT 1').get(now - 4 * HOUR);
	const daily = db.prepare('SELECT COUNT(*) AS n FROM routine_occurrence WHERE ' + statuses + ' AND chat_day=?').get(localTime(now).date);
	return !withinFourHours && daily.n < 2;
}

function reserve(db, cfg, win, kind, now) {
	const shadow = cfg.mode === 'shadow';
	const claimId = shadow ? null : randomUUID();
	const status = shadow ? 'shadow' : 'reserved';
	let update;
	if (kind === 'chat') {
		update = db.prepare("UPDATE routine_occurrence SET chat_at=?,chat_day=?,chat_result=?,claim_id=?,touched_at=? WHERE occ_key=? AND state='armed' AND chat_result IS NULL AND push_result IS NULL")
			.run(now, localTime(now).date, status, claimId, now, win.occKey);
	} else {
		update = db.prepare("UPDATE routine_occurrence SET push_at=?,push_result=?,claim_id=?,touched_at=? WHERE occ_key=? AND state='armed' AND chat_result IS NULL AND push_result IS NULL")
			.run(now, status, claimId, now, win.occKey);
	}
	if (!update.changes) return null;
	logShadow(db, cfg, win, 'would_' + kind, now);
	if (shadow) return null;
	return { routine: win.routine, occKey: win.occKey, claimId };
}

export function observeRoutineInput(db, cfg, { text, now = Date.now(), origin } = {}) {
	if (!['shadow','active'].includes(cfg?.mode) || !authorizedOrigins.has(origin) || !Number.isFinite(now)) return null;
	const speech = typeof text === 'string' ? text.trim() : '';
	if (!speech || speech.length > 4000) return null;
	return transaction(db, () => {
		const controls = directControls(speech);
		for (const command of controls) applyControl(db, cfg, command, now);
		if (controls.length) return null;
		const parts = speech.split(/[，,。.!！、；;\n]+/).map(t => t.trim()).filter(Boolean);
		const unclear = quotedOrQuestion.test(speech) || indirectTime.test(speech) || otherSpeaker.test(speech);
		const busy = speech.length > 78 || absorbed.test(speech);
		for (const routine of [WAKE, EVENING]) {
			const win = windowFor(cfg, routine, now);
			if (!win || !enabled(db, routine)) continue;
			const isWake = routine === WAKE;
			// An early departure can settle the coming wake-up window. A "晚安" in the morning
			// or "洗完了" at noon must not silence the coming evening.
			const canFinish = win.inside || (isWake && win.minute < win.start);
			if (!unclear && canFinish && parts.some(part => (isWake ? wakeDone : eveningDone).test(part))) {
				closeOccurrence(db, win, 'completed', now); continue;
			}
			if (!win.inside) continue;
			const row = occurrence(db, win, now);
			if (stopCurrent.test(speech) && row.state === 'armed' && Math.max(row.chat_at || 0, row.push_at || 0) >= now - 15 * 60_000 &&
				(['nudged','reserved','unknown'].includes(row.chat_result) || ['sent','reserved','unknown'].includes(row.push_result))) {
				closeOccurrence(db, win, 'muted_today', now);
				db.prepare('INSERT INTO routine_preference(routine,push_paused) VALUES (?,1) ON CONFLICT(routine) DO UPDATE SET push_paused=1').run(routine);
				continue;
			}
			if (row.state !== 'armed' || row.chat_result || row.push_result) continue;
			if (unclear || busy || !parts.some(part => isWake ? wakeStuck.test(part) || wakeAlarm.test(part) : closing.test(part))) {
				logShadow(db, cfg, win, unclear || busy ? 'hold_topic' : 'no_cue', now); continue;
			}
			if (!chatBudget(db, now)) { logShadow(db, cfg, win, 'chat_budget', now); continue; }
			const result = reserve(db, cfg, win, 'chat', now);
			if (result) result.hint = isWake
				? '他自己说还卡在床上。若合拍，陪他迈出第一小步；顺着原话聊也行。'
				: '他正想收尾。若合话头，帮手上的事留个下次接着聊的地方，轻轻收住。';
			return result;
		}
		return null;
	});
}

export function validateRoutineChat(db, cfg, pick, now = Date.now()) {
	if (cfg?.mode !== 'active' || !pick?.claimId || ![WAKE, EVENING].includes(pick.routine) || !Number.isFinite(now)) return false;
	const win = windowFor(cfg, pick.routine, now);
	if (!win?.inside || win.occKey !== pick.occKey) return false;
	ensureRoutineSchema(db);
	if (!enabled(db, pick.routine)) return false;
	return Boolean(db.prepare("SELECT 1 FROM routine_occurrence WHERE occ_key=? AND claim_id=? AND state='armed' AND chat_result='reserved'").get(win.occKey, pick.claimId));
}

export function routinePushBlocksShare(db, now = Date.now()) {
	ensureRoutineSchema(db);
	return Boolean(db.prepare("SELECT 1 FROM routine_occurrence WHERE push_at>? AND push_result IN ('reserved','sent','unknown') LIMIT 1").get(now - DAY));
}

function dueWindow(cfg, now) {
	if (cfg?.[WAKE]?.allowIndependentPush !== true) return null;
	const win = windowFor(cfg, WAKE, now);
	const at = minutes(cfg[WAKE].pushAt);
	if (!win?.inside || at === null) return null;
	// Only authorize a timestamp inside the agreed interval; never catch up after its end.
	const delta = m => (m - win.start + 1440) % 1440;
	return delta(at) < delta(win.end) && delta(win.minute) >= delta(at) ? win : null;
}

export function checkRoutineDue(db, cfg, { now = Date.now(), deliveryAllowed = false } = {}) {
	if (!['active','shadow'].includes(cfg?.mode) || !Number.isFinite(now)) return null;
	const win = dueWindow(cfg, now);
	if (!win) return null;
	return transaction(db, () => {
		const pref = db.prepare('SELECT * FROM routine_preference WHERE routine=?').get(WAKE);
		if (pref?.disabled || pref?.push_paused) return null;
		const row = occurrence(db, win, now);
		if (row.state !== 'armed' || row.chat_result || row.push_result) return null;
		if (deliveryAllowed !== true || routinePushBlocksShare(db, now)) {
			logShadow(db, cfg, win, 'delivery_blocked', now); return null;
		}
		const recent = db.prepare("SELECT response_at FROM routine_occurrence WHERE push_result='sent' AND push_at >= ? ORDER BY push_at DESC LIMIT 2").all(pref?.resumed_at || 0);
		if (recent.length === 2 && recent.every(x => x.response_at === null)) {
			logShadow(db, cfg, win, 'no_feedback', now); return null;
		}
		return reserve(db, cfg, win, 'push', now);
	});
}

export function validateRoutinePush(db, cfg, occKey, claimId, now = Date.now()) {
	if (cfg?.mode !== 'active' || !claimId || !Number.isFinite(now)) return false;
	const win = dueWindow(cfg, now);
	if (!win || win.occKey !== occKey) return false;
	ensureRoutineSchema(db);
	const pref = db.prepare('SELECT disabled,push_paused FROM routine_preference WHERE routine=?').get(WAKE);
	if (pref?.disabled || pref?.push_paused) return false;
	return Boolean(db.prepare("SELECT 1 FROM routine_occurrence WHERE occ_key=? AND state='armed' AND claim_id=? AND push_result='reserved'").get(occKey, claimId));
}

// Even an unspoken suggestion conservatively closes the occurrence; only a real receipt counts as sent.
// An interrupted turn or an interrupted process leaves a claim closed to replay.
export function settleRoutineChat(db, occKey, claimId, outcome, now = Date.now()) {
	if (!claimId || !['nudged','skipped','unknown'].includes(outcome)) return false;
	ensureRoutineSchema(db);
	return Boolean(db.prepare("UPDATE routine_occurrence SET chat_result=?, touched_at=? WHERE occ_key=? AND claim_id=? AND chat_result='reserved'").run(outcome, now, occKey, claimId).changes);
}

export function settleRoutinePush(db, occKey, claimId, outcome, now = Date.now()) {
	if (!claimId || !['sent','cancelled','unknown'].includes(outcome)) return false;
	ensureRoutineSchema(db);
	return Boolean(db.prepare("UPDATE routine_occurrence SET push_result=?,push_at=?,touched_at=? WHERE occ_key=? AND claim_id=? AND push_result='reserved'").run(outcome, now, now, occKey, claimId).changes);
}

const reviewReasons = {
	would_chat: '影子模式 · 聊天中可以顺带提一次', would_push: '影子模式 · 可发一条 QQ 提示',
	hold_topic: '影子模式 · 留给当前话题', no_cue: '影子模式 · 缺少本人当下的线索',
	chat_budget: '影子模式 · 已到聊天提示限额', delivery_blocked: '影子模式 · 近期活动或投递条件不合适',
	no_feedback: '连续两次未收到相关反馈，独立推送已暂停',
	completed: '本人说这次已完成', muted_today: '本次已停催',
	chat_reserved: '已留出聊天提示名额，结果待核实', chat_nudged: '已在对话中提及',
	chat_skipped: '这轮没有提及，本次不再催', chat_unknown: '这轮是否提及未知，本次不再催',
	push_reserved: '已预留一次 QQ 提示', push_sent: 'QQ 已返回发送回执',
	push_unknown: 'QQ 回执未知，本次不再发', push_cancelled: '本次 QQ 提示已撤回',
};

/** Short, local audit trail for the owner's panel. Logs contain only fixed reason codes. */
export function routineReview(db, now = Date.now()) {
	ensureRoutineSchema(db);
	const rows = db.prepare(`
		SELECT at, routine, code FROM (
			SELECT l.at,r.routine,l.reason AS code FROM routine_shadow_log l JOIN routine_occurrence r USING(occ_key)
			UNION ALL
			SELECT touched_at,routine,state FROM routine_occurrence WHERE state IN ('completed','muted_today')
			UNION ALL
			SELECT chat_at,routine,'chat_' || chat_result FROM routine_occurrence WHERE chat_result IS NOT NULL AND chat_result <> 'shadow'
			UNION ALL
			SELECT push_at,routine,'push_' || push_result FROM routine_occurrence WHERE push_result IS NOT NULL AND push_result <> 'shadow'
		) WHERE at BETWEEN ? AND ? ORDER BY at DESC, code LIMIT 8
	`).all(now - 7 * DAY, now);
	return rows.map(({ at, routine, code }) => ({ at, routine, reason: reviewReasons[code] || code, reasonCode: code }));
}
