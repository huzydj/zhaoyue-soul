import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { deepMerge } from '../../shared/instance.mjs';
import { getKv, setKv } from '../lib/storage/kv.js';
import { openDatabase } from '../lib/db.js';
import { BiliClient, BiliChannel } from '../lib/channels/bilibili.js';
import { SnowLumaChannel } from '../lib/channels/snowluma.js';
import { registerRoutes } from '../lib/routes.js';
import { createExtensionRegistry } from '../lib/extensions.js';

function panel(t, initial = {}, channels = {}, home = mkdtempSync(join(tmpdir(), 'zhaoyue-panel-')), core = {}) {
	const prev = process.env.DSH_HOME;
	process.env.DSH_HOME = home;
	let db;
	try { db = openDatabase(); } finally {
		if (prev === undefined) delete process.env.DSH_HOME;
		else process.env.DSH_HOME = prev;
	}
	t.after(() => {
		db.close();
		rmSync(home, { recursive: true, force: true });
	});
	const patches = [];
	const gateway = { stopped: false, workspacePath: () => home, listWorkspaces: () => [] };
	let config = initial;
	let handler;
	const getConfig = () => config;
	registerRoutes(null, {
		...core, db, channels, gateway, getConfig, gate: { ready(fn) { handler = fn; } },
		saveConfig(patch) { patches.push(patch); config = deepMerge(config, patch); }
	});
	async function call(path, body, site = 'same-origin', expected = site === 'cross-site' ? 403 : 200, contentType = 'application/json') {
		const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]);
		req.method = body === undefined ? 'GET' : 'POST';
		req.url = '/api/plugins/fish-soul' + path;
		req.headers = { 'sec-fetch-site': site, 'content-type': contentType };
		const result = { headers: {} };
		await handler(req, {
			setHeader(key, val) { result.headers[key] = val; },
			writeHead(code) { result.code = code; },
			end(data) { result.body = JSON.parse(data); }
		});
		assert.equal(result.code, expected, result.body?.error);
		if (/^\/(draw|album)\//.test(path)) {
			assert.match(result.headers['cache-control'], /private, no-store/);
			assert.equal(result.headers['cross-origin-resource-policy'], 'same-origin');
		}
		if (['/channels/state', '/onboarding/state', '/sessions/state', '/sessions/owner-anchor', '/inspector/owner-notices'].includes(path) || path.startsWith('/bili/')) assert.match(result.headers['cache-control'], /no-store/);
		return result.body;
	}
	return { call, patches, getConfig, home, db, gateway };
}

test('绘图与私人相册只接同源的绘图插件，请求过程中卸载后不能写入', async t => {
	const { gateway, call } = panel(t);
	gateway.extensions = createExtensionRegistry();
	assert.equal((await call('/draw/state')).mounted, false);
	assert.equal((await call('/album/list')).mounted, false);
	await call('/draw/save', {}, 'same-origin', 404);
	const gate = Promise.withResolvers();
	const handler = t.mock.fn(async ({ path, send, current }) => {
		if (path === '/draw/save') await gate.promise;
		return send(current() ? 200 : 409, { mounted: current(), path });
	});
	const off = gateway.extensions.registerOwnerTool({
		name: 'draw_fixture', role: 'draw', capabilities: ['interactive'], drawPanel: handler,
	});
	await call('/album/list', undefined, 'cross-site');
	await call('/album/favorite', {}, 'cross-site');
	await call('/draw/save', {}, 'same-origin', 415, 'text/plain');
	assert.equal(handler.mock.callCount(), 0);
	assert.deepEqual(await call('/album/list?limit=10'), { mounted: true, path: '/album/list' });
	const pending = call('/draw/save', {}, 'same-origin', 409);
	off();
	gate.resolve();
	assert.equal((await pending).mounted, false);
	assert.equal((await call('/album/list')).mounted, false);
});

