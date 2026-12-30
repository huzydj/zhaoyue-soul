import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join } from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import {
	backgroundSiwcCall, backgroundSiwcCatalog, backgroundSiwcPreview, consumeSiwcStep, markSiwcStep, registerSiwc
} from '../lib/siwc-gate.js';
import { FishSubscription } from '../lib/siwc-provider.js';
import { siwcCacheHints } from '../lib/siwc-cache.js';
import { LlmRouter } from '../lib/llm.js';
import { importDshPackage } from '../../shared/hostdeps.mjs';
import { apply as mountDeepVideo } from '../../../addons/deep-video/index.js';

const astra = 'gpt-6.3-astra';
const sol = 'gpt-6.2-sol';
const text = value => ({ type: 'text', text: value });
const block = (value, index = 0) => ({ type: 'block-end', index, block: text(value) });
const finish = (kind = 'stop', ...items) => ({
	type: 'finish', reason: { kind },
	...(items.length ? { replayState: { blocks: items.map(item => ({ item })) } } : {})
});
const call = options => backgroundSiwcCall({
	feature: 'extract', task: 'summary', model: 'astra', authorized: () => true,
	systemPrompt: 'stable rules', content: [text('one sample')], ...options
});

function fixture(t) {
	const requests = [];
	const service = {
		enabled: true, connected: true, generation: 1, connection: 'synthetic-grant',
		preference: { model: astra, reasoningEffort: 'high' },
		catalog: [
			{ id: astra, reasoningEfforts: ['low', 'high'] },
			{ id: sol, reasoningEfforts: ['medium'] },
			{ id: 'direct-only', reasoningEfforts: [] }
		],
		ready: async () => true, supports: () => true,
		output: [block('ok'), finish()],
		adapter: {
			async *stream(options) {
				requests.push(options);
				service.beforeTicket?.();
				if (!consumeSiwcStep(service, options)) return;
				for (const chunk of service.output) {
					yield chunk;
					service.afterChunk?.(chunk);
				}
			}
		}
	};
	t.after(registerSiwc(service));
	return { service, requests };
}

test('settings read an isolated copy of the existing directory without triggering authentication', t => {
	assert.deepEqual(backgroundSiwcCatalog(), []);
	const { service } = fixture(t);
	service.ready = () => assert.fail('catalog query attempted authentication');
	service.catalog[0].privateField = 'do not return';
	const first = backgroundSiwcCatalog()[0];
	assert.deepEqual(first, { id: astra, reasoningEfforts: ['low', 'high'] });
	first.reasoningEfforts.pop();
	assert.deepEqual(backgroundSiwcCatalog()[0].reasoningEfforts, ['low', 'high']);
});

test('family aliases follow a changed catalog, explicit models and efforts never silently switch', async t => {
	const { service, requests } = fixture(t);
	for (const [model, expected, effort] of [
		['preferred', astra, 'high'], ['astra', astra, 'high'], ['sol', sol, 'medium'],
		['direct-only', 'direct-only', undefined]
	]) {
		assert.deepEqual(await call({ model }), { model: expected, text: 'ok', usage: null });
		assert.equal(requests.at(-1).reasoningEffort, effort);
	}
	service.catalog = [{ id: 'v-next-astra', reasoningEfforts: ['medium', 'low'] }];
	assert.equal((await call()).model, 'v-next-astra');
	assert.equal(requests.at(-1).reasoningEffort, 'low');
	for (const args of [{ model: astra }, { model: 'preferred' }, { model: 'sol' }, { reasoningEffort: 'high' }]) {
		assert.equal(await call(args), null);
	}
	service.catalog = [];
	assert.equal(await call(), null);
	assert.equal(requests.length, 5);
	delete service.catalog;
	assert.equal((await call({ model: 'sol', reasoningEffort: 'low' })).model, sol);
	service.supports = () => false;
	assert.equal(await call(), null);
});

test('preview uses the existing catalog, respects image capabilities and never refreshes credentials', t => {
	const { service, requests } = fixture(t);
	service.ready = () => assert.fail('preview must stay offline');
	service.modelReady = true;
	service.catalogUntil = Date.now() + 60000;
	const rule = { model: 'preferred', reasoningEffort: 'default' };
	assert.deepEqual(backgroundSiwcPreview(rule), { model: astra, reasoningEffort: 'high' });
	assert.deepEqual(backgroundSiwcPreview(rule, true), { unsupported: true });
	service.catalog[0].imageInput = true;
	assert.deepEqual(backgroundSiwcPreview(rule, true), { model: astra, reasoningEffort: 'high' });
	service.catalogUntil = Date.now() - 100;
	assert.equal(backgroundSiwcPreview(rule), undefined);
	service.preference = null;
	assert.deepEqual(backgroundSiwcPreview(rule), { missingPreference: true });
	assert.equal(requests.length, 0);
});

