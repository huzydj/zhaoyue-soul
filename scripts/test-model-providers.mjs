import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, existsSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'yaml';
import { root, templates, roomProcess, renderProfile } from './instance.mjs';
import { TASKS, validateBackground } from '../packages/soul-core/lib/background-policy.js';
import { videoPolicy, localVideoPolicy } from '../packages/shared/video-policy.mjs';

test('local video limits support raising up to safe caps and apply to the shared decoder before reading frames', () => {
	assert.deepEqual(localVideoPolicy(), { maxMiB: 32, maxSeconds: 120 });
	assert.deepEqual(localVideoPolicy({ maxMiB: 64, maxSeconds: 300 }), { maxMiB: 64, maxSeconds: 300 });
	const env = { ZHAOYUE_LOCAL_VIDEO_MIB: '1', ZHAOYUE_LOCAL_VIDEO_SECONDS: '20' };
	assert.deepEqual(localVideoPolicy({ maxMiB: 3, maxSeconds: 10 }, env), { maxMiB: 1, maxSeconds: 20 });
	for (const [name, value] of [['ZHAOYUE_LOCAL_VIDEO_MIB', ''], ['ZHAOYUE_LOCAL_VIDEO_SECONDS', '1801']])
		assert.throws(() => localVideoPolicy({}, { [name]: value }), new RegExp(name));
	for (const bad of [{ maxMiB: 257 }, { maxSeconds: 1801 }, { maxMiB: 1.5 }, { maxSeconds: 0 }, { size: 10 }])
		assert.throws(() => localVideoPolicy(bad), /localVideo/);
	const result = spawnSync(process.execPath, ['--input-type=module', '-e',
		"import { MAX_SECONDS, analyzeLocalVideo } from './packages/shared/video.mjs';" +
		"if (MAX_SECONDS !== 20) process.exit(1); await analyzeLocalVideo(Buffer.alloc(1048577)).catch(e=>console.log(e.message));"
	], { env, cwd: root, encoding: 'utf8' });
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stdout, /1 MiB/);
});

const extra = {
	displayName: 'Local', apiKeyEnv: 'LOCAL_MODEL_KEY', baseURL: 'http://127.0.0.1:1234/v1',
	models: [
		{ id: 'day', name: 'Daily', input: ['text'], contextWindow: 65536, reasoningEfforts: { off: null, low: 'low' } },
		{ id: 'vision', input: ['text', 'image'] }
	]
};
const sample = {
	model: { provider: 'main', id: 'model-a', extraModels: [{ id: 'model-b' }], maxTokens: null },
	providers: { local: extra },
	core: { backgroundModels: { tasks: { importVision: { api: { provider: 'local', model: 'vision' } } } } }
};
const plan = config => renderProfile({ config, env: {}, bridge: {}, home: '/temporary', dir: '/temporary/profile' });

function project(t) {
	const base = mkdtempSync(join(tmpdir(), 'zys models '));
	t.after(() => rmSync(base, { recursive: true, force: true }));
	const file = join(base, 'instance.json');
	const set = obj => writeFileSync(file, JSON.stringify(obj), { mode: 0o600 });
	const run = (script, expected = true, args = []) => {
		const child = spawnSync(process.execPath, [join(root, 'scripts', script + '.mjs'), ...args], {
			env: { PATH: process.env.PATH, ZHAOYUE_CONFIG: file, HOME: base }, cwd: base, encoding: 'utf8'
		});
		assert.equal(child.status === 0, expected, child.stderr + child.stdout);
		return child.stderr + child.stdout;
	};
	return { base, set, run };
}

test('doctor reports effective video limits after init, an environment override and a panel edit', t => {
	const { base, set, run } = project(t);
	set({ localVideo: { maxMiB: 64, maxSeconds: 300 } });
	run('init');
	writeFileSync(join(base, '.env'), 'ZHAOYUE_LOCAL_VIDEO_SECONDS=450\n');
	assert.match(run('doctor'), /本地视频上限 64 MiB、开头 450 秒/);
	const local = join(base, 'state/fish-soul-config.json');
	const saved = JSON.stringify({ tools: { web: { localVideoMaxMiB: 32 } } });
	writeFileSync(local, saved);
	run('init');
	assert.equal(readFileSync(local, 'utf8'), saved);
	assert.match(run('doctor'), /本地视频上限 32 MiB、开头 450 秒/);
});

