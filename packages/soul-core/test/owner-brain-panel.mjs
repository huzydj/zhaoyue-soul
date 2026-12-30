import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCoreSettings } from '../lib/core-settings.js';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { beginModelCall } from '../lib/model-history.js';
import { runInNewContext } from 'node:vm';
import { fishSoulConfigSchema } from '../lib/config-schema.js';
import { readOwnerBrain, recordBrain } from '../lib/owner-brain.js';
import { registerSiwc } from '../lib/siwc-gate.js';
import { panelOverview } from '../lib/panel/overview.js';
import { handleSettingsRoute } from '../lib/panel/routes/settings.js';
import { importDshPackage } from '../../shared/hostdeps.mjs';

const defaults = { route: 'siwc', effort: 'high' };
const apiModel = { provider: 'openai', model: 'gpt-6.2-sol', reasoningEffort: 'high' };
const last = { route: 'api', reason: '本轮使用常规 API', at: 1800000000000 };

function settings() {
	const config = { masterQqUin: '123', chatModels: { private: apiModel }, other: 'unrelated' };
	const patches = [];
	const deps = {
		db: { prepare: () => ({ all: () => [], get: () => undefined }) },
		gateway: { masterQq: () => config.masterQqUin, syncLiveChatModels: () => assert.fail('修改了 API 选择') },
		getConfig: () => config,
		saveConfig(patch) { patches.push(patch); Object.assign(config, patch); }
	};
	async function call(body, sameOrigin = true, contentType = 'application/json') {
		let response;
		const get = body === undefined;
		assert.equal(await handleSettingsRoute({
			deps, method: get ? 'GET' : 'POST', path: get ? '/behavior/state' : '/chat-models/config',
			req: { headers: { 'content-type': contentType } }, sameOrigin: () => sameOrigin,
			readBody: async () => JSON.stringify(body), send(status, data) { response = { status, ...data }; }
		}), true);
		return response;
	}
	return { deps, call, config, patches };
}

test('未指定主脑路由时，部分配置与宿主默认一致，显式无效路由只用普通 API', async () => {
	const schema = await importDshPackage('schemastery');
	const parse = fishSoulConfigSchema(schema.default ?? schema);
	for (const ownerBrain of [{}, { route: null }, { fallbackApi: apiModel }, { desktopEffort: 'low' }, { backgroundSiwc: false }]) {
		assert.deepEqual(readOwnerBrain({ ownerBrain }), readOwnerBrain(parse({ ownerBrain })));
		const { call, config } = settings();
		config.ownerBrain = ownerBrain;
		assert.equal((await call()).chatModels.ownerBrain.route, 'siwc');
	}
	for (const invalid of ['invalid', '', false, 1])
		assert.equal(readOwnerBrain({ ownerBrain: { route: invalid } }).route, 'api');
});

test('主脑切换仅保存路由和 Neon 档位，面板与概览共用缺省值和新选择', async () => {
	const schema = await importDshPackage('schemastery');
	const parse = fishSoulConfigSchema(schema.default ?? schema);
	assert.deepEqual(parse({}).ownerBrain, defaults);
	assert.equal(parse({}).desktopPet.share, undefined);
	const share = { route:'api', api:{provider:'example', model:'vision'}, fallback:false };
	assert.deepEqual(parse({desktopPet:{share}}).desktopPet.share, share);
	assert.deepEqual(parse({ ownerBrain: { route: 'acp' } }).ownerBrain, { route: 'acp', effort: 'high' });
	const { deps, call, config, patches } = settings();
	const first = (await call()).chatModels;
	assert.equal(first.ownerBrain.route, defaults.route);
	assert.equal(first.ownerBrain.effort, defaults.effort);
	assert.equal(typeof first.ownerBrain.available, 'boolean');
	let expected = defaults;
	for (const [route, effort] of [['acp', 'low'], ['acp', 'medium'], ['acp', 'high'], ['acp', 'xhigh'], ['api', 'xhigh'], ['siwc', 'xhigh']]) {
		const ownerBrain = { route, effort };
		const saved = await call({ ownerBrain, expected });
		assert.equal(saved.ok, true);
		assert.deepEqual(patches.at(-1), { ownerBrain });
		const state = (await call()).chatModels;
		assert.deepEqual(state.ownerBrain, saved.ownerBrain);
		assert.deepEqual(state.siwc, first.siwc);
		assert.deepEqual(state.config, first.config);
		const overview = panelOverview(deps, {}).models;
		assert.deepEqual(overview.ownerBrain, state.ownerBrain);
		assert.equal(overview.subscriptionSelected, true);
		expected = ownerBrain;
	}
	assert.deepEqual(config.chatModels, { private: apiModel });
	assert.equal(config.other, 'unrelated');
	assert.equal(patches.length, 6);
});

