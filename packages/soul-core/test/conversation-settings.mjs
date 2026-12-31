import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync, statSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as tick } from 'node:timers/promises';
import { compactionBudget, conversationPatch, readConversation, reminderTimeHint, conversationDefaults } from '../lib/conversation-settings.js';
import { readConfigFile, saveConfigFile } from '../lib/index.js';
import { handleSettingsRoute } from '../lib/panel/routes/settings.js';
import { LlmRouter } from '../lib/llm.js';
import { spokenRoomTime } from '../lib/room-reminder-time.js';
import { apply, ownerRequestBudget, CompanionCompactionEngine, WebCompanionCompactionEngine } from '../../owner-compaction/index.mjs';
import NativeCompaction from '../../owner-compaction/companion-compaction.mjs';

function fixture(t, conversation) {
	const dir = mkdtempSync(join(tmpdir(),'fish-prefs-'));
	t.after(() => rmSync(dir,{recursive:true,force:true}));
	const file = join(dir,'settings.json');
	const old = { provider:'demo',model:'a',reasoningEffort:'high' };
	saveConfigFile({ conversation, chatModels:{ private:old, overrides:[{ channelId:'private:234', ...old }] },
		models:{ dream:old, diary:old }, protectedField:'untouched', qq:{other:'hidden'},
		routines:{ mode:'shadow',allowVoiceScheduleWrite:true, other:7 } },file);
	let cfg = readConfigFile(file).value;
	const getConfig = () => cfg;
	const fake = { stream() {}, listProviders:()=>[{id:'demo'}], listModels:()=>[{id:'a'},{id:'b'}],
		resolveModelInfo:async () => ({inputModalities:['text','image'],context:{contextWindow:1050000}, reasoning:{efforts:[{id:'low'},{id:'high'}]}}),
		resolveCallConfig:async s => {
			if (s.reasoningEffort && !['high','low'].includes(s.reasoningEffort)) throw new Error('unsupported');
			return s;
		} };
	const llmRouter = new LlmRouter({ctx:{get:k=>k==='llm'?fake:{currentSelection:()=>old}},getConfig,db:{}});
	const deps = { getConfig, saveConfig:patch=>{saveConfigFile(patch,file);cfg=readConfigFile(file).value;},
		llmRouter, gateway:{masterQq:()=> '123'}, db:{prepare:()=>({all:()=>[],get:()=>undefined})} };
	async function call(path,body,sameOrigin=true) {
		let answer;
		assert.equal(await handleSettingsRoute({ method:body===undefined?'GET':'POST', path, deps, sameOrigin:()=>sameOrigin,
			send:(status,data)=>{answer={status,...data};},readBody:async()=>JSON.stringify(body) }),true);
		return answer;
	}
	return {call,getConfig,file,llmRouter};
}

test('compaction limits reserve room for outputs and never enlarge the cheaper or smaller fallback', () => {
	const prefs = {...conversationDefaults, contextLimit:100000};
	assert.deepEqual(compactionBudget(prefs, 1000000), {size:100000,threshold:80000,reply:8192,
		idleThreshold:64000,pressureThreshold:72000,pressureDelayMs:10000});
	assert.deepEqual(compactionBudget(prefs,32768), {size:32768,threshold:24576,reply:8192,
		idleThreshold:19660,pressureThreshold:22118,pressureDelayMs:10000});
	assert.equal(compactionBudget(prefs,1000000,32768).threshold,67232);
	assert.equal(compactionBudget({...prefs, idleDelayMs:0}).pressureDelayMs,0);
});