test('primary, additional models and extra providers retain independent metadata and references', () => {
	const { text } = plan(sample);
	const data = parse(text);
	const { main, local } = data[0].config.providers;
	assert.deepEqual(main.models.map(m => m.id), ['model-a', 'model-b']);
	assert.ok(!Object.hasOwn(main.models[0], 'maxTokens'));
	assert.deepEqual(local, { ...extra, api: 'openai-completions' });
	assert.deepEqual(data.find(p => p.id === 'agent-default-model').config, { provider: 'main', model: 'model-a' });
	assert.deepEqual(data.find(p => p.id === 'auxiliary-model-session-title').config, { model: 'primary' });
	const preset = data.flatMap(p => p.insert ?? []).find(p => p.id === 'preset-companion');
	const worker = preset.config.plugins.flatMap(p => p.group ? p.config : []).find(p => p.id === 'tool-subagent');
	assert.equal(worker.config.modelSelection, true);
	assert.equal('modelSelectionSettings' in worker.config, false);
	const { env } = roomProcess({
		config: { ...sample, model: { apiKeyEnv: 'PRIMARY_KEY' }, room: {} },
		env: { PATH: '/dev/null', PRIMARY_KEY: 'a', LOCAL_MODEL_KEY: 'b', DEEPSEEK_API_KEY: 'c', ZHAOYUE_API_KEY: 'd' }
	});
	assert.deepEqual(env, { PATH: '/dev/null' });
});

test('reject duplicate or subscription providers, inline secrets, invalid capacities and model metadata', () => {
	for (const provider of ['chatgpt-siwc', 'deepseek-official', 'deepseek-account', 'constructor', '../x', 'primary'])
		assert.throws(() => plan({ providers: { [provider]: extra } }));
	for (const overwrite of [
		{ baseURL: 'https://user:key@example.invalid' }, { api: 'x' }, { apiKey: 'private' },
		{ baseURL: 'https://example.invalid?key=private' }, { apiKeyEnv: 'not a name' },
		{ models: [] }, { models: [{ id: 'x' }, { id: 'x' }] }, { models: [{ id: 'x', input: ['sound'] }] },
		{ models: [{ id: 'x', maxTokens: -1 }] }, { models: [{ id: 'x', reasoningEfforts: { high: false } }] }
	]) assert.throws(() => plan({ providers: { broken: { ...extra, ...overwrite } } }));
});

test('init, doctor and start validate the policy before writing and load an extra route through DSH', t => {
	const { base, set, run } = project(t);
	set({ core: { backgroundModels: { tasks: { importText: { route: 'siwc' } } } } });
	assert.match(run('init', false), /不允许使用个人订阅/);
	assert.equal(existsSync(join(base, 'state')), false);
	set(sample);
	run('init');
	const patch = join(base, 'state/profiles/web/cordis.patch.yml');
	const before = readFileSync(patch, 'utf8');
	const report = run('doctor');
	assert.match(report, /LOCAL_MODEL_KEY/);
	assert.match(report, /local \/ vision/);
	writeFileSync(join(base, '.env'), 'LOCAL_MODEL_KEY=never-send-to-panel\n', { mode: 0o600 });
	run('init');
	assert.equal(readFileSync(patch, 'utf8'), before);
	for (const output of [before, run('doctor'), run('start', true, ['--print-cmd'])]) assert.ok(!output.includes('never-send-to-panel'));
	writeFileSync(join(base, 'state/fish-soul-config.json'), '{"backgroundModels":{"defaults":{"cache":"yes"}}}');
	for (const op of ['doctor', 'start']) assert.match(run(op, false, op === 'start' ? ['--print-cmd'] : []), /cache/);
});

test('offline checks use the effective chat, first fallback, and legacy API routes without reporting contact ids', t => {
	const { set, run } = project(t);
	set(sample);
	run('init');
	const api = { provider: 'local', model: 'day' };
	const missing = { provider: 'not-installed', model: 'unknown' };
	for (const [section, error] of [
		[{ chatModels: { guest: { ...api, model: 'astra' } } }, /chatModels.guest/],
		[{ chatModels: { biliSummary: { ...api, provider: 'chatgpt-siwc' } } }, /chatModels.biliSummary/],
		[{ chatModels: { group: { ...api, reasoningEffort: 'high' } } }, /FAIL.*high/],
		[{ chatModels: { overrides: [{ ...missing, channelId: 'private:987654' }] } }, /FAIL.*not-installed/],
		[{ ownerBrain: { fallbackApi: missing } }, /FAIL.*not-installed/],
		[{ models: { diary: missing } }, /FAIL.*not-installed/]
	]) {
		set({ ...sample, core: section });
		const report = run('doctor', false, ['--models']);
		assert.match(report, error);
		assert.doesNotMatch(report, /private:987654/);
	}
	set({ ...sample, siwc: true, core: { masterQqUin: '123456', ownerBrain: { route: 'siwc' },
		chatModels: { overrides: [{ ...api, channelId: 'owner:master' }, { ...api, channelId: 'private:123456', model: 'vision' }] } } });
	run('init');
	const preview = run('doctor', true, ['--models']);
	assert.match(preview, /主人主聊 .*local\/day/);
	assert.match(preview, /核对订阅专用模型/);
});

