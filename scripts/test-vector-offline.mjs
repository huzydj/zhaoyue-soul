import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { openDatabase } from '../packages/soul-core/lib/db.js';
import { VectorWorker, vectorRanks, normalizeToBlob } from '../packages/soul-core/lib/retrieval.js';
import { readVecMeta, writeVecMeta } from '../packages/soul-core/lib/storage/vector-meta.js';
import { run } from '../packages/soul-core/scripts/vector-offline.mjs';

function fixture(t) {
	const home = mkdtempSync(join(tmpdir(),'offline-vec-'));
	const old = process.env.DSH_HOME;
	process.env.DSH_HOME = home;
	const db = openDatabase();
	if (old === undefined) delete process.env.DSH_HOME;
	else process.env.DSH_HOME = old;
	t.after(() => { db.close(); rmSync(home,{recursive:true,force:true}); });
	db.exec(`INSERT INTO memory(owner_id,channel,kind,content,created_at,updated_at)
		VALUES ('user:1','qq','fact','First',1,1),('user:1','qq','fact','Second',1,1);
		INSERT INTO media_work(title,kind,created_at,updated_at) VALUES ('Mint','book',1,1);
		INSERT INTO media_chunk(work_id,topic,content,created_at,updated_at) VALUES(1,'Tea','Cup',1,1);
		INSERT INTO vec VALUES(1,'old',1,9,X'0000803F');`);
	writeVecMeta(db,{model_id:'old',dim:1,generation_id:9},1);
	const file = join(home,'index');
	const args = ['--file',file,'--db',join(home,'fish-soul','soul.db'),'--base-url','http://127.0.0.1:1234/v1',
		'--concurrency','2','--batch-size','1','--model','mock'];
	const inputs = [];
	t.mock.method(globalThis, 'fetch', async (url, opts) => {
		assert.equal(opts.redirect, 'error');
		if (url.endsWith('/models')) return Response.json({data:[{id:'mock'}]});
		const {input} = JSON.parse(opts.body);
		inputs.push(...input);
		return Response.json({data:input.map((text,index) => ({index,embedding:text === 'First' ? [3,4] : [0,2]}))});
	});
	return {db,file,args,inputs};
}

test('build reads a snapshot, apply skips drift, production resumes and accepts realtime writes', async t => {
	const {db,file,args,inputs} = fixture(t);
	assert.deepEqual(await run(['build',...args]), {done:4,dim:2});
	assert.deepEqual(inputs,['First','Second','书籍《Mint》','《Mint》｜主题：Tea｜Cup']);
	assert.equal(statSync(file).mode & 0o777,0o600);
	assert.equal(readVecMeta(db).generation_id,9);
	await assert.rejects(run(['apply',...args.slice(0,-1),'wrong']), /model/);
	db.exec("UPDATE memory SET content='Changed' WHERE id=2; UPDATE media_chunk SET content='Pot'");
	assert.deepEqual(await run(['apply',...args]), {generation:10,dim:2,status:'building',imported:2,missing:2,skipped:2});
	assert.deepEqual(Buffer.from(db.prepare('SELECT blob FROM vec').get().blob),normalizeToBlob([3,4]));
	assert.equal(statSync(file+'.backup').mode & 0o777,0o600);
	const old = new DatabaseSync(file+'.backup',{readOnly:true});
	try {
		assert.equal(readVecMeta(old).model_id,'old');
		assert.equal(old.prepare('SELECT content FROM memory WHERE id=2').get().content,'Changed');
	} finally { old.close(); }
	const cfg = {enabled:true,model:'mock'};
	const embedder = { embedDetailed: async texts => ({ok:true,vectors:texts.map(() => [0,1])}) };
	const worker = new VectorWorker({db,embedder,getEmbeddingConfig:() => cfg,clock:{now:Date.now}});
	for (let i=0;i<3;i++) await worker.rebuildStep();
	const meta = readVecMeta(db);
	assert.equal(meta.status,'ready');
	assert.equal(db.prepare('SELECT count(*) AS n FROM media_vec').get().n,2);
	db.exec("INSERT INTO memory(owner_id,channel,kind,content,created_at,updated_at) VALUES('user:1','qq','fact','New',1,1)");
	worker.enqueueRealtime(3,'New');
	await worker.tick();
	const result = await vectorRanks({db,ownerId:'user:1',characterId:'feiyu',queryVector:{qf32:[1,0],meta}});
	assert.deepEqual([...result.ranks.keys()],[1,2,3]);
});

test('failed media insert rolls back vector replacement and metadata', async t => {
	const {db,args} = fixture(t);
	await run(['build',...args]);
	db.exec("CREATE TRIGGER broken BEFORE INSERT ON media_vec BEGIN SELECT RAISE(ABORT,'failed'); END");
	await assert.rejects(run(['apply',...args]), /failed/);
	assert.equal(readVecMeta(db).generation_id,9);
	assert.equal(db.prepare('SELECT model_id FROM vec').get().model_id,'old');
});

test('reject endpoint and damaged staging file before replacing any rows', async t => {
	const {db,args,file} = fixture(t);
	assert.throws(() => run(['build',...args.map(v=>v.replace('127.0.0.1','example.invalid'))]), /loopback/);
	await run(['build',...args]);
	const stage = new DatabaseSync(file);
	stage.exec('DELETE FROM vectors WHERE id=1');
	stage.close();
	await assert.rejects(run(['apply',...args]), /corrupt/);
	assert.equal(readVecMeta(db).generation_id,9);
});

test('unknown model is rejected before sending any document and clean switch is immediately ready', async t => {
	const {db,args,inputs} = fixture(t);
	await assert.rejects(run(['build',...args.slice(0,-1),'wrong']), /Model not advertised/);
	assert.equal(inputs.length,0);
	await run(['build',...args]);
	assert.deepEqual(await run(['apply',...args]), {generation:10,dim:2,status:'ready',imported:4,missing:0,skipped:0});
	assert.equal(readVecMeta(db).model_id,'mock');
	await assert.rejects(run(['apply',...args]), /generation/);
	assert.equal(readVecMeta(db).generation_id,10);
});
