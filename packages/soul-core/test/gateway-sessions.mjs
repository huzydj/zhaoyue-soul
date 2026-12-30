import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { insertChatSession, findChatSession, recordSessionInbound } from '../lib/storage/sessions.js';
import { openDatabase } from '../lib/db.js';
import { setKv } from '../lib/storage/kv.js';
import { ChatGateway } from '../lib/gateway.js';
import { boundSession, activeOwnerBinding } from '../lib/session-binding.js';
import { readOwnerSession } from '../lib/owner-session.js';
import { syncPrivateBindings } from '../lib/private-bindings.js';
import { sessionRuntimeFor } from '../lib/gateway-session.js';
import { createToolPolicy } from '../lib/tool-policy.js';
import { mountDshHost } from './dsh-host.mjs';
import { importDshPackage } from '../lib/hostdeps.mjs';

const qq = '12345';
const chat = { channelId: 'private:' + qq, chatType: 'private', targetId: qq };
const bili = { channelId: 'bili:33333', chatType: 'private', targetId: '33333' };
const model = { provider: 'ordinary', model: 'fixture', reasoningEffort: 'high' };
const handle = (id, dispose) => ({ agent: { id, session: { id, header: {} } }, dispose });

function fixture(t, { noQq = false } = {}) {
	const root = mkdtempSync(join(tmpdir(), 'session-lifecycle-'));
	const previous = process.env.DSH_HOME;
	process.env.DSH_HOME = root;
	const db = openDatabase();
	const config = {
		...(!noQq && { qq: { enabled: true }, masterQqUin: qq }),
		bili: { masterUid: bili.targetId },
		sessions: { workspacePath: join(root, 'workspace') }
	};
	const calls = [];
	const services = {
		agents: {
			async create(opts) {
				calls.push(opts.sessionId);
				return handle(opts.sessionId);
			}
		},
		permissionPresets: { async set(session, target) { calls.push([session.id, target]); } }
	};
	const ctx = { get: name => services[name] };
	const restart = () => new ChatGateway({ db, ctx, getConfig: () => config, soul: {}, ...(!noQq && { channel: {} }) });
	const gateway = restart();
	gateway.chatModelFor = () => model;
	const bind = (sessionId, source = chat) => {
		const row = insertChatSession(db, {
			channel: source === chat ? 'hub' : source === bili ? 'bili' : 'qq', channelId: source === chat ? 'owner:master' : source.channelId, sessionId, workspacePath: root, nowMs: 100
		});
		gateway.bound.set(sessionId, row);
		return row;
	};
	t.after(() => {
		gateway.stop();
		if (db.isOpen) db.close();
		if (previous === undefined) delete process.env.DSH_HOME;
		else process.env.DSH_HOME = previous;
		rmSync(root, { recursive: true, force: true });
	});
	return { gateway, services, db, bind, calls, config, restart };
}

test('simultaneous QQ and linked Bili opens share a single host request and keep their reply destinations', async t => {
	const { gateway, calls, config } = fixture(t);
	const [first, second] = await Promise.all([gateway.ensureSession(chat), gateway.ensureSession(bili)]);
	assert.equal(first, second);
	assert.deepEqual(calls, [first.id, [first.id, 'auto']]);
	assert.equal(gateway.replyChannelFor(second, bili.channelId), bili.channelId);
	config.sessions.replyTarget = 'qq';
	assert.equal(gateway.replyChannelFor(second, bili.channelId), bili.channelId);
	config.qq.enabled = false;
	assert.equal(gateway.sessionOwnerChat(bili).channelId, 'owner:master');
	config.qq.enabled = true;
	config.douyin = { links: ['same-name=12345'] };
	for (const channelId of ['group:12345', 'douyin:same-name', 'douyin-group:same-name']) {
		const other = { channelId };
		assert.equal(gateway.sessionOwnerChat(other), other);
	}
});

test('each caller of a shared open still checks its own account link', async t => {
	const { gateway, services, config } = fixture(t);
	const entered = Promise.withResolvers(), release = Promise.withResolvers();
	services.agents.create = async ({ sessionId }) => {
		entered.resolve();
		await release.promise;
		return handle(sessionId);
	};
	const primary = gateway.ensureSession(chat);
	await entered.promise;
	const linked = gateway.ensureSession(bili);
	config.bili.masterUid = '99999';
	release.resolve();
	await assert.rejects(linked, /归属已变更/);
	assert.equal(gateway.isOurSession((await primary).id), true);
});

