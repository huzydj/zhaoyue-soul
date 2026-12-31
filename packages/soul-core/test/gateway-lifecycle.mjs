import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Readable } from 'node:stream';
import { groupInboxFor } from '../lib/qq-group-inbox.js';
import { SnowLumaChannel } from '../lib/channels/snowluma.js';
import { insertChatSession } from '../lib/storage/sessions.js';
import { setKv } from '../lib/storage/kv.js';
import { civilDate } from '../lib/civil-time.js';
import { apply, Config } from '../lib/index.js';
import { getLocalVideoLimits, setLocalVideoLimits } from '@zhaoyue-soul/shared/video';
import { installTestPersona } from './persona-fixture.mjs';
import { ChatGateway } from '../lib/gateway.js';
import { openDatabase } from '../lib/db.js';
import { createAgentSetup } from '../lib/agent-setup.js';
import { createTurnContext } from '../lib/turn-context.js';
import { installTurnEvents } from '../lib/turn-events.js';
import { ReplyTurns } from '../lib/reply-turns.js';
import { deliveryFor } from '../lib/delivery-state.js';
import { importDshPackage } from '../../shared/hostdeps.mjs';

const { Context } = await importDshPackage('cordis');
const quiet = {
	qq: { enabled: false }, bili: { enabled: false }, douyin: { enabled: false },
	embedding: { enabled: false }, proactive: { enabled: false }
};

function fixture(t, fail = '') {
	const home = mkdtempSync(join(tmpdir(), 'zhaoyue-core-'));
	if (fail !== 'persona') installTestPersona(home);
	const saved = process.env.DSH_HOME;
	process.env.DSH_HOME = home;
	t.mock.method(globalThis, 'fetch', async () => { throw Error('offline'); });
	const host = new Context();
	const tools = new Set(), guards = new Set(), errors = [], order = [];
	let handler, gateway;
	const register = (set, item) => {
		set.add(item);
		return () => { set.delete(item); };
	};
	const ctx = {
		tools: {
			get: name => [...tools].find(definition => definition.name === name),
			view: () => ({ visible: new Map([...tools].map(definition => [definition.name, definition])) }),
			guard(fn) {
				order.push('guard');
				return register(guards, fn);
			},
			include(source) { return this.register(source.getAll()[0]); },
			register(definition) {
				if (fail === 'tools' && tools.size === 1) throw Error('test-tool-error');
				return register(tools, definition);
			}
		},
		webServer: { register(route) { handler = route.handler; return () => { handler = undefined; }; } },
		get(name) {
			if (name === 'connection') return { admit: () => ({ peer: { principal: { kind: 'owner' } } }) };
		},
		on: (...args) => host.on(...args),
		effect: (...args) => host.effect(...args),
		logger: { error: error => errors.push(error) },
		provide(name, gw) {
			assert.equal(name, 'fishSoulGateway');
			gateway = gw;
			if (fail === 'publish') throw Error('test-publish-error');
			order.push('published');
		}
	};
	const unload = async () => { await host.fiber.dispose(); };
	t.after(async () => {
		await unload();
		if (saved === undefined) delete process.env.DSH_HOME;
		else process.env.DSH_HOME = saved;
		rmSync(home, { recursive: true, force: true });
	});
	return {
		ctx, host, tools, guards, order, errors, unload, home,
		get gateway() { return gateway; },
		get mounted() { return !!handler; },
		async status(path = '/status', data) {
			const reply = {};
			const req = Readable.from(data ? [Buffer.from(JSON.stringify(data))] : []);
			Object.assign(req, { method: data ? 'POST' : 'GET', url: '/api/plugins/fish-soul' + path, headers: {} });
			await handler(req, {
				setHeader() {}, writeHead(code) { reply.code = code; }, end(body) { reply.body = JSON.parse(body); }
			});
			return reply;
		}
	};
}

for (const [kind, card] of [['missing', null], ['damaged', '{'], ['invalid', '{"data":{"name":" "}}']]) {
	test(kind + ' persona leaves diagnostics available before restoring or opening memory', async t => {
		const f = fixture(t, 'persona');
		const dir = join(f.home, 'fish-soul');
		mkdirSync(dir);
		if (card !== null) writeFileSync(join(dir, 'persona.json'), card);
		const pending = join(dir, 'restore-pending.json');
		writeFileSync(pending, '{"file":"absent.db"}');
		await apply(f.ctx, quiet);
		const { code, body } = await f.status();
		assert.equal(code, 503);
		assert.equal(body.failed, true);
		assert.match(body.error, /角色卡.*persona\.json/);
		assert.equal(existsSync(pending), true);
		assert.equal(existsSync(join(dir, 'soul.db')), false);
		assert.equal(f.gateway, undefined);
		assert.deepEqual(f.order, []);
	});
}

