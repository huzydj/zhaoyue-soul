// Synthetic conversations, real DSH registry/session, actual stdio MCP worker.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once, EventEmitter } from 'node:events';
import { Server } from 'node:net';
import { statSync, unlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { mountDshHost } from './dsh-host.mjs';
import { createChannelTools } from '../lib/channel-tools.js';
import { createExtensionRegistry } from '../lib/extensions.js';
import { createOwnerAcpTools } from '../lib/owner-acp-tools.js';

import { hostAnchorUrl, importDshPackage } from '../../shared/hostdeps.mjs';
const require = createRequire(hostAnchorUrl());
const [{ Context }, { validateSessionLog }, { defineTool }, { createUserMessage }] = await Promise.all([
	'cordis', 'dsh-session-store', 'dsh-tools', 'dsh-llm'
].map(name => importDshPackage(name)));

async function fixture(t, channel = 'qq-private') {
	const root = new Context();
	const bridge = createOwnerAcpTools();
	t.after(async () => {
		await bridge.close();
		await root.fiber.dispose();
	});
	await mountDshHost(root);
	const id = 'owner-fixture';
	const { agent } = await root.agents.create({ sessionId: id, agentOptions: { provider: 'test', model: 'fixture' } });
	const { session } = agent;
	const state = { live: true, calls: [] };
	const row = { id: 17, channel_id: 'private:123', session_id: id, status: 'active' };
	const owner = { channel, channelId: row.channel_id, recallInboundId: 'inbound', ownerRequestId: 'req',
		speakers: [{ ownerId: 'user:master' }] };
	const claims = new Map(), recalls = new Map();
	const gateway = {
		extensions: createExtensionRegistry(),
		masterQq: () => '123', isOurSession: () => true, isSlimOwner: () => true, isMasterChannel: name => name === row.channel_id,
		chatForSession: () => row, db: { prepare: () => ({ get: () => row }) }, isPaused: () => false,
		qqConfig: () => ({ enabled: true }), roomVoiceVerified: () => true, desktopPetVerified: () => true,
		reminderAllowed: () => false
	};
	const policy = createChannelTools(gateway, { audienceFor: id => claims.get(id), recallFor: id => recalls.get(id), promptSessionFor: () => owner });
	root.on('session/event', (s, event) => policy.event(s.id, event));
	root.on('tools/pre-execute', (exec, next) => state.approve && exec.name === 'recall' ? { kind:'ask' } : next());
	root.on('approval/request', async req => {
		await state.approve(req);
		return 'allowed-once';
	});
	root.tools.guard(exec => policy.guard(exec));
	root.on('tools/execute', async (exec, next) => {
		await state.beforeDispatch?.(exec);
		const reason = policy.dispatch(exec);
		return reason ? { isError: true, content: [{ type: 'text', text: reason }] } : next();
	});
	policy.ready();
	for (const name of ['recall', 'schedule_create', 'send_elsewhere', 'web_search', 'run_shell']) {
		root.tools.register(defineTool({
			name, description: 'synthetic ' + name, parameters: {},
			output: { schema: { type: 'string' }, render: (_, text) => [{ type: 'text', text }] },
			async execute(_args, exec) {
				assert.ok(policy.authority(exec));
				assert.equal(root.agents.requireInitiator(), agent);
				state.calls.push(name);
				await state.wait?.();
				return 'synthetic result';
			}
		}));
	}
	for (const name of ['recall', 'send_elsewhere']) t.after(policy.registerCoreDefinition(root.tools.get(name)));
	// This fixture exercises ACP cancellation and the reminder ledger. Grant
	// both stand-ins explicitly. owner-tools.mjs mounts the actual DSH plugins.
	for (const name of ['web_search', 'schedule_create']) t.after(gateway.extensions.registerOwnerTool({
		name, capabilities: ['interactive'], definition: root.tools.get(name)
	}));
	let n = 0;
	async function open(key = 'agent', source = channel) {
		owner.channel = source;
		owner.channelId = source === 'dsh' ? 'owner:master' : row.channel_id;
		const turn = ++n, step = 1;
		const controller = new AbortController();
		const audience = source === 'qq-private' ? row.channel_id : source === 'dsh' ? 'web-owner' :
			'fish-soul/' + (source === 'room' ? 'room-voice' : 'desktop-pet') + '/req';
		const sourceKind = source === 'dsh' ? 'user' : 'fish-soul/' +
			(source === 'qq-private' ? 'qq' : source === 'room' ? 'room-voice' : source);
		const claim = { sourceKind, human: true, turn, audience, bindingId: row.id, toolOrigin: source, room: source === 'room' };
		if (source === 'dsh') claim.web = { agent };
		session.append('turn/start', { turn });
		session.append('step/start', { turn, step });
		claims.set(id, claim);
		recalls.set(id, { turn, session: owner });
		const event = { turn, step, agent, signal: controller.signal };
		policy.request(event);
		let admitted = false;
		const lease = await bridge.open({
			...event, key, channel:source, model: 'gemini-4-neon-high', gateway, channelTools: policy, tools: (await root.systemPrompt.assemble({ scope: agent, agent })).tools,
			validate: () => state.live && policy.verify(agent)?.claim === claim,
			admit() {
				if (admitted) return;
				admitted = true;
				session.append('user/message', createUserMessage({
					content: [{ type: 'text', text: 'synthetic' }], source: { kind: 'user' }
				}), { surfaceOp: 'append' });
			}
		});
		async function finish() {
			await lease.finish();
			session.append('step/end', { turn, step });
			session.append('turn/end', { turn, reason: { kind: 'completed' } });
		}
		return { lease, finish, controller };
	}
	return { open, session, state, row, bridge };
}

// Feed MCP frames directly to the server so this test also runs without
// permission to bind a Unix socket. The registry, loop and guards are real.
test('in-memory ACP reuses a stable catalog across owner sources and revokes stale grants', async t => {
	let server;
	const listen = t.mock.method(Server.prototype, 'listen', function (path, ready) {
		server = this;
		writeFileSync(path, '');
		Object.defineProperty(this, 'listening', { value:true });
		this.close = done => { unlinkSync(path); done(); };
		ready();
		return this;
	});
	const { open, state, bridge } = await fixture(t);
	const socket = Object.assign(new EventEmitter(), {
		setTimeout() {}, setEncoding() {}, write(data) { this.emit('result', JSON.parse(data)); },
		destroy() { this.destroyed = true; this.emit('close'); }
	});
	let sequence = 0, catalog;
	async function rpc(method, params) {
		const result = once(socket, 'result');
		socket.emit('data', JSON.stringify({ jsonrpc:'2.0', id:++sequence, method, params }) + '\n');
		return (await result)[0].result;
	}
	for (const source of ['qq-private', 'room', 'desktop-pet', 'dsh']) {
		const { lease, finish } = await open('stable', source);
		if (!catalog) {
			server.emit('connection', socket);
			socket.emit('data', lease.mcpServers[0].env[0].value + '\n');
			await rpc('initialize');
			catalog = await rpc('tools/list');
		}
		assert.deepEqual(await rpc('tools/list'), catalog);
		assert.equal((await rpc('tools/call', { name:'recall' })).isError, false);
		assert.equal((await rpc('tools/call', { name:'schedule_create' })).isError, true);
		await finish();
		assert.equal((await rpc('tools/call', { name:'recall' })).isError, true);
	}
	const last = await open('stable', 'room');
	state.beforeDispatch = () => { state.live = false; last.controller.abort(); };
	assert.equal((await rpc('tools/call', { name:'recall' })).isError, true);
	await last.finish();
	assert.deepEqual(state.calls, Array(4).fill('recall'));
	await assert.rejects(bridge.open({ key:'stable', channel:'bili-private', tools:catalog.tools,
		signal:new AbortController().signal, validate:() => true }), /权限已失效/);
	assert.equal(listen.mock.callCount(), 1);
});

function client(t, lease, wrongToken = false) {
	const [config] = lease.mcpServers;
	const env = Object.fromEntries(config.env.map(({ name, value }) => [name, wrongToken ? 'invalid' : value]));
	const child = spawn(config.command, config.args, { env, stdio: ['pipe', 'pipe', 'inherit'] });
	t.after(() => { if (child.exitCode == null) child.kill(); });
	const exit = once(child, 'exit');
	const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
	let number = 0;
	const send = (method, params = {}, id = ++number) => {
		child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params, id }) + '\n');
	};
	const notify = (method, params) => child.stdin.write(JSON.stringify({ jsonrpc:'2.0', method, params }) + '\n');
	const read = async () => JSON.parse((await lines.next()).value);
	const rpc = async (...args) => { send(...args); return read(); };
	const init = () => rpc('initialize', { protocolVersion: '2025-06-18' });
	const call = (name, id) => rpc('tools/call', { name, arguments: {} }, id);
	return { init, call, rpc, read, send, notify, disconnect: () => child.stdin.end(), exit };
}

