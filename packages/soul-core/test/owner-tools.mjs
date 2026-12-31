// No network listener or device. Exercise the real claim, bridge receipt,
// prompt, native guard and dispatch paths on a single simulated DSH agent.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { SEARCH_ROUTE_ID } from '@zhaoyue-soul/shared/web-search';
import { createSearch } from '../lib/search-runtime.js';
import { importDshPackage, wrapHostDefineTool } from '../lib/hostdeps.mjs';
import { mountTerminal } from './terminal-fixture.mjs';
import { scheduleId, scheduledMessage } from './owner-delivery-fixture.mjs';
import { compactOwnerTools } from '../lib/tools-prompt.js';
import { hostDefinition, ownerHostTool, readyHostTool } from '../lib/owner-host-tools.js';
import { Bridge } from '../../../modules/desktop-companion/bridge.mjs';
import { insertChatSession } from '../lib/storage/sessions.js';
import { openDatabase } from '../lib/db.js';
import { resolveOrCreateBiliPerson } from '../lib/storage/people.js';
import { ChatGateway } from '../lib/gateway.js';
import { chatReplyBinding } from '../lib/chat-route.js';
import { DESKTOP_TERMINAL_TOOLS } from '../lib/device-policy.js';
import { OWNER_WEB_CHANNEL_ID } from '../lib/gateway-constants.js';
import { SCHEDULE_TOOLS } from '../lib/tool-catalog.js';
import { createToolPolicy } from '../lib/tool-policy.js';
import { upsertMediaChunk, upsertMediaWork } from '../lib/media-memory.js';
import { registerCoreTools } from '../lib/tools-core.js';
import { ownerSources } from '../lib/background-ownership.js';
import { ChatDigester, ChatJournal, insertMemory } from '../lib/soul-memory.js';
import { createTurnContext } from '../lib/turn-context.js';
import { installTurnEvents } from '../lib/turn-events.js';

const { ToolStep } = await importDshPackage('dsh-tools/pipeline');
const qq = 'private:12345', bili = 'bili:67890';
const pc = 'mcp__openterminal__exec_command';
const proof = { verified: true, score: .81, threshold: .5, mode: 'wake' };
const screen = 'screen_companion_look';
const common = ['chat_search', 'browse_history', 'remember', 'recall', 'forget', 'update_longterm_setting',
	'work_memory', 'save_quirk', 'send_elsewhere', 'subagent', 'read_image', 'web_search', 'codex_task',
	'room_sensors', 'draw_local', screen, ...DESKTOP_TERMINAL_TOOLS];
const catalog = [...common, ...SCHEDULE_TOOLS, 'read_inbox_doc'].sort();

const [{ Context }, { SystemPrompt }, { ToolRuntime, defineTool }, { createScope }, fs, web, schedule, subagent, native] =
	await Promise.all(['cordis', 'dsh-system-prompt', 'dsh-tools', 'dsh-scope', 'dsh-tool-fs', 'dsh-tool-web',
		'dsh-tool-schedule', 'dsh-tool-subagent', 'dsh-tool-registry-native'].map(name => importDshPackage(name)));

function mockTool(name) {
	return defineTool({ name, description: 'fixture', parameters: {},
		output: { schema: { type: 'string' }, render: () => [] }, execute: assert.fail });
}

// Real Cordis registrations in a parent preset, including 0.4's
// agent-specific web readiness. No providers execute.
async function mountTools(t, agent, routes) {
	const root = new Context();
	t.after(() => root.fiber.dispose());
	root.provide('sessionProjections', { register: () => ({ stateOf: () => ({ sections: [] }) }) });
	await root.plugin(SystemPrompt, {});
	await root.plugin(ToolRuntime, {});
	await root.plugin(native, {});
	for (const service of ['fs', 'workingDirectory', 'attachments']) root.provide(service, {});
	root.provide('schedule', { deliveryLimits: () => ({ newSessionIntervalSeconds: 60 }) });
	root.provide('web', { searchReady: () => true });
	agent.options = {};
	agent.model = { current: () => ({ provider: 'fixture' }) };
	const provider = { name: 'fixture', inheritsParentContext: false, continuable: true, capabilities: { agentOptions: true, depthLimit: true } };
	root.provide('subagents', { getProvider: () => provider, resolveMaxDepth: () => 2 });
	root.provide('agents', { list: () => [agent] });
	root.provide('subagentModelSelection', { allowedRoutes: () => routes, defaultRoute: () => undefined });
	const key = {}, preset = createScope(root, key);
	agent.ctx = createScope(root, agent, { parent: key }).ctx;
	const fileTools = () => preset.ctx.plugin(fs, { write: false, edit: false });
	const files = fileTools();
	await files;
	const webPlugin = preset.ctx.plugin(web, { fetch: false });
	await webPlugin;
	await preset.ctx.plugin(schedule, {});
	await preset.ctx.plugin(subagent, { provider: provider.name, modelSelection: true, modelDiscovery: !!routes });
	await root.serial('agent/created', { agent });
	for (const name of ['read_image', 'read', 'web_search', 'subagent', ...SCHEDULE_TOOLS])
		assert.equal(hostDefinition(name, agent)?.name, name, name);
	const terminal = mountTerminal(root);
	await terminal;
	const addons = new Map();
	for (const name of ['save_quirk', screen, 'room_sensors', 'codex_task', 'draw_local'])
		addons.set(name, root.tools.register(mockTool(name)));
	return { root, preset, files, fileTools, terminal, addons, key, webPlugin };
}

async function fixture(t, anchor = OWNER_WEB_CHANNEL_ID, routes) {
	const home = mkdtempSync(join(tmpdir(), 'owner-tools-'));
	const prior = process.env.DSH_HOME;
	process.env.DSH_HOME = home;
	t.after(() => {
		if (prior === undefined) delete process.env.DSH_HOME;
		else process.env.DSH_HOME = prior;
		rmSync(home, { recursive: true, force: true });
	});
	const db = openDatabase(), clock = { now: Date.now };
	const config = { masterQqUin: '12345', qq: { enabled: true }, bili: { enabled: true, autoReply: true, masterUid: '67890' },
		tools: { sessionAllow: 'master', web: { enabled: true, provider: 'host' } }, desktopPet: { trustedHosts: ['pc'] }, routines: { allowVoiceScheduleWrite: true } };
	const getConfig = () => config;
	const hooks = {}, tools = new Map();
	const id = 'dsh-owner-fixture';
	const agent = { id, session: { id, header: {} } };
	const host = await mountTools(t, agent, routes);
	const ctx = {
		on(name, fn) {
			if (name === 'tools/change') return host.root.on(name, fn);
			hooks[name] = fn;
		},
		effect: fn => fn(), get() {},
		tools: {
			register(tool) {
				tools.set(tool.name, tool);
				return host.root.tools.register(tool);
			},
			include(source) {
				const [tool] = source.getAll();
				tools.set(tool.name, tool);
				return host.root.tools.include(source);
			},
			getRegistration: (name, scope) => host.root.tools.getRegistration(name, scope),
			guard: fn => { hooks.guard = fn; }
		}
	};
	const gateway = new ChatGateway({ ctx, db, clock, getConfig, channel: null });
	const row = insertChatSession(db, { channel: anchor === qq ? 'qq' : 'hub', channelId: anchor,
		sessionId: id, workspacePath: home, nowMs: Date.now() });
	gateway.bound.set(id, row);
	// Model both supported contracts independently of the migration and route resolver.
	gateway.sessionOwnerChat = chat => [qq, bili].includes(chat.channelId) ? { channelId: anchor } : chat;
	gateway.isOwnerAnchor = name => name === anchor;
	gateway.onSessionEvent = () => {};
	const person = resolveOrCreateBiliPerson(db, { biliUid: '67890', masterBiliUid: '67890',
		masterQqUin: '12345', nickname: 'fixture', nowMs: Date.now() });
	const turns = createTurnContext({ gateway, db, clock, getConfig, journal: { recent: () => [], add() {} },
		life: { noteInteraction() {}, surfacePendingFor: () => [] } });
	let searches = 0;
	const search = { ...createSearch({ ctx: host.root, db, getConfig, gateway }),
		reserveWebUse: () => { searches++; return true; }, noteWebUse() {}, markHostWebSeen() {} };
	const access = createToolPolicy({ gateway, getConfig, turns, search });
	access.install(ctx);
	installTurnEvents(ctx, { gateway, turns, channelTools: access.channelTools, routineTurns: { claim() {}, event() {} }, log: assert.fail });
	registerCoreTools({ ctx, gateway, db, clock, getConfig, access, turns, defineTool: wrapHostDefineTool(defineTool),
		webConfig: search.webConfig, runWebSearch: search.runWebSearch,
		life: { getOwner: () => ownerSources(config, row.channel === 'hub' ? row : null) },
		embeddingCfg: () => ({ enabled: false }), retrievalCfg: () => ({}), memoryLabel: row => row.content });
	gateway.start({ access, soul: { ...turns.bridgeTurns, webConfig: search.webConfig } });
	const bridge = new Bridge(':memory:', () => row, async () => ({ agent }), turns.bridgeTurns);
	bridge.getConfig = getConfig;
	bridge.trustedHosts = () => config.desktopPet.trustedHosts;
	bridge.extensions = gateway.extensions;
	const share = { id: 'screen-1' };
	gateway.registerChannelBridge('desktop-pet', {
		verifyRequest: (...args) => bridge.isVerifiedDesktopRequest(...args),
		hasReceipt: key => bridge.get(key)?.channel === 'desktop-pet',
		screenGrant: (session, binding) => session === id && binding === row.id && share.id
	});
	gateway.registerChannelBridge('room', {
		verifyRequest: (...args) => bridge.isVerifiedRoomRequest(...args),
		hasReceipt: key => bridge.get(key)?.channel === 'room'
	});
	for (const name of ['save_quirk', screen]) gateway.registerOwnerTool({
		name, definition: host.root.tools.get(name), capabilities: ['interactive']
	});
	gateway.registerOwnerTool({ name: 'room_sensors', channels: ['room'] });
	gateway.registerOwnerTool({ name: 'codex_task', role: 'cli', channels: ['qq-private'] });
	gateway.registerOwnerTool({ name: 'draw_local', role: 'draw', channels: ['web-owner'] });
	t.after(() => { bridge.close(); gateway.stop(); db.close(); });
	await gateway.agentSetup.mountTools(agent.ctx, anchor, agent);
	let turn = 0, step, controller, latest;
	const event = (type, data = {}) => {
		const e = { type, data: { turn, step, ...data } };
		hooks['session/event'](agent.session, e);
		bridge.event(agent.session, e);
	};
	function claim(message, number = turn) {
		const args = { agent, message, turn: number };
		hooks['agent/inbox/claimed'](args);
		bridge.claimed(args);
		latest = message;
	}
	async function begin(channel, { steer = false, patch = {}, auth = proof, modify, reserve = true, body = '十分钟后提醒我喝水' } = {}) {
		if (!steer) {
			if (turn) event('turn/end', { reason: { kind: 'cancelled' } });
			gateway.replies.finish(id);
			turn++;
			step = 0;
			controller = new AbortController();
			event('turn/start');
		}
		const key = randomUUID();
		let message = { role: 'user', id: key, content: [{ type: 'text', text: body }], source: { kind: 'user', rpcId: key } };
		if (channel === 'room' || channel === 'desktop-pet') {
			const pending = Promise.withResolvers();
			agent.followup = pending.resolve;
			const [queued] = await bridge.put(key, body, channel, channel === 'room' ? auth : null);
			assert.ok(queued);
			message = await pending.promise;
		} else if (channel === 'qq-private' || channel === 'bili-private') {
			const isBili = channel === 'bili-private', channelId = isBili ? bili : qq, userId = channelId.split(':')[1];
			const messageId = 'in-' + key;
			message.source = { kind: isBili ? 'fish-soul/bili' : 'fish-soul/qq', chatType: 'private',
				channelId, userId, messageId, speakers: [{ userId }] };
			turns.beginTurn(id, { channel, channelId, recallInboundId: messageId, recallPayloadId: key,
				speakers: [{ person, userId, text: body }] });
			if (isBili && reserve) gateway.inbound.reserveBili(agent, message, row.id, 10);
		}
		Object.assign(message.source, patch);
		modify?.(message);
		claim(message);
		return message;
	}
	const context = () => ({ agent, turn, step, signal: controller.signal });
	const assemble = async (toolStep = ToolStep.capture(host.root.tools, agent)) =>
		(await host.root.systemPrompt.assemble({ ...context(), scope: agent, toolStep })).tools;
	async function request(admit = true) {
		step++;
		if (admit) {
			const messages = [latest];
			const input = { ...context(), messages };
			const result = await hooks['agent/pre-step'](input, () =>
				agent.ctx.waterfall('agent/pre-step', input, () => ({ kind: 'enter', messages })));
			assert.equal(result.kind, 'enter');
			bridge.event(agent.session, { type: 'user/message', data: latest });
		}
		await hooks['agent/request'](context(), () => ({}));
	}
	const call = (name, args = { host: 'pc' }) => {
		const callId = randomUUID();
		event('tool/call', { callId, name });
		return { agent, signal: controller.signal, callId, name, arguments: args };
	};
	const dispatch = (exec, next = assert.fail) => hooks['tools/execute'](exec, () => bridge.execute(exec, next));
	return { begin, claim, request, call, dispatch, assemble, context, tools, db, host, guard: hooks.guard, agent, gateway, turns, bridge,
		prepareSchedule: () => hooks['system-prompt/assemble']({}, context(), () => {}),
		share, config, row, event, searches: () => searches, abort: () => controller.abort() };
}

