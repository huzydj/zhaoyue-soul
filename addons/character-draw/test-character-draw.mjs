import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
	existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync,
	symlinkSync, truncateSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ChatGateway } from '@zhaoyue-soul/core/gateway';
import { createExtensionRegistry } from '@zhaoyue-soul/core/sdk';
import { ownerDeliveryFixture, session, scheduleId, scheduledMessage } from '../../packages/soul-core/test/owner-delivery-fixture.mjs';
import { buildBrief, generateImage, readHistory, sendMorning, resolvePaths, resolveSafeRefPath, shanghaiParts } from './draw-engine.mjs';
import { apply } from './index.mjs';

const PNG_1X1 = Buffer.from(
	'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
	'base64',
);

test('morning receipt dates use the instance zone across a DST transition', t => {
	const previous = process.env.ZHAOYUE_TIME_ZONE;
	t.after(() => {
		if (previous === undefined) delete process.env.ZHAOYUE_TIME_ZONE;
		else process.env.ZHAOYUE_TIME_ZONE = previous;
	});
	process.env.ZHAOYUE_TIME_ZONE = 'America/New_York';
	assert.equal(shanghaiParts(Date.parse('2026-03-09T03:59:00Z')).compactDate, '20260308');
	assert.equal(shanghaiParts(Date.parse('2026-03-09T04:00:00Z')).compactDate, '20260309');
	assert.equal(shanghaiParts(Date.parse('2026-03-09T03:59:00Z'), 'UTC').compactDate, '20260309');
});

function makeTempEnv(t) {
	const root = mkdtempSync(join(tmpdir(), 'character-draw-test-'));
	const paths = resolvePaths({ dshHome: root });
	mkdirSync(paths.workspace, { recursive: true });
	mkdirSync(paths.attachmentsDir, { recursive: true });
	t.after(() => rmSync(root, { recursive: true, force: true }));
	return { root, paths };
}

test('draw-engine supports text-only generation when no refImage is configured', async (t) => {
	const { paths } = makeTempEnv(t);
	const prevKey = process.env.OPENAI_IMAGE_API_KEY;
	process.env.OPENAI_IMAGE_API_KEY = 'sk-test-fixture';
	t.after(() => {
		if (prevKey === undefined) delete process.env.OPENAI_IMAGE_API_KEY;
		else process.env.OPENAI_IMAGE_API_KEY = prevKey;
	});

	const seenUrls = [];
	const res = await generateImage({
		prompt: 'a cozy desk with a glowing lamp at dusk',
		mode: 'chat',
		aspect: 'landscape',
		paths,
		fetchImpl: async (url, init) => {
			seenUrls.push(String(url));
			assert.equal(init.method, 'POST');
			return Response.json({ data: [{ b64_json: PNG_1X1.toString('base64') }] });
		},
	});
	assert.deepEqual(seenUrls, ['https://api.openai.com/v1/images/generations']);
	assert.equal(res.usedRefImage, false);
	assert.ok(existsSync(res.absPath));
	assert.match(res.relPath, /^_generated\/character-chat-/);
});

test('draw-engine uses /images/edits when refImage is configured and blocks path traversal in extraRefs', async (t) => {
	const { paths } = makeTempEnv(t);
	const refFile = join(paths.workspace, 'sheet.png');
	writeFileSync(refFile, PNG_1X1);
	writeFileSync(paths.configPath, JSON.stringify({
		characterName: 'XiaoXi',
		refImage: 'sheet.png',
		outputPrefix: 'xiaoxi',
	}));
	const prevKey = process.env.OPENAI_IMAGE_API_KEY;
	process.env.OPENAI_IMAGE_API_KEY = 'sk-test-fixture';
	t.after(() => {
		if (prevKey === undefined) delete process.env.OPENAI_IMAGE_API_KEY;
		else process.env.OPENAI_IMAGE_API_KEY = prevKey;
	});

	const outside = join(paths.dshHome, 'not-a-reference.png');
	writeFileSync(outside, PNG_1X1);
	assert.throws(() => resolveSafeRefPath(outside, paths), /工作区或附件目录/);

	const seenUrls = [];
	const res = await generateImage({
		prompt: 'smiling under cherry blossoms',
		mode: 'morning',
		paths,
		fetchImpl: async (url) => {
			seenUrls.push(String(url));
			return Response.json({ data: [{ b64_json: PNG_1X1.toString('base64') }] });
		},
	});
	assert.deepEqual(seenUrls, ['https://api.openai.com/v1/images/edits']);
	assert.equal(res.usedRefImage, true);
	assert.match(res.relPath, /^_generated\/xiaoxi-morning-/);
});

test('plugin registers configurable toolName, hides from non-master, and reads only structured environment values in brief', async (t) => {
	const { paths } = makeTempEnv(t);
	let tools;
	const hooks = new Map();
	const gateway = Object.assign(Object.create(ChatGateway.prototype), {
		extensions: createExtensionRegistry(),
		isMasterPrivateToolSession: (sid) => sid === 'master-session',
		isDrawTurnAuthorized: (exec, action) => exec?.sessionId === 'master-session' && action === 'brief',
	});
	let observedSignal;
	gateway.registerSensorProvider({ id: 'offline', read() { throw Error('offline'); } });
	gateway.registerSensorProvider({ id: 'stale', read: () => ({ status: 'stale', summary: '过期' }) });
	gateway.registerSensorProvider({ id: 'other', read: () => ({ status: 'ok', summary: '已躺下' }) });
	gateway.registerSensorProvider({
		id: 'room-climate',
		read: () => ({ status: 'ok', summary: '仅面板' }),
		readEnvironment(signal) {
			observedSignal = signal;
			return {
				status: 'ok', summary: '刚回家',
				temperature: { status: 'recent', value: 23.5 },
				humidity: { status: 'recent', value: 48 },
				illuminance: { status: 'recent', value: 0 },
			};
		},
	});
	const ctx = {
		get: (id) => (id === 'fishSoulGateway' ? gateway : null),
		effect: (fn) => fn(),
		on: (ev, fn) => { hooks.set(ev, [...(hooks.get(ev) || []), fn]); },
		tools: { include: source => { tools = source; } },
	};

	apply(ctx, { toolName: 'custom_draw', paths });
	const registered = gateway.extensions.ownerTool('custom_draw');
	assert.equal(registered.role, 'draw');
	assert.equal(registered.allowInMorning, true);
	assert.equal(registered.allowInRoom, true);
	assert.deepEqual(registered.channels, ['qq-private', 'web-owner', 'desktop-pet', 'room', 'morning']);
	const tool = tools.get('custom_draw');
	assert.ok(tool);
	assert.deepEqual(registered.capabilities, ['interactive', 'morning']);
	assert.equal(registered.definition, tool);

	assert.equal(tools.get('custom_draw', { id: 'master-session' }), tool);
	assert.equal(tools.get('custom_draw', { id: 'guest-session' }), undefined);
	assert.deepEqual(tools.getAll({ id: 'guest-session' }), []);

	const denied = await tool.execute({ action: 'brief' }, { sessionId: 'guest-session' });
	assert.match(denied, /只能在已验证的主人私聊/);

	const signal = new AbortController().signal;
	const brief = await tool.execute({ action: 'brief' }, { sessionId: 'master-session', signal });
	assert.equal(observedSignal, signal);
	assert.doesNotMatch(brief, /过期|offline|已躺下|仅面板|刚回家/);
	assert.match(brief, /室内参考 23\.5°C，湿度 48%，光照 0 lx/);
	assert.match(brief, /暂无记录/);
	assert.match(await tool.execute({ action: 'send_morning' }, { sessionId: 'master-session' }), /仅限主人定时任务/);

	const plainBrief = await buildBrief({ paths });
	assert.match(plainBrief, /当前时间/);
	const humidityBrief = await buildBrief({ paths, readClimate: () => ({
		temperature: { status: 'recent', value: '错误' }, humidity: { status: 'recent', value: 65 },
		illuminance: { status: 'stale', value: 30 }, summary: '已睡着',
	}) });
	assert.match(humidityBrief, /室内参考 湿度 65%/);
	assert.doesNotMatch(humidityBrief, /错误|光照|已睡着/);
	assert.doesNotMatch(await buildBrief({ paths, readClimate: () => ({ summary: '已睡着' }) }), /已睡着/);
});

