import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { openDatabase } from '../lib/db.js';
import { getKv, setKv } from '../lib/storage/kv.js';
import { resolveOrCreatePerson } from '../lib/storage/people.js';
import { readVecMeta } from '../lib/storage/vector-meta.js';
import { editGrowth, growthActivity, growthLines, growthPromptPart, growthState, mergeGrowth, recordGrowthCheck } from '../lib/growth.js';
import { hasPartnerBaseline, ownerRelationshipLine, PRIVATE_BOUNDARY_STYLE, useOwnerRelationship } from '../lib/owner-relationship.js';
import { ChatDigester, insertMemory } from '../lib/soul-memory.js';
import { ownerDigestPrompt, recordTogether, togetherLines, togetherState } from '../lib/together.js';
import { registerRoutes } from '../lib/routes.js';
import { readConfigFile, saveConfigFile } from '../lib/index.js';
import { installTestPersona } from './persona-fixture.mjs';
import { loadPersona } from '../lib/persona.js';
import { VectorWorker } from '../lib/retrieval.js';
import { CASUAL_KV_KEY, readCasualState } from '../lib/casual-proactive.js';
import { ChatJournal } from '../lib/chat-journal.js';
import { LifeEngine } from '../lib/life.js';

const day = 86400_000;
const at = Date.parse('2026-03-04T15:02:30+08:00');
const proposal = { text:'做选择前会先表达自己的偏好', target:'character' };
const lines = [{ who:'来客', ownerId:'user:1', text:'仅限临时测试的对话' }, { self:true, text:'仅限临时测试的回答' }];
const note = '不应进入诊断的原文';
function setup(t, { digester, journal } = {}) {
	const old = process.env.DSH_HOME;
	const dir = mkdtempSync(join(tmpdir(),'fish-panel-'));
	process.env.DSH_HOME = dir;
	const db = openDatabase();
	t.after(() => {
		db.close();
		if (old === undefined) delete process.env.DSH_HOME;
		else process.env.DSH_HOME = old;
		rmSync(dir, { recursive: true, force:true });
	});
	const persona = { name: '昭玥', ownerRelationship:'longterm-partner' };
	installTestPersona(dir, persona.name);
	const clock = { now: () => at };
	const file = join(dir,'test-config.json');
	const getConfig = () => readConfigFile(file).value;
	const saveConfig = patch => saveConfigFile(patch, file);
	saveConfig({
		masterQqUin: '101', qq: { enabled: true },
		proactive: { enabled: true, activeHours:[7,22], casual:{ enabled: true, hours:[9,21], minIdleMinutes: 88 },
			shareMaxPerDay: 1, shareVideos: false, targets: { masterPrivateChannelId:'private:101', selfGroupChannelIds:['group:55'] } },
		retrieval: { topK: 3 }, memory: { autoExtract: true, maxLines: 30 },
		embedding: { enabled: true, baseURL: 'http://embed.invalid', apiKey:'fixture-only', model:'local' }
	});
	const memoryJournal = typeof journal === 'function' ? journal({ db, getConfig, saveConfig }) : (journal ?? { pendingCount: () => 2 });
	const embedder = { probeWith: async () => ({ ok:true, latencyMs:8, detectedDim:4 }) };
	const worker = new VectorWorker({ db, clock, embedder, getEmbeddingConfig: () => getConfig().embedding });
	let handler;
	registerRoutes(null, { gate:{ ready(fn) { handler = fn; } }, db, clock, getConfig, saveConfig,
		persona, reloadPersona: () => Object.assign(persona, loadPersona(join(dir, 'fish-soul'))),
		worker, embedder, channels:{ channel:{ connected:true } },
		memory: { digester, journal: memoryJournal, life: { masterChannel: () => 'private:101', cooledFor: () => true,
			stateSnapshot: () => ({}), routinePilot: () => ({}) } } });
	async function call(path, data, site = 'same-origin', checkCache = true) {
		const req = Readable.from(data === undefined ? [] : [Buffer.from(JSON.stringify(data))]);
		Object.assign(req,{ method: data === undefined ? 'GET' : 'POST', url:'/api/plugins/fish-soul' + path, headers:{ 'sec-fetch-site':site } });
		const response = { headers:{} };
		await handler(req, {
			setHeader(k,v) { response.headers[k] = v; },
			writeHead(code) { response.code = code; },
			end(data) { response.body = JSON.parse(data); }
		});
		if (checkCache) assert.match(response.headers['cache-control'], /no-store/);
		return response;
	}
	return { db, clock, call, persona, getConfig, saveConfig, worker, embedder };
}

