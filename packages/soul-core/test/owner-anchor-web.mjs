import test from 'node:test';
import { mountDshHost } from './dsh-host.mjs';
import { signedWebHost } from './signed-web-fixture.mjs';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { Readable } from 'node:stream';
import { runInNewContext } from 'node:vm';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../lib/db.js';
import { insertChatSession } from '../lib/storage/sessions.js';
import { setKv } from '../lib/storage/kv.js';
import { VirtualClock } from '../lib/clock.js';
import { ownerAvailability } from '../lib/panel/owner.js';
import { OwnerBindings } from '../lib/owner-bindings.js';
import { ChatGateway, OWNER_WEB_CHANNEL_ID, DEFAULT_DESKTOP_TERMINAL_HOSTS, activeOwnerBinding } from '../lib/gateway.js';
import { hasPartnerBaseline } from '../lib/owner-relationship.js';
import { mountApiGate, registerRoutes } from '../lib/routes.js';
import { importDshPackage } from '../../shared/hostdeps.mjs';

test('hasPartnerBaseline works for any persona name (no hardcoded character lock)', () => {
	assert.equal(hasPartnerBaseline({ name: 'Echo', ownerRelationship: 'longterm-partner' }), true);
	assert.equal(hasPartnerBaseline({ name: 'XiaoXi', ownerRelationship: 'longterm-partner' }), true);
	assert.equal(hasPartnerBaseline({ name: 'Echo', ownerRelationship: 'friend' }), false);
	assert.equal(hasPartnerBaseline({ name: 'Echo' }), false);
});

test('DEFAULT_DESKTOP_TERMINAL_HOSTS is empty by default (no personal host IDs)', () => {
	assert.deepEqual(DEFAULT_DESKTOP_TERMINAL_HOSTS, []);
});

function fixture(t) {
	const dir = mkdtempSync(join(tmpdir(), 'zhaoyue-web-anchor-'));
	const prevHome = process.env.DSH_HOME;
	process.env.DSH_HOME = dir;
	const db = openDatabase();
	const config = { qq: { enabled: false }, masterQqUin: '' };
	const sessions = new Map(['web-a', 'web-b', 'qq-c'].map(id => [id, { id, header: { cwd: dir }, events: [] }]));
	const tasks = new Map();
	const services = {
		sessions, schedule: { getDomain: async () => ({ table: () => ({
			entries: () => tasks.entries(), put: (id, task) => tasks.set(id, task)
		}) }) }
	};
	const ctx = { provide() {}, get: name => services[name] };
	const gw = new ChatGateway({ ctx, db, clock: new VirtualClock(db), getConfig: () => config, channel: null, soul: {} });
	t.after(() => {
		gw.stop();
		db.close();
		if (prevHome === undefined) delete process.env.DSH_HOME;
		else process.env.DSH_HOME = prevHome;
		rmSync(dir, { recursive: true, force: true });
	});
	return { gw, db, config, sessions, tasks, services, dir };
}

test('Web owner rebind retires the earlier session, moves active tasks and revokes previous tickets', async t => {
	const { gw, tasks } = fixture(t);
	assert.equal(gw.ownerAnchorChannelId(), OWNER_WEB_CHANNEL_ID);
	assert.equal(gw.isOwnerAnchor(OWNER_WEB_CHANNEL_ID), true);
	assert.equal(gw.isMasterChannel(OWNER_WEB_CHANNEL_ID), true);
	assert.equal((await gw.bindOwnerSession('web-a')).ok, true);
	const original = gw.ownerAnchorSession();
	assert.equal(original.session_id, 'web-a');
	assert.deepEqual(await gw.migrateAll(), { migrated: 0, failed: [], workspacePath: gw.workspacePath() });
	assert.equal(gw.ownerAnchorSession().session_id, 'web-a');
	assert.equal(original.channel_id, OWNER_WEB_CHANNEL_ID);
	tasks.set('morning', { sessionId: 'web-a', status: 'active', deliveryHistory: ['old'] });
	tasks.set('inactive', { sessionId: 'web-a', status: 'inactive' });
	assert.equal((await gw.bindOwnerSession('web-b')).migratedSchedules, 1);
	assert.deepEqual(tasks.get('morning'), { sessionId: 'web-b', status: 'active', deliveryHistory: ['old'] });
	assert.equal(tasks.get('inactive').sessionId, 'web-a');
	assert.equal(gw.chatForSession('web-a').status, 'retired');
	assert.equal((await gw.ownerBindingSummary()).recentMasterSessions.length, 2);
	assert.equal((await gw.bindOwnerSession('web-a')).migratedSchedules, 1);
	assert.equal(activeOwnerBinding(gw, 'web-a', original.id), undefined);
});

