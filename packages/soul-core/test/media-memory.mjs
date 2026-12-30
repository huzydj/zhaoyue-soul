import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../lib/db.js';
import { bumpGeneration, readVecMeta, writeVecMeta } from '../lib/storage/vector-meta.js';
import {
	upsertMediaWork, upsertMediaChunk, archiveMediaWork, deleteMediaWork, getMediaWork,
	importMediaWorks, exportMediaWorks, migrateBiliMemories, recentSelfBrowsed,
	searchMediaCandidates, selectMediaPromptLines, reinforceMedia, recordDigestedWorks,
	clampUtf8Bytes, workEmbedText, formatMediaToolLine
} from '../lib/media-memory.js';
import { VectorWorker, normalizeToBlob } from '../lib/retrieval.js';
import { prepareCombinedAutomaticRecall, prepareVideoMediaRecall } from '../lib/automatic-recall.js';
import { bulkMemory } from '../lib/memory-bulk.js';
import { isRecentlyRejectedSync, insertMemory } from '../lib/soul-memory.js';
import { importMemories } from '../lib/importer.js';
import { tokenizeForBm25 } from '../lib/segment.js';

async function withTempDb(fn) {
	const dir = mkdtempSync(join(tmpdir(), 'fish-media-test-'));
	const prev = process.env.DSH_HOME;
	process.env.DSH_HOME = dir;
	const db = openDatabase();
	const clock = { now: () => 1_760_000_000_000 };
	try {
		return await fn({ db, clock, dir });
	} finally {
		db.close();
		if (prev === undefined) delete process.env.DSH_HOME;
		else process.env.DSH_HOME = prev;
		rmSync(dir, { recursive: true, force: true });
	}
}

test('media_work/chunk CRUD, anti-spoiler rules, and vector cleanup triggers', () => withTempDb(({ db, clock }) => {
	const now = clock.now();
	const r = upsertMediaWork(db, null, {
		scope: 'owner', kind: 'game', title: '荒野大镖客：救赎2',
		aliases: '大表哥2 / RDR2 / 亚瑟摩根 / 迈卡',
		status: 'in_progress', progress: '打到第四章圣丹尼斯',
		impression: '画面太绝了，目前很喜欢亚瑟',
		summary: '范德林德帮派在西部末期逃亡的故事'
	}, now, { enqueue: false });
	assert.equal(r.created, true);
	const safeChunk = upsertMediaChunk(db, null, r.id, {
		topic: '营地生活', triggers: '营地 / 马蹄铁高台', content: '第二章营地氛围非常温馨。', spoilerSafe: true
	}, now, { enqueue: false });
	const spoilerChunk = upsertMediaChunk(db, null, r.id, {
		topic: '亚瑟结局', triggers: '日出 / 肺结核', content: '亚瑟最后在山头看日出离世。', spoilerSafe: false
	}, now, { enqueue: false });

	// in_progress 状态只返回无剧透安全块
	const noSpoiler = getMediaWork(db, r.id, { includeChunks: true, includeSpoilers: false });
	assert.equal(noSpoiler.chunks.length, 1);
	assert.equal(noSpoiler.chunks[0].id, safeChunk.id);

	// 通关后开放全部细节块
	upsertMediaWork(db, null, { id: r.id, title: '荒野大镖客：救赎2', status: 'completed', progress: '已通关' }, now + 1000, { enqueue: false });
	const withSpoiler = getMediaWork(db, r.id, { includeChunks: true, includeSpoilers: false });
	assert.equal(withSpoiler.chunks.length, 2);
	assert.ok(formatMediaToolLine({ work: withSpoiler, chunk: spoilerChunk.chunk }, now).startsWith(`W${r.id}/C${spoilerChunk.id}`));

	// 写入 media_vec 并验证归档触发器同步清理父卡和子块向量
	const blob = normalizeToBlob([1, 0, 0, 0]);
	db.prepare("INSERT INTO media_vec (target_type, target_id, model_id, dim, generation_id, blob) VALUES ('work', ?, 'm', 4, 1, ?)").run(r.id, blob);
	db.prepare("INSERT INTO media_vec (target_type, target_id, model_id, dim, generation_id, blob) VALUES ('chunk', ?, 'm', 4, 1, ?)").run(safeChunk.id, blob);
	assert.equal(db.prepare('SELECT COUNT(*) AS n FROM media_vec').get().n, 2);
	archiveMediaWork(db, r.id, now + 2000);
	assert.equal(db.prepare('SELECT COUNT(*) AS n FROM media_vec').get().n, 0);

	// 删除触发器与 bumpGeneration 同样清空 media_vec
	const r2 = upsertMediaWork(db, null, { scope: 'owner', kind: 'book', title: '三体', status: 'completed' }, now, { enqueue: false });
	db.prepare("INSERT INTO media_vec (target_type, target_id, model_id, dim, generation_id, blob) VALUES ('work', ?, 'm', 4, 1, ?)").run(r2.id, blob);
	bumpGeneration(db, { modelId: 'm2', dim: 0, nowMs: now });
	assert.equal(db.prepare('SELECT COUNT(*) AS n FROM media_vec').get().n, 0);
	assert.equal(deleteMediaWork(db, r2.id), true);
}));

