import { getKv, setKv } from './storage/kv.js';

const DAY = 86_400_000;
const MANUAL_DAYS = 7;
export const DIGEST_CHARS = 6000;
// owner_stream.digested. Older undigested rows stay pending, regardless of age.
// Manual rows are short-term context only. Switching automation on never submits them.
const PENDING = 0, SAVED = 1, MANUAL = 2;
const group = id => /^(?:douyin-)?group:/.test(id);
const progressKey = seq => 'digest.offset.' + seq;
const replyKey = seq => 'digest.reply.' + seq;
const recentLine = l => ({ ...l, text: l.text.slice(0, 500) });

function streamLine(row) {
	return {
		seq: row.seq, who: row.who.slice(0, 100), ownerId: row.owner_id, self: row.self === 1,
		...(row.source_id ? { sourceId: row.source_id } : {}),
		text: row.text, at: row.at, proactive: row.proactive === 1, kind: row.kind
	};
}

// A private platform account may have changed hands. Legacy unlabelled replies
// belong only to the contiguous conversation, never across another speaker.
function recentSegment(lines, ownerId) {
	if (!ownerId) return lines;
	const boundary = lines.findLastIndex(l => l.ownerId !== ownerId && !(l.self && !l.ownerId));
	const start = lines.findIndex((l, i) => i > boundary && l.ownerId === ownerId);
	return start < 0 ? [] : lines.slice(start);
}

export function digestRow(l) {
	const name = l.self ? (l.proactive ? '我（主动开口时说的）' : '我') : l.who;
	return name + '：' + l.text;
}

// Read complete messages in order. Only a single oversized message needs a
// cursor. Persist its UTF-16 offset in the same transaction as each partial
// result, leaving the original message intact until the last piece commits.
function selectBatch(rows, channelId, maxLines) {
	const lines = [];
	let length = 0, owner = '', speakers = 0;
	for (const line of rows) {
		if (!group(channelId) && owner && line.ownerId && owner !== line.ownerId) break;
		owner ||= line.ownerId || line.replyTo;
		const available = DIGEST_CHARS - length - (lines.length ? 1 : 0);
		const size = digestRow(line).length;
		if (lines.length === maxLines || size > available) {
			if (lines.length) {
				// Leave a question with its reply when it fits in the next batch.
				if (line.self && speakers > 1 && !lines.at(-1).self) lines.pop();
				else if (line.self && line.seq && owner) lines.at(-1).nextReply = { seq: line.seq, owner };
				break;
			}
			let end = line.text.length - (size - available);
			if (end > 0 && /[\uD800-\uDBFF]/.test(line.text[end - 1])) end--;
			if (end > 0) lines.push({ ...line, text: line.text.slice(0, end), more: true });
			break;
		}
		lines.push(line);
		if (!line.self) speakers++;
		length += size + (lines.length > 1 ? 1 : 0);
	}
	return lines;
}