function startWithPolicy(gateway) {
	const access = createToolPolicy({ gateway, getConfig: gateway.getConfig, turns: { audienceFor: () => undefined }, search: {} });
	gateway.start({ access });
}

async function dshHost(t) {
	const { Context } = await importDshPackage('cordis');
	const host = new Context();
	t.after(() => host.fiber.dispose());
	await mountDshHost(host);
	return host;
}

test('DSH rolls back unpublished setup if the owner changes before commit', async t => {
	const { gateway, services, config, db, calls } = fixture(t);
	const host = await dshHost(t);
	services.agents = host.agents;
	const published = [];
	host.on('agent/created', ({ agent }) => { published.push(agent.id); });
	gateway.agentSetup.setup = async () => { config.masterQqUin = '22222'; };
	await assert.rejects(gateway.ensureSession(chat), /归属已变更/);
	assert.deepEqual(published, []);
	assert.deepEqual(calls, []);
	assert.equal(findChatSession(db, 'hub', 'owner:master'), null);
	config.masterQqUin = qq;
	gateway.agentSetup.setup = async () => {};
	const live = await gateway.ensureSession(chat);
	assert.deepEqual(published, [live.id]);
	assert.equal(live.session.header.cwd, gateway.workspacePath());
});

test('a QQ account change during shared DSH setup only rejects the obsolete QQ caller', async t => {
	const { gateway, services, config, db } = fixture(t);
	const host = await dshHost(t);
	services.agents = host.agents;
	const published = [];
	host.on('agent/created', ({ agent }) => { published.push(agent.id); });
	const entered = Promise.withResolvers(), release = Promise.withResolvers();
	gateway.agentSetup.setup = async () => {
		entered.resolve();
		await release.promise;
	};
	const obsolete = gateway.ensureSession(chat);
	await entered.promise;
	const retained = gateway.ensureSession(bili);
	config.masterQqUin = '22222';
	release.resolve();
	await assert.rejects(obsolete, /归属已变更/);
	const agent = await retained;
	assert.deepEqual(published, [agent.id]);
	assert.equal(gateway.ownerAnchorSession().session_id, agent.id);
	assert.equal(readOwnerSession(db).sessionId, agent.id);
	assert.equal(gateway.sessionRuntime.current(agent.id)?.channel_id, 'owner:master');
});

test('Bili opens a single real DSH anchor without QQ and keeps it across account changes', async t => {
	const { gateway, services, config, db, restart } = fixture(t, { noQq: true });
	assert.equal('qq' in config || 'masterQqUin' in config, false);
	assert.equal(gateway.channel, undefined);
	Object.assign(config.bili, { enabled: true, autoReply: true });
	services.agents = (await dshHost(t)).agents;
	startWithPolicy(gateway);
	const agent = await gateway.ensureSession(bili);
	const original = gateway.ownerAnchorSession();
	const hub = { channelId: 'owner:master', chatType: 'private', targetId: 'master' };
	assert.equal(original.session_id, agent.id);
	assert.equal(original.title, '主人主会话');
	assert.equal(services.agents.get(agent.id), agent);
	assert.deepEqual(readOwnerSession(db), { status: 'bound', sessionId: agent.id, source: 'hub' });
	for (const [account, enabled, connected] of [[qq, false, false], [qq, true, false], ['67890', true, true]]) {
		config.masterQqUin = account;
		config.qq = { enabled };
		gateway.channel = { connected, groupName: async () => 'fixture' };
		syncPrivateBindings(gateway);
		assert.equal(await gateway.ensureSession(hub), agent);
		assert.equal(await gateway.ensureSession(bili), agent);
		assert.deepEqual(gateway.desktopPetBinding(), original);
		assert.deepEqual(activeOwnerBinding(gateway, agent.id, original.id), original);
	}
	assert.equal(await gateway.ensureSession({ ...chat, targetId: '67890', channelId: 'private:67890' }), agent);
	for (const other of [chat, { ...bili, targetId: '44444', channelId: 'bili:44444' },
		{ chatType: 'group', targetId: '67890', channelId: 'group:67890' }]) {
		const separate = await gateway.ensureSession(other);
		assert.notEqual(separate.id, agent.id);
		assert.equal((await gateway.bindOwnerSession(separate.id)).ok, false);
	}
	delete config.qq;
	delete config.masterQqUin;
	gateway.stop();
	assert.equal(boundSession(gateway, agent.id), undefined);
	const next = restart();
	startWithPolicy(next);
	t.after(() => next.stop());
	assert.deepEqual(next.sessionRuntime.current(agent.id), original);
	assert.equal((await next.ownerBindingSummary()).anchorSessionId, agent.id);
	assert.equal(await next.ensureSession(bili), agent);
});

