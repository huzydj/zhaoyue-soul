import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { RoomReminderLedger } from '../lib/turn-authority.js';
import { createChannelTools } from '../lib/channel-tools.js';
import { createToolPolicy } from '../lib/tool-policy.js';
import { createPromptRouting } from '../lib/prompt-routing.js';
import { createPromptContext } from '../lib/prompt-context.js';
import { createExtensionRegistry, globalExtensions } from '../lib/extensions.js';
import { claimedRecallSession } from '../lib/automatic-recall.js';

function fixture() {
	const id = 'owner', agent = { id, session:{id} };
	const definitions = new Map(['recall','work_memory','extension_demo'].map(name => [name, { name, execute: assert.fail }]));
	agent.ctx = { tools: { getAll: () => [...definitions.values()], getRegistration: name => definitions.get(name) } };
	const row = {id:17, channel_id:'private:12345', session_id:id, status:'active'};
	const session = {channel:'qq-private', channelId:row.channel_id, recallInboundId:'inbound',
		recallPayloadId:'payload', speakers:[{ownerId:'user:master'}]};
	const turn = 3, step = 2, controller = new AbortController();
	const signal = controller.signal;
	const claims = new Map([[id,{sourceKind:'fish-soul/qq',toolOrigin:session.channel, audience:row.channel_id, bindingId:row.id, human:true, turn}]]);
	const recalls = new Map([[id,{session,turn}]]);
	const gw = {extensions:createExtensionRegistry(), masterQq:()=>'12345', isOurSession:key=>key===id, isSlimOwner:()=>true, isMasterChannel:c=>c===row.channel_id,
		chatForSession:()=>row, db:{prepare:()=>({get:()=>row})}, isPaused:()=>false, qqConfig:()=>({enabled:true})};
	const policy = createChannelTools(gw, { audienceFor: id => claims.get(id), recallFor: id => recalls.get(id), promptSessionFor: () => session });
	for (const name of ['recall','work_memory']) policy.registerCoreDefinition(definitions.get(name));
	const request = () => policy.request({agent,turn,step,signal});
	const event = (type,data={}) => policy.event(id,{type,data:{turn,step,...data}});
	const call = (callId='a',name='recall') => {
		event('tool/call',{callId,name});
		return {callId,name,agent,signal};
	};
	return {policy,claims,session,agent,row,controller,signal,request,event,call,id,gw};
}

test('a replacement owner tool cannot inherit a prepared step or its dispatch ticket', t => {
	const { gw, agent, policy, call, request } = fixture();
	const name = 'extension_demo';
	const spec = { name, channels: ['qq-private'], definition: agent.ctx.tools.getRegistration(name) };
	t.after(globalExtensions.registerOwnerTool(spec));
	policy.ready();
	request();
	assert.ok(policy.guard(call('standalone', spec.name)));
	const first = gw.extensions.registerOwnerTool(spec);
	assert.ok(policy.guard(call('added-late', spec.name)));
	request();
	const a = call('a', spec.name);
	assert.equal(policy.guard(a), undefined);
	gw.extensions.registerOwnerTool(spec);
	first();
	assert.ok(policy.dispatch(a));
	assert.ok(policy.guard(call('b', spec.name)));
	request();
	const c = call('c', spec.name);
	assert.equal(policy.guard(c), undefined);
	gw.extensions.registerOwnerTool({ name: 'unrelated' });
	assert.equal(policy.dispatch(c), undefined);
});

test('the business guard shares one live binding lookup, and dispatch checks again',()=>{
	const {policy,request,call,gw,row} = fixture();
	policy.ready();
	request();
	let reads=0;
	gw.db.prepare=()=>({get:()=>{ reads++; return row; }});
	const exec=call('a','work_memory');
	let anchor;
	assert.equal(policy.guard(exec,(_exec,live)=>{ anchor=live; }),undefined);
	assert.equal(anchor,row.channel_id);
	assert.equal(reads,1);
	gw.db.prepare=()=>({get:()=>{ reads++; return {...row,id:18}; }});
	assert.ok(policy.dispatch(exec));
	assert.equal(reads,2);
});

test('a business denial issues no ticket and also applies to unmanaged turns',()=>{
	const {policy,request,call} = fixture();
	policy.ready();
	request();
	const exec=call();
	assert.equal(policy.guard(exec,()=> 'blocked'),'blocked');
	assert.ok(policy.dispatch(exec));
	assert.equal(policy.guard({sessionId:'web'},()=> 'blocked'),'blocked');
});

