import { conflict } from './draw-session-store.js';

// Terminal outbox rows can still contain the original image in QQ segments.
// Never edit an in-flight delivery. Check again at the actual commit point.
export function deliveryRows(db, sessionId, row, photo) {
	if (!db?.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='outbox'").get()) return [];
	const matches = [];
	for (const item of db.prepare("SELECT id,channel_id,status,meta_json FROM outbox WHERE meta_json LIKE '%drawRequestId%'").iterate()) {
		const meta = JSON.parse(item.meta_json);
		const byPhoto = photo && meta.drawImages?.some(x => x.sha256 === photo.sha256 && x.relPath === photo.relPath);
		const byReply = row && meta.drawRequestId === row.request && item.channel_id === row.channel && meta.sessionId === sessionId;
		if (!byPhoto && !byReply) continue;
		if (['queued', 'sending'].includes(item.status)) throw conflict('图片仍在等待发送或发送中，请结束投递后再试。');
		matches.push(item.id);
	}
	return matches;
}

function captionRecord(db, archive, row, delivered) {
	if (!db) return;
	const table = archive ? 'chat_text' : 'owner_stream';
	const fields = archive ? 'id,at,content AS text' : 'seq AS id,at,text';
	const match = ' FROM ' + table + ' WHERE self=1 AND channel_id=?' + (archive ? '' : " AND kind='chat'");
	const query = 'SELECT ' + fields + match;
	const direct = db.prepare(query + ' AND source_id=?').all(row.channel, row.request);
	if (direct.length) return direct.length === 1 ? direct[0] : undefined;
	// Old journals carried no foreign key. Require a confirmed draw turn,
	// a short delivery interval and exactly one matching outgoing line.
	const when = row.outputs.at(-1)?.time;
	if (!Number.isSafeInteger(when)) return;
	const hits = db.prepare(query + ' AND source_id IS NULL AND at BETWEEN ? AND ?')
		.all(row.channel, when - 1000, when + 30_000).filter(x => x.text && (x.text === delivered || x.text === row.caption));
	return hits.length === 1 ? hits[0] : undefined;
}

export function prepareRecordCleanup({ gateway, journal, chatArchive }, sessionId, row, photo) {
	const db = gateway.db;
	const outbox = deliveryRows(db, sessionId, row, photo);
	const archive = row && chatArchive?.open?.();
	const saved = row && captionRecord(archive, true, row, photo?.caption);
	const stream = row && captionRecord(journal?.db, false, row, photo?.caption);
	return () => {
		for (const id of outbox) db.prepare("DELETE FROM outbox WHERE id=? AND status NOT IN ('queued','sending')").run(id);
		if (saved) archive.prepare('DELETE FROM chat_text WHERE id=? AND channel_id=? AND self=1 AND at=?')
			.run(saved.id, row.channel, saved.at);
		if (stream) journal.removeDrawReply(row.channel, stream.id);
		const confirmed = stream || saved;
		if (confirmed) gateway.history?.forgetDrawReply?.(row.channel, confirmed.text, confirmed.at);
	};
}