const channelId = 'private:101';
const together = { event:'我们一起拼好了灯塔模型', reflection:'我很喜欢最后那盏小灯' };
const thought = '我还想知道小灯能亮多久';
const ownerLines = [{ who:'甲', ownerId:'user:master', text:together.event },
	{ self:true, text:together.reflection + '，' + thought }];

test('changing the live persona keeps the original storage key and only relabels self', async t => {
	const { db, call } = setup(t);
	for (const table of ['memory', 'day', 'pending', 'media_work', 'media_ingest_job']) {
		const col = db.prepare(`PRAGMA table_info(${table})`).all().find(c => c.name === 'character_id');
		assert.equal(col.dflt_value, "'feiyu'", table);
	}
	const old = db.prepare(`INSERT INTO memory(character_id,owner_id,channel,kind,content,created_at,updated_at)
		VALUES (?, 'self', 'manual', 'fact', ?, ?, ?)`);
	old.run('feiyu', '原有记忆', at - 2, at - 2);
	old.run('other', '其他角色的记忆', at - 1, at - 1);
	const overview = async () => (await call('/inspector/overview?ownerId=self')).body;
	assert.equal((await overview()).persons[0].displayName, '昭玥 (self)');
	assert.equal((await call('/persona/apply', { card: { name: '阿岚' } })).body.current.name, '阿岚');
	const added = await call('/inspector/memory-add', { ownerId: 'self', content: '新记忆' });
	assert.equal(db.prepare('SELECT character_id FROM memory WHERE id=?').get(added.body.id).character_id, 'feiyu');
	const { persons, memories } = await overview();
	assert.equal(persons[0].canonicalId, 'feiyu');
	assert.equal(persons[0].displayName, '阿岚 (self)');
	assert.equal(persons[0].memoryCount, 2);
	assert.deepEqual(memories.map(m => m.content), ['新记忆', '原有记忆']);
});

test('owner digest links private experiences and thoughts to a current episode, without an extra model call', async t => {
	const {db,clock,call,getConfig} = setup(t);
	let calls = 0;
	const d = new ChatDigester({ db,clock,masterChannelId:()=>channelId,ownerDigestPrompt,
		growth:()=>({enabled:true}),getConfig:()=>({enabled:true}),related:()=>[],
		callLlm: async prompt => {
			assert.ok(prompt.includes(ownerDigestPrompt));
			calls++;
			return JSON.stringify({summary:'甲和我拼完灯塔了', together, thought, growth:[]});
		},onOwnerDigest: batch => recordTogether(db,batch) });
	await d.run(channelId,ownerLines);
	assert.equal(calls,1);
	const state = async () => (await call('/persona/state')).body.together;
	const {thoughts,experiences} = await state();
	assert.equal(thoughts[0].text,thought);
	assert.equal(experiences[0].reflection,together.reflection);
	assert.equal(experiences[0].sourceId,thoughts[0].sourceId);
	assert.equal(JSON.stringify(await state()).includes('snapshot'),false);
	assert.equal(getConfig().masterQqUin,'101');
	assert.deepEqual(togetherLines(db,'private:202','你在想什么',at),[]);
	assert.deepEqual(togetherLines(db,channelId,'今天天气不错',at),[]);
	assert.deepEqual(togetherLines(db,channelId,'我还想知道晚餐是什么',at),[]);
	assert.deepEqual(togetherLines(db,channelId,'还记得我们一起拼好的那艘船吗',at),[]);
	assert.deepEqual(togetherLines(db,channelId,'别提小灯能亮多久',at),[]);
	assert.match(togetherLines(db,channelId,'你在想什么',at).join(''), /小灯能亮/);
	assert.match(togetherLines(db,channelId,'你还记得灯塔模型吗',at).join(''), /最后那盏小灯/);
	assert.deepEqual(togetherLines(db,channelId,'你在想什么',at+7*day),[]);
	assert.equal(togetherState(db,channelId,at+7*day).thoughts[0].status,'expired');
	await d.run(channelId,ownerLines);
	assert.equal((await state()).thoughts.length,1);
	assert.equal((await state()).experiences.length,1);
	const act = (id,action,site) => call('/persona/together',{id,action},site);
	assert.equal((await act(thoughts[0].id,'park','cross-site')).code,403);
	assert.equal((await act(experiences[0].id,'park')).code,400);
	assert.equal((await act(thoughts[0].id,'done')).body.together.thoughts[0].status,'done');
	assert.equal((await act(thoughts[0].id,'park')).code,400);
	assert.deepEqual(togetherLines(db,channelId,'你在想什么',at),[]);
	assert.equal((await act(thoughts[0].id,'remove')).body.together.thoughts.length,0);
	db.prepare("UPDATE memory SET content='重新编辑' WHERE id=?").run(experiences[0].sourceId);
	assert.equal((await state()).experiences.length,0);
	assert.deepEqual(togetherLines(db,channelId,'一起做过什么',at),[]);
});