test('checklist & JSON import idempotency, same-title multi-kind coexistence, and export roundtrip', () => withTempDb(({ db, clock }) => {
	const raw = `
	艾尔登法环 | 游戏 | 通关 | 最喜欢梅瑟莫和交界地探索 | 老头环/法环/女武神
	三体 | 书籍 | 看完 | 黑暗森林震撼 | 红岸/罗辑/水滴
	三体 | 剧集 | 看到第12集 | 还原度挺高的 | 腾讯版三体
	`;
	const dry = importMediaWorks({ db, clock, worker: null, raw, dryRun: true });
	assert.equal(dry.created, 3);
	assert.equal(db.prepare('SELECT COUNT(*) AS n FROM media_work').get().n, 0);

	const run1 = importMediaWorks({ db, clock, worker: null, raw, dryRun: false });
	assert.equal(run1.created, 3);
	assert.equal(db.prepare('SELECT COUNT(*) AS n FROM media_work').get().n, 3);

	// 再次导入幂等合并，不产生重复行，且同名书与剧集各自保留
	const run2 = importMediaWorks({ db, clock, worker: null, raw, dryRun: false });
	assert.equal(run2.created, 0);
	assert.equal(run2.updated, 3);
	assert.equal(db.prepare('SELECT COUNT(*) AS n FROM media_work').get().n, 3);

	const exported = exportMediaWorks(db, { scope: 'owner' });
	assert.equal(exported.version, 1);
	assert.equal(exported.items.length, 3);
	// 验证长文本嵌入字节限制 ≤ 2046B
	const longWork = { kind: 'game', title: '超长'.repeat(80), aliases: '别名'.repeat(120), impression: '感想'.repeat(200), summary: '剧情'.repeat(300) };
	assert.ok(Buffer.byteLength(workEmbedText(longWork), 'utf8') <= 1600);
	assert.ok(Buffer.byteLength(clampUtf8Bytes('测'.repeat(1000), 2046), 'utf8') <= 2046);
}));