test('未配置 QQ 时真实主人可从 Web 查跨日观察，B 站仍不能执行工具', async t => {
	const f = await fixture(t);
	f.config.masterQqUin = '';
	const now = Date.now(), text = '遇到分歧时先列出双方能接受的选择';
	const sourceIds = ['我在争论中选了双方都愿意尝试的方案', '我今天决定先听完双方意见再讨论'].map((content, i) =>
		insertMemory(f.db, null, { ownerId: 'self', channel: 'dsh', channelId: 'owner:master',
			kind: 'fact', sourceSession: 'chat:web:' + f.row.id, content }, now - i * 86_400_000));
	const d = new ChatDigester({ db: f.db, clock: { now: () => now }, journal: new ChatJournal({ db: f.db }),
		getOwner: () => ownerSources(f.config, f.row), getConfig: () => ({ enabled: true }), growth: () => ({ enabled: true }),
		callLlm: () => JSON.stringify({ candidate: { text, target:'character', sourceIds } }) });
	await d.check();
	const list = () => f.call('update_longterm_setting', { action: 'list', slot: 'persona' });
	await f.begin('dsh');
	await f.request();
	const exec = list();
	assert.equal(f.guard(exec), undefined);
	assert.ok((await f.dispatch(exec, () => f.tools.get(exec.name).execute(exec.arguments, exec))).includes(text));
	await f.begin('bili-private');
	await f.request();
	const blocked = list();
	assert.ok(f.guard(blocked));
	assert.equal((await f.dispatch(blocked)).isError, true);
});

test('主人实际调用 recall，普通入口可检索作品片段，验声房间只取作品概述，B 站禁止执行', async t => {
	const f = await fixture(t);
	const work = upsertMediaWork(f.db, null, { scope: 'owner', kind: 'book', title: '星河漫游手册',
		summary: '观测记录', status: 'completed' }, Date.now(), { enqueue: false });
	upsertMediaChunk(f.db, null, work.id, {
		topic: '蓝宝石钟楼', content: '蓝宝石钟楼会在清晨报时', spoilerSafe: true
	}, Date.now(), { enqueue: false });
	const execute = query => {
		const exec = f.call('recall', { query });
		assert.equal(f.guard(exec), undefined);
		return f.dispatch(exec, () => f.tools.get('recall').execute(exec.arguments, exec));
	};
	for (const channel of ['desktop-pet', 'room', 'dsh', 'qq-private']) {
		await f.begin(channel);
		await f.request();
		assert.match(await execute('星河漫游手册'), /星河漫游手册/, channel);
		const answer = await execute('蓝宝石钟楼');
		if (channel === 'room') assert.doesNotMatch(answer, /蓝宝石钟楼|W\d+\/C\d+/);
		else assert.match(answer, /W\d+\/C\d+.*蓝宝石钟楼/, channel);
	}
	await f.begin('bili-private');
	await f.request();
	const blocked = f.call('recall', { query: '星河漫游手册' });
	assert.ok(f.guard(blocked));
	assert.equal((await f.dispatch(blocked)).isError, true);
});

for (const anchor of [OWNER_WEB_CHANNEL_ID, qq]) {
	test('五端同一目录，四端实际执行并复核插件和主机，B站保留主人身份与回执 ' + anchor, async t => {
		const f = await fixture(t, anchor);
		let reference;
		for (const channel of ['room', 'desktop-pet', 'dsh', 'bili-private', 'qq-private']) {
			await f.begin(channel);
			const claim = f.turns.audienceFor(f.agent.id);
			assert.equal(claim.human, true, channel);
			assert.equal(f.gateway.ownerToolChannel(f.context()), channel);
			const schemas = await f.assemble();
			assert.deepEqual(schemas.map(t => t.name), catalog);
			reference ??= JSON.stringify(schemas);
			assert.equal(JSON.stringify(schemas), reference);
			await f.request();
			if (channel === 'bili-private') {
				assert.ok(claim.biliReceipt);
				assert.ok(!claim.replyOnly && claim.toolsBlocked);
				assert.equal(f.turns.recallFor(f.agent.id).session.channelId, bili);
				assert.equal(f.gateway.isOwnerTurnAuthorized(f.context()), false);
				const quota = f.searches();
				for (let retry = 0; retry < 2; retry++) {
					if (retry) await f.request(false);
					for (const name of catalog) {
						const exec = f.call(name);
						assert.ok(f.guard(exec), name);
						assert.equal((await f.dispatch(exec)).isError, true);
						assert.equal(f.gateway.isOwnerToolAuthorized(exec, name), false);
					}
				}
				assert.equal(f.searches(), quota);
				continue;
			}
			assert.ok(f.gateway.isOwnerTurnAuthorized(f.context()), channel);
			for (const name of common) {
				const exec = f.call(name);
				assert.equal(f.guard(exec), undefined, channel + ' ' + name);
				assert.equal(await f.bridge.guard(exec, () => 'ok'), 'ok');
				assert.equal(await f.dispatch(exec, () => {
					assert.ok(f.gateway.isOwnerTurnAuthorized(exec));
					if (f.gateway.extensions.ownerTool(name)) assert.ok(f.gateway.isOwnerToolAuthorized(exec, name));
					if (name === 'codex_task') assert.equal(f.gateway.currentTurnRoute(exec).sessionId, f.agent.id);
					return 'called';
				}), 'called', name);
				f.event('tool/result', { message: { toolCallId: exec.callId } });
				assert.equal(f.gateway.isOwnerTurnAuthorized(exec), false);
			}
			assert.equal(!f.guard(f.call('schedule_list')), channel !== 'room');
			assert.equal(!f.guard(f.call('read_inbox_doc')), channel === 'qq-private');
			for (const name of ['run_code', 'mcp__openterminal__unknown', 'unregistered']) assert.ok(f.guard(f.call(name)));
			assert.ok(f.guard(f.call(pc, { host: 'other' })));
		}
		assert.equal(f.searches(), 4);
	});
}

test('绘图授权核对实际分发的绘图工具，兼容已注册别名和旧名称', async t => {
	const f = await fixture(t);
	const legacy = mockTool('zhaoyue_draw');
	t.after(f.host.root.tools.register(legacy));
	t.after(f.gateway.registerOwnerTool({ name:legacy.name, channels:['web-owner'] }));
	await f.begin('dsh');
	await f.request();
	assert.equal(f.gateway.isDrawTurnAuthorized({ ...f.context(), name:'draw_local' }, 'draw'), false);
	for (const [name, draw] of [['save_quirk',false], ['draw_local',true], [legacy.name,true]]) {
		const exec = f.call(name, { action:'draw' });
		assert.equal(f.guard(exec), undefined);
		assert.equal(f.gateway.isDrawTurnAuthorized(exec, 'draw'), false);
		assert.equal(await f.dispatch(exec, () => {
			assert.equal(f.gateway.isOwnerToolAuthorized(exec, name), true);
			assert.equal(f.gateway.isDrawTurnAuthorized(exec, 'draw'), draw);
			assert.equal(f.gateway.isDrawTurnAuthorized(exec, 'send_morning'), false);
			assert.equal(Boolean(f.gateway.drawReferenceScope(exec)), draw);
			return 'done';
		}), 'done');
		f.event('tool/result', { message:{ toolCallId:exec.callId } });
		assert.equal(f.gateway.isDrawTurnAuthorized(exec, 'draw'), false);
	}
});

test('主人私聊的静态绘图提示跳过只服务早安的插件', async t => {
	const { createPromptContext } = await import('../lib/prompt-context.js');
	const { createPromptRouting } = await import('../lib/prompt-routing.js');
	const f = await fixture(t);
	f.gateway.registerOwnerTool({ name:'draw_local', role:'draw', capabilities:['morning'] });
	const definition = mockTool('daily_sketch');
	t.after(f.host.root.tools.register(definition));
	t.after(f.gateway.registerOwnerTool({ name:definition.name, definition, role:'draw', capabilities:['interactive'] }));
	const prompt = createPromptContext({
		turns:f.turns, extensions:f.gateway.extensions, routing:createPromptRouting(f.gateway),
		getConfig:() => f.config, persona:{ postHistory:'' }, channels:{},
		toolChannelFor:arg => f.gateway.ownerToolChannel(arg), search:{ webConfig:() => ({ enabled:false }) },
	});
	await f.begin('dsh');
	const rules = prompt.buildStaticRules(f.context());
	assert.match(rules, /daily_sketch/);
	assert.doesNotMatch(rules, /draw_local/);
	await f.begin('qq-private');
	assert.equal(prompt.buildStaticRules(f.context()), rules);
});

test('早安任务只授权提供有效日程的那个绘图工具，按真实回执发送，换绑立即失效', async t => {
	const f = await drawFixture(t);
	const { resolvePaths } = await import('../../../addons/character-draw/draw-engine.mjs');
	const paths = resolvePaths({ dshHome:process.env.DSH_HOME });
	mkdirSync(paths.generatedDir, { recursive:true });
	writeFileSync(join(paths.generatedDir, 'dawn.png'), f.bytes);
	writeFileSync(paths.configPath, JSON.stringify({ morning:{ scheduleId } }));
	const sent = [];
	f.gateway.channel = { connected:true, send:async (id, segs) => { sent.push({ id, segs }); return '7654'; } };
	const definition = mockTool('morning_unconfigured');
	t.after(f.host.root.tools.register(definition));
	t.after(f.gateway.registerOwnerTool({ name:definition.name, definition, role:'draw', capabilities:['morning'],
		morningScheduleId: () => undefined }));
	const at = new Date(Date.now() - 100).toISOString(), prompt = '绘制早安图';
	const message = scheduledMessage(prompt, at);
	const task = { sessionId:f.agent.id, status:'active', record:{ kind:'daily',prompt,id:scheduleId },
		lastDelivery:{ scheduledAt:at, deliveredAt:at, messageId:message.id } };
	f.gateway.ctx.schedule = { getDomain:async () => ({ table:() => ({ get:() => task }) }) };
	await f.begin('dsh', { modify:m => Object.assign(m, message) });
	await f.prepareSchedule();
	await f.request();
	for (const name of ['draw_local','morning_unconfigured']) assert.ok(f.guard(f.call(name, { action:'draw' })), name);
	const tool = f.host.root.tools.get('character_draw');
	const exec = f.call(tool.name, { action:'send_morning', image:'_generated/dawn.png', caption:'早安' });
	assert.equal(f.guard(exec), undefined);
	await f.dispatch(exec, async () => {
		assert.equal(f.gateway.isDrawTurnAuthorized(exec, 'send_morning'), true);
		assert.match(await tool.execute(exec.arguments, exec), /已发送 message_id=7654/);
		f.row.id++;
		assert.match(await tool.execute(exec.arguments, exec), /仅限主人定时任务/);
	});
	assert.deepEqual(sent, [{ id:qq, segs:[
		{ type:'text', data:{ text:'早安' } },
		{ type:'image', data:{ file:'base64://' + f.bytes.toString('base64') } },
	] }]);
});

