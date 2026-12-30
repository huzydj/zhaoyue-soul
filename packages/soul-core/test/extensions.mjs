import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createExtensionRegistry, globalExtensions } from '../lib/extensions.js';
import { channelToolVisible } from '../lib/channel-tools.js';
import { desktopTerminalHosts } from '../lib/device-policy.js';
import { extensionAllowed, sessionAllowMode } from '../lib/tool-catalog.js';
import { compactOwnerTools } from '../lib/tools-prompt.js';
import { roomToolAllowed } from '../lib/gateway.js';

test('extension registry manages owner tools, channel bridges, sensor providers, and notices cleanly', async () => {
	const reg = createExtensionRegistry();
	const offTool = reg.registerOwnerTool({
		name: 'custom_sensor_tool',
		channels: ['qq-private', 'web-owner', 'room'],
		compactPrompt: { revision: '0123456789abcdef', text: 'compact text' }
	});
	assert.equal(reg.hasOwnerTool('custom_sensor_tool'), true);
	assert.equal(reg.ownerTool('custom_sensor_tool').allowInRoom, true);
	assert.equal(reg.compactToolPrompts().custom_sensor_tool.text, 'compact text');
	offTool();
	assert.equal(reg.hasOwnerTool('custom_sensor_tool'), false);

	const offBridge = reg.registerChannelBridge('desktop-pet', {
		verifyRequest: (sid, id) => sid === 's1' && id === 'r1',
		status: () => ({ listening: true }),
	});
	assert.equal(reg.bridge('desktop-pet').verifyRequest('s1', 'r1'), true);
	offBridge();
	assert.equal(reg.bridge('desktop-pet'), null);

	const offSensor = reg.registerSensorProvider({
		id: 'demo-climate',
		title: 'Demo Climate',
		toolName: 'room_climate',
		async read() { return { tempC: 23.5 }; },
	});
	const readings = await reg.readSensors();
	assert.equal(readings.length, 1);
	assert.equal(readings[0].ok, true);
	assert.equal(readings[0].data.tempC, 23.5);
	offSensor();

	assert.equal(await reg.emitNotice('siwc-limit', { limitAt: Date.now() }), 'muted');
	const seen = [];
	const offNotice = reg.registerNoticeHook('webhook', (kind, payload) => {
		seen.push({ kind, payload });
		return 'sent';
	});
	assert.equal(await reg.emitNotice('siwc-limit', { limitAt: 123 }), 'sent');
	assert.equal(seen.length, 1);
	assert.equal(seen[0].kind, 'siwc-limit');
	offNotice();
});

test('environment keeps legacy climate values, omits panel details and skips mixed or opted-out readers', async () => {
	const reg = createExtensionRegistry();
	const panel = [];
	const recent = { status: 'recent', value: 20, entityId: 'sensor.test', updatedAt: '2026-04-04T09:00:00Z' };
	for (const [id, spec] of Object.entries({ mixed: { readOwnerState() {} }, disabled: { readEnvironment: false } })) {
		reg.registerSensorProvider({ id, ...spec, read() { panel.push(id); return { temperature: recent }; } });
	}
	reg.registerSensorProvider({ id: 'stale', read: () => ({ status: 'stale', temperature: recent }) });
	reg.registerSensorProvider({ id: 'text', read: () => ({ summary: 'sleeping' }) });
	const off = reg.registerSensorProvider({ id: 'legacy', read: () => ({
		status: 'ok', temperature: recent, humidity: { status: 'stale', value: 60 },
		illuminance: { status: 'recent', value: Infinity }, summary: 'sleeping', raw: 'bedroom',
	}) });
	assert.deepEqual(await reg.readEnvironment(), {
		temperature: { status: 'recent', value: 20, updatedAt: '2026-04-04T09:00:00.000Z' },
	});
	off();
	assert.equal(await reg.readEnvironment(), null);
	assert.deepEqual(panel, []);
	assert.equal((await reg.readSensors()).length, 4);
	assert.deepEqual(panel, ['mixed', 'disabled']);
});