for (const failure of ['subscription', 'outbox']) {
	test('partial gateway start releases every acquired resource after ' + failure + ' fails', async t => {
		fixture(t);
		const db = openDatabase();
		t.after(() => db.close());
		const closed = [], warnings = [];
		const ctx = {
			on(name) {
				assert.ok(gateway.ownerNotices && gateway.siwcHealth);
				if (name === 'agent/turn-stopping' && failure === 'subscription') throw Error(failure);
				return () => closed.push(name);
			},
			inject() { return { dispose: () => closed.push('controller') }; }
		};
		const quirks = { close() { closed.push('quirks'); throw Error('fixture-index-close'); } };
		const gateway = new ChatGateway({
			ctx, db, getConfig: () => quiet, channel: {}, quirks,
			log: (level, text) => { if (level === 'warn') warnings.push(text); }
		});
		gateway.outbox.start = () => { throw Error('outbox'); };
		gateway.outbox.stop = () => closed.push('outbox');
		const send = gateway.delivery.beginSend('private:1', 'demo');
		const queued = gateway.delivery.waitFor('receipt', {}, { sessionId: 'demo' });
		assert.throws(() => gateway.start(), { message: failure });
		gateway.stop();
		assert.equal(gateway.stopped, true);
		assert.equal(gateway.sessionRuntime.signal.aborted, true);
		assert.equal(send.signal.aborted, true);
		assert.equal(await queued.promise, false);
		assert.deepEqual(closed, ['agent/created',
			...(failure === 'outbox' ? ['agent/turn-stopping', 'controller'] : []), 'quirks', 'outbox']);
		assert.ok(warnings.some(text => text.includes('fixture-index-close')));
		assert.throws(() => gateway.registerNoticeHook('test', () => {}), /closed/);
		assert.throws(() => gateway.start(), /twice/);
	});
}

test('panel reads the effective permission mode, live QQ heat and workspace sticker count', async t => {
	const f = fixture(t);
	const workspacePath = join(f.home, 'workspace');
	const dir = join(workspacePath, '_stickers');
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, 'fixture.png'), 'fixture');
	writeFileSync(join(dir, 'not-an-image.txt'), 'ignore');
	await apply(f.ctx, { ...quiet, sessions: { workspacePath }, qq: { enabled: false, groupAllowList: ['12345'] },
		behavior: { heat: { enabled: true } } });
	assert.deepEqual(f.errors, []);
	for (const sessionAllow of ['master', 'all', 'memory']) {
		const saved = await f.status('/models/config', { sessionAllow });
		assert.equal(saved.body.web?.sessionAllow, sessionAllow);
		assert.equal((await f.status('/models/state')).body.web?.sessionAllow, sessionAllow);
	}
	assert.equal((await f.status('/stickers/state')).body.inWorkspace, 1);
	groupInboxFor(f.gateway).heat.observe('group:12345', '9001');
	const { groups } = (await f.status('/behavior/state')).body;
	assert.equal(groups.find(group => group.groupId === '12345').heat?.count, 1);
});