test('DSH reads a v3 owner session without claiming a writer, migrates on resume and rejects a guest history', async t => {
	const { gateway, services, db, config } = fixture(t, { noQq: true });
	const root = join(process.env.DSH_HOME, 'sessions');
	const { releasedV3SessionFormatCodec: v3 } = await importDshPackage('dsh-session-format-v2-to-v3');
	const selected = { provider: 'offline', model: 'prior' };
	const writeSession = (id, source) => {
		const dir = join(root, '--workspace--', id);
		mkdirSync(dir, { recursive: true });
		const rows = [
			v3.encodeHeader({ version: 3, id, cwd: '/workspace', createdAt: 1, isSeeded: false, delegationDepth: 0 }, 0),
			v3.encodeEvent({ type: 'model/selection', seq: 0, time: 2, data: selected }),
			v3.encodeEvent({ type: 'turn/start', seq: 1, time: 3, data: { turn: 1 } }),
			v3.encodeEvent({ type: 'step/start', seq: 2, time: 4, data: { turn: 1, step: 1 } }),
			v3.encodeEvent({ type: 'user/message', seq: 3, time: 5, surfaceOp: 'append',
				data: { id: 'before', role: 'user', source, content: [{ type: 'text', text: 'synthetic input' }] } }),
			v3.encodeEvent({ type: 'step/end', seq: 4, time: 6, data: { turn: 1, step: 1 } }),
			v3.encodeEvent({ type: 'turn/end', seq: 5, time: 7, data: { turn: 1, reason: { kind: 'completed' } } }),
		];
		const old = join(dir, 'session.v3.jsonl');
		const content = rows.map(row => JSON.stringify(row)).join('\n') + '\n';
		writeFileSync(old, content);
		return { old, content, next: join(dir, 'session.v4.jsonl') };
	};
	const prior = { kind: 'fish-soul/qq', channelId: chat.channelId, messageId: 'prior' };
	const original = writeSession('old-owner', prior);
	const guest = writeSession('guest', { kind: 'user', rpcId: 'guest-id', principal: { kind: 'guest' } });
	const host = await dshHost(t);
	await host.plugin(await importDshPackage('dsh-session-persistence-jsonl'), { root, compression: 'none' });
	const { SqliteSessionQueryEngine } = await importDshPackage('dsh-session-query-sqlite');
	await host.plugin(SqliteSessionQueryEngine, { path: join(process.env.DSH_HOME, 'search.sqlite'), openAt: 'never' });
	host.provide('shell', { sandboxMode: 'workspace-write' });
	const { PermissionPresetService } = await importDshPackage('dsh-permission-presets');
	await host.plugin(PermissionPresetService, {});
	Object.assign(services, { agents: host.agents, permissionPresets: host.permissionPresets,
		sessions: host.sessions, sessionQuery: host.sessionQuery });
	config.sessions.defaultPermissionPreset = 'workspace-write';
	startWithPolicy(gateway);
	assert.match((await gateway.bindOwnerSession('guest')).error, /其他用户输入/);
	assert.equal(existsSync(guest.next), false);
	assert.equal((await gateway.bindOwnerSession('old-owner')).ok, true);
	assert.equal(readOwnerSession(db).sessionId, 'old-owner');
	const cold = await gateway.ownerBindingSummary();
	assert.equal(cold.currentPermissionPreset, 'workspace-write');
	assert.equal(host.agents.get('old-owner'), undefined);
	assert.equal(existsSync(original.next), false);
	const resumed = await gateway.ensureSession(bili);
	assert.equal(resumed.id, 'old-owner');
	assert.equal(resumed.session.header.version, 4);
	assert.deepEqual(resumed.model.current(), selected);
	assert.deepEqual(resumed.session.snapshotEvents().find(e => e.type === 'user/message').data.source, prior);
	assert.equal(readFileSync(original.old, 'utf8'), original.content);
	assert.equal(existsSync(original.next), true);
	assert.equal(await gateway.ensureSession(bili), resumed);
	assert.equal((await gateway.ownerBindingSummary()).currentPermissionPreset, cold.currentPermissionPreset);
});

