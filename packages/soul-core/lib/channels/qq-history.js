// OneBot timestamps are in seconds and message ids are opaque. More than
// one message can be at the high-water mark, including during a reconnect.
import { getKv, setKv } from '../storage/kv.js';

const key = source => 'qq.cursor.' + source;
const limit = 64; // Larger than a single 20-message history page.
export const cursorOf = (db, source) => getKv(db, key(source));

// A live push can also appear in the in-flight history page. Keep its
// arrival time and live status at the position supplied by OneBot. Within
// the same second, preserve page order rather than sorting opaque IDs.
export function mergeQqHistory(page, { live }) {
	const byId = new Map();
	for (const entry of live) {
		const id = String(entry.event.message_id ?? '');
		if (id && !byId.has(id)) byId.set(id, entry);
	}
	const merged = page.map(event => byId.get(String(event.message_id)) ?? { event, backfill: true });
	const included = new Set(merged);
	return [...merged, ...live.filter(item => !included.has(item))]
		.sort((a, b) => Number(a.event.time) - Number(b.event.time));
}

export function acceptQqMessage(db, { channelId, timeMs, messageId }, account) {
	const cursor = cursorOf(db, channelId);
	const same = cursor && (!cursor.account || cursor.account === account);
	// A gap can arrive after a more recent live push. Its eligibility was
	// checked against the cursor at fetch time. Never rewind the live one.
	if (same && cursor.timeMs > timeMs) return true;
	const ids = same && Number(cursor.timeMs) === timeMs
		? (Array.isArray(cursor.ids) ? cursor.ids : [String(cursor.messageId)]) : [];
	if (messageId && ids.includes(messageId)) return false;
	if (messageId) ids.push(messageId);
	setKv(db, key(channelId), { timeMs, messageId, account, ids: ids.slice(-limit) });
	return true;
}

export function replayableHistory(db, source, self, since, cursor, events) {
	// Freeze the lower bound before the fetch. A live message arriving while
	// we wait must not hide earlier messages from the disconnected interval.
	const time = Number(cursor?.timeMs) || 0;
	const page = events.filter(ev => {
		if (ev.message_id == null || (self && ev.self_id != null && String(ev.self_id) !== self)) return false;
		if (!(Number(ev.time) * 1000 >= Math.max(since, time))) return false;
		const target = ev.message_type === 'group' ? 'group:' + ev.group_id : 'private:' + ev.user_id;
		return source === target;
	});
	if (!cursor) return page;
	let seen = cursor.ids;
	if (!Array.isArray(seen)) {
		// On upgrade only the last id is known. SnowLuma returns chronological
		// history, so the prefix up to that exact marker was already handled.
		const ids = page.filter(ev => Number(ev.time) * 1000 === time).map(ev => String(ev.message_id));
		const index = ids.lastIndexOf(String(cursor.messageId));
		seen = index < 0 ? [String(cursor.messageId)] : ids.slice(0, index + 1);
		const current = cursorOf(db, source);
		if (current?.timeMs === time && (!current.account || current.account === self)) {
			const merged = new Set([...seen, ...(current.ids ?? [])]);
			setKv(db, key(source), { ...current, account: self, ids: [...merged].slice(-limit) });
		}
	}
	return page.filter(ev => Number(ev.time) * 1000 !== time || !seen.includes(String(ev.message_id)));
}