test('绘图引用复用当前轮次身份，只接受对应的 Web 或 QQ 消息，取消后立即失效', async t => {
	const f = await fixture(t);
	for (const channel of ['dsh', 'qq-private', 'bili-private', 'room', 'desktop-pet']) {
		const input = await f.begin(channel);
		await f.request();
		const ctx = f.context();
		const scope = f.gateway.drawReferenceScope(ctx, input, ctx.turn);
		if (!['dsh', 'qq-private'].includes(channel)) {
			assert.equal(scope, undefined, channel);
			continue;
		}
		assert.deepEqual(JSON.parse(scope), [f.agent.id, f.row.id, f.row.channel_id, channel === 'dsh' ? 'web-owner' : qq, ctx.turn]);
		assert.equal(f.gateway.drawReferenceScope(ctx, input, ctx.turn + 1), undefined);
		assert.equal(f.gateway.drawReferenceScope({ ...ctx, signal:AbortSignal.abort() }, input, ctx.turn), undefined);
		assert.equal(f.gateway.drawReferenceScope({ ...ctx, turn:ctx.turn + 1 }, input, ctx.turn), undefined);
		assert.equal(f.gateway.drawReferenceScope({ ...ctx, sessionId:'other' }, input, ctx.turn), undefined);
		assert.equal(f.gateway.drawReferenceScope(ctx, { ...input, id: randomUUID() }, ctx.turn), undefined);
		const exec = f.call('draw_local');
		assert.equal(f.guard(exec), undefined);
		await f.dispatch(exec, () => {
			assert.equal(f.gateway.drawReferenceScope(exec), scope);
			f.abort();
			assert.equal(f.gateway.drawReferenceScope(exec), undefined);
		});
	}
});

async function drawFixture(t, onRead, drawConfig = {}) {
	const f = await fixture(t);
	const { root } = f.host;
	const { loadSharp } = await import('../lib/imageconv.js');
	const sharp = await loadSharp();
	const bytes = await sharp({ create: { width:8, height:8, channels:3, background:'red' } }).png().toBuffer();
	const reads = [], uploads = [], outputs = [];
	const key = process.env.OPENAI_IMAGE_API_KEY;
	process.env.OPENAI_IMAGE_API_KEY = 'synthetic';
	t.after(() => {
		if (key === undefined) delete process.env.OPENAI_IMAGE_API_KEY;
		else process.env.OPENAI_IMAGE_API_KEY = key;
	});
	root.provide('fishSoulGateway', f.gateway);
	await root.plugin(await import('../../../addons/character-draw/index.mjs'), {
		drawConfig: { chat: { fallback:'none' }, ...drawConfig },
		deps: {
			readAttachment: async ref => {
				reads.push(ref.attachmentId);
				onRead?.(f);
				return { bytes, mediaType:'image/png' };
			},
			fetch: async (_url, { body }) => {
				uploads.push(body.getAll('image[]').length);
				const result = await outputs[uploads.length - 1] ?? bytes;
				return Response.json({ data:[{ b64_json:result.toString('base64') }] });
			},
		},
	});
	const tool = root.tools.get('character_draw');
	const draw = async (mode = 'chat', fields = {}) => {
		// Exercise the synchronous inspection path, including a manual QQ morning image.
		const exec = f.call(tool.name, { action:'draw', mode, prompt:'合成图', include_user_images:true, ...fields });
		assert.equal(f.guard(exec), undefined);
		const result = await f.dispatch(exec, () => tool.execute(exec.arguments, exec));
		f.event('tool/result', { message: { toolCallId: exec.callId } });
		return result;
	};
	const images = (...ids) => message => {
		for (const attachmentId of ids) message.content.push({ type:'image', attachment: {
			attachmentId, mediaType:'image/png', bytes:bytes.length, width:8, height:8
		} });
	};
	return { ...f, draw, images, reads, uploads, outputs, bytes, sharp };
}

for (const channel of ['dsh','qq-private']) {
	test(channel + ' 绘图保留同轮多图、补图顺序与多次调用，下一轮不再读取', async t => {
		const f = await drawFixture(t);
		const mode = channel === 'dsh' ? 'chat' : 'morning';
		await f.begin(channel, { modify:f.images('a','b') });
		await f.request();
		assert.match(await f.draw(mode), /已附带 2 张/);
		f.event('step/end');
		await f.begin(channel, { steer:true, modify:f.images('c') });
		await f.request();
		assert.match(await f.draw(mode), /已附带 3 张/);
		assert.deepEqual(f.reads, ['a','b','a','b','c']);
		assert.deepEqual(f.uploads, [2,3]);
		await f.begin(channel);
		await f.request();
		assert.match(await f.draw(), /没有可用/);
		assert.equal(f.reads.length, 5);
		assert.equal(f.uploads.length, 2);
	});

	test(channel + ' 取消带图轮次后，同入口及跨端追问均不再附图', async t => {
		const f = await drawFixture(t);
		for (const next of [channel, channel === 'dsh' ? 'qq-private' : 'dsh']) {
			await f.begin(channel, { modify:f.images('a') });
			await f.request();
			f.abort();
			await f.begin(next);
			await f.request();
			assert.match(await f.draw(), /没有可用/);
		}
		assert.deepEqual(f.reads, []);
		assert.deepEqual(f.uploads, []);
	});
}

async function backgroundDrawFixture(t, drawConfig) {
	const f = await drawFixture(t, undefined, drawConfig);
	const { agent, gateway } = f;
	const sent = [];
	delete gateway.onSessionEvent; // Exercise the gateway's real admission and receipt handlers.
	Object.assign(gateway, {
		channel: { connected:true, selfId:'88776', send:async (id, parts) => { sent.push([id, parts]); return 7654; } },
		applyChatModelFor:async () => {}, ensureSession:async () => agent, sleepAbortable:async () => true
	});
	gateway.soul.beginTurn = f.turns.beginTurn;
	const jobs = () => JSON.parse(readFileSync(join(process.env.DSH_HOME, 'fish-soul', 'draw-jobs.json'), 'utf8'));
	async function admit(ids, steer = false) {
		const message = await f.begin('qq-private', { steer, modify(m) {
			f.images(...ids)(m);
			const chatBinding = chatReplyBinding(gateway, agent.id, { channelId:qq });
			m.source.chatBindingId = chatBinding.bindingId;
			gateway.replies.reserve(agent.id, m.id, qq, { chatBinding, input: { agent, ids:[m.source.messageId] } });
		} });
		await f.request();
		f.event('user/message', { message });
		return message.source.messageId;
	}
	function finish() {
		const end = { turn:f.context().turn, reason:{kind:'completed'} };
		f.event('turn/end', end);
		agent.ctx.emit('session/event', agent.session, { type:'turn/end', data:end });
	}
	return { ...f, sent, admit, finish, jobs };
}

async function reviewFixture(t, f, respond, imageInput = true, { read = true, finish = 'stop' } = {}) {
	const gate = await import('../lib/siwc-gate.js');
	const { projectDrawReview } = await import('../lib/draw-review.js');
	const { agent, gateway } = f;
	const callbacks = [], previews = [], captions = [], refs = [];
	let saves = 0;
	t.after(gate.registerSiwc({ catalog:[{ id:'owner', imageInput }] }));
	f.host.root.get('attachments').saveImage = () => { saves++; throw Error('previews must stay in RAM'); };
	agent.followup = async m => {
		callbacks.push(m);
		await f.begin('callback', { modify:input => Object.assign(input, m) });
		await f.request();
		f.event('user/message', { message:m });
		const draw = gateway.replies.get(agent.id).draw;
		const signal = f.context().signal;
		const valid = () => !signal.aborted && !draw.signal.aborted && draw.pending();
		const plan = {};
		const inspect = projectDrawReview(draw, m.id, valid, plan, signal);
		const messages = plan.evidence({ provider:'chatgpt-siwc', model:'owner' }, [m]);
		for (const block of messages.at(-1).content.filter(b => b.type === 'image')) {
			refs.push(block.attachment);
			previews.push(gate.resolveCompanionImage(block.attachment, read));
		}
		const text = respond(callbacks.length, messages.at(-1).content);
		const chunks = await Array.fromAsync(inspect([
			{ type:'text-delta', index:0, text: '未完成的草稿' },
			{ type:'block-end', index:0, block:{ type:'text', text } },
			{ type:'finish', reason:{ kind:finish } },
		]));
		const block = chunks.find(c => c.type === 'block-end')?.block;
		if (block) {
			captions.push(block.text);
			f.event('assistant/message', { message:{ content:[block] } });
		}
		f.finish();
	};
	return { callbacks, previews, refs, captions, gate, saves: () => saves };
}

test('QQ 后台绘图在实际认领的原轮锁定参考图，两张异序完成仍一次按序验图回传，后续轮次不借图', async t => {
	const f = await backgroundDrawFixture(t);
	const { agent, gateway } = f;
	const late = Promise.withResolvers();
	const { sharp } = f;
	const blue = await sharp({ create:{width:8,height:8,channels:3,background:'blue'} }).png().toBuffer();
	f.outputs.push(late.promise, blue);
	const { previews, callbacks, refs, captions, saves, gate } = await reviewFixture(t, f, () =>
		JSON.stringify({ decisions:[{ n:1, action:'save' }, { n:2, action:'send' }], caption:'红色和蓝色' }));
	const first = await f.admit(['a','b']);
	assert.match(await f.draw(), /已受理后台绘图.*第 1 张/);
	f.event('step/end');
	const more = await f.admit(['c'], true);
	assert.match(await f.draw(), /已受理后台绘图.*第 2 张/);
	assert.deepEqual(f.jobs()[0].inputIds, [first, more]);
	assert.deepEqual(f.reads, ['a','b','a','b','c']);
	assert.deepEqual(f.uploads, []);
	f.finish();
	await t.waitFor(() => assert.ok(f.jobs()[0].items[1].result));
	assert.deepEqual(callbacks, []);
	late.resolve(f.bytes);
	await t.waitFor(() => assert.equal(f.jobs()[0].status, 'sent'));
	assert.equal(callbacks.length, 1);
	assert.equal(saves(), 0);
	assert.equal(callbacks[0].content.some(b => b.type === 'image'), false);
	assert.deepEqual(captions, ['红色和蓝色']);
	assert.deepEqual(previews, await Promise.all([f.bytes, blue].map(async bytes =>
		'data:image/jpeg;base64,' + (await sharp(bytes).jpeg({ quality:88 }).toBuffer()).toString('base64'))));
	for (const ref of refs) assert.throws(() => gate.resolveCompanionImage(ref), /expired/);
	assert.match(f.jobs()[0].items[0].result.relPath, /_generated/);
	assert.equal(f.jobs()[0].items[1].result, undefined);
	assert.deepEqual(f.sent, [[qq, [{ type:'text', data:{ text:'红色和蓝色' } },
		...[f.bytes, blue].map(bytes => ({ type:'image', data:{ file:'base64://' + bytes.toString('base64') } }))]]]);
	assert.equal(gateway.delivery.pendingCount, 0);
	await f.begin('qq-private');
	await f.request();
	assert.match(await f.draw(), /没有可用/);
	assert.deepEqual(f.uploads, [2,3]);
	assert.equal(f.reads.length, 5);
});

