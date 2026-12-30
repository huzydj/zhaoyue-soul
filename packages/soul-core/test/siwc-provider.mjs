import test from 'node:test';
import { signedWebHost } from './signed-web-fixture.mjs';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, readFile, stat, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createSiwcHealth } from '../lib/siwc-health.js';
import { QqTiming } from '../lib/qq-timing.js';
import { FishSubscription } from '../lib/siwc-provider.js';
import { SiwcAuth } from '../lib/siwc-runtime.js';
import { forwardMainCallback, mainForwardTarget } from '../lib/siwc-forward.js';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import * as gate from '../lib/siwc-gate.js';
import { installSiwcRouting, streamOwnerSummary } from '../lib/siwc-routing.js';
import { handleSettingsRoute } from '../lib/panel/routes/settings.js';
import { mountApiGate } from '../lib/routes.js';

import { hostAnchorUrl, importDshPackage } from '../../shared/hostdeps.mjs';
const host = hostAnchorUrl();
const load = name => importDshPackage(name);
const {Context} = await load('cordis');
const {default: Loader} = await load('cordis-plugin-loader');
const {credentialKey} = await load('dsh-credentials');
const {registerSiwc, canUseSiwc, markSiwcStep, siwcStatus, manageSiwc} = gate;
const {requestSessionId} = await import('../vendor/siwc/provider/session.js');
const provider = 'chatgpt-siwc';
const model = 'gpt-6.2-sol';
const effort = 'high';
const isolation = {credentials:'fish-siwc-local'};

async function fixture(t) {
	const dir = await mkdtemp(join(tmpdir(), 'fish-connection-'));
	t.after(() => rm(dir,{recursive:true,force:true}));
	const local = join(dir, 'chatgpt-siwc-local', '.credentials.yaml');
	const root = new Context();
	t.after(() => root.fiber.dispose());
	await root.plugin(Loader, {baseUrl:host.href});
	const name = '@deepseek-ai/dsh-credentials-local';
	await root.loader.create({name,id:'normal',config:{path:join(dir,'main.yaml')}});
	await root.loader.create({name,id:'separate',config:{path:local},isolate:{...isolation}});
	await root.loader.await();
	const credentials = root.loader.resolve('separate').ctx.get('credentials');
	assert.notEqual(root.credentials.spec.filename, local);
	assert.equal(credentials.spec.filename, local);
	return {root,dir,local,ctx:{profileContext:{dir},credentials}};
}

// Exercise the precise metadata lookup DSH uses before deciding whether to
// compact, with the local credential store and no inference or network.
async function pressureService(t, { refresh, fetch }) {
	const { ctx, root } = await fixture(t);
	await root.plugin((await load('dsh-llm')).default, {});
	const service = new FishSubscription(ctx, { auth: { refresh }, fetch, websocket: false });
	t.after(() => service.dispose());
	await service.store.connect({
		issuer:'https://auth.openai.com', issuedClientId:'fixture', subject:'fixture', hostId:'fixture',
		idToken:'synthetic', schemaVersion:1, accessToken:'initial', refreshToken:'synthetic',
		grantedScopes:['chatgpt.tokens.use.direct'], receivedAt:Date.now(), expiresAt:Date.now()+3600_000,
	});
	await service.init();
	service.enabled = true;
	root.llm.registerAdapter([provider], service.adapter);
	const lookup = (signal, trace) => {
		trace.bind(signal);
		trace.mark('pressure');
		return root.llm.resolveModelInfo(provider, model, signal).finally(() => trace.mark('pressureEnd'));
	};
	return { service, lookup };
}

const directory = context_window => Response.json({ models: [
	{ visibility:'list', slug:model, display_name:'synthetic', context_window },
] });

test('fresh SIWC directory warms a due rotation during QQ batching and still rechecks at pressure and admission', async t => {
	let rotations = 0, fetches = 0, capacity = 128000;
	const { service, lookup } = await pressureService(t, {
		async refresh(previous) {
			rotations++;
			return { ...previous, accessToken:'rotated', expiresAt:Date.now()+3600_000 };
		},
		async fetch(url) {
			assert.ok(url.endsWith('/models'));
			fetches++;
			return directory(capacity);
		},
	});
	assert.equal(await service.refresh(), true);
	await service.store.update(state => { state.credential.expiresAt = Date.now()+40_000; });
	const checks = t.mock.method(service, 'connectionFor').mock;
	service.warmCatalog();
	assert.equal(checks.callCount(), 1);
	await checks.calls[0].result;
	assert.equal(rotations, 1);
	const signal = new AbortController().signal, trace = new QqTiming(performance.now(), 1);
	assert.equal((await lookup(signal, trace)).context.contextWindow, capacity);
	assert.equal(await service.ready(signal, trace, { model }), true);
	assert.deepEqual([checks.callCount(), rotations, fetches], [3, 1, 1]);
	assert.equal(gate.consumeSiwcStep(service, { signal }), false);
	assert.ok(trace.values.pressureConnectionEnd >= trace.values.pressureConnection);
	assert.equal(trace.values.pressureCatalog, undefined);
	capacity = 32000;
	assert.equal(await service.refresh(), true);
	assert.equal((await lookup(new AbortController().signal, new QqTiming(performance.now(), 1))).context.contextWindow, capacity);
	assert.equal(fetches, 2);
});

for (const source of ['startup', 'batch', 'expired', 'revoked']) {
	test('SIWC pressure shares a catalog refresh and respects cancellation, case=' + source, async t => {
		const release = Promise.withResolvers(), started = Promise.withResolvers();
		let fetches = 0;
		const { service, lookup } = await pressureService(t, {
			async fetch(url, { signal }) {
				assert.ok(url.endsWith('/models'));
				fetches++;
				if (source === 'expired' && fetches === 1) return directory(128000);
				started.resolve();
				await release.promise;
				signal.throwIfAborted();
				return directory(64000);
			},
		});
		if (source === 'expired') {
			assert.equal(await service.refresh(), true);
			service.catalogUntil = 0;
		}
		const refresh = source === 'startup' ? service.refresh() : service.warmCatalog();
		await started.promise;
		const joined = Promise.withResolvers();
		const original = service.adapter.catalog.bind(service.adapter);
		t.mock.method(service.adapter, 'catalog', (...args) => {
			joined.resolve();
			return original(...args);
		});
		const trace = new QqTiming(performance.now(), 1), controller = new AbortController();
		const pending = lookup(controller.signal, trace);
		await joined.promise;
		if (source !== 'expired') {
			if (source === 'revoked') service.reset();
			else controller.abort();
			await assert.rejects(pending, { name:'AbortError' });
		}
		release.resolve();
		if (source === 'expired') assert.equal((await pending).context.contextWindow, 64000);
		assert.ok(trace.values.pressureCatalogEnd >= trace.values.pressureCatalog);
		await refresh;
		if (source === 'revoked') {
			assert.equal(await service.ready(), false);
			assert.equal(fetches, 1);
			return;
		}
		assert.equal(await service.ready(), true);
		assert.equal((await lookup(new AbortController().signal, new QqTiming(performance.now(), 1))).context.contextWindow, 64000);
		assert.equal(fetches, source === 'expired' ? 2 : 1);
	});
}

