import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deepMerge } from '../../shared/instance.mjs';
import { readConfigFile, saveConfigFile } from '../lib/core-settings.js';
import { handleSettingsRoute } from '../lib/panel/routes/settings.js';
import { resolveChatModel } from '../lib/chat-models.js';
import { LlmRouter } from '../lib/llm.js';
import { registerSiwc } from '../lib/siwc-gate.js';
import { backgroundRule, validateBackground, TASKS } from '../lib/background-policy.js';
import { fishSoulConfigSchema } from '../lib/config-schema.js';
import { importDshPackage } from '../../shared/hostdeps.mjs';

const api = { provider: 'example', model: 'small' };
const task = rule => ({ backgroundModels: { tasks: { weekly: rule } } });

function fixture(t) {
	const dir = mkdtempSync(join(tmpdir(), 'model-panel-'));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const file = join(dir, 'panel.json');
	const original = {
		ownerBrain: { route: 'acp', effort: 'high', roomEffort: 'medium', fallbackApi: api },
		backgroundModels: { features: { diary: { cache: true } }, tasks: { weekly: { api: { ...api, reasoningEffort: 'high' } } } },
		qq: { accessToken: 'NEVER-SHARE' }
	};
	saveConfigFile({ custom: 'hidden' }, file);
	const getConfig = () => deepMerge(original, readConfigFile(file).value);
	const saveConfig = patch => saveConfigFile(patch, file);
	const llmRouter = new LlmRouter({
		getConfig, db: { prepare: () => ({ get: () => undefined }) },
		ctx: { llm: {
			stream() {}, listProviders: () => [{ id: 'example' }, { id: 'chatgpt-siwc' }],
			listModels: () => [{ id: 'small' }, { id: 'large' }, { id: 'gpt-6.3-astra' }],
			resolveCallConfig: sel => {
				if (sel.reasoningEffort && !['high', 'minimal'].includes(sel.reasoningEffort)) throw new Error('invalid effort');
				return sel;
			}
		} }
	});
	async function call(data, { origin = true, type = 'application/json', chat = false } = {}) {
		let answer;
		const path = chat ? '/chat-models/config' : data ? '/models/config' : '/models/state';
		assert.equal(await handleSettingsRoute({
			path, method: data ? 'POST' : 'GET', req: { headers: { 'content-type': type } },
			deps: { getConfig, saveConfig, llmRouter, db: { prepare: () => ({ all: () => [] }) } }, sameOrigin: () => origin,
			readBody: async () => JSON.stringify(data), send: (status, result) => { answer = { status, ...result }; }
		}), true);
		return answer;
	}
	return { file, getConfig, call };
}

test('面板返回本地能力与生效配置，授权单独修改，保存和重置只改变当前层', async t => {
	const { call, getConfig, file } = fixture(t);
	t.after(registerSiwc({ catalog: [{ id: 'model-x', reasoningEfforts: ['low'], private: 'private-list' }] }));
	const view = await call();
	const bg = view.background;
	assert.equal(bg.enabled, false);
	assert.equal(bg.tasks.length, TASKS.length);
	assert.equal(bg.tasks.find(v => v.id === 'weekly').rule.api.reasoningEffort, 'high');
	assert.deepEqual(bg.catalog, [{ id: 'model-x', reasoningEfforts: ['low'] }]);
	assert.doesNotMatch(JSON.stringify(view), /NEVER-SHARE|hidden|private-list/);
	assert.deepEqual(view.providers.map(p => p.id), ['example']);
	assert.equal((await call({ backgroundSiwc: true, expected: bg.revision })).ok, true);
	assert.equal((await call({ backgroundSiwc: false, expected: bg.revision })).ok, false);
	assert.equal((await call(task({ model: 'model-x', api: { ...api, model: 'large' }, cache: false }))).ok, true);
	assert.deepEqual(getConfig().ownerBrain, { route: 'acp', effort: 'high', roomEffort: 'medium', fallbackApi: api, backgroundSiwc: true });
	const result = backgroundRule(getConfig(), 'diary', 'weekly');
	assert.equal(result.model, 'model-x');
	assert.equal(result.cache, false);
	assert.deepEqual(result.api, { ...api, model: 'large' });
	assert.equal((await call(task({ api: null }))).ok, true);
	assert.equal(backgroundRule(getConfig(), 'diary', 'weekly').api, null);
	assert.equal((await call(task(null))).ok, true);
	const reset = backgroundRule(getConfig(), 'diary', 'weekly');
	assert.equal(reset.cache, true);
	assert.equal(reset.model, 'astra');
	assert.equal(reset.api, null);
	assert.equal(statSync(file).mode & 0o777, 0o600);
	assert.equal(JSON.parse(readFileSync(file)).custom, 'hidden');
	assert.doesNotMatch(readFileSync(file, 'utf8'), /NEVER-SHARE/);
});

