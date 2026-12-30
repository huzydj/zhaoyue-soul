import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { getKv, setKv } from '../lib/storage/kv.js';
import { createOwnerNotices } from '../lib/owner-notices.js';
import { createSiwcHealth } from '../lib/siwc-health.js';
import { BiliChannel, BiliClient } from '../lib/channels/bilibili.js';
import { GroupAdmin } from '../lib/qq-group-admin.js';

const digest = id => createHash('sha256').update(id).digest('hex');
const tick = () => new Promise(resolve => setImmediate(resolve));

function fixture(t) {
	const db = new DatabaseSync(':memory:');
	db.exec('CREATE TABLE kv(key TEXT PRIMARY KEY, value TEXT NOT NULL)');
	const sent = [];
	const cfg = { masterQqUin: '1234567', qq: { enabled: true, groupAdmin: { enabled: true, groupId: '33445', autoApprove: false } },
		bili: { enabled: true }, douyin: { enabled: true }, ownerBrain: { route: 'siwc' } };
	const channel = { connected: true, selfId: '7654321', async send(to, parts) {
		sent.push({ to, text: parts[0].data.text });
		return String(sent.length);
	} };
	const gateway = { db, channel, getConfig: () => cfg, masterQq: () => cfg.masterQqUin, qqConfig: () => cfg.qq };
	const restart = () => {
		gateway.siwcHealth?.close();
		gateway.ownerNotices?.close();
		gateway.ownerNotices = createOwnerNotices(gateway);
		gateway.siwcHealth = createSiwcHealth(gateway);
		return gateway.ownerNotices;
	};
	t.after(() => {
		gateway.siwcHealth.close();
		gateway.ownerNotices.close();
		db.close();
	});
	return { db, sent, cfg, gateway, channel, notices: restart(), restart };
}

test('one shared ledger coalesces offline SIWC changes, keeps each transition, and does not merge unrelated alerts', async t => {
	const { gateway, channel, notices, sent, restart } = fixture(t);
	let now = Date.now();
	t.mock.method(Date, 'now', () => now);
	await notices.flush(true);
	gateway.siwcHealth.start({ enabled: true });
	gateway.siwcHealth.success('example');
	channel.connected = false;
	channel.selfId = '';
	now += 100;
	gateway.siwcHealth.fail('auth');
	now += 100;
	notices.report('bili.auth', 'B 站授权失效');
	notices.report('bili.auth', 'B 站授权失效');
	const restored = restart();
	now += 100;
	gateway.siwcHealth.fallback('unlisted_private_model');
	now += 100;
	gateway.siwcHealth.success('example');
	assert.equal(sent.length, 0);
	assert.equal(restored.countOpen(), 1);
	channel.connected = true;
	channel.selfId = '7654321';
	await Promise.all([restored.flush(true), restored.flush(true)]);
	assert.equal(sent.length, 2);
	assert.ok(sent.every(row => row.to === 'private:1234567' && row.text.startsWith('【系统通知】')));
	assert.equal(sent.filter(row => /B 站/.test(row.text)).length, 1);
	assert.equal(sent.filter(row => /恢复.*备用 API/.test(row.text)).length, 1);
	const rows = restored.history();
	const record = rows.find(row => row.source === 'siwc');
	assert.equal(record.firstAt, now - 300);
	assert.equal(record.lastSuccessAt, now - 400);
	assert.equal(record.fallbackAt, now - 100);
	assert.equal(record.recoveredAt, now);
	assert.deepEqual(record.deliveries.map(d => d.notice), ['superseded', 'superseded', 'sent']);
	assert.doesNotMatch(JSON.stringify(rows), /7654321|1234567|unlisted_private_model|recipient|sender|scope|\btext\b/);
	await restart().flush(true);
	assert.equal(sent.length, 2);
});