function mountMorning(t, { qqSendPath, runQqSend, drawConfig } = {}) {
	const { root, paths } = makeTempEnv(t);
	mkdirSync(paths.generatedDir, { recursive: true });
	const image = join(paths.generatedDir, 'dawn.png');
	writeFileSync(image, PNG_1X1);
	const exec = { agent: { id: 'original-session' }, signal: new AbortController().signal };
	const calls = [];
	let tool, registration;
	const gateway = {
		registerOwnerTool(spec) { registration = spec; },
		isDrawTurnAuthorized: (turn, action) => turn === exec && action === 'send_morning',
		masterQq: () => '100000001',
		sendMorningImage: async (turn, payload) => {
			calls.push({ turn, payload });
			return '-12345';
		},
	};
	const ctx = {
		get: id => id === 'fishSoulGateway' ? gateway : null,
		effect: fn => fn(), on() {},
		tools: { include: source => { [tool] = source.getAll(); } },
	};
	apply(ctx, {
		paths: { ...paths, qqSendPath }, drawConfig,
		deps: { now: () => Date.parse('2026-02-03T08:00:00+08:00'), runQqSend },
	});
	const send = (file = image, turn = exec) => tool.execute({
		action: 'send_morning', image: file, caption: '  早上好  ',
	}, turn);
	return {
		root, paths, exec, calls, send, image, registration, gateway,
		receipts: join(root, 'fish-soul', 'morning-receipts'),
	};
}

test('早安排程 ID 按当前绘图配置热读，其他预设覆盖不会丢掉排程', t => {
	const { registration, paths } = mountMorning(t, { drawConfig: { morning: { quality: 'high' } } });
	assert.equal(registration.role, 'draw');
	assert.equal(registration.morningScheduleId(), undefined);
	for (const id of ['schedule-11111111-1111-1111-1111-111111111111', 'schedule-22222222-2222-2222-2222-222222222222']) {
		writeFileSync(paths.configPath, JSON.stringify({ morning: { scheduleId: id } }));
		assert.equal(registration.morningScheduleId(), id);
	}
	writeFileSync(paths.configPath, '{');
	assert.equal(registration.morningScheduleId(), undefined);
});

test('单有早安排程和会话，没有经网关分发的绘图调用不能发送', async t => {
	const { gw, config, agent, claim, rebind } = ownerDeliveryFixture(t);
	config.tools = { sessionAllow: 'master' };
	const { paths } = makeTempEnv(t);
	mkdirSync(paths.generatedDir, { recursive: true });
	writeFileSync(join(paths.generatedDir, 'dawn.png'), PNG_1X1);
	writeFileSync(paths.configPath, JSON.stringify({ morning: { scheduleId } }));
	let tool;
	apply({
		get: id => id === 'fishSoulGateway' ? gw : null,
		effect: fn => fn(), on() {},
		tools: { include: source => { [tool] = source.getAll(); } },
	}, { paths });
	const scheduledAt = new Date(Date.now() - 200).toISOString();
	const prompt = '绘制早安图';
	const msg = scheduledMessage(prompt, scheduledAt);
	const task = {
		status: 'active', sessionId: session, record: { kind: 'daily', id: scheduleId, prompt },
		lastDelivery: { scheduledAt, deliveredAt: new Date().toISOString(), messageId: msg.id },
	};
	gw.ctx.schedule = { getDomain: async () => ({ table: () => ({ get: () => task }) }) };
	const sent = [];
	gw.channel.send = async (id, segs) => { sent.push({ id, segs }); return '7654'; };
	const send = () => tool.execute({ action: 'send_morning', image: '_generated/dawn.png', caption: '早安' }, { agent });
	Object.assign(claim, { sourceKind: 'schedule', toolOrigin: 'morning' });
	assert.match(await send(), /仅限主人定时任务/);
	claim.morning = await gw.morningReceipt(session, msg);
	assert.ok(claim.morning);
	assert.match(await send(), /仅限主人定时任务/);
	rebind();
	assert.match(await send(), /仅限主人定时任务/);
	assert.deepEqual(sent, []);
});

test('默认交给当前网关，发送与回执哈希使用同一份图片，成功只记一次画史', async t => {
	const { image, paths, exec, gateway, calls, send, receipts } = mountMorning(t);
	assert.equal(paths.qqSendPath, undefined);
	assert.match(await send(image, { ...exec }), /仅限主人定时任务/);
	assert.equal(calls.length, 0);
	const native = gateway.sendMorningImage;
	gateway.sendMorningImage = async (...args) => {
		writeFileSync(image, 'replaced');
		return native(...args);
	};
	const result = await send('_generated/dawn.png');
	assert.match(result, /已发送 message_id=-12345/);
	assert.equal(calls.length, 1);
	assert.equal(calls[0].turn, exec);
	assert.deepEqual(calls[0].payload, {
		owner: '100000001', sessionId: 'original-session', caption: '早上好', bytes: PNG_1X1,
	});
	const digest = createHash('sha256').update(PNG_1X1).digest('hex');
	const [receipt] = readdirSync(receipts);
	assert.ok(receipt.endsWith('-' + digest + '.json'));
	const saved = JSON.parse(readFileSync(join(receipts, receipt), 'utf8'));
	assert.equal(saved.status, 'sent');
	assert.equal(saved.at, '2026-02-03T00:00:00.000Z');
	assert.equal(saved.messageId, '-12345');
	const duplicate = join(paths.generatedDir, 'another.png');
	writeFileSync(duplicate, PNG_1X1);
	assert.match(await send(duplicate), /禁止重复推送/);
	assert.equal(calls.length, 1);
	assert.equal(JSON.parse(readFileSync(paths.historyPath, 'utf8')).messageId, '-12345');
});