test('拒绝伪造来源、第三方放行、混写、无效模型或额度，写入前整份校验', async t => {
	const { call, file } = fixture(t);
	const original = readFileSync(file, 'utf8');
	assert.equal((await call({ backgroundSiwc: true }, { origin: false })).status, 403);
	assert.equal((await call(task(null), { type: 'text/plain' })).status, 415);
	for (const invalid of [{ backgroundSiwc: 'true' }, { backgroundSiwc: null }, { backgroundSiwc: false, models: {} },
		{ backgroundModels: [] }, { backgroundModels: { features: { import: { route: 'siwc' } } } },
		{ backgroundModels: { tasks: { biliReply: { route: 'siwc' } } } },
		{ backgroundModels: { tasks: { unknown: {} } } }, { backgroundModels: { unknown: null } },
		JSON.parse('{"backgroundModels":{"tasks":{"__proto__":{}}}}'), ...[
			{ ownerScope: 'owner' }, { eligible: true }, { timeoutMs: 0 }, { maxTokens: 0 },
			{ api: { ...api, apiKey: 'do-not-save' } }, { api: { ...api, provider: 'chatgpt-siwc' } },
			{ api: { ...api, provider: 'unregistered' } }, { api: { ...api, model: 'unknown' } },
			{ api: { ...api, reasoningEffort: 'wrong' } }, { route: 'acp' }, { model: '' },
			{ retryTokens: '8000' }, { cache: 'yes' }, { hostFallback: 1 }, { fallback: 'host' },
			JSON.parse('{"__proto__":42}')
		].map(task)]) {
		assert.equal((await call(invalid)).ok, false, JSON.stringify(invalid));
	}
	assert.equal(readFileSync(file, 'utf8'), original);
});

test('主聊设置能读写兼容开关，旧客户端保存主脑时不覆盖后台选择', async t => {
	const { call, getConfig } = fixture(t);
	const brain = { route: 'siwc', effort: 'high' };
	assert.equal((await call({ ownerBrain: { ...brain, backgroundSiwc: 1 } }, { chat: true })).ok, false);
	assert.equal((await call({ ownerBrain: { ...brain, backgroundSiwc: true } }, { chat: true })).ownerBrain.backgroundSiwc, true);
	assert.equal((await call({ ownerBrain: { ...brain, route: 'api' } }, { chat: true })).ok, true);
	assert.equal(getConfig().ownerBrain.backgroundSiwc, true);
	assert.equal(getConfig().ownerBrain.roomEffort, 'medium');
});

test('本人、其他 QQ 私聊、群聊和 B 站摘要面板设置相互独立，单聊覆盖优先', async t => {
	const { call, getConfig } = fixture(t);
	const save = data => call(data, { chat: true });
	const guest = { ...api, model: 'large', reasoningEffort: 'high' };
	const resolve = id => resolveChatModel(getConfig().chatModels, id, { master: '100' });
	const result = await save({ private: api, guest, group: api, biliSummary: guest });
	assert.equal(result.ok, true);
	assert.deepEqual(result.config.biliSummary, guest);
	assert.deepEqual(resolve('private:100'), { ...api, from: 'private' });
	assert.deepEqual(resolve('private:200'), { ...guest, from: 'guest' });
	assert.deepEqual(resolve('group:200'), { ...api, from: 'group' });
	assert.deepEqual(resolve('bili:200'), { ...api, from: 'private' });
	assert.equal((await save({ channelId: 'private:200', selection: api })).ok, true);
	assert.deepEqual(resolve('private:200'), { ...api, from: 'chat' });
	for (const key of ['guest', 'biliSummary', 'group']) {
		for (const sel of [{ ...api, provider: 'chatgpt-siwc' }, { ...api, model: 'gpt-6.3-astra' }, { ...api, reasoningEffort: 'fake' }]) {
			assert.equal((await save({ [key]: sel })).ok, false);
		}
	}
	assert.deepEqual(resolve('group:200'), { ...api, from: 'group' }, 'invalid group choices must not replace a working model');
	assert.deepEqual((await save({ biliSummary: api })).config.biliSummary, api);
	const minimal = { ...api, reasoningEffort: 'minimal' };
	assert.deepEqual((await save({ guest: minimal })).config.guest, minimal);
	assert.deepEqual(resolve('private:300'), { ...minimal, from: 'guest' });
	for (const data of [
		{ channelId: 'private:201', selection: { ...api, model: 'gpt-6.3-astra' } },
		{ overrides: [{ channelId: 'group:100', ...api, model: 'astra' }] },
		{ overrides: [{ channelId: 'private:201', ...api, reasoningEffort: 'typo' }] },
		{ overrides: [{ ...api, channelId: 'private:1' }, { ...api, channelId: 'private:1' }] }
	]) assert.equal((await save(data)).ok, false);
	assert.equal((await save({ guest: null, biliSummary: null })).config.biliSummary, null);
	assert.deepEqual(resolve('private:300'), { ...api, from: 'private' });
	assert.deepEqual(resolve('private:200'), { ...api, from: 'chat' });
});

test('DSH schema 保留授权与房间档位，默认配置拒绝隐式授权', async () => {
	const schema = await importDshPackage('schemastery');
	const parse = fishSoulConfigSchema(schema.default ?? schema);
	const ownerBrain = { route: 'api', effort: 'high', backgroundSiwc: true, roomEffort: 'low', desktopEffort: 'medium' };
	const config = parse({ ownerBrain, ...task({ route: 'api' }) });
	assert.deepEqual(config.ownerBrain, ownerBrain);
	assert.equal(config.backgroundModels.tasks.weekly.route, 'api');
	assert.equal(parse({}).ownerBrain.backgroundSiwc, undefined);
	assert.throws(() => validateBackground({ ownerBrain: { backgroundSiwc: 'true' } }));
});