test('unloading a panel invalidates in-flight settings and login requests before they can restart a channel', async t => {
	const answer = Promise.withResolvers();
	const biliClient = {
		qrStart: async () => ({ url: 'https://example.invalid/scan', key: 'one' }),
		qrPoll: () => answer.promise
	};
	const channel = { restart: assert.fail };
	const { call, patches, gateway } = panel(t, {}, { channel, bili: channel, biliClient });
	await call('/bili/qr/start', {});
	const poll = call('/bili/qr/poll', {});
	const save = call('/channels/qq-config', { enabled: true });
	gateway.stopped = true;
	answer.resolve({ status: 'ok' });
	assert.equal((await poll).status, 'expired');
	assert.match((await save).error, /网关已停止/);
	assert.deepEqual(patches, []);
});

test('OneBot discovers local tokens only on loopback, including retries and cached credentials', () => {
	const cfg = {};
	let reads = 0;
	const channel = new SnowLumaChannel({
		getConfig: () => cfg, findToken() { reads++; return { token: 'local-only' }; }
	});
	const token = () => new URL(channel.buildUrl()).searchParams.get('access_token');
	channel.prefetchToken();
	assert.equal(token(), 'local-only');
	for (const hostname of ['localhost', '[::1]', '127.0.0.2']) {
		cfg.wsUrl = 'ws://' + hostname + ':3001';
		assert.equal(token(), 'local-only');
	}
	for (const hostname of ['localhost.invalid', '127.0.0.1.invalid', '192.0.2.1']) {
		cfg.wsUrl = 'wss://' + hostname + '/ws';
		channel.prefetchToken();
		assert.equal(channel.askSnowLumaToken(), false);
		assert.equal(token(), null);
	}
	cfg.accessToken = 'remote-only';
	assert.equal(token(), 'remote-only');
	assert.equal(reads, 1);
});

test('OneBot panel overrides stay paired when the instance defaults change on restart', async t => {
	const wsUrl = 'wss://chat.invalid/ws';
	const path = '/channels/qq-config';
	const defaults = { qq: { wsUrl: 'wss://other.invalid/ws', accessToken: 'other-only', followUpCount: 9 } };
	for (const { initial, edit, token } of [
		{ initial: {}, edit: { wsUrl }, token: '' },
		{ initial: { wsUrl }, edit: { expectedWsUrl: wsUrl, accessToken: 'chat-only' }, token: 'chat-only' }
	]) {
		const { call, patches } = panel(t, { qq: initial });
		assert.equal((await call(path, edit)).ok, true);
		const { qq } = deepMerge(defaults, patches[0]);
		assert.deepEqual(qq, { wsUrl, accessToken: token, followUpCount: 9 });
	}
});

test('QQ panel keeps legacy URL tokens private and binds explicit tokens to the selected endpoint', async t => {
	let restarts = 0;
	const channel = { status: () => ({}), restart() { restarts++; } };
	const path = '/channels/qq-config';
	const wsUrl = 'wss://old.invalid/ws?client=qq&access_token=fixture-only';
	const { call, patches, getConfig } = panel(t, { qq: { wsUrl, interject: { chance: 0.13 } } }, { channel });
	const state = await call('/channels/state');
	assert.equal(state.qq.wsUrl, 'wss://old.invalid/ws?client=qq');
	assert.equal(state.qq.hasToken, true);
	assert.doesNotMatch(JSON.stringify(state), /fixture-only|access_token/);
	await call(path, { wsUrl: state.qq.wsUrl, interject: { enabled: true } });
	assert.deepEqual(patches, [{ qq: { interject: { enabled: true } } }]);
	assert.equal(getConfig().qq.wsUrl, wsUrl);
	assert.equal(getConfig().qq.interject.chance, 0.13);
	for (const value of ['https://example.invalid', 'ws://', 'wss://u:p@secret.invalid', wsUrl]) {
		assert.equal((await call(path, { wsUrl: value })).ok, false);
	}
	await call(path, { enabled: true }, 'cross-site');
	assert.equal(patches.length, 1);
	assert.equal(restarts, 0);
	await call(path, { accessToken: 'replaced-token' });
	assert.equal(getConfig().qq.wsUrl, state.qq.wsUrl);
	assert.equal(getConfig().qq.accessToken, 'replaced-token');
	const moved = await call(path, { wsUrl: 'wss://new.invalid/ws' });
	assert.equal(moved.tokenCleared, true);
	assert.equal(getConfig().qq.accessToken, '');
	const stale = await call(path, { expectedWsUrl: state.qq.wsUrl, accessToken: 'stale-page' });
	assert.equal(stale.ok, false);
	assert.equal(getConfig().qq.accessToken, '');
	await call(path, { wsUrl: 'wss://new.invalid/other', accessToken: 'explicit-token' });
	assert.equal(getConfig().qq.accessToken, 'explicit-token');
	await call(path, { clearToken: true });
	assert.equal(getConfig().qq.accessToken, '');
	assert.equal(restarts, 4);
});