test('no QQ still records faults. Disabled sources do not alert or replay after being re-enabled', async t => {
	const { cfg, channel, notices, sent } = fixture(t);
	cfg.qq.enabled = false;
	notices.report('bili.auth', '失效');
	notices.report('bili.auth', null);
	assert.equal(notices.history()[0].notice, 'muted');
	cfg.qq.enabled = true;
	channel.connected = false;
	notices.report('douyin.page', '页面不可用');
	notices.report('bili.network', '网络');
	cfg.douyin.enabled = false;
	cfg.bili.enabled = false;
	notices.reconcile();
	assert.equal(notices.countOpen(), 0);
	assert.equal(notices.report('bili.auth', '失效'), false);
	assert.equal(notices.report('douyin.page', '失效'), false);
	cfg.douyin.enabled = cfg.bili.enabled = channel.connected = true;
	await notices.flush(true);
	assert.equal(sent.length, 0);
	assert.deepEqual(notices.history().filter(r => r.closedAt).map(r => r.notice), ['cancelled', 'cancelled']);
	notices.report('douyin.page', '页面不可用');
	await tick();
	assert.equal(sent.length, 1);
	assert.equal(notices.countOpen(), 1);
});

test('pending notices cannot follow a new QQ owner, QQ sender, Bili account or another QQ group', async t => {
	const { cfg, gateway, channel, notices, sent } = fixture(t);
	gateway.bili = { client: { uid: '123' } };
	await notices.flush(true);
	channel.connected = false;
	channel.selfId = '';
	notices.report('bili.auth', '授权失效');
	notices.report('group.request', '群申请', { eventId: 'abc' });
	gateway.bili.client.uid = '234';
	cfg.qq.groupAdmin.groupId = '44556';
	notices.reconcile();
	notices.report('douyin.browser', '浏览器');
	cfg.masterQqUin = '4444444';
	notices.reconcile();
	notices.report('device.offline', '设备离线');
	channel.selfId = '9999999';
	channel.connected = true;
	await notices.flush(true);
	assert.equal(sent.length, 0);
	assert.equal(notices.history().length, 4);
	assert.ok(notices.history().every(r => r.notice === 'cancelled'));
	notices.report('device.offline', null);
	await notices.flush(true);
	assert.equal(sent.length, 0);
});

test('recovery wins over a late refusal and published receipts apply only to the corresponding send', async t => {
	const { notices, channel, sent } = fixture(t);
	t.mock.timers.enable({ apis: ['setTimeout'] });
	const late = Promise.withResolvers();
	const send = channel.send;
	channel.send = () => late.promise;
	notices.report('bili.auth', '授权失效');
	channel.send = send;
	notices.report('bili.auth', null);
	await tick();
	late.reject(Error('retcode 42'));
	await tick();
	t.mock.timers.tick(60_000);
	assert.equal(sent.length, 1);
	assert.equal(notices.history()[0].notice, 'sent');
	assert.deepEqual(notices.history()[0].deliveries.map(d => d.notice), ['failed', 'sent']);
});

test('a crash between OneBot submission and response stays unknown after restart', async t => {
	const { notices, restart, channel } = fixture(t);
	const request = Promise.withResolvers();
	let calls = 0;
	channel.send = () => { calls++; return request.promise; };
	notices.report('bili.auth', '授权失效');
	assert.equal(notices.history()[0].notice, 'sending');
	assert.equal(calls, 1);
	const fresh = restart();
	await fresh.flush(true);
	request.resolve('id');
	await tick();
	assert.equal(fresh.history()[0].notice, 'unknown');
	fresh.report('bili.auth', '授权失效');
	await fresh.flush(true);
	assert.equal(calls, 1);
});

test('repeated SIWC faults after recovery or route disable begin new incidents, even in the same millisecond', async t => {
	const { cfg, gateway, notices, sent } = fixture(t);
	const now = Date.now();
	t.mock.method(Date, 'now', () => now);
	const health = gateway.siwcHealth;
	health.fail('auth');
	health.success('example');
	health.fail('auth');
	assert.equal(notices.history().length, 2);
	cfg.ownerBrain.route = 'api';
	notices.reconcile();
	assert.equal(notices.countOpen(), 0);
	cfg.ownerBrain.route = 'siwc';
	health.fail('auth');
	await tick();
	assert.equal(sent.length, 4);
	assert.equal(notices.history().length, 3);
	assert.equal(notices.countOpen(), 1);
	assert.equal(health.status().notice, 'sent');
});