test('settings round trip is same-origin, projected and atomic with stale edit detection',async t=>{
	const {call,file,getConfig} = fixture(t);
	writeFileSync(file + '.tmp','other writer');
	const view = await call('/conversation/state');
	assert.equal(view.voiceWriteEnabled,true);
	assert.equal(view.qqReminderReady,false);
	assert.deepEqual(view.values,conversationDefaults);
	assert.equal(Object.keys(view.values).length,25);
	assert.equal(view.values.contextLimit,0);
	assert.equal(view.values.idleDelayMs,900000);
	assert.equal(view.values.pressureDelayMs,10000);
	assert.equal(view.values.idleThreshold,64000);
	assert.equal(view.values.pressureThreshold,128000);
	assert.equal(view.values.emergencyPercent,80);
	assert.equal(view.values.reasoningChars,0);
	assert.equal(view.limits,null);
	assert.equal(readConversation({conversation:{reasoningChars:24000}}).reasoningChars,24000);
	assert.equal(readConversation({conversation:{idleThreshold:192000}}).idleThreshold,192000);
	assert.equal(view.values.focusedOwnerHistory,false);
	assert.equal(view.values.focusedModels,'');
	assert.equal(conversationPatch({}, {idleThreshold:24000}).conversation.idleThreshold,24000);
	assert.equal(view.values.imageTurns,3);
	assert.equal(readConversation({conversation:{imageTurns:6}}).imageTurns,6);
	assert.equal(readConversation({conversation:{imageTurns:0}}).imageTurns,0);
	assert.equal(readConversation({conversation:{retainTokens:24000}}).idleThreshold,96000);
	assert.doesNotMatch(JSON.stringify(view),/hidden|untouched|private:|allowVoiceScheduleWrite/);
	assert.equal((await call('/conversation/config',{changes:{replyTokens:4096}},false)).status,403);
	for (const changes of [{}, {idleThreshold:'99999'}, {morning:'13:00'}, {evening:'17:59'}, {noon:'09:99'},
		{correctionTone:'system prompt'}, {summaryEffort:'high'}, {summaryFallback:true}, {replyTokens:1234.5}, {allowVoiceScheduleWrite:false},
		{emergencyPercent:9}, {emergencyPercent:101}, {pressureDelayMs:86400001}, {pressureDelayMs:-1},
		{pressureThreshold:60000}, {pressureThreshold:10000001}, {contextLimit:-1}, {contextLimit:10000001}, {contextLimit:26384}, {idleDelayMs:-1}, {idleDelayMs:86400001},
		{imageTurns:-1}, {reasoningChars:256001}, {compactToolPrompts:1}, {compactHistoryHints:'on'}, {focusedOwnerHistory:'true'}, {idleThreshold:23999},
		{batchMs:3000,batchMaxMs:2000}, {replyWindowMinutes:0}, {followUpSmart:1}, {idleThreshold:32000,retainTokens:24000,correctionTone:'playful'}, JSON.parse('{"__proto__":true}')]) {
		assert.equal((await call('/conversation/config',{changes})).ok,false);
	}
	assert.equal(getConfig().conversation,undefined);
	const changes = {correctionTone:'playful',replyTokens:4096,idleThreshold:68000,contextLimit:100000,idleDelayMs:300000,pressureDelayMs:30000,pressureThreshold:88000,emergencyPercent:77,
		imageTurns:0, reasoningChars:0, compactToolPrompts:false, compactHistoryHints:false, focusedOwnerHistory:true, focusedModels:'openai/gpt-6.2-sol, chatgpt-siwc/gpt-6.3-astra',
		retainTokens:13000,summaryTokens:3072,morning:'08:16',evening:'19:30',batchMaxMs:9000,adaptiveBatch:false,replyWindowMinutes:6,followUpSmart:true};
	const saved = await call('/conversation/config',{changes,expected:view.values});
	assert.deepEqual(saved.values,{...view.values,...changes});
	const parsed=readConfigFile(file).value;
	assert.equal(parsed.conversation.contextLimit,100000);
	assert.equal(parsed.conversation.idleDelayMs,300000);
	assert.equal(parsed.conversation.pressureDelayMs,30000);
	assert.equal(parsed.conversation.pressureThreshold,88000);
	assert.equal(parsed.conversation.emergencyPercent,77);
	assert.deepEqual(saved.limits,compactionBudget(saved.values));
	assert.deepEqual(saved.limits,{size:100000,threshold:77000,reply:4096,idleThreshold:61600,pressureThreshold:69300,pressureDelayMs:30000});
	assert.deepEqual(parsed.conversation.focusedModels,['openai/gpt-6.2-sol','chatgpt-siwc/gpt-6.3-astra']);
	assert.equal(readFileSync(file + '.tmp','utf8'),'other writer');
	assert.equal(parsed.qq.other,'hidden');
	assert.equal(parsed.qq.replyWindowMinutes,6);
	assert.equal(parsed.qq.followUpSmart,true);
	assert.equal(parsed.routines.mode,'shadow');
	assert.equal(parsed.routines.allowVoiceScheduleWrite,true);
	assert.equal(parsed.protectedField,'untouched');
	assert.equal(statSync(file).mode & 0o777,0o600);
	assert.equal((await call('/conversation/config',{changes:{replyTokens:16384},expected:view.values})).ok,false);
	assert.equal((await call('/conversation/config',{changes:{noon:'11:55'},expected:view.values})).ok,true);
	assert.match(reminderTimeHint(parsed),/08:16/);
	const time=spokenRoomTime('明早提醒我浇花',Date.parse('2026-12-14T10:00:00+08:00'),parsed.routines.namedTimes);
	assert.equal(time.target,Date.parse('2026-12-15T08:16:00+08:00'));
	await call('/conversation/config',{changes:{morning:''}});
	assert.doesNotMatch(reminderTimeHint(getConfig()),/08:16/);
	assert.equal(readConversation(getConfig()).replyTokens,4096);
	assert.equal(Object.hasOwn(conversationPatch({}, {summaryTokens:4096}), 'qq'),false);
});