export class ChatJournal {
	constructor({ keepRecent = 10, maxPending = 80, onAdd = null, db = null, autoExtract = () => true } = {}) {
		this.onAdd = onAdd;
		this.keepRecent = keepRecent;
		this.maxPending = maxPending;
		this.autoExtract = autoExtract;
		this.nextPrune = 0;
		this.chats = new Map();
		this.db = db;
		if (!db) return;
		db.exec(`
			CREATE TABLE IF NOT EXISTS owner_stream (
				seq INTEGER PRIMARY KEY AUTOINCREMENT,
				owner_id TEXT,
				channel_id TEXT NOT NULL,
				who TEXT NOT NULL DEFAULT '',
				self INTEGER NOT NULL DEFAULT 0,
				text TEXT NOT NULL,
				at INTEGER NOT NULL,
				proactive INTEGER NOT NULL DEFAULT 0,
				kind TEXT NOT NULL DEFAULT 'chat',
				source_id TEXT,
				digested INTEGER NOT NULL DEFAULT 0
			);
			CREATE INDEX IF NOT EXISTS idx_owner_stream_ch_at ON owner_stream(channel_id, at DESC);
			CREATE INDEX IF NOT EXISTS idx_owner_stream_undigested ON owner_stream(digested, channel_id, seq);
			CREATE UNIQUE INDEX IF NOT EXISTS idx_owner_stream_source_id ON owner_stream(source_id) WHERE source_id IS NOT NULL;
		`);
		this.insertLine = db.prepare(`
			INSERT OR IGNORE INTO owner_stream
				(owner_id, channel_id, who, self, text, at, proactive, kind, source_id, digested)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`);
		this.hasKv = !!db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'kv'").get();
		this.prune();
		// Keep channel keys for manual extraction, without hydrating the backlog.
		for (const row of db.prepare('SELECT DISTINCT channel_id FROM owner_stream WHERE digested IN (0,2)').iterate()) {
			this.channel(row.channel_id);
		}
		const recent = db.prepare(`
			SELECT seq, channel_id, owner_id, who, self, substr(text, 1, 500) AS text, at, proactive, kind, source_id
			FROM owner_stream WHERE seq IN (
				SELECT seq FROM (
					SELECT seq, ROW_NUMBER() OVER (PARTITION BY channel_id ORDER BY at DESC, seq DESC) AS rank
					FROM owner_stream WHERE at >= ?
				) WHERE rank <= ?
			) ORDER BY at, seq
		`).iterate(Date.now() - 2 * DAY, keepRecent);
		for (const row of recent) this.channel(row.channel_id).recent.push(recentLine(streamLine(row)));
	}

	prune(now = Date.now()) {
		if (now < this.nextPrune) return;
		for (const c of this.chats.values()) c.recent = c.recent.filter(l => l.at >= now - 2 * DAY);
		if (!this.db) return;
		const cutoff = now - MANUAL_DAYS * DAY;
		if (this.hasKv) {
			for (const key of [progressKey, replyKey]) {
				this.db.prepare(`DELETE FROM kv WHERE key IN (
					SELECT ? || seq FROM owner_stream WHERE digested = 2 AND at < ?
				)`).run(key(''), cutoff);
			}
		}
		this.db.prepare('DELETE FROM owner_stream WHERE digested IN (1,2) AND at < ?').run(cutoff);
		this.nextPrune = now + 3600_000;
	}

	channel(channelId) {
		let c = this.chats.get(channelId);
		if (!c) {
			c = { recent: [], pending: [], lastAt: 0, taken: 0 };
			this.chats.set(channelId, c);
		}
		return c;
	}

	add(channelId, line) {
		const text = String(line?.text ?? '').trim();
		if (!channelId || text === '') return;
		const { kind = 'chat', sourceId = null } = line;
		const summary = kind === 'companion_summary';
		const l = {
			who: String(line.who ?? '').slice(0, 100), ownerId: line.ownerId ?? null, self: line.self === true,
			text, at: Number(line.at ?? Date.now()), proactive: line.proactive === true
		};
		const state = summary ? SAVED : this.autoExtract() ? PENDING : MANUAL;
		if (this.db) {
			const r = this.insertLine.run(l.ownerId, channelId, l.who, Number(l.self), summary ? text.slice(0, 500) : text,
				l.at, Number(l.proactive), kind, sourceId, state);
			if (r.changes === 0) return;
			l.seq = r.lastInsertRowid;
		}
		if (this.db || kind !== 'chat') l.kind = kind;
		if (sourceId) l.sourceId = sourceId;
		if (!summary) {
			try { this.onAdd?.(channelId, line); } catch { /* 归档失败不能影响聊天 */ }
		}
		const c = this.channel(channelId);
		c.recent.push(recentLine(l));
		if (c.recent.length > this.keepRecent) c.recent.shift();
		if (!summary && !this.db) c.pending.push(l);
		c.lastAt = l.at;
	}