test('only structured context errors on eligible responses enter overflow recovery without cooldown', async () => {
	const { providerError } = await import('../vendor/siwc/provider/errors.js');
	for (const code of ['context_length_exceeded', 'context_window_exceeded']) {
		const error = providerError({ error: { code } }, new Response('', { status: 400 }));
		assert.equal(error.code, 'CONTEXT_WINDOW_EXCEEDED');
		const monitor = { cooldownUntil: 0 };
		FishSubscription.prototype.failure.call(monitor, error);
		assert.equal(monitor.cooldownUntil, 0);
		assert.equal(providerError({ code }, undefined, { status: 403 }).code, 'SIWC_PROVIDER_ERROR');
		assert.equal(providerError({ code }, undefined, { status: 401 }).code, 'AUTH');
		assert.equal(providerError({ code: 'bad_request', message: code }).code, 'SIWC_PROVIDER_ERROR');
	}
});

test('SSE 200 handshake preserves a later structured overflow and rejects conflicting error statuses', async () => {
	const { parseStream } = await import('../vendor/siwc/provider/stream.js');
	const code = 'context_length_exceeded';
	for (const [status, expected] of [[undefined,'CONTEXT_WINDOW_EXCEEDED'],[413,'CONTEXT_WINDOW_EXCEEDED'],
		[401,'AUTH'],[403,'SIWC_PROVIDER_ERROR'],[429,'SIWC_PROVIDER_ERROR']]) {
		const event = { type:'response.failed', response:{ status:'failed', error:{code, status} } };
		const stream = parseStream(new Response('data: '+JSON.stringify(event)+'\n\n'),new Map(),{},new AbortController().signal);
		await assert.rejects(stream.next(), err=>err.code===expected);
	}
});

test('Cordis loads the private SIWC adapter and does not share host secrets', async t=>{
	const {root,dir,local}=await fixture(t);
	const adapters=new Map();
	root.provide('llm',{ registerAdapter(keys,adapter){ adapters.set(keys[0],adapter); } });
	root.provide('profileContext',{dir});
	root.provide('sessions',{});
	root.provide('attachments',{});
	assert.throws(()=>new FishSubscription({profileContext:{dir},credentials:root.credentials}),/独立/);
	await root.loader.create({id:'fish-siwc',name:fileURLToPath(new URL('../lib/siwc-provider.js',import.meta.url)),isolate:{...isolation}});
	await root.loader.await();
	assert.equal(siwcStatus().available,true);
	assert.equal(siwcStatus().connected,false);
	assert.deepEqual(await adapters.get(provider).listModels(provider),[]);
	// No authentication or calls to the model from discovery.
	await assert.rejects(stat(local),{code:'ENOENT'});
	root.loader.remove('separate');
	await root.loader.await();
	assert.equal(siwcStatus().available,false);
});