test('binding moves future 0.4 deliveries only, retaining the actual recipient of the last occurrence', async t => {
	const { gw, tasks } = fixture(t);
	await gw.bindOwnerSession('web-a');
	const delivered = { targetSessionId: 'web-a', messageId: 'old' };
	const current = { status: 'active', target: { kind: 'session', sessionId: 'web-a' },
		involvedSessionIds: ['web-a'], updatedAt: new Date().toISOString(), lastDelivery: delivered };
	tasks.set('wake', current);
	for (const kind of ['new', 'new_once']) tasks.set(kind, { ...current, target: { kind }, sessionId: 'web-a' });
	tasks.set('other', { ...current, target: { kind: 'session', sessionId: 'other' } });
	assert.equal((await gw.bindOwnerSession('web-b')).migratedSchedules, 1);
	const moved = tasks.get('wake');
	const { boundSchedules } = await gw.ownerBindingSummary();
	assert.deepEqual(boundSchedules.map(s => [s.id, s.sessionId, s.boundToAnchor]), [['wake', 'web-b', true]]);
	assert.deepEqual(moved.target, { kind: 'session', sessionId: 'web-b' });
	assert.deepEqual(moved.involvedSessionIds, ['web-a', 'web-b']);
	assert.equal(moved.lastDelivery, delivered);
	assert.ok(moved.updatedAt > current.updatedAt);
	assert.equal(Object.hasOwn(moved, 'sessionId'), false);
	assert.deepEqual(tasks.get('new').target, { kind: 'new' });
	assert.deepEqual(tasks.get('new_once').target, { kind: 'new_once' });
	assert.equal(tasks.get('other').target.sessionId, 'other');
	assert.equal((await gw.bindOwnerSession('web-b')).migratedSchedules, 0);
});

test('the DSH anchor is independent of QQ activation, account and connection state', async t => {
	const { gw, db, config, tasks } = fixture(t);
	await gw.bindOwnerSession('web-a');
	const previous = gw.ownerAnchorSession();
	tasks.set('morning', { sessionId: 'web-a', status: 'active' });
	for (const qq of ['12345', '54321', '']) {
		config.masterQqUin = qq;
		config.qq.enabled = !!qq;
		assert.equal(gw.ownerAnchorChannelId(), OWNER_WEB_CHANNEL_ID);
		assert.equal(gw.isOwnerAnchor('private:' + qq), false);
		assert.equal(gw.isMasterChannel(OWNER_WEB_CHANNEL_ID), true);
		assert.deepEqual(gw.ownerAnchorSession(), previous);
		assert.deepEqual(gw.desktopPetBinding(), previous);
		assert.equal(tasks.get('morning').sessionId, 'web-a');
	}
	assert.equal((await gw.bindOwnerSession('qq-c', { expectedChannel: 'private:12345' })).ok, false);
	assert.equal((await gw.bindOwnerSession('qq-c', { expectedChannel: OWNER_WEB_CHANNEL_ID })).migratedSchedules, 1);
	assert.equal(gw.isOurSession('web-a'), false);
	assert.equal(gw.chatForSession('web-a').status, 'retired');
	assert.equal(tasks.get('morning').sessionId, 'qq-c');
	assert.equal(db.prepare("SELECT count(*) n FROM chat_session WHERE channel='hub' AND status='active'").get().n, 1);
});