test('guard installation, DSH step and single-use receipts are required',()=>{
	const {policy,request,call,event} = fixture();
	request();
	assert.ok(policy.guard(call()));
	policy.ready();
	request();
	const a=call(), b=call('b');
	assert.ok(policy.guard({...a,signal:new AbortController().signal}));
	assert.equal(policy.guard(a),undefined);
	assert.ok(policy.guard({...a}));
	assert.equal(policy.guard(b),undefined);
	a.signal = new AbortController().signal; // DSH timeout wrapper
	assert.equal(policy.dispatch(a),undefined);
	assert.ok(policy.dispatch(a));
	assert.equal(policy.dispatch(b),undefined);
	assert.ok(policy.authority(b));
	event('tool/result',{message:{toolCallId:'b'}});
	assert.equal(policy.authority(b),undefined);
	assert.ok(policy.guard(call('b')));
	const early = call('early');
	assert.equal(policy.guard(early),undefined);
	event('tool/result',{message:{toolCallId:'early'}});
	assert.ok(policy.dispatch(early));
	const c=call('c');
	event('tool/result',{message:{toolCallId:'c'}});
	assert.ok(policy.guard(c));
});

test('after a step, turn, rebind or steer, old calls cannot become host calls',()=>{
	for (const invalidate of [
		f=>f.event('step/end'), f=>{f.event('turn/end'); f.claims.clear();},
		f=>{f.row.id++;}, f=>{f.gw.isPaused=()=>true;}, f=>f.controller.abort(),
		f=>f.claims.set(f.id,{...f.claims.get(f.id)}), f=>f.policy.clear(f.id),
	]) {
		const f=fixture();
		f.policy.ready();
		f.request();
		const exec = f.call();
		assert.equal(f.policy.guard(exec),undefined);
		invalidate(f);
		assert.ok(f.policy.dispatch(exec));
		assert.ok(f.policy.guard(exec));
		f.event('turn/end');
		f.claims.clear();
		assert.ok(f.policy.guard({...exec,signal:new AbortController().signal}));
		f.claims.set(f.id,{turn:4}); // independent scheduled work
		assert.ok(f.policy.guard({...exec}));
		assert.ok(f.policy.guard({...exec,signal:new AbortController().signal}), 'an autonomous claim has no owner ticket');
	}
});

test('a rebind before the first model step cannot renew a previous owner claim',()=>{
	for (const revoke of [
		f=>{ f.row.id++; }, f=>{ f.gw.stopped=true; }, f=>{ f.row.status='retired'; },
		f=>{ f.gw.chatForSession=()=>({...f.row,id:f.row.id+1}); },
		f=>{ f.gw.db.prepare=()=>({get:()=>({...f.row,id:f.row.id+1})}); },
		f=>{ delete f.claims.get(f.id).bindingId; },
	]) {
		const f=fixture();
		f.policy.ready();
		revoke(f);
		f.request();
		assert.equal(f.policy.view({agent:f.agent,signal:f.signal}),undefined);
		assert.ok(f.policy.guard(f.call()));
	}
});

test('the QQ delivery ID and the payload ID must match the claimed message',()=>{
	const {session} = fixture();
	const message = {role:'user',id:'payload',source:{kind:'fish-soul/qq',channelId:session.channelId,messageId:'inbound'}};
	assert.equal(claimedRecallSession(session,message),session);
	assert.equal(claimedRecallSession(session,{...message,id:'other'}),null);
	assert.equal(claimedRecallSession(session,{...message,source:{...message.source,messageId:'other'}}),null);
});