test('only a strictly older SIWC quota observation is superseded by confirmed inference', async t => {
	const { gateway, sent, restart } = fixture(t);
	let now = Date.now();
	t.mock.method(Date, 'now', () => now);
	const blockedAt = now;
	gateway.siwcHealth.fail('quota');
	await tick();
	now += 3_601_000;
	gateway.siwcHealth.success('example', 'web');
	await tick();
	const notices = restart();
	gateway.siwcHealth.start({ enabled: true, observation: { blockedAt } });
	await tick();
	assert.equal(notices.countOpen(), 0);
	assert.equal(sent.length, 2);
	assert.equal(gateway.siwcHealth.status().recoveredAt, now);
	gateway.siwcHealth.start({ enabled: true, observation: { blockedAt: now } });
	gateway.siwcHealth.start({ enabled: true, observation: { blockedAt: now } });
	await tick();
	assert.equal(notices.countOpen(), 1);
	assert.equal(sent.length, 3);
	assert.equal(gateway.siwcHealth.status().failureAt, now);
});

for (const prior of ['recovered', 'closed', 'temporary']) {
	test(`a persisted quota block at startup is not suppressed by a ${prior} SIWC failure`, async t => {
		const { gateway, cfg, sent, notices, restart } = fixture(t);
		let now = Date.now();
		t.mock.method(Date, 'now', () => now);
		gateway.siwcHealth.fail(prior === 'temporary' ? 'temporary' : 'disconnected');
		if (prior === 'recovered') gateway.siwcHealth.success('example');
		if (prior === 'closed') {
			cfg.ownerBrain.route = 'api';
			notices.reconcile();
			cfg.ownerBrain.route = 'siwc';
		}
		await tick();
		const before = sent.length;
		now += 1_000;
		const status = { enabled: true, observation: { blockedAt: now } };
		now += 1_000;
		const fresh = restart();
		gateway.siwcHealth.start(status);
		gateway.siwcHealth.start(status);
		await tick();
		assert.equal(gateway.siwcHealth.status().reason, 'quota');
		assert.equal(fresh.countOpen(), 1);
		if (prior !== 'temporary') assert.equal(gateway.siwcHealth.status().failureAt, status.observation.blockedAt);
		assert.equal(sent.length, before + 1);
		assert.match(sent.at(-1).text, /用量上限/);
	});
}

for (const [reason, pattern] of [['auth', /授权已失效/], ['quota', /用量上限/]]) {
	test(`a scoped catalog failure cannot mask a SIWC ${reason} incident or block recovery`, async t => {
		const { gateway, db, sent, restart, notices } = fixture(t);
		gateway.siwcHealth.fail(reason);
		gateway.siwcHealth.fail('catalog', 'qq');
		assert.match(gateway.siwcHealth.status().message, pattern);
		gateway.siwcHealth.fail(reason);
		await tick();
		assert.equal(sent.length, 1);
		assert.match(sent[0].text, pattern);
		assert.match(notices.history()[0].reason, pattern);
		assert.equal(getKv(db, 'siwc.health').catalogScopes, undefined);
		restart();
		gateway.siwcHealth.start({ enabled: true });
		assert.match(gateway.siwcHealth.status().message, pattern);
		gateway.siwcHealth.success('example', 'web');
		assert.ok(gateway.siwcHealth.status().recoveredAt);
		assert.equal(sent.length, 2);
		assert.match(sent.at(-1).text, /恢复/);
	});
}

test('a legacy auth incident with stale catalog scopes stays actionable even with a startup quota observation', async t => {
	const { gateway, db, channel, cfg, sent, restart } = fixture(t);
	const now = Date.now();
	setKv(db, 'siwc.health', { expected: true, reason: 'auth', failureAt: now - 1_000, catalogScopes: ['qq'],
		sender: digest(channel.selfId), recipient: digest(cfg.masterQqUin), notice: 'pending' });
	const fresh = restart();
	gateway.siwcHealth.start({ enabled: true, observation: { blockedAt: now - 2_000 } });
	await tick();
	assert.equal(sent.length, 1);
	assert.match(sent[0].text, /授权已失效/);
	assert.match(fresh.history()[0].reason, /授权已失效/);
	assert.equal(getKv(db, 'siwc.health').catalogScopes, undefined);
	gateway.siwcHealth.success('example', 'web');
	assert.equal(fresh.countOpen(), 0);
});