test('renewing the same owner binding after linking QQ preserves its generation', async t => {
	const { gw, config } = fixture(t);
	await gw.bindOwnerSession('web-a');
	const previous = gw.ownerAnchorSession();
	config.masterQqUin = '12345';
	assert.equal((await gw.bindOwnerSession('web-a')).ok, true);
	assert.equal(gw.ownerAnchorSession().channel_id, OWNER_WEB_CHANNEL_ID);
	assert.equal(activeOwnerBinding(gw, 'web-a', previous.id).id, previous.id);
});

test('an account number or stale pointer cannot promote a foreign, worker or fork session', async t => {
	const { gw, db, config, sessions, dir } = fixture(t);
	config.bili = { masterUid: '12345' };
	for (const [channel, channelId, sessionId] of [
		['bili', 'bili:12345', 'bili-owner'], ['bili', 'bili:45678', 'other-bili'], ['qq', 'group:12345', 'group']
	]) insertChatSession(db, { channel, channelId, sessionId, workspacePath: dir, nowMs: Date.now() });
	setKv(db, 'owner.anchorSession', 'other-bili');
	assert.equal(gw.ownerAnchorSession(), null);
	assert.equal(gw.ownerSessionIds().has('other-bili'), false);
	for (const id of ['../escape', 'group', 'other-bili', 'missing']) assert.equal((await gw.bindOwnerSession(id)).ok, false);
	for (const header of [{ origin: 'subagent' }, { delegationDepth: 1 }, { parentSession: 'web-a' }]) {
		sessions.set('child', { id: 'child', header, events: [] });
		assert.equal((await gw.bindOwnerSession('child')).ok, false);
	}
	sessions.get('web-a').events.push({ type: 'user/message', data: { source: { kind: 'user', rpcId: 'sample', principal: { kind: 'guest' } } } });
	assert.equal((await gw.bindOwnerSession('web-a')).ok, false);
	assert.equal(gw.ownerAnchorSession(), null);
});

test('a delayed Web bind cannot overtake a later bind or its schedule migration', { timeout: 3000 }, async t => {
	const { gw, services, tasks, dir } = fixture(t);
	await gw.bindOwnerSession('web-a');
	tasks.set('morning', { status: 'active', sessionId: 'web-a' });
	const entered = Promise.withResolvers(), proceed = Promise.withResolvers();
	let disposed = false;
	services.sessionQuery = {
		async observeSession(id) {
			entered.resolve();
			await proceed.promise;
			return { header: { id, cwd: dir }, events: [], [Symbol.dispose]() { disposed = true; } };
		}
	};
	const first = gw.bindOwnerSession('cold');
	await entered.promise;
	const second = gw.bindOwnerSession('web-b');
	await new Promise(resolve => setImmediate(resolve));
	assert.equal(gw.ownerAnchorSession().session_id, 'web-a');
	proceed.resolve();
	assert.deepEqual((await Promise.all([first, second])).map(result => result.migratedSchedules), [1, 1]);
	assert.equal(disposed, true);
	assert.equal(gw.ownerAnchorSession().session_id, 'web-b');
	assert.equal(tasks.get('morning').sessionId, 'web-b');
	assert.deepEqual([...gw.bound.keys()], ['web-b']);
});

test('automatic owner recovery and explicit binding use the same queue without awaiting nested schedule work', { timeout: 3000 }, async t => {
	const { gw, config, services, tasks } = fixture(t);
	config.masterQqUin = '12345';
	await gw.bindOwnerSession('web-a');
	tasks.set('task', { status: 'active', sessionId: 'web-a' });
	const entered = Promise.withResolvers(), proceed = Promise.withResolvers();
	services.agents = {
		async resume({ resumeSessionId }) {
			entered.resolve();
			await proceed.promise;
			return { agent: { id: resumeSessionId, session: services.sessions.get(resumeSessionId) } };
		}
	};
	const recovering = gw.ensureSession({ channelId: 'private:12345', chatType: 'private', targetId: '12345' });
	await entered.promise;
	const rebinding = gw.bindOwnerSession('qq-c');
	proceed.resolve();
	assert.equal((await recovering).id, 'web-a');
	assert.equal((await rebinding).migratedSchedules, 1);
	assert.equal((await gw.syncOwnerSchedules('web-a', { force: true })).migrated, 0);
	assert.equal(tasks.get('task').sessionId, 'qq-c');
	assert.equal(gw.ownerAnchorSession().session_id, 'qq-c');
});