test('Bili panel preserves unedited instance layers when editing a nested setting', async t => {
	let restarts = 0;
	const bili = { status: () => ({}), restart() { restarts++; } };
	const { call, patches, getConfig } = panel(t, {
		bili: { browse: { playback: { enabled: true, maxMinutes: 7 }, frames: true } }
	}, { bili });
	const path = '/channels/bili-config';
	await call(path, { enabled: true }, 'cross-site');
	await call(path, { browse: { playback: { enabled: false, rate: 30 } } });
	assert.deepEqual(patches, [{ bili: { browse: { playback: { enabled: false, rate: 4 } } } }]);
	assert.equal(getConfig().bili.browse.playback.maxMinutes, 7);
	assert.equal(getConfig().bili.browse.frames, true);
	assert.equal(restarts, 0);
	await call(path, { enabled: true });
	assert.equal(restarts, 1);
	assert.equal((await call('/channels/state')).bili.browse.deepVideo, false);
});

test('Bili login keeps candidates isolated and logout invalidates a QR verification in progress', async t => {
	const checking = Promise.withResolvers();
	const release = Promise.withResolvers();
	let restarts = 0;
	const home = mkdtempSync(join(tmpdir(), 'zhaoyue-test-auth-'));
	const biliClient = new BiliClient({
		authPath: join(home, 'test-auth.json'),
		fetchImpl: async (url, options) => {
			if (url.includes('/qrcode/generate')) return Response.json({ code: 0, data: { url: 'https://example.invalid/scan', qrcode_key: 'private-challenge' } });
			if (url.includes('/qrcode/poll')) return Response.json({ data: {
				code: 0, url: 'https://example.invalid/?SESSDATA=candidate&bili_jct=csrf&DedeUserID=2'
			} });
			assert.ok(url.endsWith('/nav'));
			if (options.headers.Cookie.includes('SESSDATA=first')) return Response.json({ code: 0, data: { isLogin: true, mid: 1 } });
			if (options.headers.Cookie.includes('SESSDATA=invalid')) return Response.json({ code: -101, data: { isLogin: false } });
			assert.match(options.headers.Cookie, /SESSDATA=candidate/);
			checking.resolve();
			await release.promise;
			return Response.json({ code: 0, data: { isLogin: true, mid: 2 } });
		}
	});
	const { call } = panel(t, {}, { biliClient, bili: { restart() { restarts++; } } }, home);
	const login = await call('/bili/cookie', { cookie: 'SESSDATA=first; bili_jct=csrf; DedeUserID=1; buvid3=test' });
	assert.equal(login.uid, '1');
	assert.equal(statSync(biliClient.authPath).mode & 0o777, 0o600);
	const rejected = await call('/bili/cookie', { cookie: 'SESSDATA=invalid; bili_jct=csrf; DedeUserID=2' });
	assert.equal(rejected.ok, false);
	assert.equal(biliClient.authInvalid, false);
	const challenge = await call('/bili/qr/start', {});
	assert.equal(challenge.ok, true);
	assert.doesNotMatch(JSON.stringify(challenge), /private-challenge/);
	const poll = call('/bili/qr/poll', {});
	await checking.promise;
	assert.equal(biliClient.uid, '1');
	assert.match(biliClient.cookieHeader(), /SESSDATA=first/);
	await call('/bili/logout', {});
	release.resolve();
	assert.equal((await poll).status, 'expired');
	assert.equal((await call('/bili/qr/poll', {})).status, 'expired');
	assert.equal(biliClient.loggedIn, false);
	assert.equal(existsSync(biliClient.authPath), false);
	assert.equal(restarts, 2);
});

