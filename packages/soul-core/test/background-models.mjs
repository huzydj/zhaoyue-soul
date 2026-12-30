import test from 'node:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { handleSettingsRoute } from '../lib/panel/routes/settings.js';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { getKv } from '../lib/storage/kv.js';
import { modelCalls } from '../lib/model-history.js';
import { LlmRouter } from '../lib/llm.js';
import { ChatGateway } from '../lib/gateway.js';
import { backgroundRule, validateBackground, TASKS } from '../lib/background-policy.js';
import { registerSiwc, consumeSiwcStep } from '../lib/siwc-gate.js';
import { siwcCacheHints } from '../lib/siwc-cache.js';

const api = { provider: 'ordinary', model: 'flash' };
const normal = { provider: 'main', model: 'default' };
const owner = { ownerScope: 'owner', feature: 'extract', task: 'extract', systemPrompt: 'RULES', userPrompt: 'INPUT' };
const reply = (text = 'ordinary answer', kind = 'stop') => [
	{ type: 'text-delta', text }, { type: 'finish', reason: { kind } }
];

function fixture(t, { settings = {}, backgroundCall, response, attachments, host = normal } = {}) {
	const db = new DatabaseSync(':memory:');
	db.exec('CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT)');
	t.after(() => db.close());
	const cfg = { ownerBrain: { backgroundSiwc: true }, ...settings };
	const calls = [];
	const llm = {
		listProviders: () => [{ id: 'ordinary' }, { id: 'main' }, { id: 'chatgpt-siwc' }],
		async *stream(req) {
			calls.push(req);
			yield* (response?.(req, calls.length) ?? reply());
		}
	};
	const create = () => new LlmRouter({
		db, getConfig: () => cfg, backgroundCall,
		ctx: { llm, attachments, get: k => k === 'agentDefaultModel' ? { currentSelection: () => host } : undefined }
	});
	return { router: create(), create, cfg, calls, db, llm };
}

function register(t, fail = false, onDispatch) {
	const seen = [];
	const service = {
		enabled: true, connected: true, generation: 1, connection: 'local',
		preference: { model: 'gpt-6.3-astra', reasoningEffort: 'high' },
		catalog: ['gpt-6.3-astra', 'gpt-6.2-sol', 'custom'].map(id => ({ id, reasoningEfforts: ['low', 'medium', 'high'] })),
		ready: async () => true, supports: () => true,
		adapter: {
			async *stream(o) {
				if (!consumeSiwcStep(service, o)) throw new Error('invalid ticket');
				seen.push(o);
				onDispatch?.(service);
				yield { type: 'text-delta', index: 0, text: 'draft' };
				yield { type: 'block-end', index: 0, block: { type: 'text', text: 'personal answer' } };
				yield { type: 'usage', usage: { inputTokens: 125, outputTokens: 11 } };
				yield { type: 'finish', reason: { kind: fail ? 'error' : 'stop' } };
			}
		}
	};
	t.after(registerSiwc(service));
	return seen;
}