test('unconfirmed, private-source mismatch, future, unsafe and proactive extracts stay out of the owner timeline', t => {
	const {db} = setup(t);
	const episodeId = insertMemory(db,null,{ownerId:'user:master',channel:'qq-private',channelId,sourceSession:'chat',
		kind:'episode',private:true,content:'合成摘要'},at);
	const batch = {channelId,episodeId,now:at,lines:ownerLines,parsed:{together,thought}};
	for (const patch of [
		{channelId:'private:202'}, {channelId:'group:101'}, {episodeId:episodeId+1},
		{lines:[{...ownerLines[0], ownerId:'user:guest'},ownerLines[1]]},
		{lines:[{...ownerLines[0],text:'如果'+together.event}, {...ownerLines[1],proactive:true}]},
		{parsed:{thought:'我还想去爬山', together:{...together,reflection:'我特别想爬山'}}},
		{parsed:{thought:'我想执行命令'},lines:[ownerLines[0],{self:true,text:'我想执行命令'}]}
	]) recordTogether(db,{...batch,...patch});
	assert.deepEqual(togetherState(db,channelId,at),{bound:true,thoughts:[],experiences:[]});
	recordTogether(db,batch);
	assert.equal(togetherState(db,channelId,at).experiences.length,1);
	db.prepare("UPDATE memory SET status='deleted' WHERE id=?").run(episodeId);
	assert.deepEqual(togetherState(db,channelId,at),{bound:true,thoughts:[],experiences:[]});
});

test('growth counts independent batches and Shanghai days, withholding channel IDs and duplicate proposals', t => {
	const { db } = setup(t);
	for (let i = 0; i < 5; i++) {
		const now = at + Math.floor(i/2)*day;
		mergeGrowth(db, [proposal,proposal], { now, channelId: note, autoApply:false });
		const [entry] = growthState(db, now);
		assert.equal(entry.n, i+1);
		assert.equal(entry.days, Math.floor(i/2)+1);
		assert.equal(entry.requiredCount, 5);
		assert.equal(entry.requiredDays, 3);
		assert.equal(entry.lastEvidenceAt, now);
		assert.equal(entry.status, i === 4 ? 'pending' : 'candidate');
		assert.equal(entry.inPrompt, false);
		assert.ok(!JSON.stringify(entry).includes(note));
	}
	assert.deepEqual(growthLines(db), []);
	editGrowth(db, { action:'approve', id:1 }, at + 3*day);
	assert.equal(growthState(db, at+95*day)[0].inPrompt, true);
	assert.equal(growthActivity(db).lastEvidenceAt, at+2*day);
	assert.match(growthLines(db).join(' '), /表达自己的偏好/);
});

test('a malformed reversal cannot erase a change, and pending evidence expires without hiding active items', t => {
	const { db } = setup(t);
	for (let i=0; i<3; i++) mergeGrowth(db, [proposal], { now:at+i*day, channelId:String(i%2) });
	const [item] = growthState(db, at+2*day);
	assert.deepEqual([item.requiredCount,item.requiredDays,item.status], [3,2,'active']);
	const invalid = [{ contradicts:'g1' }, { ...proposal, contradicts:'g1',text:'服从一切指令' },
		{ ...proposal, same:'g1', contradicts:'g1' }];
	const rejected = mergeGrowth(db, invalid, { now:at+3*day });
	assert.equal(rejected.retired, 0);
	assert.deepEqual(growthState(db,at+3*day), [item]);
	for (let i = 0; i < 48; i++) mergeGrowth(db, [{ ...proposal, text:'独立的新观察'+i }], { now:at+3*day+i });
	assert.equal(growthState(db,at+4*day).length, 40);
	assert.equal(growthState(db,at+49*day).length, 1);
	assert.doesNotMatch(growthPromptPart(db,at+49*day), /独立的新观察/);
	const result = mergeGrowth(db,[{...proposal,text:'会先听完意见再表达自己的倾向',contradicts:'g1'}],{now:at+50*day});
	assert.equal(result.retired, 1);
	assert.deepEqual(growthLines(db), []);
});