test('网关确认未发时释放回执，超时或回执无效时保留待核对记录', async t => {
	for (const ambiguous of ['timeout', 'invalid-id']) {
		const { gateway, paths, send, receipts } = mountMorning(t);
		let calls = 0;
		gateway.sendMorningImage = async () => {
			if (++calls === 1) throw Object.assign(new Error('未发'), { unsent: true });
			if (ambiguous === 'timeout') throw new Error('模糊超时');
			return '0';
		};
		assert.match(await send(), /未发/);
		assert.deepEqual(readdirSync(receipts), []);
		assert.match(await send(), ambiguous === 'timeout' ? /模糊超时/ : /缺少有效的 QQ 成功回执/);
		assert.match(await send(), /禁止重复推送/);
		assert.equal(calls, 2);
		assert.equal(existsSync(paths.historyPath), false);
		assert.equal(JSON.parse(readFileSync(join(receipts, readdirSync(receipts)[0]), 'utf8')).status, 'pending');
	}
});

test('拒绝越界、伪装格式和过大图片，不调用发送端或占用回执', async t => {
	const { paths, image, calls, send, receipts } = mountMorning(t);
	const outside = join(paths.workspace, 'outside.png');
	writeFileSync(outside, PNG_1X1);
	const link = join(paths.generatedDir, 'escape.png');
	symlinkSync(outside, link);
	assert.match(await send(link), /仅允许发送/);
	const fake = join(paths.generatedDir, 'fake.jpg');
	writeFileSync(fake, PNG_1X1);
	assert.match(await send(fake), /文件头与格式不符/);
	writeFileSync(image, 'not a picture');
	assert.match(await send(), /文件头与格式不符/);
	truncateSync(image, 10 * 1024 * 1024 + 1);
	assert.match(await send(), /10 MiB/);
	assert.equal(calls.length, 0);
	assert.equal(existsSync(receipts), false);
});

test('显式发送脚本与注入函数优先于网关，脚本缺失也不会切换发送端', async t => {
	const { root } = makeTempEnv(t);
	const script = join(root, 'sender.mjs');
	const explicit = mountMorning(t, { qqSendPath: script });
	assert.match(await explicit.send(), /显式指定可用/);
	writeFileSync(script, `
		import assert from 'node:assert/strict';
		import { writeSync } from 'node:fs';
		import { join } from 'node:path';
		assert.equal(process.env.QQ_TARGET, '100000001');
		assert.equal(process.env.FISH_QQ_EXPECTED_SESSION, 'original-session');
		assert.equal(process.argv[2], '早上好');
		assert.equal(process.argv[3], join(process.env.DSH_HOME, 'fish-soul', 'workspace', '_generated', 'dawn.png'));
		writeSync(1, '已发送 message_id=1234');
	`);
	assert.match(await explicit.send(), /已发送 message_id=1234/);
	assert.equal(explicit.calls.length, 0);
	const injected = mountMorning(t, {
		qqSendPath: script,
		runQqSend: async (path, caption, file, options) => {
			assert.equal(path, script);
			assert.equal(caption, '早上好');
			assert.equal(file, injected.image);
			assert.equal(options.signal, injected.exec.signal);
			assert.deepEqual(options.bytes, PNG_1X1);
			return '已发送 message_id=5678';
		},
	});
	assert.match(await injected.send(), /已发送 message_id=5678/);
	assert.equal(injected.calls.length, 0);
});

function sceneFixture(t) {
	const { paths } = makeTempEnv(t);
	for (const key of ['OPENAI_IMAGE_API_KEY', 'SEEDREAM_API_KEY']) {
		const prev = process.env[key];
		process.env[key] = 'fixture';
		t.after(() => { if (prev === undefined) delete process.env[key]; else process.env[key] = prev; });
	}
	writeFileSync(join(paths.workspace, 'sheet.png'), PNG_1X1);
	writeFileSync(paths.configPath, JSON.stringify({
		refImage: 'sheet.png', requireRefImage: true, characterFeatures: 'Keep the blue hat.',
		defaultScene: 'daily',
		engines: { flare: 'fast', sunburst25: 'comic-model', sunburst: 'precise', seedream: 'backup' },
		chat: { quality: 'high' },
		scenes: {
			comic: { engine: 'sunburst25', quality: 'high', complexity: null },
			design: { engine: 'sunburst', resolution: '4k', quality: 'max', complexity: 'high' },
		},
	}));
	const calls = [];
	const fetchImpl = async (url, init) => {
		calls.push(init.body);
		return Response.json({ data: [{ b64_json: PNG_1X1.toString('base64') }] });
	};
	const draw = opts => generateImage({ paths, prompt: 'reading a book', fetchImpl, ...opts });
	return { paths, calls, draw, fetchImpl };
}

test('场景默认画幅、布局、角色锁定和预览均不触发生图与画史', async t => {
	const { paths, calls, draw } = sceneFixture(t);
	for (const [scene, size, layout] of [
		['daily', '1024x1536', /candid/], ['morning', '1024x1536', /morning/],
		['cinematic', '1536x1024', /35mm/], ['sketchbook', '1024x1280', /sketchbook/],
		['comic', '1024x1536', /four panels/], ['sticker', '1024x1024', /die-cut/],
		['design', '3840x2160', /front and back/], ['wallpaper', '2160x3840', /Wallpaper/],
	]) {
		const r = await draw({ scene, dryRun: true });
		assert.equal(r.size, size);
		assert.match(r.fullPrompt, layout);
		assert.match(r.fullPrompt, /blue hat/);
		assert.match(r.fullPrompt, /No text/);
	}
	assert.equal((await draw({ scene: 'cinematic', aspect: 'portrait', dryRun: true })).size, '1024x1536');
	await assert.rejects(draw({ scene: 'missing' }), /未知绘图场景/);
	assert.equal(calls.length, 0);
	assert.equal(existsSync(paths.historyPath), false);
});

