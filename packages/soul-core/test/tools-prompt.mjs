import assert from 'node:assert/strict';
import { test } from 'node:test';
import { apply as codexBridge } from '../../../addons/cli-bridge/index.mjs';
import { apply as characterDraw } from '../../../addons/character-draw/index.mjs';
import { compactOwnerTools } from '../lib/tools-prompt.js';
import { globalExtensions } from '../lib/extensions.js';
import { importDshPackage } from '../../shared/hostdeps.mjs';

const load = name => importDshPackage(name);
const [schedule, subagent, fs] = await Promise.all([
	load('dsh-tool-schedule'), load('dsh-tool-subagent'), load('dsh-tool-fs')
]);

// Collect real tool definitions only. Nothing can execute, dispatch or start a poller.
async function definitions() {
	const tools = [];
	const ctx = {
		get: (id) => (id === 'fishSoulGateway' ? { registerOwnerTool: (entry) => globalExtensions.registerOwnerTool(entry) } : null),
		tools: { include(source) { return this.register(source.getAll()[0]); }, register({ name, description, parameters }) { tools.push({ name, description, parameters }); return () => {}; } },
		inject(services, mount) { if (!services.includes('execHosts')) mount(this); },
		on() {}, sessionProjections: { register() {} },
		subagents: { getProvider: () => ({ name: 'spawn', inheritsParentContext: false, continuable: true,
			capabilities: { agentOptions: true } }), resolveMaxDepth() {} },
		schedule: { deliveryLimits: () => ({ newSessionIntervalSeconds: 60 }) },
		systemPrompt: { section() {}, context() {}, getSectionOrder() {}, getContextOrder() {} },
		effect(mount, label) {
			if (!label || label.includes('owner tool registry') || label === 'dsh-codex-bridge: codex_task' || label === 'character-draw: character_draw') return mount();
		}
	};
	schedule.apply(ctx);
	fs.apply(ctx, { readImage: true, readLimit: 1, readMaxLineLength: 1, readMaxBytes: 1, readStreamMinSize: 1 });
	await subagent.apply(ctx, { provider: 'spawn', modelSelection: true, maxDepth: 'provider-managed' });
	codexBridge(ctx);
	characterDraw(ctx);
	return tools;
}
const tools = await definitions();

function constraints(value) {
	if (Array.isArray(value)) return value.map(constraints);
	if (!value || typeof value !== 'object') return value;
	return Object.fromEntries(Object.entries(value)
		.filter(([k, v]) => k !== 'description' || typeof v !== 'string')
		.map(([k, v]) => [k, constraints(v)]));
}

test('compact only reviewed descriptions, retaining all constraints, names, order and argument description', () => {
	const original = structuredClone(tools);
	const compact = compactOwnerTools(tools);
	assert.deepEqual(tools, original);
	assert.deepEqual(constraints(compact), constraints(original));
	assert.deepEqual(compactOwnerTools(compact), compact);
	assert.equal(compact.length, 8);
	for (const [i, tool] of compact.entries()) assert.notEqual(tool, tools[i], tool.name + ' needs review');
	const byName = Object.fromEntries(compact.map(tool => [tool.name, tool]));
	assert.equal(byName.subagent.parameters.properties.description.type, 'string');
	assert.match(byName.subagent.description, /不共享聊天.*默认省略 provider.*不猜名称/);
	assert.match(byName.codex_task.description, /Codex\/Antigravity/);
	assert.match(byName.codex_task.description, /read-only/);
	assert.deepEqual(byName.codex_task.parameters.properties.engine.enum, ['codex', 'antigravity']);
	assert.match(byName.character_draw.description, /read_image/);
	assert.deepEqual(byName.character_draw.parameters.properties.action.enum, ['brief', 'draw', 'status', 'cancel', 'send_morning']);
	assert.match(byName.character_draw.description, /QQ 后台.*不轮询/);
	assert.equal(byName.character_draw.parameters.properties.job_id.type, 'string');
	assert.match(byName.schedule_create.description, /this_session.*本地日程.*DSH 主会话.*【QQ提醒】.*只建一单.*勿用记忆/);
	assert.match(byName.schedule_edit.description, /schedule_list.*省略 target.*未传项不变.*不能添加或去掉【QQ提醒】.*delete/);
	assert.deepEqual(byName.schedule_create.parameters.required, ['title', 'prompt', 'rrule', 'target']);
	assert.deepEqual(byName.schedule_edit.parameters.required, ['id', 'action']);
	assert.deepEqual(byName.schedule_edit.parameters.properties.action.enum, ['update', 'delete']);
	for (const name of ['schedule_create', 'schedule_edit']) {
		const tool = byName[name];
		assert.match(tool.description, /120.*DTSTART.*Asia\/Shanghai.*RRULE:FREQ=DAILY;COUNT=1/);
		assert.equal(tool.parameters.properties.rrule.type, 'string');
	}
	assert.ok(JSON.stringify(compact).length < JSON.stringify(tools).length * 0.6);
});