test('拒绝跨域、错误格式、混合设置、伪造运行状态和过期选择', async () => {
	const { call, patches } = settings();
	const body = { ownerBrain: { route: 'acp', effort: 'high' } };
	assert.equal((await call(body, false)).status, 403);
	assert.equal((await call(body, true, 'text/plain')).status, 415);
	for (const ownerBrain of [null, [], {}, { route: 'acp' }, { effort: 'high' }, { ...defaults, route: 'invalid' },
		{ ...defaults, effort: ['high'] }, { ...defaults, effort: 'max' }, { ...defaults, available: true }, { ...defaults, last }])
		assert.equal((await call({ ownerBrain })).ok, false);
	assert.equal((await call({ ...body, private: apiModel })).ok, false);
	assert.equal((await call({ ...body, expected: { ...defaults, effort: 'low' } })).ok, false);
	assert.equal((await call({ ...body, expected: { ...defaults, route: 'api' } })).ok, false);
	assert.equal(patches.length, 0);
});

// Render the actual lazy chunks with a minimal synchronous view and synthetic state.
function view(ownerBrain, accept = true, ownerPreferences, modelState = {}) {
	const calls = [], dialogs = [];
	const h = (type, props, ...kids) => ({ type, ...props, kids: kids.flat() });
	const data = { chatModels: { ownerBrain, ownerPreferences, siwc: { available: true, connected: true, enabled: true }, ...modelState } };
	const react = {
		createElement: h, useEffect() {}, useCallback: fn => fn,
		useState: initial => [initial === null ? data : initial, () => {}]
	};
	const ui = {
		h, Group: (props, ...kids) => h('group', props, ...kids), Row: (props, ...kids) => h('row', props, ...kids),
		Seg: 'seg', Select: props => h('select', props), Muted: value => value, localTime: String,
		Button: (props, label) => h('button', props, label),
		useConfirm: () => [async details => { dialogs.push(details); return accept; }, null],
		hoursLabel: String, casualLabel: String, morningLabel: String
	};
	function load(name) {
		let chunk;
		const loader = { load({ factory }) { chunk = factory(() => react); } };
		runInNewContext(readFileSync(new URL('../lib/client.' + name + '.js', import.meta.url), 'utf8'),
			{ window: { __ModuleLoader__: loader } });
		return chunk;
	}
	const api = async (...args) => { calls.push(structuredClone(args)); return { ok: true }; };
	const pane = load('behavior').BehaviorPane({ section: 'models', ui, api, notify() {} });
	const models = pane.type(pane).kids.find(n => n?.type?.name === 'ChatModels');
	const items = models.type(models).kids;
	const selector = label => items[0].kids.flatMap(k => k?.kids ?? []).find(k => k?.label === label);
	function overview(section, subscriptionSelected = true) {
		const models = { ownerBrain, subscriptionSelected, enabled: true, connected: true, api: apiModel, subscription: { model: 'gpt-6.3-astra' } };
		const tab = load('overview').OverviewPane({ section, ui, data: { at: last.at, models, host: {}, qq: {} } });
		return JSON.stringify(tab.type(tab));
	}
	return { selector, items, calls, dialogs, overview };
}

test('主脑设置展示三个选项，切换到 Neon 前说明数据范围，取消不保存', async () => {
	const declined = view(defaults, false);
	const toggle = declined.selector('主脑选择');
	assert.deepEqual(Array.from(toggle.options, o => o.value), ['siwc', 'acp', 'api']);
	assert.equal(toggle.value, 'siwc');
	assert.equal(declined.selector('Neon 思考强度'), undefined);
	await toggle.onChange('acp');
	assert.match(declined.dialogs[0].description, /Google.*历史.*记忆/);
	assert.equal(declined.calls.length, 0);
	const accepted = view(defaults);
	await accepted.selector('主脑选择').onChange('acp');
	assert.deepEqual(accepted.calls, [
		['POST', '/chat-models/config', { ownerBrain: { route: 'acp', effort: 'high' }, expected: defaults }],
		['GET', '/behavior/state']
	]);
});