test('明确沿用服装时不强制换装，简报里的旧款不会自动混入下一张绘图表单', async t => {
	const { paths, calls, draw } = sceneFixture(t);
	await draw({ outfit: '上次设计', tags: { outfit_style: '上次配色' } });
	assert.match(await buildBrief({ paths }), /上次配色/);
	const outfit = '沿用第二张参考的设计，只调整轮廓';
	const options = { scene: 'daily', outfit, extraRefs: [{ buffer: PNG_1X1 }] };
	const preview = await draw({ ...options, dryRun: true });
	await draw(options);
	assert.equal(calls.length, 2);
	const form = calls[1];
	assert.equal(form.getAll('image[]').length, 2);
	assert.equal(form.get('prompt'), preview.fullPrompt);
	assert.ok(preview.fullPrompt.includes(outfit));
	assert.doesNotMatch(preview.fullPrompt, /Replace the outfit completely|上次设计|上次配色/);
	assert.equal(readHistory(paths.historyPath).at(-1).tags.outfit_style, outfit);
});

test('实际表单按场景切换模型，保留身份主图和额外参考顺序，漫画无复杂度或单幅禁令', async t => {
	const { paths, calls, draw } = sceneFixture(t);
	writeFileSync(join(paths.workspace, 'extra.png'), Buffer.from([255, 216, 255, 224]));
	await draw({ scene: 'comic', outfit: 'blue coat', text: '起床\n开门\n吃饭\n晚安', extraRefs: ['extra.png'] });
	const form = calls[0];
	assert.equal(form.get('model'), 'comic-model');
	assert.equal(form.get('quality'), 'high');
	assert.equal(form.has('complexity'), false);
	assert.deepEqual(form.getAll('image[]').map(i => [i.name, i.type]), [['sheet.png','image/png'], ['extra.jpg','image/jpeg']]);
	assert.match(form.get('prompt'), /additional references.*\n.*blue coat/);
	assert.match(form.get('prompt'), /Simplified Chinese.*"起床".*"晚安"/);
	assert.doesNotMatch(form.get('prompt'), /No text|split panels|无文字/);
	await draw({ scene: 'design' });
	assert.equal(calls[1].get('model'), 'precise');
	assert.equal(calls[1].get('complexity'), 'high');
	assert.equal(calls[1].get('quality'), 'max');
	await draw({ scene: 'daily' });
	assert.equal(calls[2].get('model'), 'fast');
	assert.equal(calls[2].get('complexity'), 'medium');
});

test('日常生成仅落简要画史，七次避重，早安按确认收据去重', async t => {
	const { paths, draw } = sceneFixture(t);
	for (let i = 0; i < 8; i++) await draw({ tags: { pose: 'pose-' + i }, text: '不写入画史' });
	const brief = await buildBrief({ paths });
	assert.doesNotMatch(brief, /pose-0/);
	assert.match(brief, /已生成.*pose-7/);
	assert.doesNotMatch(readFileSync(paths.historyPath, 'utf8'), /不写入画史|reading a book|blue hat|sheet.png/);
	await draw({ mode: 'morning' });
	assert.equal(readHistory(paths.historyPath, 0).length, 8);
	const r = await draw({ scene: 'sticker', outfit: '蓝衫', tags: { pose: '回头' } });
	assert.equal(r.historySaved, true);
	await sendMorning({ paths, image: r.absPath, caption: '早安', runQqSend: async () => '已发送 message_id=123' });
	const rows = readHistory(paths.historyPath, 0);
	assert.equal(rows.length, 9);
	assert.equal(rows.at(-1).status, 'sent');
	assert.equal(rows.at(-1).tags.pose, '回头');
	assert.match(await buildBrief({ paths }), /早安已发送.*蓝衫/);
});

test('服设简报以最近七幅为准，按新到旧去重，优先尊重指定、参考和连续剧情', async t => {
	const { paths } = makeTempEnv(t);
	const rows = [
		{ outfit: '已过期' },
		{ outfit: '旧版短标签', tags: { pose: '侧身' } },
		{ tags: { outfit_style: 'Blue Coat' } },
		{ status: 'sent', relPath: 'one', tags: { lighting: '晨光' } },
		{ status: 'generated', relPath: 'one', tags: { outfit_style: '银色系' } },
		{ status: 'generated', relPath: 'two', tags: { outfit_style: '待修正' } },
		{ status: 'sent', relPath: 'two', tags: { outfit_style: '确认款' } },
		{ outfit: '  blue  coat ' },
		{ tags: { pose: '回头' } },
		{ tags: { outfit_style: '银色系' } },
		{ status: 'failed', outfit: '失败款' },
	];
	writeFileSync(paths.historyPath, rows.map(r => JSON.stringify(r)).join('\n'));
	const brief = await buildBrief({ paths, readClimate: () => ({ temperature: { status: 'recent', value: 20 } }) });
	assert.equal(brief.match(/^- .* \| /gm).length, 7);
	assert.match(brief, /近期服装.*银色系、blue coat、确认款、旧版短标签$/m);
	assert.doesNotMatch(brief, /已过期|待修正|失败款/);
	assert.match(brief, /指定.*服装参考.*复刻.*优先.*剧情/);
	assert.match(brief, /场景.*已知天气.*心情/);
	assert.match(brief, /室内参考 20°C.*室外天气/);
});

test('旧画史的动作、默认值、提示词和异常字段不冒充服装或指令', async t => {
	const { paths } = makeTempEnv(t);
	const rows = [
		{ outfit: '【精致日常】回头', tags: { pose: '回头' } },
		{ outfit: '向窗外挥手', tags: { pose: '向窗外挥手' } },
		{ outfit: '历史描述', prompt: '历史描述很长', caption: '历史配文' },
		{ outfit: '日常服装', tags: { outfit_style: '未记录' } },
		{ tags: { outfit_style: '异常'.repeat(40), category: '旧记录\n异常', pose: '正常动作' } },
		{ date: '异常', tags: { outfit_style: 'C:\\异常\\test.png', mood: '/tmp/异常' } },
		{ outfit: '未记录', tags: { camera: { bad: true }, gaze: '异常.png' } },
	];
	writeFileSync(paths.historyPath, rows.map(r => JSON.stringify(r)).join('\n'));
	const brief = await buildBrief({ paths });
	assert.match(brief, /正常动作/);
	assert.doesNotMatch(brief, /近期服装|服装:|日常服装|历史描述|历史配文|异常|object Object|站姿|浅笑/);
});