test('旧路由升级为两个可选位置，主备独立计次，密钥不回显，清空后重启仍保持关闭', async t => {
	let saved;
	for (const restart of [false, true]) await t.test(restart ? 'reloaded' : 'legacy', async t => {
		const f = fixture(t);
		const path = join(f.home, 'fish-soul-config.json');
		if (restart) writeFileSync(path, saved);
		const previous = f.ctx.get;
		const web = { searchProviderEnv: 'parallel-deepseek-tavily', selectFetchProvider: () => ({ id: 'fish-local-extract' }) };
		f.ctx.get = name => name === 'web' ? web : previous(name);
		const get = f.ctx.tools.get;
		const calls = [];
		f.ctx.tools.get = id => id === 'mcp__parallel__web_search' ? {
			execute() {
				calls.push('parallel');
				return { structuredContent: { results: [] } };
			}
		} : get(id);
		const key = 'fixture-search-secret', bearer = 'fixture-page-secret';
		t.mock.method(globalThis, 'fetch', async (url, options) => {
			assert.equal(options.redirect, 'error');
			if (url.startsWith('https://api.search.brave.com/')) {
				assert.equal(options.headers['X-Subscription-Token'], key);
				calls.push('brave');
				return Response.json({ web: { results: [{ title: 'one', url: 'https://one.example' }] } });
			}
			throw Error('unexpected fetch');
		});
		await apply(f.ctx, Config({ ...quiet, tools: { web: { enabled: true, perDay: 2 } } }));
		assert.deepEqual(f.errors, []);
		const read = async () => (await f.status('/models/state')).body.web;
		const save = async input => (await f.status('/models/config', { web: input })).body;
		const provider = (state, id) => state.providers.find(p => p.id === id);
		const query = () => f.gateway.soul.searchWeb({ query: 'fixture' });
		const first = await read();
		assert.equal(first.fetch.available, true);
		assert.equal(first.fetch.extractAvailable, true);
		assert.equal(first.providers.some(p => p.id === 'host'), false);
		assert.equal(provider(first, 'parallel').ready, true);
		assert.equal(provider(first, 'tavily').ready, false);
		assert.deepEqual(calls, []);
		if (restart) {
			assert.deepEqual([first.primary, first.secondary], ['', '']);
			assert.equal(provider(first, 'brave').hasApiKey, true);
			assert.equal(provider(first, 'parallel').limit, 1);
			assert.equal(provider(first, 'tavily').limit, null);
			assert.equal(first.fetch.mode, 'extract');
			assert.equal(f.gateway.soul.webConfig().allowFetch, true);
			assert.equal(f.gateway.soul.webFetch().apiKey, bearer);
			assert.ok(!JSON.stringify(first).includes(bearer));
			await assert.rejects(query(), /关闭/);
			assert.deepEqual(calls, []);
			return;
		}
		assert.deepEqual([first.primary, first.secondary, first.fetch.mode], ['parallel', 'tavily', 'off']);
		assert.equal(provider(first, 'parallel').limit, null);
		assert.equal(provider(first, 'tavily').limit, 2);
		assert.equal('allowMore' in first || 'routing' in first, false);
		setKv(f.gateway.db, 'web.count.' + civilDate(Date.now()) + '.tavily', 1);
		assert.equal(provider(await read(), 'tavily').usedToday, 1);
		const config = await save({ primary: 'parallel', secondary: 'brave', engines: {
			parallel: { limit: 1 }, brave: { apiKey: key, seconds: 22, limit: 2 }, tavily: { limit: null }
		} });
		assert.equal(config.ok, true);
		assert.ok(!JSON.stringify(config).includes(key));
		const hit = (await f.status('/web/test', { query: 'fixture' })).body;
		assert.equal(hit.provider, 'brave');
		assert.deepEqual(hit.attempts, [{ id: 'parallel', status: 'empty' }, { id: 'brave', status: 'ok' }]);
		assert.equal(hit.count, 1);
		assert.deepEqual(calls, ['parallel', 'brave']);
		await Promise.all([query(), query()]);
		assert.deepEqual(calls, ['parallel', 'brave', 'brave']);
		assert.equal(provider(await read(), 'brave').usedToday, 2);
		assert.equal((await save({ primary: 'brave', secondary: '' })).web.secondary, '');
		assert.match((await query()).content, /额度已用完/);
		assert.equal((await save({ primary: 'tavily-api', engines: { 'tavily-api': { apiKey: key } } })).web.secondary, '');
		const cleared = (await save({ engines: { 'tavily-api': { apiKey: '' } } })).web;
		assert.equal(provider(cleared, 'tavily-api').hasApiKey, false);
		assert.equal(provider(cleared, 'tavily').usedToday, 1);
		assert.equal(provider(cleared, 'brave').hasApiKey, true);
		await save({ primary: '', secondary: '', fetch: { mode: 'remote', url: 'https://read.example/get', apiKey: bearer } });
		assert.equal((await read()).fetch.hasApiKey, true);
		assert.equal(f.gateway.soul.webFetch().keyURL, 'https://read.example/get');
		const moved = await save({ fetch: { url: 'https://elsewhere.example/get' } });
		assert.equal(moved.web.fetch.hasApiKey, false);
		assert.equal(readFileSync(path, 'utf8').includes(bearer), false);
		const local = await save({ fetch: { mode: 'extract', url: 'http://127.0.0.1:8039/extract', apiKey: bearer } });
		assert.equal(local.web.fetch.hasApiKey, true);
		assert.ok(!JSON.stringify(local).includes(bearer));
		assert.equal((await f.status('/web/test', { query: 'fixture' })).body.ok, false);
		web.selectFetchProvider = () => ({ id: 'http' });
		assert.equal(f.gateway.soul.webConfig().allowFetch, false);
		saved = readFileSync(path, 'utf8');
		for (const invalid of [null, { primary: 'unknown' }, { enabled: true }, { allowMore: true }, { apiKey: 'x' },
			{ primary: 'host' }, { primary: '', secondary: 'brave' }, { primary: 'brave', secondary: 'brave' },
			{ primary: 'brave', secondary: 'searxng', engines: { searxng: { seconds: 40 } } },
			{ engines: { parallel: { limit: -1 } } }, { engines: { tavily: { apiKey: 'x' } } },
			{ engines: { unknown: {} } }, { engines: { parallel: { seconds: 26 } } }, { engines: { brave: { seconds: 46 } } },
			{ engines: { searxng: { baseURL: 'https://x:y@host.example/' } } }, { fetch: { mode: 'other' } },
			...['', 'https://name:pass@host.example/', 'http://x.example', 'http://127.0.0.1:8039/extract?key=no',
				'https://169.254.169.254/', 'https://x.local/', 'file:///url'].map(url => ({ primary: 'parallel', fetch: { mode: 'remote', url } }))]) {
			assert.equal((await save(invalid)).ok, false, JSON.stringify(invalid));
		}
		assert.equal(readFileSync(path, 'utf8'), saved);
		const tomorrow = Date.now() + 86_400_000;
		const time = t.mock.method(Date, 'now', () => tomorrow);
		assert.equal(provider(await read(), 'brave').usedToday, 0);
		assert.equal((await save({ primary: 'brave' })).ok, true);
		assert.equal((await query()).provider, 'brave');
		time.mock.restore();
	});
});