test('DSH workspace directories follow the default environment when creating and binding an anchor', async t => {
	const { gateway, services, config } = fixture(t, { noQq: true });
	const directory = join(process.env.DSH_HOME, 'canonical');
	const attached = [];
	const workspace = { title: 'chosen', defaultEnvironmentId: 'env', sessionIds: attached, attachSession: id => attached.push(id) };
	services.workspaceRegistry = {
		create: async path => { assert.equal(path, config.sessions.workspacePath); return workspace; },
		environments: { mainDirectory: id => { assert.equal(id, 'env'); return directory; } },
		list: () => [workspace, { title: 'legacy', path: '/legacy' }],
		resolveBySession: id => id === 'web' ? workspace : undefined
	};
	const host = await dshHost(t);
	services.agents = host.agents;
	startWithPolicy(gateway);
	const agent = await gateway.ensureSession(bili);
	assert.equal(agent.session.header.cwd, directory);
	assert.deepEqual(attached, [agent.id]);
	assert.deepEqual(gateway.listWorkspaces(), [
		{ path: directory, title: 'chosen', sessionCount: 1 },
		{ path: '/legacy', title: 'legacy', sessionCount: 0 }
	]);
	assert.equal(gateway.ownerAnchorSession().workspace_path, directory);
	const { agent: web } = await host.agents.create({ sessionId: 'web', meta: { cwd: '/other' } });
	const picked = { provider: 'ordinary', model: 'chosen-in-web' };
	web.model.select(picked);
	services.agentDefaultModel = { currentSelection: () => model };
	assert.equal((await gateway.bindOwnerSession(web.id)).ok, true);
	assert.equal(gateway.ownerAnchorSession().workspace_path, directory);
	assert.deepEqual((await gateway.ownerBindingSummary()).liveToolScope, { preset: null, tools: [] });
	assert.equal(await gateway.ensureSession(bili), web);
	assert.deepEqual(web.model.current(), picked);
});

test('DSH 0.4 discovers the first ordinary model only as a session fallback, never a subscription choice', async t => {
	const { gateway, services } = fixture(t);
	delete gateway.chatModelFor;
	const host = await dshHost(t);
	const { LlmAdapter, createUserMessage } = await importDshPackage('dsh-llm');
	const subscription = { provider: 'chatgpt-siwc', model: 'subscription-only' };
	const first = { provider: model.provider, model: 'first' };
	const catalogs = [], calls = [];
	class Adapter extends LlmAdapter {
		async listModels(provider) {
			catalogs.push(provider);
			return ['first', 'manual'].map(id => ({ provider, id, name: id }));
		}
		async *stream({ provider, model }) {
			calls.push({ provider, model });
			yield { type: 'block-start', index: 0, blockType: 'text' };
			yield { type: 'text-delta', index: 0, text: 'ok' };
			yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } };
			yield { type: 'finish', reason: { kind: 'stop' } };
		}
	}
	host.llm.registerAdapter([subscription.provider, first.provider], new Adapter());
	services.agents = host.agents;
	services.llm = host.llm;
	services.agentDefaultModel = { currentSelection: () => subscription };
	startWithPolicy(gateway);
	const agent = await gateway.ensureSession(chat);
	assert.deepEqual(agent.model.current(), first);
	assert.deepEqual(catalogs, [first.provider]);
	assert.equal(gateway.chatModelFor('owner:master', { hostDefault: true }), null);
	agent.send(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }), 'next-turn', true);
	await agent.whenIdle();
	assert.deepEqual(calls, [first]);
	const manual = { provider: model.provider, model: 'manual' };
	agent.model.select(manual);
	catalogs.length = 0;
	assert.equal(await gateway.ensureSession(bili), agent);
	assert.deepEqual(agent.model.current(), manual);
	assert.deepEqual(catalogs, [first.provider], 'live reuse only validates the current selection');
	agent.model.select({ ...first, model: 'removed' });
	await gateway.applyChatModelFor(agent, chat.channelId);
	assert.deepEqual(agent.model.current(), first);
	assert.equal(services.agentDefaultModel.currentSelection(), subscription);
	assert.ok(catalogs.every(provider => provider === first.provider));
});