test('only a confirmed current login and single authorized owner step can infer', async t=>{
	const {root,dir,local,ctx}=await fixture(t);
	let complete, finish, inference=0, directory=0, quota=false;
	const alternate = {model:'fixture-model',reasoningEffort:'medium'};
	const entries = [
		{visibility:'list',slug:model,display_name:'synthetic',supported_reasoning_levels:[effort,'medium']},
		{visibility:'list',slug:alternate.model,display_name:'synthetic',supported_reasoning_levels:['medium']},
		{visibility:'list',slug:'fixture-plain',display_name:'synthetic'},
		{visibility:'hidden',slug:'hidden',display_name:'synthetic'},
		{visibility:'list',slug:'unsafe\nidentifier',display_name:'synthetic'},
		{visibility:'list',slug:'bad-effort',display_name:'synthetic',supported_reasoning_levels:['bad\nvalue']},
	];
	let catalog=entries;
	const auth = {
		async beginSignIn({hostId,registration}) {
			assert.match(hostId,/^urn:uuid:/);
			assert.equal(registration?.idToken,undefined);
			const completion=new Promise(resolve=>{complete=()=>resolve({
				issuer:'https://auth.openai.com',issuedClientId:'test-client',subject:'test-owner',hostId,
				idToken:'synthetic',schemaVersion:1,accessToken:'synthetic',refreshToken:'synthetic',
				grantedScopes:['chatgpt.tokens.use.direct'],receivedAt:Date.now(),expiresAt:Date.now()+3600000
			})});
			finish=completion;
			return {completion,cancel(){},authorizationUrl:'https://auth.openai.com/api/accounts/authorize?redirect_uri=http://127.0.0.1:12345/auth/callback'};
		},
		async revoke(){ }
	};
	const fetch = async (url,init)=>{
		if (url==='https://api.openai.com/v1/models') {
			directory++;
			return Response.json({models:catalog});
		}
		assert.equal(url,'https://api.openai.com/v1/responses');
		const body=JSON.parse(init.body);
		assert.equal(body.stream,true);
		assert.equal(body.store,false);
		assert.ok((body.model===model && body.reasoning.effort===effort) ||
			(body.model===alternate.model && body.reasoning.effort===alternate.reasoningEffort));
		assert.equal(body.max_output_tokens,undefined);
		inference++;
		const event=quota ? {type:'response.failed',response:{error:{code:'subscription_sharing_usage_limit_exceeded'}}} :
			{type:'response.completed',response:{id:'resp_test',status:'completed',output:[{type:'message',role:'assistant',content:[{type:'output_text',text:'ok'}]}]}};
		return new Response('data: '+JSON.stringify(event)+'\n\n');
	};
	const alerts=[];
	const start=async()=>{
		const service=new FishSubscription(ctx,{auth,fetch,websocket:false,notifyLimit:async at=>{alerts.push(at); return 'sent';}});
		await service.init();
		const remove=registerSiwc(service);
		t.after(()=>{remove();service.dispose()});
		return {service,remove};
	};
	const {service,remove}=await start();
	const opts={provider,model,reasoningEffort:effort,channel:'room',sessionId:'test',signal:new AbortController().signal,
		messages:[{role:'user',content:[{type:'text',text:'test'}]}]};
	const login=await manageSiwc('login',{});
	assert.equal(login.port,12345);
	assert.equal(new URL(login.authorizationUrl).searchParams.get('agent_name_hint'),'Zhaoyue Soul');
	assert(siwcStatus().pending);
	complete();await finish;await service.operations;
	const status=siwcStatus();
	assert(status.connected && status.modelReady && !status.enabled);
	assert.deepEqual(status.catalog, [
		{id:model,reasoningEfforts:[effort,'medium']},
		{id:alternate.model,reasoningEfforts:['medium']},
		{id:'fixture-plain',reasoningEfforts:[]},
	]);
	assert.equal(await canUseSiwc(opts),false);
	assert.equal(await root.credentials.readRecord(credentialKey('chatgpt-siwc','host')),undefined);
	assert.equal((await stat(local)).mode & 0o777,0o600);
	assert.equal((await stat(join(dir,'chatgpt-siwc-local'))).mode & 0o777,0o700);
	assert(!JSON.stringify(status).includes('synthetic'));
	assert(!(await manageSiwc('enable',{confirmedPercent:20})).ok);
	const confirm={confirmedPercent:20,confirmationId:status.confirmationId};
	assert(!(await manageSiwc('enable',{...confirm,confirmedPercent:100})).ok);
	assert((await manageSiwc('enable',confirm)).ok);
	assert(!(await manageSiwc('enable',confirm)).ok);
	assert.equal(await canUseSiwc({...opts,channel:'unknown'}),false);
	assert.equal(await canUseSiwc(opts),true);
	for(const change of [alternate,{reasoningEffort:'medium'},{model:'fixture-plain',reasoningEffort:undefined}])
		assert.equal(await canUseSiwc({...opts,...change}),true);
	for(const change of [{model:'hidden'},{model:alternate.model},{reasoningEffort:undefined},{reasoningEffort:'low'},
		{model:'fixture-plain'},{model:'missing'}])
		assert.equal(await canUseSiwc({...opts,...change}),false);
	assert.equal(inference,0);
	assert.equal(directory,2);
	const confirmationId=siwcStatus().confirmationId;
	for (const selection of [undefined,{}, {model:'hidden'}, {model}, {...alternate,reasoningEffort:'high'},
		{...alternate,provider:'untrusted'}, {model:'fixture-plain',reasoningEffort:null}])
		assert(!(await manageSiwc('select',{confirmationId,selection})).ok);
	assert.equal(siwcStatus().preference,null);
	let selectionReply;
	await handleSettingsRoute({method:'POST',path:'/siwc/select',deps:{},req:{headers:{'content-type':'application/json'}},
		sameOrigin:()=>true,readBody:async()=>JSON.stringify({confirmationId,selection:alternate}),
		send:(status,result)=>{assert.equal(status,200);selectionReply=result}});
	assert(selectionReply.ok);
	assert.deepEqual(selectionReply.siwc.preference,alternate);
	const selectedAt = selectionReply.siwc.observation.since;
	assert.ok(selectedAt > 0);
	assert(!(await manageSiwc('select',{confirmationId,selection:null})).ok);
	assert.equal(directory,2);
	remove();service.dispose();
	// Simulate a host restart using the same isolated credential store. No
	// explicit panel refresh or user prompt should be needed to see the catalog.
	t.mock.method(globalThis,'fetch',fetch);
	root.provide('llm',{registerAdapter(){}});
	root.provide('profileContext',{dir});
	root.provide('sessions',{});
	root.provide('attachments',{});
	await root.loader.create({id:'restored-provider',name:fileURLToPath(new URL('../lib/siwc-provider.js',import.meta.url)),isolate:{...isolation}});
	await root.loader.await();
	for(let i=0;i<100&&!siwcStatus().modelReady;i++) await sleep(10);
	assert(siwcStatus().enabled && siwcStatus().modelReady);
	assert.deepEqual(siwcStatus().preference,alternate);
	assert.equal(directory,3);
	assert.equal(inference,0);
	root.loader.remove('restored-provider');
	await root.loader.await();
	const {service: restored}=await start();
	assert.deepEqual(siwcStatus().preference,alternate);
	assert.deepEqual(siwcStatus().observation,{since:selectedAt});
	await t.test('a model selection survives pause and a fresh login without carrying over consent', async () => {
		const key = credentialKey('chatgpt-siwc','fish-soul-confirmation');
		const enable = () => manageSiwc('enable',{confirmedPercent:20,confirmationId:siwcStatus().confirmationId});
		const old = siwcStatus().confirmationId;
		assert((await manageSiwc('pause')).ok);
		assert.deepEqual((await ctx.credentials.readRecord(key))?.payload,{preference:alternate});
		const paused = new FishSubscription(ctx,{auth,fetch,websocket:false});
		try {
			await paused.init();
			assert.deepEqual(paused.status().preference,alternate);
			assert(!paused.enabled && !paused.confirmedBefore && !paused.observation);
		} finally { paused.dispose(); }
		assert(!(await manageSiwc('enable',{confirmedPercent:20,confirmationId:old})).ok);
		assert((await enable()).ok);
		assert.deepEqual(siwcStatus().preference,alternate);
		assert((await manageSiwc('logout')).ok);
		assert.deepEqual((await ctx.credentials.readRecord(key))?.payload,{preference:alternate});
		assert(!(await readFile(local,'utf8')).includes('synthetic'));
		catalog=entries.slice(0,1);
		assert((await manageSiwc('login')).ok);
		complete(); await finish; await restored.operations;
		assert(siwcStatus().connected && !siwcStatus().enabled && !siwcStatus().confirmedBefore);
		assert(!await canUseSiwc(opts));
		assert.deepEqual(siwcStatus().preference,alternate);
		assert((await enable()).ok);
		assert.deepEqual(gate.siwcChoice(opts,'qq',{}),alternate);
		assert(!await canUseSiwc({...opts,...alternate}));
		assert.deepEqual((await ctx.credentials.readRecord(key)).payload.preference,alternate);
		catalog=[entries[0],{...entries[1],supported_reasoning_levels:['low']}];
		assert((await manageSiwc('refresh')).ok);
		assert.deepEqual(gate.siwcChoice(opts,'qq',{}),alternate);
		assert(!await canUseSiwc({...opts,...alternate}));
		catalog=entries;
		assert((await manageSiwc('refresh')).ok);
		assert(await canUseSiwc({...opts,...alternate}));
		assert.equal(inference,0);
	});
	await t.test('a plain model needs no effort and explicitly clearing it survives restart', async () => {
		const select = selection=>manageSiwc('select',{confirmationId:siwcStatus().confirmationId,selection});
		const reboot = async () => {
			const fresh = new FishSubscription(ctx,{auth,fetch,websocket:false});
			try { await fresh.init(); return fresh.status(); }
			finally { fresh.dispose(); }
		};
		const plain = {model:'fixture-plain'};
		assert((await select(plain)).ok);
		assert((await manageSiwc('pause')).ok);
		assert.deepEqual((await reboot()).preference,plain);
		assert((await manageSiwc('enable',{confirmedPercent:20,confirmationId:siwcStatus().confirmationId})).ok);
		assert.deepEqual(gate.siwcChoice(opts,'qq',{}),plain);
		assert((await select(null)).ok);
		const cleared = await reboot();
		assert(cleared.enabled && cleared.preference===null);
		assert.deepEqual(gate.siwcChoice(opts,'qq',{}),{model,reasoningEffort:effort});
		assert((await select(alternate)).ok);
	});
	markSiwcStep({...opts,...alternate});
	assert((await manageSiwc('select',{confirmationId:siwcStatus().confirmationId,selection:null})).ok);
	assert.equal(siwcStatus().preference,null);
	await assert.rejects(restored.adapter.stream({...opts,...alternate}).next(),{code:'SIWC_GATE_CLOSED'});
	assert(await canUseSiwc(opts));
	const run=async request=>{
		const chunks=[];
		const call=await restored.adapter.prepareCall(provider,request.model);
		for await(const chunk of call.stream(request))chunks.push(chunk);
		return chunks;
	};
	await assert.rejects(run(opts),{code:'SIWC_GATE_CLOSED'});
	markSiwcStep(opts);
	await assert.rejects(run({...opts,purpose:'title'}),{code:'SIWC_GATE_CLOSED'});
	markSiwcStep(opts);
	await assert.rejects(run({...opts,sessionId:'other'}),{code:'SIWC_GATE_CLOSED'});
	assert.equal(inference,0);
	const other={...opts,...alternate};
	markSiwcStep(opts);
	await assert.rejects(run(other),{code:'SIWC_GATE_CLOSED'});
	markSiwcStep(other);
	assert.equal((await run(other)).at(-1).reason.kind,'stop');
	markSiwcStep(other);
	const prepared=await restored.adapter.prepareCall(provider,other.model);
	catalog=entries.slice(0,1);
	assert((await manageSiwc('refresh')).ok);
	assert.equal(await canUseSiwc(other),false);
	await assert.rejects(prepared.stream(other).next(),{code:'SIWC_GATE_CLOSED'});
	assert.equal(inference,1);
	assert(siwcStatus().enabled);
	markSiwcStep(opts);
	assert.equal((await run(opts)).at(-1).reason.kind,'stop');
	await assert.rejects(run(opts),{code:'SIWC_GATE_CLOSED'});
	quota=true;
	markSiwcStep(opts);
	await assert.rejects(run(opts),{code:'QUOTA'});
	assert(!await canUseSiwc(opts));
	assert.equal(inference,3);
	restored.failure({code:'QUOTA'}); // DSH retry hook sees the same adapter error.
	await restored.noticeJob;
	const first=siwcStatus().observation.firstLimitAt;
	assert.ok(first >= selectedAt);
	assert.deepEqual(alerts,[first]);
	assert.equal(siwcStatus().observation.notice,'sent');
	const again=new FishSubscription(ctx,{auth,fetch,websocket:false,notifyLimit:async at=>{alerts.push(at);return 'muted';}});
	t.after(()=>again.dispose());
	await again.init();
	assert.deepEqual(again.status().observation,siwcStatus().observation);
	assert.equal(again.cooldownUntil,first+3600_000);
	const now=t.mock.method(Date,'now',()=>first+3600_100);
	again.failure({providerCode:'subscription_sharing_usage_limit_exceeded'});
	await again.noticeJob;
	assert.deepEqual(alerts,[first]);
	again.success(); // A response already in flight cannot rearm the alarm.
	assert.ok(again.status().observation.blockedAt);
	now.mock.mockImplementation(()=>first+7200_200);
	again.success();
	await again.operations;
	assert.equal(again.status().observation.blockedAt,undefined);
	again.failure({providerCode:'subscription_sharing_usage_unavailable'});
	assert.equal(again.cooldownUntil,Date.now()+300_000);
	assert.match(again.status().error,/暂时无法核对/);
	assert.equal(again.status().observation.lastLimitAt,first+3600_100);
	assert.deepEqual(alerts,[first]);
	now.mock.mockImplementation(()=>first+7500_300);
	again.failure({code:'QUOTA'});
	await again.noticeJob;
	assert.deepEqual(alerts,[first,Date.now()]);
	assert.equal(again.status().observation.firstLimitAt,first);
	assert.equal(again.status().observation.notice,'muted');
	now.mock.restore();
	assert((await manageSiwc('pause')).ok);
	assert(!siwcStatus().enabled);
	assert.equal(siwcStatus().observation,null);
	assert.equal((await ctx.credentials.readRecord(credentialKey('chatgpt-siwc','fish-soul-confirmation')))?.payload?.preference ?? null,null);
	assert(!(await manageSiwc('select',{confirmationId:siwcStatus().confirmationId,selection:alternate})).ok);
	assert.deepEqual(siwcStatus().catalog,[]);
	assert((await manageSiwc('logout')).ok);
	assert(!siwcStatus().connected);
	assert(!(await readFile(local,'utf8')).includes('synthetic'));
});