test('migrateBiliMemories respects weekly_source triggers, preserves recall_count, protects mixed weeklies, and guards restore/tombstone/import', () => withTempDb(({ db, clock }) => {
	const now = clock.now();
	const blob = normalizeToBlob([1, 0, 0, 0]);
	writeVecMeta(db, { model_id: 'bge-m3', dim: 4, generation_id: 2, status: 'ready' }, now);

	// 制造两条同名标题但不同 BVID 的 B 站视频 + 1 条非 B 站记忆
	const e1 = insertMemory(db, null, { ownerId: 'self', channel: 'bili', channelId: 'bili:video:BV1AAAA111111', kind: 'event', content: '我在B站刷到UP1的视频《重复标题》：挺有趣', importance: 1 }, now - 5000);
	const e2 = insertMemory(db, null, { ownerId: 'self', channel: 'bili', channelId: 'bili:video:BV1BBBB222222', kind: 'event', content: '我在B站刷到UP2的视频《重复标题》：也不错', importance: 1 }, now - 4000);
	const chatMem = insertMemory(db, null, { ownerId: 'user:master', channel: 'qq-private', channelId: 'private:10001', kind: 'fact', content: '主人喜欢喝乌龙茶', importance: 3 }, now - 3000);
	db.prepare('UPDATE memory SET recall_count = 7, last_recalled_at = ? WHERE id = ?').run(now - 1000, e1);

	// 1 条旧单来源 B 站周记 + 1 条混合来源周记（不能被归档）
	const wBili = insertMemory(db, null, { ownerId: 'self', channel: 'bili', channelId: 'bili:video:BV1AAAA111111', kind: 'weekly', content: '单来源B站周记', importance: 2 }, now - 2000);
	const wMixed = insertMemory(db, null, { ownerId: 'self', channel: 'bili', channelId: 'bili:self', kind: 'weekly', content: '混合来源周记', importance: 2 }, now - 2000);
	db.prepare('INSERT INTO weekly_source (summary_id, source_id) VALUES (?, ?)').run(wBili, e1);
	db.prepare('INSERT INTO weekly_source (summary_id, source_id) VALUES (?, ?)').run(wMixed, e2);
	db.prepare('INSERT INTO weekly_source (summary_id, source_id) VALUES (?, ?)').run(wMixed, chatMem);

	for (const id of [e1, e2, wBili, wMixed, chatMem]) {
		db.prepare("INSERT INTO vec (memory_id, model_id, dim, generation_id, blob) VALUES (?, 'bge-m3', 4, 2, ?)").run(id, blob);
	}
	db.prepare(`INSERT INTO bili_seen (bvid, aid, title, owner_name, source, impression, skipped, liked, favorited, memory_id, seen_at, seen_real_at)
		VALUES ('BV1AAAA111111', '1', '重复标题', 'UP1', 'recommend', '挺有趣', 0, 1, 0, ?, ?, ?)`).run(e1, now - 5000, now - 5000);
	db.prepare(`INSERT INTO bili_seen (bvid, aid, title, owner_name, source, impression, skipped, liked, favorited, memory_id, seen_at, seen_real_at)
		VALUES ('BV1BBBB222222', '2', '重复标题', 'UP2', 'recommend', '也不错', 0, 0, 0, ?, ?, ?)`).run(e2, now - 4000, now - 4000);

	const rep = migrateBiliMemories(db, now);
	assert.equal(rep.migratedWorks, 2);
	assert.equal(rep.archivedEvents, 2);
	assert.equal(rep.archivedWeeklies, 1);
	assert.deepEqual(rep.skippedMixedWeeklies, [wMixed]);
	assert.equal(rep.residualVecAfter, 0);

	// 核查外键完整性、recall_count 保留、重复标题共存
	assert.equal(db.prepare('PRAGMA foreign_key_check').all().length, 0);
	const migrated1 = db.prepare("SELECT * FROM media_work WHERE source_ref = 'bili:BV1AAAA111111'").get();
	const migrated2 = db.prepare("SELECT * FROM media_work WHERE source_ref = 'bili:BV1BBBB222222'").get();
	assert.equal(migrated1.recall_count, 7);
	assert.equal(migrated1.pinned, 1);
	assert.ok(migrated2);

	// 核查已迁移记忆不会被 bulkMemory 恢复、不会触发 30 天墓碑、不会被旧导入回灌
	const bulkRes = bulkMemory({ db, clock, worker: { enqueueRealtime() {} }, ids: [e1], action: 'restore' });
	assert.equal(bulkRes.changed, 0);
	assert.equal(isRecentlyRejectedSync(db, 'self', '我在B站刷到UP1的视频《重复标题》：挺有趣', now), null);
	const impRes = importMemories({
		db, clock, worker: { enqueueRealtime() {} },
		items: [{ ownerId: 'self', channel: 'bili', channelId: 'bili:video:BV1AAAA111111', kind: 'event', content: '我在B站刷到UP1的视频《重复标题》：挺有趣' }]
	});
	assert.equal(impRes.inserted, 0);
	assert.equal(impRes.skipped, 1);

	// recentSelfBrowsed 严格只返回 self，不混入 owner 作品
	upsertMediaWork(db, null, { scope: 'owner', kind: 'game', title: '私密游戏', impression: '主人私人感想', status: 'completed' }, now, { enqueue: false });
	const browsed = recentSelfBrowsed(db, { limit: 5 });
	assert.equal(browsed.length, 2);
	assert.ok(browsed.every((x) => x.kind === 'bili'));

	// 幂等重复迁移不出错、不重复建卡
	const rep2 = migrateBiliMemories(db, now + 1000);
	assert.equal(rep2.createdWorks, 0);
	assert.equal(rep2.archivedEvents, 0);
}));