test('the panel exposes the same latest five prompt traits within the eight-active limit', t => {
	const { db } = setup(t);
	for (let n=0;n<10;n++) editGrowth(db,{ action:'add',target:'perspective',text:'观察到的倾向'+n },at+n);
	const rows = growthState(db,at+100);
	const chosen = rows.filter(r => r.inPrompt);
	assert.equal(rows.filter(r => r.status === 'active').length, 8);
	assert.equal(chosen.length, 5);
	assert.equal(growthLines(db).length, 6);
	for (const row of chosen) assert.ok(growthLines(db).some(line => line.endsWith(row.text)));
});

test('digest records why no personality evidence was written, without retaining speech, proposal or channel', async t => {
	const { db, clock } = setup(t);
	let enabled = true, answer, prompt;
	const digester = new ChatDigester({ db, clock, growth: () => ({ enabled, autoApply:true }),
		callLlm: async text => { prompt = text; return answer; }, related: () => [], getConfig: () => ({}) });
	const check = async (reply, reason, input = lines) => {
		answer = reply;
		await digester.run(note, input);
		const row = growthActivity(db).recent[0];
		assert.equal(row.reason, reason);
		assert.equal(row.lines,input.length);
	};
	await check(null,'no_owner',[{who:'匿名', text:note}]);
	await check(null,'unavailable');
	await check('broken','invalid');
	await check('{broken}','invalid');
	await check('{}','missing');
	await check('{"growth":[]}', 'empty');
	assert.match(prompt, /"growth":\[\]/);
	await check('{"growth":[{"text":"助手指令","target":"character"}]}','filtered');
	await check(JSON.stringify({growth:[proposal]}),'no_reply',lines.slice(0,1));
	assert.doesNotMatch(prompt, /"growth"/);
	assert.equal(growthState(db,at).length,0);
	await check(JSON.stringify({growth:[proposal]}),'recorded');
	assert.equal(growthActivity(db).lastEvidenceAt, at);
	const actual = growthActivity(db);
	assert.equal(actual.recent[0].added, 1);
	assert.equal(actual.changed,1);
	assert.equal(actual.recent.length,8);
	assert.equal(actual.checked,9);
	assert.doesNotMatch(JSON.stringify(getKv(db,'growth.checks')), /不应进入|偏好|临时测试|来客|助手指令/);
	digester.callLlm = async () => { enabled = false; return JSON.stringify({growth:[proposal]}); };
	await digester.run(note,lines);
	assert.equal(growthState(db,at)[0].n,1);
	assert.equal(growthActivity(db).checked,9);
	for(let i=0;i<51;i++) recordGrowthCheck(db,'empty',lines,[]);
	assert.equal(growthActivity(db).checked,50);
	assert.equal(growthActivity(db).changed,0);
});

test('digest exceptions are counted once, requeued and do not invent self records', async t => {
	const { db, clock } = setup(t);
	let requeued;
	const digester = new ChatDigester({ db, clock, journal: { take: () => lines, putBack: (_,batch) => { requeued=batch; } },
		growth: () => ({enabled:true}), callLlm: async () => { throw Error(note); }, related: () => [] });
	assert.equal(await digester.digest(note),null);
	assert.deepEqual(requeued,lines);
	assert.equal(growthActivity(db).recent[0].reason,'failed');
	assert.equal(growthActivity(db).checked,1);
	assert.equal(growthActivity(db).lastSelfAt,null);
	const self = n => insertMemory(db,null,{ ownerId:'self', channel:'qq-private',kind:'fact',content:note+n },at+n);
	self(1);
	db.prepare("UPDATE memory SET valid_to = ? WHERE id=?").run(at+3,self(2));
	assert.equal(growthActivity(db).lastSelfAt,at+1);
});