test('the active Web anchor keeps its schedules when a secondary Bili owner chat resumes', async t => {
	const { gw, db, dir, config, tasks } = fixture(t);
	config.bili = { masterUid: '67890' };
	await gw.bindOwnerSession('web-a');
	insertChatSession(db, { channel: 'bili', channelId: 'bili:67890', sessionId: 'bili-owner', workspacePath: dir, nowMs: Date.now() });
	tasks.set('web', { status: 'active', sessionId: 'web-a' });
	assert.equal((await gw.syncOwnerSchedules('bili-owner', { force: true })).migrated, 0);
	assert.equal(tasks.get('web').sessionId, 'web-a');
});

test('a queued schedule migration follows the explicit binding even if QQ configuration changes', { timeout: 3000 }, async t => {
	const { gw, config, services, tasks } = fixture(t);
	config.masterQqUin = '12345';
	await gw.bindOwnerSession('web-a');
	await gw.bindOwnerSession('qq-c');
	tasks.set('pending', { status: 'active', sessionId: 'web-a' });
	const entered = Promise.withResolvers(), proceed = Promise.withResolvers();
	services.schedule.serialize = async job => {
		entered.resolve();
		await proceed.promise;
		return job();
	};
	const sync = gw.syncOwnerSchedules('', { force: true });
	await entered.promise;
	config.masterQqUin = '54321';
	proceed.resolve();
	assert.equal((await sync).migrated, 1);
	assert.equal((await gw.syncOwnerSchedules()).migrated, 0);
	assert.equal(tasks.get('pending').sessionId, 'qq-c');
});

test('a partially failed schedule transfer can resume and does not block another bind', async t => {
	const { gw, services, tasks } = fixture(t);
	await gw.bindOwnerSession('web-a');
	for (const id of ['first', 'second']) tasks.set(id, { status: 'active', sessionId: 'web-a' });
	const writes = [];
	let changed = 0;
	services.schedule.emitChanged = () => { changed++; };
	services.schedule.getDomain = async () => ({ table: () => ({
		entries: () => tasks.entries(),
		put(id, task) {
			writes.push(id);
			if (writes.length === 2) throw new Error('synthetic write failure');
			tasks.set(id, task);
		}
	}) });
	await assert.rejects(gw.bindOwnerSession('web-b'), /synthetic write failure/);
	assert.equal(gw.ownerAnchorSession().session_id, 'web-b');
	assert.equal(changed, 1);
	assert.equal((await gw.syncOwnerSchedules()).migrated, 1);
	assert.deepEqual(writes, ['first', 'second', 'second']);
	assert.equal(changed, 2);
	assert.equal((await gw.bindOwnerSession('web-a')).migratedSchedules, 2);
});

test('binding admission and serialization do not depend on QQ configuration', async t => {
	const { db, dir } = fixture(t);
	const accounts = { qq: '', bili: '', qqEnabled: false };
	const published = [];
	const bindings = new OwnerBindings({
		db, accounts, getSchedule: () => null,
		prepareSession: async () => {
			accounts.qq = '12345';
			return { workspacePath: dir };
		},
		publish: row => published.push(row.session_id), stopped: () => false
	});
	const first = bindings.bind('first'), queued = bindings.bind('second');
	assert.deepEqual((await Promise.all([first, queued])).map(result => result.ok), [true, true]);
	assert.deepEqual(published, ['first', 'second']);
	assert.equal(bindings.anchorSession().session_id, 'second');
	assert.equal((await bindings.bind('third')).ok, true);
	assert.deepEqual(published, ['first', 'second', 'third']);
	assert.equal(bindings.anchorSession().channel_id, OWNER_WEB_CHANNEL_ID);
});

test('a session claimed by another channel while cold history loads remains private to that channel', async t => {
	const { gw, db, dir, services } = fixture(t);
	services.sessionQuery = {
		async observeSession(id) {
			insertChatSession(db, { channel: 'qq', channelId: 'private:45678', sessionId: id, workspacePath: dir, nowMs: Date.now() });
			return { header: { id, cwd: dir }, events: [], [Symbol.dispose]() {} };
		}
	};
	assert.equal((await gw.bindOwnerSession('cold')).ok, false);
	assert.equal(gw.chatForSession('cold').channel_id, 'private:45678');
	assert.equal(gw.ownerAnchorSession(), null);
});