test('Neon 档位与订阅授权分开，最近请求和不可用时的备用 API 可见', async () => {
	const state = { route: 'acp', effort: 'high' };
	const panel = view({ ...state, available: false, last });
	const effort = panel.selector('Neon 思考强度');
	assert.deepEqual(Array.from(effort.options, o => o.value), ['low', 'medium', 'high', 'xhigh']);
	assert.equal(effort.value, 'high');
	assert.equal(panel.items.find(n => n?.type?.name === 'Subscription').preferred, false);
	assert.match(JSON.stringify(panel.items[0]), /无法使用 agy.*常规 API/);
	assert.match(panel.overview('overview'), /Neon（ACP） · agy 未就绪，按规则回退 API/);
	assert.match(panel.overview('cache'), /最近请求.*本轮使用常规 API/);
	assert.match(panel.overview('cache'), /Neon 自行管理上下文.*手动 \/compact 使用备用 API/);
	await effort.onChange('medium');
	assert.deepEqual(panel.calls[0][2], { ownerBrain: { route: 'acp', effort: 'medium' }, expected: state });
	await panel.selector('主脑选择').onChange('api');
	assert.deepEqual(panel.calls[2][2], { ownerBrain: { route: 'api', effort: 'high' }, expected: state });
	assert.equal(panel.dialogs.length, 0);
	assert.match(view({ ...state, available: true }).overview('overview'), /Neon（ACP） · high/);
	assert.match(view(defaults).overview('overview'), /订阅优先 · gpt-6.3-astra/);
	assert.match(view(defaults).overview('cache'), /摘要跟随主聊/);
	assert.doesNotMatch(view(defaults).overview('overview', false), /订阅优先/);
	assert.match(view({ ...state, route: 'api' }).overview('overview'), /API · gpt-6.2-sol/);
});

test('主脑配置支持保存和清空 acpModel 与 fallbackApi，拒绝 Astra 或订阅作为备用 API', async () => {
	const { call, config } = settings();
	const savedAcp = await call({ ownerBrain: { route: 'acp', effort: 'high', acpModel: 'gemini-4.5-pro' }, expected: defaults });
	assert.equal(savedAcp.ok, true);
	assert.equal(savedAcp.ownerBrain.acpModel, 'gemini-4.5-pro');
	const savedFallback = await call({
		ownerBrain: { route: 'siwc', effort: 'high', acpModel: '', fallbackApi: { provider: 'openai', model: 'gpt-6.2-sol', reasoningEffort: 'medium' } },
		expected: { route: 'acp', effort: 'high' }
	});
	assert.equal(savedFallback.ok, true);
	assert.equal(savedFallback.ownerBrain.acpModel, undefined);
	assert.deepEqual(savedFallback.ownerBrain.fallbackApi, { provider: 'openai', model: 'gpt-6.2-sol', reasoningEffort: 'medium' });
	assert.equal((await call({ ownerBrain: { route: 'siwc', effort: 'high', fallbackApi: { provider: 'openai', model: 'gpt-6.3-astra' } } })).ok, false);
	assert.equal((await call({ ownerBrain: { route: 'siwc', effort: 'high', fallbackApi: { provider: 'chatgpt-siwc', model: 'gpt-6.2-sol' } } })).ok, false);
	const cleared = await call({ ownerBrain: { route: 'siwc', effort: 'high', fallbackApi: null }, expected: { route: 'siwc', effort: 'high' } });
	assert.equal(cleared.ok, true);
	assert.equal(config.ownerBrain.fallbackApi, null);
});