test('a legacy SIWC send interrupted before its receipt is unknown on the first migration and never replayed', async t => {
	const { db, gateway, channel, cfg, restart, sent } = fixture(t);
	setKv(db, 'siwc.health', { expected: true, reason: 'auth', failureAt: Date.now() - 1_000,
		sender: digest(channel.selfId), recipient: digest(cfg.masterQqUin), notice: 'sending' });
	for (let i = 0; i < 2; ++i) {
		const fresh = restart();
		gateway.siwcHealth.start({ enabled: true });
		await fresh.flush(true);
		assert.equal(gateway.siwcHealth.status().notice, 'unknown');
		assert.deepEqual(fresh.history().map(r => r.notice), ['unknown']);
		assert.equal(getKv(db, 'owner.notices').rows[0].deliveries[0].notice, 'unknown');
		assert.equal(sent.length, 0);
	}
});

test('an offline upgrade carries the last verified sender forward, even without an earlier SIWC incident', async t => {
	const { db, restart, channel, sent } = fixture(t);
	setKv(db, 'siwc.health', { expected: true, lastLogin: digest(channel.selfId) });
	channel.connected = false;
	channel.selfId = '';
	const next = restart();
	next.report('bili.auth', '失效');
	channel.connected = true;
	channel.selfId = '4567890';
	await next.flush(true);
	assert.equal(sent.length, 0);
	assert.equal(next.history()[0].notice, 'cancelled');
});

test('a failed durable pre-send write prevents submission', async t => {
	const { db, notices, sent } = fixture(t);
	db.exec("CREATE TRIGGER refuse BEFORE UPDATE ON kv WHEN NEW.key = 'owner.notices' BEGIN SELECT RAISE(ABORT, 'test'); END;");
	notices.report('bili.auth', '授权失效');
	await tick();
	assert.equal(sent.length, 0);
	db.exec('DROP TRIGGER refuse');
	await notices.flush();
	assert.equal(sent.length, 1);
});

test('migration preserves SIWC pending retry deadlines and old channel markers never identify confirmed sends', async t => {
	const { db, channel, cfg, restart, sent } = fixture(t);
	const now = Date.now();
	t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
	setKv(db, 'notice.sent', { 'bili.auth': now - 20, 'group-admin:random': now, 'douyin.login': now - 91 * 86400_000 });
	setKv(db, 'siwc.health', { expected: true, reason: 'quota', failureAt: now - 50, lastLogin: digest(channel.selfId),
		recipient: digest(cfg.masterQqUin), notice: 'pending', retries: 2, retryAt: now + 10_000 });
	const next = restart();
	await next.flush();
	assert.equal(sent.length, 0);
	assert.equal(getKv(db, 'notice.sent'), null);
	assert.equal(getKv(db, 'siwc.health').notice, undefined);
	assert.equal(next.history().length, 2);
	assert.equal(next.history().find(r => r.source === 'bili').notice, 'unknown');
	channel.send = async () => { sent.push('failed'); throw Error('QQ retcode 9'); };
	t.mock.timers.tick(9_999);
	assert.equal(sent.length, 0);
	t.mock.timers.tick(1);
	await Promise.resolve();
	assert.equal(sent.length, 1);
	assert.equal(next.history().find(r => r.source === 'siwc').deliveries[0].retries, 3);
	const last = restart();
	await last.flush();
	t.mock.timers.tick(30_000);
	await Promise.resolve();
	assert.equal(sent.length, 2);
	assert.equal(last.history().find(r => r.source === 'siwc').notice, 'failed');
});

