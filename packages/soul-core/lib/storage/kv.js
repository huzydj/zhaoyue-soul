/** kv 读写（虚拟钟快照、重建游标、Dream 水位等跨重启状态）。 */
export function getKv(db, key, fallback = null, malformed = fallback) {
	const row = db.prepare('SELECT value FROM kv WHERE key = ?').get(key);
	if (row === undefined) return fallback;
	try { return JSON.parse(row.value); } catch { return malformed; }
}

export function setKv(db, key, value) {
	db.prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
		.run(key, JSON.stringify(value));
}