test('全任务表用真实订阅门禁，按来源、任务和静态前缀分流，无主聊状态', async t => {
	const seen = register(t);
	const { router, calls } = fixture(t);
	const ids = new Set();
	for (const { id, feature, eligible } of TASKS) {
		const prev = seen.length;
		const result = await router.call('RULES\nINPUT', { ...owner, feature, task: id });
		assert.equal(result, eligible ? 'personal answer' : 'ordinary answer', id);
		assert.equal(seen.length, prev + Number(eligible));
		const receipt = modelCalls(router.db).find(m => m.source === 'task.' + id);
		assert.equal(receipt.status, 'success', id);
		assert.equal(receipt.route, eligible ? 'siwc' : 'api', id);
		assert.equal(receipt.model, eligible ? seen.at(-1).model : normal.model, id);
		assert.equal(receipt.reasoningEffort, eligible ? seen.at(-1).reasoningEffort : undefined, id);
		if (!eligible) continue;
		const o = seen.at(-1);
		const important = ['extract', 'dream', 'diary', 'slang'].includes(feature);
		assert.equal(o.model, important ? 'gpt-6.3-astra' : 'gpt-6.2-sol');
		assert.equal(o.reasoningEffort, (important && feature !== 'extract') || feature === 'videoWatch' ? 'medium' : 'low');
		assert.equal(o.purpose, 'fish-bg');
		assert.equal(Object.hasOwn(o, 'maxTokens'), false);
		assert.deepEqual(o.messages.map(m => [m.role, m.content[0].text]), [['system', 'RULES'], ['user', 'INPUT']]);
		assert.equal(Boolean(siwcCacheHints(o, null, 'c'.repeat(64))), important);
		if (important) {
			assert.match(o.sessionId, /^fish-bg:/);
			assert(!ids.has(o.sessionId));
			ids.add(o.sessionId);
		} else assert.equal(o.sessionId, undefined);
	}
	const count = seen.length;
	for (const opts of [{}, { ...owner, ownerScope: 'friend' }, { ...owner, feature: 'other' },
		{ ...owner, task: 'newTask' }, { ...owner, task: 'biliReply' }, { ...owner, feature: 'import', task: undefined }]) {
		assert.equal(await router.call('full', opts), 'ordinary answer');
	}
	assert.equal(seen.length, count);
	assert.equal(calls.at(-1).messages[0].content[0].text, 'full');
	assert.equal(router.usage().byTask.weekly.siwc, 1);
	assert.equal(router.stats.lastCall('diary', 'weekly').route, 'siwc');
	assert.equal(router.stats.lastCall('diary', 'weekly').model, 'gpt-6.3-astra');
	assert.equal(router.stats.lastCall('social', 'biliReply').route, 'api');
	assert.equal(router.usage().byTask.biliReply.api, 1);
	assert.equal(router.usage().byModel['siwc/gpt-6.3-astra'].out, ids.size * 11);
});

test('默认不授权，主聊与后台独立。旧 feature 调用仍要求本人声明', async t => {
	const seen = register(t);
	const { router, cfg } = fixture(t, { settings: { ownerBrain: { route: 'siwc' } } });
	for (const value of [undefined, false, 'true', 1]) {
		cfg.ownerBrain.backgroundSiwc = value;
		assert.equal(await router.call('text', owner), 'ordinary answer');
	}
	assert.equal(seen.length, 0);
	cfg.ownerBrain = { route: 'api', backgroundSiwc: true };
	assert.equal(await router.call('text', { ...owner, task: undefined }), 'personal answer');
	assert.equal(await router.call('text', { feature: 'extract' }), 'ordinary answer');
	assert.equal(seen.length, 1);
});

test('默认、旧功能 API、功能规则、任务规则逐级覆盖，null 清除本层', async t => {
	const { router, cfg, calls } = fixture(t);
	cfg.backgroundModels = {
		defaults: { model: 'preferred', reasoningEffort: 'high', cache: false, api: normal },
		features: { diary: { reasoningEffort: 'low', cache: true } },
		tasks: { weekly: { model: 'custom', reasoningEffort: null, cache: false } }
	};
	cfg.models = { diary: api };
	validateBackground(cfg);
	const seen = register(t);
	const opts = { ...owner, feature: 'diary', task: 'weekly' };
	assert.equal(await router.call('text', opts), 'personal answer');
	assert.equal(seen.at(-1).model, 'custom');
	assert.equal(seen.at(-1).reasoningEffort, 'low');
	assert.equal(seen.at(-1).sessionId, undefined);
	await router.call('text', { ...opts, task: 'diary' });
	assert.equal(seen.at(-1).model, 'gpt-6.3-astra');
	assert.ok(seen.at(-1).sessionId);
	await router.call('text', { ...opts, ownerScope: undefined });
	assert.equal(calls.at(-1).provider, 'ordinary');
	cfg.backgroundModels.features.diary.api = normal;
	cfg.backgroundModels.tasks.weekly = { route: 'api', api: { ...api, reasoningEffort: 'medium' } };
	await router.call('text', opts);
	assert.equal(calls.at(-1).reasoningEffort, 'medium');
	cfg.backgroundModels.tasks.weekly = null;
	assert.equal(backgroundRule(cfg, 'diary', 'weekly').api, normal);
	cfg.backgroundModels.features.diary.route = 'off';
	assert.equal(await router.call('text', opts), null);
	assert.equal(calls.length, 2);
	assert.equal(seen.length, 2);
});

