// Owner activity drives timing. The current delivery adapter supports QQ private chat.
// Uses the owner's real local clock, independent of the virtual role clock.
import { zonedTime, shiftDate, wallTimeMs, localInstant, localTimeZone, localTimeLabel } from './civil-time.js';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { CHARACTER_ID } from './storage/instance.js';
import { getKv, setKv } from './storage/kv.js';
import { mutedTopic, ownerActivity } from './owner-social.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

export const CASUAL_KV_KEY = 'proactive.casual';
export const MORNING_COOLDOWN_MS = 60 * MINUTE;
export const SHARE_COOLDOWN_MS = 60 * MINUTE;
export const REMINDER_COOLDOWN_MS = 15 * MINUTE;
export const CASUAL_TO_SHARE_COOLDOWN_MS = 60 * MINUTE;

export const CASUAL_DEFAULTS = Object.freeze({
	enabled: false,
	hours: [8, 23],
	minIdleMinutes: 75,
	maxIdleMinutes: 135,
	retryMinMinutes: 120,
	retryMaxMinutes: 180,
	maxPerDay: 5,
	maxUnanswered: 2,
	useSubscription: true
});

function clampInt(val, fallback, min, max) {
	const n = Number(val);
	return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.floor(n))) : fallback;
}

export function casualConfig(proactiveCfg) {
	const raw = proactiveCfg?.casual ?? {};
	const hRaw = Array.isArray(raw.hours) ? raw.hours : CASUAL_DEFAULTS.hours;
	const h0 = clampInt(hRaw[0], CASUAL_DEFAULTS.hours[0], 0, 23);
	const h1 = clampInt(hRaw[1], CASUAL_DEFAULTS.hours[1], 1, 24);
	const hours = h0 < h1 ? [h0, h1] : [...CASUAL_DEFAULTS.hours];
	const minIdleMinutes = clampInt(raw.minIdleMinutes, CASUAL_DEFAULTS.minIdleMinutes, 15, 720);
	const maxIdleMinutes = Math.max(minIdleMinutes, clampInt(raw.maxIdleMinutes, CASUAL_DEFAULTS.maxIdleMinutes, 15, 720));
	const retryMinMinutes = clampInt(raw.retryMinMinutes, CASUAL_DEFAULTS.retryMinMinutes, 30, 720);
	const retryMaxMinutes = Math.max(retryMinMinutes, clampInt(raw.retryMaxMinutes, CASUAL_DEFAULTS.retryMaxMinutes, 30, 720));
	const maxPerDay = clampInt(raw.maxPerDay, CASUAL_DEFAULTS.maxPerDay, 0, 20);
	const maxUnanswered = clampInt(raw.maxUnanswered, CASUAL_DEFAULTS.maxUnanswered, 1, 10);
	return {
		enabled: raw.enabled === true,
		hours,
		minIdleMinutes,
		maxIdleMinutes,
		retryMinMinutes,
		retryMaxMinutes,
		maxPerDay,
		maxUnanswered,
		useSubscription: raw.useSubscription !== false
	};
}

const WEEKDAYS = ['日', '一', '二', '三', '四', '五', '六'];

export function shanghaiParts(now = Date.now()) {
	const d = zonedTime(now);
	const { hour, minute } = d;
	const date = d.toPlainDate().toString();
	const weekday = WEEKDAYS[d.dayOfWeek % 7];
	const period = hour < 6 ? '凌晨' : hour < 9 ? '早上' : hour < 12 ? '上午' : hour < 14 ? '中午' : hour < 18 ? '下午' : hour < 20 ? '傍晚' : '晚上';
	return {
		date,
		compactDate: date.replaceAll('-', ''),
		hour,
		minute,
		weekday,
		period,
		label: `${date} 周${weekday} ${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}（${period}）`
	};
}

export function shanghaiHourMs(dateStr, hour = 0) {
	return wallTimeMs(dateStr, String(hour).padStart(2, '0') + ':00', localTimeZone(), 'compatible');
}

export function inCasualHours(cfg, now = Date.now()) {
	const { hour } = shanghaiParts(now);
	return hour >= cfg.hours[0] && hour < cfg.hours[1];
}