test('MCP executes verified calls via DSH and persists replayable events, with no fallback after use', { timeout: 8000 }, async t => {
	const { open, session, state } = await fixture(t);
	const { lease, finish } = await open();
	const mcp = client(t, lease);
	const path = lease.mcpServers[0].args[1];
	assert.equal(statSync(dirname(path)).mode & 0o777, 0o700);
	assert.equal(statSync(path).mode & 0o777, 0o600);
	assert.equal((await mcp.init()).result.protocolVersion, '2025-06-18');
	const list = (await mcp.rpc('tools/list')).result.tools;
	assert.deepEqual(list.map(x => x.name), lease.names);
	assert.ok(!lease.names.includes('run_shell'));
	assert.equal(list[0].inputSchema.type, 'object');
	assert.equal((await mcp.call('run_shell')).result.isError, true);
	assert.equal(lease.used, false);
	const result = (await mcp.call('recall', 'unique')).result;
	assert.deepEqual(result, { isError: false, content: [{ type: 'text', text: 'synthetic result' }] });
	assert.ok((await mcp.call('recall', 'unique')).error);
	assert.equal((await mcp.call('schedule_create')).result.isError, true);
	assert.equal(lease.used, true);
	await finish();
	assert.equal((await mcp.call('recall')).result.isError, true);
	assert.deepEqual(state.calls, ['recall']);
	const events = session.snapshotEvents();
	assert.deepEqual(events.map(e => e.type), ['turn/start', 'step/start', 'user/message', 'assistant/message',
		'tool/call', 'tool/result', 'assistant/message', 'tool/call', 'tool/result', 'step/end', 'turn/end']);
	assert.equal(events[3].data.message.source.provider, 'antigravity-acp');
	assert.equal(events[3].data.message.content[0].id, events[4].data.callId);
	assert.equal(events[4].data.callId, events[5].data.message.toolCallId);
	assert.deepEqual(events[5].sourceEventSeqs, [events[4].seq]);
	assert.equal(events[8].data.message.isError, true);
	assert.doesNotThrow(() => validateSessionLog(session.header, events));
});