test('QQ 后台绘图在原轮结束前收到 agent/disposed，迟到的 completed 不能再开画', async t => {
	const f = await backgroundDrawFixture(t);
	const captured = t.mock.method(f.gateway, 'captureDrawTurn');
	const id = await f.admit(['a']);
	assert.match(await f.draw(), /已受理后台绘图/);
	const { arguments:[exec], result } = captured.mock.calls[0];
	assert.equal(result.session, f.agent.session);
	assert.equal(result.turn, f.context().turn);
	assert.deepEqual(result.inputIds, [id]);
	assert.equal(f.gateway.captureDrawTurn(exec), false);
	f.agent.ctx.emit('agent/disposed', { agent:f.agent });
	f.finish();
	await new Promise(resolve => setImmediate(resolve));
	assert.equal(f.jobs()[0].status, 'cancelled');
	assert.deepEqual(f.uploads, []);
	assert.deepEqual(f.sent, []);
});

test('读第一张参考图时取消，不继续读取余图或调用绘图服务', async t => {
	const f = await drawFixture(t, turn => turn.abort());
	await f.begin('dsh', { modify:f.images('a','b') });
	await f.request();
	assert.match(await f.draw(), /没有可用/);
	assert.deepEqual(f.reads, ['a']);
	assert.deepEqual(f.uploads, []);
});

test('QQ 撤回带图消息后，当前工具和下一轮都不能读回参考图', async t => {
	const f = await drawFixture(t);
	const image = await f.begin('qq-private', { modify:f.images('a') });
	await f.request();
	const reply = f.gateway.replies.open(f.agent.id);
	reply.channelId = qq;
	reply.inputIds = new Set([image.source.messageId]);
	f.gateway.replies.recall(qq, image.source.messageId);
	assert.ok(reply.recalled);
	assert.ok(f.guard(f.call('character_draw')));
	await f.begin('qq-private');
	await f.request();
	assert.match(await f.draw(), /没有可用/);
	assert.deepEqual(f.reads, []);
	assert.deepEqual(f.uploads, []);
});

test('Web 和桌宠独立管理本地日程，QQ 不可用时不新建或改投 QQ 提醒', async t => {
	const f = await fixture(t);
	const local = { title: '喝水', prompt: '喝水', target: 'this_session', rrule: 'DTSTART:20300115T023000Z' };
	const delivery = { ...local, prompt: '【QQ提醒】喝水' };
	for (const channel of ['dsh', 'desktop-pet']) {
		for (const [enabled, owner] of [[false, '12345'], [true, '']]) {
			f.config.qq.enabled = enabled;
			f.config.masterQqUin = owner;
			await f.begin(channel, { body: '十分钟后在本地日程提醒我喝水' });
			assert.deepEqual((await f.assemble()).map(tool => tool.name), catalog);
			await f.request();
			for (const name of SCHEDULE_TOOLS) {
				const exec = f.call(name, name === 'schedule_create' ? local : { id: 'schedule-' + randomUUID(), action: 'delete' });
				assert.equal(f.guard(exec), undefined, name);
				const task = { id: exec.arguments.id, target: { kind: 'session', sessionId: f.agent.id }, prompt: '喝水' };
				f.gateway.ctx.schedule = { view: async () => task };
				const result = await f.dispatch(exec, () => ({ value: name === 'schedule_list'
					? { items: [task], shown: 1, total: 1 } : task }));
				assert.ok(!result.isError, name);
				assert.deepEqual(name === 'schedule_list' ? result.value.items : [result.value], [task]);
			}
			assert.ok(f.guard(f.call('schedule_create', delivery)));
			await f.begin(channel, { body: '十分钟后用 QQ 提醒我喝水' });
			await f.request();
			assert.ok(f.guard(f.call('schedule_create', delivery)));
			assert.ok(f.guard(f.call('schedule_create', local)), 'cannot silently replace a requested QQ notification');
			await f.begin(channel);
			await f.request();
			assert.equal(f.guard(f.call('schedule_create', local)), undefined);
			f.config.qq.enabled = true;
			f.config.masterQqUin = '12345';
			assert.ok(f.guard(f.call('schedule_create', delivery)), 'cannot acquire QQ after admission');
		}
		f.gateway.setPaused(qq, -1);
		await f.begin(channel);
		await f.request();
		assert.equal(f.guard(f.call('schedule_create', local)), undefined);
		assert.ok(f.guard(f.call('schedule_create', delivery)));
		f.gateway.setPaused(qq, 0);
		await f.begin(channel);
		await f.request();
		assert.ok(f.guard(f.call('schedule_create', local)), 'QQ remains the default when configured');
		const creating = f.call('schedule_create', delivery);
		assert.equal(f.guard(creating), undefined);
		f.config.masterQqUin = '54321';
		assert.equal((await f.dispatch(creating)).isError, true);
		f.config.masterQqUin = '12345';
		await f.begin(channel, { body: '建一个本地 DSH 提醒' });
		await f.request();
		assert.equal(f.guard(f.call('schedule_create', local)), undefined);
		assert.ok(f.guard(f.call('schedule_create', delivery)));
	}
});

test('QQ 关闭后，已验声的房间不承诺建单，B 站禁用全部日程工具', async t => {
	const f = await fixture(t);
	f.config.qq.enabled = false;
	for (const channel of ['room', 'bili-private']) {
		const message = await f.begin(channel);
		await f.request();
		for (const name of SCHEDULE_TOOLS) assert.ok(f.guard(f.call(name)));
		if (channel === 'room') {
			const answer = f.gateway.roomReminderReply(f.agent.id, message.id, '十分钟后提醒我喝水', '已经设好了。');
			assert.match(answer, /QQ.*不可用.*Web/);
		}
	}
});

test('批准前后撤销绑定、主机、共享、声纹请求、撤回消息或中止均即时生效', async t => {
	const f = await fixture(t);
	for (const channel of ['desktop-pet', 'room']) {
		const message = await f.begin(channel);
		await f.request();
		const look = f.call(screen), command = f.call(pc), read = f.call('room_sensors');
		for (const exec of [look, command, read]) assert.equal(f.guard(exec), undefined);
		f.share.id = undefined;
		assert.equal((await f.bridge.execute(look, assert.fail)).isError, true);
		f.share.id = randomUUID();
		assert.equal((await f.dispatch(look)).isError, true);
		f.config.desktopPet.trustedHosts = [];
		assert.equal((await f.dispatch(command)).isError, true);
		assert.equal((await f.bridge.execute(command, assert.fail)).isError, true);
		assert.equal(await f.dispatch(read, () => 'ok'), 'ok');
		f.config.desktopPet.trustedHosts = ['pc'];
		const pending = f.call(pc);
		assert.equal(f.guard(pending), undefined);
		f.bridge.state(message.id, 'failed');
		assert.equal((await f.dispatch(pending)).isError, true);
		assert.equal((await f.bridge.execute(pending, assert.fail)).isError, true);
		assert.equal(f.gateway.isOwnerTurnAuthorized(read), false);
	}
	for (const invalidate of [
		() => f.abort(), () => { f.gateway.replies.get(f.agent.id).shortInput = { recalled: true }; },
		() => { f.agent.session.header = { origin: 'subagent' }; }, () => { f.row.id++; }
	]) {
		await f.begin('qq-private');
		await f.request();
		const exec = f.call('save_quirk');
		assert.equal(f.guard(exec), undefined);
		invalidate();
		assert.equal((await f.dispatch(exec)).isError, true);
		f.agent.session.header = {};
	}
});

test('同一真实 DSH 会话的伪造、访客、群、计划、后台和派生输入没有主人权限', async t => {
	const f = await optionalSearch(t);
	f.web.fetch = { mode: 'http' };
	for (const [channel, options] of [
		['dsh', { patch: { principal: { kind: 'guest' } } }], ['dsh', { patch: { rpcId: undefined } }],
		['qq-private', { patch: { userId: '22222' } }], ['qq-private', { patch: { speakers: [{ userId: '22222' }] } }],
		['qq-private', { patch: { groupId: '2' } }], ['qq-private', { patch: { messageId: 'wrong' } }],
		['qq-private', { modify: m => { m.id = 'wrong'; } }], ['bili-private', { reserve: false }],
		['room', { modify: m => { m.source.voiceAuth.score += .01; } }],
		['room', { patch: { kind: 'user' } }], ['desktop-pet', { modify: m => { m.content[0].text = '改写'; } }],
		...['schedule', 'fish-soul/proactive', 'fish-soul/codex-result', 'agent-message', 'subagent-settled']
			.map(kind => ['dsh', { patch: { kind, channelId: bili } }])
	]) {
		await f.begin(channel, options);
		assert.equal(f.gateway.ownerToolChannel(f.context()), undefined);
		await f.request(false);
		assert.equal(f.gateway.isOwnerTurnAuthorized(f.context()), false);
		for (const name of ['web_search', 'web_fetch', 'web_search_more', 'subagent', 'room_sensors', 'save_quirk']) {
			const exec = f.call(name);
			assert.ok(f.guard(exec));
			assert.equal((await f.dispatch(exec)).isError, true);
		}
	}
	assert.equal(f.searches(), 0);
});

test('混合 steer 双向阻断已批准调用和后续重试，下个独立轮次恢复', async t => {
	const f = await fixture(t);
	for (const pair of [['qq-private', 'bili-private'], ['bili-private', 'qq-private'], ['dsh', 'bili-private']]) {
		await f.begin(pair[0]);
		await f.request();
		const pending = f.call('codex_task');
		assert.equal(!f.guard(pending), pair[0] !== 'bili-private');
		await f.begin(pair[1], { steer: true });
		assert.equal((await f.dispatch(pending)).isError, true);
		await f.request(false);
		assert.equal(f.gateway.isOwnerTurnAuthorized(f.context()), false);
		assert.ok(f.guard(f.call('web_search')));
	}
	await f.begin('room', { auth: { ...proof, score: .55 } });
	await f.request();
	assert.equal(f.guard(f.call(pc)), undefined);
	assert.ok(f.guard(f.call('schedule_create', { title: '喝水', prompt: '【QQ提醒】喝水', after_seconds: 600 })));
});

test('宿主完整预设仅追加本实例实际挂载的工具，动态卸载或收紧配置立即停用', async t => {
	const f = await fixture(t);
	f.config.tools.companionSlim = false;
	// A raw tool with a plausible name still has no owner permission.
	f.host.root.tools.register(mockTool('read_file'));
	let files = f.host.files;
	for (const channel of ['dsh', 'qq-private', 'desktop-pet', 'room', 'bili-private']) {
		await f.begin(channel);
		assert.deepEqual((await f.assemble()).map(t => t.name), [...catalog, 'read'].sort());
		await f.request();
		const exec = f.call('read');
		if (channel === 'bili-private') {
			assert.ok(f.guard(exec));
			continue;
		}
		assert.equal(f.guard(exec), undefined);
		assert.equal(await f.dispatch(exec, () => 'ok'), 'ok');
		const pending = f.call('read');
		assert.equal(f.guard(pending), undefined);
		await files.dispose();
		files = f.host.fileTools();
		await files;
		assert.equal((await f.dispatch(pending)).isError, true);
	}
	await f.begin('dsh');
	await f.request();
	const exec = f.call('read');
	assert.equal(f.guard(exec), undefined);
	f.config.tools.sessionAllow = 'memory';
	assert.equal((await f.dispatch(exec)).isError, true);
});

test('已消费的 QQ 收件和伪造的主代理不能借用下一轮', async t => {
	const f = await fixture(t);
	const message = await f.begin('qq-private');
	await f.request();
	const exec = f.call('codex_task');
	assert.ok(f.guard({ ...exec, agent: { ...f.agent } }));
	assert.equal(f.guard(exec), undefined);
	const stale = f.context();
	f.event('turn/end', { reason: { kind: 'completed' } });
	f.gateway.replies.finish(f.agent.id);
	const replay = { ...stale, turn: stale.turn + 1 };
	f.turns.start(f.agent.session, replay.turn);
	// Replay through the real inbox hook without publishing a new QQ batch.
	f.claim(structuredClone(message), replay.turn);
	assert.equal(f.gateway.ownerToolChannel(replay), undefined);
	assert.equal(f.gateway.isOwnerTurnAuthorized(replay), false);
	assert.equal((await f.dispatch(exec)).isError, true);
});