test('concurrent Bili QR polls share verification and apply a successful login exactly once', async t => {
	const checking = Promise.withResolvers();
	const release = Promise.withResolvers();
	const home = mkdtempSync(join(tmpdir(), 'zhaoyue-test-auth-'));
	let polls = 0;
	const biliClient = new BiliClient({
		authPath: join(home, 'test-auth.json'),
		fetchImpl: async url => {
			if (url.includes('/qrcode/generate')) return Response.json({ code: 0, data: { url: 'https://example.invalid/scan', qrcode_key: 'one' } });
			if (url.includes('/qrcode/poll')) return Response.json({ data: ++polls === 1
				? { code: 0, url: 'https://example.invalid/?SESSDATA=candidate&bili_jct=csrf&DedeUserID=2' }
				: { code: 86038 } });
			if (url.endsWith('/finger/spi')) return Response.json({ code: 0, data: { b_3: 'test' } });
			assert.ok(url.endsWith('/nav'));
			checking.resolve();
			await release.promise;
			return Response.json({ code: 0, data: { isLogin: true, mid: 2 } });
		}
	});
	const effects = [];
	const { call, gateway } = panel(t, {}, { biliClient, bili: { restart(options) { effects.push(options); } } }, home);
	gateway.ownerNotices = { reconcile() { effects.push('reconcile'); } };
	await call('/bili/qr/start', {});
	const first = call('/bili/qr/poll', {});
	await checking.promise;
	const second = call('/bili/qr/poll', {});
	await new Promise(resolve => setImmediate(resolve));
	release.resolve();
	const results = await Promise.all([first, second]);
	assert.deepEqual(results.map(r => r.status), ['ok', 'ok']);
	assert.deepEqual(results[0], results[1]);
	assert.equal(biliClient.uid, '2');
	assert.equal((await call('/bili/qr/poll', {})).status, 'expired');
	assert.equal(polls, 1);
	assert.deepEqual(effects, ['reconcile', { newLogin: true }]);
});

test('Bili QR retries transient errors and pending scans, and ignores an expired poll after a new scan', async t => {
	let now = Date.now();
	t.mock.method(Date, 'now', () => now);
	const late = Promise.withResolvers();
	let starts = 0;
	let polls = 0;
	const biliClient = {
		qrStart() { return { url: 'https://example.invalid/scan', key: String(++starts) }; },
		async qrPoll(key, current) {
			polls++;
			if (polls === 1) throw new Error('transient');
			if (polls === 2) return { status: 'waiting' };
			if (key === '1') {
				await late.promise;
				assert.equal(current(), false);
				return { status: 'expired' };
			}
			return { status: 'scanned' };
		}
	};
	const { call } = panel(t, {}, { biliClient, bili: { restart: assert.fail } });
	await call('/bili/qr/start', {});
	assert.equal((await call('/bili/qr/poll', {})).error, 'transient');
	assert.equal((await call('/bili/qr/poll', {})).status, 'waiting');
	const old = call('/bili/qr/poll', {});
	now += 171_000;
	assert.equal((await call('/bili/qr/poll', {})).status, 'expired');
	await call('/bili/qr/start', {});
	assert.equal((await call('/bili/qr/poll', {})).status, 'scanned');
	late.resolve();
	assert.equal((await old).status, 'expired');
	assert.equal((await call('/bili/qr/poll', {})).status, 'scanned');
	assert.equal(polls, 5);
});

test('Bili QR challenges are local to one panel and late generations cannot replace a new scan', async t => {
	const late = Promise.withResolvers();
	const polls = [];
	let starts = 0;
	const biliClient = {
		qrStart() { return ++starts === 1 ? late.promise : { url: 'https://example.invalid/scan', key: 'second' }; },
		qrPoll(key) { polls.push(key); return { status: 'scanned' }; }
	};
	const a = panel(t, {}, { biliClient });
	const b = panel(t, {}, { biliClient });
	const old = a.call('/bili/qr/start', {});
	await a.call('/bili/qr/start', {});
	late.resolve({ url: 'https://example.invalid/scan', key: 'first' });
	assert.equal((await old).ok, false);
	assert.equal((await b.call('/bili/qr/poll', {})).status, 'expired');
	assert.equal((await a.call('/bili/qr/poll', {})).status, 'scanned');
	assert.deepEqual(polls, ['second']);
});