test('VectorWorker backfills media_vec without bumping generation and rebuilds all 3 targets', async () => {
	await withTempDb(async ({ db, clock }) => {
		const now = clock.now();
		writeVecMeta(db, { model_id: 'bge-m3', dim: 4, generation_id: 2, status: 'ready' }, now);
		const w = upsertMediaWork(db, null, { scope: 'owner', kind: 'game', title: '空洞骑士', aliases: '小骑士/圣巢', summary: '虫子王国冒险', status: 'completed' }, now, { enqueue: false });
		upsertMediaChunk(db, null, w.id, { topic: '白宫', content: '苦痛之路跳跳乐', spoilerSafe: true }, now, { enqueue: false });

		let embedCalls = 0;
		const fakeEmbedder = {
			getConfig: () => ({ enabled: true, baseURL: 'http://127.0.0.1:11434/v1', apiKey: 'x', model: 'bge-m3' }),
			async embedDetailed(inputs) {
				embedCalls++;
				return { ok: true, vectors: inputs.map(() => [0.5, 0.5, 0.5, 0.5]), latencyMs: 5 };
			}
		};
		const worker = new VectorWorker({ db, embedder: fakeEmbedder, clock });
		assert.equal(worker.coverageSnapshot().media.unvectorized, 2);
		await worker.tick();
		assert.equal(embedCalls, 1);
		assert.equal(worker.coverageSnapshot().media.vectorized, 2);
		assert.equal(worker.coverageSnapshot().media.unvectorized, 0);
		assert.equal(readVecMeta(db).generation_id, 2);
	});
});

test('prepareCombinedAutomaticRecall shares single query embedding, handles empty main pool, respects room & privacy, and supports video-analysis recall', async () => {
	await withTempDb(async ({ db, clock }) => {
		const now = clock.now();
		writeVecMeta(db, { model_id: 'bge-m3', dim: 4, generation_id: 2, status: 'ready' }, now);
		const w = upsertMediaWork(db, null, {
			scope: 'owner', kind: 'game', title: '荒野大镖客：救赎2', aliases: '大表哥2 / 亚瑟摩根',
			status: 'completed', impression: '亚瑟看日出太刀了', summary: '西部帮派牛仔故事'
		}, now, { enqueue: false });
		db.prepare("INSERT INTO media_vec (target_type, target_id, model_id, dim, generation_id, blob) VALUES ('work', ?, 'bge-m3', 4, 2, ?)").run(w.id, normalizeToBlob([1, 0, 0, 0]));

		let embedCount = 0;
		let rerankCalls = 0;
		const fakeEmbedder = {
			async embed(inputs) {
				embedCount++;
				return { ok: true, vectors: inputs.map(() => [1, 0, 0, 0]), latencyMs: 5 };
			}
		};
		const fakeRerank = async (_q, rows) => {
			rerankCalls++;
			return rows.map((_, i) => ({ index: i, score: 0.85 }));
		};

		// 主记忆为空时仍能命中作品，且只调 1 次 embed + 1 次 rerank
		const res = await prepareCombinedAutomaticRecall({
			db, clock, embedder: fakeEmbedder, characterId: 'feiyu', ownerId: 'user:master',
			config: { topK: 4, rerank: { enabled: true, minScore: 0.45, maxCandidates: 8 } },
			embeddingCfg: { enabled: true, model: 'bge-m3' },
			query: '那个骑马看日出的牛仔好刀',
			media: { ownerAuthorized: true, ownerId: 'user:master', allowSelf: true, maxCandidates: 3 }
		}, fakeRerank);
		assert.equal(embedCount, 1);
		assert.equal(rerankCalls, 1);
		assert.equal(res.memories.length, 0);
		assert.equal(res.media.length, 1);
		assert.equal(res.media[0].work.id, w.id);

		// 权限隔离：未授权 ownerAuthorized=false 时绝不返回主人作品
		const groupRes = await prepareCombinedAutomaticRecall({
			db, clock, embedder: fakeEmbedder, characterId: 'feiyu', ownerId: 'user:other',
			config: { topK: 4, rerank: { enabled: true, minScore: 0.45, maxCandidates: 8 } },
			embeddingCfg: { enabled: true, model: 'bge-m3' },
			query: '大表哥2亚瑟摩根',
			media: { ownerAuthorized: false, allowSelf: false }
		}, fakeRerank);
		assert.equal(groupRes.media.length, 0);

		// 视频续答召回
		const vidHits = await prepareVideoMediaRecall({
			db, clock, embedder: fakeEmbedder,
			config: { topK: 4, rerank: { enabled: true, minScore: 0.45 } },
			embeddingCfg: { enabled: true, model: 'bge-m3' },
			query: '【AMV】西部牛仔最后的日出\n亚瑟摩根致敬混剪'
		}, fakeRerank);
		assert.equal(vidHits.length, 1);
		assert.equal(vidHits[0].work.id, w.id);

		// reinforceMedia 不影响主记忆表
		reinforceMedia(db, [w.id], now + 1000);
		assert.equal(db.prepare('SELECT recall_count FROM media_work WHERE id = ?').get(w.id).recall_count, 1);
	});
});