test('legacy ambiguous SIWC is not retried. A subsequent real recovery is a separate send', async t => {
	const { gateway, db, cfg, restart, sent } = fixture(t);
	setKv(db, 'siwc.health', { expected: true, reason: 'auth', failureAt: Date.now() - 3_000,
		recipient: digest(cfg.masterQqUin), notice: 'unknown' });
	const next = restart();
	gateway.siwcHealth.start({ enabled: false, available: true });
	await next.flush(true);
	assert.equal(sent.length, 0);
	assert.equal(gateway.siwcHealth.status().notice, 'unknown');
	gateway.siwcHealth.success('example');
	await tick();
	assert.equal(sent.length, 1);
	assert.match(sent[0].text, /恢复/);
	assert.deepEqual(next.history()[0].deliveries.map(d => d.notice), ['unknown', 'sent']);
});

test('one group request has a stable event identity across redelivery and an offline decision', async t => {
	const { db, cfg, sent, channel, notices } = fixture(t);
	const admin = new GroupAdmin({
		db, getConfig: () => cfg.qq.groupAdmin, call: async () => {},
		notifyMaster: (text, eventId) => notices.report('group.request', text, { eventId })
	});
	const request = { post_type: 'request', request_type: 'group', group_id: '33445', user_id: '11111', flag: 'private-flag' };
	channel.connected = false;
	await admin.handleRequestEvent(request);
	await admin.handleRequestEvent(request);
	await admin.decide(true);
	await admin.handleRequestEvent(request);
	channel.connected = true;
	await notices.flush(true);
	assert.equal(sent.length, 1);
	assert.match(sent[0].text, /已同意/);
	assert.deepEqual(notices.history()[0].deliveries.map(d => d.notice), ['superseded', 'sent']);
	assert.doesNotMatch(JSON.stringify(getKv(db, 'owner.notices')), /private-flag/);
});

test('closed history expires and stays bounded while unresolved incidents remain', t => {
	const { cfg, notices, restart } = fixture(t);
	cfg.qq.enabled = false;
	let now = Date.now();
	t.mock.method(Date, 'now', () => now);
	notices.report('plugin.health', '设备断开');
	for (let i = 0; i < 130; i++) {
		notices.report('plugin.event', '完成', { eventId: 'tick-' + i });
		now++;
	}
	assert.equal(notices.history().length, 121);
	now += 91 * 86400_000;
	const restored = restart();
	assert.equal(restored.history().length, 1);
	assert.equal(restored.countOpen(), 1);
});

function biliFixture(t, options = {}) {
	const f = fixture(t);
	const dir = mkdtempSync(join(tmpdir(), 'bili-notices-'));
	const runtime = {
		auth: true, error: false, pollError: false, pollRejected: false, renewError: false, calls: []
	};
	const fetchImpl = async url => {
		runtime.calls.push(url);
		if (url.endsWith('/nav')) {
			if (runtime.error) throw Error('synthetic private network error');
			return Response.json({ code: runtime.auth ? 0 : -101, data: { isLogin: runtime.auth } });
		}
		if (url.includes('new_sessions')) {
			if (runtime.pollError) throw Error('synthetic poll details');
			return Response.json({ code: runtime.pollRejected ? -101 : 0, data: { session_list: [] } });
		}
		if (url.includes('/cookie/info')) {
			if (runtime.renewError) throw Error('synthetic private renewal error');
			return Response.json({ code: 0, data: { refresh: false } });
		}
		throw Error('unexpected URL');
	};
	const client = new BiliClient({ authPath: join(dir, 'auth.json'), fetchImpl });
	client.auth.cookies = options.empty ? {} : { SESSDATA: 'fixture', bili_jct: 'fixture', DedeUserID: '123', buvid3: 'fixture' };
	if (options.renew) client.auth.refreshToken = 'r'.repeat(24);
	const bili = f.gateway.bili = new BiliChannel({ client, db: f.db, getConfig: () => f.cfg.bili,
		notify: (...args) => f.gateway.ownerNotices.report(...args) });
	t.after(() => {
		bili.stop();
		rmSync(dir, { recursive: true, force: true });
	});
	return { ...f, bili, client, runtime };
}

function toggleBili({ cfg, notices, bili }, enabled) {
	cfg.bili.enabled = enabled;
	notices.reconcile();
	bili.restart();
}