test('an empty subscription preference never silently selects Astra', async t => {
	const { service, requests } = fixture(t);
	service.preference = null;
	assert.equal(await call({ model:'preferred' }), null);
	assert.equal(requests.length, 0);
	assert.equal((await call({ model:'astra' })).model, astra);
});

test('a synchronous proof is required before readiness, after readiness, at ticket consumption and after finish', async t => {
	const { service, requests } = fixture(t);
	let reads = 0;
	service.ready = async () => { reads++; return true; };
	for (const authorized of [undefined, true, () => false, () => 1, async () => true, () => { throw Error('revoked'); }]) {
		assert.equal(await call({ authorized }), null);
	}
	for (const args of [{ task: '' }, { task: undefined }, { feature: '' }, { content: [] }, { content: [{ type: 'image', data: 'inline' }] },
		{ content: [{ type: 'tool-call' }] }, { signal: AbortSignal.abort() }]) assert.equal(await call(args), null);
	assert.equal(reads, 0);
	let allowed = true;
	const authorized = () => allowed;
	service.ready = async () => { allowed = false; return true; };
	assert.equal(await call({ authorized }), null);
	assert.equal(requests.length, 0);
	allowed = true;
	service.ready = async () => true;
	service.beforeTicket = () => { allowed = false; };
	assert.equal(await call({ authorized }), null);
	delete service.beforeTicket;
	allowed = true;
	service.afterChunk = chunk => { if (chunk.type === 'finish') allowed = false; };
	assert.equal(await call({ authorized }), null);
	assert.equal(consumeSiwcStep(service, requests.at(-1)), false);
});

test('a changed generation, connection, selection, cooldown or cancelled signal discards the in-flight reply', async t => {
	const { service } = fixture(t);
	for (const patch of [
		{ generation: 2 }, { connection: 'new' }, { preference: { model: sol } }, { connected: false },
		{ enabled: false }, { cooldownUntil: Date.now() + 60_000 }, { catalog: [] },
		{ catalog: [{ id: astra, reasoningEfforts: ['low'] }] }
	]) {
		const saved = { ...service };
		service.afterChunk = () => Object.assign(service, patch);
		assert.equal(await call(), null);
		Object.assign(service, saved, { cooldownUntil: 0 });
	}
	const controller = new AbortController();
	service.afterChunk = () => controller.abort();
	assert.equal(await call({ signal: controller.signal }), null);
});

test('timing out during shared directory refresh cannot start inference after it completes', async t => {
	const { service, requests } = fixture(t);
	const ready = delay(60, true);
	service.ready = () => ready;
	assert.equal(await call({ timeoutMs: 5 }), null);
	await ready;
	assert.equal(requests.length, 0);
});

test('return only final visible closed text and usage, never drafts, reasoning or incomplete output', async t => {
	const { service } = fixture(t);
	const delta = { type: 'text-delta', text: 'private draft', index: 0 };
	const usage = { inputTokens: 12, outputTokens: 3 };
	service.output = [
		delta, block('private draft'), { type: 'block-end', index: 1, block: { type: 'reasoning', text: 'private' } },
		block('final', 2), { type: 'usage', usage },
		finish('stop', { phase: 'commentary' }, { type: 'reasoning' }, { phase: 'final_answer' })
	];
	assert.deepEqual(await call(), { model: astra, text: 'final', usage });
	for (const events of [
		[delta, finish()], [delta, block('draft'), finish('stop', { phase: 'commentary' })],
		[block('earlier'), { ...delta, index: 1 }, finish()],
		[block('redacted'), finish('stop', { content: [{ redacted: true }] })],
		[block('hidden'), finish('stop', { hidden: true })], [block('invalid'), finish('stop', { status: 'incomplete' })],
		[block('partial')], [block(' '), finish()], [block('a'), block('b'), finish()],
		[block('text'), finish(), { type: 'error' }], [block('text'), { type: 'aborted' }, finish()],
		...['length', 'max_tokens', 'tool-calls', 'error', 'aborted'].map(kind => [block('partial'), finish(kind)])
	]) {
		service.output = events;
		assert.equal(await call(), null);
	}
});

