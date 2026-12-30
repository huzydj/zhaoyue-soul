import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { openDatabase } from '../lib/db.js';
import { createGatewaySoul } from '../lib/gateway-soul.js';
import { companionSummaries } from '../lib/storage/companion-summaries.js';
import { CHARACTER_ID, fishSoulDir } from '../lib/storage/instance.js';

const owner = { ownerId: 'user:master' };
const other = { ownerId: 'user:test' };

function fixture(t) {
	const home = mkdtempSync(join(tmpdir(), 'companion-summary-'));
	const previous = process.env.DSH_HOME;
	process.env.DSH_HOME = home;
	const db = openDatabase();
	const observer = new DatabaseSync(join(fishSoulDir(), 'soul.db'));
	const queue = [], journal = [], dispose = [];
	const now = 1_800_000_000_000;
	t.after(() => {
		for (const close of dispose.reverse()) close();
		observer.close();
		db.close();
		if (previous === undefined) delete process.env.DSH_HOME;
		else process.env.DSH_HOME = previous;
		rmSync(home, { recursive: true, force: true });
	});
	const count = () => observer.prepare('SELECT COUNT(*) AS n FROM memory').get().n;
	const worker = { enqueueRealtime(id, content) { queue.push({ id, content, count: count(), open: db.isTransaction }); } };
	const memory = { journal: { add(channel, item) { journal.push({ channel, item, count: count(), open: db.isTransaction }); } } };
	const binding = { id: 1, status: 'active', session_id: 'hub', channel_id: 'owner:master' };
	const gateway = { ownerAnchorSession: () => binding };
	const soul = createGatewaySoul({
		db, gateway, memory, worker, clock: { now: () => now }, getConfig: () => ({}), persona: { name: '示例' },
		channels: {}, prompt: {}, turns: {}, search: {}, resources: { defer: fn => dispose.push(fn) }
	});
	const summaries = companionSummaries(db, () => assert.fail('只读测试不应调用存储写入回调'));
	return { db, observer, worker, queue, journal, count, summaries, pending: soul.pendingShares, save: soul.saveCompanionSummary };
}

test('同一来源只保存一次，提交完成后索引和近况都能从另一连接读取新记录', t => {
	const { db, queue, journal, count, save, summaries } = fixture(t);
	const id = randomUUID();
	const content = '一起看了台风预报';
	assert.equal(summaries.saved(owner.ownerId, id), false);
	save(owner, id, content);
	save(owner, id, '同源重试不能替换内容');
	assert.equal(summaries.saved(owner.ownerId, id), true);
	assert.equal(summaries.saved(other.ownerId, id), false);
	assert.equal(count(), 1);
	const row = db.prepare('SELECT * FROM memory').get();
	assert.equal(row.character_id, CHARACTER_ID);
	assert.equal(row.visibility, 'private');
	assert.equal(row.content, content);
	assert.equal(row.owner_id, owner.ownerId);
	assert.equal(row.source_session, 'companion:' + id);
	assert.deepEqual(queue, [{ id: row.id, content, count: 1, open: false }]);
	assert.deepEqual(journal, [{ channel: 'companion:master', item: {
		kind: 'companion_summary', who: '示例', ownerId: owner.ownerId, self: true,
		text: '[窗口陪伴小结] ' + content, sourceId: 'companion:' + id
	}, count: 1, open: false }]);
});

test('已结束或遗忘的记录仍阻止重学，待确认文件重放也不能恢复小结', t => {
	const { db, summaries, save, pending, count, queue, journal } = fixture(t);
	for (const status of ['forgotten', 'outdated', 'archived', 'superseded']) {
		const id = randomUUID();
		save(owner, id, status);
		db.prepare('UPDATE memory SET status = ? WHERE source_session = ?').run(status, 'companion:' + id);
		save(owner, id, '重试');
		assert.equal(summaries.saved(owner.ownerId, id), true);
		pending.stage({ ...owner, sessionId: 'hub', channelId: 'owner:master', bindingId: 1 }, id, '旧文件',
			{ reason: 'expired', startedAt: Date.now() - 100 });
		assert.deepEqual(pending.list(), []);
		assert.equal(pending.decide(id, 'accept'), false);
	}
	assert.equal(count(), 4);
	assert.equal(queue.length, 4);
	assert.equal(journal.length, 4);
	assert.deepEqual(summaries.recent(owner.ownerId), []);
});

test('小结按角色、主人和完整来源区分，时间相同时只返回最后两条有效记录', t => {
	const { db, save, summaries } = fixture(t);
	save(owner, 'share', '另一角色');
	db.prepare("UPDATE memory SET character_id = 'other'").run();
	assert.equal(summaries.saved(owner.ownerId, 'share'), false);
	save(owner, 'share', '第一条');
	save(owner, 'share-2', '第二条');
	save(owner, 'share-3', '第三条');
	save(other, 'share-3', '另一主人');
	for (const [id, change] of [
		['expired', 'valid_to = updated_at'], ['replaced', 'superseded_by = 1'],
		['wrong-prefix', "source_session = 'other:share'"], ['unrelated', "channel = 'qq-private'"]
	]) {
		save(owner, id, id);
		db.exec('UPDATE memory SET ' + change + ' WHERE id = (SELECT MAX(id) FROM memory)');
	}
	assert.deepEqual(summaries.recent(owner.ownerId).map(m => m.content), ['第三条', '第二条']);
	assert.deepEqual(summaries.recent(other.ownerId).map(m => m.content), ['另一主人']);
	assert.equal(summaries.saved(owner.ownerId, 'share-'), false);
	assert.equal(summaries.saved(other.ownerId, 'share'), false);
	assert.throws(() => save(owner, 'x'.repeat(71), '不可截断来源'), /ID/);
});

test('插入失败完整回滚，写锁冲突不产生索引或近况，解除后可按原来源重试', t => {
	const { db, observer, save, queue, journal, count } = fixture(t);
	const id = randomUUID();
	db.exec(`CREATE TEMP TRIGGER reject_summary AFTER INSERT ON memory
		BEGIN SELECT RAISE(ABORT, 'summary test failure'); END`);
	assert.throws(() => save(owner, id, '未提交'), /summary test failure/);
	assert.equal(db.isTransaction, false);
	assert.equal(count(), 0);
	db.exec('DROP TRIGGER reject_summary; PRAGMA busy_timeout = 5');
	observer.exec('BEGIN IMMEDIATE');
	try { assert.throws(() => save(owner, id, '写冲突'), /locked/); }
	finally { observer.exec('ROLLBACK'); }
	assert.equal(db.isTransaction, false);
	assert.equal(queue.length, 0);
	assert.equal(journal.length, 0);
	save(owner, id, '成功重试');
	assert.equal(count(), 1);
	assert.equal(queue[0].content, '成功重试');
	assert.equal(journal.length, 1);
});

test('提交后索引不可用仍记入近况，重试不会重复写入', t => {
	const { worker, save, journal, count } = fixture(t);
	const log = t.mock.method(console, 'warn', () => {});
	worker.enqueueRealtime = () => { throw Error('PRIVATE'); };
	save(owner, 'committed', '已保存');
	save(owner, 'committed', '重试');
	assert.equal(count(), 1);
	assert.equal(journal.length, 1);
	assert.equal(log.mock.callCount(), 1);
	assert.doesNotMatch(log.mock.calls[0].arguments.join(' '), /PRIVATE/);
});