test('owner summaries use a one-shot grant in a separate SIWC lane, only while the binding and choice are live', async t=>{
	const {root,dir,ctx}=await fixture(t);
	const {LlmRuntime}=await load('dsh-llm');
	await root.plugin(LlmRuntime,{});
	const choice={model:'gpt-6.3-astra',reasoningEffort:'medium'};
	const row={id:3,session_id:'test-owner',channel_id:'private:123',status:'active'};
	const agent={id:row.session_id,session:{id:row.session_id,header:{}},ctx:root};
	const state={route:'siwc',valid:true,enabled:true};
	const gateway={
		db:{prepare:()=>({get:()=>row})}, masterQq:()=>'123', chatForSession:()=>row,
		isMasterChannel:channel=>channel===row.channel_id, isOurSession:id=>id===agent.id,
		getConfig:()=>({ownerBrain:{route:state.route}}), isPaused:()=>state.paused,
		qqConfig:()=>({enabled:state.enabled}), chatModelFor:()=>({provider:'openai',model})
	};
	const calls=[];
	const service=new FishSubscription(ctx,{websocket:false,fetch:async(url,init)=>{
		if (url.endsWith('/models')) return Response.json({models:[{
			visibility:'list',slug:choice.model,display_name:'synthetic',supported_reasoning_levels:['medium']
		}]});
		assert.equal(url,'https://api.openai.com/v1/responses');
		calls.push({body:JSON.parse(init.body),lane:init.headers['session-id']});
		state.onSend?.();
		const response={id:'resp_summary',status:'completed',output:[
			{type:'message',role:'assistant',content:[{type:'output_text',text:'合成摘要'}]}
		]};
		return new Response('data: '+JSON.stringify({type:'response.completed',response})+'\n\n');
	}});
	service.connection='synthetic';
	service.store.connection=async()=>({id:service.connection,accessToken:'synthetic'});
	service.connected=service.enabled=true;
	service.preference=choice;
	t.after(()=>service.dispose());
	t.after(registerSiwc(service));
	await root.plugin({name:'test-summary',inject:['llm'],apply(scope){
		scope.llm.registerAdapter([provider],service.adapter);
		installSiwcRouting(scope,{gateway},gate);
		scope.on('llm/stream',(_,next)=>state.wrap ? state.wrap(next) : next(),{global:true});
	}});
	const options={provider,...choice,sessionId:agent.id,purpose:'compaction',maxTokens:8192,
		temperature:1,stop:['end'],signal:new AbortController().signal,
		messages:[{role:'user',content:[{type:'text',text:'合成输入'}]}],
		tools:[{name:'recall',description:'模拟工具',parameters:{type:'object',properties:{}}}]};
	const invoke=async(change={})=>(await Array.fromAsync(streamOwnerSummary({
		gateway,agent,options:{...options,...change},validate:()=>state.valid
	}))).at(-1).reason;
	const event=type=>root.emit('session/event',agent.session,{type:'compaction/'+type,data:{compactionId:'fixture'}});
	const run=async change=>{
		event('start');
		try { return await invoke(change); }
		finally { event('end'); }
	};
	const direct=async request=>(await Array.fromAsync(root.llm.stream(request))).at(-1).reason;
	const denied=async request=>assert.equal((await run(request)).failure.code,'SIWC_DENIED');
	assert.equal((await direct(options)).failure.code,'SIWC_DENIED');
	assert.equal((await invoke()).failure.code,'SIWC_DENIED');
	event('start');
	event('end');
	assert.equal((await invoke()).failure.code,'SIWC_DENIED');
	for (const change of [{purpose:'title'},{provider:'openai'},{sessionId:'old'},
		{reasoningEffort:'high'},{model},{signal:AbortSignal.abort()}]) await denied(change);
	for (const change of [{route:'acp'},{route:'api'},{enabled:false},{paused:true},{valid:false}]) {
		Object.assign(state,change);
		await denied();
		Object.assign(state,{route:'siwc',enabled:true,paused:false,valid:true});
	}
	agent.session.header.parentSession='parent';
	await denied();
	delete agent.session.header.parentSession;
	service.enabled=false;
	assert.equal((await run()).failure.code,'SIWC_GATE_CLOSED');
	service.enabled=true;
	assert.equal(calls.length,0);
	let observed;
	const prepare=service.adapter.prepareCall.bind(service.adapter);
	t.mock.method(service.adapter,'prepareCall',async(...args)=>{
		const call=await prepare(...args);
		return {...call,stream(request){ observed=request; state.beforeDispatch?.(); return call.stream(request); }};
	});
	const authorize=service.adapter.dependencies.authorize;
	t.mock.method(service.adapter.dependencies,'authorize',async(...args)=>{
		await authorize(...args);
		state.afterAuthorization?.();
	});
	const foreground={...options,purpose:undefined};
	markSiwcStep(foreground);
	event('start');
	assert.equal((await invoke()).kind,'stop');
	assert.equal((await invoke()).failure.code,'SIWC_DENIED');
	event('end');
	assert.equal(gate.consumeSiwcStep(service,foreground),true);
	assert.equal(calls.length,1);
	assert.notEqual(observed.signal,options.signal);
	assert.equal(observed.signal.aborted,false);
	assert.equal(observed.purpose,'compaction');
	const {body,lane}=calls[0];
	assert.equal(body.model,choice.model);
	assert.equal(body.reasoning.effort,choice.reasoningEffort);
	assert.match(JSON.stringify(body.tools),/recall/);
	assert.equal(body.max_output_tokens,undefined);
	assert.equal(body.temperature,undefined);
	assert.equal(body.stop,undefined);
	assert.equal(lane,requestSessionId(dir,service.connection,options));
	assert.notEqual(lane,requestSessionId(dir,service.connection,{...options,purpose:undefined}));
	assert.equal((await direct(observed)).failure.code,'SIWC_DENIED');
	await assert.rejects(service.adapter.stream(observed).next(),{code:'SIWC_GATE_CLOSED'});
	markSiwcStep(options);
	await assert.rejects(service.adapter.stream(options).next(),{code:'SIWC_GATE_CLOSED'});
	state.beforeDispatch=()=>{ row.id++; };
	await denied();
	state.beforeDispatch=()=>{ service.generation++; };
	await denied();
	state.beforeDispatch=()=>{ service.preference={...choice}; };
	await denied();
	state.beforeDispatch=()=>{ event('end'); };
	await denied();
	assert.equal(calls.length,1);
	state.beforeDispatch=null;
	state.afterAuthorization=()=>event('end');
	await denied();
	assert.equal(observed.signal.aborted,true);
	assert.equal(options.signal.aborted,false);
	assert.equal(calls.length,1);
	state.afterAuthorization=null;
	state.onSend=()=>{ state.valid=false; };
	await denied();
	assert.equal(calls.length,2);
	state.valid=true;
	state.onSend=null;
	const failure={code:'QUOTA',message:'synthetic'};
	for (const mode of ['finish','throw','late-throw','late-end']) {
		state.wrap=async function*(next){
			for await (const chunk of next()) {
				if (chunk.type!=='finish') { yield chunk; continue; }
				if (mode==='finish') return yield {type:'finish',reason:{kind:'error',failure}};
				if (mode.startsWith('late-')) yield chunk;
				if (mode==='late-end') return event('end');
				throw Object.assign(new Error(failure.message),failure);
			}
		};
		assert.equal((await run()).failure.code,mode==='late-end'?'SIWC_DENIED':'SIWC_COMPACTION_PARTIAL',mode);
	}
});