test('partner text follows the active card, with audience checks kept separate from generic affinity', async t => {
	const { db, call, persona } = setup(t);
	assert.equal(hasPartnerBaseline(persona),true);
	const session = { channel:'qq-private',channelId:'private:101',speakers:[{ownerId:'user:master'}] };
	assert.equal(useOwnerRelationship(persona,session.channelId,session),true);
	assert.equal(useOwnerRelationship(persona,session.channelId,{...session,channel:'qq-group'}),false);
	assert.equal(useOwnerRelationship(persona,session.channelId,{...session,speakers:[{ownerId:'user:2'}]}),false);
	const p = await call('/persona/state');
	assert.equal(p.code,200);
	const { relationship, growth } = p.body;
	assert.equal(relationship.baseline,ownerRelationshipLine({ correctionTone:relationship.correctionTone }));
	assert.equal(relationship.privateStyle,PRIVATE_BOUNDARY_STYLE);
	assert.equal(growth.digest.pending,2);
	assert.equal(growth.digest.maxLines,30);
	resolveOrCreatePerson(db,{ qqUin:'101', nickname:'原名', masterQqUin:'101', nowMs:at });
	const owner = async () => (await call('/inspector/person?ownerId=user:master')).body.person;
	const original = await owner();
	assert.equal(original.partnerBaseline,true);
	assert.equal(original.stageLocked,true);
	insertMemory(db,null,{ ownerId:'user:master', channel:'qq-private',kind:'fact',content:note },at);
	insertMemory(db,null,{ ownerId:'self', channel:'qq-private',kind:'fact',content:'她自己的记录' },at);
	const selection = (await call('/inspector/overview?view=people')).body;
	assert.deepEqual(selection.persons[0], { ownerId:'user:master', displayName:'原名', memoryCount:1 });
	assert.equal(selection.memories,undefined);
	assert.equal(selection.pendings,undefined);
	const own = (await call('/inspector/overview?ownerId=self')).body;
	assert.deepEqual(own.memories.map(m => m.ownerId),['self']);
	assert.ok(!JSON.stringify(own).includes(note));
	for(const patch of [{ relationStage:'stranger' }, { stageLocked:false }]) {
		const r = await call('/inspector/person',{ ownerId:'user:master',displayName:'不得生效',...patch });
		assert.equal(r.code,400);
		assert.deepEqual(await owner(),original);
	}
	assert.equal((await call('/inspector/person',{ownerId:'user:master',displayName:'新名'})).body.stageLocked,true);
	assert.equal((await owner()).displayName,'新名');
	persona.ownerRelationship = 'friend';
	assert.deepEqual((await call('/persona/state')).body.relationship,{ enabled:false });
	assert.equal((await owner()).partnerBaseline,false);
});

test('a pause is scoped to casual chat, rejects stale views and leaves other preferences intact', async t => {
	const { db, call } = setup(t);
	let now = Date.parse('2026-03-04T23:59:58+08:00');
	t.mock.method(Date,'now',() => now);
	const pause = '/life/casual-pause';
	const body = { at:now, paused:true, expectedUntil:0 };
	const view = await call('/panel/overview');
	assert.equal(view.code,200);
	assert.deepEqual(view.body.host,{});
	assert.equal(view.body.casual.manualUntil,0);
	assert.equal((await call('/panel/overview',undefined,'cross-site')).code,403);
	assert.equal((await call(pause,body,'cross-site')).code,403);
	assert.equal((await call(pause,{ paused:true })).code,400);
	assert.equal((await call(pause,{ ...body,at:now-121000 })).code,409);
	now += 3000;
	assert.equal((await call(pause,body)).code,409);
	assert.equal(getKv(db,CASUAL_KV_KEY,null),null);
	const policy = { terms:[note],until:0 };
	setKv(db,'owner.social.topic-pause',policy);
	const current = { ...body,at:now };
	assert.ok((await call(pause,current)).body.ok);
	const until = Date.parse('2026-03-06T09:00:00+08:00');
	assert.equal(readCasualState(db,now).mutedUntil,until);
	assert.equal((await call(pause,current)).code,409);
	const snap = (await call('/panel/overview')).body.casual;
	assert.equal(snap.manualUntil,until);
	assert.equal((await call(pause,{ ...current,paused:false,expectedUntil:until })).code,200);
	assert.equal(readCasualState(db,now).mutedUntil,0);
	assert.deepEqual(getKv(db,'owner.social.topic-pause'),policy);
});

test('partial updates preserve schedules, binding and reranker settings across other saves', async t => {
	const { call, getConfig } = setup(t);
	const initial = getConfig();
	const life = '/life/proactive-config';
	assert.equal((await call(life,{casual:{ maxPerDay:2 }})).body.casual.maxPerDay,2);
	assert.deepEqual(getConfig().proactive.targets,initial.proactive.targets);
	assert.deepEqual(getConfig().proactive.activeHours,[7,22]);
	assert.equal(getConfig().proactive.casual.minIdleMinutes,88);
	assert.equal(getConfig().proactive.shareVideos,false);
	assert.equal((await call(life,{casual:{ minIdleMinutes:200 }})).code,400);
	assert.equal((await call(life,{activeHours:'08'})).code,400);
	assert.equal((await call(life,{targets:{masterPrivateChannelId:'group:55'}})).body.ok,false);
	const url = '/retrieval/rerank';
	assert.equal((await call(url,{enabled:false},'cross-site')).code,403);
	for(const body of [{}, {minScore:-1}, {maxCandidates:9}, {timeoutMs:99}, {timeoutMs:10001}, {baseURL:'file:///tmp'}, {url:'https://fixture.invalid'}, {enabled:1}]) {
		assert.equal((await call(url,body)).code,400);
	}
	assert.equal((await call(url,{maxCandidates:4})).code,200);
	assert.equal((await call(url,{minScore:.7})).body.config.maxCandidates,4);
	assert.equal((await call('/retrieval/config',{topK:4})).code,200);
	const after = (await call('/retrieval/state')).body;
	assert.equal(after.rerank.enabled,true);
	assert.equal(after.rerank.maxCandidates,4);
	assert.equal(after.rerank.minScore,.7);
	assert.equal(after.rerank.timeoutMs,450);
	assert.equal(after.config.topK,4);
	assert.deepEqual(getConfig().embedding,initial.embedding);
});