test('catalog fallback leaves explicit choices and guest defaults alone, with no implicit provider hopping', async t => {
	const { gateway, services, config } = fixture(t);
	delete gateway.chatModelFor;
	const reads = [];
	const subscription = { id: 'chatgpt-siwc' };
	const first = { id: model.provider };
	services.llm = {
		listProviders: () => [subscription, first, { id: 'different' }],
		listModels: async provider => { reads.push(provider); throw Error('offline'); }
	};
	services.agentDefaultModel = { currentSelection: () => model };
	assert.deepEqual(await gateway.modelSelection(), model);
	config.chatModels = { private: model };
	assert.deepEqual(gateway.chatModelFor('owner:master'), model);
	delete config.chatModels;
	assert.equal(gateway.chatModelFor('private:88888').model, 'deepseek-flash');
	assert.deepEqual(reads, []);
	delete services.agentDefaultModel;
	assert.equal(await gateway.modelSelection(), undefined);
	assert.deepEqual(reads, [first.id]);
	services.llm.listProviders = () => [subscription];
	assert.equal(await gateway.modelSelection(), undefined);
	assert.deepEqual(reads, [first.id]);
});

test('a temporary catalog failure cannot replace a live manual choice with a different account', async t => {
	const { services, gateway } = fixture(t);
	delete gateway.chatModelFor;
	const selected = [];
	const agent = { id: 'existing', model: { current: () => model, select: next => selected.push(next) } };
	services.llm = {
		listProviders: () => [{ id: 'other' }, { id: model.provider }],
		listModels: async provider => {
			if (provider === model.provider) throw Error('offline');
			return [{ id: 'from-other-account' }];
		}
	};
	await gateway.applyChatModelFor(agent, 'owner:master');
	assert.deepEqual(selected, []);
});

test('a choice saved during asynchronous catalog discovery wins before DSH creation', async t => {
	const { services, gateway, config } = fixture(t);
	delete gateway.chatModelFor;
	const entered = Promise.withResolvers(), release = Promise.withResolvers();
	services.llm = {
		listProviders: () => [{ id: model.provider }],
		listModels: () => { entered.resolve(); return release.promise; }
	};
	services.agents = (await dshHost(t)).agents;
	startWithPolicy(gateway);
	const pending = gateway.ensureSession(chat);
	await entered.promise;
	services.agentDefaultModel = { currentSelection: () => ({ ...model, model: 'new-default' }) };
	config.chatModels = { private: model };
	release.resolve([{ id: 'old-catalog' }]);
	const agent = await pending;
	assert.deepEqual(agent.model.current(), model);
});

test('DSH validates the live model change in the admission queue and preserves adapter defaults', async t => {
	const { gateway, services, config } = fixture(t);
	const host = await dshHost(t);
	services.agents = host.agents;
	startWithPolicy(gateway);
	const agent = await gateway.ensureSession(chat);
	const valid = { provider: 'ordinary', model: 'next' };
	const checked = [];
	let serialized = 0;
	services.sessionController = { agents: {
		serializeImageAdmission: async (target, run) => { assert.equal(target, agent); serialized++; return run(); }
	} };
	services.llm = { async resolveCallConfig(value) {
		checked.push(value.model);
		if (value.model === 'gone') throw Error('unavailable');
		return { reasoningEffort: 'medium', ...value };
	} };
	config.chatModels = { overrides: [{ channelId: 'owner:master', ...valid, model: 'gone' }], private: valid };
	await gateway.applyChatModelFor(agent, bili.channelId);
	assert.deepEqual(checked, ['gone', 'next']);
	assert.equal(serialized, 1);
	assert.deepEqual(agent.model.current(), valid);
	await gateway.applyChatModelFor(agent, chat.channelId);
	assert.deepEqual(agent.session.snapshotEvents().filter(e => e.type === 'model/selection').map(e => e.data), [valid]);
});