test('main PC login is opt-in and does not publish the configured SSH target', async t => {
	const {ctx} = await fixture(t);
	const previous = process.env.FISH_SIWC_FORWARD_HOST;
	t.after(() => {
		if (previous === undefined) delete process.env.FISH_SIWC_FORWARD_HOST;
		else process.env.FISH_SIWC_FORWARD_HOST = previous;
	});
	let attempts = 0;
	const service = new FishSubscription(ctx, { auth: { beginSignIn() { attempts++; } } });
	t.after(() => service.dispose());
	for (const value of ['', '-option@example.invalid', 'user@host with spaces']) {
		process.env.FISH_SIWC_FORWARD_HOST = value;
		assert.equal(service.status().mainForwardConfigured, false);
		assert.match((await service.manage('login', {target:'main'})).error, /未配置/);
	}
	assert.equal(attempts, 0);
	process.env.FISH_SIWC_FORWARD_HOST = '  person@synthetic-workstation  ';
	assert.equal(mainForwardTarget(), 'person@synthetic-workstation');
	assert.equal(service.status().mainForwardConfigured, true);
	assert.doesNotMatch(JSON.stringify(service.status()), /synthetic-workstation/);
});

test('main PC forwarding is bound to the trusted listener and requires an explicit, successful check', async t=>{
	const {ctx}=await fixture(t);
	let child, attempts=0, cancelled=0, stopped=0;
	const launch=(file,args)=>{
		attempts++;
		assert.equal(file,'/usr/bin/ssh');
		assert.equal(args.at(-2),'user@example-workstation');
		assert.equal(args[args.indexOf('-R')+1],'127.0.0.1:45678:127.0.0.1:45678');
		assert(!args.join(' ').includes('sample-login-state'));
		child=Object.assign(new EventEmitter(),{stdout:new PassThrough(),exitCode:null,signalCode:null,kill(){stopped++}});
		const launched=child;
		setImmediate(()=>{
			if(attempts===1) launched.emit('exit',1);
			else launched.stdout.write('FISH_CALLBACK_READY\r\n');
		});
		return child;
	};
	const forward=(port,signal,lost)=>forwardMainCallback(port,signal,lost,launch,'user@example-workstation');
	const auth={async beginSignIn(){
		const {promise:completion,reject}=Promise.withResolvers();
		return {authorizationUrl:'https://auth.openai.com/api/accounts/authorize?state=sample-login-state&redirect_uri=http://127.0.0.1:45678/auth/callback',
			completion,cancel(){cancelled++;reject(new Error('cancel'))}};
	}};
	const service=new FishSubscription(ctx,{auth,forward});
	t.after(()=>service.dispose());
	assert.equal((await service.manage('login',{target:'other-host'})).ok,false);
	assert.equal(attempts,0);
	const request={target:'main',port:9999,host:'untrusted.invalid'};
	const failed=await service.manage('login',request);
	assert(!failed.ok && !failed.authorizationUrl && !service.status().pending);
	assert.equal(cancelled,1);
	const success=await service.manage('login',request);
	assert(success.ok && success.forwarded && success.siwc.pending);
	child.emit('exit',255);
	assert(!service.status().pending);
	assert.match(service.status().error,/转发已断开/);
	assert.equal(cancelled,2);
	assert((await service.manage('login',request)).forwarded);
	await service.manage('cancel');
	assert.equal(cancelled,3);
	assert.equal(stopped,3);
	assert(!(await service.manage('login')).forwarded);
	assert.equal(attempts,3);
});