test('订阅失败仅回退一次，全提示留给 API。可关闭 API 回退或独立关闭宿主重试', async t => {
	const seen = register(t, true);
	const { router, cfg, calls } = fixture(t, { response: req => req.provider === 'ordinary' ? reply('partial', 'error') : reply() });
	const rule = { api, fallback: 'none' };
	cfg.backgroundModels = { defaults: rule };
	assert.equal(await router.call('full', owner), null);
	assert.equal(calls.length, 0);
	rule.fallback = 'api';
	rule.hostFallback = false;
	assert.equal(await router.call('full', owner), null);
	assert.equal(calls.length, 1);
	rule.hostFallback = true;
	assert.equal(await router.call('full', owner), 'ordinary answer');
	assert.deepEqual(calls.map(c => c.provider), ['ordinary', 'ordinary', 'main']);
	assert.ok(calls.every(c => c.messages[0].content[0].text === 'full'));
	assert.equal(seen.length, 3);
	rule.model = 'unlisted';
	rule.fallback = 'none';
	assert.equal(await router.call('full', owner), null);
	assert.equal(seen.length, 3);
	assert.equal(calls.length, 3);
});

test('授权、绑定、策略、调用信号或实例在途中变化时放弃结果和重试', async t => {
	for (const mode of ['flag', 'owner', 'policy', 'api', 'abort', 'close']) {
		let valid = true, check;
		const signal = new AbortController();
		const { router, cfg, calls } = fixture(t, { backgroundCall: async ({ authorized }) => {
			check = authorized;
			if (mode === 'flag') cfg.ownerBrain.backgroundSiwc = false;
			if (mode === 'owner') valid = false;
			if (mode === 'policy') cfg.backgroundModels = { defaults: { fallback: 'none' } };
			if (mode === 'api') cfg.backgroundModels.defaults.api.provider = 'main';
			if (mode === 'abort') signal.abort();
			if (mode === 'close') router.close();
			return mode === 'policy' ? null : { model: 'fake', text: 'stale' };
		} });
		cfg.backgroundModels = { defaults: { api: { ...api } } };
		assert.equal(await router.call('p', { ...owner, signal: signal.signal, isOwnerCurrent: () => valid }), null);
		assert.equal(check(), false);
		assert.equal(calls.length, 0);
	}
});

for (const [change, patch] of Object.entries({
	pause: { enabled: false }, logout: { connected: false }, relogin: { generation: 2 },
	connection: { connection: 'replacement' }, choice: { preference: { model: 'custom' } }
})) test('订阅处理中授权变化不得把同一份材料发给付费 API — ' + change, async t => {
	const { router, calls } = fixture(t);
	const seen = register(t, false, service => Object.assign(service, patch));
	assert.equal(await router.call('owner material', owner), null);
	assert.equal(seen.length, 1);
	assert.equal(calls.length, 0);
});

test('既有离线状态、模型失败、冷却和超时仍可按配置重试 API', async t => {
	const { router, cfg, calls } = fixture(t);
	cfg.backgroundModels = { tasks: { extract: { api, timeoutMs: 10 } } };
	assert.equal(await router.call('p', owner), 'ordinary answer');
	const service = { generation: 1, enabled: false, connected: false, ready: () => false };
	t.after(registerSiwc(service));
	assert.equal(await router.call('p', owner), 'ordinary answer');
	Object.assign(service, { enabled: true, connected: true });
	assert.equal(await router.call('p', owner), 'ordinary answer');
	service.ready = () => { service.cooldownUntil = Date.now() + 30_000; return false; };
	assert.equal(await router.call('p', owner), 'ordinary answer');
	service.cooldownUntil = 0;
	service.ready = () => new Promise(resolve => setTimeout(() => resolve(false), 50));
	assert.equal(await router.call('p', owner), 'ordinary answer');
	assert.deepEqual(calls.map(c => c.provider), Array(5).fill(api.provider));
});

