import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../lib/db.js';
import { readVecMeta, writeVecMeta } from '../lib/storage/vector-meta.js';
import { setKv } from '../lib/storage/kv.js';
import { EmbeddingClient, VectorWorker, vectorRanks } from '../lib/retrieval.js';
import { insertMemory } from '../lib/soul-memory.js';
import { fishSoulConfigSchema } from '../lib/config-schema.js';
import { importDshPackage } from '../../shared/hostdeps.mjs';
import { ownerRecallLimits } from '../lib/recall-limits.js';
import { prepareAutomaticRecall, prepareCombinedAutomaticRecall } from '../lib/automatic-recall.js';
import { upsertMediaWork } from '../lib/media-memory.js';
// This test deliberately trips a 3s process-wide cooldown. Isolate its state
// so the next real DSH admission test can still exercise its own reranker.
import { hasRerankEndpoint, localScores, prepareRerankSave, probeRerank, rerankConfig, rerankHealth, rerankPort, rerankPublicConfig, rerankState, resolveRerankTarget, validateRerankPatch } from '../lib/rerank.js?panel-cooldown';

function setPort(t, value) {
	const before = process.env.ZHAOYUE_RERANK_PORT;
	t.after(() => {
		if (before === undefined) delete process.env.ZHAOYUE_RERANK_PORT;
		else process.env.ZHAOYUE_RERANK_PORT = before;
	});
	if (value === undefined) delete process.env.ZHAOYUE_RERANK_PORT;
	else process.env.ZHAOYUE_RERANK_PORT = value;
}

function setup(t) {
	const old = process.env.DSH_HOME;
	process.env.DSH_HOME = mkdtempSync(join(tmpdir(),'fish-vectors-'));
	const dir = process.env.DSH_HOME;
	const db = openDatabase();
	t.after(() => {
		db.close();
		if (old === undefined) delete process.env.DSH_HOME;
		else process.env.DSH_HOME = old;
		rmSync(dir, { recursive:true,force:true });
	});
	const clock = { now: () => Date.parse('2026-03-04T15:02:30+08:00') };
	const insert = (content,opts = {}) => insertMemory(db,null,{ownerId:'user:1',channel:'qq-private',kind:'fact',content,...opts},clock.now());
	const cfg = {enabled:true,model:'local',baseURL:'https://fixture.invalid',apiKey:'dummy'};
	const batches = [];
	const embedder = {
		embed:async () => ({vectors:[[1,0]]}),
		embedDetailed: async texts => { batches.push(texts); return { ok:true,vectors:texts.map(() => [1,0]) }; }
	};
	const makeWorker = () => new VectorWorker({db,clock,embedder,getEmbeddingConfig:() => ({...cfg})});
	return { db,clock,insert,cfg,batches,embedder,makeWorker };
}

test('coverage and resume count only active, current, well-formed vectors, including gaps behind the cursor', async t => {
	const { db,insert,embedder,cfg,makeWorker,batches } = setup(t);
	const ids = ['甲','乙','丙','丁','戊','己','庚','辛'].map(s => insert(s));
	const w = makeWorker();
	w.startRebuild({modelId:cfg.model});
	await w.rebuildStep();
	assert.equal(w.coverageSnapshot().vectorizedCount,8);
	assert.equal(batches.length,1);
	w.pauseRebuild();
	assert.equal(readVecMeta(db).status,'paused');
	db.prepare('DELETE FROM vec WHERE memory_id=?').run(ids[0]);
	db.prepare("UPDATE vec SET model_id='wrong' WHERE memory_id=?").run(ids[1]);
	db.prepare('UPDATE vec SET generation_id=0 WHERE memory_id=?').run(ids[2]);
	db.prepare('UPDATE vec SET dim=5 WHERE memory_id=?').run(ids[3]);
	db.prepare('UPDATE vec SET blob=zeroblob(2) WHERE memory_id=?').run(ids[4]);
	db.prepare('UPDATE memory SET valid_to=1 WHERE id=?').run(ids[5]);
	db.prepare("UPDATE memory SET status='archived' WHERE id=?").run(ids[6]);
	const meta = readVecMeta(db);
	const valid = await vectorRanks({ db,embedder,embeddingCfg:cfg,ownerId:'user:1',characterId:'feiyu',query:'字' });
	assert.deepEqual([...valid.ranks.keys()],[ids[7]]);
	setKv(db,'vec.rebuildCursor',1000);
	const resumed = makeWorker();
	const before = resumed.coverageSnapshot();
	assert.deepEqual([before.totalActiveCount,before.vectorizedCount,before.unvectorizedNewCount],[6,1,5]);
	assert.equal(resumed.rebuildRunning,false);
	assert.equal(resumed.resumeRebuild(),true);
	await resumed.rebuildStep();
	assert.deepEqual(batches[1],['甲','乙','丙','丁','戊']);
	await resumed.rebuildStep();
	assert.equal(readVecMeta(db).status,'ready');
	assert.equal(readVecMeta(db).generation_id,meta.generation_id);
	assert.equal(resumed.coverageSnapshot().unvectorizedNewCount,0);
	assert.equal(batches.length,2);
});