test('没有插件也能组合直连搜索，继承原 Tavily API 密钥和历史用量，不自动借用 DSH', async t => {
	const f = fixture(t);
	const path = join(f.home, 'fish-soul-config.json');
	writeFileSync(path, JSON.stringify({ tools: { web: { apiKeys: { tavily: 'fixture-direct', brave: 'fixture-other' } } } }));
	const calls = [];
	t.mock.method(globalThis, 'fetch', async (url, options) => {
		calls.push(new URL(url).hostname);
		if (url.startsWith('https://api.tavily.com/')) {
			assert.equal(options.headers.Authorization, 'Bearer fixture-direct');
			return Response.json({ results: [] });
		}
		return Response.json({ results: [{ url: 'https://fixture.example/', title: 'ok' }] });
	});
	await apply(f.ctx, Config({ ...quiet, tools: { web: { enabled: true, provider: 'tavily',
		baseURL: 'https://searx.example/', perDay: 2, timeoutSeconds: 32 } } }));
	setKv(f.gateway.db, 'web.count.' + civilDate(Date.now()), 1);
	const state = (await f.status('/models/state')).body.web;
	assert.equal(state.primary, 'tavily-api');
	assert.equal(state.secondary, '');
	assert.equal(state.providers.find(p => p.id === 'tavily-api').usedToday, 1);
	assert.equal((await f.status('/models/config', { web: { secondary: 'searxng' } })).body.ok, false);
	assert.equal((await f.status('/models/config', { web: { secondary: 'searxng', engines: { searxng: { seconds: 12 } } } })).body.ok, true);
	assert.equal(f.gateway.soul.webConfig().provider, 'custom');
	const request = () => f.gateway.soul.searchWeb({ query: 'fixture' });
	assert.equal((await request()).provider, 'searxng');
	assert.equal((await request()).provider, 'searxng');
	assert.deepEqual(calls, ['api.tavily.com', 'searx.example', 'searx.example']);
	await f.status('/models/config', { web: { engines: { 'tavily-api': { apiKey: '' } } } });
	assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')).tools.web.apiKeys, { brave: 'fixture-other' });
	assert.equal(readFileSync(path, 'utf8').includes('fixture-direct'), false);
	assert.equal((await f.status('/models/config', { web: { primary: 'bocha', secondary: '' } })).body.ok, true);
	assert.deepEqual((await request()).sources, []);
	assert.equal(calls.length, 3);
});

for (const field of ['localVideoMaxMiB', 'localVideoMaxSeconds']) {
	test('local video limits inherit launch settings across a panel edit and restart: ' + field, async t => {
		const before = getLocalVideoLimits();
		t.after(() => setLocalVideoLimits(before));
		let saved;
		for (const restart of [false, true]) await t.test(restart ? 'restart' : 'first launch', async t => {
			// The launcher exports the merged instance and environment limits to the DSH process.
			const limits = restart ? { maxMiB: 80, maxSeconds: 450 } : { maxMiB: 64, maxSeconds: 300 };
			t.mock.property(process, 'env', { ...process.env, ZHAOYUE_LOCAL_VIDEO_MIB: String(limits.maxMiB),
				ZHAOYUE_LOCAL_VIDEO_SECONDS: String(limits.maxSeconds) });
			const f = fixture(t);
			const path = join(f.home, 'fish-soul-config.json');
			if (restart) writeFileSync(path, saved);
			await apply(f.ctx, Config({ ...quiet }));
			assert.deepEqual(f.errors, []);
			const snapshot = async () => {
				const { web } = (await f.status('/models/state')).body;
				return { panel: { maxMiB: web.localVideoMaxMiB, maxSeconds: web.localVideoMaxSeconds }, decoder: getLocalVideoLimits() };
			};
			const size = field === 'localVideoMaxMiB';
			if (!restart) {
				const initial = await snapshot();
				const result = await f.status('/models/config', { web: { [field]: size ? 32 : 120 } });
				assert.equal(result.body.ok, true);
				const unrelated = await f.status('/models/config', { web: { engines: { tavily: { limit: 3 } } } });
				assert.equal(unrelated.body.web[field], size ? 32 : 120);
				saved = readFileSync(path, 'utf8');
				assert.equal(JSON.parse(saved).tools.web[field], size ? 32 : 120);
				assert.equal(JSON.parse(saved).tools.web[size ? 'localVideoMaxSeconds' : 'localVideoMaxMiB'], undefined);
				assert.deepEqual(initial, { panel: limits, decoder: limits });
			}
			const expected = { ...limits, [size ? 'maxMiB' : 'maxSeconds']: size ? 32 : 120 };
			assert.deepEqual(await snapshot(), { panel: expected, decoder: expected });
		});
	});
}

