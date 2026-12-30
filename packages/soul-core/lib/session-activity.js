// Pause records live in SQLite. The activity feed is a bounded, in-memory projection.
import { findChatSession } from './storage/sessions.js';
import { getKv, setKv } from './storage/kv.js';
import { platformOf } from './gateway-util.js';
import { DECISION_LIMIT } from './gateway-constants.js';

const PAUSE_KEY = 'chat.paused';
// A missing key is the normal initial state. Corrupt data must neither grant
// permission nor be replaced when a caller edits a single channel.
function pauseState(db) {
	const value = getKv(db, PAUSE_KEY, {}, null);
	return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

const activePause = (until, now) => !Number.isFinite(until) || until <= 0 || until > now;

/** 这个聊天现在是不是暂停着（暂停 = 只记不回、不主动）。 */
export function isPaused(gateway, channelId, { cleanup = true } = {}) {
	const map = pauseState(gateway.db);
	if (!map) return true;
	if (!Object.hasOwn(map, channelId)) return false;
	if (activePause(map[channelId], Date.now())) return true;
	if (!cleanup) return false;
	delete map[channelId];
	setKv(gateway.db, PAUSE_KEY, map);
	return false;
}

/** minutes > 0 暂停这么久；-1 一直暂停；0 恢复。返回暂停到什么时候（0 = 一直，null = 没暂停）。 */
export function setPaused(gateway, channelId, minutes) {
	const map = pauseState(gateway.db);
	if (!map) throw new Error('聊天暂停记录损坏，已停止发送，请先核对并恢复原记录。');
	if (!Number.isFinite(minutes)) throw new Error('暂停时长须为数字，恢复请传 0');
	if (minutes === 0) delete map[channelId];
	else map[channelId] = minutes < 0 ? 0 : Date.now() + Math.min(minutes, 30 * 24 * 60) * 60_000;
	setKv(gateway.db, PAUSE_KEY, map);
	// A live command or panel change takes precedence over older history.
	// Keep the gap so paused input advances the cursor without a later reply.
	const gap = gateway.inbound?.qqHistory?.get(channelId);
	if (gap) {
		gap.pauseChanged = true;
		if (minutes !== 0) {
			gap.paused = true;
			for (const push of gap.live) push.paused = true;
		}
	}
	if (Object.hasOwn(map, channelId)) {
		gateway.inbound?.pause(channelId, { keepHistory: true });
		gateway.cancelActiveSends(channelId);
	}
	return Object.hasOwn(map, channelId) ? map[channelId] : null;
}

export function pausedMap(gateway) {
	const map = pauseState(gateway.db);
	if (!map) throw new Error('聊天暂停记录损坏，已停止发送，请先核对并恢复原记录。');
	const now = Date.now();
	let changed = false;
	for (const [id, until] of Object.entries(map)) {
		if (activePause(until, now)) continue;
		delete map[id];
		changed = true;
	}
	if (changed) setKv(gateway.db, PAUSE_KEY, map);
	return map;
}

export function titleOf(gateway, channelId, fallback = '') {
	const row = findChatSession(gateway.db, platformOf(channelId), channelId);
	return row?.title || fallback || channelId;
}

/** 记一条"动态"：kind = reply / memorize / interject / sent / silent / failed / paused / recalled / command … */
export function note(gateway, kind, { channelId = '', who = '', text = '', reason = '', title = '', memories, recallAt = 0, speakerUnknown = false } = {}) {
	gateway.decisions.unshift({
		at: Date.now(), kind, channelId, title: title || titleOf(gateway, channelId),
		who: String(who ?? '').slice(0, 24), text: String(text ?? '').replace(/\s+/g, ' ').slice(0, 80), reason,
		...(Array.isArray(memories) && memories.length > 0 ? { memories: memories.slice(0, 5) } : {}),
		// #78：这一轮记忆到底有没有参与。没跑 / 认不出人 / 跑了没召回到，界面要分得开 ——
		// 以前三种都是"什么都不显示"，看不出问题在哪儿
		...(Number(recallAt) > 0 ? { recallAt: Number(recallAt), speakerUnknown: speakerUnknown === true } : {})
	});
	if (gateway.decisions.length > DECISION_LIMIT) gateway.decisions.length = DECISION_LIMIT;
}