test('审批期间关闭搜索不会执行，也不重复计费', async t => {
	const f = await fixture(t);
	await f.begin('dsh');
	await f.request();
	const exec = f.call('web_search');
	assert.equal(f.guard(exec), undefined);
	f.config.tools.web.enabled = false;
	assert.equal((await f.dispatch(exec)).isError, true);
	assert.equal(f.searches(), 1);
});

test('官方工具按 Cordis 模块和实际作用域授权，全局或会话同名插件不能顶替', async t => {
	const f = await fixture(t);
	const { root, preset, files } = f.host;
	f.config.tools.companionSlim = false;
	f.config.tools.masterDenyTools = false;
	const fake = mockTool('read');
	const flat = { ctx: { tools: { getAll: () => [fake], getRegistration: () => fake } } };
	assert.equal(ownerHostTool('read', flat, f.config), undefined);
	assert.equal(ownerHostTool('read', f.agent, f.config), root.tools.get('read', f.agent));
	const hidden = async name => {
		assert.equal(hostDefinition(name, f.agent), undefined);
		await f.begin('room');
		assert.equal((await f.assemble()).some(tool => tool.name === name), false);
		await f.request();
		const exec = f.call(name);
		assert.ok(f.guard(exec));
		assert.equal((await f.dispatch(exec)).isError, true);
	};
	const shadow = f.agent.ctx.get('tools').register(fake);
	await hidden('read');
	await shadow();
	assert.ok(hostDefinition('read', f.agent));
	// Even the default companion web tool requires an official implementation.
	const fakeWeb = f.agent.ctx.get('tools').register(mockTool('web_search'));
	f.config.tools.companionSlim = true;
	await hidden('web_search');
	await fakeWeb();
	assert.ok(hostDefinition('web_search', f.agent));
	f.config.tools.companionSlim = false;
	// The official web plugin is live, but fetch is explicitly disabled.
	preset.ctx.get('tools').register(mockTool('web_fetch'));
	await hidden('web_fetch');
	await files.dispose();
	await root.plugin({ name: fs.name, inject: ['tools'], apply(ctx) { ctx.tools.register(fake); } });
	await hidden('read');
	for (const name of ['room_climate', 'character_draw', 'zhaoyue_draw', 'raw_private_device']) {
		root.tools.register(mockTool(name));
		await hidden(name);
	}
});

test('模拟设备跨端执行，启动失败、取消授权和卸载时剩余的 DSH 定义不获得宿主权限', async t => {
	const f = await fixture(t);
	f.config.tools.companionSlim = false;
	const { root } = f.host;
	const name = 'fixture_light', args = { target: 'desk' }, calls = [];
	let grant = true;
	const shown = async () => (await f.assemble()).some(tool => tool.name === name);
	const install = fail => root.plugin({ name: 'fixture-device', inject: ['tools'], apply(ctx) {
		const definition = defineTool({
			name, description: 'fixture device', parameters: { target: { type: 'string', required: true } },
			output: { schema: { type: 'string' }, render: () => [] },
			execute(input, exec) {
				assert.ok(f.gateway.isOwnerToolAuthorized(exec, name));
				calls.push(input.target);
				return 'ok';
			}
		});
		ctx.tools.register(definition);
		ctx.effect(() => f.gateway.registerOwnerTool({
			name, definition, capabilities: ['interactive'],
			authorizeDevice({ channel, arguments: input }) {
				return ['dsh', 'qq-private', 'room', 'desktop-pet'].includes(channel) && input.target === 'desk' &&
					(typeof grant === 'function' ? grant() : grant);
			}
		}));
		if (fail) throw Error('fixture failed');
	} });
	const rawDenied = async () => {
		const off = root.tools.register(mockTool(name));
		await f.begin('dsh');
		assert.equal(await shown(), false);
		await f.request();
		assert.ok(f.guard(f.call(name, args)));
		off();
	};
	await rawDenied();
	const broken = install(true);
	await assert.rejects(broken.await(), /fixture failed/);
	assert.equal(f.gateway.extensions.ownerTool(name), null);
	assert.equal(root.tools.get(name), undefined);
	await rawDenied();
	const plugin = install(false);
	await plugin;
	for (const channel of ['dsh', 'qq-private', 'room', 'desktop-pet', 'bili-private']) {
		await f.begin(channel);
		assert.equal(await shown(), true);
		await f.request();
		const exec = f.call(name, args);
		if (channel === 'bili-private') {
			assert.ok(f.guard(exec));
			assert.equal((await f.dispatch(exec)).isError, true);
			continue;
		}
		assert.ok(f.guard(f.call(name, { target: 'other' })));
		assert.equal(f.guard(exec), undefined);
		assert.equal(await f.dispatch(exec, () => root.tools.get(name).execute(args, exec)), 'ok');
	}
	assert.deepEqual(calls, Array(4).fill('desk'));
	// The owner registration is still live. A local DSH override with
	// the same spelling cannot inherit this device's capability.
	const shadow = f.agent.ctx.get('tools').register(mockTool(name));
	await f.begin('room');
	assert.equal(await shown(), false);
	await f.request();
	assert.ok(f.guard(f.call(name, args)));
	await shadow();
	await f.begin('room');
	await f.request();
	const pending = f.call(name, args);
	assert.equal(f.guard(pending), undefined);
	grant = false;
	assert.equal((await f.dispatch(pending)).isError, true);
	for (grant of [false, () => { throw Error('offline'); }, async () => true, async () => { throw Error('offline'); }])
		assert.ok(f.guard(f.call(name, args)));
	grant = true;
	const beforeUnload = f.call(name, args);
	assert.equal(f.guard(beforeUnload), undefined);
	await plugin.dispose();
	assert.equal((await f.dispatch(beforeUnload)).isError, true);
	assert.equal(f.gateway.extensions.ownerTool(name), null);
	await rawDenied();
});

test('已挂载陪伴预设响应两种插件注册顺序，卸载撤销目录且不重复安装掩码', async t => {
	const f = await fixture(t);
	const { host: { root }, gateway, agent } = f;
	const setup = gateway.agentSetup;
	await setup.mountTools(agent.ctx, OWNER_WEB_CHANNEL_ID, agent);
	let changes = 0;
	root.on('tools/change', () => { changes++; });
	const name = 'late_light';
	for (const toolFirst of [true, false]) {
		let offTool;
		if (toolFirst) {
			offTool = root.tools.register(mockTool(name));
			assert.equal(root.tools.get(name, agent), undefined);
		}
		const off = gateway.registerOwnerTool({ name, capabilities: ['interactive'] });
		if (!toolFirst) offTool = root.tools.register(mockTool(name));
		assert.equal(root.tools.get(name, agent)?.name, name);
		await f.begin('room');
		assert.ok((await f.assemble()).some(tool => tool.name === name));
		await f.request();
		assert.equal(f.guard(f.call(name)), undefined);
		const before = changes;
		await setup.mountTools(agent.ctx, OWNER_WEB_CHANNEL_ID, agent);
		assert.equal(changes, before);
		off();
		assert.equal(root.tools.get(name, agent), undefined);
		offTool();
	}
});

test('旧环境开关可关闭设备权限，主人记忆及只读环境插件保持可用', async t => {
	const previous = process.env.FISH_CHANNEL_TOOLS;
	process.env.FISH_CHANNEL_TOOLS = '0';
	t.after(() => {
		if (previous === undefined) delete process.env.FISH_CHANNEL_TOOLS;
		else process.env.FISH_CHANNEL_TOOLS = previous;
	});
	const f = await fixture(t);
	await f.begin('desktop-pet');
	await f.request();
	for (const name of [screen, pc]) assert.ok(f.guard(f.call(name)));
	for (const name of ['recall', 'room_sensors']) assert.equal(f.guard(f.call(name)), undefined);
});

test('本体、旧 channels 和 MCP 按实际定义匹配，局部重名和全局替换都不能继承授权', async t => {
	const f = await fixture(t);
	const { root, addons } = f.host;
	const shown = async name => (await f.assemble()).some(tool => tool.name === name);
	for (const name of ['recall', 'read_inbox_doc', 'room_sensors', pc]) {
		await f.begin('qq-private');
		assert.ok(await shown(name), name);
		const shadow = f.agent.ctx.get('tools').register(mockTool(name));
		assert.equal(await shown(name), false, name);
		await f.request();
		assert.ok(f.guard(f.call(name)), name);
		await shadow();
		assert.ok(await shown(name), name);
	}
	// A legacy implementation is pinned at registration, even if an agent
	// has not yet asked for the first catalog.
	const name = 'codex_task';
	await addons.get(name)();
	root.tools.register(mockTool(name));
	await f.begin('room');
	assert.equal(await shown(name), false);
	await f.request();
	assert.ok(f.guard(f.call(name)));
	const off = f.gateway.registerOwnerTool({ name, channels: [] });
	assert.ok(await shown(name));
	await f.request(false);
	const pending = f.call(name);
	assert.equal(f.guard(pending), undefined);
	off();
	assert.equal((await f.dispatch(pending)).isError, true);
	assert.equal(await shown(name), false);
});

test('子代理模型目录按真实发现开关挂载，关闭发现时不承认同名工具', async t => {
	for (const routes of [undefined, [{ provider: 'fixture', model: 'offline' }]]) {
		const f = await fixture(t, OWNER_WEB_CHANNEL_ID, routes);
		const { agent, host: { root } } = f;
		const name = 'list_subagent_models';
		const official = root.tools.getRegistration(name, agent);
		assert.equal(!!official, !!routes);
		if (!official) agent.ctx.get('tools').register(mockTool(name));
		await f.begin('dsh');
		assert.ok(!(await f.assemble()).some(tool => tool.name === name));
		assert.ok(hostDefinition('subagent', agent));
		f.config.tools.companionSlim = false;
		assert.equal((await f.assemble()).some(tool => tool.name === name), !!routes);
		assert.equal(hostDefinition(name, agent), official);
		await f.request();
		assert.equal(!f.guard(f.call(name)), !!routes);
	}
});

test('Open Terminal 必须属于实际 MCP 挂载，卸载或缺少方法时同名定义无效', async t => {
	const f = await fixture(t);
	const { root, terminal } = f.host;
	await f.begin('room');
	await f.request();
	const pending = f.call(pc);
	assert.equal(f.guard(pending), undefined);
	await terminal.dispose();
	assert.equal((await f.dispatch(pending)).isError, true);
	const off = root.tools.register(mockTool(pc));
	assert.equal(hostDefinition(pc, f.agent), undefined);
	const info = 'mcp__openterminal__info';
	await mountTerminal(root, [info]);
	assert.equal(hostDefinition(pc, f.agent), undefined);
	await f.begin('dsh');
	await f.request();
	assert.ok(f.guard(f.call(pc)));
	await off();
	assert.ok(hostDefinition(info, f.agent));
});

test('访客仍可用本体记忆与已开启的宿主搜索，同名覆盖不耗搜索额度', async t => {
	const f = await fixture(t);
	const { root, key } = f.host;
	const guest = { id: 'guest', session: { id: 'guest' }, model: f.agent.model };
	guest.ctx = createScope(root, guest, { parent: key }).ctx;
	await root.serial('agent/created', { agent: guest });
	const names = () => root.tools.getAll(guest).map(tool => tool.name);
	for (const name of ['fish_search', 'send_elsewhere', 'read_inbox_doc', 'work_memory', 'update_longterm_setting',
		'chat_search', 'browse_history', 'remember', 'recall', 'forget'])
		assert.ok(!names().includes(name), name);
	f.gateway.bound.set(guest.id, { id: 83, session_id: guest.id, channel_id: 'private:54321', status: 'active' });
	await f.gateway.agentSetup.mountTools(guest.ctx, 'private:54321', guest);
	for (const name of ['web_search', 'remember', 'recall', 'forget']) assert.ok(names().includes(name), name);
	for (const name of ['fish_search', 'send_elsewhere', 'room_sensors', 'chat_search', 'browse_history'])
		assert.ok(!names().includes(name), name);
	f.config.tools.web.enabled = false;
	assert.ok(!names().includes('web_search'));
	f.config.tools.web.enabled = true;
	const guard = name => f.guard({ name, agent: guest, signal: new AbortController().signal });
	for (const name of ['recall', 'web_search']) {
		assert.equal(guard(name), undefined);
		const off = guest.ctx.get('tools').register(mockTool(name));
		assert.ok(guard(name));
		await off();
	}
	assert.equal(f.searches(), 1);
	for (const name of [pc, 'room_sensors', 'send_elsewhere']) assert.ok(guard(name));
});