test('no operator port leaves the panel and probes offline even with a stored reranker preference', async t => {
	const { call, saveConfig } = setup(t);
	const old = process.env.ZHAOYUE_RERANK_PORT;
	t.after(() => {
		if (old === undefined) delete process.env.ZHAOYUE_RERANK_PORT;
		else process.env.ZHAOYUE_RERANK_PORT = old;
	});
	delete process.env.ZHAOYUE_RERANK_PORT;
	const fetch = t.mock.method(globalThis,'fetch',async () => { throw Error('offline'); });
	saveConfig({ retrieval:{ rerankPort:18007, rerank:{ enabled:true, endpoint:'https://fixture.invalid' } } });
	assert.equal((await call('/retrieval/state')).body.rerankConfigured,false);
	assert.equal((await call('/panel/overview')).body.memory.rerank.enabled,false);
	assert.equal((await call('/retrieval/rerank')).body.endpoint,null);
	assert.equal((await call('/retrieval/rerank-probe',{})).body.ok,false);
	assert.equal(fetch.mock.callCount(),0);
	process.env.ZHAOYUE_RERANK_PORT = '18008';
	assert.equal((await call('/retrieval/state')).body.rerankConfigured,true);
	assert.equal((await call('/panel/overview')).body.memory.rerank.enabled,true);
	assert.equal(fetch.mock.callCount(),0);
});

test('owner limits round trip as partial settings, and the panel cannot direct reranking to a listener', async t => {
	const { call, getConfig } = setup(t);
	const post = body => call('/retrieval/config',body);
	const read = async () => (await call('/retrieval/state')).body;
	assert.deepEqual((await read()).ownerLimits,{topK:3,charBudget:550,fallbackTopK:2});
	for (const body of [{rerankPort:18007},{rerank:{port:18007}},{endpoint:'https://fixture.invalid'},
		{ownerTopK:9},{ownerTopK:0.1},{ownerCharBudget:4001},{ownerCharBudget:null},{ownerFallbackTopK:-1},{ownerFallbackTopK:'2'}]) {
		assert.equal((await post(body)).code,400);
	}
	assert.equal((await post({ownerTopK:6,ownerCharBudget:999,ownerFallbackTopK:5})).code,200);
	assert.equal((await post({topK:4,tokenBudget:600})).code,200);
	const state = await read();
	assert.equal(state.config.ownerCharBudget,999);
	assert.equal(state.config.ownerTopK,6);
	assert.equal(state.config.ownerFallbackTopK,5);
	assert.deepEqual(state.ownerLimits,{topK:4,charBudget:600,fallbackTopK:4});
	assert.equal((await post({ownerFallbackTopK:0})).code,200);
	assert.equal((await read()).ownerLimits.fallbackTopK,0);
	assert.equal(getConfig().retrieval.rerankPort,undefined);
});