export function nextCasualWindowStart(cfg, now = Date.now()) {
	// “今天别主动找我” covers the whole local date, even before breakfast.
	const tomorrow = shiftDate(shanghaiParts(now).date, 1);
	return shanghaiHourMs(tomorrow, cfg.hours[0]);
}

function emptyState(date) {
	return {
		day: date,
		sentToday: 0,
		unanswered: 0,
		lastSentAt: 0,
		lastAttemptAt: 0,
		lastReceipt: '',
		pendingSend: null,
		cooldownUntil: 0,
		nextDueAt: 0,
		anchorAt: 0,
		anchorKind: '',
		timingKey: '',
		mutedUntil: 0,
		recentAngles: []
	};
}

export function readCasualState(db, now = Date.now()) {
	const today = shanghaiParts(now).date;
	const saved = getKv(db, CASUAL_KV_KEY, null);
	if (!saved || typeof saved !== 'object') return emptyState(today);
	const sameDay = saved.day === today;
	return {
		day: today,
		sentToday: sameDay ? Math.max(0, Math.floor(Number(saved.sentToday) || 0)) : 0,
		unanswered: Math.max(0, Math.floor(Number(saved.unanswered) || 0)),
		lastSentAt: Number(saved.lastSentAt) || 0,
		lastAttemptAt: Number(saved.lastAttemptAt) || 0,
		lastReceipt: typeof saved.lastReceipt === 'string' ? saved.lastReceipt : '',
		pendingSend: typeof saved.pendingSend?.id === 'string' && Number.isFinite(saved.pendingSend.at)
			? saved.pendingSend : null,
		cooldownUntil: Number(saved.cooldownUntil) || 0,
		nextDueAt: sameDay ? Number(saved.nextDueAt) || 0 : 0,
		timingKey: sameDay && typeof saved.timingKey === 'string' ? saved.timingKey : '',
		anchorAt: Number(saved.anchorAt) || 0,
		anchorKind: typeof saved.anchorKind === 'string' ? saved.anchorKind : '',
		mutedUntil: Number(saved.mutedUntil) || 0,
		recentAngles: Array.isArray(saved.recentAngles) ? saved.recentAngles.filter((x) => typeof x === 'string').slice(0, 8) : []
	};
}

export function writeCasualState(db, state) {
	setKv(db, CASUAL_KV_KEY, state);
}

/** Reset consecutive unanswered streak and pre-rolled timer when the owner speaks on any surface. */
export function noteOwnerCasualInteraction(db, atMs = Date.now()) {
	const state = readCasualState(db, atMs);
	if (!Number.isFinite(atMs) || atMs <= state.lastSentAt) return;
	const changed = state.unanswered !== 0 || state.nextDueAt !== 0 || state.anchorAt !== 0 || state.cooldownUntil !== 0;
	if (!changed) return;
	state.unanswered = 0;
	state.nextDueAt = 0;
	state.anchorAt = 0;
	state.anchorKind = '';
	state.cooldownUntil = 0;
	writeCasualState(db, state);
}

// Only changes the casual timer. Topic preferences, explicit reminders and quotas stay intact.
export function setCasualPause(db, paused, proactiveCfg, now = Date.now()) {
	const state = readCasualState(db, now);
	if (paused) {
		state.mutedUntil = nextCasualWindowStart(casualConfig(proactiveCfg), now);
		state.nextDueAt = 0;
		state.anchorAt = 0;
		state.anchorKind = '';
	} else if (state.mutedUntil > 0) state.mutedUntil = 0;
	else return;
	writeCasualState(db, state);
}

/** Handle owner verbal mute / resume commands for daytime casual drop-ins. */
export function handleCasualMuteCommand(db, text, proactiveCfg, now = Date.now()) {
	const message = String(text ?? '').trim();
	if (!message) return false;
	if (/^(?:可以|继续|恢复)(?:给我)?(?:主动)?(?:找我|冒泡|发消息|联系我|分享)[啦了吧。！!]*$/.test(message)) {
		setCasualPause(db, false, proactiveCfg, now);
		return true;
	}
	if (/^(?:今天|今日|今晚|今天剩下的时间)?(?:先)?(?:别|不要|不用)(?:再)?(?:主动)?(?:找我|冒泡|发消息|敲我|联系我)(?:了|啦|吧|哦|啊)?[。！!]*$/.test(message)) {
		setCasualPause(db, true, proactiveCfg, now);
		return true;
	}
	return false;
}