test('日程和读图的子插件挂载失败时，外层模块仍在也不能为同名工具授权', async t => {
	const root = new Context();
	t.after(() => root.fiber.dispose());
	root.provide('sessionProjections', { register: () => ({ stateOf: () => ({ sections: [] }) }) });
	await root.plugin(SystemPrompt, {});
	await root.plugin(ToolRuntime, {});
	await root.plugin(native, {});
	for (const key of ['fs', 'workingDirectory', 'attachments']) root.provide(key, {});
	root.provide('schedule', { deliveryLimits: () => ({ newSessionIntervalSeconds: 60 }) });
	const agent = { id: 'busy', session: { id: 'busy', header: {} } };
	agent.ctx = createScope(root, agent).ctx;
	// DSH rejects duplicate registrations in a single layer. The outer
	// plugins still activate successfully despite the two failed injections.
	for (const name of ['read_image', 'schedule_list']) root.tools.register(mockTool(name));
	await root.plugin(fs, { write: false, edit: false });
	await root.plugin(schedule, {});
	assert.ok(hostDefinition('read', agent));
	for (const name of ['read_image', 'schedule_list']) {
		assert.ok(root.tools.get(name, agent));
		assert.equal(hostDefinition(name, agent), undefined);
	}
});

test('宿主 shell 随后台任务服务挂载，注册冲突时不能认领其他插件的同名定义', async t => {
	const shells = await Promise.all(['dsh-tool-bash', 'dsh-tool-pwsh'].map(name => importDshPackage(name)));
	for (const mode of ['foreground', 'jobs', 'conflict']) {
		const root = new Context();
		t.after(() => root.fiber.dispose());
		root.provide('sessionProjections', { register: () => ({ stateOf: () => ({ sections: [] }) }) });
		await root.plugin(SystemPrompt, {});
		await root.plugin(ToolRuntime, {});
		await root.plugin(native, {});
		for (const key of ['shell', 'shellEnv', 'workingDirectory']) root.provide(key, {});
		if (mode !== 'foreground') root.provide('jobs', {});
		const agent = { id: mode, session: { id: mode, header: {} } };
		agent.ctx = createScope(root, agent).ctx;
		for (const [index, name] of ['bash', 'pwsh'].entries()) {
			if (mode === 'conflict') root.tools.register(mockTool(name));
			await root.plugin(shells[index], {});
			const visible = root.tools.get(name, agent);
			assert.ok(visible);
			assert.equal(hostDefinition(name, agent), mode === 'conflict' ? undefined : visible, mode + '/' + name);
		}
	}
});

test('真实 ToolStep 固定已核对的压缩声明，设置和插件变化从下一步生效，子代理不能继承主人声明', async t => {
	const f = await fixture(t);
	const { agent, host: { root } } = f;
	await f.begin('dsh');
	const step = ToolStep.capture(root.tools, agent);
	const active = await f.assemble(step);
	assert.match(active.find(tool => tool.name === 'subagent').description, /不共享聊天/);
	assert.match(active.find(tool => tool.name === 'schedule_create').description, /this_session/);
	for (const entry of step.declarations) {
		const registered = root.tools.getRegistration(entry.name, agent);
		assert.equal(entry.execute, registered.execute);
		assert.equal(root.tools.get(entry.name, agent), entry, entry.name + ' stable identity');
	}
	f.config.conversation = { compactToolPrompts: false };
	const original = await f.assemble();
	assert.deepEqual(active, compactOwnerTools(original, 'dsh', f.gateway.extensions));
	assert.notDeepEqual(active, original);
	assert.deepEqual(await f.assemble(step), active);
	f.config.conversation.compactToolPrompts = true;
	assert.deepEqual(await f.assemble(), active);
	for (const header of [{ delegationDepth: 1 }, { parentSession: 'parent' }, { isSeeded: true }]) {
		agent.session.header = header;
		assert.deepEqual(await f.assemble(), []);
	}
	agent.session.header = {};
	const registration = root.tools.register(mockTool('late_tool'));
	t.after(registration);
	t.after(f.gateway.registerOwnerTool({ name: 'late_tool' }));
	assert.deepEqual(await f.assemble(step), active);
	assert.ok((await f.assemble()).some(t => t.name === 'late_tool'));
});

test('搜索声明只看当前路由和宿主注册，首选缺少密钥或达到配额不隐藏备用机会', async t => {
	const f = await fixture(t);
	await f.begin('dsh');
	const web = async () => (await f.assemble()).map(t => t.name).filter(n => ['web_search', 'fish_search'].includes(n));
	assert.deepEqual(await web(), ['web_search']);
	f.host.root.web.searchReady = () => false;
	await f.host.root.serial('agent/created', { agent: f.agent });
	assert.deepEqual(await web(), []);
	f.host.root.web.searchReady = () => true;
	await f.host.root.serial('agent/created', { agent: f.agent });
	assert.deepEqual(await web(), ['web_search']);
	f.config.tools.web.enabled = false;
	assert.deepEqual(await web(), []);
	f.config.tools.web = { primary: 'brave', secondary: 'tavily' };
	let hits = 0;
	f.host.root.tools.register({ ...mockTool('mcp__tavily__tavily_search'), execute({ query }) {
		assert.equal(query, 'public evidence');
		hits++;
		return { structuredContent: { results: [{ url: 'https://example.org/', title: 'offline evidence' }] } };
	} });
	await f.request();
	const args = { query: 'public evidence' };
	for (const limit of [null, 0]) {
		f.config.tools.web.engines = { brave: { limit } };
		assert.deepEqual(await web(), ['fish_search']);
		const first = f.call('fish_search', args);
		assert.equal(f.guard(first), undefined);
		assert.match(await f.dispatch(first, () => f.tools.get(first.name).execute(args, first)), /offline evidence/);
		f.event('tool/result', { message: { toolCallId: first.callId } });
	}
	assert.equal(hits, 2);
	const custom = f.call('fish_search');
	assert.equal(f.guard(custom), undefined);
	f.host.root.web.searchProviderEnv = SEARCH_ROUTE_ID;
	assert.equal((await f.dispatch(custom)).isError, true);
	await f.request(false);
	const routed = f.call('web_search');
	assert.equal(f.guard(routed), undefined);
	assert.equal(await f.dispatch(routed, () => 'ok'), 'ok');
	assert.equal(f.searches(), 0);
});

async function optionalSearch(t) {
	const { registerAgentSections } = await import('../lib/agent-sections.js');
	const f = await fixture(t);
	const { root, preset, webPlugin } = f.host;
	const config = f.config.tools.web;
	assert.equal(readyHostTool('web_fetch', f.agent), false);
	await webPlugin.dispose();
	const hits = [];
	Object.assign(root.web, {
		fetchReady: () => true,
		fetch: ({ url }) => {
			hits.push('fetch');
			return { url, statusCode: 200, body: { kind: 'text', content: 'offline page' }, truncated: false };
		}
	});
	const pages = preset.ctx.plugin(web, { fetch: true });
	await pages;
	async function mount(agent, owner) {
		await agent.ctx.inject(['systemPrompt', 'tools'], ctx => { agent.ctx = ctx; });
		await root.serial('agent/created', { agent });
		f.gateway.agentSetup.mountSections(agent.ctx, (keep, hiddenToolSections) => {
			registerAgentSections(agent.ctx, {
				keep, hiddenToolSections, personaText: 'Fixture', buildContextBlock: () => '', log: assert.fail,
				ownerQqInput: () => owner ? 'query' : undefined, companionSearchChannel: () => 'qq-private'
			});
		});
	}
	await mount(f.agent, true);
	assert.equal(readyHostTool('web_fetch', f.agent), true);
	const guest = { id: 'guest', options: {}, session: { id: 'guest', header: {} }, model: f.agent.model };
	guest.ctx = createScope(root, guest, { parent: f.host.key }).ctx;
	f.gateway.bound.set(guest.id, { id: 83, session_id: guest.id, channel_id: 'private:54321', status: 'active' });
	await f.gateway.agentSetup.mountTools(guest.ctx, 'private:54321', guest);
	await mount(guest, false);
	const read = async (agent = f.agent) => {
		const toolStep = ToolStep.capture(root.tools, agent);
		const result = await root.systemPrompt.assemble({ agent, scope: agent, toolStep });
		const instructions = result.sections.map(section => section.text).join('\n');
		const names = result.tools.map(tool => tool.name);
		if (!names.includes('web_search')) assert.doesNotMatch(instructions, /\bweb_search\b/);
		assert.equal(instructions.includes('web_fetch'), names.includes('web_fetch'));
		assert.doesNotMatch(instructions, /web_search_more/);
		return names.filter(name => name.startsWith('web_') || name === 'fish_search');
	};
	return { ...f, root, pages, hits, read, guest, web: config };
}

test('网页读取独立于搜索路由，五端同一声明，四端实际读页，B 站禁止调用', async t => {
	const f = await optionalSearch(t);
	await f.begin('dsh');
	assert.deepEqual(await f.read(), ['web_search']);
	f.web.fetch = { mode: 'http' };
	for (const [primary, names] of [
		['', ['web_fetch']], ['host', ['web_fetch', 'web_search']], ['brave', ['fish_search', 'web_fetch']]
	]) {
		f.web.primary = primary;
		let prefix;
		for (const channel of ['dsh', 'qq-private', 'room', 'desktop-pet', 'bili-private']) {
			await f.begin(channel);
			assert.deepEqual(await f.read(), names);
			const schemas = await f.assemble();
			prefix ??= schemas;
			assert.deepEqual(schemas, prefix);
			await f.request();
			const args = { url: 'https://example.org/' };
			const exec = f.call('web_fetch', args);
			if (channel === 'bili-private') {
				assert.ok(f.guard(exec));
				assert.equal((await f.dispatch(exec)).isError, true);
				continue;
			}
			assert.equal(f.guard(exec), undefined);
			const result = await f.dispatch(exec, () => f.root.tools.get(exec.name, f.agent).execute(args, exec));
			assert.match(JSON.stringify(result), /offline page/);
			f.event('tool/result', { message: { toolCallId: exec.callId } });
		}
	}
	assert.deepEqual(f.hits, Array(12).fill('fetch'));
	assert.equal(f.searches(), 0);
});

test('读取网页只认主人当前可用的宿主实现，开关、替换和卸载在执行前复核', async t => {
	const f = await optionalSearch(t);
	const { agent, root, read, web, gateway, guest } = f;
	web.fetch = { mode: 'http' };
	f.config.tools.sessionAllow = 'memory';
	await f.begin('dsh');
	const all = ['web_fetch', 'web_search'];
	assert.deepEqual(await read(), all);
	root.web.fetchReady = () => false;
	await root.serial('agent/created', { agent });
	assert.equal(readyHostTool('web_fetch', agent), false);
	assert.deepEqual(await read(), ['web_search']);
	// A plugin can include a per-agent tool at the same level as an offline host tool.
	const substitute = mockTool('web_fetch');
	const unmount = f.host.preset.ctx.get('tools').include({
		get: (name, scope) => scope === agent && name === substitute.name ? substitute : undefined,
		getAll: scope => scope === agent ? [substitute] : []
	});
	assert.equal(root.tools.getRegistration(substitute.name, agent), substitute);
	assert.equal(readyHostTool(substitute.name, agent), false);
	assert.deepEqual(await read(), ['web_search']);
	await unmount();
	root.web.fetchReady = () => true;
	await root.serial('agent/created', { agent });
	await f.request();
	const pending = f.call('web_fetch');
	assert.equal(f.guard(pending), undefined);
	web.fetch.mode = 'off';
	assert.equal((await f.dispatch(pending)).isError, true);
	assert.deepEqual(await read(), ['web_search']);
	web.fetch = { mode: 'extract', url: 'http://localhost:3000/extract' };
	root.web.selectFetchProvider = () => ({ id: 'http' });
	assert.deepEqual(await read(), ['web_search']);
	root.web.selectFetchProvider = () => ({ id: 'fish-local-extract' });
	assert.deepEqual(await read(), all);
	web.fetch.mode = 'http';
	const shadow = mockTool('web_fetch');
	const off = agent.ctx.tools.register(shadow);
	const unregister = gateway.registerOwnerTool({ name: shadow.name, definition: shadow, capabilities: ['interactive'] });
	assert.deepEqual(await read(), ['web_search']);
	assert.ok(f.guard(f.call(shadow.name)));
	unregister();
	assert.deepEqual(await read(), ['web_search']);
	await off();
	assert.deepEqual(await read(), all);
	root.web.searchReady = () => false;
	await root.serial('agent/created', { agent });
	assert.deepEqual(await read(), ['web_fetch']);
	root.web.searchReady = () => true;
	await root.serial('agent/created', { agent });
	assert.deepEqual(await read(guest), ['web_search']);
	assert.ok(f.guard({ name: 'web_fetch', agent: guest, signal: new AbortController().signal }));
	await f.request(false);
	const exec = f.call('web_fetch');
	assert.equal(f.guard(exec), undefined);
	await f.pages.dispose();
	root.tools.register(mockTool('web_fetch'));
	assert.equal((await f.dispatch(exec)).isError, true);
	assert.deepEqual(await read(), []);
	assert.deepEqual(f.hits, []);
});