test('local video panel shows effective limits and a failed save cannot change the decoder', async t => {
	const before = getLocalVideoLimits();
	t.after(() => setLocalVideoLimits(before));
	t.mock.property(process, 'env', { ...process.env, ZHAOYUE_LOCAL_VIDEO_MIB: '64', ZHAOYUE_LOCAL_VIDEO_SECONDS: '300' });
	const f = fixture(t);
	const path = join(f.home, 'fish-soul-config.json');
	writeFileSync(path, JSON.stringify({ tools: { web: { localVideoMaxMiB: 999, localVideoMaxSeconds: 90 } } }));
	await apply(f.ctx, Config({ ...quiet }));
	assert.deepEqual(f.errors, []);
	const { web } = (await f.status('/models/state')).body;
	assert.equal(web.localVideoMaxMiB, 64);
	assert.equal(web.localVideoMaxSeconds, 90);
	writeFileSync(path, '{');
	assert.equal((await f.status('/models/config', { web: { localVideoMaxSeconds: 60 } })).body.ok, false);
	assert.deepEqual(getLocalVideoLimits(), { maxMiB: 64, maxSeconds: 90 });
});

test('Web-only startup needs no QQ client and the panel can switch QQ on, offline, across accounts, and off', async t => {
	const clients = [], calls = [];
	t.mock.method(SnowLumaChannel.prototype, 'start', function () { clients.push(this); });
	t.mock.method(SnowLumaChannel.prototype, 'send', async function (to) {
		calls.push([this.selfId, to]);
		return '8118';
	});
	const f = fixture(t);
	const { qq, ...withoutQq } = quiet;
	await apply(f.ctx, { ...withoutQq, ownerBrain: { route: 'siwc' } });
	assert.deepEqual(f.errors, []);
	const gw = f.gateway;
	const panel = async (path, data) => {
		const { code, body } = await f.status(path, data);
		assert.equal(code, 200, path);
		assert.equal(body.ok, true, body.error || path);
		return body;
	};
	const configure = patch => panel('/channels/qq-config', patch);
	const notice = async key => (await panel('/inspector/owner-notices')).items.find(n => n.key === key);
	const sessions = async () => (await panel('/channels/state')).sessions;
	const hub = insertChatSession(gw.db, { channel: 'hub', channelId: 'owner:master', sessionId: 'web-first',
		workspacePath: f.home, nowMs: Date.now() });
	gw.sessionRuntime.activate(hub);
	assert.equal(gw.getConfig().qq, undefined);
	assert.equal(gw.channel ?? null, null);
	assert.equal(gw.groupAdmin ?? null, null);
	assert.equal(clients.length, 0);
	for (const name of ['embedding', 'shadow', 'heldReceipts', 'continuation']) assert.equal(gw.inbound[name], undefined);
	const { items } = await panel('/diagnose');
	assert.equal(items.find(s => s.key === 'channels').ok, true);
	assert.ok(!items.some(s => s.key === 'qq'));
	assert.equal((await sessions()).ownerBinding.anchorSessionId, hub.session_id);
	gw.siwcHealth.fail('auth');
	assert.equal((await notice('siwc.subscription')).notice, 'muted');

	await configure({ enabled: true, masterQqUin: '12345', wsUrl: 'ws://127.0.0.1:1111' });
	const [first] = clients;
	assert.equal(gw.channel, first);
	assert.ok(first && gw.groupAdmin);
	const firstShadow = gw.inbound.shadow;
	assert.ok(firstShadow && gw.inbound.embedding && gw.inbound.continuation && gw.inbound.heldReceipts);
	assert.equal((await panel('/channels/state')).qq.connected, false);
	gw.ownerNotices.report('test.offline', '合成离线告警');
	assert.equal((await notice('test.offline')).notice, 'pending');
	Object.assign(first, { connected: true, selfId: '90001' });
	await first.onConnected();
	assert.deepEqual(calls, [['90001', 'private:12345']]);
	assert.equal((await notice('test.offline')).notice, 'sent');
	assert.equal((await panel('/channels/state')).qq.selfId, '90001');
	await configure({ ownerOnly: true });
	assert.equal(clients.length, 1);
	await configure({ wsUrl: 'ws://127.0.0.1:2222', masterQqUin: '77777' });
	const second = clients[1];
	assert.ok(second);
	assert.equal(first.connected, false);
	assert.equal(firstShadow.closed, true);
	assert.notEqual(gw.inbound.shadow, firstShadow);
	assert.equal(gw.channel, second);
	let oldEvents = 0;
	gw.onEvent = async () => { oldEvents++; };
	first.onEvent({ post_type: 'message' });
	Object.assign(second, { connected: true, selfId: '90002' });
	const flushes = t.mock.method(gw.ownerNotices, 'flush');
	await first.onConnected();
	assert.equal(flushes.mock.callCount(), 0);
	assert.equal(oldEvents, 0);
	await second.onConnected();
	assert.equal((await panel('/channels/state')).qq.selfId, '90002');
	assert.equal((await sessions()).ownerBinding.anchorSessionId, hub.session_id);
	await configure({ enabled: false });
	assert.equal(second.connected, false);
	for (const name of ['embedding', 'shadow', 'heldReceipts', 'continuation']) assert.equal(gw.inbound[name], undefined);
	assert.equal(gw.channel, null);
	assert.equal(gw.groupAdmin, null);
	assert.equal((await sessions()).ownerBinding.anchorSessionId, hub.session_id);
	assert.equal(gw.sessionRuntime.current(hub.session_id)?.id, hub.id);
	assert.equal((await notice('test.offline')).notice, 'sent');
	await f.unload();
	await second.onConnected();
	assert.equal(flushes.mock.callCount(), 1);
});