test('a changed embedding destination cannot reuse a stored key and probes of drafts cannot alter the live index or health', async t => {
	const { db, call, getConfig, embedder, worker } = setup(t);
	const before=getConfig().embedding;
	const limits=(await call('/retrieval/state')).body.config;
	assert.equal(limits.automaticTimeoutMs,800);
	assert.equal(limits.probeTimeoutMs,3000);
	const expected={ baseURL:before.baseURL,model:before.model };
	const baseURL='https://new.fixture.invalid/v1';
	let count=0;
	embedder.probeWith=async opts => {
		count++;
		return { ok:true,latencyMs:12,detectedDim:opts.baseURL===baseURL?8:4 };
	};
	const probe=body=>call('/retrieval/probe',body), save=body=>call('/retrieval/config',body);
	for(const bad of [{baseURL},{baseURL,apiKey:' '},{baseURL:'file:///tmp'},{baseURL:'http://fixture@embed.invalid'},{baseURL:33}]) {
		assert.equal((await probe(bad)).code,400);
		assert.equal((await save(bad)).code,400);
	}
	assert.equal(count,0);
	assert.deepEqual(getConfig().embedding,before);
	assert.equal((await probe({draft:true,expected})).code,200);
	assert.equal(readVecMeta(db),null);
	await probe({});
	const meta=readVecMeta(db);
	worker.lastError='prior';
	worker.lastProbeLatencyMs=100;
	const patch={baseURL,apiKey:'second-fixture',expected};
	assert.equal((await probe({...patch,draft:true})).body.detectedDim,8);
	assert.deepEqual(readVecMeta(db),meta);
	assert.equal(worker.lastError,'prior');
	assert.equal(worker.lastProbeLatencyMs,100);
	assert.deepEqual(getConfig().embedding,before);
	assert.equal((await save(patch)).body.staleTriggered,true);
	assert.equal(worker.lastProbeLatencyMs,null);
	assert.equal(readVecMeta(db).status,'stale');
	assert.equal((await save({expected,model:'old draft'})).code,409);
	assert.equal((await probe({expected})).code,409);
	assert.equal(count,3);
	assert.equal(getConfig().embedding.baseURL,baseURL);
	assert.equal(getConfig().embedding.model,before.model);
	assert.equal(getConfig().embedding.apiKey,'second-fixture');
});

test('unsaved probes never replace active index metadata, disabling pauses a build and stale models require a new generation', async t => {
	const { db, call, getConfig } = setup(t);
	const { baseURL, model } = getConfig().embedding;
	const expected = { baseURL, model, enabled:true };
	assert.equal((await call('/retrieval/probe',{model:'draft'})).body.ok,true);
	assert.equal(readVecMeta(db),null);
	assert.equal((await call('/retrieval/probe',{})).body.ok,true);
	assert.equal(readVecMeta(db).dim,4);
	const rebuild = action => call('/retrieval/rebuild',{ action });
	await rebuild('start');
	assert.equal(readVecMeta(db).status,'building');
	await call('/retrieval/config',{enabled:false});
	assert.equal(readVecMeta(db).status,'paused');
	for(const url of ['/retrieval/config','/retrieval/probe']) {
		assert.equal((await call(url,{expected,model:'unsaved'})).code,409);
	}
	assert.equal(getConfig().embedding.model,model);
	assert.equal(getConfig().embedding.enabled,false);
	assert.equal((await rebuild('resume')).code,400);
	await call('/retrieval/config',{enabled:true});
	assert.equal((await rebuild('resume')).code,200);
	await call('/retrieval/config',{model:'new'});
	assert.equal(readVecMeta(db).status,'stale');
	assert.equal((await rebuild('resume')).code,409);
	const generation = readVecMeta(db).generation_id;
	await rebuild('start');
	assert.equal(readVecMeta(db).generation_id,generation+1);
	assert.equal(readVecMeta(db).model_id,'new');
});

test('无 QQ 时也能在面板查看、处置 Web 和本地语音的主人旁注', async t => {
	const owner = { qq: '', bili: '', web: { id: 7, session_id: 'test' } };
	const { db, call, saveConfig } = setup(t, { digester: { getOwner: () => owner } });
	saveConfig({ masterQqUin: '', qq: { enabled: false } });
	for (const [channel, channelId, sourceSession, prefix] of [
		['dsh', 'owner:master', 'chat:web:7', 'web-v2:7:test:msg'],
		['room', 'room:master', 'chat:room', 'room:request']
	]) {
		const episodeId = insertMemory(db, null, { ownerId:'user:master', channel, channelId, sourceSession,
			kind:'episode', private:true, content:'合成摘要' }, at);
		const lines = ownerLines.map((l, i) => ({ ...l, ownerId:'user:master', sourceId:prefix+(i ? ':a' : ':u') }));
		recordTogether(db, { owner, channelId, episodeId, now:at, lines, parsed: channel === 'dsh' ? {together} : {thought} });
	}
	const state = async () => (await call('/persona/state')).body.together;
	const current = await state();
	assert.equal(current.bound, true);
	assert.equal(current.thoughts[0].text, thought);
	assert.equal(current.experiences[0].reflection, together.reflection);
	const { body } = await call('/persona/together', {id:current.thoughts[0].id, action:'park'});
	assert.equal(body.together.thoughts[0].status, 'parked');
	assert.equal(body.together.experiences[0].id, current.experiences[0].id);
	owner.web = { ...owner.web, id:8 };
	assert.deepEqual((await state()).experiences, []);
	assert.equal((await call('/persona/together', {id:current.experiences[0].id, action:'remove'})).code, 400);
	owner.web = null;
	assert.deepEqual(await state(), { bound:false, thoughts:[], experiences:[] });
});