test('offline desktop sharing and owner-only diagnostics use effective permissions and require a vision API', t => {
	const { set, run } = project(t);
	const api = { provider: 'local', model: 'vision' };
	function configure(share) {
		set({ ...sample, core: {
			qq: { ownerOnly: true }, bili: { ownerOnly: true }, desktopPet: { share }
		} });
	}
	configure({ route: 'api', api, fallback: false });
	run('init');
	const report = run('doctor', true, ['--models', '--sources']);
	assert.match(report, /桌宠共享 指定来源 API .*local\/vision .*不使用备用/);
	assert.match(report, /QQ 仅限主人 .*B 站仅限主人/);
	for (const path of ['qq.ownerOnly', 'bili.ownerOnly', 'desktopPet.share']) {
		assert.ok(report.includes(path + ' ← instance.core'));
		assert.ok(!report.includes(path + ' 未识别'));
	}
	configure({ route: 'follow' });
	assert.match(run('doctor', true, ['--models']), /桌宠共享 跟随主聊 API .*未授权/);
	configure({ route: 'siwc', fallback: true, api });
	assert.match(run('doctor', true, ['--models']), /桌宠共享 指定来源 SIWC .*启动时可备用 local\/vision/);
	for (const [share, issue] of [
		[{ route: 'api' }, /FAIL.*desktopPet\.share/],
		[{ route: 'api', api: { provider: 'missing', model: 'vision' } }, /FAIL.*missing \/ vision/],
		[{ route: 'siwc', fallback: true, api: { provider: 'local', model: 'day' } }, /FAIL.*桌宠共享视觉 API 支持图片输入/]
	]) {
		configure(share);
		assert.match(run('doctor', false, ['--models']), issue);
	}
});

test('video settings use server bounds, constrain previews and reject typos before generating an instance', t => {
	const { base, set, run } = project(t);
	const addon = value => ({ addons: { 'deep-video': value } });
	for (const bad of [
		{ strategy: 'unspecified' }, { mode: 'disabled' }, { direct: true }, { maxSheets: 7 }, { maxFrames: 129 },
		{ longAfterSec: 0 }, { transcriptChars: 1.5 }, { watcherChars: '4000' }, { noteChars: null }, { previewSheets: 3 },
		{ base: 'file:///example' }, { base: 'http://key@example.invalid/v1' }, { base: 'https://example.invalid/?key=x' }
	]) assert.throws(() => plan(addon(bad)), /deep-video/);
	const custom = { strategy: 'compact', mode: 'direct', maxFrames: 24, maxSheets: 1, longAfterSec: 300 };
	const policy = videoPolicy(custom);
	for (const field of ['directSheets', 'previewSheets', 'fallbackSheets']) assert.equal(policy[field], 1);
	set(addon({ maxSheets: 7 }));
	assert.match(run('init', false), /maxSheets/);
	assert.equal(existsSync(join(base, 'state')), false);
	set(addon(custom));
	run('init');
	assert.match(run('doctor'), /24 .*1 .*300/);
});

test('background example uses the native DeepSeek catalog and has no implied owner grant', t => {
	const { set, run } = project(t);
	const data = JSON.parse(readFileSync(join(templates, 'background.example.json')));
	assert.equal(data.core.ownerBrain.backgroundSiwc, false);
	assert.deepEqual(validateBackground(data.core), [{ provider: 'deepseek-official', model: 'deepseek-flash' }]);
	set(data);
	run('init');
	const report = run('doctor', true, ['--models']);
	assert.match(report, /deepseek-official \/ deepseek-flash/);
	assert.match(report, /DEEPSEEK_API_KEY/);
	assert.equal(report.match(/^\[模型\]/gm)?.length, TASKS.length);
	assert.match(report, /\[模型\] videoWatch .*服务摘要/);
	assert.doesNotMatch(report, /本人 SIWC/);
	data.core.ownerBrain.backgroundSiwc = true;
	data.core.chatModels.overrides = [{ channelId:'private:999998', provider:'deepseek-official', model:'deepseek-flash' }];
	set(data);
	const personal = run('doctor', true, ['--models']);
	assert.match(personal, /\[模型\] extract .*astra\/low.*前缀复用/);
	assert.match(personal, /\[模型\] videoWatch .*sol\/medium.*独立请求.*180000ms.*只取抽样/);
	assert.match(personal, /\[模型\] importText .*API deepseek-official/);
	assert.doesNotMatch(personal, /private:999998|\[模型\] (?:biliReply|importDream) .*SIWC/);
});