test('SIWC and channel notices share a ledger and reconnect flushes both delivery queues before backfill', async t => {
	const f = fixture(t);
	await apply(f.ctx, { ...quiet, ownerBrain: { route: 'siwc' } });
	assert.deepEqual(f.errors, []);
	const gw = f.gateway;
	assert.equal(typeof gw.quirks?.rank, 'function');
	gw.siwcHealth.fail('auth');
	assert.ok(gw.ownerNotices.history().some(item => item.key === 'siwc.subscription'));
	const calls = [];
	gw.ownerNotices.flush = force => calls.push(['notices', force]);
	gw.outbox.flush = ({ force }) => calls.push(['outbox', force]);
	gw.backfill = () => calls.push(['history']);
	await gw.onQqConnected();
	assert.deepEqual(calls, []);
	gw.qqConfig = () => ({ enabled: true });
	await gw.onQqConnected();
	await f.unload();
	await gw.onQqConnected();
	assert.deepEqual(calls, [['notices', true], ['outbox', true], ['history']]);
});

test('a late session controller cannot sync after unload and a rejected disposer cannot stop cleanup', async t => {
	const f = fixture(t);
	let activate;
	let released = 0, synced = 0;
	const warnings = [];
	f.ctx.logger.warn = message => warnings.push(message);
	f.ctx.inject = (services, cb) => {
		assert.deepEqual(services, ['sessionController']);
		activate = cb;
		return { async dispose() { released++; throw Error('synthetic-disposal'); } };
	};
	await apply(f.ctx, quiet);
	assert.deepEqual(f.errors, []);
	const gw = f.gateway;
	gw.syncLiveChatModels = async () => { synced++; };
	activate();
	await f.unload();
	activate();
	gw.stop();
	assert.equal(synced, 1);
	assert.equal(released, 1);
	assert.ok(warnings.some(msg => msg.includes('synthetic-disposal')));
	assert.equal(f.tools.size, 0);
	assert.equal(gw.db.isOpen, false);
});

test('the core installs guards before publication and unloads its own agent hooks', async t => {
	const f = fixture(t);
	await apply(f.ctx, quiet);
	const gw = f.gateway;
	assert.deepEqual(f.errors, []);
	assert.deepEqual(f.order, ['guard', 'published']);
	assert.ok(f.tools.size > 1);
	assert.ok(gw.started && !gw.stopped && gw.db.isOpen);
	assert.equal(gw.isOwnerToolAuthorized, ChatGateway.prototype.isOwnerToolAuthorized);
	assert.throws(() => gw.start({}), /twice/);
	const agent = new Context();
	t.after(() => agent.fiber.dispose());
	const sections = new Set();
	const add = item => {
		sections.add(item);
		return () => { sections.delete(item); };
	};
	agent.provide('systemPrompt', { section: add, context: add });
	gw.agentSections(agent);
	gw.agentSections(agent);
	assert.equal([...sections].filter(s => s.name === 'fish-soul-persona').length, 1);
	await f.unload();
	gw.stop();
	assert.equal(sections.size, 0);
	assert.equal(gw.stopped, true);
	assert.equal(gw.db.isOpen, false);
	assert.equal(f.guards.size + f.tools.size, 0);
	assert.equal(f.mounted, false);
});

for (const fail of ['tools', 'publish']) {
	test('failure at ' + fail + ' leaves only authenticated diagnostics, no active core hooks', async t => {
		const f = fixture(t, fail);
		await apply(f.ctx, quiet);
		await new Promise(resolve => setImmediate(resolve));
		assert.equal(f.errors.length, 1);
		assert.deepEqual(f.order, ['guard']);
		assert.equal(f.guards.size + f.tools.size, 0);
		assert.equal(f.host.fiber.getEffects().some(e => e.label.includes('agent/inbox/claimed')), false);
		const { code, body } = await f.status();
		assert.equal(code, 503);
		assert.equal(body.failed, true);
		if (fail === 'publish') {
			assert.ok(f.gateway.stopped);
			assert.equal(f.gateway.db.isOpen, false);
		} else assert.equal(f.gateway, undefined);
	});
}