test('an explicit Agent model selection wins over an older in-flight catalog lookup', async t => {
	const { gateway, services, config } = fixture(t);
	const host = await dshHost(t);
	services.agents = host.agents;
	startWithPolicy(gateway);
	const agent = await gateway.ensureSession(chat);
	const pending = Promise.withResolvers(), started = Promise.withResolvers();
	config.chatModels = { private: { provider: 'ordinary', model: 'late' } };
	services.llm = { resolveCallConfig() { started.resolve(); return pending.promise; } };
	const checking = gateway.applyChatModelFor(agent, chat.channelId);
	await started.promise;
	const picked = { provider: 'ordinary', model: 'manual' };
	agent.model.select(picked);
	pending.resolve(config.chatModels.private);
	await checking;
	assert.deepEqual(agent.model.current(), picked);
});

test('the first owner session and its pointer commit or roll back together', async t => {
	const { gateway, services, db } = fixture(t, { noQq: true });
	let disposed = false;
	services.agents.create = async ({ sessionId }) => handle(sessionId, () => { disposed = true; });
	db.exec(`CREATE TEMP TRIGGER fail_owner_pointer BEFORE INSERT ON kv
		WHEN NEW.key = 'owner.anchorSession' BEGIN SELECT RAISE(ABORT, 'pointer unavailable'); END`);
	await assert.rejects(gateway.ensureSession(bili), /pointer unavailable/);
	assert.equal(disposed, true);
	assert.deepEqual(gateway.allSessions(), []);
	assert.deepEqual([...gateway.sessionRuntime.rows()], []);
	assert.deepEqual(readOwnerSession(db), { status: 'unbound' });
});

test('a legacy hub without a pointer is repaired once, a competing pointer requires an explicit choice', async t => {
	const { gateway, services, db, restart } = fixture(t, { noQq: true });
	gateway.stop();
	const original = insertChatSession(db, { channel: 'hub', channelId: 'owner:master',
		sessionId: 'prior', workspacePath: process.env.DSH_HOME, nowMs: 100 });
	const repaired = restart();
	assert.deepEqual(repaired.ownerAnchorSession(), original);
	assert.deepEqual(readOwnerSession(db), { status: 'bound', sessionId: 'prior', source: 'hub' });
	repaired.stop();
	setKv(db, 'owner.anchorSession', 'elsewhere');
	const blocked = restart();
	t.after(() => blocked.stop());
	assert.equal(blocked.ownerAnchorSession(), null);
	assert.equal((await blocked.ownerBindingSummary()).needsSelection, true);
	await assert.rejects(blocked.ensureSession(bili), /选择|绑定/);
	assert.equal(blocked.chatForSession('prior').status, 'retired');
	services.sessions = new Map([['prior', { id: 'prior', header: {}, events: [] }]]);
	assert.equal((await blocked.bindOwnerSession('prior')).ok, true);
	assert.deepEqual(readOwnerSession(db), { status: 'bound', sessionId: 'prior', source: 'hub' });
});

test('live lookups never fall back to storage and inbound timestamps follow the claimed activation', async t => {
	const { gateway, services, db } = fixture(t, { noQq: true });
	services.sessions = new Map(['one', 'two'].map(id => [id, { id, header: {}, events: [] }]));
	assert.equal((await gateway.bindOwnerSession('one')).ok, true);
	const old = boundSession(gateway, 'one');
	assert.equal((await gateway.bindOwnerSession('two')).ok, true);
	assert.equal((await gateway.bindOwnerSession('one')).ok, true);
	const current = boundSession(gateway, 'one');
	assert.notEqual(current.id, old.id);
	recordSessionInbound(db, 'one', old.id, 10);
	assert.deepEqual(gateway.ownerAnchorSession(), current);
	recordSessionInbound(db, 'one', current.id, 20);
	assert.equal(gateway.ownerAnchorSession().last_inbound_at, 20);
	gateway.unbindSession('one');
	assert.equal(gateway.chatForSession('one').status, 'active');
	assert.equal(boundSession(gateway, 'one'), undefined);
	assert.equal(activeOwnerBinding(gateway, 'one', current.id), undefined);
});