test('a background invocation has a non-replayable ticket and cannot manufacture a foreground grant', async t => {
	const { service, requests } = fixture(t);
	const signal = new AbortController().signal;
	await call({ signal });
	const [options] = requests;
	assert.notEqual(signal, options.signal);
	assert.deepEqual(options.messages, [
		{ role: 'system', content: [text('stable rules')] }, { role: 'user', content: [text('one sample')] }
	]);
	assert.equal(options.tools, undefined);
	assert.equal(consumeSiwcStep(service, options), false);
	markSiwcStep(options);
	assert.equal(consumeSiwcStep(service, options), false);
	assert.deepEqual(siwcCacheHints(options, null, 'a'.repeat(64)), { cacheOptions: { cacheKey: 'a'.repeat(64) } });
	await call({ cache: false, signal });
	assert.equal(requests.at(-1).sessionId, undefined);
	assert.equal(siwcCacheHints(requests.at(-1), null, 'b'.repeat(64)), undefined);
});

// Run the real adapter and vendor event parser with an in-memory grant. No
// host profile, real HTTP, WebSocket, or persisted chat history is consulted.
function adapterFixture(t, { images = false, store } = {}) {
	const dir = mkdtempSync(join(tmpdir(), 'siwc-background-'));
	const seen = { requests: [], reads: 0, sessions: 0, sockets: 0 };
	const ctx = {
		profileContext: { dir },
		credentials: { spec: { filename: join(dir, 'chatgpt-siwc-local', '.credentials.yaml') } },
		get sessions() { seen.sessions++; throw Error('unexpected owner history'); },
		attachments: {
			imageHostPath() { throw Error('background inference must not expose a host path'); },
			async readImage(ref) {
				seen.reads++;
				seen.onRead?.();
				return store ? store.readImage(ref) : { ref, data: Buffer.from('pixels') };
			}
		}
	};
	const fetch = async (url, init) => {
		if (url.endsWith('/models')) return Response.json({ models: [astra, sol].map(slug => ({
			visibility: 'list', slug, display_name: slug, supported_reasoning_levels: ['low', 'medium'], supports_images: images || slug === astra
		})) });
		seen.requests.push({ body: JSON.parse(init.body), session: new Headers(init.headers).get('session-id') });
		if (seen.expired) return Response.json({ error: { code: 'token_expired' } }, { status: 401 });
		const event = { type: 'response.completed', response: {
			status: 'completed', id: 'offline', usage: { input_tokens: 7, output_tokens: 1 },
			output: ['commentary', 'final_answer'].map(phase => ({
				type: 'message', role: 'assistant', phase, content: [{ type: 'output_text', text: phase }]
			}))
		} };
		return new Response((seen.events ?? [event]).map(e => 'data: ' + JSON.stringify(e) + '\n\n').join(''));
	};
	const service = new FishSubscription(ctx, { fetch, websocket: true });
	seen.reset = () => service.reset();
	service.connected = service.enabled = true;
	service.connection = 'offline';
	service.store.connection = async () => ({ id: 'offline', accessToken: 'synthetic' });
	service.adapter.dependencies.socketFactory = () => { seen.sockets++; throw Error('unexpected socket'); };
	service.adapter.transport.socketFactory = service.adapter.dependencies.socketFactory;
	const remove = registerSiwc(service);
	t.after(() => { remove(); service.dispose(); rmSync(dir, { force: true, recursive: true }); });
	return seen;
}