test('修改单项不锁定路由，按字段恢复继承保留授权和其他设置，过期页面无法覆盖', async t => {
	const base = mkdtempSync(join(tmpdir(), 'owner-prefs-'));
	const env = process.env.DSH_HOME;
	process.env.DSH_HOME = base;
	t.after(() => {
		if (env === undefined) delete process.env.DSH_HOME;
		else process.env.DSH_HOME = env;
		rmSync(base, { force: true, recursive: true });
	});
	const file = join(base, 'fish-soul-config.json');
	writeFileSync(file, JSON.stringify({ other: 'private', ownerBrain: { route: 'api', backgroundSiwc: false } }), { mode: 0o600 });
	const { deps, call } = settings();
	Object.assign(deps, createCoreSettings({ ownerBrain: { route: 'acp', effort: 'high', backgroundSiwc: true } }, () => {}));
	const first = (await call()).chatModels.ownerPreferences;
	assert.deepEqual(first.overrides, ['route']);
	assert.equal(first.base.route, 'acp');
	assert.ok(!JSON.stringify(first).includes('private'));
	assert.ok((await call({ ownerBrain: { route: 'api', effort: 'high', roomEffort: 'low' } })).ok);
	const disk = () => JSON.parse(readFileSync(file, 'utf8'));
	assert.deepEqual(disk().ownerBrain, { route: 'api', backgroundSiwc: false, roomEffort: 'low' });
	const reset = { inheritOwnerSetting: 'route', expected: first.revision };
	assert.equal((await call(reset)).ok, false);
	const active = (await call()).chatModels.ownerPreferences;
	reset.expected = active.revision;
	for (const field of ['__proto__', 'backgroundSiwc', 'effort', 'other']) {
		assert.equal((await call({ ...reset, inheritOwnerSetting: field })).ok, false);
	}
	assert.equal((await call(reset, false)).status, 403);
	assert.equal((await call(reset, true, 'text/plain')).status, 415);
	assert.equal((await call({ ...reset, ownerBrain: defaults })).ok, false);
	const result = await call(reset);
	assert.equal(result.ownerBrain.route, 'acp');
	assert.deepEqual(disk(), { other: 'private', ownerBrain: { backgroundSiwc: false, roomEffort: 'low' } });
	assert.deepEqual((await call()).chatModels.ownerPreferences.overrides, ['roomEffort']);
	assert.equal((await call(reset)).ok, false);
});

test('恢复主脑继承也显示第三方数据提示并校验修订号', async () => {
	const state = { route: 'api', effort: 'high' };
	const info = { overrides: ['route'], base: { ...state, route: 'acp' }, revision: 'rev' };
	for (const accepted of [false, true]) {
		const panel = view(state, accepted, info);
		const details = panel.items[0].kids.find(k => k?.type === 'details');
		await details.kids.find(k => k?.title === '主脑选择').kids[0].onClick();
		assert.match(panel.dialogs[0].description, /Google.*历史.*记忆/);
		if (accepted) assert.deepEqual(panel.calls[0][2], { inheritOwnerSetting: 'route', expected: 'rev' });
		else assert.equal(panel.calls.length, 0);
	}
});

test('本机文件已撤销桌宠共享授权时，旧面板无法覆盖', t => {
	const home = mkdtempSync(join(tmpdir(), 'screen-grant-'));
	const old = process.env.DSH_HOME;
	process.env.DSH_HOME = home;
	t.after(() => {
		if (old === undefined) delete process.env.DSH_HOME;
		else process.env.DSH_HOME = old;
		rmSync(home, { force:true, recursive:true });
	});
	const file = join(home, 'fish-soul-config.json');
	const grant = { route:'api', api:{provider:'example', model:'vision'}, fallback:false };
	const settings = createCoreSettings({ desktopPet:{share:grant} }, () => {});
	const revoked = { desktopPet:{share:{route:'follow', api:null, fallback:false}} };
	writeFileSync(file, JSON.stringify(revoked));
	assert.throws(() => settings.saveConfig({ desktopPet:{share:grant} }), /共享授权已变动/);
	assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), revoked);
});