test('owner state and scenes reuse the current audience and discard expired summaries', async () => {
	const reg = createExtensionRegistry();
	const until = Date.now() + 60_000;
	const speakers = [{ ownerId: 'user:master' }];
	const owner = { audience: 'private:1', session: { channel: 'qq-private', channelId: 'private:1', speakers } };
	const calls = [];
	const context = ({ channel }) => { calls.push(channel); return { summary: channel, until, raw: 'private' }; };
	reg.registerSensorProvider({ id: 'home', read() {}, readOwnerState: context, readScene: context });
	reg.registerSensorProvider({ id: 'expired', read() {}, readScene: () => ({ summary: 'old', until: 1 }) });
	for (const turn of [
		{}, { ...owner, audience: 'private:2' },
		{ ...owner, session: { ...owner.session, proactive: true } },
		{ ...owner, session: { ...owner.session, channel: 'qq-group' } },
		{ ...owner, session: { ...owner.session, speakers: [{ ownerId: 'guest' }] } },
		{ audience: 'fish-soul/room-voice/other', session: { channel: 'room', ownerRequestId: '1', speakers } },
	]) {
		assert.deepEqual(await reg.readOwnerState(turn), []);
		assert.deepEqual(await reg.readScene(turn), []);
	}
	assert.deepEqual(calls, []);
	assert.deepEqual(await reg.readOwnerState(owner), [{ summary: 'qq-private', until }]);
	assert.deepEqual(await reg.readOwnerState({ ...owner, audience: 'web-owner' }), [{ summary: 'web-owner', until }]);
	for (const [channel, audience] of [
		['bili-private', 'bili:1'], ['desktop-pet', 'fish-soul/desktop-pet/1'], ['room', 'fish-soul/room-voice/1'],
	]) {
		const turn = { audience, session: { channel, channelId: audience, ownerRequestId: '1', speakers } };
		assert.deepEqual(await reg.readOwnerState(turn), []);
		assert.deepEqual(await reg.readScene(turn), [{ summary: channel, until }]);
	}
});

test('contact advice is optional, limited to proactive origins, and keeps the latest valid defer time', async () => {
	const reg = createExtensionRegistry();
	const until = Date.now() + 60_000;
	const ask = origin => reg.decideContact({ origin });
	assert.deepEqual(await ask('casual'), { kind: 'allow' });
	let calls = 0;
	const add = (id, decideContact) => reg.registerSensorProvider({ id, read() {}, decideContact });
	add('offline', () => { calls++; throw Error('offline'); });
	add('old', () => ({ kind: 'defer', until: 1 }));
	add('bad', () => ({ kind: 'defer', until: Infinity }));
	for (const origin of ['reminder', 'wake', 'notification', 'reply']) {
		assert.deepEqual(await ask(origin), { kind: 'allow' });
	}
	assert.equal(calls, 0);
	assert.deepEqual(await ask('companion'), { kind: 'allow' });
	add('home', () => ({ kind: 'defer', until }));
	add('desk', () => ({ kind: 'defer', until: until - 1000 }));
	for (const origin of ['casual', 'share', 'companion']) {
		assert.deepEqual(await ask(origin), { kind: 'defer', until });
	}
	await assert.rejects(reg.decideContact({ origin: 'casual' }, AbortSignal.abort()), { name: 'AbortError' });
	reg.close();
	assert.deepEqual(await ask('casual'), { kind: 'allow' });
});

test('globalExtensions integrates with channelToolVisible, roomToolAllowed, and compactOwnerTools', () => {
	const tool = { name: 'demo_addon_tool', description: 'Original long desc', parameters: { type: 'object', properties: {} } };
	const rev = createHash('sha256').update(JSON.stringify([tool.description, tool.parameters])).digest('hex').slice(0, 16);
	const off = globalExtensions.registerOwnerTool({
		name: 'demo_addon_tool',
		channels: ['qq-private', 'web-owner', 'room'],
		compactPrompt: { revision: rev, text: 'Short desc' },
	});
	try {
		assert.equal(channelToolVisible('qq-private', 'demo_addon_tool'), true);
		assert.equal(channelToolVisible('dsh', 'demo_addon_tool'), true);
		assert.equal(channelToolVisible('room', 'demo_addon_tool'), true);
		assert.equal(channelToolVisible('desktop-pet', 'demo_addon_tool'), true);
		assert.equal(roomToolAllowed('demo_addon_tool'), true);
		const [compacted] = compactOwnerTools([tool], 'qq-private');
		assert.equal(compacted.description, 'Short desc');
	} finally {
		off();
	}
	assert.equal(roomToolAllowed('demo_addon_tool'), false);
});

test('presentation hints do not grant tools and shutdown releases only the owning instance', async () => {
	const a = createExtensionRegistry(), b = createExtensionRegistry();
	const off = a.registerToolProgress({ name: 'slow_demo', slow: true });
	a.registerToolProgress({ name: 'slow_demo', quietProgress: true });
	off();
	assert.equal(a.toolProgress('slow_demo').quietProgress, true);
	assert.deepEqual(a.ownerToolNames(), []);
	assert.equal(roomToolAllowed('slow_demo', a), false);
	assert.equal(b.toolProgress('slow_demo'), undefined);
	a.registerChannelBridge('room', { hasReceipt: () => true });
	a.registerOwnerTool({ name: 'test', channels: ['room'] });
	b.registerOwnerTool({ name: 'test', channels: ['room'] });
	a.registerSensorProvider({ id: 'test', read: () => 1 });
	a.registerNoticeHook('test', () => true);
	a.close();
	assert.equal(roomToolAllowed('test', a), false);
	assert.equal(roomToolAllowed('test', b), true);
	assert.equal(a.toolProgress('slow_demo'), undefined);
	assert.equal(a.bridge('room'), null);
	assert.deepEqual(await a.readSensors(), []);
	assert.equal(await a.emitNotice('test'), 'muted');
	assert.throws(() => a.registerOwnerTool({ name: 'test' }), /closed/);
});