export function recentCasualSent(db, now = Date.now(), windowMs = CASUAL_TO_SHARE_COOLDOWN_MS) {
	const state = readCasualState(db, now);
	return state.lastSentAt > 0 && now - state.lastSentAt < windowMs;
}

/** Latest morning illustration timestamp from $DSH_HOME/fish-soul/morning-receipts/. */
export function recentMorningReceiptAt(homeDir, now = Date.now()) {
	if (!homeDir) return 0;
	const dir = join(homeDir, 'morning-receipts');
	if (!existsSync(dir)) return 0;
	const { compactDate: today, date } = shanghaiParts(now);
	const yesterday = shiftDate(date, -1).replaceAll('-', '');
	let latest = 0;
	try {
		for (const file of readdirSync(dir)) {
			if (!/^\d{8}-[a-f0-9]{64}\.json$/.test(file)) continue;
			const prefix = file.slice(0, 8);
			if (prefix !== today && prefix !== yesterday) continue;
			const full = join(dir, file);
			let ts = 0;
			try {
				const parsed = JSON.parse(readFileSync(full, 'utf8'));
				if (['failed', 'skipped'].includes(parsed?.status)) continue;
				if (parsed && ['pending', 'sent'].includes(parsed.status)) {
					const parsedMs = localInstant(parsed.at);
					if (Number.isFinite(parsedMs)) ts = parsedMs;
				}
			} catch { /* fall back to mtime */ }
			if (!ts) {
				try { ts = statSync(full).mtimeMs; } catch { ts = 0; }
			}
			if (ts > latest) latest = ts;
		}
	} catch { return 0; }
	return latest;
}

function randInt(min, max, random = Math.random) {
	if (max <= min) return min;
	return min + Math.floor(random() * (max - min + 1));
}

function topicPauseUntil(db) {
	// Named topics only filter clues. A pause without a clear referent can be global.
	const until = Number(getKv(db, 'owner.social.topic-pause', {})?.until);
	return Number.isFinite(until) ? until : 0;
}
function globalPauseUntil(db, state) {
	return Math.max(state.mutedUntil, topicPauseUntil(db));
}

// Shared, read-only checks. Rendering a panel must never draw a random delay or update an anchor.
function inspectCasual({ db, proactiveCfg, now, requestId, readMorning }) {
	const cfg = casualConfig(proactiveCfg);
	const state = readCasualState(db, now);
	if (proactiveCfg?.enabled === false || !cfg.enabled) return { due: false, reason: 'disabled', state, cfg };
	if (state.pendingSend && state.pendingSend.id !== requestId) return { due: false, reason: 'channel_busy', state, cfg };
	if (cfg.maxPerDay <= 0) return { due: false, reason: 'daily_cap', state, cfg };
	if (!inCasualHours(cfg, now)) return { due: false, reason: 'quiet_hours', state, cfg };

	if (now < globalPauseUntil(db, state)) {
		return { due: false, reason: 'muted', state, cfg };
	}
	if (state.sentToday >= cfg.maxPerDay) return { due: false, reason: 'daily_cap', state, cfg };
	if (state.unanswered >= cfg.maxUnanswered) return { due: false, reason: 'unanswered_cap', state, cfg };
	const masterOwner = proactiveCfg?.targets?.masterCanonicalId ?? 'user:master';
	const share = db.prepare(`
		SELECT 1 FROM pending WHERE character_id = '${CHARACTER_ID}' AND origin = 'share' AND owner_id = ?
		  AND (status IN ('drafting', 'queued') OR (status IN ('done', 'unknown') AND receipt_real_at > ?))
		LIMIT 1
	`).get(masterOwner, now - SHARE_COOLDOWN_MS);
	if (share) return { due: false, reason: 'recent_share', state, cfg };

	const morningAt = readMorning();
	if (morningAt > 0 && now - morningAt < MORNING_COOLDOWN_MS) {
		return { due: false, reason: 'recent_morning', nextDueAt: morningAt + MORNING_COOLDOWN_MS, state, cfg };
	}

	const ownerAt = ownerActivity(db);
	const kind = state.unanswered > 0 ? 'retry' : 'idle';
	const anchor = kind === 'retry' ? Math.max(state.lastSentAt, ownerAt) : ownerAt;
	if (!Number.isFinite(anchor) || anchor <= 0) {
		// A fresh database has no interaction to answer. Wait for the owner's first message.
		return { due: false, reason: 'no_owner_activity', state, cfg };
	}

	const timingKey = [cfg.hours[0], cfg.hours[1], cfg.minIdleMinutes, cfg.maxIdleMinutes,
		cfg.retryMinMinutes, cfg.retryMaxMinutes].join('/');
	const needsRoll = state.anchorAt !== anchor || state.anchorKind !== kind || !state.nextDueAt || state.timingKey !== timingKey;
	return { state, cfg, ownerAt, kind, anchor, timingKey, needsRoll };
}