test('a throwing host cleanup cannot replace startup diagnostics or keep the gateway live', async t => {
	const f = fixture(t, 'publish');
	const warnings = [];
	f.ctx.logger.warn = message => warnings.push(message);
	const on = f.ctx.on;
	f.ctx.on = (name, ...args) => {
		const off = on(name, ...args);
		if (name !== 'agent/inbox/claimed') return off;
		return () => { off(); throw Error('broken host cleanup'); };
	};
	await apply(f.ctx, quiet);
	const { code, body } = await f.status();
	assert.equal(code, 503);
	assert.equal(body.error, 'test-publish-error');
	assert.equal(f.gateway.stopped, true);
	assert.equal(f.gateway.db.isOpen, false);
	assert.equal(f.guards.size + f.tools.size, 0);
	assert.ok(warnings.some(text => text.includes('broken host cleanup')));
});

test('late disposal or turn/end for a previous session cannot clear the new turn', () => {
	const turns = createTurnContext({});
	const hooks = new Map(), events = [], cancelled = [];
	const ctx = { on: (name, fn) => hooks.set(name, fn) };
	const channelTools = { event() {}, clear() {} };
	const routineTurns = { event() {}, close() {} };
	const gateway = {
		discardReply: key => cancelled.push(key),
		onSessionEvent: (_session, event) => events.push(event.type)
	};
	const detach = installTurnEvents(ctx, { gateway, turns, channelTools, routineTurns, log: assert.fail });
	const id = 'reused';
	const previous = { id, session: { id } }, current = { id, session: { id } };
	const event = (agent, type, turn) => hooks.get('session/event')(agent.session, { type, data: { turn } });
	event(previous, 'turn/start', 7);
	turns.claimFrame(previous, 7).audience = { human: true };
	event(previous, 'turn/end', 7);
	gateway.agentsService = () => ({ get: () => current });
	event(current, 'turn/start', 2);
	const live = turns.claimFrame(current, 2);
	live.audience = { human: true };
	let cancelledRecall = 0;
	live.recall = { prefetch: { cancel() { cancelledRecall++; } } };
	event(previous, 'turn/end', 7);
	event(previous, 'turn/start', 8);
	event(current, 'turn/end', 1);
	hooks.get('agent/disposed')({ agent: previous });
	assert.equal(turns.audienceFor(id), live.audience);
	assert.deepEqual(cancelled, []);
	assert.equal(cancelledRecall, 0);
	assert.deepEqual(events, ['turn/start', 'turn/end', 'turn/start']);
	detach(id);
	assert.equal(turns.audienceFor(id).human, false);
	assert.equal(turns.claimFrame(current, 2), undefined);
	assert.equal(cancelledRecall, 1);
	event(current, 'turn/end', 2);
	assert.equal(turns.audienceFor(id), undefined);
	assert.equal(events.length, 3);
	event(current, 'turn/start', 3);
	turns.claimFrame(current, 3);
	hooks.get('agent/disposed')({ agent: current });
	assert.deepEqual(cancelled, [id]);
});

test('a binding handoff aborts buffered sends and active typing without affecting a different session', async () => {
	const gw = Object.assign(Object.create(ChatGateway.prototype), {
		replies: new ReplyTurns(), bound: new Map([['a', { channel_id: 'private:1' }]])
	});
	const st = gw.replies.open('a');
	const timer = setTimeout(assert.fail, 5000);
	st.slowAckTimers = new Map([['call', timer]]);
	const delivery = deliveryFor(gw);
	const pending = delivery.waitFor('first', {}, { sessionId: 'a' });
	const other = delivery.waitFor('second', {}, { sessionId: 'b' });
	const send = delivery.beginSend('private:1');
	gw.unbindSession('a');
	assert.equal(await pending.promise, false);
	assert.equal(send.signal.aborted, true);
	assert.equal(gw.hasActiveReply('a'), false);
	assert.equal(st.slowAckTimers.size, 0);
	assert.equal(delivery.hasWaiter('second'), true);
	other.cancel();
});