test('workspace migration replaces a bound IM session exactly once', async t => {
	const { gateway, calls, bind } = fixture(t);
	bind('previous', { channelId: 'private:23456' });
	const workspacePath = gateway.workspacePath();
	assert.deepEqual(await gateway.migrateAll(), { migrated: 1, failed: [], workspacePath });
	const current = gateway.allSessions();
	assert.equal(current.length, 1);
	assert.equal(current[0].workspace_path, workspacePath);
	assert.deepEqual([...gateway.bound.keys()], [calls[0]]);
	assert.deepEqual(await gateway.migrateAll(), { migrated: 0, failed: [], workspacePath });
});

test('old QQ groups can move workspaces on a Web-only installation without a group client', async t => {
	const { gateway, bind, db } = fixture(t, { noQq: true });
	bind('previous', { channelId: 'group:23456' });
	assert.deepEqual(await gateway.migrateAll(), { migrated: 1, failed: [], workspacePath: gateway.workspacePath() });
	const row = findChatSession(db, 'qq', 'group:23456');
	assert.equal(row.title, 'QQ群·23456');
	assert.notEqual(row.session_id, 'previous');
	assert.equal(gateway.channel, undefined);
});

test('merging a Bili DM never retires a replacement that arrived during QQ creation', async t => {
	const { gateway, services, bind, db } = fixture(t);
	bind('original', bili);
	services.agents.create = async ({ sessionId }) => {
		bind('incoming', bili);
		return handle(sessionId);
	};
	await assert.rejects(gateway.ensureSession(bili), /绑定已变更/);
	assert.equal(findChatSession(db, 'hub', 'owner:master'), null);
	assert.equal(findChatSession(db, 'bili', bili.channelId).session_id, 'incoming');
	assert.deepEqual([...gateway.bound.keys()], ['incoming']);
});

test('a lock acquired on the effort retry keeps the existing row and a later recovery succeeds', async t => {
	const { gateway, services, db, bind, calls } = fixture(t);
	const row = bind('original');
	const options = [];
	services.agents.resume = async ({ agentOptions }) => {
		options.push(agentOptions);
		if (options.length === 1) throw new Error('unsupported effort');
		if (options.length === 2) throw Object.assign(new Error('busy'), { name: 'SessionAlreadyOwnedError' });
		return handle('original');
	};
	await assert.rejects(gateway.ensureSession(chat), { name: 'SessionAlreadyOwnedError' });
	assert.deepEqual(options, [model, { provider: model.provider, model: model.model }]);
	assert.deepEqual(findChatSession(db, 'hub', 'owner:master'), row);
	assert.deepEqual(calls, []);
	assert.equal((await gateway.ensureSession(chat)).id, 'original');
});

test('an unsuccessful replacement preserves both the current binding and its history', async t => {
	const { gateway, services, db, bind } = fixture(t);
	const row = bind('original');
	services.agents.resume = async () => { throw Error('cannot restore'); };
	services.agents.create = async () => { throw Error('cannot create'); };
	await assert.rejects(gateway.ensureSession(chat), /无法恢复主人主会话/);
	assert.deepEqual(findChatSession(db, 'hub', 'owner:master'), row);
	assert.equal(gateway.isOurSession('original'), true);
});

test('a persona refresh does not replace the chosen DSH session or mix an earlier DM into it', async t => {
	const { gateway, services, db, bind } = fixture(t);
	bind('old-qq');
	bind('old-bili', bili);
	services.agents.resume = async opts => handle(opts.resumeSessionId);
	gateway.replies.open('old-bili');
	setKv(db, 'persona.freshAfter', 101);
	const agent = await gateway.ensureSession(bili);
	assert.equal(agent.id, 'old-qq');
	assert.deepEqual([...gateway.bound.keys()], [agent.id]);
	assert.equal(gateway.hasActiveReply('old-bili'), false);
	assert.equal(gateway.chatForSession('old-bili').status, 'retired');
	assert.equal(gateway.chatForSession('old-bili').merged_into, agent.id);
});

for (const stage of ['create', 'resume']) test('stop during ' + stage + ' aborts DSH setup, releases the late handle and performs no DB access', async t => {
	const { gateway, services, bind, calls, db } = fixture(t);
	if (stage === 'resume') bind('original');
	const entered = Promise.withResolvers(), release = Promise.withResolvers();
	let disposed = 0;
	services.agents[stage] = async opts => {
		entered.resolve(opts.signal);
		await release.promise;
		return handle(opts.sessionId ?? opts.resumeSessionId, () => disposed++);
	};
	const result = gateway.ensureSession(chat);
	const signal = await entered.promise;
	gateway.stop();
	db.close();
	release.resolve();
	await assert.rejects(result, /网关已停止/);
	assert.equal(signal.aborted, true);
	assert.equal(disposed, 1);
	assert.deepEqual(calls, []);
});

