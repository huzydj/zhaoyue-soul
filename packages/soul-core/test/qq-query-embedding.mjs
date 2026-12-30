import { InboundState } from '../lib/inbound-state.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { QqQueryEmbedding } from '../lib/qq-query-embedding.js';
import { noteOwnerArrival } from '../lib/qq-batch.js';
import { report } from '../lib/qq-latency-report.js';

const channel = 'private:123456', query = '今天有点冷';
const settle = () => new Promise(resolve => setImmediate(resolve));
function example(t) {
	t.mock.timers.enable({ apis:['setTimeout'] });
	let now = 0;
	t.mock.method(performance, 'now', () => now);
	const tick = ms => { now += ms; t.mock.timers.tick(ms); return settle(); };
	const config = { embedding:{ enabled:true, model:'bge-m3', baseURL:'http://127.0.0.1:11434/v1', apiKey:'hidden' }, retrieval:{topK:4} };
	const meta = { generation_id:2, dim:2, model_id:'bge-m3', status:'ready' };
	const row = {id:2,channel_id:channel,status:'active',session_id:'local'};
	const gw = { inbound: new InboundState(), getConfig:()=>config, masterQq:()=> '123456', desktopPetBinding:()=>row,
		chatForSession:()=>row, qqConfig:()=>({enabled:true}), isPaused:()=>false,
		db:{prepare(sql){ assert.match(sql,/FROM vec_meta/); return {get:()=>meta}; }} };
	const requests = [];
	const slot = new QqQueryEmbedding(async (...args) => { requests.push(args); return [1,0]; });
	t.after(()=>slot.cancel());
	const batch = { channelId:channel, items:[] };
	gw.inbound.batches.set(channel,batch);
	const session = {channelId:channel,recallPayloadId:'payload',recallInboundId:'1'};
	const trace = {values:{}};
	function add(text, raw = text) {
		const m = {text,channel:'qq',chatType:'private',channelId:channel,userId:'123456',messageId:String(batch.items.length+1)};
		noteOwnerArrival(batch.items.length ? batch : undefined,m,raw);
		batch.items.push({m,person:{canonical_id:'master'},received:now});
		session.recallInboundId=m.messageId;
	}
	const send = () => slot.dispatch(batch.items,'local','payload',trace);
	const take = (text=query) => slot.take(gw,'local',session,text,meta,trace);
	add(query);
	return {gw,slot,config,requests,batch,session,meta,row,tick,send,take,add,trace};
}

test('one local vector is consumed once, with no time or private fields in the payload', async t => {
	const h = example(t);
	h.slot.schedule(h.gw,h.batch,1500);
	await h.tick(499);
	assert.equal(h.requests.length,0);
	await h.tick(1);
	assert.deepEqual(h.requests[0].slice(0,2),['bge-m3',query]);
	assert.equal(h.requests[0].length,4);
	assert.deepEqual(h.requests[0][3],{hostname:'127.0.0.1',port:11434});
	assert.equal(h.requests[0][3].apiKey,undefined);
	assert.equal(h.take(),undefined);
	h.send();
	assert.deepEqual(h.take(),{vectors:[[1,0]]});
	assert.equal(h.take(),undefined);
	assert.deepEqual(h.trace.values,{embedPreMs:0,embedPreReady:1,embedPreHit:1});
	const summary = report([{...h.trace.values,n:1,steps:1,outcome:'sent',first:3000,recall:1500,recallEnd:1660}]);
	assert.match(summary,/领取后复用 1/);
	assert.doesNotMatch(summary,/hidden|payload|今天/);
});

