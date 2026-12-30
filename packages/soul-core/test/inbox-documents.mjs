import assert from 'node:assert/strict';
import {
	chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, renameSync,
	rmSync, statSync, symlinkSync, truncateSync, unlinkSync, utimesSync, writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { loadHostDeps } from '../lib/hostdeps.mjs';
import { insertChatSession } from '../lib/storage/sessions.js';
import { openDatabase } from '../lib/db.js';
import { resolveOrCreatePerson } from '../lib/storage/people.js';
import { ChatGateway } from '../lib/gateway.js';
import { DOCUMENT_WARNING, inboxReader, saveInboxDocument } from '../lib/inbox-documents.js';
import { createToolPolicy } from '../lib/tool-policy.js';
import { registerCoreTools } from '../lib/tools-core.js';
import { createTurnContext } from '../lib/turn-context.js';
import { installTurnEvents } from '../lib/turn-events.js';

const { defineTool } = await loadHostDeps();
const toolName = 'read_inbox_doc';
const scope = { sessionId: 'owner', channelId: 'private:12345', bindingId: 17, turn: 1 };
const unavailable = /文档不可用/;

function home(t) {
	const root = mkdtempSync(join(tmpdir(), 'qq-inbox-'));
	const prev = process.env.DSH_HOME;
	process.env.DSH_HOME = root;
	t.after(() => {
		if (prev === undefined) delete process.env.DSH_HOME;
		else process.env.DSH_HOME = prev;
		rmSync(root, { recursive: true, force: true });
	});
	const dir = join(root, 'fish-soul', 'inbox-docs');
	const file = id => join(dir, readdirSync(dir).find(name => name.endsWith('-' + id + '.md')));
	return { root, dir, file };
}

test('文档 ID 只在本会话、绑定代和 QQ 私聊内有效，拒绝路径和无效参数', t => {
	const { dir, file } = home(t);
	const id = saveInboxDocument(scope, '私聊资料');
	assert.match(id, /^[a-f0-9]{32}$/);
	assert.equal(statSync(dir).mode & 0o777, 0o700);
	assert.equal(statSync(file(id)).mode & 0o777, 0o600);
	assert.equal(saveInboxDocument({ ...scope, channelId: 'group:12345' }, '禁止'), undefined);
	const read = inboxReader(exec => exec.scope);
	const exec = { agent: {}, scope };
	assert.match(read({ id }, exec), /私聊资料/);
	for (const patch of [{ sessionId: 'other' }, { bindingId: 18 }, { channelId: 'private:54321' }]) {
		assert.match(read({ id }, { ...exec, scope: { ...scope, ...patch } }), unavailable);
	}
	for (const bad of [file(id), '../' + id, id + '.md', null]) assert.match(read({ id: bad }, exec), unavailable);
	for (const bad of [{ path: file(id) }, { offset: -1 }, { offset: 1.5 }, { limit: 0 }, { limit: 8001 }]) {
		assert.match(read({ id, ...bad }, exec), /有效字节偏移/);
	}
});

test('多字节续读不拆字，跨文档和同轮补充共用配额，下一轮重置', t => {
	home(t);
	const id = saveInboxDocument(scope, '汉🌱A尾');
	const next = saveInboxDocument(scope, '文'.repeat(9000));
	const read = inboxReader(exec => ({ ...scope, turn: exec.turn }));
	const exec = { agent: {}, turn: 1 };
	const first = read({ id, limit: 2 }, exec);
	assert.ok(first.includes(DOCUMENT_WARNING));
	assert.match(first, /offset=7，.*31998 字/);
	assert.match(first, /\n汉🌱\n【资料结束】$/);
	assert.match(read({ id, offset: 1 }, exec), unavailable);
	assert.match(read({ id, offset: 7 }, exec), /已到末尾，.*31996 字.*\n.*\nA尾\n/);
	for (let i = 0; i < 3; i++) {
		assert.match(read({ id: next }, { ...exec }), /\n文{8000}\n/);
	}
	const last = read({ id: next }, exec);
	assert.match(last, /offset=23988，.*剩余 0 字/);
	assert.match(read({ id }, exec), /已读取 32000 字/);
	assert.match(read({ id }, { ...exec, turn: 2 }), /剩余 31996 字/);
});

test('不读放松权限、硬链接、符号链接或被重定向的目录', t => {
	const { root, dir, file } = home(t);
	const id = saveInboxDocument(scope, '私聊资料');
	const path = file(id);
	const read = inboxReader(() => scope);
	const check = () => assert.match(read({ id }, { agent: {} }), unavailable);
	chmodSync(path, 0o644);
	check();
	chmodSync(path, 0o600);
	const other = join(root, 'other');
	linkSync(path, other);
	check();
	unlinkSync(path);
	symlinkSync(other, path);
	check();
	const id2 = saveInboxDocument(scope, '另一份');
	const moved = join(root, 'moved');
	renameSync(dir, moved);
	symlinkSync(moved, dir);
	assert.match(read({ id: id2 }, { agent: {} }), unavailable);
	assert.equal(saveInboxDocument(scope, '不写入'), undefined);
});

test('过期立即拒读，写入时只清理受管过期文件，满额不驱逐未过期文件', t => {
	const { root, dir, file } = home(t);
	const expired = saveInboxDocument(scope, '旧');
	const stale = file(expired);
	const live = file(saveInboxDocument(scope, '新'));
	const legacy = join(root, 'fish-soul', 'files');
	mkdirSync(legacy);
	const others = [join(dir, 'notes.md'), join(legacy, 'legacy.txt')];
	for (const path of others) writeFileSync(path, '保留');
	const age = days => new Date(Date.now() - days * 86400_000);
	for (const path of [stale, ...others]) utimesSync(path, age(8), age(8));
	utimesSync(live, age(6), age(6));
	assert.match(inboxReader(() => scope)({ id: expired }, { agent: {} }), unavailable);
	truncateSync(live, 256 * 1024 * 1024); // Sparse file, no large buffer.
	assert.equal(saveInboxDocument(scope, '超限'), undefined);
	assert.equal(existsSync(stale), false);
	for (const path of [live, ...others]) assert.ok(existsSync(path));
});

// Exercise the gateway and turn claims with an in-memory host registry and no live transports.
function host(t, mode = 'memory') {
	const { root } = home(t);
	const db = openDatabase();
	const config = { masterQqUin: '12345', qq: { enabled: true }, tools: { sessionAllow: mode } };
	const getConfig = () => config;
	const clock = { now: Date.now };
	const tools = new Map(), hooks = {};
	let guard;
	const ctx = {
		effect: fn => fn(), on: (name, fn) => { hooks[name] = fn; },
		tools: {
			register: tool => tools.set(tool.name, tool), getRegistration: name => tools.get(name),
			include(source) { this.register(source.getAll()[0]); },
			getAll: () => [...tools.values()],
			guard: fn => { guard = fn; }
		},
		agentPresets: { composedPreset: () => 'companion' }
	};
	const bind = sessionId => insertChatSession(db, {
		channel: 'hub', channelId: 'owner:master', sessionId, workspacePath: root, nowMs: Date.now()
	});
	const gateway = new ChatGateway({ ctx, db, clock, getConfig, channel: null, soul: {} });
	const row = bind(scope.sessionId);
	gateway.bound.set(scope.sessionId, row);
	t.after(() => { gateway.stop(); db.close(); });
	const turns = createTurnContext({ gateway, db, clock, getConfig, journal: { recent: () => [], add() {} },
		life: { surfacePendingFor: () => [] } });
	const access = createToolPolicy({ gateway, getConfig, turns, search: {} });
	gateway.start({ access });
	access.install(ctx);
	installTurnEvents(ctx, { gateway, turns, channelTools: access.channelTools, routineTurns: { claim() {} } });
	registerCoreTools({ ctx, defineTool, gateway, access, turns, getConfig });
	const tool = tools.get(toolName);
	const agent = { ctx, id: row.session_id, session: { id: row.session_id, header: {} } };
	const exec = { agent, signal: new AbortController().signal, name: toolName, callId: 'call' };
	const userId = config.masterQqUin;
	const person = resolveOrCreatePerson(db, { qqUin: userId, nickname: '测试', nowMs: Date.now(), masterQqUin: userId });
	turns.beginTurn(agent.id, { channel: 'qq-private', channelId: scope.channelId, recallInboundId: 'message',
		recallPayloadId: 'payload', speakers: [{ person, userId, text: '帮我看文档' }] });
	let turn = 0;
	const claim = (source = {}, id = 'payload', steer = false) => {
		if (!steer) { gateway.replies.finish(agent.id); turn++; }
		const message = {
			id, role: 'user', content: [{ type: 'text', text: '帮我看文档' }],
			source: source.kind === 'user' ? source : {
				kind: 'fish-soul/qq', chatType: 'private', messageId: 'message', channelId: scope.channelId,
				userId, speakers: [{ userId }], ...source
			}
		};
		hooks['agent/inbox/claimed']({ agent, turn, message });
	};
	const visible = async (arg = exec) => Boolean(access.channelTools.view(arg) &&
		access.channelTools.forAgent(arg.agent, [tool])?.length === 1);
	const mask = async channelId => {
		let registry;
		const local = { effect: fn => fn(), tools: {
			setRoot(root) {
				registry = root;
				const definitions = [...tools.values(), { name: 'read_file' }, { name: 'subagent' }];
				return root.include({
					get: name => definitions.find(d => d.name === name),
					getAll: () => definitions
				});
			},
			guard() {}
		}, on() {} };
		await gateway.agentSetup.setup(local, channelId, agent);
		return registry.getAll(agent).map(tool => tool.name);
	};
	const id = saveInboxDocument({ ...scope, bindingId: row.id }, '主人私聊文档');
	const execute = (arg = exec) => tool.execute({ id }, arg);
	return { claim, visible, mask, guard, execute, dispatch: hooks['tools/execute'], access, exec, bind, config, tool };
}

test('记忆模式只给主人 QQ 私聊增设续读，必须匹配当前主代理、来源与收件凭据', async t => {
	const f = host(t);
	const owner = await f.mask('owner:master');
	assert.ok(owner.includes(toolName));
	for (const name of ['read_file', 'subagent']) assert.ok(!owner.includes(name));
	for (const channel of ['group:12345', 'private:54321', 'bili:12345']) assert.ok(!(await f.mask(channel)).includes(toolName));
	assert.deepEqual(f.tool.parameters.required, ['id']);
	assert.deepEqual(Object.keys(f.tool.parameters.properties).sort(), ['id', 'limit', 'offset']);
	assert.equal(f.tool.parameters.additionalProperties, false);
	assert.equal(await f.visible(), false);
	f.claim();
	assert.equal(await f.visible(), true);
	const step = { ...f.exec, turn: 1, step: 1 };
	f.access.channelTools.request(step);
	f.access.channelTools.event(scope.sessionId, { type: 'tool/call', data: step });
	assert.equal(f.guard(f.exec), undefined);
	assert.match(await f.dispatch(f.exec, () => f.execute()), /主人私聊文档/);
	for (const patch of [{ agent: { ...f.exec.agent } }, { parent: {} }, { signal: AbortSignal.abort() }]) {
		const arg = { ...f.exec, ...patch };
		assert.equal(await f.visible(arg), false);
		assert.ok(f.guard(arg));
		assert.doesNotMatch(await f.execute(arg), /主人私聊文档/);
	}
	for (const header of [{ isSeeded: true }, { origin: 'subagent' }, { delegationDepth: 1 }, { parentSession: 'other' }]) {
		f.exec.agent.session.header = header;
		assert.equal(await f.visible(), false);
		assert.ok(f.guard(f.exec));
	}
	f.exec.agent.session.header = {};
	f.config.qq.enabled = false;
	assert.equal(await f.visible(), false);
	assert.doesNotMatch(await f.execute(), /主人私聊文档/);
	f.config.qq.enabled = true;
	f.config.masterQqUin = '54321';
	assert.equal(await f.visible(), false);
	assert.ok(f.guard(f.exec));
});

test('非主人、群、共享会话的其他来源、错误收件凭据或同轮混合都不能看见或执行续读', async t => {
	const f = host(t);
	for (const [source, id] of [
		[{ userId: '54321', channelId: 'private:54321', speakers: [{ userId: '54321' }] }],
		[{ speakers: [{ userId: '12345' }, { userId: '54321' }] }],
		[{ chatType: 'group', channelId: 'group:12345' }], [{ kind: 'user', rpcId: 'web' }],
		[{ kind: 'fish-soul/bili', channelId: 'bili:12345' }], [{}, 'wrong-payload'], [{ messageId: 'wrong-message' }]
	]) {
		f.claim(source, id);
		assert.equal(await f.visible(), false);
		assert.ok(f.guard(f.exec));
		assert.doesNotMatch(await f.execute(), /主人私聊文档/);
	}
	f.claim();
	assert.ok(await f.visible());
	f.claim({ kind: 'user', rpcId: 'web' }, 'web', true);
	assert.equal(await f.visible(), false);
	assert.ok(f.guard(f.exec));
	assert.doesNotMatch(await f.execute(), /主人私聊文档/);
});

test('陪伴模式按已核实的 QQ 来源声明工具，换绑后已放行的调用也失效', async t => {
	const f = host(t, 'master');
	assert.ok((await f.mask('owner:master')).includes(toolName));
	f.claim();
	assert.equal(await f.visible(), true);
	const policy = f.access.channelTools;
	assert.equal(policy.visible('qq-private', toolName, scope.sessionId), true);
	for (const channel of ['room', 'desktop-pet', 'dsh', 'bili-private']) assert.equal(policy.visible(channel, toolName, scope.sessionId), true);
	const step = { ...f.exec, turn: 1, step: 1 };
	policy.request(step);
	policy.event(scope.sessionId, { type: 'tool/call', data: step });
	assert.equal(f.guard(f.exec), undefined);
	f.bind('replacement');
	assert.equal((await f.dispatch(f.exec, assert.fail)).isError, true);
	assert.equal(await f.visible(), false);
	assert.doesNotMatch(await f.execute(), /主人私聊文档/);
});