test('停用的补查工具即使被旧插件重新挂载也不可声明或执行', async t => {
	const f = await optionalSearch(t);
	const name = 'web_search_more';
	f.root.tools.register(mockTool(name));
	assert.throws(() => f.gateway.registerOwnerTool({ name }), /valid tool name/);
	f.config.tools.companionSlim = f.config.tools.masterDenyTools = false;
	f.config.tools.sessionAllow = 'all';
	f.web.fetch = { mode: 'http' };
	await f.begin('dsh');
	assert.deepEqual(await f.read(), ['web_fetch', 'web_search']);
	await f.request();
	const exec = f.call(name);
	assert.ok(f.guard(exec));
	assert.equal((await f.dispatch(exec)).isError, true);
	assert.deepEqual(await f.read(f.guest), ['web_search']);
	assert.ok(f.guard({ name, agent: f.guest, signal: new AbortController().signal }));
});

test('声纹请求失效或 QQ 轮次取消后不发送网页读取', async t => {
	const f = await optionalSearch(t);
	f.web.fetch = { mode: 'http' };
	f.web.primary = '';
	for (const channel of ['room', 'qq-private']) {
		const message = await f.begin(channel);
		await f.request();
		const pending = f.call('web_fetch');
		assert.equal(f.guard(pending), undefined);
		if (channel === 'room') f.bridge.state(message.id, 'failed');
		else f.abort();
		assert.equal((await f.dispatch(pending)).isError, true);
	}
	assert.deepEqual(f.hits, []);
});

test('Open Terminal 新增未授权方法时仍能用已授权方法，不能借命名空间添加调用', async t => {
	const f = await fixture(t);
	const { root, terminal } = f.host;
	await terminal.dispose();
	const unknown = 'mcp__openterminal__unknown';
	await mountTerminal(root, [pc, unknown]);
	await f.begin('room');
	const names = (await f.assemble()).map(t => t.name);
	assert.ok(names.includes(pc));
	assert.ok(!names.includes(unknown));
	await f.request();
	assert.equal(f.guard(f.call(pc)), undefined);
	assert.ok(f.guard(f.call(unknown)));
});

test('Web 改绑陪伴预设，首步原生搜索即走统一链，回退与配额不改前缀', async t => {
	const { bindScopeParent, scopeTarget } = await importDshPackage('dsh-scope');
	const { WebRuntime } = await importDshPackage('dsh-web');
	const { createAgentSetup } = await import('../lib/agent-setup.js');
	const routing = await import('../../web-search-routing/index.mjs');
	const root = new Context();
	t.after(() => root.fiber.dispose());
	root.provide('sessionProjections', { register: () => ({ stateOf: () => ({ sections: [] }) }) });
	await root.plugin(SystemPrompt, {});
	await root.plugin(ToolRuntime, {});
	await root.plugin(native, {});
	await root.plugin(WebRuntime, { searchProvider: SEARCH_ROUTE_ID });
	const owner = { id: 'web-owner', model: { current: () => ({ provider: 'primary' }) },
		session: { requestContext: () => ({ provider: 'primary' }) } };
	const old = {}, key = {};
	const binding = bindScopeParent(owner, old);
	owner.ctx = createScope(root, owner).ctx;
	const preset = createScope(root, key);
	let current = 'standard', agents = [], none = false;
	root.provide('agents', { list: () => agents, get: id => agents.find(agent => agent.id === id) });
	root.provide('agentPresets', {
		composedPreset: () => current,
		recompose(ctx, id) { assert.equal(ctx, owner.ctx); binding.rebind(key); current = id; }
	});
	const db = new DatabaseSync(':memory:');
	t.after(() => db.close());
	db.exec('CREATE TABLE kv(key TEXT PRIMARY KEY, value TEXT NOT NULL)');
	const config = { tools: { web: { primary: 'parallel', secondary: 'tavily', engines: { tavily: { limit: 1 } } } } };
	const getConfig = () => config;
	const gateway = { isOurSession: id => id === owner.id };
	gateway.soul = createSearch({ ctx: root, db, getConfig, gateway });
	root.provide('fishSoulGateway', gateway);
	const hits = [];
	for (const [provider, name] of [['parallel', 'mcp__parallel__web_search'], ['tavily', 'mcp__tavily__tavily_search']]) {
		root.tools.register({ ...mockTool(name), async execute(args) {
			hits.push([provider, args.objective ?? args.query]);
			return { structuredContent: { results: provider === 'parallel' && none ? [] :
				[{ title: provider + '-fixture', url: 'https://fixture.invalid/' }] } };
		} });
	}
	await root.plugin(routing);
	await preset.ctx.plugin(web, { fetch: false });
	agents = [owner];
	await root.serial(scopeTarget(owner, owner), 'agent/created', { agent: owner });
	assert.equal(root.tools.get('web_search', owner), undefined);
	const setup = createAgentSetup({
		ctx: root, getConfig, webConfig: gateway.soul.webConfig,
		isMasterChannel: () => true, isSlimOwner: () => true, sessionOpenFor: () => true,
		attachSections() {}, log: assert.fail
	});
	t.after(() => setup.close());
	await setup.setup(owner.ctx, OWNER_WEB_CHANNEL_ID, owner);
	const tools = agent => ToolStep.capture(root.tools, agent);
	const first = tools(owner);
	assert.deepEqual(first.declarations.map(t => t.name), ['web_search']);
	assert.equal(hostDefinition('web_search', owner), first.declarations[0]);
	async function execute(agent, toolStep, name, args) {
		const calls = [{ type: 'tool-call', id: randomUUID(), name, arguments: JSON.stringify(args) }];
		const batch = await root.tools.execute({ agent, toolStep, signal: AbortSignal.timeout(3000), calls });
		const { result } = batch.results[0];
		assert.equal(result.isError === true, false, result.content[0].text);
		return result.content[0].text;
	}
	const query = term => execute(owner, first, 'web_search', { queries: [term] });
	assert.match(await query('first'), /parallel-fixture/);
	none = true;
	assert.match(await query('second'), /tavily-fixture/);
	assert.match(await query('third'), /额度已用完/);
	assert.deepEqual(tools(owner).declarations, first.declarations);
	assert.equal(root.tools.get('web_search_more', owner), undefined);
	const worker = { id: 'worker', model: owner.model, session: owner.session };
	worker.ctx = createScope(root, worker).ctx;
	assert.equal(root.tools.getRegistration('web_search_more', worker), undefined);
	assert.deepEqual(hits, [['parallel', 'first'], ['parallel', 'second'], ['tavily', 'second'], ['parallel', 'third']]);
	config.tools.web.primary = '';
	assert.deepEqual(tools(owner).declarations, []);
});

test('非精简预设按 0.4 实际宿主声明识别子代理控制与 Cordis 工具，保持默认拒绝项', async t => {
	const control = await importDshPackage('dsh-tool-subagent-control');
	const inspect = await importDshPackage('dsh-tool-cordis');
	const f = await fixture(t);
	const { root, preset } = f.host;
	root.provide('cordisInspect', {});
	await preset.ctx.plugin(inspect);
	f.config.tools.companionSlim = false;
	await f.begin('room');
	for (const interrupt of [false, true]) {
		const fiber = preset.ctx.plugin(control, { interrupt });
		await fiber;
		const names = () => ToolStep.capture(root.tools, f.agent).declarations.map(t => t.name);
		f.config.tools.masterDenyTools = true;
		const normal = names();
		for (const name of ['send_message', 'list_agents']) assert.ok(normal.includes(name), name);
		for (const name of ['wait_agent', 'interrupt_agent', 'cordis_inspect']) assert.ok(!normal.includes(name), name);
		f.config.tools.masterDenyTools = false;
		const unrestricted = names();
		assert.equal(unrestricted.includes('interrupt_agent'), interrupt);
		assert.ok(unrestricted.includes('cordis_inspect'));
		assert.ok(!unrestricted.includes('wait_agent'));
		await fiber.dispose();
		assert.ok(!names().includes('send_message'));
	}
});

test('自定义默认预设读取 0.4 文档内容避开 PTC，访客保留直接记忆工具', async t => {
	const { AgentPresetRegistry } = await importDshPackage('dsh-agent-preset-registry');
	const { createAgentSetup } = await import('../lib/agent-setup.js');
	const { bindScopeParent } = await importDshPackage('dsh-scope');
	const root = new Context();
	t.after(() => root.fiber.dispose());
	root.provide('sessionProjections', { register: () => ({ stateOf: () => ({ sections: [] }) }) });
	await root.plugin(SystemPrompt, {});
	await root.plugin(ToolRuntime, {});
	await root.plugin(native, {});
	root.provide('ptcRuntime', { language: 'typescript' });
	const presets = new Map();
	for (const id of ['custom', 'standard']) {
		const key = {};
		const { ctx } = createScope(root, key);
		const name = '@deepseek-ai/dsh-tool-registry-' + (id === 'custom' ? 'ptc' : 'native');
		await ctx.plugin(id === 'custom' ? await importDshPackage('dsh-tool-registry-ptc') : native, {});
		presets.set(id, { key, config: { id, plugins: [{ name }] } });
	}
	let mounted, legacy = false;
	root.provide('agentPresets', {
		resolve: () => ({ id: 'custom' }), list: () => [...presets.values()].map(row => row.config),
		readDocument: id => legacy ? (id === 'custom' ? 'name: tool-executor-ptc' : 'name: tool-executor-native') :
			AgentPresetRegistry.prototype.readDocument.call({ definitions: presets }, id),
		mount(_, id) { mounted = id; bindScopeParent(guest, presets.get(id).key); }
	});
	const guest = { id: 'guest', session: { id: 'guest' } };
	guest.ctx = createScope(root, guest).ctx;
	root.tools.register(mockTool('recall'));
	root.tools.register(mockTool('private_plugin'));
	const setup = createAgentSetup({
		ctx: root, getConfig: () => ({}), isSlimOwner: () => false, isMasterChannel: () => false,
		sessionOpenFor: () => false, attachSections() {}, log() {}
	});
	t.after(() => setup.close());
	await setup.setup(guest.ctx, 'private:54321', guest);
	assert.deepEqual(ToolStep.capture(root.tools, guest).declarations.map(t => t.name), ['recall']);
	assert.equal(mounted, 'standard');
	legacy = true;
	assert.equal(await setup.presetFor('private:54321'), 'standard');
});

