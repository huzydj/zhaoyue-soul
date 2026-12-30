import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openDatabase } from '../lib/db.js';
import { writeVecMeta } from '../lib/storage/vector-meta.js';
import { insertMemory } from '../lib/soul-memory.js';
import { isHistoricalQuery, normalizeToBlob, recall, recallSync, vectorRanks } from '../lib/retrieval.js';
import { automaticQuery, prepareAutomaticRecall, visibleAutomaticRecall } from '../lib/automatic-recall.js';
import { debugRecall } from '../lib/behavior.js';

const now = Date.parse('2026-12-19T12:00:00+08:00'), day = 86_400_000;
const ownerId = 'user:master';
const query = '还记得以前第一次去海边带的是什么相机？';
const camera = '三个月前第一次去海边带了银色胶片相机';

function setup(t) {
	const dir = mkdtempSync(join(tmpdir(), 'fish-history-'));
	const old = process.env.DSH_HOME;
	process.env.DSH_HOME = dir;
	const db = openDatabase();
	t.after(() => {
		db.close();
		if (old === undefined) delete process.env.DSH_HOME;
		else process.env.DSH_HOME = old;
		rmSync(dir, { recursive: true, force: true });
	});
	writeVecMeta(db, { dim: 2, model_id: 'fixture' }, now);
	const options = {
		db, clock: { now: () => now }, characterId: 'feiyu', ownerId, config: { topK: 8 }, query, text: query,
		embeddingCfg: { model: 'fixture' }, embedder: { embed: async () => ({ vectors: [[1, 0]] }) }
	};
	function insert(content, age, distance, extra = {}) {
		const id = insertMemory(db, null, { ownerId, channel: 'qq-private', kind: 'event', content, importance: 2, ...extra }, now - age * day);
		db.prepare('INSERT INTO vec(memory_id,generation_id,dim,model_id,blob) VALUES (?,1,2,?,?)')
			.run(id, 'fixture', normalizeToBlob([1, distance]));
		return id;
	}
	return { db, options, insert };
}

function beach(t) {
	const fixture = setup(t);
	fixture.insert(camera, 90, 0);
	['最近海边有海鸥', '海边有一家便利店', '去海边看了晚霞', '海边的贝壳很漂亮', '今天海边有点冷',
		'一直想去海边', '喜欢海边的风声', '海边拍了几张照片'].forEach((text, i) => fixture.insert(text, 1, (i + 1) / 10));
	return fixture;
}

test('私聊自述在向量、关键词、重排和最终展示前都要匹配主人和来源，换号或群聊不借用', async t => {
	const { db, options, insert } = setup(t);
	const self = { ownerId:'self', channelId:'private:101', sourceSession:'chat' };
	const id = insert(camera, 1, 0, self);
	const other = insert('同一海边的另一台相机', 2, 0, {...self, channelId:'private:102'});
	const authorized = {...options,selfChannel:self.channelId};
	assert.deepEqual((await recall(authorized)).map(i => i.id),[id]);
	const approved = await prepareAutomaticRecall(authorized, async (_, pool) => {
		assert.deepEqual(pool.map(i => i.id), [id]);
		return [{index:0, score:1}];
	});
	assert.equal(approved.length,1);
	assert.deepEqual(visibleAutomaticRecall(db,ownerId,approved,{selfChannel:self.channelId,limit:4}).map(r=>r.id),[id]);
	for (const revoked of [{excludePrivate:true},{selfChannel:''},{ownerId:'user:guest'},{ownerId:'self'}]) {
		const opts = {...authorized,...revoked};
		assert.deepEqual([...(await vectorRanks(opts)).ranks.keys()], []);
		assert.deepEqual(recallSync({...opts,vec:null}),[]);
		assert.deepEqual(await recall(opts),[]);
		assert.deepEqual(await prepareAutomaticRecall(opts, async () => assert.fail('unexpected rerank')),[]);
		assert.deepEqual(visibleAutomaticRecall(db,opts.ownerId,approved,{...opts,limit:4}),[]);
		assert.deepEqual((await debugRecall({...opts,inGroup:!!opts.excludePrivate})).recalled,[]);
	}
	assert.deepEqual((await recall({...options,selfChannel:'private:102'})).map(i=>i.id),[other]);
});