test('a background renewal and verification cannot revive credentials after logout', async t => {
	const { home } = panel(t);
	const refreshing = Promise.withResolvers(), response = Promise.withResolvers();
	const authPath = join(home, 'test-auth.json');
	const client = new BiliClient({ authPath, fetchImpl: async url => {
		if (url.includes('/correspond/')) return new Response('<div id="1-name">test</div>');
		if (url.endsWith('/cookie/refresh')) {
			refreshing.resolve();
			await response.promise;
			return Response.json({ code: 0, data: {} }, { headers: [['Set-Cookie', 'SESSDATA=new'], ['Set-Cookie', 'bili_jct=new']] });
		}
		assert.ok(url.endsWith('/nav'));
		await response.promise;
		return Response.json({ code: 0, data: { isLogin: true, uname: 'previous' } });
	} });
	client.auth = { uid: '1', cookies: { SESSDATA: 'old', bili_jct: 'old', buvid3: 'fixture' }, refreshToken: '1234567890abcdef' };
	client.saveAuth();
	const verify = client.verify();
	const renew = client.maybeRenew({ force: true });
	await refreshing.promise;
	client.logout();
	response.resolve();
	assert.equal(await verify, false);
	assert.equal(await renew, 'skipped');
	assert.equal(client.uid, '');
	assert.equal(client.renew.checkedAt, 0);
	assert.equal(existsSync(authPath), false);
});

test('B 站离线积压跨页拉到最后一条，重复边界、本人发出和系统消息只推进游标', async t => {
	const { db, home } = panel(t);
	const received = [], cursors = [];
	const now = Date.now() * 1000;
	const client = new BiliClient({ authPath: join(home, 'test-auth.json'), fetchImpl: async url => {
		const { pathname, searchParams } = new URL(url);
		if (pathname.endsWith('/new_sessions')) {
			const session_list = Number(searchParams.get('begin_ts')) >= now ? [] :
				[{ session_type: 1, session_ts: now, talker_id: 8, ack_seqno: 2, last_msg: { msg_seqno: 48 } }];
			return Response.json({ code: 0, data: { session_list } });
		}
		assert.ok(pathname.endsWith('/fetch_session_msgs'));
		assert.equal(searchParams.get('talker_id'), '8');
		assert.equal(searchParams.get('size'), '20');
		const cursor = Number(searchParams.get('begin_seqno'));
		cursors.push(cursor);
		// A page may be returned newest first and include the boundary.
		const messages = Array.from({ length: Math.min(20, 49 - cursor) }, (_, i) => cursor + i).reverse()
			.map(seq => ({ msg_seqno: seq, sender_uid: seq === 24 ? 1 : 8,
				msg_type: seq === 41 ? 18 : 1, content: { content: '消息' + seq } }));
		return Response.json({ code: 0, data: { messages } });
	} });
	client.auth = { uid: '1', cookies: { SESSDATA: 'fixture', bili_jct: 'fixture', buvid3: 'fixture' } };
	client.setAuthorization('verified');
	client.userName = async () => 'fixture';
	const channel = new BiliChannel({ client, db, getConfig: () => ({ enabled: true }), onMessage: m => received.push(+m.messageId) });
	await channel.pollOnce();
	await channel.pollOnce();
	assert.deepEqual(cursors, [2, 21, 40]);
	assert.deepEqual(received, Array.from({ length: 46 }, (_, i) => i + 3).filter(n => ![24, 41].includes(n)));
	assert.equal(getKv(db, 'bili.inbox.1.cursor.8'), 48);
	assert.equal(getKv(db, 'bili.inbox.1.sessionTs'), now);
});

test('B 站积压每轮每人最多取五页，下轮从已处理的序号继续', async t => {
	const { db } = panel(t);
	const received = [], starts = [];
	const now = Date.now() * 1000;
	const client = {
		loggedIn: true, uid: '1', userName: async () => 'fixture',
		newSessions: async since => {
			starts.push(since);
			return since >= now ? [] : [{ session_type: 1, session_ts: now, talker_id: 8, max_seqno: 105 }];
		},
		async fetchMessages(talker, cursor, size) {
			return Array.from({ length: Math.min(size, 105 - cursor) }, (_, i) =>
				({ msg_seqno: cursor + i + 1, sender_uid: talker, msg_type: 1, content: { content: '合成' } }));
		}
	};
	const channel = new BiliChannel({ client, db, getConfig: () => ({ enabled: true }), onMessage: m => received.push(+m.messageId) });
	await channel.pollOnce();
	assert.equal(received.length, 100);
	assert.equal(getKv(db, 'bili.inbox.1.sessionTs'), starts[0]);
	await channel.pollOnce();
	assert.deepEqual(starts, [starts[0], starts[0]]);
	assert.deepEqual(received, Array.from({ length: 105 }, (_, i) => i + 1));
	assert.equal(getKv(db, 'bili.inbox.1.sessionTs'), now);
});