test('Bili re-enable waits for the current check and never replays the prior authorization result', async t => {
	const f = biliFixture(t);
	const { bili, runtime, notices, sent } = f;
	runtime.auth = false;
	bili.start();
	await tick();
	assert.equal(sent.length, 1);
	toggleBili(f, false);
	assert.equal(notices.countOpen(), 0);
	runtime.auth = true;
	toggleBili(f, true);
	assert.equal(bili.status().health, 'unverified');
	await tick();
	assert.equal(bili.status().health, 'online');
	assert.equal(sent.length, 1, 'an old failure must not cause a fresh failure and recovery');
	toggleBili(f, false);
	runtime.auth = false;
	toggleBili(f, true);
	assert.equal(bili.status().health, 'unverified');
	assert.equal(bili.connected, false);
	await tick();
	assert.equal(bili.status().health, 'invalid');
	assert.equal(sent.length, 2);
});

test('a late -101 from the disabled Bili client cannot veto the new verification or block polling', async t => {
	const f = biliFixture(t);
	const { bili, client, runtime, sent } = f;
	const old = Promise.withResolvers();
	const fetch = client.fetch;
	client.fetch = () => old.promise;
	bili.start();
	await tick();
	toggleBili(f, false);
	client.fetch = fetch;
	toggleBili(f, true);
	await tick();
	assert.equal(bili.status().health, 'online');
	old.resolve(Response.json({ code: -101, data: { isLogin: false } }));
	await tick();
	await bili.pollOnce();
	assert.ok(runtime.calls.some(url => url.includes('new_sessions')));
	assert.equal(bili.status().health, 'online');
	assert.equal(sent.length, 0);
});

test('a previous Bili poll cannot occupy or release the new polling slot after restart', async t => {
	const f = biliFixture(t);
	const { bili, client, sent } = f;
	const old = Promise.withResolvers(), current = Promise.withResolvers();
	const fetch = client.fetch;
	let requests = 0;
	client.fetch = url => {
		if (!url.includes('new_sessions')) return fetch(url);
		return ++requests === 1 ? old.promise : current.promise;
	};
	bili.start();
	await tick();
	const first = bili.pollOnce();
	toggleBili(f, false);
	toggleBili(f, true);
	await tick();
	const second = bili.pollOnce();
	const started = requests;
	old.resolve(Response.json({ code: -101 }));
	await first;
	const another = bili.pollOnce();
	current.resolve(Response.json({ code: 0, data: { session_list: [] } }));
	await Promise.all([second, another]);
	assert.equal(started, 2);
	assert.equal(requests, 2);
	assert.equal(bili.status().health, 'online');
	assert.equal(sent.length, 0);
});

test('a stopped device check cannot delay the new login check or report a false Bili outage', async t => {
	const f = biliFixture(t);
	const { bili, client, sent } = f;
	let now = Date.now(), checks = 0;
	t.mock.method(Date, 'now', () => now);
	delete client.auth.cookies.buvid3;
	const old = Promise.withResolvers();
	const fetch = client.fetch;
	client.fetch = (url, options) => {
		if (url.endsWith('/finger/spi')) return ++checks === 1 ? old.promise : Response.json({ code: 0, data: { b_3: 'current' } });
		if (!options.headers.Cookie.includes('buvid3=current')) return new Response('unavailable', { status: 412 });
		return fetch(url, options);
	};
	bili.start();
	await tick();
	toggleBili(f, false);
	toggleBili(f, true);
	await tick();
	const connected = bili.connected;
	old.resolve(Response.json({ code: -101 }));
	await tick();
	now += 31_000;
	await bili.pollOnce();
	assert.equal(connected, true);
	assert.equal(checks, 2);
	assert.equal(bili.status().health, 'online');
	assert.equal(sent.length, 0);
});