test('分组工具说明只在当步实际声明相关工具时出现，记忆模式和访客不会看到', async t => {
	const { registerAgentSections } = await import('../lib/agent-sections.js');
	const f = await fixture(t);
	const { root, preset, key } = f.host;
	root.provide('terminals', {});
	root.provide('jobs', { attachController() {}, events: { subscribe() {} } });
	root.provide('sessionQuery', {});
	for (const name of ['dsh-tool-jobs', 'dsh-tool-terminal', 'dsh-tool-session-query'])
		await preset.ctx.plugin(await importDshPackage(name), {});
	const setup = async agent => {
		await agent.ctx.inject(['systemPrompt', 'tools'], ctx => { agent.ctx = ctx; });
		f.gateway.agentSetup.mountSections(agent.ctx, (keep, hiddenToolSections) => {
			registerAgentSections(agent.ctx, { keep, hiddenToolSections, personaText: 'Fixture', buildContextBlock: () => '', log: assert.fail });
		});
	};
	await setup(f.agent);
	const sections = async (agent, toolStep = ToolStep.capture(root.tools, agent)) => {
		const result = await root.systemPrompt.assemble({ agent, scope: agent, toolStep });
		return result.sections.map(section => section.name)
			.filter(name => ['tool:jobs', 'tool:pty', 'tool:session-query', 'tool:schedule'].includes(name)).sort();
	};
	await f.begin('dsh');
	f.config.tools.companionSlim = false;
	const all = ['tool:jobs', 'tool:pty', 'tool:schedule', 'tool:session-query'];
	assert.deepEqual(await sections(f.agent), all);
	f.config.tools.companionSlim = true;
	const slim = ToolStep.capture(root.tools, f.agent);
	f.config.tools.sessionAllow = 'memory';
	assert.deepEqual(await sections(f.agent), []);
	assert.deepEqual(await sections(f.agent, slim), ['tool:schedule']);
	const guest = { id: 'guest', options: {}, session: { id: 'guest', header: {} }, model: f.agent.model };
	guest.ctx = createScope(root, guest, { parent: key }).ctx;
	await setup(guest);
	await f.gateway.agentSetup.mountTools(guest.ctx, 'private:54321', guest);
	assert.deepEqual(await sections(guest), []);
});

test('QQ 验图只重画不合格项一次，复验后按原序发合格图，不外传验收指令', async t => {
	const f = await backgroundDrawFixture(t);
	const blue = await f.sharp({ create:{width:8,height:8,channels:3,background:'blue'} }).png().toBuffer();
	const rejected = await f.sharp({ create:{width:8,height:8,channels:3,background:'green'} }).png().toBuffer();
	f.outputs.push(f.bytes, rejected, blue);
	const { callbacks, captions } = await reviewFixture(t, f, pass => JSON.stringify({
		decisions: [{ n:1, action:'save' }, pass === 1 ? { n:2, action:'redo', fix:'补齐边缘主体' } : { n:2, action:'save' }],
		caption: pass === 1 ? '第一稿不能送达' : '两张都好啦',
	}));
	await f.admit(['a']);
	await f.draw();
	f.event('step/end');
	await f.admit(['b'], true);
	await f.draw();
	f.finish();
	await t.waitFor(() => assert.equal(f.jobs()[0].status, 'sent'), { timeout: 6000 });
	assert.deepEqual(f.uploads, [1, 2, 2]);
	assert.deepEqual(callbacks.map(c => c.id), ['draw-' + f.jobs()[0].id, 'draw-' + f.jobs()[0].id + '-retry']);
	assert.deepEqual(captions, ['[不回]', '两张都好啦']);
	assert.deepEqual(f.sent, [[qq, [{ type:'text', data:{ text:'两张都好啦' } },
		...[f.bytes, blue].map(bytes => ({type:'image', data:{file:'base64://' + bytes.toString('base64')}}))]]]);
	assert.doesNotMatch(JSON.stringify(f.jobs()), /补齐边缘|第一稿|base64/);
});

for (const [name, raw, imageInput, expected, options] of [
	['无有效结论', '漂亮极了', true, /没能确认/],
	['视觉能力不足', '{"decisions":[{"n":1,"action":"save"}],"caption":"凭空猜测"}', false, /看不到预览/],
	['预览未读取', '{"decisions":[{"n":1,"action":"save"}],"caption":"凭空猜测"}', true, /看不到预览/, { read:false }],
	['结果截断', '{"decisions":[{"n":1,"action":"save"}],"caption":"完整但未完成"}', true, /没能确认/, { finish:'length' }],
	['关闭自动返工', '{"decisions":[{"n":1,"action":"redo","fix":"纠正构图"}],"caption":""}', true, /没画好/],
	['返工次数用尽', '{"decisions":[{"n":1,"action":"redo","fix":"纠正构图"}],"caption":""}', true, /没画好/],
]) test('QQ 验图' + name + '时不存图、不发图、不外传原始结论', async t => {
	const f = await backgroundDrawFixture(t, name === '关闭自动返工' ? { autoRedraw:false } : {});
	const { callbacks, previews, captions } = await reviewFixture(t, f, () => raw, imageInput, options);
	await f.admit(['a']);
	await f.draw();
	f.finish();
	await t.waitFor(() => assert.equal(f.jobs()[0].status, 'sent'), { timeout: 6000 });
	assert.equal(f.sent.length, 1);
	assert.equal(f.sent[0][1].length, 1);
	assert.match(f.sent[0][1][0].data.text, expected);
	assert.match(captions.at(-1), expected);
	assert.equal(f.jobs()[0].items[0].result, undefined);
	assert.equal(previews.length, imageInput ? callbacks.length : 0);
	assert.equal(f.uploads.length, name === '返工次数用尽' ? 2 : 1);
});

test('同批返工不复活已舍弃的图，也不能把只发不存改成入库', async t => {
	const f = await backgroundDrawFixture(t);
	const { previews } = await reviewFixture(t, f, pass => JSON.stringify({
		decisions: pass === 1 ? [{ n:1, action:'drop' }, { n:2, action:'send' }, { n:3, action:'redo', fix:'纠正透视' }]
			: [{ n:2, action:'save' }, { n:3, action:'save' }],
		caption: '留下两张',
	}));
	for (const [i, id] of ['a', 'b', 'c'].entries()) {
		if (i) f.event('step/end');
		await f.admit([id], i > 0);
		await f.draw();
	}
	f.finish();
	await t.waitFor(() => assert.equal(f.jobs()[0].status, 'sent'), { timeout: 6000 });
	assert.deepEqual(f.uploads, [1, 2, 3, 3]);
	assert.equal(previews.length, 5);
	assert.equal(f.sent.length, 1);
	assert.equal(f.sent[0][1].length, 3);
	const items = f.jobs()[0].items;
	assert.equal(items[0].result, undefined);
	assert.equal(items[1].result, undefined);
	assert.match(items[2].result.relPath, /_generated/);
});

test('QQ 验图复用普通 API 的本轮临时预览读取，验收结束后不可继续', async () => {
	const { PiAiAdapter } = await importDshPackage('dsh-llm-pi-ai');
	const { projectDrawReview } = await import('../lib/draw-review.js');
	const { prepareReview } = await import('../../../addons/character-draw/review.mjs');
	const sharp = await (await import('../lib/imageconv.js')).loadSharp();
	const bytes = await sharp({ create:{width:16,height:16,channels:3,background:'red'} }).png().toBuffer();
	const signal = new AbortController().signal;
	const batch = { items:[{}] };
	const { review } = await prepareReview(batch, new Map([[0, {result:{ bytes, brief:'red', publish:assert.fail }}]]), signal);
	const id = 'draw-synthetic';
	const input = { role:'user', id, content:[{ type:'text', text:'验收' }],
		source:{ origin:'character-draw', drawRequestId:id } };
	const route = { provider:'local', model:'vision' };
	const profile = { modelErrors:new Map(), maxRequestImageBytes:8_000_000, requestImageBudgetCount:4,
		requestImagePixelBudget:1_000_000, streamIdleTimeoutMs:5000 };
	const profiles = new Map([[route.provider, profile]]);
	const adapter = new PiAiAdapter({ profiles:() => profiles, resolveApiKey:() => 'test' });
	const selected = { id: route.model, name:'fixture', provider:route.provider, input:['text','image'],
		api:'openai-completions', baseUrl:'https://example.invalid', reasoning:false, contextWindow:32768 };
	const text = JSON.stringify({decisions:[{n:1,action:'send'}],caption:'看到了'});
	const requests = [];
	const models = {
		getModels: () => [selected], getModel: () => selected,
		async *streamSimple(_, context) {
			requests.push(context);
			yield { type:'text_end', contentIndex:0, content:text };
			yield { type:'done', message:{...selected, usage:{input:10,output:1,totalTokens:11}, stopReason:'stop',
				content:[{type:'text',text}] } };
		},
	};
	adapter.snapshot = { profiles, models };
	const entry = { adapter };
	const llm = { registration: () => entry, streamWithRegistration: assert.fail };
	const draw = { review }, plan = {};
	const inspect = projectDrawReview(draw, id, () => true, plan, signal);
	const vision = await plan.prepareEvidence(llm, route);
	assert.ok(vision);
	const messages = plan.evidence(route, [input], vision);
	assert.equal(vision.matches(route), true);
	assert.equal(vision.matches({ ...route, model:'other' }), false);
	const chunks = await Array.fromAsync(inspect(vision.stream({ ...route, messages, signal }, adapter.snapshot, models)));
	const image = requests[0].messages.at(-1).content.find(c => c.type === 'image');
	assert.equal(image.data, review.previews[0].data.toString('base64'));
	assert.equal(chunks.find(c => c.type === 'block-end').block.text, '看到了');
	assert.doesNotMatch(JSON.stringify(chunks), /decisions|replayState/);
	assert.equal(vision.matches(route), false);
	assert.throws(() => vision.stream({ ...route, messages, signal }, adapter.snapshot, models));
});

test('QQ 只发不存对返工也生效，验图模型要求保存或勾选贴纸入库均不能覆盖', async t => {
	const { resolvePaths } = await import('../../../addons/character-draw/draw-engine.mjs');
	const { notesFile } = await import('../../../addons/character-draw/album-store.mjs');
	const f = await backgroundDrawFixture(t);
	let imports = 0;
	Object.defineProperty(f.gateway, 'stickers', { value: { importSheet: () => { imports++; return []; } } });
	const commands = [];
	await reviewFixture(t, f, (pass, content) => {
		commands.push(content.map(c => c.text).join(''));
		return JSON.stringify({ decisions: [pass === 1 ? { n:1, action:'redo', fix:'补齐边缘' } : { n:1, action:'save' }],
			caption:pass === 1 ? '' : '这张只发给你' });
	});
	await f.admit(['a']);
	assert.match(await f.draw('chat', { scene:'sticker', prompt:'高兴\n疑惑\n惊讶\n睡着', save_stickers:true, save_to_album:false }), /已受理/);
	f.finish();
	await t.waitFor(() => assert.equal(f.jobs()[0].status, 'sent'), { timeout:6000 });
	assert.deepEqual(f.uploads, [1, 1]);
	assert.match(commands[0], /只发不存，禁止 save，可返工/);
	assert.match(commands[1], /只发不存，禁止 save，不可再返工/);
	assert.equal(f.sent.length, 1);
	assert.equal(f.sent[0][1][1].data.file, 'base64://' + f.bytes.toString('base64'));
	assert.equal(f.jobs()[0].items[0].result, undefined);
	const paths = resolvePaths();
	for (const file of [paths.historyPath, paths.generatedDir, notesFile(paths)]) assert.equal(existsSync(file), false);
	assert.equal(imports, 0);
});

test('Web 同步绘图和 QQ 早安图不能承诺只发不存，拒绝时不读参考图也不计费', async t => {
	const f = await drawFixture(t);
	for (const [channel, mode] of [['dsh', 'chat'], ['qq-private', 'morning']]) {
		await f.begin(channel, { modify:f.images('a') });
		await f.request();
		assert.match(await f.draw(mode, { save_to_album:false }), /只发不存仅支持主人 QQ 后台绘图.*未提交/);
		await assert.rejects(f.draw(mode, { save_to_album:'false' }), { code:'INVALID_ARGS' });
	}
	assert.deepEqual(f.uploads, []);
	assert.deepEqual(f.reads, []);
});