test('B 站分页无进展或后页失败，不跳过未读页也不重复分发前页', async t => {
	const { db } = panel(t);
	const received = [], cursors = [];
	const now = Date.now() * 1000;
	setKv(db, 'bili.inbox.1.sessionTs', 123);
	const client = {
		loggedIn: true, uid: '1', userName: async () => 'fixture',
		newSessions: async since => since >= now ? [] :
			[{ session_type: 1, session_ts: now, talker_id: 8, max_seqno: 23 }],
		async fetchMessages(talker, cursor, size) {
			cursors.push(cursor);
			if (cursors.length === 2) throw Error('network');
			if (cursors.length === 3) return [{ msg_seqno: cursor }];
			return Array.from({ length: Math.min(size, 23 - cursor) }, (_, i) =>
				({ msg_seqno: cursor + i + 1, sender_uid: talker, msg_type: 1, content: { content: '合成' } }));
		}
	};
	const channel = new BiliChannel({ client, db, getConfig: () => ({ enabled: true }), onMessage: m => received.push(+m.messageId) });
	for (let n = 0; n < 2; n++) {
		await channel.pollOnce();
		assert.equal(getKv(db, 'bili.inbox.1.cursor.8'), 20);
		assert.equal(getKv(db, 'bili.inbox.1.sessionTs'), 123);
	}
	await channel.pollOnce();
	assert.deepEqual(cursors, [0, 20, 20, 20]);
	assert.deepEqual(received, Array.from({ length: 23 }, (_, i) => i + 1));
	assert.equal(getKv(db, 'bili.inbox.1.sessionTs'), now);
});

test('Bili inbox binds old cursors once and discards a late page after switching accounts', async t => {
	const { db } = panel(t);
	const received = [], cursors = [];
	const now = Date.now() * 1000;
	setKv(db, 'bili.cursor.8', 7);
	setKv(db, 'bili.sessionTs', 123);
	const client = {
		loggedIn: true, uid: '1', userName: async () => 'test',
		newSessions: async () => [{ session_type: 1, session_ts: now, talker_id: 8, ack_seqno: 2 }],
		async fetchMessages(talkerId, cursor) {
			cursors.push(cursor);
			return [{ msg_type: 1, sender_uid: talkerId, msg_seqno: cursor + 1, content: { content: 'test' } }];
		}
	};
	const channel = new BiliChannel({ client, db, getConfig: () => ({ enabled: true }), onMessage: m => received.push(m.messageId) });
	await channel.pollOnce();
	client.uid = '2';
	await channel.pollOnce();
	assert.deepEqual(cursors, [7, 2]);
	assert.deepEqual(received, ['8', '3']);
	assert.equal(getKv(db, 'bili.inbox.1.cursor.8'), 8);
	assert.equal(getKv(db, 'bili.inbox.2.cursor.8'), 3);
	const page = Promise.withResolvers();
	client.newSessions = () => page.promise;
	const pending = channel.pollOnce();
	channel.stop();
	client.uid = '1';
	page.resolve([{ session_type: 1, session_ts: now + 1, talker_id: 8 }]);
	await pending;
	assert.deepEqual(cursors, [7, 2]);
	assert.equal(getKv(db, 'bili.inbox.2.sessionTs'), now);
});