test('a changed binding during failed recovery cannot retire or replace the new session', async t => {
	const { gateway, services, bind, calls, db } = fixture(t);
	bind('old');
	services.agents.resume = async () => {
		bind('new');
		throw Error('failed after rebind');
	};
	await assert.rejects(gateway.ensureSession(chat), /绑定已变更/);
	assert.equal(findChatSession(db, 'hub', 'owner:master').session_id, 'new');
	assert.equal(gateway.isOurSession('old'), false);
	assert.deepEqual(calls, []);
});

test('host restoration stops before applying a model to a replaced session', async t => {
	const { gateway, config, bind, calls } = fixture(t);
	bind('old');
	config.tools = { sessionAllow: 'master' };
	gateway.agentSetup.setup = async () => { bind('new'); };
	gateway.applyChatModelFor = () => calls.push('stale');
	await gateway.restoreBoundAgent({ ...handle('old').agent, ctx: {} });
	assert.deepEqual(calls, []);
});

test('applying permissions after an asynchronous recovery requires the original owner binding', async t => {
	const { gateway, bind, calls } = fixture(t);
	bind('old');
	gateway.ensureSession = async () => { bind('new'); return handle('old').agent; };
	const result = await gateway.applyOwnerPermissionNow('read-only');
	assert.equal(result.ok, false);
	assert.deepEqual(calls, []);
});

test('QQ reminder authority expires on a new binding generation even if the session ID is reused', t => {
	const { gateway, db, bind, config } = fixture(t);
	const row = bind('same');
	config.tools = { sessionAllow: 'master' };
	gateway.claimReminderAuthority('same', 1, {
		role: 'user', id: 'message', source: {
			kind: 'fish-soul/qq', channelId: chat.channelId, userId: qq, chatType: 'private', speakers: [{ userId: qq }]
		}, content: [{ type: 'text', text: '明天提醒我' }]
	});
	assert.equal(gateway.reminderAllowed('same', 'schedule_create'), true);
	db.prepare('UPDATE chat_session SET id=id+1 WHERE id=?').run(row.id);
	gateway.bound.set('same', findChatSession(db, 'hub', 'owner:master'));
	assert.equal(gateway.reminderAllowed('same', 'schedule_create'), false);
});

test('room reminder confirmations belong to one session and are forgotten on unbind and stop', t => {
	const { gateway, bind } = fixture(t);
	bind('room-owner');
	const runtime = sessionRuntimeFor(gateway);
	runtime.rememberRoom('room-owner', 'a', true);
	assert.equal(runtime.takeRoom('other', 'a'), false);
	assert.equal(runtime.takeRoom('room-owner', 'a'), true);
	assert.equal(runtime.takeRoom('room-owner', 'a'), false);
	runtime.rememberRoom('room-owner', 'b', true);
	gateway.unbindSession('room-owner');
	assert.equal(runtime.takeRoom('room-owner', 'b'), false);
	runtime.rememberRoom('other', 'c', true);
	gateway.stop();
	assert.equal(runtime.takeRoom('other', 'c'), false);
});

test('workspace stickers preserve local labels, filter other roots and repair an incorrect extension', async t => {
	const { gateway } = fixture(t);
	const { path } = await gateway.ensureWorkspace();
	for (let i = 1; i <= 35; i++) writeFileSync(join(path, '_stickers', i + '.png'), '');
	gateway.stickers = { list: () => [
		{ file: '9.png', tags: ['local'], workspacePath: path },
		{ file: '1.png', tags: ['other'], workspacePath: join(path, 'other') }
	] };
	const manifest = gateway.stickerManifest(path);
	assert.equal(manifest.length, 32);
	assert.deepEqual(manifest[0], { file: '9.png', tags: ['local'] });
	assert.deepEqual(manifest.find(s => s.file === '1.png').tags, []);
	assert.equal(await gateway.resolveMissingStickers('![ok](_stickers/9.gif)', {
		workspace_path: path, channel_id: chat.channelId, title: 'fixture'
	}), '![ok](_stickers/9.png)');
});