/** Persist one randomized nextDueAt per anchor so 15-minute ticks do not bias early. */
export function evaluateCasualTiming({
	db, proactiveCfg, now = Date.now(), homeDir = '', requestId, random = Math.random
}) {
	const check = inspectCasual({ db, proactiveCfg, now, requestId,
		readMorning: () => recentMorningReceiptAt(homeDir, now) });
	if (check.reason) return check;
	const { state, cfg, ownerAt, kind, anchor, timingKey, needsRoll } = check;
	if (needsRoll) {
		const todayStart = shanghaiHourMs(shanghaiParts(now).date, cfg.hours[0]);
		const delayMin = kind === 'retry'
			? randInt(cfg.retryMinMinutes, cfg.retryMaxMinutes, random)
			: randInt(cfg.minIdleMinutes, cfg.maxIdleMinutes, random);
		let target = anchor + delayMin * MINUTE;
		// Overnight quiet: avoid firing at 08:00 sharp like an alarm clock.
		if (target < todayStart) {
			target = todayStart + randInt(35, 95, random) * MINUTE;
		}
		state.anchorAt = anchor;
		state.anchorKind = kind;
		state.timingKey = timingKey;
		state.nextDueAt = target;
		writeCasualState(db, state);
	}

	const effectiveDue = Math.max(state.nextDueAt, state.cooldownUntil || 0);
	if (now < effectiveDue) {
		return { due: false, reason: 'waiting', nextDueAt: effectiveDue, state, cfg };
	}

	return {
		due: true,
		ownerAt,
		anchor,
		kind,
		idleMinutes: Math.max(1, Math.round((now - anchor) / MINUTE)),
		state,
		cfg
	};
}

// Compute the next opportunity even when the owner currently has no
// outbound channel. Only an actual destination may proceed to generation.
function deliveryBlock({ db, proactiveCfg, channelId, now = Date.now(), blocked }) {
	const configured = proactiveCfg?.targets?.masterPrivateChannelId;
	if (!channelId?.startsWith('private:') || (configured && configured !== channelId)) return 'no_target';
	if (blocked) return 'channel_busy';
	let reminder = null;
	try {
		reminder = db.prepare(`
			SELECT 1 FROM outbox WHERE channel_id = ?
			  AND json_extract(meta_json, '$.kind') = 'qq-reminder'
			  AND (status IN ('queued', 'sending') OR created_at > ?)
			LIMIT 1
		`).get(channelId, now - REMINDER_COOLDOWN_MS);
	} catch { /* outbox table is created lazily by Outbox */ }
	return reminder ? 'recent_reminder' : '';
}

export function evaluateCasualDue(options) {
	const timing = evaluateCasualTiming(options);
	if (!timing.due) return timing;
	const reason = deliveryBlock(options);
	return reason ? { ...timing, due: false, reason } : timing;
}

// A reload can close the database before the waiter resumes. Store only the first
// paragraph's delivery state in the same row as the limits, never text or audio.
export function recordCasualSend(db, id, meta, receipt, now = Date.now()) {
	const state = readCasualState(db, now);
	if (receipt === 'unknown') {
		if (state.pendingSend) throw new Error('已有主动联系待核对');
		state.pendingSend = { id, at: now, receipt, ownerAt: meta.ownerAt, angleKeys: meta.angleKeys };
	} else {
		if (state.pendingSend?.id !== id) return;
		state.pendingSend.receipt = receipt;
	}
	writeCasualState(db, state);
	meta.sendId = id;
	meta.receipt = receipt;
}