test('直看长片助手默认不转付费 API，显式配置 API 时复用分镜引用，不能跨主体或丢图', async t => {
	let attempts = 0;
	const { router, calls, cfg } = fixture(t, { backgroundCall: async () => { attempts++; return null; } });
	const image = { type: 'image', attachment: { attachmentId: 'frame' } };
	const input = { type: 'text', text: 'clip' };
	const args = { content: [input, image], systemPrompt: 'watch', authorized: () => true };
	assert.equal(await router.watchVideo(args), null);
	assert.equal(attempts, 1);
	cfg.ownerBrain.backgroundSiwc = false;
	assert.equal(await router.watchVideo(args), null);
	assert.equal(attempts, 1);
	cfg.backgroundModels = { tasks: { videoWatch: { route: 'api', api } } };
	for (const overrides of [
		{ signal: AbortSignal.abort() }, { authorized: () => false }, { authorized: () => 'owner' },
		{ content: [input, { type: 'image', data: 'frame' }] }, { content: [input, { ...image, offloaded: true }] }
	]) assert.equal(await router.watchVideo({ ...args, ...overrides }), null);
	assert.equal(calls.length, 0);
	assert.equal(await router.watchVideo(args), 'ordinary answer');
	assert.equal(calls.length, 1);
	assert.equal(calls[0].model, api.model);
	assert.equal(calls[0].messages[0].content[1], image);
	assert.match(calls[0].messages[0].content[0].text, /watch\nclip/);
});

test('后台授权变动中断原个人订阅选择，普通导入不受影响', async t => {
	const { router, calls, cfg } = fixture(t, {
		backgroundCall: async () => { cfg.ownerBrain.backgroundSiwc = false; return { text: 'stale' }; },
		response: () => { cfg.ownerBrain.backgroundSiwc = true; return reply('plain'); }
	});
	assert.equal(await router.call('p', owner), null);
	assert.equal(calls.length, 0);
	assert.equal(await router.call('p', { feature: 'import', task: 'importText' }), 'plain');
	assert.equal(calls.length, 1);
});

test('API 1200 → 8000 → 省略 maxTokens，仅在成功后按具体任务记住，重启不再浪费首轮', async t => {
	let subscription = 0;
	const { router, calls, db, create, cfg } = fixture(t, {
		response: req => Object.hasOwn(req, 'maxTokens') ? reply('partial', 'max-tokens') : reply(),
		backgroundCall: async () => { subscription++; return null; }
	});
	cfg.models = { extract: api };
	const opts = { ...owner, maxTokens: 1200 };
	assert.equal(await router.call('p', opts), 'ordinary answer');
	assert.equal(subscription, 1);
	assert.deepEqual(calls.map(c => c.maxTokens), [1200, 8000, undefined]);
	assert.deepEqual(getKv(db, 'llm.uncapped'), ['ordinary/flash/extract']);
	const next = create();
	await next.call('p', opts);
	assert.equal(calls.length, 4);
	assert.equal(Object.hasOwn(calls[3], 'maxTokens'), false);
	await next.call('p', { ...opts, task: 'reflection' });
	assert.equal(calls[4].maxTokens, 1200);
	assert.equal(router.usage().byTask.extract.failed, 2);
});

test('固定额度绝不放大，无上限仍截断时停止，普通空答不解限，推理兼容只返回 JSON', async t => {
	let mode = 'length';
	const { router, cfg, calls, db } = fixture(t, { response: () => mode === 'think'
		? [{ type: 'reasoning-delta', text: 'draft {"ok":true} end' }] : reply(mode === 'stop' ? '' : 'cut', mode) });
	const rule = { maxTokens: 300, retryTokens: 3200 };
	cfg.backgroundModels = { defaults: rule };
	assert.equal(await router.call('p'), null);
	rule.maxTokens = 'uncapped';
	assert.equal(await router.call('p'), null);
	rule.maxTokens = 'auto';
	assert.equal(await router.call('p'), null);
	mode = 'stop';
	assert.equal(await router.call('p'), null);
	assert.deepEqual(calls.map(c => c.maxTokens), [300, undefined, 1500, 3200, undefined, 1500, 3200]);
	assert.equal(getKv(db, 'llm.uncapped'), null);
	mode = 'think';
	assert.equal(await router.call('p', { thinkFallback: true }), '{"ok":true}');
});