function agentFixture(t, presets) {
	const registrations = { masks: new Set(), guards: new Set(), prompts: new Set(), sections: new Set() };
	const keep = (set, item) => {
		set.add(item);
		return () => set.delete(item);
	};
	const agentCtx = {
		on(name, hook) {
			assert.equal(name, 'system-prompt/assemble');
			return keep(registrations.prompts, hook);
		},
		tools: {
			setRoot(registry) {
				const definitions = ['remember', 'run_code', 'schedule_create', 'extra'].map(name => ({ name }));
				registry.include({ getAll: () => definitions, get: name => definitions.find(item => item.name === name) });
				return keep(registrations.masks, registry);
			},
			guard: guard => keep(registrations.guards, guard)
		}
	};
	const setup = createAgentSetup({
		ctx: { agentPresets: presets }, getConfig: () => ({}), log: () => {},
		isMasterChannel: () => true, isSlimOwner: () => true, sessionOpenFor: () => true,
		ownerToolNames: () => ['extra'], toolChannel: () => undefined,
		reminderAuthority: () => false, reminderAllowed: () => false,
		attachSections: ctx => setup.mountSections(ctx, (track, hidden) => track(keep(registrations.sections, hidden)))
	});
	t.after(setup.close);
	const agent = { id: 'owner', ctx: agentCtx };
	return {
		agent, setup, ...registrations,
		attach: (channel = 'private:1') => setup.setup(agentCtx, channel, agent),
		counts: () => Object.values(registrations).map(set => set.size)
	};
}

test('failed owner setup releases local hooks, retry installs once and follows the current anchor', async t => {
	const f = agentFixture(t, { composedPreset: () => 'companion' });
	const registry = f.agent.ctx.tools;
	const original = registry.guard;
	registry.guard = () => { throw Error('broken guard'); };
	await assert.rejects(f.attach(), /broken guard/);
	assert.deepEqual(f.counts(), [0, 0, 0, 0]);
	assert.equal(f.setup.isOwner(f.agent.ctx), false);
	registry.guard = original;
	await f.attach();
	assert.equal(f.setup.isOwner(f.agent.ctx), true);
	assert.deepEqual(f.counts(), [1, 1, 0, 1]);
	const [mask] = f.masks;
	assert.deepEqual(mask.getAll(f.agent).map(tool => tool.name), ['remember', 'schedule_create', 'extra']);
	assert.equal(mask.get('run_code', f.agent), undefined);
	assert.deepEqual(mask.getAll({ id: f.agent.id }), []);
	const [guard] = f.guards;
	const check = name => guard({ name, agent: f.agent });
	assert.equal(check('schedule_create'), undefined);
	assert.equal(check('extra'), undefined);
	assert.ok(check('run_code'));
	assert.ok([...f.sections][0].has('tool:run_code'));
	await f.attach('owner:master');
	assert.equal(check('schedule_create'), undefined);
	assert.ok(check('run_code'));
	assert.deepEqual(f.counts(), [1, 1, 0, 1]);
	f.setup.close();
	assert.equal(f.setup.isOwner(f.agent.ctx), false);
	assert.deepEqual(f.counts(), [0, 0, 0, 0]);
	assert.throws(() => f.attach(), /已停止/);
});

test('unload during a shared preset mount cannot leave local guards or sections behind', async t => {
	const pending = Promise.withResolvers();
	let preset, mounts = 0;
	const f = agentFixture(t, {
		composedPreset: () => preset,
		async mount(ctx, name) { mounts++; await pending.promise; preset = name; }
	});
	const ready = f.attach();
	assert.equal(f.attach('owner:master'), ready);
	assert.equal(mounts, 1);
	f.setup.close();
	pending.resolve();
	await assert.rejects(ready, /会话已释放/);
	assert.deepEqual(f.counts(), [0, 0, 0, 0]);
});

test('suspended admission rejects revoked bindings, stale room proof and replaced desktop input', async () => {
	for (const change of ['handoff', 'stop', 'room', 'desktop-pet']) {
		const turns = createTurnContext({});
		const hooks = new Map();
		const ctx = { on: (name, fn) => hooks.set(name, fn) };
		const gateway = { replies: new ReplyTurns() };
		const agent = { id: 'host', session: { id: 'host' } };
		const signal = new AbortController().signal;
		const claim = { turn: 1, toolOrigin: change, room: change === 'room' };
		const channelTools = { clear() {}, verify: () => ({ channel: 'desktop-pet', claim }) };
		const routineTurns = { close() {} };
		let room = { ownerRequestId: 'r' };
		turns.verifiedRoomSession = () => room;
		const detach = installTurnEvents(ctx, { gateway, turns, channelTools, routineTurns, log: assert.fail });
		turns.start(agent.session, 1);
		turns.claimFrame(agent, 1).audience = claim;
		const messages = [{ id: 'original' }];
		const pending = Promise.withResolvers();
		const admission = hooks.get('agent/pre-step')({ agent, turn: 1, signal, messages }, () => pending.promise);
		if (change === 'handoff') detach(agent.id);
		if (change === 'stop') gateway.stopped = true;
		if (change === 'room') room = null;
		pending.resolve({ kind: 'enter', messages: change === 'desktop-pet' ? [{ id: 'replacement' }] : messages });
		assert.equal((await admission).kind, 'reject', change);
		turns.close();
	}
});