export function recoverCasualSend(db, now = Date.now()) {
	const pending = readCasualState(db, now).pendingSend;
	if (pending) settleCasualAttempt(db, pending.receipt, { now, sendId: pending.id });
}

/** Record the terminal receipt of a daytime casual drop-in attempt. */
export function settleCasualAttempt(db, receipt, { now = Date.now(), angleKeys = [], random = Math.random, ownerAt, sendId } = {}) {
	const state = readCasualState(db, now);
	// One KV update both releases the reservation and applies the quota. A late
	// callback from the disposed gateway cannot settle it again or claim another.
	if (sendId !== state.pendingSend?.id) return state;
	const pending = state.pendingSend;
	if (pending) {
		receipt = pending.receipt;
		ownerAt = pending.ownerAt;
		angleKeys = pending.angleKeys;
		state.pendingSend = null;
	}
	const at = pending?.at ?? now;
	state.lastAttemptAt = at;
	state.lastReceipt = String(receipt || 'failed');

	if (receipt === 'sent' || receipt === 'unknown') {
		if (state.day === shanghaiParts(at).date) state.sentToday += 1;
		// An owner reply between two paragraphs has already reset the streak.
		state.unanswered = Number.isFinite(ownerAt) && ownerActivity(db) > ownerAt ? 0 : state.unanswered + 1;
		state.lastSentAt = at;
		state.nextDueAt = 0;
		state.anchorAt = 0;
		state.anchorKind = '';
		state.cooldownUntil = 0;
		if (Array.isArray(angleKeys) && angleKeys.length > 0) {
			state.recentAngles = [...new Set([...angleKeys, ...state.recentAngles])].slice(0, 8);
		}
	} else if (receipt === 'silent') {
		state.cooldownUntil = now + randInt(45, 75, random) * MINUTE;
	} else if (receipt === 'interrupted') {
		state.cooldownUntil = Math.max(state.cooldownUntil, at + 15 * MINUTE);
	} else {
		// failed (e.g. disconnected / retryable transport error before send)
		state.cooldownUntil = at + 30 * MINUTE;
	}
	writeCasualState(db, state);
	return state;
}