test('明确追问往事才暂停衰减，时间词、当前选择和否定不能单独触发', () => {
	for (const q of [query, '你还记得第一次见面吗', '记不记得之前的海边照片', '第一次见面是什么时候？', '上次吃什么？',
		'三个月前我们去了哪儿', '去年用过哪款相机？', '帮我回忆一下当时的海边旅行']) {
		assert.equal(isHistoricalQuery(q), true, q);
	}
	for (const q of ['海边相机', '还记得吗？', '还记得以前吗？', '上次呢？', '上次我去过海边', '我还记得以前的海边',
		'第一次去海边要带什么？', '别再提去年去海边带的是什么相机', '不想回忆以前的海边旅行', '以前去过海边，今天买什么？',
		'去海边之前买什么？', '别回忆上次去哪吃饭的事', '不是以前吃什么，而是该吃什么？', '我不记得上次吃什么了',
		'跟上次一样，推荐吃什么？', '你还记得今天的安排吗？', automaticQuery('然后呢？', [query])]) {
		assert.equal(isHistoricalQuery(q), false, q);
	}
});

test('同一条双路第一的海边记忆在 1、30、90 天均可进入重排，手查与预览使用同一融合排名', async t => {
	const { db, options } = beach(t);
	const vec = await vectorRanks(options);
	for (const [age, importance] of [[1, 2], [30, 2], [90, 2], [90, 3]]) {
		db.prepare('UPDATE memory SET updated_at=?,created_at=?,importance=? WHERE id=1').run(now - age * day, now - age * day, importance);
		const preview = await debugRecall(options);
		const first = preview.recalled[0];
		assert.deepEqual([first.id, first.bm25Rank, first.vecRank, first.rank, first.decay], [1, 1, 1, 1, 1]);
		assert.equal(preview.others[0].rank, 9);
		assert.equal(preview.others[0].why, '排第 9，只取前 8 条');
		const ids = preview.recalled.map(r => r.id);
		assert.deepEqual(recallSync({ ...options, vec }).map(r => r.id), ids);
		assert.deepEqual((await recall(options)).map(r => r.id), ids);
		const approved = await prepareAutomaticRecall(options, async (_, rows) => {
			assert.deepEqual(rows.map(r => r.id), [1, 2, 3, ...ids.filter(id => id > 3)]);
			return rows.map((r, index) => ({ index, score: r.id === 1 ? 0.95 : 0.01 }));
		});
		assert.deepEqual(approved.map(r => r.id), [1]);
	}
});

test('日常问题仍有真实衰减和全局名次，补入的上一句不能改变意图', async t => {
	const { db, options, insert } = beach(t);
	const text = '去海边带什么相机？';
	const preview = await debugRecall({ ...options, text });
	const old = preview.others[0];
	assert.deepEqual([old.id, old.rank, old.decay], [1, 9, 0.13]);
	assert.match(old.why, /^排第 9，太久没提/u);
	for (const vectorQuery of [text, '', undefined]) {
		await prepareAutomaticRecall({ ...options, query: text + '\n' + query, vectorQuery }, async (_, rows) => {
			// 衰减影响融合名次，但有效向量能把旧记忆送入重排，不直接放行。
			assert.equal(rows.some(r => r.id === 1), vectorQuery !== '');
			return [];
		});
	}
	assert.equal(db.prepare('SELECT recall_count FROM memory WHERE id=1').get().recall_count, 0);
	insert('紫罗兰', 1, 0);
	const offline = await debugRecall({ ...options, embeddingCfg: { enabled: false }, config: { topK: 20, fusionMethod: 'weighted' } });
	assert.equal(offline.recalled[0].id, 1);
	assert.equal(offline.others[0].rank, null);
	assert.match(offline.others[0].why, /关键词对不上/u);
});