test('严格图片只接收一次，订阅、API 各次重试共用附件，绝不降为文字', async t => {
	let uploads = 0, admitted, reject = false;
	const { router, calls, db } = fixture(t, {
		attachments: { async admitPromptContent([b]) {
			uploads++;
			return reject ? [b] : [b, { type: 'image', attachment: { attachmentId: 'frame' } }];
		} },
		backgroundCall: async req => { admitted = req.content; return null; },
		response: req => req.maxTokens === 8000 ? reply('vision') : reply('', 'length')
	});
	const opts = { ...owner, feature: 'browse', task: 'biliWatch', images: [{ data: 'data' }], strictImages: true };
	assert.equal(await router.call('p', opts), 'vision');
	assert.equal(uploads, 1);
	assert.equal(admitted[0].text, 'INPUT');
	assert.equal(calls.length, 2);
	for (const c of calls) assert.deepEqual(c.messages[0].content, [{ type: 'text', text: 'p' }, admitted[1]]);
	assert.deepEqual(getKv(db, 'llm.roomy'), ['main/default/biliWatch']);
	reject = true;
	await assert.rejects(router.call('p', opts), /附件库/);
	assert.equal(calls.length, 2);
});

test('聊天与后台共用普通模型目录，供应商报错不会带出凭据，已声明的空目录不调用', async t => {
	const { router, llm, cfg, calls } = fixture(t);
	const gateway = Object.assign(Object.create(ChatGateway.prototype), { ctx: router.ctx, getConfig: () => cfg });
	const sub = { provider: 'chatgpt-siwc', model: 'other' };
	llm.listProviders = () => [{ id: sub.provider }, { id: api.provider }];
	llm.listModels = async () => [{ id: api.model, secret: 'private' }];
	router.ctx.get = key => key === 'agentDefaultModel' ? { currentSelection: () => sub } : undefined;
	assert.deepEqual(await gateway.modelSelection(), api);
	const untrusted = { ...api, secret: 'private' };
	assert.deepEqual((await router.validateSelection(untrusted)).selection, api);
	assert.deepEqual(await gateway.validateChatModelCandidate(untrusted), api);
	llm.resolveCallConfig = () => sub;
	assert.equal((await router.validateSelection(api)).ok, false);
	assert.equal(await gateway.validateChatModelCandidate(api), null);
	llm.resolveCallConfig = () => { throw new Error('private'); };
	assert.doesNotMatch(JSON.stringify(await router.validateSelection(api)), /private/);
	llm.listModels = llm.resolveCallConfig;
	assert.doesNotMatch(JSON.stringify(await router.validateSelection(api)), /private/);
	llm.listProviders = () => [{ id: sub.provider }];
	cfg.backgroundModels = { defaults: { api } };
	assert.equal(await router.call('text'), null);
	assert.equal(calls.length, 0);
});

test('宿主默认和功能选项都不能绕过订阅门禁，导入识图仍可独立指定 API', async t => {
	const sub = { provider: 'chatgpt-siwc', model: 'x' };
	const { router, cfg, llm, calls } = fixture(t, { host: sub });
	llm.listProviders = () => [{ id: sub.provider }];
	cfg.models = { dream: sub };
	assert.equal(await router.call('p', { feature: 'dream' }), null);
	assert.equal(router.hostDefault(), null);
	assert.equal((await router.validateSelection(sub)).ok, false);
	assert.equal(calls.length, 0);
	llm.listProviders = () => [{ id: 'main' }, { id: 'ordinary' }];
	const opts = { feature: 'import', task: 'importVision', strictImages: true };
	cfg.models.import = api;
	await router.call('p', opts);
	assert.equal(calls.at(-1).model, api.model);
	cfg.backgroundModels = { tasks: { importVision: { api: normal } } };
	await router.call('p', opts);
	assert.equal(calls.at(-1).model, normal.model);
});

