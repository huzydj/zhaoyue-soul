import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { generateImage, loadConfig, resolvePaths, selectEnginePlan } from './draw-engine.mjs';
import { notesFile } from './album-store.mjs';

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const image = () => Response.json({ data: [{ b64_json: png }] });
function fixture(t) {
	const paths = resolvePaths({ dshHome: mkdtempSync(join(tmpdir(), 'draw-routing-')) });
	t.after(() => rmSync(paths.dshHome, { recursive: true, force: true }));
	for (const name of ['OPENAI_IMAGE_API_KEY', 'SEEDREAM_API_KEY']) {
		const prior = process.env[name];
		process.env[name] = 'fixture-key';
		t.after(() => {
			if (prior === undefined) delete process.env[name];
			else process.env[name] = prior;
		});
	}
	const draw = options => generateImage({ paths, fromTool: true, prompt: '风铃', fetchImpl: assert.fail, ...options });
	const last = () => JSON.parse(readFileSync(notesFile(paths), 'utf8').trim().split('\n').at(-1));
	return { paths, draw, last };
}

test('保留旧实例早安、日常默认和自动备用，可显式关闭', async t => {
	const { paths, draw } = fixture(t);
	const cfg = loadConfig(paths);
	assert.equal(cfg.promptMode, 'classic');
	assert.equal(cfg.enginePolicy, 'auto');
	for (const mode of ['morning', 'chat', 'wallpaper']) {
		const result = await draw({ mode, dryRun: true });
		assert.deepEqual(result.attempts, [mode === 'chat' ? 'flare' : 'sunburst', 'seedream']);
	}
	const fail = t.mock.fn(() => new Response(null, { status: 503 }));
	await assert.rejects(draw({ fetchImpl: fail, configOverrides: { chat: { fallback: 'none' } } }), /503/);
	assert.equal(fail.mock.callCount(), 1);
	await assert.rejects(draw({ fetchImpl() { throw Error('https://fixture.invalid/fixture-key'); } }),
		error => /连接失败/.test(error.message) && !error.message.includes('fixture'));

	const explicit = await draw({ dryRun: true, mode: 'morning', scene: 'daily',
		configOverrides: { morning: { engine: 'sunburst', fallback: 'seedream' } } });
	assert.equal(explicit.mode, 'morning');
	assert.deepEqual(explicit.attempts, ['sunburst', 'seedream']);
});

test('面板锁定和场景例外覆盖工具，旧自动策略仅允许内置选型', async t => {
	const { paths, draw } = fixture(t);
	const local = { type: 'openai', model: 'fixture', url: 'https://fixture.invalid' };
	const settings = loadConfig(paths, { creativeGuide: { outfit: '自然', avoid: '' } }, {
		creativeGuide: { aesthetic: '清爽', avoid: '旧值' }, providers: { local }, enginePolicy: 'panel',
		scenes: { daily: { engine: 'flare' }, comic: { enginePolicy: 'auto' },
			morning: { enginePolicy: 'auto', engine: 'local' } },
	});
	assert.deepEqual(settings.creativeGuide, { aesthetic: '清爽', outfit: '自然', composition: '', avoid: '' });
	const plan = options => selectEnginePlan(settings, { engine: 'seedream', fromTool: true, ...options }).attempts;
	assert.deepEqual(plan({ scene: 'daily', mode: 'wallpaper' }), ['flare', 'seedream']);
	assert.deepEqual(plan({ scene: 'comic' }), ['seedream']);
	assert.deepEqual(plan({ scene: 'morning' }), ['local', 'seedream']);
	assert.throws(() => plan({ engine: 'local' }), /自动路由/);
	await assert.rejects(draw({ mode: 'bad', settings, engine: 'seedream' }), /模式/);
	const dry = options => draw({ engine: 'seedream', dryRun: true, ...options });
	assert.equal((await dry({})).engine, 'seedream');
	assert.equal((await dry({ configOverrides: { scenes: { daily: { enginePolicy: 'panel' } } } })).engine, 'flare');
	assert.equal((await dry({ configOverrides: { promptMode: 'concise' } })).scene, 'daily');
});

test('相册记录实际请求和成功引擎，分离创意，备用只留错误分类', async t => {
	const { draw, last } = fixture(t);
	const calls = [];
	const configOverrides = { enginePolicy: 'panel', negativePrompt: '低清',
		chat: { fallback: 'seedream' }, promptTemplate: '水彩 {{prompt}}' };
	await draw({ configOverrides, engine: 'seedream', outfit: '白色', fetchImpl(url, init) {
		calls.push(JSON.parse(init.body));
		return calls.length === 1 ? new Response('do-not-log', { status: 503 }) : image();
	} });
	assert.equal(calls.length, 2);
	const row = last();
	assert.equal(row.prompt, '风铃');
	const { seconds, ...actual } = row.creation;
	assert.ok(seconds >= 0);
	assert.deepEqual(actual, {
		prompt: calls[1].prompt, outfit: '白色', engine: 'seedream', model: calls[1].model, size: calls[1].size,
		referenceCount: 0, attempts: [{ engine: 'flare', status: 'failed', reason: 'http_503' },
			{ engine: 'seedream', status: 'success' }],
	});
	let count = 0;
	await draw({ configOverrides, fetchImpl() {
		if (!count++) throw Error('https://fixture.invalid/fixture-key');
		return image();
	} });
	assert.equal(last().creation.attempts[0].reason, 'network');
	assert.doesNotMatch(JSON.stringify(last()), /fixture-key|fixture.invalid/);
});

test('HTTP 相册只保存绑定的参数和实际随机种子，模板中的固定值不入库', async t => {
	const { draw, last } = fixture(t);
	const provider = { type: 'http', url: 'https://fixture.invalid', model: 'unused',
		body: { p: '{{prompt}}', n: '{{negative}}', steps: '{{steps}}', seed: '{{seed}}', secret: 'ignored' } };
	let sent;
	await draw({ configOverrides: { providers: { local: provider }, chat: { engine: 'local' }, negativePrompt: '低清' },
		fetchImpl(url, init) { sent = JSON.parse(init.body); return image(); } });
	const { seconds, ...actual } = last().creation;
	assert.ok(seconds >= 0 && Number.isSafeInteger(sent.seed) && sent.seed >= 0);
	assert.deepEqual(actual, { prompt: sent.p, negative: sent.n, steps: sent.steps, seed: sent.seed,
		engine: 'local', referenceCount: 0, attempts: [{ engine: 'local', status: 'success' }] });
});