test('a stopped Bili renewal cannot overwrite current credentials or suppress the next check', async t => {
	const f = biliFixture(t, { renew: true });
	const { bili, client, runtime, sent } = f;
	const pending = Promise.withResolvers();
	const fetch = client.fetch;
	bili.start();
	await tick();
	client.fetch = async url => {
		if (url.includes('/cookie/info')) return Response.json({ code: 0, data: { refresh: true } });
		if (url.includes('/correspond/')) return new Response('<div id="1-name">fixture</div>');
		assert.ok(url.endsWith('/cookie/refresh'));
		return pending.promise;
	};
	const previous = bili.renewTick();
	await tick();
	assert.ok(client.renew.pending);
	toggleBili(f, false);
	client.fetch = fetch;
	toggleBili(f, true);
	await tick();
	await bili.renewTick();
	assert.ok(runtime.calls.some(url => url.includes('/cookie/info')));
	pending.resolve(Response.json({ code: 0, data: {} }, { headers: [['Set-Cookie', 'SESSDATA=late'], ['Set-Cookie', 'bili_jct=late']] }));
	await previous;
	assert.equal(client.auth.cookies.SESSDATA, 'fixture');
	assert.equal(bili.status().health, 'online');
	assert.equal(sent.length, 0);
});

test('Bili login keeps its own verified result without another check or old account alerts', async t => {
	const { bili, client, runtime, sent, notices } = biliFixture(t, { renew: true });
	const old = Promise.withResolvers();
	const fetch = client.fetch;
	bili.start();
	await tick();
	client.fetch = () => old.promise;
	const renewal = bili.renewTick();
	await tick();
	client.fetch = fetch;
	await client.adoptCookies({ SESSDATA: 'next', bili_jct: 'next', DedeUserID: '234', buvid3: 'fixture' }, '');
	notices.reconcile();
	bili.restart({ newLogin: true });
	assert.equal(bili.status().health, 'online');
	old.resolve(Response.json({ code: -101, data: {} }));
	await renewal;
	await tick();
	assert.equal(client.uid, '234');
	assert.equal(runtime.calls.length, 2);
	assert.equal(bili.status().health, 'online');
	assert.equal(sent.length, 0);
});

test('Bili credentials are not evidence of a live grant. An expired grant alerts once and blocks private polling', async t => {
	const { bili, client, runtime, sent, notices } = biliFixture(t);
	runtime.auth = false;
	assert.equal(client.loggedIn, false);
	assert.equal(client.hasCredentials, true);
	bili.start();
	assert.equal(bili.status().health, 'unverified');
	await tick();
	assert.equal(bili.status().health, 'invalid');
	assert.equal(bili.connected, false);
	assert.equal(bili.status().loggedIn, false);
	assert.equal(bili.status().hasCredentials, true);
	assert.equal(bili.status().canPoll, false);
	await bili.pollOnce();
	assert.equal(runtime.calls.length, 1);
	await client.verify();
	assert.equal(sent.length, 1);
	assert.match(sent[0].text, /授权已失效/);
	runtime.auth = true;
	await client.verify();
	bili.observe();
	assert.equal(bili.status().health, 'online');
	assert.equal(bili.connected, true);
	assert.equal(sent.length, 2);
	assert.equal(notices.countOpen(), 0);
});

test('Bili -101 during an inbox request triggers the same alarm immediately, including against a late successful nav', async t => {
	const { bili, client, runtime, sent } = biliFixture(t);
	bili.start();
	await tick();
	assert.equal(bili.status().health, 'online');
	const nav = Promise.withResolvers();
	client.nav = () => nav.promise;
	const verify = client.verify();
	runtime.pollRejected = true;
	await bili.pollOnce();
	assert.equal(bili.status().health, 'invalid');
	assert.equal(sent.length, 1);
	nav.resolve({ isLogin: true });
	assert.equal(await verify, false);
	assert.equal(bili.status().healthLabel, '授权失效');
	assert.equal(client.loggedIn, false);
});

test('Bili network failures never amount to a positive verification or invalidate credentials, and recover on a successful poll', async t => {
	const { bili, client, runtime, sent, notices } = biliFixture(t);
	let now = Date.now();
	t.mock.method(Date, 'now', () => now);
	runtime.error = true;
	bili.start();
	await tick();
	assert.equal(bili.status().health, 'network');
	assert.equal(client.authInvalid, false);
	assert.equal(client.loggedIn, false);
	assert.equal(sent.length, 0);
	runtime.pollError = true;
	await bili.pollOnce();
	assert.equal(sent.length, 0);
	now += 30_001;
	await bili.pollOnce();
	assert.equal(sent.length, 1);
	assert.match(sent[0].text, /连接连续失败/);
	assert.equal(notices.history()[0].firstAt, now - 30_001);
	assert.doesNotMatch(JSON.stringify([bili.status(), notices.history(), sent]), /synthetic/);
	runtime.pollError = false;
	await bili.pollOnce();
	assert.equal(bili.status().health, 'online');
	assert.equal(client.loggedIn, true);
	assert.equal(sent.length, 2);
	assert.match(sent[1].text, /B 站连接.*恢复/);
	assert.doesNotMatch(sent[1].text, /检查网络/);
	assert.equal(notices.countOpen(), 0);
});