test('in-flight embedding and ranking cannot cross a generation, a disable or a content change', async t => {
	const { db,cfg,insert,makeWorker,embedder } = setup(t);
	const id = insert('第一份');
	const worker = makeWorker();
	worker.startRebuild({modelId:cfg.model});
	const old = worker.rebuildStep();
	const { generationId } = worker.startRebuild({modelId:cfg.model});
	await old;
	assert.equal(readVecMeta(db).generation_id,generationId);
	assert.equal(readVecMeta(db).dim,0);
	const task = {memoryId:id,content:'第一份',generationId};
	const next = worker.embedBatch([task]);
	db.prepare("UPDATE memory SET content='第二份' WHERE id=?").run(id);
	await next;
	assert.equal(worker.coverageSnapshot().vectorizedCount,0);
	const disabled = worker.embedBatch([{ ...task,content:'第二份' }]);
	cfg.enabled = false;
	await disabled;
	assert.equal(worker.coverageSnapshot().vectorizedCount,0);
	await worker.rebuildStep();
	assert.equal(readVecMeta(db).status,'paused');
	assert.equal(worker.resumeRebuild(),false);
	cfg.enabled=true;
	assert.equal(worker.resumeRebuild(),true);
	await worker.rebuildStep();
	assert.equal(worker.coverageSnapshot().vectorizedCount,1);
	const rank = vectorRanks({db,embedder,embeddingCfg:cfg,ownerId:'user:1',characterId:'feiyu',query:'第二份'});
	worker.startRebuild({modelId:cfg.model});
	assert.equal(await rank,null);
	writeVecMeta(db,{status:'stale'});
	assert.equal(worker.resumeRebuild(),false);
});

test('invalid embedding response lengths, indices and dimensions never enter the active generation', async t => {
	const { cfg } = setup(t);
	const client = new EmbeddingClient(() => cfg);
	let rows;
	t.mock.method(globalThis,'fetch',async (_, options) => {
		assert.equal(options.redirect,'error');
		return Response.json({ data:rows });
	});
	const row = {index:0,embedding:[1,0]};
	for(const bad of [[row], [row,row], [row,{index:1,embedding:[1]}], [row,{index:1,embedding:[null,1]}], [row,{embedding:[1,2]}]]) {
		rows=bad;
		assert.equal((await client.embedDetailed(['甲','乙'])).error,'BAD_RESPONSE');
	}
	rows=[{index:1,embedding:[2,3]},row];
	assert.deepEqual((await client.embedDetailed(['甲','乙'])).vectors,[[1,0],[2,3]]);
});

