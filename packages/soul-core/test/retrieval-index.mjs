import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openDatabase } from '../lib/db.js';
import { bm25Search, MemoryTerms, queryForBm25 } from '../lib/segment.js';
import { loadCandidates, normalizeToBlob, recallSync, vectorRanks } from '../lib/retrieval.js';

function setup(t) {
	const dir = mkdtempSync(join(tmpdir(), 'recall-index-'));
	const old = process.env.DSH_HOME;
	process.env.DSH_HOME = dir;
	const db = openDatabase(), writer = openDatabase();
	t.after(() => {
		db.close();
		writer.close();
		if (old === undefined) delete process.env.DSH_HOME;
		else process.env.DSH_HOME = old;
		rmSync(dir, { recursive: true, force: true });
	});
	const add = db.prepare(`INSERT INTO memory(owner_id, channel, kind, content, keywords, created_at, updated_at)
		VALUES ('user:1', 'chat', ?, ?, ?, ?, 100)`);
	const embed = db.prepare("INSERT OR REPLACE INTO vec VALUES (?, 'demo', 2, ?, ?)");
	const opts = {
		db, clock: { now: () => 100 }, config: { topK: 100 }, characterId: 'feiyu', ownerId: 'user:1', query: 'alpha',
		queryVector: { qf32: new Float32Array([1, 0]), meta: { generation_id: 1, model_id: 'demo', dim: 2 } }
	};
	return { db, writer, opts, add, embed };
}

test('inverted index matches full BM25, including ties, repeated terms, single characters and edits', t => {
	const { db, add, opts } = setup(t);
	for (let i = 0; i < 160; i++) {
		add.run(i % 3 ? 'event' : 'fact', String(i), ['考', 'alpha', '考试 beta', 'alpha alpha', ''][i % 5], i % 8);
	}
	const docs = () => loadCandidates(db, opts.characterId, opts.ownerId);
	const index = new MemoryTerms();
	for (const row of docs()) index.add(row);
	function check() {
		for (const query of ['alpha', '考试 alpha alpha', 'beta', 'missing', '']) {
			const q = queryForBm25(query);
			const expected = bm25Search(docs(), q.terms, 100, 50, { decay: false, weights: q.weights });
			assert.deepEqual(index.search(q, 50), expected);
			const rows = recallSync({ ...opts, query, config: { topK: 100, fusionMethod: 'weighted' } });
			assert.deepEqual(rows.map(r => r.id), expected.map(r => r.id));
		}
	}
	check();
	db.exec("DELETE FROM memory WHERE id=1; UPDATE memory SET keywords='alpha', kind='event', created_at=999 WHERE id=3");
	index.remove(1);
	index.remove(3);
	index.add(docs().find(r => r.id === 3));
	check();
});

test('hot lookups avoid full loads, refresh changed IDs and read current display fields', async t => {
	const { db, add, embed, opts } = setup(t);
	for (let i = 1; i <= 80; i++) {
		add.run('fact', String(i), 'alpha', i);
		embed.run(i, 1, normalizeToBlob([1, 0]));
	}
	const ranks = async () => [...(await vectorRanks(opts)).ranks.keys()];
	const first = Array.from({ length: 50 }, (_, i) => i + 1);
	assert.deepEqual(await ranks(), first);
	recallSync(opts);
	const queries = [];
	const prepare = db.prepare.bind(db);
	db.prepare = sql => {
		if (/SELECT memory_id, blob|SELECT id, keywords/.test(sql)) queries.push(sql);
		return prepare(sql);
	};
	db.exec('UPDATE memory SET importance=3, recall_count=7 WHERE id=80');
	assert.deepEqual(await ranks(), first);
	assert.equal(recallSync(opts)[0].recall_count, 7);
	assert.deepEqual(queries, []);
	embed.run(1, 1, normalizeToBlob([-1, 0]));
	assert.deepEqual(await ranks(), [...first.slice(1), 51]);
	embed.run(1, 1, normalizeToBlob([1, 0]));
	assert.deepEqual(await ranks(), first);
	db.exec("UPDATE memory SET keywords='beta' WHERE id=80");
	assert.equal(recallSync(opts)[0].id, 79);
	assert.ok(queries.length >= 3 && queries.every(sql => sql.includes('json_each')));
});

test('changes respect transactions, external writes, permissions, deletes and generation switches', async t => {
	const { db, writer, add, embed, opts } = setup(t);
	add.run('fact', 'alpha', 'alpha', 1);
	embed.run(1, 1, normalizeToBlob([1, 0]));
	async function check(ids) {
		const vec = await vectorRanks(opts);
		assert.deepEqual([...vec.ranks.keys()], ids);
		assert.deepEqual(recallSync(opts).map(r => r.id), ids);
		assert.deepEqual(recallSync({ ...opts, vec, explain: true }).recalled.map(r => r.id), ids);
	}
	await check([1]);
	db.exec("BEGIN; UPDATE memory SET owner_id='user:2'");
	await check([]);
	db.exec('ROLLBACK');
	await check([1]);
	writer.exec("UPDATE memory SET visibility='private'");
	opts.excludePrivate = true;
	await check([]);
	opts.excludePrivate = false;
	await check([1]);
	writer.exec("UPDATE memory SET status='archived'");
	await check([]);
	db.exec("UPDATE memory SET status='active'");
	await check([1]);
	embed.run(1, 2, normalizeToBlob([1, 0]));
	assert.equal((await vectorRanks(opts)).ranks.size, 0);
	opts.queryVector.meta.generation_id = 2;
	await check([1]);
	db.exec('DELETE FROM memory');
	await check([]);
});

test('read-only queries work before and after warming, and SQL changes count only the outer write', async t => {
	const { db, opts, add, embed } = setup(t);
	add.run('fact', 'alpha', 'alpha', 1);
	embed.run(1, 1, normalizeToBlob([1, 0]));
	for (const mode of ['ON', 'OFF', 'ON', 'OFF']) {
		db.exec('PRAGMA query_only=' + mode);
		assert.equal(recallSync(opts).length, 1);
		assert.equal((await vectorRanks(opts)).ranks.size, 1);
	}
	const change = db.prepare("UPDATE memory SET keywords='beta' WHERE id=1").run();
	assert.equal(change.changes, 1);
	assert.equal(db.prepare('SELECT changes() AS n').get().n, 1);
	assert.deepEqual(recallSync(opts), []);
});