test('the router sends a split prompt through the subscription adapter and accounts only for the completed SSE response', async t => {
	const seen = adapterFixture(t);
	const db = new DatabaseSync(':memory:');
	db.exec('CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
	const router = new LlmRouter({ db, getConfig: () => ({ ownerBrain: { backgroundSiwc: true } }) });
	t.after(() => { router.close(); db.close(); });
	const result = await router.call('ordinary API prompt', {
		feature: 'extract', task: 'extract', ownerScope: 'owner', isOwnerCurrent: () => true,
		systemPrompt: 'stable', userPrompt: 'tail'
	});
	assert.equal(result, 'final_answer');
	assert.equal(seen.requests.length, 1);
	const { body, session } = seen.requests[0];
	assert.equal(body.model, astra);
	assert.equal(body.reasoning.effort, 'low');
	assert.equal(body.prompt_cache_key, session);
	assert.deepEqual(body.input, [
		{ role: 'developer', content: [{ type: 'input_text', text: 'stable' }] },
		{ role: 'user', content: [{ type: 'input_text', text: 'tail' }] }
	]);
	const stats = router.usage();
	assert.deepEqual(stats.byTask.extract, { api: 0, siwc: 1, failed: 0 });
	assert.deepEqual(stats.byModel['siwc/' + astra], { calls: 1, in: 7, out: 1, cost: null });
});

test('reset during attachment projection blocks paid replay while an already offline subscription may fall back', async t => {
	const seen = adapterFixture(t, { images: true });
	seen.onRead = seen.reset;
	const paid = [];
	const api = { provider: 'ordinary', model: 'vision' };
	const cfg = {
		ownerBrain: { backgroundSiwc: true },
		backgroundModels: { tasks: { videoWatch: { api, fallback: 'api' } } }
	};
	const llm = { async *stream(options) {
		paid.push(options);
		yield block('API note');
		yield finish();
	} };
	const router = new LlmRouter({ ctx: { llm }, getConfig: () => cfg });
	t.after(() => router.close());
	const attachment = { attachmentId: 'sha256:' + 'a'.repeat(64), mediaType: 'image/png', bytes: 6, width: 1, height: 1 };
	const req = { systemPrompt: 'watch', content: [text('clip'), { type: 'image', attachment }], authorized: () => true };
	assert.equal(await router.watchVideo(req), null);
	assert.equal(seen.reads, 1);
	assert.equal(seen.requests.length, 0);
	assert.equal(paid.length, 0);
	assert.equal(await router.watchVideo(req), 'API note');
	assert.deepEqual(paid.map(o => o.provider), [api.provider]);
});

test('wire cache keys isolate features, tasks, models and effort; uncached requests have fresh HTTP sessions', async t => {
	const seen = adapterFixture(t);
	for (const args of [{}, { content: [text('next')] }, { feature: 'diary' }, { task: 'tags' },
		{ model: sol }, { reasoningEffort: 'medium' }, { cache: false }, { cache: false }]) {
		const result = await call(args);
		assert.equal(result?.text, 'final_answer');
		assert.equal(result.usage.inputTokens, 7);
	}
	assert.equal(seen.sessions + seen.sockets, 0);
	const keys = seen.requests.map(r => r.body.prompt_cache_key);
	assert.equal(keys[0], keys[1]);
	assert.equal(new Set(keys.slice(1, 6)).size, 5);
	for (const { body, session } of seen.requests.slice(0, 6)) {
		assert.match(session, /^[0-9a-f]{64}$/);
		assert.equal(body.prompt_cache_key, session);
		assert.equal(body.previous_response_id, undefined);
		assert.deepEqual(body.input[0], { role: 'developer', content: [{ type: 'input_text', text: 'stable rules' }] });
	}
	assert.deepEqual(keys.slice(6), [undefined, undefined]);
	assert.notEqual(seen.requests[6].session, seen.requests[7].session);
});

test('an uncached request is sent at most once, even after a token-expired response', async t => {
	const seen = adapterFixture(t);
	seen.expired = true;
	assert.equal(await call({ cache: false }), null);
	assert.equal(seen.requests.length, 1);
	assert.equal(seen.sessions + seen.sockets, 0);
});

test('a wire delta missing from the completed response is never a final answer', async t => {
	const seen = adapterFixture(t);
	seen.events = [
		{ type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'orphan' },
		{ type: 'response.completed', response: { status: 'completed', output: [] } }
	];
	assert.equal(await call(), null);
	assert.equal(seen.requests.length, 1);
});

test('use admitted images only on supported models and recheck eligibility after attachment reads', async t => {
	const seen = adapterFixture(t);
	const attachment = { attachmentId: 'sha256:' + 'a'.repeat(64), mediaType: 'image/png', bytes: 6, width: 1, height: 1 };
	const content = [text('describe'), { type: 'image', attachment }];
	assert.equal(await call({ model: sol, content }), null);
	assert.equal(await call({ content: [{ type: 'image', attachment: { ...attachment, bytes: 20 * 1024 * 1024 } }] }), null);
	assert.equal(seen.reads, 0);
	let allowed = true;
	seen.onRead = () => { allowed = false; };
	assert.equal(await call({ content, authorized: () => allowed }), null);
	assert.equal(seen.reads, 1);
	assert.equal(seen.requests.length, 0);
	assert.equal((await call({ content }))?.text, 'final_answer');
	assert.equal(seen.requests.length, 1);
	assert.equal(seen.requests[0].body.input[1].content.at(-1).type, 'input_image');
});

test('a confirmed long video uses the actual DSH attachment store and one isolated Sol request', async t => {
	const { LocalAttachmentStore } = await importDshPackage('dsh-attachment-local');
	const { Context } = await importDshPackage('cordis');
	const dir = mkdtempSync(join(tmpdir(), 'background-video-'));
	const db = new DatabaseSync(':memory:');
	db.exec('CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
	const cfg = { ownerBrain: { backgroundSiwc: true }, qq: { enabled: true } };
	const router = new LlmRouter({ db, getConfig: () => cfg });
	const store = new LocalAttachmentStore(new Context(), { dshHome: dir });
	const seen = adapterFixture(t, { images: true, store });
	const binding = { bindingId: 42, sessionId: 'original' };
	const gateway = {
		soul: { watchVideo: req => router.watchVideo(req) },
		channel: { connected: true }, qqConfig: () => cfg.qq, masterQq: () => '123', isMasterChannel: id => id === 'private:123',
		getConfig: () => cfg, videoBinding: () => binding, isPaused: () => false
	};
	let bridge;
	const before = process.env.DSH_HOME;
	process.env.DSH_HOME = dir;
	t.after(() => {
		if (before === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = before;
		bridge?.stop(); router.close(); db.close(); rmSync(dir, { recursive: true, force: true });
	});
	mountDeepVideo({
		get: name => name === 'attachments' ? store : name === 'fishSoulGateway' ? gateway : null,
		provide(name, value) { if (name === 'fishVideoDeep') bridge = value; }, effect() {}
	}, { mode: 'auto', longAfterSec: 60, noteChars: 500 });
	const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
	bridge.fetch = async () => new Response(png, { headers: { 'content-type': 'image/png' } });
	const create = () => {
		const messageId = 'msg-' + bridge.state.requests.length;
		const m = { messageId, channel: 'qq', chatType: 'private', userId: '123', channelId: 'private:123',
			text: '画面里是什么 https://www.bilibili.com/video/BV1234567890' };
		bridge.handle(gateway, [{ m }], { sessionId: binding.sessionId, payloadId: messageId });
		bridge.confirmOwnerReply(gateway, binding.sessionId, messageId);
		const req = bridge.state.requests.at(-1);
		Object.assign(req, {
			status: 'ready', jobId: '123456789abc', directMode: true, summaryMode: true, canonical: req.url,
			result: { id: '123456789abc', duration: 75, storyboard: {
				text: 'timecoded transcript', images: [{ cells: [{ i: 1, t_start: 0, t_end: 75 }] }]
			} }
		});
		return req;
	};
	const req = create();
	const result = await bridge.directOwnerMaterial(req);
	assert.equal(seen.reads, 1);
	assert.equal(seen.requests.length, 1);
	const { body, session } = seen.requests[0];
	assert.equal(body.model, sol);
	assert.equal(body.reasoning.effort, 'medium');
	assert.match(session, /^[0-9a-f]{64}$/);
	assert.equal(body.prompt_cache_key, undefined);
	assert.equal(body.input[1].content.at(-1).type, 'input_image');
	assert.match(body.input[1].content.at(-1).image_url, /^data:image\/.*;base64,/);
	assert.equal(JSON.parse(result.note).summary, 'final_answer');
	assert.doesNotMatch(result.note, /timecoded transcript|commentary/);
	assert.ok(result.imageBlocks[0].attachment.attachmentId);
	assert.equal(router.usage().byTask.videoWatch.siwc, 1);
	assert.deepEqual(await bridge.directOwnerMaterial(req), result);
	assert.equal(seen.requests.length, 1);
	const second = create();
	seen.onRead = () => { cfg.ownerBrain.backgroundSiwc = false; };
	const stopped = await bridge.directOwnerMaterial(second);
	assert.ok(!JSON.parse(stopped.note).summary);
	assert.equal(seen.requests.length, 1);
	assert.equal(seen.sessions + seen.sockets, 0);
});