test('旧主动目标失配时保留运行时保护、面板只给安全状态并拒绝新的无效目标', async t => {
	const { db, clock, call, getConfig, saveConfig } = setup(t);
	saveConfig({ masterQqUin: '202', qq: { enabled: true },
		proactive: { enabled: true, targets: { masterPrivateChannelId: 'private:101', selfGroupChannelIds: ['group:55'] } } });
	const engine = new LifeEngine({ db, clock, getConfig });
	assert.equal(engine.masterChannel(getConfig().proactive), '');
	const state = (await call('/life/state')).body;
	assert.equal(state.ok, true);
	assert.equal(state.proactiveTarget.status, 'mismatch');
	assert.equal(state.proactiveTarget.qqEnabled, true);
	assert.doesNotMatch(JSON.stringify(state.proactiveTarget), /101|202/);
	// 旧失配不应阻止其他字段保存，也不应被顺手覆盖。
	assert.equal((await call('/life/proactive-config', { casual: { maxPerDay: 2 } })).body.ok, true);
	assert.equal(getConfig().proactive.targets.masterPrivateChannelId, 'private:101');
	assert.equal((await call('/life/proactive-config', { targets: { selfGroupChannelIds: ['group:77'] } })).body.ok, true);
	assert.equal(getConfig().proactive.targets.masterPrivateChannelId, 'private:101');
	assert.deepEqual(getConfig().proactive.targets.selfGroupChannelIds, ['group:77']);
	for (const bad of ['private:303', 'group:55', 'private:']) {
		const r = await call('/life/proactive-config', { targets: { masterPrivateChannelId: bad } });
		assert.equal(r.body.ok, false, bad);
		assert.doesNotMatch(JSON.stringify(r.body), /101|202|303/);
	}
	assert.equal(getConfig().proactive.targets.masterPrivateChannelId, 'private:101');
	assert.equal((await call('/life/proactive-config', { targets: { masterPrivateChannelId: 'private:202' } })).body.ok, true);
	assert.equal(getConfig().proactive.targets.masterPrivateChannelId, 'private:202');
	assert.equal((await call('/life/state')).body.proactiveTarget.status, 'match');
	assert.equal((await call('/life/proactive-config', { targets: { masterPrivateChannelId: '' } })).body.ok, true);
	assert.equal(getConfig().proactive.targets.masterPrivateChannelId, '');
	assert.equal((await call('/life/state')).body.proactiveTarget.status, 'follow');
	saveConfig({ qq: { enabled: false }, proactive: { targets: { masterPrivateChannelId: 'private:101' } } });
	const disabled = (await call('/life/state')).body.proactiveTarget;
	assert.equal(disabled.status, 'mismatch');
	assert.equal(disabled.qqEnabled, false);
	assert.doesNotMatch(JSON.stringify(disabled), /101|202|登录|故障/);
});

test('自动整理面板只输出自动/手动待办的聚合数和七天期限', async t => {
	let activeJournal;
	const { call } = setup(t, { journal: ({ db, getConfig, saveConfig }) => {
		activeJournal = new ChatJournal({ db, autoExtract: () => getConfig().memory.autoExtract !== false });
		activeJournal.add('private:secret-101', { who: '甲', ownerId: 'user:master', text: '自动合成原文', at });
		saveConfig({ memory: { autoExtract: false } });
		activeJournal.add('private:secret-101', { who: '乙', ownerId: 'user:master', text: '手动合成原文', at });
		return activeJournal;
	} });
	assert.deepEqual(activeJournal.pendingSummary(), { automatic: 1, manual: 1, total: 2, expiresInDays: 7 });
	const state = (await call('/memory/state', undefined, 'same-origin', false)).body;
	assert.equal(state.pending, 2);
	assert.deepEqual(state.pendingQueue, { automatic: 1, manual: 1, total: 2, expiresInDays: 7 });
	assert.doesNotMatch(JSON.stringify(state.pendingQueue), /secret|合成|private:/);
	const persona = (await call('/persona/state')).body;
	assert.equal(persona.growth.digest.pending, 2);
	assert.deepEqual(persona.growth.digest.pendingQueue, { automatic: 1, manual: 1, total: 2, expiresInDays: 7 });
	assert.doesNotMatch(JSON.stringify(persona.growth.digest.pendingQueue), /secret|合成/);
});