test('candidate count, threshold, switch and zero recall setting affect real recall only within speaker visibility', async t => {
	const {db,clock,insert} = setup(t);
	for(let n=0;n<10;n++) insert('雨前龙井茶叶口味偏好'+n);
	insert('雨前龙井茶叶隐私',{ private:true });
	insert('雨前龙井茶叶其他人的记录',{ ownerId:'user:2' });
	const args = { db,clock,ownerId:'user:1',characterId:'feiyu',query:'雨前龙井茶叶',excludePrivate:true,embeddingCfg:{enabled:false} };
	const config = { topK:3,rerank:{ maxCandidates:4,minScore:.8,timeoutMs:320 } };
	const rows = await prepareAutomaticRecall({...args,config}, async (query,items,_signal,cfg) => {
		assert.equal(items.length,4);
		assert.equal(query,args.query);
		assert.equal(cfg.timeoutMs,320);
		assert.doesNotMatch(JSON.stringify(items),/其他人的记录|隐私/);
		return [.1,.8,.92,.7999].map((score,index)=>({score,index}));
	});
	assert.equal(rows.length,2);
	const lexical = await prepareAutomaticRecall({...args,config:{ ...config,rerank:{enabled:false} }},() => assert.fail());
	assert.equal(lexical.length,2);
	assert.deepEqual(await prepareAutomaticRecall({...args,config:{topK:0}},() => assert.fail()),[]);
});

test('a smaller model batch never truncates lexical fallback, including disabled reranking and timeouts', async t => {
	const {db,clock,insert} = setup(t);
	for (let n=0;n<4;n++) insert('雨前龙井茶叶口味偏好'+n);
	const args = { db,clock,ownerId:'user:1',characterId:'feiyu',query:'雨前龙井茶叶',excludePrivate:true,embeddingCfg:{enabled:false} };
	const run = (enabled, score) => prepareAutomaticRecall({...args, config:{topK:3,rerank:{maxCandidates:1,enabled}}}, score);
	const disabled = await run(false, () => assert.fail());
	assert.equal(disabled.length,2);
	const timedOut = await run(true, async (_, items) => { assert.equal(items.length,1); return null; });
	assert.deepEqual(timedOut,disabled);
	const ranked = await run(true, async (_, items) => items.map((_,index) => ({ index, score:.7 })));
	assert.deepEqual(ranked,disabled.slice(0,1));
	assert.deepEqual(await run(true, async () => [{index:0,score:.1}]),[]);
});

test('owner memory caps share the host defaults and neither exceed global limits nor relax group filtering', async t => {
	const schema = await importDshPackage('schemastery');
	const parse = fishSoulConfigSchema(schema.default ?? schema);
	const config = parse({}).retrieval;
	assert.deepEqual(ownerRecallLimits(config), { topK:3, charBudget:550, fallbackTopK:2 });
	const {db,clock,insert} = setup(t);
	const ownerId = 'user:master';
	for (let n=0;n<6;n++) insert('雨前龙井茶叶口味偏好'+n,{ownerId});
	const args = { db,clock,ownerId,ownerRecall:true,characterId:'feiyu',query:'雨前龙井茶叶',excludePrivate:false,embeddingCfg:{enabled:false} };
	const prefs = parse({retrieval:{ topK:5, tokenBudget:700, ownerTopK:7, ownerCharBudget:900, ownerFallbackTopK:6 }}).retrieval;
	assert.deepEqual(ownerRecallLimits(prefs), { topK:5, charBudget:700, fallbackTopK:5 });
	const lookup = (options, overrides, score = async () => null) => prepareAutomaticRecall({
		...args, ...options, config:{ ...prefs, ...overrides }
	}, score);
	assert.equal((await lookup({},{})).length,5);
	assert.equal((await lookup({},{ownerTopK:4,rerank:{enabled:false}})).length,4);
	assert.equal((await lookup({},{ownerFallbackTopK:1})).length,1);
	assert.equal((await lookup({excludePrivate:true},{})).length,2);
	assert.equal((await lookup({ownerRecall:false},{})).length,2);
	assert.deepEqual(await lookup({},{ownerFallbackTopK:0}),[]);
	for (const disabled of [{ownerTopK:0},{ownerCharBudget:0}]) {
		assert.deepEqual(await lookup({},disabled,() => assert.fail('owner pool must stay empty')),[]);
	}
});