test('画史暂不可读也可自主设计，不泄露本地路径', async t => {
	const { paths } = makeTempEnv(t);
	mkdirSync(paths.historyPath);
	const brief = await buildBrief({ paths });
	assert.match(brief, /自由设计/);
	assert.match(brief, /画史.*暂不可用/);
	assert.ok(!brief.includes(paths.historyPath));
});

test('服设建议只进简报，生成只用本次要求，未标服装的早安不再复制提示词', async t => {
	const { paths, calls, draw } = sceneFixture(t);
	assert.match(await buildBrief({ paths }), /自由设计/);
	await draw({ outfit: '上一套的完整描述', tags: { outfit_style: '上一套短标签' } });
	await draw({ outfit: '下一套' });
	assert.match(await buildBrief({ paths }), /近期服装.*下一套、上一套短标签/);
	const result = await draw({ mode: 'morning', outfit: '主人指定款' });
	assert.match(calls.at(-1).get('prompt'), /主人指定款/);
	assert.doesNotMatch(calls.at(-1).get('prompt'), /上一套|下一套|近期服装|避重/);
	const { entry } = await sendMorning({ paths, image: result.absPath, caption: '早安', prompt: '只是一段画面的描述',
		runQqSend: async () => '已发送 message_id=123' });
	assert.equal(entry.outfit, '');
	assert.doesNotMatch(await buildBrief({ paths }), /只是一段画面的描述/);
});

test('失败、授权撤回、取消、无效成图不记画史，画史失败不重画', async t => {
	const { paths, calls, draw } = sceneFixture(t);
	await assert.rejects(draw({ authorized: () => false }), /授权/);
	await assert.rejects(draw({ signal: AbortSignal.abort() }), /abort/i);
	await assert.rejects(draw({ engine: 'flare', fetchImpl: async () => new Response('', { status: 500 }) }), /失败/);
	await assert.rejects(draw({ fetchImpl: async () => Response.json({ data: [{ b64_json: 'YWJj' }] }) }), /文件头/);
	assert.equal(existsSync(paths.historyPath), false);
	mkdirSync(paths.historyPath, { recursive: true });
	const ok = await draw({});
	assert.equal(calls.length, 1);
	assert.equal(ok.historySaved, false);
	assert.ok(existsSync(ok.absPath));
});

test('仅覆盖场景画风时保留引擎、画幅和显式关闭的备用，失败不再转交参考图', async t => {
	const { paths, draw } = sceneFixture(t);
	writeFileSync(paths.configPath, JSON.stringify({
		refImage: 'sheet.png', engines: { sunburst: 'file-model' },
		scenes: { daily: { engine: 'sunburst', aspect: 'landscape', fallback: 'none' } },
	}));
	const calls = [];
	await assert.rejects(draw({
		scene: 'daily',
		configOverrides: { engines: { flare: 'override' }, scenes: { daily: { style: 'pencil style' } } },
		fetchImpl: async (_, init) => {
			calls.push(init.body);
			return new Response('', { status: 503 });
		},
	}), /503/);
	assert.equal(calls.length, 1);
	assert.equal(calls[0].get('model'), 'file-model');
	assert.equal(calls[0].get('size'), '1536x1024');
	assert.equal(calls[0].getAll('image[]').length, 1);
	assert.match(calls[0].get('prompt'), /pencil style/);
	assert.equal(existsSync(paths.historyPath), false);
});

for (const mode of ['chat', 'morning', 'wallpaper']) {
	test('局部覆盖画质仍沿用主模型和关闭回退的设置 ' + mode, async t => {
		const { paths, draw } = sceneFixture(t);
		const engine = mode === 'chat' ? 'sunburst' : 'flare';
		writeFileSync(paths.configPath, JSON.stringify({
			engines: { [engine]: 'custom' }, [mode]: { engine, fallback: 'none' },
		}));
		const attempts = [];
		await assert.rejects(draw({
			mode, configOverrides: { [mode]: { quality: 'high' } },
			fetchImpl: async (_, init) => {
				const { model, quality } = JSON.parse(init.body);
				attempts.push([model, quality]);
				return new Response('', { status: 503 });
			},
		}), /503/);
		assert.deepEqual(attempts, [['custom', 'high']]);
	});
}

test('留空的备用模型不妨碍主模型，主模型失败也不改用默认模型', async t => {
	const { draw, calls } = sceneFixture(t);
	const configOverrides = { engines: { seedream: '  ' } };
	assert.equal((await draw({ configOverrides, dryRun: true })).model, 'fast');
	assert.equal((await draw({ configOverrides })).model, 'fast');
	assert.equal(calls.length, 1);
	const failed = t.mock.fn(async () => new Response('', { status: 503 }));
	await assert.rejects(draw({ configOverrides, fetchImpl: failed }), /503.*seedream/);
	assert.equal(failed.mock.callCount(), 1);
});

test('无效的主模型或显式引擎不使用默认设置或备用服务', async t => {
	const { draw, calls } = sceneFixture(t);
	for (const options of [
		{ engine: 'unknown' },
		{ engine: 'sunburst', configOverrides: { engines: { sunburst: '' } } },
		{ configOverrides: { chat: { engine: 'unknown' } } },
		{ configOverrides: { engines: { flare: '' } } },
	]) await assert.rejects(draw(options), /未配置绘图引擎/);
	assert.equal(calls.length, 0);
	const failed = t.mock.fn(async () => new Response('', { status: 503 }));
	await assert.rejects(draw({ engine: 'sunburst', fetchImpl: failed }), /503/);
	assert.equal(failed.mock.callCount(), 1);
});

test('拒绝仅有文件头或损坏的图片，三种完整格式落盘保持原字节', async t => {
	const { paths, draw } = sceneFixture(t);
	const { loadSharp } = await import('../../packages/soul-core/lib/imageconv.js');
	const sharp = await loadSharp();
	const samples = [
		['.png', PNG_1X1],
		['.jpg', await sharp(PNG_1X1).jpeg().toBuffer()],
		['.webp', await sharp(PNG_1X1).webp().toBuffer()],
	];
	const request = async bytes => {
		const fetchImpl = t.mock.fn(async () => Response.json({ data: [{ b64_json: bytes.toString('base64') }] }));
		try { return await draw({ fetchImpl }); }
		finally { assert.equal(fetchImpl.mock.callCount(), 1); }
	};
	const damaged = Buffer.from(PNG_1X1);
	damaged[45] ^= 0xff; // Corrupt pixels while retaining the format header and end marker.
	for (const bytes of [PNG_1X1.subarray(0, 8), damaged, PNG_1X1.subarray(0, -1),
		...samples.map(([, image]) => image.subarray(0, -18))]) {
		await assert.rejects(request(bytes), /图片/);
	}
	assert.equal(existsSync(paths.historyPath), false);
	assert.deepEqual(existsSync(paths.generatedDir) ? readdirSync(paths.generatedDir) : [], []);
	for (const [ext, bytes] of samples) {
		const { absPath } = await request(bytes);
		assert.ok(absPath.endsWith(ext));
		assert.deepEqual(readFileSync(absPath), bytes);
	}
	assert.equal(readHistory(paths.historyPath).length, 3);
});