test('QQ 与 B 站仅主人开关默认关闭，分别保存、清空主人账号和解除，保留旧设置', async t => {
	const { call, patches, getConfig } = panel(t, { qq: { allGroups: true }, bili: { allowList: ['3'] } });
	for (const [platform, key, id] of [['qq', 'masterQqUin', '12345'], ['bili', 'masterUid', '345']]) {
		const path = '/channels/' + platform + '-config';
		const state = async () => (await call('/channels/state'))[platform].ownerOnly;
		assert.equal(await state(), false);
		assert.equal((await call(path, { ownerOnly: true })).ok, true);
		assert.deepEqual(patches.at(-1), { [platform]: { ownerOnly: true } });
		await call(path, { [key]: id });
		await call(path, { [key]: '' });
		assert.equal(await state(), true);
		assert.equal((platform === 'qq' ? getConfig() : getConfig().bili)[key], '');
		await call(path, { ownerOnly: false });
		assert.equal(await state(), false);
	}
	assert.equal(getConfig().qq.allGroups, true);
	assert.deepEqual(getConfig().bili.allowList, ['3']);
});

test('仅主人 B 站不拉取访客内容和昵称，主人未配置时不轮询私信，切换时丢弃在途页面', async t => {
	const { db } = panel(t);
	const cfg = { enabled: true, ownerOnly: true, masterUid: '' };
	const calls = [];
	const client = {
		loggedIn: true, uid: '1',
		newSessions: async () => {
			calls.push('list');
			return [8, 9].map(id => ({ session_type: 1, session_ts: Date.now() * 1000, talker_id: id }));
		},
		fetchMessages: async id => {
			calls.push('page:' + id);
			return [{ msg_type: 1, sender_uid: id, msg_seqno: 1, content: { content: 'test' } }];
		},
		userName: async id => { calls.push('name:' + id); return 'test'; },
		updateAck: async id => calls.push('ack:' + id)
	};
	const channel = new BiliChannel({ client, db, getConfig: () => cfg, onMessage: m => calls.push('msg:' + m.userId) });
	await channel.pollOnce();
	assert.deepEqual(calls, []);
	cfg.masterUid = '8';
	await channel.pollOnce();
	await channel.ack('9', 1);
	await channel.ack('8', 1);
	assert.deepEqual(calls, ['list', 'page:8', 'name:8', 'msg:8', 'ack:8']);
	assert.equal(getKv(db, 'bili.inbox.1.cursor.9', null), null);
	client.fetchMessages = async () => { cfg.masterUid = '9'; return [{ sender_uid: 8, msg_seqno: 2 }]; };
	await channel.pollOnce();
	assert.deepEqual(calls.slice(5), ['list']);
});

test('面板通知历史只允许同源读取，B 站自检与面板使用相同的已验证状态', async t => {
	const cfg = { qq: { enabled: false }, bili: { enabled: true }, douyin: { enabled: false } };
	const client = { hasCredentials: true, loggedIn: true, authInvalid: true, uid: '1', auth: {} };
	const bili = new BiliChannel({ client, getConfig: () => cfg.bili });
	bili.running = true;
	const { call, gateway } = panel(t, cfg, { bili });
	const rows = [{ source: 'bili', reason: '授权已失效', notice: 'pending' }];
	gateway.ownerNotices = { history: () => rows };
	assert.deepEqual((await call('/inspector/owner-notices')).items, rows);
	assert.equal((await call('/inspector/owner-notices', undefined, 'cross-site')).ok, false);
	const allowed = await call('/channels/state');
	assert.equal(allowed.bili.health, 'invalid');
	assert.equal(allowed.bili.loggedIn, false);
	let items = (await call('/diagnose')).items;
	assert.equal(items.find(item => item.key === 'channels').ok, false);
	assert.equal(items.find(item => item.key === 'bili').detail, allowed.bili.healthLabel);
	assert.ok(!items.some(item => item.key === 'qq' && !item.ok));
	client.authInvalid = false;
	client.renewStatus = () => ({ renewError: 'test-private-response' });
	items = (await call('/diagnose')).items;
	assert.equal(items.find(item => item.key === 'bili').ok, false);
	assert.match(items.find(item => item.key === 'channels').detail, /续期失败/);
	assert.doesNotMatch(JSON.stringify([items, (await call('/channels/state')).bili]), /test-private-response/);
	client.renewStatus = () => ({});
	items = (await call('/diagnose')).items;
	assert.equal(items.find(item => item.key === 'channels').ok, true);
	assert.equal(items.find(item => item.key === 'bili').ok, true);
	cfg.bili.enabled = false;
	client.authInvalid = true;
	items = (await call('/diagnose')).items;
	assert.equal(items.find(item => item.key === 'channels').ok, true);
	assert.ok(!items.some(item => item.key === 'bili' && !item.ok));
});