test('主聊、桌宠、房间使用同一主会话，配置顺序与实际请求记录独立', async t => {
	const { deps, config, call } = settings();
	const session = { provider: 'custom', model: 'session-model', reasoningEffort: 'medium' };
	const fallbackApi = { provider: 'openai', model: 'fallback-model', reasoningEffort: 'high' };
	config.chatModels.overrides = [
		{ channelId: 'private:123', provider: 'old', model: 'legacy-qq' },
		{ channelId: 'owner:master', ...session }
	];
	deps.gateway.ownerBindingTarget = () => 'owner:master';
	config.ownerBrain = { route: 'siwc', fallbackApi, desktopEffort: 'low', roomEffort: 'high' };
	t.after(registerSiwc({ preference: { model: 'owner-choice', reasoningEffort: 'medium' } }));
	const read = async () => (await call()).chatModels;
	const first = await read();
	assert.equal(first.ownerBrain.last, undefined);
	assert.equal(first.lastVision, null);
	assert.equal(first.chats.filter(c => c.primary).length, 1);
	assert.equal(first.chats.find(c => c.primary).channelId, 'owner:master');
	assert.equal(first.chats.find(c => c.sharedOwner).override.model, 'legacy-qq');
	assert.equal(panelOverview(deps, {}).models.api.model, session.model);
	assert.deepEqual(first.routes.main.map(m => m.model), ['owner-choice', fallbackApi.model, session.model]);
	assert.deepEqual(first.routes.bili, first.routes.main);
	assert.deepEqual(first.routes.main.map(m => m.tier), ['primary', 'fallback', 'session']);
	assert.deepEqual(first.routes.desktop.map(m => m.reasoningEffort), ['low', 'low', 'low']);
	assert.deepEqual(first.routes.room.map(m => m.reasoningEffort), ['high', 'high', 'high']);
	assert.deepEqual(first.routes.screen.map(m => m.model), ['owner-choice']);
	const render = cm => JSON.stringify(view(cm.ownerBrain, true, undefined, cm).items);
	assert.match(render(first), /首选.*owner-choice.*显式备用.*fallback-model.*会话 API.*session-model/);
	assert.match(render(first), /本次启动后尚无请求记录/);
	assert.doesNotMatch(render(first), /legacy-qq|主人 QQ 主会话|gpt-6.2-sol 高/);
	recordBrain('api', '第一备用不可用', deps.gateway, 'room', { ...session, input: 'SECRET', sessionId: 'PRIVATE' }, 'session');
	delete config.masterQqUin;
	deps.gateway.desktopPetStatus = () => ({ targetHost: 'SECRET', lastVision: {
		at: 1800000000000, route: 'api', tier: 'fallback', provider: 'fixture',
		model: 'image-1', reason: '订阅未连接'
	} });
	config.ownerBrain = { route: 'acp', acpModel: 'custom-agent', fallbackApi };
	const next = await read();
	assert.equal(next.routes.main[0].model, 'custom-agent');
	assert.equal(next.routes.main[2].model, session.model);
	assert.deepEqual(next.routes.screen, []);
	assert.deepEqual(next.routes.bili, [{ tier: 'session', route: 'api', ...session }]);
	assert.match(render(next), /B 站主人私信.*跳过 ACP/);
	assert.match(render(next), /最近共享请求.*显式备用.*image-1.*订阅未连接/);
	assert.match(render(next), /最近主聊请求.*房间.*session-model.*第一备用不可用/);
	assert.doesNotMatch(JSON.stringify(next), /SECRET|PRIVATE/);
	assert.equal((await settings().call()).chatModels.ownerBrain.last, undefined);
	const db = new DatabaseSync(':memory:');
	db.exec('CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT)');
	t.after(() => db.close());
	deps.gateway.db = db;
	beginModelCall(db, 'web', { route: 'siwc', model: 'gpt-6.3-astra', reasoningEffort: 'high' })('success');
	beginModelCall(db, 'task.mood', { route: 'siwc', model: 'gpt-6.2-sol' })('success');
	const complete = beginModelCall(db, 'companion', { route: 'api', model: 'image-1', tier: 'fallback', cause: 'vision' });
	const pending = render(await read());
	assert.match(pending, /Web 主聊 · 推理成功.*gpt-6.3-astra.*high/);
	assert.match(pending, /桌宠共享视觉 · 请求中.*显式备用.*image-1/);
	assert.doesNotMatch(pending, /后台 · 判断心情/);
	complete('failed');
	assert.match(render(await read()), /桌宠共享视觉 · 推理失败.*首选视觉模型不可用/);
	assert.equal(panelOverview(deps, {}).models.ownerBrain.calls, undefined);
	config.ownerBrain.route = 'api';
	assert.deepEqual((await read()).routes.main.map(m => m.model), [session.model]);
	assert.deepEqual((await read()).routes.screen, []);
	config.desktopPet = { share: { route: 'follow', api: fallbackApi } };
	assert.deepEqual((await read()).routes.screen, []);
	config.desktopPet.share.api = session;
	assert.deepEqual((await read()).routes.screen.map(m => m.model), [session.model]);
	config.desktopPet.share = { route: 'siwc', api: fallbackApi, fallback: true };
	assert.deepEqual((await read()).routes.screen.map(m => m.model), ['owner-choice', fallbackApi.model]);
	config.ownerBrain = { route: 'acp', fallbackApi: session };
	assert.deepEqual((await read()).routes.main.map(m => m.route), ['acp', 'api']);
	delete config.ownerBrain.fallbackApi;
	assert.deepEqual((await read()).routes.main.map(m => m.tier), ['primary', 'session']);
	config.chatModels = {};
	config.desktopPet = {};
	config.ownerBrain = { route: 'api' };
	assert.deepEqual((await read()).routes.screen, []);
});