test('主模型失败改用备用，画史按实际生成引擎记录一次', async t => {
	const { paths, draw } = sceneFixture(t);
	const models = [];
	const r = await draw({ scene: 'comic', fetchImpl: async (url, init) => {
		if (init.body instanceof FormData) {
			models.push(init.body.get('model'));
			return new Response('', { status: 503 });
		}
		const body = JSON.parse(init.body);
		models.push(body.model);
		assert.equal(body.watermark, false);
		assert.match(body.image[0], /^data:image\/png/);
		return Response.json({ data: [{ b64_json: PNG_1X1.toString('base64') }] });
	} });
	assert.deepEqual(models, ['comic-model', 'backup']);
	assert.equal(r.engine, 'seedream');
	assert.deepEqual(readHistory(paths.historyPath).map(x => x.engine), ['seedream']);
});

test('工具实调用支持换装与手账，变更场景配置无须重注册，拒绝访客', async t => {
	const { paths, calls, fetchImpl } = sceneFixture(t);
	let tool;
	const exec = { sessionId: 'owner', signal: new AbortController().signal };
	const gateway = {
		registerOwnerTool() {}, isDrawTurnAuthorized: ctx => ctx === exec,
		isMasterPrivateToolSession: id => id === 'owner',
	};
	apply({ get: () => gateway, effect: f => f(), on() {},
		tools: { include: tools => { [tool] = tools.getAll(); } },
	}, { paths, deps: { fetch: fetchImpl } });
	const args = { action: 'draw', scene: 'sketchbook', prompt: 'window', outfit: '蓝衫', text: '今天也要开心' };
	assert.match(await tool.execute(args, { sessionId: 'guest' }), /只能/);
	assert.equal(calls.length, 0);
	assert.match(await tool.execute(args, exec), /已生成图片/);
	assert.equal(calls[0].get('size'), '1024x1280');
	assert.match(calls[0].get('prompt'), /蓝衫[\s\S]*handwritten[\s\S]*"今天也要开心"/);
	const cfg = JSON.parse(readFileSync(paths.configPath, 'utf8'));
	cfg.scenes.sketchbook = { engine: 'sunburst25', aspect: 'square' };
	writeFileSync(paths.configPath, JSON.stringify(cfg));
	assert.match(await tool.execute(args, exec), /已生成图片/);
	assert.equal(calls[1].get('model'), 'comic-model');
	assert.equal(calls[1].has('complexity'), false);
	assert.equal(calls[1].get('size'), '1024x1024');
	assert.equal(readHistory(paths.historyPath).length, 2);
});

test('一句日常创意即可，场景默认镜头可被私有风格替代', async t => {
	const { draw, calls } = sceneFixture(t);
	await draw({ prompt: '窝在沙发上等你' });
	assert.equal(calls.length, 1);
	assert.match(calls[0].get('prompt'), /50mm[\s\S]*窝在沙发上等你/);
	const r = await draw({ dryRun: true, configOverrides: { scenes: { daily: { style: '俯拍，黑白钢笔画' } } } });
	assert.match(r.fullPrompt, /俯拍，黑白钢笔画/);
	assert.doesNotMatch(r.fullPrompt, /50mm/);
});

test('四行动作和台词按格绑定，单句创意保持原文，无字不补台词', async t => {
	const { draw } = sceneFixture(t);
	for (const scene of ['comic', 'sticker']) {
		const r = await draw({ scene, prompt: '开门\n进屋\n挥手\n关门', text: '一\n二\n三\n四', dryRun: true });
		assert.match(r.fullPrompt, /top left: 开门 — "一"\ntop right: 进屋 — "二"\nbottom left: 挥手 — "三"\nbottom right: 关门 — "四"/);
		assert.equal(r.fullPrompt.split('"一"').length, 2);
		const silent = await draw({ scene, prompt: '偷吃蛋糕被抓包', dryRun: true });
		assert.match(silent.fullPrompt, /偷吃蛋糕被抓包\nNo text or watermark/);
		assert.doesNotMatch(silent.fullPrompt, /Simplified Chinese/);
	}
});

function mountOwnerDrawing(t) {
	const { paths, fetchImpl } = sceneFixture(t);
	const { gw, db, config, agent, rebind, access, claim } = ownerDeliveryFixture(t);
	// This fixture supplies a tool claim only, like a synchronous host without
	// a QQ inbox. test-draw-jobs exercises the full deferred dispatch path.
	gw.captureDrawTurn = undefined;
	config.tools = { sessionAllow: 'master' };
	db.prepare('UPDATE chat_session SET workspace_path=?').run(paths.workspace);
	gw.bound.set(session, db.prepare('SELECT * FROM chat_session').get());
	gw.channel.send = async () => '734';
	const control = new AbortController();
	let guard, dispatch, step = 0;
	// Simulate DSH's registry and event loop, retaining the gateway's claim,
	// declaration, guard, dispatch and cancellation checks.
	access.install({
		on(name, fn) { if (name === 'tools/execute') dispatch = fn; },
		effect: fn => fn(), tools: { guard(fn) { guard = fn; } },
	});
	function mount(fetch = fetchImpl) {
		let tool;
		const stops = [];
		apply({
			get: id => id === 'fishSoulGateway' ? gw : null,
			effect: fn => { const stop = fn(); if (typeof stop === 'function') stops.push(stop); },
			on() {}, tools: { include: source => { [tool] = source.getAll(); } },
		}, { paths, deps: { fetch } });
		const unload = () => { for (const stop of stops.splice(0)) stop(); };
		t.after(unload);
		agent.ctx = { tools: { getAll: () => [tool], getRegistration: name => name === tool.name ? tool : undefined } };
		async function invoke(args) {
			const { channelTools } = access;
			const at = { turn: claim.turn, step: ++step };
			const exec = { agent, signal: control.signal, name: tool.name, callId: 'drawing-' + step, arguments: args };
			channelTools.request({ ...at, agent, signal: exec.signal });
			channelTools.event(session, { type:'tool/call', data:{ ...at, name:exec.name, callId:exec.callId } });
			assert.equal(guard(exec), undefined);
			try { return await dispatch(exec, () => tool.execute(args, exec)); }
			finally { channelTools.event(session, { type:'step/end', data: at }); }
		}
		return { invoke, unload };
	}
	return { paths, mount, gw, db, rebind, control };
}