test('zero personal memory budget removes its candidates without disabling independent works', async t => {
	const {db,clock,insert} = setup(t);
	const ownerId = 'user:master';
	insert('雨前龙井茶叶口味偏好只属于主人',{ownerId});
	const work = upsertMediaWork(db,null,{ scope:'owner', kind:'game', title:'雨前龙井茶叶', impression:'泡茶' },clock.now(),{enqueue:false});
	const result = await prepareCombinedAutomaticRecall({
		db,clock,ownerId,ownerRecall:true,characterId:'feiyu',query:'雨前龙井茶叶',excludePrivate:false,embeddingCfg:{enabled:false},
		config:{topK:4,ownerCharBudget:0},media:{ownerAuthorized:true,ownerId,allowSelf:true}
	}, async (_query,rows) => {
		assert.equal(rows.length,1);
		assert.doesNotMatch(rows[0].content,/只属于主人/);
		return [{index:0, score:.99}];
	});
	assert.deepEqual(result.memories,[]);
	assert.deepEqual(result.media.map(m => m.work.id),[work.id]);
});

test('rerank accepts configured http/https endpoints with legacy port fallback and rejects malformed URLs', async t => {
	setPort(t);
	const fetch = t.mock.method(globalThis, 'fetch', async () => { throw Error('offline'); });
	assert.equal(rerankPort(1024), 1024);
	assert.equal(rerankPort('65535'), 65535);
	for (const value of [null, {}, [], 1023, 65536, 8007.5, '', '008007', ' 8007', '1e4', '8007/other', '8007@fixture.invalid']) {
		assert.equal(rerankPort(value), null);
	}
	for (const badUrl of ['ftp://demo.invalid', 'https://user:pass@demo.invalid/v1', 'https://demo.invalid/v1?x=1', 'https://demo.invalid/v1#frag', 'not-a-url']) {
		assert.equal(validateRerankPatch({ baseURL: badUrl }), false, badUrl);
		assert.equal(rerankState({ baseURL: badUrl }).endpoint, null, badUrl);
	}
	assert.equal(hasRerankEndpoint({}), false);
	assert.equal(await localScores('fixture', [{ content: 'fixture' }], null, {}), null);
	assert.equal(await rerankHealth({}), null);
	assert.equal((await probeRerank({})).ok, false);

	// Legacy ZHAOYUE_RERANK_PORT fallback works when baseURL is empty; explicit baseURL takes precedence.
	process.env.ZHAOYUE_RERANK_PORT = '18007';
	assert.equal(rerankState({}).endpoint, 'http://127.0.0.1:18007/rerank');
	assert.equal(rerankState({}).source, 'env');
	assert.equal(rerankState({ baseURL: 'https://api.example.invalid/v1' }).endpoint, 'https://api.example.invalid/v1/rerank');
	assert.equal(rerankState({ baseURL: 'https://api.example.invalid/v1' }).protocol, 'v1');
	assert.equal(rerankState({ baseURL: 'http://127.0.0.1:9001' }).endpoint, 'http://127.0.0.1:9001/rerank');
	assert.equal(rerankState({ baseURL: 'http://127.0.0.1:9001' }).protocol, 'tei');
	assert.equal(await localScores('fixture', [{ content: 'fixture' }], null, { enabled: false }), null);
	assert.equal(await localScores('fixture', [{ content: 'fixture' }], AbortSignal.abort(), {}), null);
	assert.equal(fetch.mock.callCount(), 0);
});