test('verified shared-session owner Bili DM keeps QQ declaration prefix without widening execution authority', () => {
	const id = 'owner', agent = { id, session: { id } };
	const row = { id: 17, channel_id: 'private:12345', session_id: id, status: 'active' };
	const biliChannel = 'bili:998877';
	const session = {
		channel: 'bili-private', channelId: biliChannel, recallInboundId: 'bili-msg-1',
		recallPayloadId: 'payload-1', speakers: [{ ownerId: 'user:master', userId: '998877', person: { bili_uid: '998877' } }],
	};
	const turn = 5, controller = new AbortController(), signal = controller.signal;
	const makeClaim = (overrides = {}) => ({
		sourceKind: 'fish-soul/bili', toolOrigin:'bili-private', human: true, audience: biliChannel, bindingId: row.id, turn,
		biliReceipt: { turn, bindingId: row.id, id: 'payload-1' }, ...overrides,
	});
	const claims = new Map([[id, makeClaim()]]);
	const recalls = new Map([[id, { session, turn }]]);
	const gw = {
		extensions: createExtensionRegistry(), masterQq: () => '12345', isOurSession: () => true, isSlimOwner: () => true,
		isMasterChannel: c => c === row.channel_id || c === biliChannel, chatForSession: () => row,
		db: { prepare: () => ({ get: () => row }) }, isPaused: () => false,
		qqConfig: () => ({ enabled: true }), biliConfig: () => ({ enabled: true, autoReply: true, masterUid: '998877' }),
		sessionOwnerChat: () => ({ channelId: row.channel_id }),
	};
	const policy = createChannelTools(gw, {
		audienceFor: k => claims.get(k), recallFor: k => recalls.get(k), promptSessionFor: () => session,
	});
	policy.ready();
	assert.equal(policy.view({ agent, signal }), 'bili-private');
	assert.equal(policy.verify(agent), undefined);
	assert.equal(policy.verify(agent, true), undefined);

	// Once the channel has been claimed, QQ can still be the outbound target.
	// A live Bili source remains necessary through approval and dispatch.
	claims.set(id, makeClaim({ toolOrigin: 'bili-private' }));
	gw.replies = { channel: () => row.channel_id };
	gw.reminderAllowed = () => false;
	gw.sessionOpenFor = () => true;
	const turns = {
		audienceFor: k => claims.get(k), recallFor: k => recalls.get(k), promptSessionFor: () => session,
		sessionFor: () => session, roomTurn: () => false
	};
	const tools = createToolPolicy({ gateway: gw, turns, getConfig: () => ({}), search: {} });
	let guard, dispatch;
	tools.install({ effect: fn => fn(), tools: { guard: fn => { guard = fn; } },
		on: (key, fn) => { if (key === 'tools/execute') dispatch = fn; } });
	gw.executeReminder = (exec, next) => next();
	const active = tools.channelTools;
	assert.equal(active.view({ agent, signal }), 'bili-private');
	assert.equal(active.verify(agent, true), undefined);
	assert.equal(tools.canEditLongtermSetting({ agent, signal }), false);
	assert.equal(tools.currentTurnRoute({ agent, signal }), undefined);
	const step = 2;
	const prepare = () => active.request({ agent, turn, step, signal });
	const call = (name, callId = name) => {
		active.event(id, { type: 'tool/call', data: { name, turn, step, callId } });
		return { name, callId, agent, signal };
	};
	for (const role of ['cli', 'draw', 'extra']) {
		const qq = role + '_qq', bili = role + '_bili';
		gw.extensions.registerOwnerTool({ name: qq, role, channels: ['qq-private'] });
		gw.extensions.registerOwnerTool({ name: bili, role, channels: ['bili-private'] });
		prepare();
		for (const name of [qq, bili]) {
			assert.equal(active.visible('qq-private', name, id), true);
			assert.equal(active.visible('bili-private', name, id), true);
			assert.equal(tools.isOwnerToolAuthorized({ agent, signal }, name), false);
			const exec = call(name);
			assert.ok(guard(exec));
			assert.equal(dispatch(exec, assert.fail).isError, true);
		}
	}
	for (const name of ['schedule_list', 'save_quirk', 'web_search', 'recall', 'subagent', 'run_code']) {
		prepare();
		assert.ok(guard(call(name)));
		assert.equal(dispatch(call(name), assert.fail).isError, true);
	}
	claims.set(id, makeClaim({ biliReceipt: undefined }));
	prepare();
	assert.ok(guard(call('recall')));
	claims.set(id, makeClaim());

	// Missing receipt, paused channel, non-shared binding, or mismatched sender must never inherit the QQ prefix.
	for (const breakCase of [
		() => claims.set(id, makeClaim({ biliReceipt: undefined })),
		() => claims.set(id, makeClaim({ biliReceipt: { turn, bindingId: row.id, id: 'wrong' } })),
		() => claims.set(id, makeClaim({ replyOnly: true })),
		() => claims.set(id, makeClaim({ mixedLocal: true })),
		() => { gw.isPaused = c => c === biliChannel; },
		() => { gw.sessionOwnerChat = () => ({ channelId: biliChannel }); },
		() => { gw.biliConfig = () => ({ enabled: false, autoReply: true, masterUid: '998877' }); },
	]) {
		const savedClaim = claims.get(id);
		const savedPaused = gw.isPaused;
		const savedOwnerChat = gw.sessionOwnerChat;
		const savedBiliCfg = gw.biliConfig;
		breakCase();
		assert.equal(policy.view({ agent, signal }), undefined);
		claims.set(id, savedClaim);
		gw.isPaused = savedPaused;
		gw.sessionOwnerChat = savedOwnerChat;
		gw.biliConfig = savedBiliCfg;
	}
});