test('未配置宿主默认时，不凭目录顺序把材料发给第一家，即使明确允许宿主回退', async t => {
	const { router, llm, cfg, calls } = fixture(t, { host: null });
	llm.listModels = () => [{ id: 'first' }];
	assert.equal(await router.call('private', { feature: 'import', task: 'importHistory' }), null);
	cfg.backgroundModels = { defaults: { api: { provider: 'removed', model: 'missing' }, hostFallback: true } };
	assert.equal(await router.call('private'), null);
	assert.equal(calls.length, 0);
	router.ctx.get = key => key === 'agentDefaultModel' ? { currentSelection: () => normal } : undefined;
	assert.equal(await router.call('private'), 'ordinary answer');
	assert.deepEqual(calls.map(c => c.provider), [normal.provider]);
});

test('视觉导入不会碰巧选中其它供应商，失败不去图或改用第二家', async t => {
	const image = { type: 'image', attachment: { attachmentId: 'visual' } };
	const { router, cfg, calls, llm } = fixture(t, {
		attachments: { admitPromptContent: async ([first]) => [first, image] },
		response: () => [{ type: 'error' }]
	});
	const opts = { feature: 'import', task: 'importVision', images: [{ data: 'synthetic' }], strictImages: true };
	llm.listProviders = () => [{ id: 'aliyun' }, { id: 'main' }, { id: 'ordinary' }];
	await assert.rejects(router.call('question', opts), /调用失败/);
	assert.equal(calls[0].provider, 'main');
	cfg.backgroundModels = { tasks: { importVision: { api } } };
	await assert.rejects(router.call('question', opts), /调用失败/);
	assert.equal(calls[1].provider, api.provider);
	assert.equal(calls.length, 2);
	assert.ok(calls.every(c => c.messages[0].content[1] === image));
	llm.listProviders = () => [{ id: 'aliyun' }];
	await assert.rejects(router.call('question', opts), /没有可用/);
	assert.equal(calls.length, 2);
});

test('上游取消后中止，不换供应商，不把流错误里的输入留在设置页', async t => {
	const { router, calls, cfg } = fixture(t, { response: () => reply('secret', 'aborted') });
	cfg.models = { dream: api };
	assert.equal(await router.call('p', { feature: 'dream' }), null);
	assert.equal(calls.length, 1);
	assert.doesNotMatch(router.lastError, /secret/);
});