test('群聊过滤先于向量截断，历史追问不复活失效记录，展示前再检查权限', async t => {
	const { db, options, insert } = setup(t);
	const id = insert('海滨旅途', 90, 1);
	for (let i = 0; i < 51; i++) insert(camera + i, 1, 0, { private: true });
	insert(camera, 1, 0, { ownerId: 'user:other' });
	insert(camera, 1, 0, { ownerId: 'user:other', about: ownerId, private: true });
	db.prepare("UPDATE memory SET status='archived' WHERE id=?").run(insert(camera, 1, 0));
	db.prepare('UPDATE memory SET valid_to=? WHERE id=?').run(now, insert(camera, 1, 0));
	const group = { ...options, excludePrivate: true };
	const preview = await debugRecall({ ...group, inGroup: true });
	assert.deepEqual(preview.recalled.map(r => [r.id, r.vecRank]), [[id, 1]]);
	assert.deepEqual((await recall(group)).map(r => r.id), [id]);
	const approved = await prepareAutomaticRecall(group, async (_, rows) => {
		assert.deepEqual(rows.map(r => r.id), [id]);
		return [{ index: 0, score: 0.9 }];
	});
	assert.equal(approved.length, 1);
	db.prepare("UPDATE memory SET visibility='private' WHERE id=?").run(id);
	assert.deepEqual(visibleAutomaticRecall(db, ownerId, approved, { excludePrivate: true, limit: 8, query }), []);
});

test('明确追问才保留单次选择，候选预算、阈值、降级与禁用策略不变', async t => {
	const { options, insert } = setup(t);
	const event = insert('去海边旅行吃了鱼丸', 90, 0);
	const preference = insert('最爱吃水果', 2, 1);
	const current = await prepareAutomaticRecall({ ...options, query: '别提以前，今天吃什么？' }, async (_, rows) => {
		assert.deepEqual(rows.map(r => r.id), [preference]);
		return [{ index: 0, score: 0.9 }];
	});
	assert.equal(current[0].id, preference);
	const past = { ...options, query: '上次去海边吃什么？', config: { topK: 2, rerank: { maxCandidates: 1, minScore: 0.8 } } };
	const filtered = await prepareAutomaticRecall(past, async (_, rows) => {
		assert.deepEqual(rows.map(r => r.id), [event]);
		return [{ index: 0, score: 0.79 }];
	});
	assert.deepEqual(filtered, []);
	assert.deepEqual(await prepareAutomaticRecall({ ...past, config: { topK: 0 } }, assert.fail), []);
	assert.deepEqual(await prepareAutomaticRecall({ ...past, query: '上次去哪里看鲸鱼？' }, async () => null), []);
});

test('自动召回只去掉开头独立的实例称呼，保留正文和其他角色名', () => {
	assert.equal(automaticQuery('小岚，' + query, [], ['小岚']), query);
	assert.equal(automaticQuery('小岚的书', [], ['小岚']), '小岚的书');
	assert.equal(automaticQuery('猫猫，今天吃什么', [], ['小岚']), '猫猫，今天吃什么');
});

test('融合前 24 外的向量前三保留重排席位，去重、候选上限和阈值仍生效', async t => {
	const { options, insert } = setup(t);
	const ids = ['银色胶片机', '蓝色单反', '黑色微单'].map((s, i) => insert(s, 5, i / 10));
	for (let i = 0; i < 30; i++) insert('海边相机 ' + i, 1, 1 + i);
	const vec = await vectorRanks(options);
	const fused = recallSync({ ...options, config: { topK: 24 }, vec });
	assert.ok(fused.every(row => !ids.includes(row.id)));
	for (const limit of [2, 8]) {
		const got = await prepareAutomaticRecall({ ...options, config: { rerank: { maxCandidates: limit } } }, async (_, rows) => {
			assert.deepEqual(rows.map(r => r.id), [...ids, ...fused.map(r => r.id)].slice(0, limit));
			return rows.map((_, index) => ({ index, score: index === 1 ? 0.98 : 0.01 }));
		});
		assert.deepEqual(got.map(r => r.id), [ids[1]]);
	}
});