test('recordDigestedWorks captures owner works, skips negations, and respects impression_locked', () => withTempDb(({ db, clock }) => {
	const now = clock.now();
	const locked = upsertMediaWork(db, null, {
		scope: 'owner', kind: 'game', title: '艾尔登法环', status: 'completed',
		impression: '手写锁定感想', impressionLocked: true
	}, now, { enqueue: false });

	const written = recordDigestedWorks(db, null, {
		now: now + 1000,
		lines: [
			{ self: false, ownerId: 'user:master', text: '我没玩过塞尔达，只云过' },
			{ self: false, ownerId: 'user:master', text: '最近开始看葬送的芙莉莲，看到第6集了超治愈' },
			{ self: false, ownerId: 'user:master', text: '又聊到艾尔登法环了，DLC真难' }
		],
		parsed: {
			works: [
				{ title: '塞尔达', kind: 'game', status: 'completed', impression: '云过' },
				{ title: '葬送的芙莉莲', kind: 'anime', status: 'in_progress', progress: '看到第6集', impression: '超治愈' }
			]
		}
	});
	assert.equal(written, 1);
	assert.equal(db.prepare("SELECT COUNT(*) AS n FROM media_work WHERE title = '塞尔达'").get().n, 0);
	const frieren = db.prepare("SELECT * FROM media_work WHERE title = '葬送的芙莉莲'").get();
	assert.equal(frieren.status, 'in_progress');
	assert.equal(frieren.progress, '看到第6集');

	// 已锁定感想不会被被动整理覆盖
	recordDigestedWorks(db, null, {
		now: now + 2000,
		lines: [{ self: false, ownerId: 'user:master', text: '艾尔登法环DLC真难' }],
		parsed: { works: [{ title: '艾尔登法环', kind: 'game', impression: '随便覆盖' }] }
	});
	assert.equal(db.prepare('SELECT impression FROM media_work WHERE id = ?').get(locked.id).impression, '手写锁定感想');
}));

test('主人新作品须有原话依据，允许简写、全角标题及对已有作品的明确进度回答', () => withTempDb(({db, clock}) => {
	const now = clock.now();
	const user = text => ({ ownerId:'user:master', text });
	const title = '月球探险记：第二季';
	const extract = (lines, work) => recordDigestedWorks(db, null, {
		lines, now, parsed:{works:[{kind:'tv', title, ...work}]}
	});
	assert.equal(extract([user('今天好累'),{self:true,text:'我想看'+title}], {}), 0);
	assert.equal(extract([user('看到第六集了')], {progress:'第六集'}), 0);
	assert.equal(extract([user('最近在追月探二')], {aliases:'月探二 / 月球探险'}), 1);
	assert.equal(extract([user('月探二看到第三集了')], {progress:'第三集'}), 1);
	assert.equal(extract([user('月球探险记第二季看到第五集啦')], {progress:'第五集'}), 1);
	assert.equal(extract([{self:true,text:'月探二看到哪里了'}, user('看到第六集啦')], {progress:'第六集'}), 1);
	assert.equal(extract([user('明天不想看月探二')], {status:'dropped'}), 0);
	assert.equal(extract([user('第七集了'), {self:true,text:'月探二追到哪儿了'}], {progress:'第七集'}), 0);
	const rows = db.prepare("SELECT title, progress FROM media_work WHERE scope='owner'").all();
	assert.equal(rows.length, 1);
	assert.equal(rows[0].title, title);
	assert.equal(rows[0].progress, '第六集');
}));