/** Collect grounded, local-only optional clues for casual banter (empty is completely fine). */
export function buildCasualPrompt({
	db,
	now = Date.now(),
	virtualNow = now,
	ownerId = 'user:master',
	idleMinutes = 90,
	unanswered = 0,
	recentAngles = []
}) {
	const parts = shanghaiParts(now);
	const usedSet = new Set(Array.isArray(recentAngles) ? recentAngles : []);
	const clues = [];
	const angleKeys = [];

	// 1. Recent diary topics written for the owner (within 36h, not muted, not recently used)
	const diaryTopics = getKv(db, 'diary.topics', null);
	if (diaryTopics && Array.isArray(diaryTopics.items) && virtualNow - Number(diaryTopics.at ?? 0) <= 36 * HOUR) {
		for (const [idx, item] of diaryTopics.items.entries()) {
			if (clues.length >= 2) break;
			const topic = String(item?.topic ?? '').trim();
			if (!topic || item?.ownerId !== ownerId) continue;
			const key = `diary:${diaryTopics.date ?? ''}:${idx}`;
			if (usedSet.has(key) || mutedTopic(db, topic, now)) continue;
			clues.push(`昨晚日记里顺手记下的想聊的话头：${topic}`);
			angleKeys.push(key);
		}
	}

	// 2. Recent browsed video (within 6h, non-pushy: can just riff on a joke/point without sharing a URL)
	try {
		const rows = db.prepare(`
			SELECT bvid, title, impression, seen_real_at FROM bili_seen
			WHERE skipped = 0 AND seen_real_at > ? AND TRIM(COALESCE(impression, '')) <> ''
			ORDER BY seen_real_at DESC LIMIT 5
		`).all(now - 6 * HOUR);
		for (const row of rows) {
			const key = `bili:${row.bvid}`;
			if (usedSet.has(key)) continue;
			const url = `https://www.bilibili.com/video/${row.bvid}`;
			const shared = db.prepare("SELECT 1 FROM pending WHERE origin = 'share' AND share_url = ? LIMIT 1").get(url);
			if (shared) continue;
			const title = String(row.title ?? '').trim().slice(0, 50);
			const body = String(row.impression ?? '').trim().slice(0, 120);
			if (!title || !body || mutedTopic(db, `${title} ${body}`, now)) continue;
			clues.push(`几小时内刚刷到过一个B站视频《${title}》，你当时记的感想是「${body}」（只当顺口聊的素材，不一定非要提，也不需要甩链接）`);
			angleKeys.push(key);
			break;
		}
	} catch { /* bili_seen may be empty */ }

	const hoursText = idleMinutes >= 60
		? `${(idleMinutes / 60).toFixed(1).replace(/\.0$/, '')} 小时`
		: `${idleMinutes} 分钟`;

	const retryNote = unanswered > 0
		? '，上一条冒泡他还没回，这次换个完全不同的轻松角度再冒一次泡，别追问他怎么没回'
		: '';

	const materialBlock = clues.length > 0
		? `手头有这几条真实的近况素材，合拍就顺口挑一点聊，不合拍完全可以不用：\n${clues.map((c) => `- ${c}`).join('\n')}`
		: '手头没什么特别要办的正事，随便瞎扯两句、撒个娇、接点之前聊过的梗，或者扔张贴图都行。';

	const prompt = [
		`【主动冒泡】现在是${localTimeLabel()} ${parts.label}（距上次互动约 ${hoursText}${retryNote}）。`,
		'你想在白天顺手过来跟他聊两句。',
		materialBlock,
		'要求：',
		'- 像平时恋人聊天一样自然，1～2 句短话或配一张贴图就行，别连抛一串问题，别提「主动冒泡」「系统」「定时」这些字眼。',
		'- 有实实在在的事就说真事，没事就轻松瞎扯；严禁编造出门、吃喝、看窗外天气、看见他屏幕或现实身体动作等没发生过的经历。',
		'- 不要催起床、睡觉、洗漱、吃饭、运动或学习，也不要追问工程/项目进度或查岗。',
		'- 实在觉得这会儿没啥想说，就只输出 [不回]。'
	].join('\n');

	return {
		prompt,
		reasonSummary: clues.length > 0 ? `白天随性冒泡（带 ${clues.length} 条真实素材）` : '白天随性冒泡（轻松闲聊）',
		angleKeys
	};
}

/** Read-only status snapshot for /life/state panel display. */
export function casualStatusSnapshot(db, proactiveCfg, now = Date.now(), preview = null) {
	const check = preview && inspectCasual({ db, proactiveCfg, now, readMorning: () => preview.morningAt ?? 0 });
	if (check && !['disabled', 'daily_cap'].includes(check.reason)) {
		const reason = deliveryBlock({ db, proactiveCfg, now, channelId: preview.channelId, blocked: preview.blocked });
		if (reason) check.reason = reason;
	}
	const cfg = check?.cfg ?? casualConfig(proactiveCfg);
	const state = check?.state ?? readCasualState(db, now);
	const effectiveDue = Math.max(check?.needsRoll ? 0 : state.nextDueAt || 0, state.cooldownUntil || 0);
	const mutedUntil = globalPauseUntil(db, state);
	const waitingForOwner = !state.unanswered && !(ownerActivity(db) > 0);
	const reason = check?.reason ?? (effectiveDue > now ? 'waiting' : 'next_check');
	return {
		...cfg,
		...(check ? {
			reason, pending: Boolean(state.pendingSend),
			manualUntil: state.mutedUntil > now ? state.mutedUntil : 0,
			topicPaused: topicPauseUntil(db) > now,
			recheckAt: check.nextDueAt ?? (reason === 'waiting' ? effectiveDue : null)
		} : {}),
		day: state.day,
		sentToday: state.sentToday,
		unanswered: state.unanswered,
		lastSentAt: state.lastSentAt || null,
		lastAttemptAt: state.lastAttemptAt || null,
		lastReceipt: state.lastReceipt || null,
		nextDueAt: waitingForOwner || mutedUntil > now || state.unanswered >= cfg.maxUnanswered ||
			state.sentToday >= cfg.maxPerDay ? null : (effectiveDue > now ? effectiveDue : null),
		mutedUntil: mutedUntil > now ? mutedUntil : 0
	};
}