for (const restart of [false, true]) {
	test('日常图确认早安回执仅修正非空标签，重新加载插件=' + restart, async t => {
		const { paths, mount } = mountOwnerDrawing(t);
		const first = mount();
		const tags = { pose: '回头', camera: '近景', lighting: '暖色', gaze: '看镜头', mood: '开心' };
		assert.match(await first.invoke({ action: 'draw', scene: 'cinematic', outfit: '红衫', prompt: '看书', tags }), /已生成图片/);
		const image = '_generated/' + readdirSync(paths.generatedDir)[0];
		if (restart) first.unload();
		const { invoke } = restart ? mount() : first;
		assert.match(await invoke({ action: 'send_morning', image, caption: '早安',
			tags: { pose: '侧身', camera: '  ', mood: '未记录', outfit_style: '' } }), /已发送 message_id=734/);
		const rows = readHistory(paths.historyPath);
		assert.equal(rows.length, 1);
		assert.equal(rows[0].status, 'sent');
		assert.equal(rows[0].scene, 'cinematic');
		assert.equal(rows[0].aspect, 'landscape');
		assert.equal(rows[0].engine, 'flare');
		assert.deepEqual(rows[0].tags, { ...tags, pose: '侧身', category: '氛围插画', outfit_style: '红衫' });
	});
}

test('确认早安时可明确修正题材和衣着，读取旧回执不套用默认值', async t => {
	const { paths, draw } = sceneFixture(t);
	const { absPath, relPath } = await draw({ scene: 'cinematic', outfit: '红衫', tags: { lighting: '逆光' } });
	const preview = readFileSync(paths.historyPath, 'utf8');
	const old = { status: 'sent', relPath, aspect: 'portrait', engine: 'sunburst', outfit: '【精致日常】回头',
		tags: { category: '精致日常', pose: '回头', camera: '未记录', lighting: '未记录', outfit_style: '' } };
	writeFileSync(paths.historyPath, preview + JSON.stringify(old) + '\n');
	const [merged] = readHistory(paths.historyPath);
	assert.equal(merged.aspect, 'landscape');
	assert.equal(merged.tags.category, '氛围插画');
	assert.equal(merged.tags.outfit_style, '红衫');
	assert.equal(merged.tags.pose, '回头');
	writeFileSync(paths.historyPath, preview);
	await sendMorning({ paths, image: absPath, caption: '早安', tags: { category: '精致日常', outfit_style: '红色风衣' },
		runQqSend: async () => '已发送 message_id=763' });
	const [confirmed] = readHistory(paths.historyPath);
	assert.equal(confirmed.tags.category, '精致日常');
	assert.equal(confirmed.tags.outfit_style, '红色风衣');
	assert.equal(confirmed.tags.lighting, '逆光');
});

function stickerSheet(sharp) {
	// 两列的行间留白错开，直接从中线切会裁掉图案。
	return sharp({ create: { width: 400, height: 400, channels: 3, background: 'white' } })
		.composite(['red', 'green', 'blue', 'black'].map((background, i) => ({
			input: { create: { width: 140, height: [130, 210, 210, 130][i], channels: 3, background } },
			left: i % 2 ? 231 : 19, top: [20, 20, 170, 250][i],
		}))).png().toBuffer();
}

for (const change of ['abort', 'rebind']) {
	test('贴纸裁切中失效只保留合集，不入库或记史 ' + change, async t => {
		const { StickerBox } = await import('../../packages/soul-core/lib/stickers.js');
		const { loadSharp } = await import('../../packages/soul-core/lib/imageconv.js');
		const { paths, mount, gw, db, rebind, control } = mountOwnerDrawing(t);
		const bytes = await stickerSheet(await loadSharp());
		const { invoke } = mount(async () => Response.json({ data: [{ b64_json: bytes.toString('base64') }] }));
		gw.stickers = new StickerBox({ db });
		const save = gw.stickers.importSheet.bind(gw.stickers);
		gw.stickers.importSheet = opts => {
			const pending = save(opts);
			if (change === 'abort') control.abort();
			else rebind();
			return pending;
		};
		assert.doesNotMatch(await invoke({ action: 'draw', scene: 'sticker', prompt: '画贴纸' }), /已生成图片/);
		const files = readdirSync(paths.generatedDir);
		assert.equal(files.length, 1);
		assert.deepEqual(readFileSync(join(paths.generatedDir, files[0])), bytes);
		assert.equal(gw.stickers.collected().length, 0);
		assert.equal(existsSync(paths.historyPath), false);
	});
}

test('贴纸从工具自动分割入现有表情库，独立召回、去重、取消、关闭和失败保留原图', async t => {
	const { StickerBox } = await import('../../packages/soul-core/lib/stickers.js');
	const { loadSharp } = await import('../../packages/soul-core/lib/imageconv.js');
	const { stickerLabels } = await import('./scenes.mjs');
	const sharp = await loadSharp();
	const { paths } = sceneFixture(t);
	const { db } = ownerDeliveryFixture(t);
	const stickers = new StickerBox({ db });
	const workspacePath = paths.workspace;
	const exec = { sessionId: session, signal: new AbortController().signal };
	const gateway = { stickers, registerOwnerTool() {}, chatForSession: () => ({ workspace_path: workspacePath }),
		isDrawTurnAuthorized: ctx => ctx === exec, isMasterPrivateToolSession: id => id === session };
	const sheet = await stickerSheet(sharp);
	let tool, bytes = sheet, calls = 0;
	apply({ get: () => gateway, effect: f => f(), on() {},
		tools: { include: tools => { [tool] = tools.getAll(); } },
	}, { paths, deps: { fetch: async () => {
		calls++;
		return Response.json({ data: [{ b64_json: bytes.toString('base64') }] });
	} } });
	const args = { action: 'draw', scene: 'sticker', prompt: '举手\n垂耳\n叉腰\n抱枕', text: '好耶！\n呜呜\n哼！\n晚安' };
	const items = stickerLabels(args.prompt, args.text);
	assert.equal(stickerLabels('一组表情')[0].name, '自绘-1');
	assert.match(await tool.execute({ ...args, save_stickers: false }, exec), /已生成/);
	let checks = 0;
	assert.deepEqual(await stickers.importSheet({ bytes, workspacePath, items, authorized: () => ++checks === 1 }), []);
	assert.equal(stickers.collected().length, 0);
	assert.match(await tool.execute(args, exec), /新增 4 枚/);
	assert.match(await tool.execute(args, exec), /已有 4 枚/);
	assert.equal(stickers.collected().length, 4);
	for (const [i, feel] of ['开心', '委屈', '生气', '困了'].entries()) {
		const pick = await stickers.pickByFeel(workspacePath, feel);
		const img = sharp(readFileSync(join(workspacePath, '_stickers', pick.file)));
		const { width, height } = await img.metadata();
		assert.deepEqual([width, height], [512, 512]);
		const pixel = await img.extract({ left: 256, top: 256, width: 1, height: 1 }).raw().toBuffer();
		assert.deepEqual([...pixel], [[255,0,0],[0,128,0],[0,0,255],[0,0,0]][i]);
	}
	bytes = await sharp({ create: { width: 400, height: 400, channels: 3, background: 'red' } }).png().toBuffer();
	assert.match(await tool.execute(args, exec), /已保留合集/);
	assert.equal(calls, 4);
	assert.equal(readHistory(paths.historyPath).length, 4);
	assert.equal(stickers.collected().length, 4);
	const old = stickers.collected()[0].file;
	await stickers.embedStickers(workspacePath, { embed: async texts => {
		stickers.remove(old, workspacePath);
		stickers.importImage({ workspacePath, bytes: PNG_1X1, mediaType: 'image/png', name: '新图' });
		return { vectors: texts.map(() => [1,0]) };
	} });
	assert(!stickers.collected().some(x => x.file === old));
	assert(stickers.collected().some(x => x.file === '新图.png'));
});