test('shared-session owner Bili DM produces byte-identical static rules and companion search channel as QQ', () => {
	const id = 'owner', agent = { id, session: { id } };
	const row = { id: 17, channel_id: 'private:12345', session_id: id, status: 'active' };
	const biliChannel = 'bili:998877';
	const signal = new AbortController().signal;
	const person = { canonical_id: 'master', display_name: '主人', qq_uin: '12345', bili_uid: '998877', relation_stage: 'close' };
	const qqSession = {
		channel: 'qq-private', channelId: row.channel_id, recallInboundId: 'qq-1', recallPayloadId: 'p-qq',
		speakers: [{ ownerId: 'user:master', userId: '12345', displayName: '主人', query: '早安', person }],
	};
	const biliSession = {
		channel: 'bili-private', channelId: biliChannel, recallInboundId: 'bili-1', recallPayloadId: 'p-bili',
		speakers: [{ ownerId: 'user:master', userId: '998877', displayName: '主人', query: '早安', person }],
	};
	let activeSession = qqSession;
	let activeClaim = {
		toolOrigin: 'qq-private', sourceKind: 'fish-soul/qq', human: true, audience: row.channel_id,
		replyOrigin: row.channel_id, bindingId: row.id, turn: 5,
	};
	const gw = {
		extensions: createExtensionRegistry(), masterQq: () => '12345', isOurSession: () => true, isSlimOwner: () => true,
		isMasterChannel: c => c === row.channel_id || c === biliChannel, chatForSession: () => row,
		db: { prepare: () => ({ get: () => row }) }, isPaused: () => false,
		qqConfig: () => ({ enabled: true }), biliConfig: () => ({ enabled: true, autoReply: true, masterUid: '998877' }),
		sessionOwnerChat: () => ({ channelId: row.channel_id }),
		replyChannelFor: (_agent, src) => src,
	};
	const turns = {
		audienceFor: () => activeClaim,
		recallFor: () => ({ session: activeSession, turn: activeClaim.turn }),
		desktopSession: () => undefined,
		roomSession: () => undefined,
		roomTurn: () => false,
		verifiedRoomSession: () => false,
		verifiedOwnerChannel: () => activeSession.channelId,
		promptSessionFor: () => activeSession,
	};
	const channelTools = createChannelTools(gw, turns);
	channelTools.ready();
	const prompt = createPromptContext({
		db: { prepare: () => ({ get: () => person }) },
		clock: { now: () => Date.now() },
		log: () => {},
		loadQuirkPacks: () => ({ entries: [], taboos: [] }),
		routing: createPromptRouting(gw), extensions: gw.extensions,
		life: { stateSnapshot: () => ({ clock: { virtualIsoLocal: '2026-12-26T17:00' } }) },
		worldBooks: [],
		search: { hasWebTools: () => true, webConfig: () => ({ enabled: true, provider: 'host' }), webToolName: () => 'web_search' },
		channels: { biliCfg: () => ({ enabled: true, masterUid: '998877' }) },
		turns,
		toolChannelFor: channelTools.view,
		getConfig: () => ({ behavior: { toolProgress: true }, tools: { companionSlim: true } }),
		persona: { name: '昭玥', anchor: '测试人格', postHistory: '保持自然' },
		journal: {}, storage: {}, diary: {}, routineTurns: { hint: () => '' }, retrievalCfg: () => ({}),
	});

	const arg = { agent, signal, turn: 5 };
	const qqRules = prompt.buildStaticRules(arg);
	const qqSearch = prompt.companionSearchChannel(arg);
	assert.equal(qqSearch, 'qq-private');

	activeSession = biliSession;
	activeClaim = {
		sourceKind: 'fish-soul/bili', toolOrigin:'bili-private', human: true, audience: biliChannel, replyOrigin: biliChannel,
		bindingId: row.id, turn: 5, biliReceipt: { turn: 5, bindingId: row.id, id: 'p-bili' },
	};
	const biliRules = prompt.buildStaticRules(arg);
	const biliSearch = prompt.companionSearchChannel(arg);
	assert.equal(biliSearch, 'qq-private');
	assert.equal(biliRules, qqRules);
});

test('仅当前人格名称可作为取消上一条房间提醒的称呼', t => {
	const db = new DatabaseSync(':memory:');
	t.after(() => db.close());
	let persona = '小岚';
	const ledger = new RoomReminderLedger(db, () => persona);
	ledger.write('session', 'first', 'schedule_create', 'saved', 'task');
	const denied = text => ledger.reason('session', { text, requestId:'second' }, 'schedule_delete', {id:'task'});
	assert.equal(denied('小岚，取消刚才那条提醒'), undefined);
	assert.ok(denied('不要取消刚才那条提醒'));
	persona = '新伙伴';
	assert.ok(denied('小岚，取消刚才那条提醒'));
	assert.equal(denied('新伙伴取消刚才那条提醒'), undefined);
	assert.ok(denied('新伙伴，不要取消刚才那条提醒'));
});

test('detached previews cannot authorize a call without a live DSH tool view', () => {
	const { agent, id, policy, request, call } = fixture();
	policy.ready();
	assert.ok(policy.visible('qq-private', 'recall', id));
	delete agent.ctx;
	request();
	assert.equal(policy.visible('qq-private', 'recall', id, agent), false);
	assert.ok(policy.guard(call()));
});