test('rerank supports TEI and /v1/rerank protocols, arbitrary model labels, draft probes and origin-scoped API keys', async t => {
	for (const invalid of [{ timeoutMs: 0 }, { timeoutMs: 5001 }, { enabled: 1 }, { unknownField: true }, { minScore: NaN }, { maxCandidates: '1' }, { maxCandidates: 2.5 }]) {
		assert.equal(validateRerankPatch(invalid), false);
		assert.deepEqual(rerankConfig(invalid), rerankConfig());
	}
	assert.equal(validateRerankPatch({ enabled: false, baseURL: 'https://api.example.invalid/v1', model: 'Qwen/Qwen3-Reranker-0.6B', apiKey: 'sk-demo-12345678', maxCandidates: 1, minScore: 0, timeoutMs: 2500 }), true);

	// Credential safety: never expose raw apiKey in public state; changing origin clears stored apiKey.
	const saved = { baseURL: 'https://a.example.invalid/v1', model: 'm-a', apiKey: 'sk-secret-value-1234' };
	const pub = rerankPublicConfig(saved);
	assert.equal('apiKey' in pub, false);
	assert.equal(pub.hasApiKey, true);
	assert.doesNotMatch(JSON.stringify(rerankState(saved)), /sk-secret-value-1234/);
	assert.equal(prepareRerankSave({ baseURL: 'https://b.example.invalid/v1' }, saved).patch.apiKey, '');
	assert.equal(prepareRerankSave({ clearApiKey: true }, saved).patch.apiKey, '');
	assert.equal(prepareRerankSave({ expected: { baseURL: 'https://old.invalid' }, model: 'x' }, saved).error[0], 409);

	// Standard /v1/rerank cloud endpoint without /health still probes and scores with Bearer auth.
	const seenV1 = [];
	const v1Mock = t.mock.method(globalThis, 'fetch', async (url, opts) => {
		seenV1.push({ url, auth: opts.headers?.authorization ?? null, body: opts.body ? JSON.parse(opts.body) : null });
		if (url.endsWith('/health')) return new Response('not found', { status: 404 });
		return Response.json({ results: [{ index: 1, relevance_score: 0.94 }, { index: 0, relevance_score: 0.12 }] });
	});
	const v1Probe = await probeRerank(saved, { baseURL: 'https://b.example.invalid/v1', model: 'Qwen/Qwen3-Reranker-0.6B', timeoutMs: 1200 });
	assert.equal(v1Probe.ok, true);
	assert.equal(v1Probe.probe.status, 'ok');
	assert.equal(v1Probe.probe.model, 'Qwen/Qwen3-Reranker-0.6B');
	// Draft changed origin from a.example.invalid -> b.example.invalid, so old key must NOT be sent.
	const v1Req = seenV1.find(r => r.url === 'https://b.example.invalid/v1/rerank');
	assert.equal(v1Req.auth, null);
	assert.equal(v1Req.body.model, 'Qwen/Qwen3-Reranker-0.6B');
	assert.equal(v1Req.body.documents.length, 2);
	v1Mock.mock.restore();

	// Local TEI endpoint with custom model label and count-only live receipts.
	setPort(t, '18007');
	assert.equal(resolveRerankTarget({}).endpoint, 'http://127.0.0.1:18007/rerank');
	let probe = false, wrong = false, malformed = false;
	const urls = [];
	t.mock.method(globalThis, 'fetch', async (url, opts) => {
		urls.push(url);
		assert.equal(opts.redirect, 'error');
		assert.ok(opts.signal);
		if (url.endsWith('/health')) return Response.json({ status: 'ok', model: 'Qwen/Qwen3-Reranker-0.6B', device: 'cuda', note: 'private-fixture' });
		const { query, texts } = JSON.parse(opts.body);
		if (probe) {
			assert.match(query, /泡一杯茶/);
			assert.doesNotMatch(opts.body, /private-fixture/);
		} else {
			assert.equal(texts[0].length, 480);
			assert.equal(query, 'private-fixture');
		}
		return Response.json([{ index: 1, score: wrong ? .05 : .98 }, { index: malformed ? 1 : 0, score: .2 }]);
	});
	const rows = [{ content: 'private-fixture'.repeat(60) }, { content: 'private-fixture' }];
	await localScores('private-fixture', rows, null, rerankConfig());
	const turn = rerankState().last;
	assert.equal(turn.passed, 1);
	assert.equal(turn.candidates, 2);
	probe = true;
	const health = await rerankHealth();
	assert.equal(health.device, 'GPU');
	assert.equal(health.model, 'Qwen/Qwen3-Reranker-0.6B');
	assert.equal((await probeRerank()).probe.status, 'ok');
	wrong = true;
	assert.equal((await probeRerank()).probe.status, 'order');
	assert.equal(rerankState().last, turn);
	assert.doesNotMatch(JSON.stringify(rerankState()), /private-fixture/);
	malformed = true;
	assert.equal((await probeRerank()).probe.status, 'unavailable');
	probe = false;
	assert.equal(await localScores('private-fixture', rows, null, rerankConfig()), null);
	const before = urls.length;
	assert.equal(await localScores('no second request', rows, null, rerankConfig()), null);
	assert.equal(urls.length, before);
	assert.equal(rerankState().last.status, 'cooldown');
	assert.deepEqual([...new Set(urls)], ['http://127.0.0.1:18007/rerank', 'http://127.0.0.1:18007/health']);
});