// Explicit, operator-only live transport check. No OpenAI request, account,
// browser, or real profile is involved. The listener uses a synthetic grant.
test('main PC forwards a simulated browser round trip and closes on completion', {
	skip:process.env.FISH_SIWC_TEST_MAIN!=='1',timeout:30000
},async t=>{
	const {ctx}=await fixture(t);
	const auth=new SiwcAuth(()=>{throw Error('offline')});
	auth.complete=async()=>({grantedScopes:[]});
	const service=new FishSubscription(ctx,{auth});
	t.after(()=>service.dispose());
	const login=await service.manage('login',{target:'main'});
	assert.equal(login.ok,true,login.error);
	assert(login.forwarded);
	const port=login.port;
	const state=new URL(login.authorizationUrl).searchParams.get('state');
	assert(/^[a-zA-Z0-9_-]+$/.test(state));
	const windows=async command=>{
		const result=await promisify(execFile)('/usr/bin/ssh',['-T','-o','BatchMode=yes','-o','ConnectTimeout=5',mainForwardTarget(),command],{timeout:8000});
		return result.stdout.trim();
	};
	const reply=await windows(`curl.exe --disable --noproxy "*" --max-time 4 --silent --write-out "%{http_code}" "http://127.0.0.1:${port}/auth/callback?state=${state}&code=synthetic"`);
	assert.match(reply,/ChatGPT is connected.*200$/);
	await service.operations;
	assert(!service.status().pending && !service.status().connected);
	await sleep(1600);
	assert.equal(await windows(`@([System.Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners() | Where-Object { $_.Port -eq ${port} }).Count`),'0');
	await assert.rejects(fetch('http://127.0.0.1:'+port+'/'));
});

test('temporary loopback sign-in validates state and closes on cancel', {skip: !process.env.FISH_SIWC_TEST_LOOPBACK}, async t=>{
	const {ctx}=await fixture(t);
	const service=new FishSubscription(ctx);
	const remove=registerSiwc(service);
	t.after(()=>{remove();service.dispose()});
	const login=await manageSiwc('login');
	assert.equal(login.ok,true);
	const url=new URL(login.authorizationUrl);
	assert.equal(url.origin,'https://auth.openai.com');
	assert.equal(url.searchParams.get('code_challenge_method'),'S256');
	assert(url.searchParams.get('scope').split(' ').includes('chatgpt.tokens.use.direct'));
	assert(!url.searchParams.has('id_token_hint') && !url.searchParams.has('login_hint'));
	const callback=url.searchParams.get('redirect_uri');
	assert.equal(callback,'http://127.0.0.1:'+login.port+'/auth/callback');
	const invalid=await fetch(callback+'?state=invalid&code=invalid');
	assert.equal(invalid.status,400);
	await invalid.text();
	assert(siwcStatus().pending);
	assert((await manageSiwc('cancel')).ok);
	assert(!siwcStatus().pending && !siwcStatus().connected);
	await assert.rejects(fetch(callback));
});

test('all panel requests require live DSH admission even during startup',async()=>{
	let handler, connection, calls=0;
	const gate=mountApiGate({effect:fn=>fn(),webServer:{register:r=>{handler=r.handler}},
		get:key=>key==='connection'?connection:undefined});
	const visit=async(path,method='GET')=>{
		let status;
		await handler({url:'/api/plugins/fish-soul/'+path,method,headers:{}},
			{writeHead:code=>{status=code},end(){}});
		return status;
	};
	assert.equal(await visit('siwc/status'),503);
	connection={admit:()=>({rejection:401})};
	assert.equal(await visit('siwc/status'),401);
	gate.ready((req,res)=>{calls++;res.writeHead(200);res.end()});
	assert.equal(await visit('siwc/login','POST'),401);
	assert.equal(await visit('behavior/state'),401);
	connection={admit:()=>({rejection:403})};
	assert.equal(await visit('siwc/enable','POST'),403);
	assert.equal(calls,0);
	connection={admit:()=>({peer:{principal:{kind:'guest'}}})};
	assert.equal(await visit('sessions/bind-owner','POST'),403);
	assert.equal(await visit('sessions/owner-anchor'),403);
	connection={admit:()=>({peer:{principal:{kind:'owner'}}})};
	assert.equal(await visit('siwc/status'),200);
	assert.equal(calls,1);
});

test('a signed session on an isolated DSH host can reach the panel',async t=>{
	const {root,dir}=await fixture(t);
	const {host,cookie,handler}=await signedWebHost(root,dir);
	const gate=mountApiGate(root);
	gate.ready((req,res)=>{res.writeHead(200);res.end()});
	for (const [headers,expected] of [[{host},401],[{host,cookie},200],[{host,cookie,origin:'https://other.invalid'},403]]) {
		let status;
		await handler({method:'GET',url:'/api/plugins/fish-soul/siwc/status',headers},
			{writeHead:code=>{status=code},end(){}});
		assert.equal(status,expected);
	}
});

test('management rejects cross-origin changes and non-JSON POST',async()=>{
	for(const [method,same,headers,status] of [['POST',false,{},403],['POST',true,{},415],['GET',true,{},404]]) {
		let code;
		await handleSettingsRoute({method,path:'/siwc/login',req:{headers},sameOrigin:()=>same,send:c=>{code=c},deps:{}});
		assert.equal(code,status);
	}
});

function healthFixture(t) {
	const db = new DatabaseSync(':memory:');
	db.exec('CREATE TABLE kv(key TEXT PRIMARY KEY, value TEXT NOT NULL)');
	t.after(() => db.close());
	const sent = [];
	const cfg = { ownerBrain: { route: 'siwc' }, masterQqUin: '12345678', qq: { enabled: true } };
	const channel = { connected: true, selfId: '7654321', send: async (to, parts) => {
		sent.push({ to, text: parts[0].data.text });
		return 'receipt';
	} };
	const gateway = { db, channel, getConfig: () => cfg, masterQq: () => cfg.masterQqUin, qqConfig: () => cfg.qq };
	const monitor = createSiwcHealth(gateway);
	gateway.siwcHealth = monitor;
	monitor.start({ available: true, enabled: true });
	return { db, cfg, channel, gateway, sent, monitor };
}