test('room and desktop share the owner catalog, binding checked at dispatch', { timeout: 8000 }, async t => {
	const room = await fixture(t, 'room');
	const voice = await room.open();
	assert.deepEqual(voice.lease.names, ['recall', 'schedule_create', 'send_elsewhere', 'web_search']);
	const pet = await fixture(t, 'desktop-pet');
	const { lease, finish } = await pet.open();
	const mcp = client(t, lease);
	await mcp.init();
	assert.deepEqual(lease.names, voice.lease.names);
	assert.equal((await mcp.call('send_elsewhere')).result.isError, false);
	pet.state.beforeDispatch = () => pet.row.id++;
	assert.equal((await mcp.call('recall')).result.isError, true);
	assert.deepEqual(pet.state.calls, ['send_elsewhere']);
	await finish();
	await voice.finish();
});

test('worker authentication, revocation, per-turn reuse and key rotation', { timeout: 8000 }, async t => {
	const { open, state, bridge } = await fixture(t);
	const first = await open();
	await client(t, first.lease, true).exit;
	const mcp = client(t, first.lease);
	await mcp.init();
	first.controller.abort();
	assert.equal((await mcp.call('recall')).result.isError, true);
	await first.finish();
	const second = await open();
	assert.equal((await mcp.call('recall')).result.isError, false);
	await second.finish();
	const changed = await open('new-persona');
	await mcp.exit;
	assert.notEqual(changed.lease.mcpServers[0].args[1], first.lease.mcpServers[0].args[1]);
	await changed.finish();
	await bridge.close();
	assert.deepEqual(state.calls, ['recall']);
});

test('disposing the owner session while binding the private socket withdraws the lease', { timeout: 8000 }, async t => {
	const { open, bridge } = await fixture(t);
	const initializing = open();
	const closed = bridge.close();
	await assert.rejects(initializing, /权限已失效/);
	await closed;
	await assert.rejects(bridge.open({}), /权限已失效/);
});