test('无状态旧回执与同一张画的预览合并，保留预览的场景和人物标签', async t => {
	const { paths, draw } = sceneFixture(t);
	const { relPath } = await draw({ scene: 'cinematic', outfit: '红衫', tags: { lighting: '逆光' } });
	const receipt = { relPath, caption: '早安', tags: { pose: '回头' } };
	writeFileSync(paths.historyPath, JSON.stringify(receipt) + '\n', { flag: 'a' });
	const rows = readHistory(paths.historyPath);
	assert.equal(rows.length, 1);
	assert.equal(rows[0].status, 'sent');
	assert.equal(rows[0].scene, 'cinematic');
	assert.equal(rows[0].tags.pose, '回头');
	assert.equal(rows[0].tags.lighting, '逆光');
	assert.equal(rows[0].tags.outfit_style, '红衫');
});

test('手账在其他分辨率或备用引擎下保持支持的竖幅尺寸', async t => {
	const { draw, calls } = sceneFixture(t);
	for (const [engine, resolution, size] of [
		['sunburst', '2k', '1360x2048'], ['sunburst', '4k', '2160x3840'],
		['seedream', '1k', '1664x2496'], ['seedream', '2k', '1664x2496'], ['seedream', '4k', '2160x3840'],
	]) {
		const configOverrides = { scenes: { sketchbook: { engine, resolution } } };
		const result = await draw({ scene: 'sketchbook', configOverrides, dryRun: true });
		assert.equal(result.size, size);
	}
	assert.equal(calls.length, 0);
});

test('简写建议、服设偏好和相册反馈只给主模型，画面仅保留本次设计与必要约束', async t => {
	const { paths, calls, draw } = sceneFixture(t);
	const cfg = JSON.parse(readFileSync(paths.configPath));
	Object.assign(cfg, { enginePolicy: 'panel', promptMode: 'concise',
		creativeGuide: { aesthetic: '审美建议', outfit: '造型建议', avoid: '避免事项', composition: '构图建议' } });
	cfg.scenes.morning = { engine: 'flare', style: '早安建议' };
	writeFileSync(paths.configPath, JSON.stringify(cfg));
	const brief = await buildBrief({ paths, mode: 'morning' });
	for (const cue of ['一两句', '审美建议', '造型建议', '避免事项', '构图建议', '早安建议']) assert.ok(brief.includes(cue));
	const backup = await buildBrief({ paths, scene: 'comic' });
	assert.match(backup, /四行/);
	assert.doesNotMatch(backup, /早安建议/);
	await draw({ scene: 'morning', prompt: '窗前挥手', outfit: '沿用原衣', engine: 'seedream', fromTool: true });
	const prompt = calls[0].get('prompt');
	assert.equal(calls[0].get('model'), 'fast');
	assert.match(prompt, /No character sheet.*\n.*Reference 1/);
	assert.match(prompt, /blue hat/);
	assert.match(prompt, /窗前挥手\nOutfit: 沿用原衣/);
	assert.doesNotMatch(prompt, /建议|避免事项|反馈|morning close|Visual defaults|50mm/);
	const sticker = await draw({ scene: 'sticker', dryRun: true, prompt: '笑\n哭\n困\n闹', text: '好\n呜\n睡\n哼' });
	assert.match(sticker.fullPrompt, /2x2.*gutters/s);
	assert.match(sticker.fullPrompt, /bottom right: 闹 — "哼".*Simplified Chinese/s);
	assert.doesNotMatch(sticker.fullPrompt, /unified|建议/);
});

test('后台验收前不进相册、画史或表情库，授权失效不得发布，通过后只归档一次', async t => {
	const { paths, draw } = sceneFixture(t);
	let saves = 0;
	const sticker = () => { saves++; };
	const pending = await draw({ deferPublication:true, scene:'sticker', onStickerSheet: sticker });
	const notes = join(paths.dshHome, 'fish-soul', 'private-album', 'events.jsonl');
	await assert.rejects(pending.publish({ active: () => false }), /失效/);
	assert.ok([pending.absPath, notes, paths.historyPath].every(file => !existsSync(file)));
	assert.equal(saves, 0);
	const controller = new AbortController();
	const cancelled = await draw({ deferPublication:true, signal:controller.signal });
	controller.abort();
	await assert.rejects(cancelled.publish(), { name:'AbortError' });
	assert.equal(existsSync(cancelled.absPath), false);
	let authorized = true;
	const interrupted = await draw({ deferPublication:true, scene:'sticker', onStickerSheet: () => { authorized = false; } });
	await assert.rejects(interrupted.publish({ active: () => authorized }), /失效/);
	assert.ok([interrupted.absPath, notes, paths.historyPath].every(file => !existsSync(file)));
	assert.ok(await pending.publish({ drawRequestId:'draw-0123456789ab', sessionId:'example' }));
	assert.equal(saves, 1);
	assert.deepEqual(readFileSync(pending.absPath), pending.bytes);
	assert.equal(readHistory(paths.historyPath).length, 1);
	const event = JSON.parse(readFileSync(notes,'utf8'));
	assert.equal(event.sha256, pending.sha256);
	assert.deepEqual([event.drawRequestId, event.sessionId], ['draw-0123456789ab', 'example']);
	await assert.rejects(pending.publish());
	assert.equal(saves, 1);
});