for (const order of ['gateway first', 'provider first']) {
	test('a superseded limit neither cools down SIWC nor suppresses a new limit, ' + order, async t => {
		const { ctx } = await fixture(t);
		const { gateway, monitor, sent } = healthFixture(t);
		const now = Date.now(), blockedAt = now - 5_000;
		t.mock.method(Date, 'now', () => now);
		monitor.success(model, 'web');
		let saved = { payload: { percent: 20, connection: 'fixture:1', epoch: 1, observation: {
			since: blockedAt - 1, firstLimitAt: blockedAt, lastLimitAt: blockedAt, blockedAt
		} } };
		ctx.credentials = {
			spec: ctx.credentials.spec,
			readRecord: async () => saved,
			modifyRecord: async (_, update) => { saved = await update(saved); }
		};
		const available = () => gateway;
		if (order === 'gateway first') ctx.get = available;
		const alerts = [];
		const service = new FishSubscription(ctx, { websocket: false, notifyLimit: async at => { alerts.push(at); return 'sent'; } });
		service.store.read = async () => ({ accountId: 'fixture', revision: 1, grantEpoch: 1,
			credential: { grantedScopes: ['chatgpt.tokens.use.direct'] } });
		await service.init();
		const remove = registerSiwc(service);
		t.after(() => { remove(); service.dispose(); monitor.close(); });
		if (order === 'gateway first') assert.equal(service.cooldownUntil, 0);
		else assert.equal(service.cooldownUntil, blockedAt + 3600_000);
		ctx.get = available;
		monitor.start(gate.restoreSiwcStatus(monitor.status().lastSuccessAt));
		assert.equal(service.cooldownUntil, 0);
		assert.equal(service.status().error, '');
		assert.equal(service.status().observation.blockedAt, undefined);
		assert.equal(gate.siwcSummaryAvailable(), true);
		assert.equal(sent.length, 0);
		service.failure({ code: 'QUOTA' });
		service.failure({ code: 'QUOTA' });
		await service.noticeJob;
		// A second startup callback must preserve a genuine rejection even in the same millisecond.
		const active = gate.restoreSiwcStatus(monitor.status().lastSuccessAt);
		assert.equal(active.observation.blockedAt, now);
		monitor.start(active);
		assert.deepEqual(alerts, [now]);
		assert.equal(sent.length, 1);
		assert.equal(service.cooldownUntil, now + 3600_000);
		assert.equal(saved.payload.observation.blockedAt, now);
		assert.equal(saved.payload.observation.firstLimitAt, blockedAt);
	});
}

test('a lost subscription at restart queues one owner alert, records actual API handoff and recovers only on inference', async t => {
	const { gateway, channel, db, sent, monitor } = healthFixture(t);
	let now = Date.now();
	t.mock.method(Date, 'now', () => now);
	monitor.success(model);
	monitor.close();
	channel.connected = false;
	const restored = createSiwcHealth(gateway);
	const offline = { available: true, enabled: false };
	now += 1_000;
	restored.start(offline);
	restored.start(offline);
	assert.equal(restored.status().notice, 'pending');
	assert.equal(restored.status().failureAt, now);
	restored.close();
	const live = createSiwcHealth(gateway);
	live.start(offline);
	assert.equal(sent.length, 0);
	channel.connected = true;
	await Promise.all([live.flush(), live.flush()]);
	assert.equal(sent.length, 1);
	assert.equal(sent[0].to, 'private:12345678');
	assert.match(sent[0].text, /重启后未恢复/);
	assert.doesNotMatch(sent[0].text, /备用 API/);
	assert.equal(live.status().notice, 'sent');
	now += 1_000;
	live.fallback(model);
	live.fallback('raw-model-is-private');
	assert.equal(sent.length, 2);
	assert.match(sent[1].text, /备用 API.*可能产生费用/);
	assert.equal(live.status().fallbackAt, now);
	assert.equal(live.status().lastRoute, 'api');
	live.start({ enabled: true, available: true, modelReady: true });
	assert.equal(sent.length, 2);
	assert.equal(live.status().lastSuccessAt, now-2_000);
	now += 1_000;
	live.success(model);
	live.success(model);
	assert.equal(sent.length, 3);
	assert.match(sent.at(-1).text, /恢复/);
	assert.equal(live.status().recoveredAt, now);
	assert.equal(live.status().lastRoute, 'siwc');
	await live.flush();
	assert.doesNotMatch(db.prepare('SELECT value FROM kv').get().value, /12345678|7654321|raw-model-is-private/);
	assert.ok(!('recipient' in live.status()));
});

test('invalid_grant while renewing a cached catalog sends a fixed, durable alert without leaking the provider error', async t => {
	const { ctx } = await fixture(t);
	const { gateway, monitor, sent } = healthFixture(t);
	ctx.get = id => id === 'fishSoulGateway' ? gateway : undefined;
	const service = new FishSubscription(ctx, { websocket: false });
	t.after(() => service.dispose());
	Object.assign(service, { connected: true, enabled: true, modelReady: true, catalogUntil: Date.now() + 60_000 });
	service.store.connection = async () => { throw Object.assign(new Error('synthetic private text'), { code:'invalid_grant' }); };
	assert.equal(await service.ready(), false);
	assert.equal(service.status().enabled, false);
	assert.equal(service.status().connected, false);
	assert.equal(monitor.status().reason, 'auth');
	assert.equal(sent.length, 1);
	assert.match(sent[0].text, /授权已失效/);
	assert.doesNotMatch(JSON.stringify([sent, monitor.status()]), /synthetic/);
	service.failure({code:'AUTH'});
	monitor.start(service.status());
	assert.equal(sent.length, 1);
});

test('temporary errors are debounced, quota is immediate, deliberate pause and route changes suppress alerts', async t => {
	const { gateway, monitor, sent, cfg } = healthFixture(t);
	let now = Date.now();
	t.mock.method(Date, 'now', () => now);
	monitor.fail('temporary');
	monitor.fail('temporary');
	assert.equal(sent.length, 0);
	now += 60_000;
	monitor.fail('temporary');
	monitor.fail('temporary');
	assert.equal(sent.length, 1);
	monitor.fail('quota');
	monitor.fail('quota');
	assert.equal(sent.length, 2);
	assert.match(sent.at(-1).text, /上限/);
	monitor.pause();
	monitor.close();
	const next = createSiwcHealth(gateway);
	next.start({ available: true, enabled: false });
	next.fallback(model);
	assert.equal(sent.length, 2);
	next.start({ available: true, enabled: true });
	cfg.ownerBrain.route = 'api';
	next.fail('auth');
	assert.equal(sent.length, 2);
	cfg.ownerBrain.route = 'siwc';
	next.start({ available: false });
	assert.equal(sent.length, 3);
	assert.match(sent.at(-1).text, /未加载/);
});