test('Bili retries a failed startup verification without reading the inbox outside owner-only scope', async t => {
	const { bili, runtime, sent, cfg } = biliFixture(t);
	cfg.bili.ownerOnly = true;
	runtime.error = true;
	bili.start();
	await tick();
	assert.equal(bili.status().health, 'network');
	runtime.error = false;
	await bili.pollOnce();
	assert.equal(bili.status().health, 'online');
	assert.equal(sent.length, 0);
	assert.equal(runtime.calls.length, 2);
	assert.ok(runtime.calls.every(url => url.endsWith('/nav')));
});

test('Bili renewal can fail independently of authorization. A normal poll only restores connectivity', async t => {
	const { bili, client, runtime, notices, sent } = biliFixture(t, { renew: true });
	bili.start();
	await tick();
	runtime.renewError = true;
	await bili.renewTick();
	assert.equal(bili.status().health, 'renew_failed');
	assert.equal(bili.connected, true);
	assert.equal(bili.status().loggedIn, true);
	assert.equal(sent.length, 1);
	await bili.pollOnce();
	assert.equal(bili.status().health, 'renew_failed');
	assert.equal(notices.countOpen(), 1);
	assert.doesNotMatch(JSON.stringify([bili.status(), notices.history(), sent]), /synthetic/);
	runtime.auth = false;
	await client.verify();
	assert.equal(bili.status().health, 'invalid');
	assert.equal(notices.countOpen(), 2);
	runtime.renewError = false;
	client.renew.checkedAt = 0;
	await bili.renewTick();
	assert.equal(bili.status().health, 'invalid', 'a fresh cookie cannot clear a failed remote authorization');
	assert.deepEqual(notices.history().filter(row => !row.recoveredAt).map(row => row.key), ['bili.auth']);
	runtime.auth = true;
	await client.verify();
	bili.observe();
	assert.equal(bili.status().health, 'online');
	assert.equal(notices.countOpen(), 0);
});

test('disabled Bili performs no auth checks. A missing initial login is distinct from losing a working login', async t => {
	const { bili, client, runtime, sent, cfg } = biliFixture(t, { empty: true });
	cfg.bili.enabled = false;
	bili.start();
	await bili.renewTick();
	await bili.pollOnce();
	assert.equal(bili.status().health, 'disabled');
	assert.equal(runtime.calls.length, 0);
	cfg.bili.enabled = true;
	bili.start();
	await tick();
	assert.equal(bili.status().health, 'not_logged_in');
	assert.equal(sent.length, 0);
	client.auth.cookies = { SESSDATA: 'fixture', bili_jct: 'fixture', DedeUserID: '567', buvid3: 'fixture' };
	await bili.pollOnce();
	assert.equal(bili.status().health, 'online');
	bili.stop();
	client.auth.cookies = {};
	client.setAuthorization('pending');
	bili.start();
	await tick();
	assert.equal(bili.status().health, 'not_logged_in');
	assert.equal(sent.length, 1);
	assert.match(sent[0].text, /登录凭据丢失/);
});

test('intentional logout clears stale Bili evidence and does not report a new outage', async t => {
	const { bili, client, notices, sent } = biliFixture(t);
	bili.start();
	await tick();
	assert.equal(bili.status().health, 'online');
	client.logout();
	notices.cancel('bili');
	bili.restart({ newLogin: true });
	await tick();
	assert.equal(bili.status().health, 'not_logged_in');
	assert.equal(sent.length, 0);
	assert.equal(notices.countOpen(), 0);
});
