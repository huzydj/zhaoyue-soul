import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { apply } from '../lib/index.js';
import { insertChatSession } from '../lib/storage/sessions.js';
import { installTestPersona } from './persona-fixture.mjs';

test('authenticated panel accepts only its own pending text into an isolated private memory and fresh context', async t => {
	const home = await mkdtemp(join(tmpdir(), 'fish-pending-'));
	installTestPersona(home);
	const previous = process.env.DSH_HOME;
	const stops = [], services = new Map();
	process.env.DSH_HOME = home;
	t.mock.method(globalThis, 'fetch', async () => { throw Error('offline'); });
	t.after(async () => {
		for (const stop of stops.reverse()) stop();
		if (previous === undefined) delete process.env.DSH_HOME;
		else process.env.DSH_HOME = previous;
		await rm(home, { recursive:true, force:true });
	});
	let handler;
	await apply({
		get: id => services.get(id), provide: (id, svc) => services.set(id, svc),
		effect(fn) { const stop = fn(); if (typeof stop === 'function') stops.push(stop); },
		on() {}, webServer: { register(route) { if (route.path === '/api/plugins/fish-soul') handler = route.handler; } },
		tools: { register() {}, include() {}, guard() {} }, logger: { error() {} }
	}, {
		masterQqUin:'12345', qq:{enabled:false}, bili:{enabled:false}, douyin:{enabled:false}, embedding:{enabled:false}
	});
	const gw = services.get('fishSoulGateway');
	const store = gw.soul.pendingShares;
	const id = randomUUID(), summary = '合成测试观察到白色月台';
	const oldQq = { ownerId:'user:master', channelId:'private:12345' };
	const meta = { startedAt:Date.now()-120000, reason:'expired' };
	const query = async (body, site = 'same-origin') => {
		const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []);
		req.method = body ? 'POST' : 'GET';
		req.url = '/api/plugins/fish-soul/inspector/companion-pending';
		req.headers = { 'sec-fetch-site':site, 'content-type':'application/json' };
		const res = { setHeader(name, value) { this[name] = value; }, writeHead(code) { this.code = code; }, end(data) { this.data = JSON.parse(data); } };
		await handler(req, res);
		return res;
	};
	assert.equal((await query()).code, 503);
	services.set('connection', { admit: () => ({ rejection: 401 }) });
	assert.equal((await query()).code, 401);
	services.set('connection', { admit: () => ({ peer: { principal: { kind: 'owner' } } }) });
	assert.throws(() => store.stage(oldQq, id, summary, meta), /共享身份已变化/);
	assert.deepEqual((await query()).data.items, []);
	const row = insertChatSession(gw.db, {
		sessionId: 'shared-chat', channel: 'hub', channelId: 'owner:master', workspacePath: home, nowMs: Date.now()
	});
	const identity = gw.soul.companionContext('');
	assert.equal(identity.bindingId, row.id);
	assert.throws(() => store.stage(oldQq, id, summary, meta), /共享身份已变化/);
	store.stage(identity, id, summary, meta);
	assert.equal((await query({ id, action:'accept' }, 'cross-site')).code, 403);
	const before = await query();
	assert.equal(before['cache-control'], 'private, no-store');
	assert.equal(before.data.items[0].summary, summary);
	assert.ok(!gw.soul.companionContext('', '月台').seed.includes(summary));
	const get = () => gw.db.prepare('SELECT * FROM memory WHERE source_session = ?').all('companion:' + id);
	assert.equal(get().length, 0);
	assert.equal((await query({ id, action:'accept', summary:'不得写入伪造文本' })).code, 200);
	assert.equal((await query({ id, action:'accept' })).code, 409);
	assert.equal(get().length, 1);
	assert.equal(get()[0].content, summary);
	assert.equal(get()[0].owner_id, 'user:master');
	assert.ok(gw.soul.companionContext('', '月台').seed.includes(summary));
	assert.equal((await query()).data.items.length, 0);
	store.stage(identity, randomUUID(), '模拟丢弃', { startedAt: Date.now()-500, reason:'locked' });
	const next = (await query()).data.items[0];
	assert.equal((await query({id:next.id, action:'discard'})).code, 200);
	assert.deepEqual(store.list(), []);
	assert.ok(!gw.soul.companionContext('').seed.includes('模拟丢弃'));
});