	removeDrawReply(channelId, seq) {
		const removed = this.db.prepare("DELETE FROM owner_stream WHERE channel_id=? AND self=1 AND kind='chat' AND seq=?")
			.run(channelId, seq);
		if (!removed.changes) return;
		if (this.hasKv) this.db.prepare('DELETE FROM kv WHERE key IN (?,?)').run(progressKey(seq), replyKey(seq));
		const chat = this.chats.get(channelId);
		if (chat) chat.recent = chat.recent.filter(line => line.seq !== seq);
	}

	recentEntries(channelId, n = 4, ownerId) {
		const recent = this.chats.get(channelId)?.recent ?? [];
		return (group(channelId) ? recent : recentSegment(recent, ownerId)).slice(-n);
	}

	recent(channelId, n = 4, ownerId) {
		return this.recentEntries(channelId, n, ownerId).map((l) => `${l.self ? '我' : l.who}：${l.text}`);
	}

	recentAcrossChannels(ownerId, { except = '', exclude = [], n = 3, withinMs = 6 * 3600_000, now = Date.now(), allow = null, include } = {}) {
		const out = [];
		if (!ownerId) return out;
		const excluded = new Set(exclude);
		for (const [channelId, c] of this.chats) {
			if (channelId === except || excluded.has(channelId)) continue;
			if (typeof allow === 'function' && !allow(channelId)) continue;
			const mine = recentSegment(c.recent, ownerId);
			if (!mine.some((l) => !l.self || l.kind === 'companion_summary')) continue;
			const last = mine.at(-1);
			const lastAt = Number(last.at);
			if (now - lastAt > withinMs) continue;
			const lines = mine.slice(-n).filter(line => !include || include(channelId, line));
			if (lines.length) out.push({ channelId, lastAt, seq: last.seq ?? 0, lines: lines.map((l) => `${l.self ? '我' : l.who}：${l.text}`) });
		}
		return out.sort((a, b) => b.lastAt - a.lastAt || b.seq - a.seq).map(({ seq, ...entry }) => entry);
	}

	due(now, idleMs, maxLines) {
		if (this.db) {
			return this.db.prepare(`SELECT channel_id, MIN(self) AS repliesOnly FROM owner_stream
				WHERE digested = 0 AND kind != 'companion_summary' GROUP BY channel_id
				HAVING MAX(at) <= ? OR COUNT(*) >= ?`)
				.all(now - idleMs, maxLines)
				.filter(r => !r.repliesOnly || this.nextSpeaker(r.channel_id, 0, false))
				.map(r => r.channel_id);
		}
		const out = [];
		for (const [id, c] of this.chats) {
			if (c.pending.some(l => !l.self) && (now - c.lastAt >= idleMs || c.pending.length >= maxLines)) out.push(id);
		}
		return out;
	}

	// Never consume an unowned or proactive-only prefix on behalf of a later
	// speaker. It may exceed a whole batch after a long absence or relink.
	nextSpeaker(channelId, after, manual) {
		return this.db.prepare(`SELECT seq FROM owner_stream
			WHERE channel_id = ? AND seq > ? AND digested ${manual ? 'IN (0,2)' : '= 0'}
			AND kind != 'companion_summary' AND (
				(self = 0 AND owner_id IS NOT NULL AND who != '')
				${this.hasKv ? "OR (self = 1 AND EXISTS (SELECT 1 FROM kv WHERE key = 'digest.reply.' || seq))" : ''}
			) ORDER BY seq LIMIT 1`).get(channelId, after)?.seq;
	}