test('conversation header binds its own DSH session through the signed Web owner gate', async t => {
	const { gw, db, sessions, dir } = fixture(t);
	const { Context } = await importDshPackage('cordis');
	const root = new Context();
	t.after(() => root.fiber.dispose());
	const { host, cookie, handler } = await signedWebHost(root, dir);
	registerRoutes(root, { db, gateway: gw, getConfig: gw.getConfig, gate: mountApiGate(root) });
	await mountDshHost(root);
	const { agent } = await root.agents.create({ sessionId: 'web-a' });
	sessions.set('web-a', agent.session);
	async function fetch(url, { method, body, headers }) {
		const req = Object.assign(Readable.from(body ? [Buffer.from(body)] : []), {
			url, method, headers: { ...headers, host, cookie, 'sec-fetch-site': 'same-origin' }
		});
		let status, json;
		await handler(req, { setHeader() {}, writeHead(code) { status = code; }, end(data) { json = JSON.parse(data); } });
		assert.equal(status, 200);
		return { status, json: async () => json };
	}

	let action, anchor;
	const react = {
		Component: class {},
		createElement: (type, props) => ({ type, props }),
		useState: initial => initial === null ? [anchor, value => { anchor = value; }] : [initial, () => {}],
		useEffect: fn => { if (!anchor) fn(); }
	};
	const slots = {
		inject: (name, fn) => { if (name === 'conversation.session.header.actions') fn(); },
		register: (_, component) => { action = component; }
	};
	const load = ({ id, factory }) => {
		assert.equal(id, '@zhaoyue-soul/core');
		factory(name => name === 'react' ? react : null).apply({ slots, effect: fn => fn() });
	};
	runInNewContext(readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8'), {
		window: { __ModuleLoader__: { load }, confirm: () => true, alert: assert.fail }, URL, AbortController, fetch
	});
	const render = () => action({ sessionId: 'web-a', useSessions: select => select({ byId: { 'web-a': {} } }) });
	setKv(db, 'owner.anchorSession', 'web-a'); // A legacy pointer alone is not an active binding.
	render();
	await new Promise(resolve => setImmediate(resolve));
	assert.equal((await gw.ownerBindingSummary()).anchorSessionId, '');
	assert.equal(render().props.disabled, false);
	await render().props.onClick();
	assert.equal(gw.ownerAnchorSession().session_id, 'web-a');
	assert.equal(gw.ownerAnchorSession().status, 'active');
	assert.equal(render().props.disabled, true);
});

test('renewing an unchanged anchor keeps the reply, changing owners releases it', async t => {
	const { gw } = fixture(t);
	await gw.bindOwnerSession('web-a');
	const turn = gw.replies.open('web-a');
	await gw.bindOwnerSession('web-a');
	assert.equal(gw.replies.get('web-a'), turn);
	await gw.bindOwnerSession('web-b');
	assert.equal(gw.hasActiveReply('web-a'), false);
	assert.equal(gw.isOurSession('web-a'), false);
});

test('冷热主会话按 DSH 元数据核对，磁盘缺失和暂不可读都保留主会话指针', async t => {
	const { gw, sessions, services } = fixture(t);
	await gw.bindOwnerSession('web-a');
	const original = gw.ownerAnchorSession();
	assert.equal((await ownerAvailability(gw)).row.session_id, 'web-a');
	sessions.clear();
	services.sessionPersistence = { stat: async id => { assert.equal(id, 'web-a'); } };
	const absent = await ownerAvailability(gw);
	assert.equal(absent.missing, true);
	assert.equal(absent.row, null);
	services.sessionPersistence.stat = async () => { throw Error('offline'); };
	assert.match((await ownerAvailability(gw)).issue, /暂时/);
	services.sessionPersistence.stat = async () => ({ revision: 1 });
	assert.deepEqual((await ownerAvailability(gw)).row, original);
	assert.deepEqual(gw.ownerAnchorSession(), original);
});