test('纯 Web 引导只要求模型和活动主会话，旧绑定可在独立的会话页确认', async t => {
	let model = null, anchor;
	const candidate = { sessionId: 'web-1', title: '旧对话', status: 'archived' };
	const bindings = [];
	const channel = { status() { assert.fail('未启用的渠道无需登录检查'); } };
	const { call, gateway, getConfig, patches } = panel(t, {}, { channel, bili: channel }, undefined, {
		persona: { name: '星星', staticText: 'HIDDEN' },
		llmRouter: { hostDefault: () => model, providers: () => [{ id: 'test' }] }
	});
	Object.assign(gateway, {
		ownerAnchorSession(options) { assert.deepEqual(options, { remember: false }); return anchor; },
		ownerBindingTarget: () => 'owner:master',
		ownerBindingSummary: () => ({
			channelId: 'private:12345', anchorSessionId: 'stale', needsSelection: !anchor,
			recentMasterSessions: [candidate], currentPermissionPreset: 'read-only', boundSchedules: []
		}),
		bindOwnerSession(sessionId, options) {
			bindings.push([sessionId, options]);
			anchor = { channel_id: 'owner:master', session_id: sessionId, status: 'active', title: '独立对话' };
			return { ok: true, sessionId };
		}
	});
	const guide = await call('/onboarding/state');
	assert.deepEqual(guide.steps.filter(s => !s.optional).map(s => s.id), ['model', 'session']);
	assert.equal(guide.steps.find(s => s.id === 'model').done, false, '仅有供应商不是已选模型');
	assert.equal(guide.steps.find(s => s.id === 'model').section, 'chat-models');
	assert.equal(guide.personaName, '星星');
	assert.equal(guide.done, false);
	assert.equal(guide.steps.find(s => s.id === 'session').needsSelection, true);
	assert.doesNotMatch(JSON.stringify(guide), /12345|web-1|HIDDEN|stale|主人 QQ|登录失效/);
	for (const id of ['qq', 'bili', 'desktop-pet', 'room']) assert.equal(guide.steps.find(s => s.id === id).optional, true);
	const { sessions } = await call('/sessions/state');
	assert.equal(sessions.ownerBinding.anchorSessionId, '');
	assert.equal(sessions.ownerBinding.needsSelection, true);
	assert.equal(sessions.targetChannel, 'owner:master');
	assert.deepEqual(sessions.ownerBinding.recentMasterSessions, [candidate]);
	assert.equal(sessions.ownerBinding.currentPermissionPreset, 'read-only');
	assert.deepEqual(patches, []);
	model = { provider: 'test', model: 'plain' };
	assert.equal((await call('/onboarding/state')).done, false);
	const body = { sessionId: candidate.sessionId, targetChannel: sessions.targetChannel };
	await call('/sessions/bind-owner', body, 'cross-site');
	assert.deepEqual(bindings, []);
	assert.ok((await call('/sessions/bind-owner', body)).ok);
	assert.deepEqual(bindings, [['web-1', { expectedChannel: 'owner:master' }]]);
	assert.equal((await call('/onboarding/state')).done, true);
	assert.equal((await call('/sessions/state')).sessions.ownerBinding.anchorTitle, anchor.title);
	assert.equal((await call('/sessions/owner-anchor')).sessionId, 'web-1');
	getConfig().masterQqUin = '12345';
	model = null;
	getConfig().chatModels = { overrides: [{ channelId: 'private:12345', provider: 'test', model: 'old' }] };
	assert.equal((await call('/onboarding/state')).done, false);
	getConfig().chatModels.overrides.push({ channelId: 'owner:master', provider: 'test', model: 'web' });
	assert.equal((await call('/onboarding/state')).done, true);
	anchor.status = 'retired';
	assert.equal((await call('/sessions/owner-anchor')).sessionId, undefined);
	assert.equal((await call('/onboarding/state')).done, false);
	assert.equal((await call('/sessions/state')).sessions.ownerBinding.anchorSessionId, '');
});