	*pendingRows(channelId, after, manual) {
		const statement = this.db.prepare(`SELECT * FROM owner_stream WHERE seq IN (
				SELECT seq FROM owner_stream WHERE channel_id = ? AND seq > ?
				AND digested ${manual ? 'IN (0,2)' : '= 0'} AND kind != 'companion_summary'
				ORDER BY seq LIMIT ?
			) ORDER BY seq`);
		let first = true;
		for (const row of statement.iterate(channelId, after, this.maxPending + 1)) {
			const line = streamLine(row);
			if (first && line.self && this.hasKv) line.replyTo = getKv(this.db, replyKey(row.seq));
			first = false;
			if (digestRow(line).length > DIGEST_CHARS && this.hasKv) {
				line.offset = getKv(this.db, progressKey(line.seq), 0);
				line.text = line.text.slice(line.offset);
			}
			yield line;
		}
	}

	take(channelId, { manual = false } = {}) {
		const c = this.chats.get(channelId);
		if (!c) return [];
		const rows = this.db ? this.pendingRows(channelId, c.taken, manual) : c.pending;
		let lines = selectBatch(rows, channelId, this.maxPending);
		if (this.db && lines.length && !lines[0]?.replyTo && !lines.some(l => !l.self && l.ownerId && l.who)) {
			const seq = this.nextSpeaker(channelId, lines.at(-1).seq, manual);
			if (!seq) return [];
			lines = selectBatch(this.pendingRows(channelId, seq - 1, manual), channelId, this.maxPending);
		}
		if (lines.length) {
			if (this.db) c.taken = lines.at(-1).seq;
			else c.inFlight = c.pending.splice(0, lines.length);
		}
		return lines;
	}

	putBack(channelId, lines) {
		const c = this.channel(channelId);
		if (this.db) c.taken = 0;
		else {
			c.pending.unshift(...(c.inFlight ?? lines));
			c.inFlight = null;
		}
	}

	markDigested(lines, channelId) {
		const c = this.channel(channelId);
		c.taken = 0;
		if (!this.db) {
			if (lines[0]?.more) {
				const l = c.inFlight[0];
				c.pending.unshift({ ...l, text: l.text.slice(lines[0].text.length) });
			}
			c.inFlight = null;
			return;
		}
		const done = this.db.prepare('UPDATE owner_stream SET digested = 1, text = ? WHERE seq = ? AND digested IN (0,2)');
		for (const line of lines) {
			if ((line.offset || line.more) && getKv(this.db, progressKey(line.seq), 0) !== (line.offset ?? 0)) {
				throw new Error('提炼期间消息进度已变化');
			}
			// A reply too large to fit with its question must remain eligible even
			// when it is the last message. Carry only the addressee, no prior text.
			if (line.nextReply) setKv(this.db, replyKey(line.nextReply.seq), line.nextReply.owner);
			if (line.more) {
				setKv(this.db, progressKey(line.seq), (line.offset ?? 0) + line.text.length);
			} else {
				const text = line.offset ? this.db.prepare('SELECT substr(text, 1, 500) AS text FROM owner_stream WHERE seq=?').get(line.seq).text : line.text;
				if (done.run(text.slice(0, 500), line.seq).changes !== 1) throw new Error('提炼期间消息已变化');
				if (line.offset) this.db.prepare('DELETE FROM kv WHERE key = ?').run(progressKey(line.seq));
				if (line.replyTo) this.db.prepare('DELETE FROM kv WHERE key = ?').run(replyKey(line.seq));
			}
		}
	}

	pendingCount() {
		return this.pendingSummary().total;
	}

	pendingSummary() {
		let automatic = 0, manual = 0;
		if (this.db) {
			const row = this.db.prepare(`SELECT COUNT(*) FILTER (WHERE digested = ?) AS automatic,
				COUNT(*) FILTER (WHERE digested = ?) AS manual
				FROM owner_stream WHERE digested IN (0,2) AND kind != 'companion_summary'`).get(PENDING, MANUAL);
			({ automatic, manual } = row);
		} else {
			for (const c of this.chats.values()) automatic += c.pending.length;
		}
		return { automatic, manual, total: automatic + manual, expiresInDays: MANUAL_DAYS };
	}
}