test('hub 预取只复用原绑定与原 QQ，按真实频道撤回', async t => {
	const h = example(t);
	Object.assign(h.row, { channel:'hub', channel_id:'owner:master' });
	h.gw.ownerAnchorSession = ({remember}) => remember === false ? h.row : null;
	h.gw.desktopPetBinding = assert.fail;
	h.gw.inbound.embedding = h.slot;
	for (const change of ['none','rebind','recall','owner','audience']) {
		h.slot.schedule(h.gw,h.batch,1500);
		await h.tick(500);
		h.send();
		if (change === 'rebind') h.row.id++;
		if (change === 'recall') h.gw.inbound.revoke(channel,'1');
		if (change === 'owner') h.gw.masterQq = () => '987654';
		if (change === 'audience') h.session.channelId = 'owner:master';
		assert.deepEqual(h.take(), change === 'none' ? {vectors:[[1,0]]} : undefined, change);
		h.gw.masterQq = () => '123456';
		h.session.channelId = channel;
	}
	assert.equal(h.requests.length,5);
});

test('a supplement aborts old work and may compute only the new combined query', async t => {
	const h = example(t);
	h.slot.schedule(h.gw,h.batch,1200);
	await h.tick(200);
	h.slot.cancel(channel);
	assert.ok(h.requests[0][2].aborted);
	h.add('晚上吃什么');
	h.slot.schedule(h.gw,h.batch,3600);
	await h.tick(2600);
	const full = query+'\n晚上吃什么';
	assert.equal(h.requests[1][1],full);
	h.send();
	assert.ok(h.take(full));
});

for (const [name, change] of Object.entries({
	'wrong receipt':h=>h.session.recallInboundId='2',
	'wrong payload':h=>h.session.recallPayloadId='other',
	'new binding':h=>h.row.id++,
	'new generation':h=>h.meta.generation_id++,
	'new config':h=>h.config.embedding={...h.config.embedding},
	'pause':h=>h.gw.isPaused=()=>true,
	'recall':h=>h.slot.cancel(channel,'1'),
	'stopped':h=>h.gw.stopped=true
})) test('prepared vector not reused on '+name, async t=>{
	const h=example(t);
	h.slot.schedule(h.gw,h.batch,1500);
	await h.tick(500);
	h.send();
	assert.equal(h.trace.values.embedPreReady,1);
	change(h);
	assert.equal(h.take(),undefined);
	assert.equal(h.trace.values.embedPreHit,undefined);
});

test('late preload, failure, malformed response or dispatch before completion never block normal lookup', async t => {
	const h = example(t);
	const warm = Promise.withResolvers();
	h.batch.bgeWarm = warm.promise;
	h.slot.schedule(h.gw,h.batch,1200);
	await h.tick(1080);
	warm.resolve();
	await settle();
	assert.equal(h.requests.length,0);
	for (const request of [async()=>{throw Error('offline');}, async()=>[NaN,1], async()=>[0,0], async()=>[1], ()=>new Promise(()=>{})]) {
		h.slot.request = request;
		h.slot.schedule(h.gw,h.batch,1500);
		await h.tick(500);
		h.send();
		assert.equal(h.take(),undefined);
	}
});

for (const [name, change] of Object.entries({
	'nonlocal endpoint':h=>h.config.embedding.baseURL='http://example.org:11434/v1',
	'other model':h=>h.config.embedding.model='other',
	'disabled retrieval':h=>h.config.retrieval.topK=0,
	'stale index':h=>h.meta.status='stale',
	'unknown person':h=>h.batch.items[0].person=null,
	'backfill':h=>h.batch.items[0].backfill=true,
	'quoted reply':h=>h.batch.items[0].m.replyId='older',
	'non-text input':h=>h.add('transcript',[{type:'record'}]),
	'greeting':h=>h.batch.items[0].m.text='早安',
	'context-dependent query':h=>h.batch.items[0].m.text='然后呢'
})) test('no speculative request for '+name, async t=>{
	const h=example(t);
	change(h);
	h.slot.schedule(h.gw,h.batch,1500);
	await h.tick(500);
	assert.deepEqual(h.requests,[]);
});

test('a different final vector query never consumes a previous text as a hit', async t=>{
	const h=example(t);
	h.slot.schedule(h.gw,h.batch,1500);
	await h.tick(500);
	h.send();
	assert.equal(h.take('另一段话'),undefined);
	assert.equal(h.take(),undefined);
});