test('a pending SIWC alert cannot move to a new owner, or be retried after an ambiguous send', async t => {
	const { monitor, cfg, sent, channel } = healthFixture(t);
	channel.connected = false;
	monitor.fail('auth');
	cfg.masterQqUin = '11111111';
	monitor.fallback(model);
	channel.connected = true;
	await monitor.flush();
	assert.equal(monitor.status().notice, 'cancelled');
	monitor.success(model);
	assert.equal(sent.length, 0);
	channel.connected = false;
	channel.selfId = '';
	monitor.fail('quota');
	channel.selfId = '88888888';
	channel.connected = true;
	await monitor.flush();
	assert.equal(monitor.status().notice, 'cancelled');
	monitor.success(model);
	assert.equal(sent.length, 0);
	monitor.pause();
	monitor.start({ available: true, enabled: true });
	let attempts = 0;
	channel.send = async () => { attempts++; throw Error('send_private_msg 超时'); };
	monitor.fail('quota');
	await monitor.flush();
	await monitor.flush();
	assert.equal(monitor.status().notice, 'unknown');
	assert.equal(attempts, 1);
});

test('fresh SIWC setup stays quiet, an existing approval without a grant warns on upgrade', async t => {
	const { gateway, db, cfg, sent } = healthFixture(t);
	db.exec('DELETE FROM kv');
	cfg.ownerBrain = { route: 'api', backgroundSiwc: false };
	const fresh = createSiwcHealth(gateway);
	fresh.start({ available: true, enabled: false, confirmedBefore: false });
	assert.equal(sent.length, 0);
	cfg.ownerBrain.backgroundSiwc = true;
	fresh.start({ available: true, enabled: false, confirmedBefore: true });
	assert.equal(sent.length, 1);
	assert.match(sent[0].text, /重启后未恢复/);
});

test('desktop share alone can request SIWC. A missing plugin warns even without an existing grant', async t => {
	const { gateway, db, cfg, sent } = healthFixture(t);
	db.exec('DELETE FROM kv');
	cfg.ownerBrain = { route: 'api', backgroundSiwc: false };
	cfg.desktopPet = { enabled: true, share: { route: 'siwc' } };
	const fresh = createSiwcHealth(gateway);
	fresh.start({ available: false, enabled: false });
	assert.equal(sent.length, 1);
	assert.match(sent[0].text, /未加载/);
});

test('offline recovery coalesces the first API charge warning and a missing QQ receipt remains unknown', async t => {
	const { monitor, sent, channel } = healthFixture(t);
	channel.connected = false;
	monitor.fail('quota');
	monitor.fallback(model);
	monitor.success(model);
	assert.equal(sent.length, 0);
	channel.connected = true;
	const send = channel.send;
	channel.send = async (...args) => { await send(...args); return '0'; };
	await monitor.flush();
	await monitor.flush();
	assert.equal(sent.length, 1);
	assert.match(sent[0].text, /恢复.*备用 API.*可能产生费用/);
	assert.equal(monitor.status().notice, 'unknown');
});

test('SIWC retries explicit QQ rejections with a bounded schedule across restarts', async t => {
	t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
	const { monitor, channel, gateway } = healthFixture(t);
	let attempts = 0;
	channel.send = async () => { attempts++; throw Error('QQ retcode 100'); };
	monitor.fail('auth');
	await Promise.resolve();
	assert.equal(monitor.status().notice, 'pending');
	t.mock.timers.tick(1_999);
	assert.equal(attempts, 1);
	t.mock.timers.tick(1);
	await Promise.resolve();
	assert.equal(attempts, 2);
	monitor.close();
	const restored = createSiwcHealth(gateway);
	restored.start({ available: true, enabled: true });
	t.mock.timers.tick(9_999);
	assert.equal(attempts, 2);
	t.mock.timers.tick(1);
	await Promise.resolve();
	assert.equal(attempts, 3);
	t.mock.timers.tick(30_000);
	await Promise.resolve();
	assert.equal(restored.status().notice, 'failed');
	await restored.flush();
	t.mock.timers.tick(60_000);
	assert.equal(attempts, 4);
});

test('SIWC reconnect wakes only an unsent alert, rechecking recipient and never replaying an ambiguous retry', async t => {
	t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
	const { monitor, channel, sent, cfg } = healthFixture(t);
	const send = channel.send;
	channel.send = async () => { channel.connected = false; throw Error('QQ 未连接'); };
	monitor.fail('auth');
	await Promise.resolve();
	assert.equal(monitor.status().notice, 'pending');
	channel.connected = true;
	channel.send = send;
	await Promise.all([monitor.flush(), monitor.flush()]);
	assert.equal(sent.length, 1);
	assert.equal(monitor.status().notice, 'sent');
	let attempts = 0;
	channel.send = async () => { attempts++; throw Error(attempts === 1 ? 'retcode 1' : '请求超时'); };
	monitor.fail('quota');
	await Promise.resolve();
	t.mock.timers.tick(2_000);
	await Promise.resolve();
	assert.equal(monitor.status().notice, 'unknown');
	t.mock.timers.tick(60_000);
	await monitor.flush();
	assert.equal(attempts, 2);
	channel.send = async () => { throw Error('retcode 1'); };
	monitor.success(model);
	await Promise.resolve();
	channel.send = send;
	cfg.masterQqUin = '11111111';
	t.mock.timers.tick(2_000);
	assert.equal(monitor.status().notice, 'cancelled');
	assert.equal(sent.length, 1);
});

test('SIWC recovery, pause and close cancel the obsolete retry timer', async t => {
	t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
	const { monitor, channel, sent } = healthFixture(t);
	const send = channel.send;
	for (const action of ['success', 'pause', 'close']) {
		monitor.start({ available: true, enabled: true });
		channel.send = async () => { throw Error('retcode 1'); };
		monitor.fail('auth');
		await Promise.resolve();
		assert.equal(monitor.status().notice, 'pending');
		channel.send = send;
		monitor[action](model);
		await Promise.resolve();
		t.mock.timers.tick(60_000);
		assert.equal(sent.length, 1);
		assert.match(sent[0].text, /恢复/);
	}
});

test('a successful Bili turn or compaction cannot close a failed desktop model selection', async t => {
	const { monitor, sent, gateway } = healthFixture(t);
	monitor.fail('catalog', 'companion');
	assert.match(sent[0].text, /桌宠共享/);
	monitor.fallback(model);
	monitor.close();
	const live = createSiwcHealth(gateway);
	t.after(() => live.close());
	live.start({ enabled:true, available:true });
	live.success(model, 'summary');
	live.success(model, 'bili');
	live.start({ enabled:true, available:true, observation: { blockedAt: live.status().lastSuccessAt - 1 } });
	assert.match(live.status().message, /桌宠共享/);
	live.fail('catalog', 'companion');
	assert.equal(live.status().recoveredAt, undefined);
	assert.equal(sent.length, 2);
	live.success(model, 'companion');
	assert.ok(live.status().recoveredAt);
	assert.equal(sent.length, 3);
	assert.match(sent.at(-1).text, /恢复/);
});