test('free outfit planning uses the same brief and owner priority on full and compact draw tools', () => {
	const full = tools.find(tool => tool.name === 'character_draw');
	const [compact] = compactOwnerTools([full], 'qq-private');
	for (const tool of [full, compact]) {
		assert.match(tool.description, /主人指定.*服装参考.*优先/);
		assert.match(tool.description, /自由设计.*先.*brief.*同批.*一次/);
		assert.match(tool.description, /场景.*天气.*心情.*outfit/);
		assert.match(tool.description, /scene.*brief.*prompt 简写.*engine 留 auto/);
		assert.match(tool.description, /tags\.outfit_style/);
		assert.doesNotMatch(tool.description, /日常只填 prompt/);
	}
	for (const channel of ['room', 'desktop-pet', 'dsh', 'bili-private']) {
		assert.deepEqual(compactOwnerTools([full], channel), [compact]);
	}
	assert.equal(full.parameters.properties.outfit.type, 'string');
	assert.ok(!full.parameters.required?.includes('outfit'));
});

test('compact reminders have identical descriptions and schema across all five sources', () => {
	const original = tools.filter(t => ['schedule_edit', 'schedule_view'].includes(t.name));
	assert.equal(original.length,2);
	const qq = compactOwnerTools(original, 'qq');
	const room = compactOwnerTools(qq, 'room');
	assert.deepEqual(room, compactOwnerTools(original, 'room'));
	for (const channel of ['room', 'desktop-pet', 'dsh', 'bili-private', 'qq-private']) {
		assert.equal(JSON.stringify(compactOwnerTools(original, channel)), JSON.stringify(qq));
	}
	assert.equal(compactOwnerTools(room, 'room')[0], room[0]);
	assert.deepEqual(compactOwnerTools(room, 'qq'), qq);
	assert.deepEqual(constraints(room), constraints(original));
});

test('changed contracts keep guidance and warn once by tool name only', t => {
	const notices = t.mock.method(console, 'warn', () => {});
	const source = tools.find(t => t.name === 'schedule_create');
	const changedHelp = structuredClone(source);
	changedHelp.parameters.properties.target.description += ' New restriction.';
	const input = [
		changedHelp,
		{ ...source, name: 'another_tool' },
		{ ...source, description: source.description + ' New restriction.' },
		{ ...source, parameters: { ...source.parameters, required: ['another'] } }
	];
	const out = compactOwnerTools(input);
	input.forEach((t, i) => assert.equal(out[i], t));
	compactOwnerTools(input);
	assert.equal(notices.mock.callCount(), 1);
	assert.match(notices.mock.calls[0].arguments.join(' '), /schedule_create/);
	assert.doesNotMatch(notices.mock.calls[0].arguments.join(' '), /New restriction|another/);
});

test('宿主新会话间隔不会改变主会话日程说明，其他参数变化仍需复核', t => {
	const notices = t.mock.method(console, 'warn', () => {});
	const standard = tools.find(tool => tool.name === 'schedule_create');
	const [expected] = compactOwnerTools([standard]);
	for (const seconds of [120, 125]) {
		let tool;
		schedule.apply({
			inject(names, mount) { mount(this); },
			schedule: { deliveryLimits: () => ({ newSessionIntervalSeconds: seconds }) },
			tools: { register(value) { if (value.name === 'schedule_create') tool = value; } }
		});
		assert.match(tool.parameters.properties.target.description, /once every (2 minutes|125 seconds)/);
		const [projected] = compactOwnerTools([tool]);
		assert.equal(projected.description, expected.description);
		assert.deepEqual(projected.parameters, expected.parameters);
		assert.equal(projected.execute, tool.execute);
		assert.equal(notices.mock.callCount(), 0);
	}
});