test('finish drains running tool and drops queued calls after authority ends', { timeout: 8000 }, async t => {
	const { open, state, session } = await fixture(t);
	const waiting = Promise.withResolvers(), release = Promise.withResolvers();
	state.wait = () => { waiting.resolve(); return release.promise; };
	const { lease, finish } = await open();
	const mcp = client(t, lease);
	await mcp.init();
	mcp.send('tools/call', { name: 'recall' });
	mcp.send('tools/call', { name: 'web_search' });
	await waiting.promise;
	const closing = finish();
	state.live = false;
	release.resolve();
	await closing;
	assert.deepEqual(state.calls, ['recall']);
	assert.equal((await mcp.read()).result.isError, true);
	assert.equal((await mcp.read()).result.isError, true);
	assert.equal(session.snapshotEvents().at(-3).type, 'tool/result');
});

for (const reason of ['cancel', 'disconnect', 'finish']) {
	test('MCP ' + reason + ' revokes an admitted call before DSH dispatch', { timeout: 8000 }, async t => {
		const { open, state, session } = await fixture(t);
		const { lease, finish, controller } = await open();
		const mcp = client(t, lease);
		await mcp.init();
		const waiting = Promise.withResolvers(), release = Promise.withResolvers();
		const gate = reason === 'finish' ? 'beforeDispatch' : 'approve';
		state[gate] = exec => {
			waiting.resolve(exec.signal);
			if (gate === 'beforeDispatch') exec.signal = new AbortController().signal; // DSH timeout wrapper
			return release.promise;
		};
		mcp.send('tools/call', { name: 'recall' }, 'pending');
		const signal = await waiting.promise;
		let closing;
		try {
			if (reason === 'cancel') {
				mcp.notify('notifications/cancelled', { requestId: 'pending' });
				await mcp.rpc('ping');
			} else if (reason === 'disconnect') {
				mcp.disconnect();
				await once(signal, 'abort', { signal: AbortSignal.timeout(2000) });
			} else closing = finish();
			assert.equal(signal.aborted, true);
			assert.equal(controller.signal.aborted, false);
		} finally { release.resolve(); }
		if (reason === 'cancel') assert.equal((await mcp.call('web_search')).result.isError, false);
		await (closing ?? finish());
		assert.deepEqual(state.calls, reason === 'cancel' ? ['web_search'] : []);
		const events = session.snapshotEvents();
		if (gate === 'approve') assert.equal(events.find(e => e.type === 'approval/decided').data.outcome, 'cancelled');
		const result = events.find(event => event.type === 'tool/result');
		assert.equal(result.data.message.isError, true);
	});
}

test('the installed MCP SDK negotiates and calls the single-file worker under Landlock', { timeout: 8000 }, async t => {
	const { Client } = await import(require.resolve('@modelcontextprotocol/client'));
	const { StdioClientTransport } = await import(require.resolve('@modelcontextprotocol/client/stdio'));
	const { open, state } = await fixture(t);
	const { lease, finish } = await open();
	const [server] = lease.mcpServers;
	const child = new StdioClientTransport({
		command: '/usr/bin/setpriv',
		args: [
			'--no-new-privs', '--landlock-access', 'fs:read-file,read-dir,execute',
			'--landlock-rule', 'path-beneath:read-file,read-dir:/usr/lib',
			'--landlock-rule', 'path-beneath:read-file,read-dir:/usr/share',
			'--landlock-rule', 'path-beneath:read-file,execute:/lib64/ld-linux-x86-64.so.2',
			'--landlock-rule', 'path-beneath:read-file:/dev/urandom',
			'--landlock-rule', 'path-beneath:read-file:/etc/ld.so.cache',
			'--landlock-rule', 'path-beneath:read-file:/etc/ssl/openssl.cnf',
			'--landlock-rule', 'path-beneath:read-file,execute:' + server.command,
			'--landlock-rule', 'path-beneath:read-file:' + server.args[0],
			'--', server.command, ...server.args
		],
		env: Object.fromEntries(server.env.map(({ name, value }) => [name, value]))
	});
	const sdk = new Client({ name: 'offline-bridge', version: '1.0.0' }, { versionNegotiation: { mode: 'auto' } });
	try {
		await sdk.connect(child);
		assert.deepEqual((await sdk.listTools()).tools.map(tool => tool.name), lease.names);
		const result = await sdk.callTool({ name: 'recall', arguments: {} });
		assert.deepEqual(result.content, [{ type: 'text', text: 'synthetic result' }]);
		assert.deepEqual(state.calls, ['recall']);
	} finally {
		await sdk.close();
		await finish();
	}
});