test('QQ progress settings survive file updates and partial edits through the habits panel', async t => {
	const {call,getConfig} = fixture(t);
	const initial = (await call('/behavior/state')).config;
	assert.equal(initial.toolProgress, true);
	assert.equal(initial.slowToolAck, true);
	assert.equal(initial.slowToolAckMs, 6000);
	const progress = { toolProgress: false, slowToolAck: false, slowToolAckMs: 0, slowToolAckText: '等一会' };
	await call('/behavior/config', { ...progress, slowToolAckText: '  等一会\n', unknown: true });
	await call('/behavior/config', { interactions: { typing: false } });
	const current = (await call('/behavior/state')).config;
	assert.deepEqual(current, { ...initial, ...progress, interactions: { ...initial.interactions, typing: false } });
	assert.deepEqual(getConfig().behavior, { ...progress, interactions: { typing: false } });
	const reset = (await call('/behavior/config', { slowToolAckMs: -1, slowToolAckText: '  ' })).config;
	assert.equal(reset.slowToolAckMs, 6000);
	assert.equal(reset.slowToolAckText, initial.slowToolAckText);
	assert.equal(reset.slowToolAck, false);
});

test('retired summary settings remain inert in old files and are not exposed or rewritten',async t=>{
	const legacy = {summaryEffort:'high',summaryFallback:true,idleThreshold:54000,retainTokens:12000,summaryTokens:4096};
	const {call,getConfig} = fixture(t,legacy);
	const view = await call('/conversation/state');
	assert.doesNotMatch(JSON.stringify(view),/summaryEffort|summaryFallback/);
	assert.equal(view.values.idleThreshold,54000);
	const expected = {...view.values,...legacy};
	const saved = await call('/conversation/config',{changes:{summaryTokens:3072},expected});
	assert.equal(saved.ok,true);
	assert.doesNotMatch(JSON.stringify(saved),/summaryEffort|summaryFallback/);
	assert.deepEqual(getConfig().conversation,{...legacy,summaryTokens:3072});
	assert.equal((await call('/conversation/config',{changes:{summaryFallback:false,retainTokens:7000}})).ok,false);
	assert.equal(getConfig().conversation.retainTokens,12000);
});

test('model selections show the owner, supported levels and capabilities, reject wrong levels, clear stale levels',async t=>{
	const {call,getConfig,llmRouter} = fixture(t);
	const route={ provider:'demo',model:'b' };
	const view=(await call('/behavior/state')).chatModels;
	assert.equal(view.hostDefault.reasoningEffort,'high');
	assert.equal(view.chats.find(c=>c.primary).channelId,'owner:master');
	assert.equal(view.chats.find(c=>c.override).channelId,'private:234');
	const meta=view.providers[0].models[1];
	assert.deepEqual(meta.reasoningEfforts,['low','high']);
	assert.equal(meta.contextWindow,1050000);
	assert.equal(meta.image,true);
	for (const path of ['/models/config','/chat-models/config']) {
		const body=sel=>path.startsWith('/models/')?{models:{dream:sel}}:{private:sel};
		assert.equal((await call(path,body({...route,reasoningEffort:'max'}))).ok,false);
		assert.equal((await call(path,body(route))).ok,true);
	}
	assert.equal(getConfig().models.diary.reasoningEffort,'high');
	assert.equal((await llmRouter.resolve('dream')).reasoningEffort,undefined);
	assert.equal((await call('/behavior/state')).chatModels.config.private.reasoningEffort,undefined);
	assert.equal((await call('/chat-models/config',{channelId:'private:123',selection:{...route,reasoningEffort:'low'}})).ok,true);
	const legacy = (await call('/behavior/state')).chatModels.chats;
	assert.equal(legacy.find(row=>row.primary).resolved.from,'private');
	assert.equal(legacy.find(row=>row.channelId==='private:123').override.reasoningEffort,'low');
	assert.equal((await call('/chat-models/config',{channelId:'owner:master',selection:{...route,reasoningEffort:'low'}})).ok,true);
	const c=(await call('/behavior/state')).chatModels.chats.find(row=>row.primary);
	assert.equal(c.resolved.from,'chat');
	assert.equal(c.resolved.reasoningEffort,'low');
	assert.equal((await call('/chat-models/config',{channelId:'private:123',selection:null})).ok,true);
	assert.equal(getConfig().chatModels.overrides.length,2);
	assert.equal((await call('/chat-models/config',{channelId:'owner:master',selection:null})).ok,true);
	assert.equal(getConfig().chatModels.overrides.length,1);
});