test('后台设置按任务列出继承、订阅与宿主回退，最近回执来自实际调用', async t => {
	const { router, cfg, create, calls } = fixture(t, {
		backgroundCall: async () => null,
		response: req => req.provider === 'ordinary' ? reply('partial', 'error') : reply()
	});
	cfg.models = { diary: api, import: api, browse: api };
	cfg.backgroundModels = {
		defaults: { api: normal, model: 'preferred' },
		features: { diary: { reasoningEffort: 'medium' } },
		tasks: { weekly: { fallback: 'api', model: 'custom' }, diary: { hostFallback: false } }
	};
	const read = async llmRouter => {
		let data;
		await handleSettingsRoute({ path: '/models/state', method: 'GET', deps: { llmRouter, getConfig: () => cfg },
			send(_, result) { data = result; } });
		return data;
	};
	const task = (data, id) => data.background.tasks.find(t => t.id === id);
	const first = await read(router);
	assert.equal(first.background.tasks.length, TASKS.length);
	assert.equal(task(first, 'weekly').last, undefined);
	assert.equal(calls.length, 0);
	assert.deepEqual(task(first, 'weekly').sources, {
		route: 'preset', model: 'task', reasoningEffort: 'feature', api: 'legacy', fallback: 'task', hostFallback: 'preset'
	});
	assert.deepEqual(task(first, 'weekly').apiChain.map(m => m.model), [api.model, normal.model]);
	assert.deepEqual(task(first, 'diary').apiChain.map(m => m.model), [api.model]);
	assert.deepEqual(task(first, 'importVision').apiChain.map(m => m.model), [api.model]);
	assert.deepEqual(task(first, 'biliWatch').apiChain.map(m => m.model), [api.model, normal.model]);
	assert.deepEqual(task(first, 'biliWatch').strictApiChain.map(m => m.model), [api.model]);
	assert.equal(task(first, 'importVision').rule.route, 'api');
	const before = Date.now();
	await router.call('PRIVATE', { feature: 'diary', task: 'weekly', ownerScope: 'owner' });
	assert.deepEqual(calls.map(c => c.model), [api.model, normal.model]);
	const data = await read(router);
	const last = task(data, 'weekly').last;
	assert.ok(last.at >= before && last.at <= Date.now());
	assert.equal(last.model, normal.model);
	assert.equal(last.route, 'api');
	assert.equal(last.failed, false);
	assert.equal(task(data, 'diary').last, undefined);
	const call = task(data, 'weekly').call;
	assert.deepEqual([call.route, call.provider, call.model, call.tier, call.cause, call.status],
		['api', normal.provider, normal.model, 'host', 'host', 'success']);
	assert.ok(call.at >= before && call.at <= last.at && call.finishedAt >= last.at);
	const reloaded = task(await read(create()), 'weekly');
	assert.equal(reloaded.last, undefined);
	assert.deepEqual(reloaded.call, call);
	assert.deepEqual((await read(create())).background.features.find(f => f.id === 'diary').call, call);
	assert.equal(task(data, 'diary').call, undefined);
	assert.doesNotMatch(JSON.stringify(data), /PRIVATE|ordinary answer/);

	let ModelsPane;
	const h = (type, props, ...children) => ({ type, ...props, children: children.flat() });
	const react = {
		createElement: h, useCallback: f => f, useEffect() {},
		useState: v => [v === null ? data : v, () => {}]
	};
	const ui = { h, Row: props => props, Group: (props, ...kids) => h('group', props, ...kids),
		Select: props => props, Button: () => null, Input: () => null, Muted: String, localTime: String };
	const load = ({ factory }) => { ({ ModelsPane } = factory(() => react)); };
	runInNewContext(readFileSync(new URL('../lib/client.models.js', import.meta.url), 'utf8'), { window: { __ModuleLoader__: { load } } });
	const pane = ModelsPane({ section: 'models', ui });
	const bg = pane.type(pane).children[0];
	const rows = () => bg.type(bg).children.find(n => n?.type === 'details').children;
	const weekly = rows().find(n => n?.title === '压缩成周记');
	assert.match(weekly.hint, /本人订阅 custom.*→ API ordinary.*→ 宿主默认 main/);
	assert.match(weekly.meta, new RegExp(call.at + '.*普通 API.*宿主回退.*default.*返回正文'));
	task(data, 'weekly').subscription = { missingPreference: true };
	assert.match(rows().find(n => n?.title === '压缩成周记').hint, /未设置订阅偏好.*→ API ordinary/);
	task(data, 'weekly').subscription = { model:'picked', reasoningEffort:'high' };
	assert.match(rows().find(n => n?.title === '压缩成周记').hint, /picked \/ high/);
	task(data, 'biliWatch').imageSubscription = { unsupported: true };
	assert.match(rows().find(n => n?.title === 'B 站观看与感受').hint, /看图 目录不支持/);
	assert.equal(rows().find(n => n?.title === '导入图片识别').hint, 'API ordinary / flash');
	assert.match(rows().find(n => n?.title === 'B 站观看与感受').hint, /常规请求 API ordinary.*→ 宿主默认 main.*严格看图 API ordinary \/ flash$/);
	assert.match(rows().find(n => n?.title === '长视频看片笔记').hint, /→ 只取抽样材料/);
	data.background.enabled = false;
	assert.equal(rows().find(n => n?.title === '长视频看片笔记').hint, '只取抽样材料');
	assert.doesNotMatch(rows().find(n => n?.title === '压缩成周记').hint, /订阅/);
});
