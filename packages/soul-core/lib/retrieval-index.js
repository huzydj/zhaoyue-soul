// Connection-local change tracking. TEMP triggers see ordinary SQL, worker writes,
// cascading deletes and restore operations. Their queue rolls back with the write.
const caches = new WeakMap();
// Separate LRU budgets prevent a large vector scope evicting the matching term index.
const MAX_ENTRIES = 4;
const MAX_BYTES = 256 * 1024 * 1024;
const MAX_CHANGES = 2048;

function watch(db) {
	db.exec('CREATE TEMP TABLE IF NOT EXISTS recall_dirty(id INTEGER PRIMARY KEY, terms INTEGER NOT NULL)');
	for (const [table, id] of [['memory', 'id'], ['vec', 'memory_id']]) {
		for (const op of ['INSERT', 'UPDATE', 'DELETE']) {
			// Reinforcement, timestamps and other display fields are read from SQL at fusion.
			const columns = table === 'memory' && op === 'UPDATE'
				? ' OF id,character_id,owner_id,about,channel_id,status,valid_to,visibility,keywords,kind,created_at' : '';
			const mark = ref => `INSERT INTO recall_dirty VALUES (${ref}.${id}, ${table === 'memory' ? 1 : 0})
				ON CONFLICT DO UPDATE SET terms = terms OR excluded.terms;`;
			db.exec(`CREATE TEMP TRIGGER IF NOT EXISTS recall_${table}_${op} AFTER ${op}${columns} ON main.${table}
				BEGIN
					${op === 'INSERT' ? '' : mark('OLD')}
					${op === 'DELETE' ? '' : mark('NEW')}
				END`);
		}
	}
	const cache = { terms: new Map(), vectors: new Map(), version: null };
	caches.set(db, cache);
	return cache;
}

function synchronize(db) {
	const cache = caches.get(db) ?? watch(db);
	const version = db.prepare('PRAGMA main.data_version').get().data_version;
	const changes = db.prepare('SELECT id, terms FROM temp.recall_dirty LIMIT ?').all(MAX_CHANGES + 1);
	for (const entries of [cache.terms, cache.vectors]) {
		if (version !== cache.version || changes.length > MAX_CHANGES) {
			entries.clear();
		} else if (changes.length) {
			for (const [key, { dirty }] of entries) {
				for (const { id, terms } of changes) {
					if (terms || entries === cache.vectors) dirty.add(id);
				}
				if (dirty.size > MAX_CHANGES) entries.delete(key);
			}
		}
	}
	cache.version = version;
	if (changes.length) db.exec('DELETE FROM temp.recall_dirty');
	return cache;
}

// Never publish a transaction's uncommitted state to a subsequent read.
// Remove before updating so that even a failed refresh cannot leave a partial index.
export function retrievalIndex(db, type, scope, create, refresh) {
	if (db.isTransaction || db.prepare('PRAGMA query_only').get().query_only) {
		const index = create();
		refresh(index, null);
		return index;
	}
	const entries = synchronize(db)[type];
	const key = JSON.stringify(scope);
	const entry = entries.get(key);
	entries.delete(key);
	const index = entry?.index ?? create();
	if (!entry || entry.dirty.size) refresh(index, entry ? [...entry.dirty] : null);
	if (index.bytes <= MAX_BYTES) {
		let bytes = index.bytes;
		for (const other of entries.values()) bytes += other.index.bytes;
		while (entries.size >= MAX_ENTRIES || bytes > MAX_BYTES) {
			const oldest = entries.keys().next().value;
			bytes -= entries.get(oldest).index.bytes;
			entries.delete(oldest);
		}
		entries.set(key, { index, dirty: new Set() });
	}
	return index;
}