test('live budgets preserve explicit limits, API summaries inherit chat effort and ignore legacy overrides',async()=>{
	const config = {conversation:{replyTokens:4096,summaryTokens:3072,summaryEffort:'medium',summaryFallback:true}};
	const gateway={getConfig:()=>config};
	for(const [provider,model,maxTokens] of [
		['mnm','MiniMax-M4',262144],['openai','gpt-6.2-sol',128000],['aliyun','qwen4-max',131072],
		['volcengine','glm-5-4-261123',131072],['glm','glm-5.4',131072],['custom','new-model',65536]]) {
		assert.equal(ownerRequestBudget({provider,model,maxTokens},gateway,undefined,maxTokens).maxTokens,4096);
		assert.equal(ownerRequestBudget({provider,model,maxTokens:1234},gateway,undefined,maxTokens).maxTokens,1234);
	}
	assert.equal(ownerRequestBudget({provider:'other',model:'demo',maxTokens:131072},gateway,undefined,65536).maxTokens,131072);
	const calls=[];
	const engine = {config:{maxTokens:8192,modelPolicies:[]},
		ctx:{get:()=>gateway,llm:{async *stream(opts){
			calls.push(opts); if(calls.length===1) throw Error('synthetic failure');
			yield {type:'text-delta',text:'fixture'};
			yield {type:'finish',reason:{kind:'stop'}};
		}}}};
	const route={provider:'fixture',model:'chat',reasoningEffort:'high'};
	const agent={session:{id:'fixture',requestHeader:()=>({config:route}),toolHistory:()=>[]}};
	const summarize=()=>CompanionCompactionEngine.prototype.summarize.call(engine,{messages:[]},agent);
	await assert.rejects(summarize,/synthetic failure/);
	assert.equal(calls.length,1);
	assert.equal(calls[0].maxTokens,3072);
	assert.equal(calls[0].provider,'fixture');
	assert.equal(calls[0].model,'chat');
	assert.equal(calls[0].reasoningEffort,'high');
	assert.doesNotMatch(calls[0].messages.at(-1).content[0].text,/摘录一至三句/);
	Object.assign(route,{provider:'openai',model:'gpt-6.2-sol',reasoningEffort:'low'});
	Object.assign(config.conversation,{focusedOwnerHistory:true,summaryTokens:4096});
	await summarize();
	assert.equal(calls.length,2);
	assert.equal(calls[1].maxTokens,4096);
	assert.equal(calls[1].provider,'openai');
	assert.equal(calls[1].model,'gpt-6.2-sol');
	assert.equal(calls[1].reasoningEffort,'low');
	assert.match(calls[1].messages.at(-1).content[0].text,/摘录一至三句/);
});

test('the native profile entry exposes the Web engine with companion compaction policy', () => {
	assert.equal(NativeCompaction, WebCompanionCompactionEngine);
	assert.ok(NativeCompaction.prototype instanceof CompanionCompactionEngine);
});

test('idle maintenance reads threshold and recent tail from the same saved revision',async t=>{
	t.mock.timers.enable({apis:['setTimeout','Date']});
	const hooks={}, calls=[], config={ownerBrain:{route:'api'},conversation:{idleThreshold:96000,idleDelayMs:1200,retainTokens:24000}};
	const row={id:1,status:'active',channel_id:'private:fixture',session_id:'fixture'};
	const gateway={getConfig:()=>config, chatForSession:()=>row, isOurSession:id=>id===row.session_id,
		isMasterChannel:()=>true, masterQq:()=> 'fixture', qqConfig:()=>({enabled:true}),
		db:{prepare:()=>({get:()=>row})}};
	const scope={get:()=>gateway,isolate:()=>scope,plugin(){},inject:(names,fn)=>fn(scope),effect:fn=>fn(),on:(name,fn)=>{hooks[name]=fn;},
		tokenMeter:{measure:()=>({totalTokens:70000})},compaction:{compactIdle:async(a,b,window)=>calls.push(window.retained)}};
	apply(scope);
	const events=[];
	const session={id:'fixture',surface:{replaceGeneration:0},requestHeader:()=>({config:{provider:'demo',model:'a'}}),
		get seq(){return events.length;},eventAt:i=>events[i]};
	const idle=()=>{
		events.push({type:'turn/end',data:{reason:{kind:'completed'}}});
		hooks['session/event'](session,events.at(-1));
		hooks['agent/status']({agent:{id:session.id,session,status:'idle'},status:'idle'});
	};
	idle();
	t.mock.timers.tick(1350);
	await tick();
	assert.deepEqual(calls,[]);
	config.conversation={idleThreshold:64000,idleDelayMs:1200,retainTokens:14000};
	idle();
	t.mock.timers.tick(1350);
	await tick();
	assert.deepEqual(calls,[14000]);
	// A private address by itself cannot authorize maintenance.
	delete gateway.masterQq;
	idle();
	t.mock.timers.tick(1350);
	await tick();
	assert.deepEqual(calls,[14000]);
});