test('legacy plugin names carry no authority by themselves after an addon unloads', () => {
	const extensions = createExtensionRegistry();
	for (const [name, channel] of [
		['codex_task', 'qq-private'], ['room_climate', 'room'],
		['screen_companion_look', 'desktop-pet'], ['save_quirk', 'dsh'],
		['zhaoyue_draw', 'morning'], ['character_draw', 'morning']
	]) {
		const visible = () => channelToolVisible(channel, name, extensions);
		assert.equal(visible(), false);
		const off = extensions.registerOwnerTool({ name, channels: [channel === 'dsh' ? 'web-owner' : channel] });
		assert.equal(visible(), true);
		off();
		assert.equal(visible(), false);
		assert.equal(roomToolAllowed(name, extensions), false);
	}
});

test('two gateways do not share plugin permissions or provider data', async () => {
	const a = createExtensionRegistry();
	const b = createExtensionRegistry();
	a.registerOwnerTool({ name: 'private_sensor', role: 'climate', channels: ['room'] });
	a.registerSensorProvider({ id: 'private', read: () => ({ temp: 19 }) });
	assert.equal(channelToolVisible('room', 'private_sensor', a), true);
	assert.equal(channelToolVisible('room', 'private_sensor', b), false);
	assert.equal(roomToolAllowed('private_sensor', b), false);
	assert.equal(b.toolForRole('climate'), undefined);
	assert.deepEqual(await b.readSensors(), []);
});

test('capabilities unify interactive surfaces while morning requires its own grant', () => {
	const reg = createExtensionRegistry();
	const name = 'demo_device';
	for (const spec of [
		{}, { channels: [] }, { channels: ['room'] }, { channels: ['web-owner'] }, { capabilities: ['interactive'] },
		{ capabilities: ['interactive'], channels: ['morning'] },
	]) {
		const off = reg.registerOwnerTool({ name, ...spec });
		const tool = reg.ownerTool(name);
		for (const source of ['dsh', 'room', 'desktop-pet', 'qq-private']) {
			assert.ok(extensionAllowed(source, tool));
			assert.ok(channelToolVisible(source, name, reg));
		}
		assert.equal(channelToolVisible('bili-private', name, reg), true);
		for (const source of ['morning', 'bili-private', 'background', 'qq-group', 'unknown'])
			assert.equal(extensionAllowed(source, tool), false);
		off();
	}
	for (const spec of [{ capabilities: ['morning'] }, { channels: ['morning'] }]) {
		const off = reg.registerOwnerTool({ name, ...spec });
		assert.ok(extensionAllowed('morning', reg.ownerTool(name)));
		assert.equal(roomToolAllowed(name, reg), false);
		assert.equal(channelToolVisible('dsh', name, reg), false);
		off();
	}
	for (const spec of [{ channels: ['bili-private'] }, { channels: ['unknown'] }, { capabilities: [] }]) {
		const off = reg.registerOwnerTool({ name, ...spec });
		assert.equal(extensionAllowed('dsh', reg.ownerTool(name)), false);
		off();
	}
	for (const spec of [{ name: 'run_code' }, { name: 'mcp__openterminal__unknown' }, { authorizeDevice: true },
		{ capabilities: ['background'] }, { capabilities: 'interactive' }, { definition: { name: 'unrelated' } }])
		assert.throws(() => reg.registerOwnerTool({ name, ...spec }));
	assert.deepEqual(reg.ownerToolNames(), []);
});

test('desktop hosts prefer explicit config and preserve the legacy environment fallback', t => {
	const old = process.env.FISH_DESKTOP_TERMINAL_HOSTS;
	t.after(() => {
		if (old === undefined) delete process.env.FISH_DESKTOP_TERMINAL_HOSTS;
		else process.env.FISH_DESKTOP_TERMINAL_HOSTS = old;
	});
	process.env.FISH_DESKTOP_TERMINAL_HOSTS = 'old, other, old, bad host';
	assert.deepEqual(desktopTerminalHosts({}), ['old', 'other']);
	assert.deepEqual(desktopTerminalHosts({ desktopPet: { targetHost: 'legacy' } }), ['legacy']);
	assert.deepEqual(desktopTerminalHosts({ desktopPet: { trustedHosts: [], targetHost: 'legacy' } }), []);
	assert.deepEqual(desktopTerminalHosts({ desktopPet: { trustedHosts: ['new'] } }), ['new']);
});

test('工具档位允许旧格式，缺省或未知值收回到记忆权限', () => {
	for (const [sessionAllow, expected] of [[' MASTER ', 'master'], ['All', 'all'], ['any', 'memory'], [undefined, 'memory']])
		assert.equal(sessionAllowMode({ tools: { sessionAllow } }), expected);
	assert.equal(sessionAllowMode(), 'memory');
});
