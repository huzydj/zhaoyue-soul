import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../lib/client.behavior.js', import.meta.url), 'utf8');
const sol = { provider: 'openai', model: 'gpt-6.2-sol', reasoningEffort: 'high' };
const disconnected = { available: true, mainForwardConfigured: true, weeklyPercent: 20, connected: false, enabled: false, pending: false };
const connecting = { ...disconnected, pending: true };
const ready = { ...disconnected, connected: true, modelReady: true, confirmationId: 'fixture',
	catalog: [{ id: sol.model, reasoningEfforts: ['high'] }] };
const redirect = 'http://127.0.0.1:23456/auth/callback';
const authorizationUrl = 'https://auth.openai.com/api/accounts/authorize?redirect_uri=' + encodeURIComponent(redirect);
const link = { authorizationUrl, port: 23456 };
const forwarded = { ...link, forwarded: true };
const main = '主力机连接 ChatGPT';

// Mount the actual models page with deterministic API replies and virtual timers.
function panel(status = disconnected, owner = sol, section = 'Subscription') {
	const calls = [], replies = [], prompts = [], dialogs = [], messages = [], timers = new Map();
	const api = async (method, path, body) => {
		calls.push([method, path, structuredClone(body)]);
		return replies.shift();
	};
	const h = (type, props, ...children) => ({ type, ...props, children: children.flat() });
	const ui = { h, Group: (props, ...kids) => h('group', props, ...kids), Row: (props, ...kids) => h('row', props, ...kids),
		Button: (props, text) => h('button', props, text), Select: (props, ...opts) => h('select', props, ...opts),
		Check: 'check', Switch: 'switch', Muted: s => s, useConfirm: () => [async details => { dialogs.push(details); return prompts.shift(); }, null] };
	let cursor, values, effects, BehaviorPane;
	const react = {
		createElement: h, useCallback: fn => fn,
		useState(initial) {
			const state = values, index = cursor++;
			if (!(index in state)) state[index] = initial;
			return [state[index], value => { state[index] = value; }];
		},
		useEffect(run, deps) {
			if (!effects) return;
			const i = cursor++, prev = effects[i];
			if (prev && deps.every((v, j) => v === prev.deps[j])) return;
			prev?.cleanup?.();
			effects[i] = { deps, cleanup: run() };
		}
	};
	const schedule = (fn, time) => { timers.set(time, fn); return time; };
	const clear = time => timers.delete(time);
	const load = ({ factory }) => { ({ BehaviorPane } = factory(() => react)); };
	runInNewContext(source, { window: { __ModuleLoader__: { load } }, URL,
		setInterval: schedule, clearInterval: clear, setTimeout: schedule, clearTimeout: clear });
	const data = { chatModels: { siwc: status, desktopShare: { route:'follow', api:null, fallback:false }, chats: [
		{ channelId: 'private:1', primary: true, resolved: owner, override: owner },
		{ channelId: 'private:2', title: '其他私聊' }, { channelId: 'group:1', title: '群聊' },
		{ channelId: 'douyin-group:1', title: '抖音群' }
	], providers: [{ id: 'openai', models: [{ id: sol.model, image:true, reasoningEfforts: ['high'] }, { id:'text-only', image:false }, { id: 'api-astra', astra: true }] },
		{ id: 'chatgpt-siwc', models: [{ id: sol.model }] }] } };
	const render = (node, state, hooks) => {
		cursor = 0; values = state; effects = hooks;
		return node.type(node);
	};
	const view = render(BehaviorPane({ section: 'models', ui, api, notify: m => messages.push(m) }), [data]);
	const models = render(view.children.find(n => n?.type?.name === 'ChatModels'), []);
	const sub = models.children.find(n => n?.type?.name === section);
	const state = [], hooks = [];
	const draw = () => render(sub, state, hooks);
	function* walk(node) {
		if (!node?.children) return;
		yield node;
		for (const kid of node.children) yield* walk(kid);
	}
	const nodes = type => [...walk(draw())].filter(n => n.type === type);
	const button = name => nodes('button').find(b => b.children[0] === name);
	const select = label => nodes('select').find(s => s['aria-label'] === label);
	function choose(label, value) {
		const s = select(label);
		assert.ok(s && !s.disabled && s.children.some(o => o?.value === value && !o.disabled), label + ' ' + value);
		s.onChange({ target: { value } });
	}
	async function click(name, siwc, extra = {}) {
		const b = button(name);
		assert.ok(b && !b.disabled, name);
		if (siwc) replies.push({ ok: true, siwc, ...extra });
		await b.onClick();
		draw();
	}
	return { calls, prompts, dialogs, messages, click, button, timers, nodes, select, choose, models: [...walk(models)],
		update(siwc) { sub.status = siwc; draw(); },
		async tick(siwc) { replies.push({ ok: !!siwc, siwc }); await timers.get(2000)(); draw(); },
		unmount() { for (const hook of hooks) hook?.cleanup?.(); },
		expire() { timers.get(300000)(); draw(); } };
}

test('观测行按北京时间显示触限，手动更新只读本机并区分 QQ 接口回执',async()=>{
	const since=Date.parse('2026-12-17T19:00:00Z');
	const status={...ready, enabled:true, observation:{since}, health:{qqConfigured:false,
		lastScopeLabel:'后台 · 判断心情', lastRoute:'siwc', lastModel:'gpt-6.2-sol'}};
	const p=panel(status);
	assert.ok(p.nodes('row').some(r=>/未配置主人 QQ/.test(r.meta)));
	assert.ok(p.nodes('row').some(r=>/跨入口最近订阅成功.*后台 · 判断心情.*gpt-6.2-sol/.test(r.meta)));
	assert.ok(!p.nodes('row').some(r=>/最近使用/.test(r.meta)));
	await p.click('更新观测',{...status,observation:{since,firstLimitAt:since+3600000,lastLimitAt:since+7200000,notice:'muted'},
		health:{qqConfigured:true,qqConnected:true,notice:'sent',failureAt:since+3600000,message:'触限',fallbackAt:since+7200000}});
	assert.ok(p.nodes('row').some(r=>r.title==='触限' && /04:00:00.*05:00:00.*费用.*QQ 接口已接受/.test(r.meta)));
	assert.deepEqual(p.calls,[['GET','/siwc/status',undefined]]);
	const observed=p.nodes('row').find(r=>String(r.title).startsWith('首次触限'));
	assert.match(observed.title,/04:00:00/);
	assert.match(observed.meta,/03:00:00.*05:00:00.*账户额度/);
});

test('重连启用前显示保留的订阅选型，目录缺失时说明回退', async () => {
	const preference = { model: 'fixture-model', reasoningEffort: 'medium' };
	const p = panel({ ...ready, preference });
	p.prompts.push(false);
	await p.click('确认设置并启用');
	assert.match(p.dialogs.at(-1).description, /fixture-model/);
	assert.match(p.dialogs.at(-1).description, /未匹配.*备用 API/);
	assert.ok(p.nodes('row').some(r => /保留.*模型/.test(r.meta)));
	assert.equal(p.calls.length,0);
});

test('未配置自动转发时只显示通用登录方式，无需 Windows 主力机', async () => {
	const p = panel({ ...disconnected, mainForwardConfigured: false });
	assert.equal(p.button(main), undefined);
	assert.equal(p.button('开始登录').variant, 'primary');
	await p.click('开始登录', { ...connecting, mainForwardConfigured: false }, link);
	assert.deepEqual(p.calls[0], ['POST', '/siwc/login', {}]);
	assert.equal(p.nodes('code').length, 1);
	assert.match(p.nodes('check')[0].label, /网关所在电脑/);
});

test('主力机转发就绪后只在发起页显示登录链接，连接后停止轮询，启用需本人确认当前授权', async () => {
	const p = panel();
	assert.equal(p.button(main).variant, 'primary');
	assert.ok(p.button('其他电脑'));
	assert.match(p.nodes('row').at(-1).meta, /自动开启.*自动关闭.*无需运行命令/);
	await p.click(main, connecting, forwarded);
	assert.deepEqual(p.calls[0], ['POST', '/siwc/login', { target: 'main' }]);
	assert.match(p.nodes('row').at(-1).meta, /主力机浏览器.*5 分钟/);
	assert.equal(p.nodes('code').length, 0);
	assert.equal(p.nodes('check').length, 0);
	const [a] = p.nodes('a');
	assert.equal(a.href, authorizationUrl);
	assert.equal(a.children[0], '前往 OpenAI 登录');
	assert.equal(a.target, '_blank');
	assert.equal(a.rel, 'noopener noreferrer');
	assert.equal(panel(connecting).nodes('a').length, 0);
	await p.tick({ ...connecting, connected: true });
	assert.equal(p.nodes('a').length, 0);
	await p.tick(ready);
	assert.equal(p.timers.size, 0);
	assert.deepEqual(p.nodes('a').map(x => x.href), ['https://chatgpt.com/settings/usage']);
	assert.deepEqual(p.calls.map(c => c[1]), ['/siwc/login', '/siwc/status', '/siwc/status']);
	p.prompts.push(false, true);
	await p.click('确认设置并启用');
	assert.match(p.dialogs.at(-1).description, /主人会话摘要.*订阅额度/);
	assert.ok(p.dialogs.at(-1).description.includes("订阅将跟随 " + sol.model));
	assert.equal(p.calls.length, 3);
	await p.click('确认设置并启用', { ...ready, enabled: true });
	assert.deepEqual(p.calls.at(-1), ['POST', '/siwc/enable', { confirmedPercent: 20, confirmationId: 'fixture' }]);
	await p.click('暂停订阅', ready);
	await p.click('刷新模型', ready);
	p.prompts.push(true);
	await p.click('断开连接', disconnected);
	assert.deepEqual(p.calls.slice(-3).map(c => c[1]), ['/siwc/pause', '/siwc/refresh', '/siwc/logout']);
	assert.ok(p.button(main));
});

test('主力机连接失败或后端未明确确认转发时，不提供登录链接，取消后可切换手动模式', async () => {
	for (const extra of [link, { ...link, forwarded: 'true' }, { ...link, forwarded: false }, { ...forwarded, ok: false }]) {
		const p = panel();
		await p.click(main, connecting, extra);
		assert.equal(p.nodes('a').length, 0);
		assert.equal(p.nodes('code').length, 0);
		assert.equal(p.timers.size, 0);
		assert.match(p.messages.at(-1), /重试.*其他电脑/);
		await p.click('取消登录', disconnected);
		await p.click('其他电脑', connecting, link);
		assert.equal(p.nodes('code').length, 1);
	}
	const p = panel();
	await p.click(main, disconnected, { ok: false, siwc: undefined, error: '主力机回调未接通，请检查主力机是否在线。' });
	assert.match(p.nodes('div').find(n => n.role === 'alert').children[0], /主力机回调未接通.*其他电脑/);
	await p.click(main, connecting, forwarded);
	assert.equal(p.nodes('a')[0].href, authorizationUrl);
	await p.tick({ ...disconnected, error: '主力机转发已断开，请重新连接或选「其他电脑」。' });
	assert.equal(p.nodes('a').length, 0);
	assert.equal(p.timers.size, 0);
	assert.match(p.nodes('div').find(n => n.role === 'alert').children[0], /转发已断开/);
	assert.ok(p.button(main));
});

test('其他电脑保留空请求体，每次先确认手动转发或网关所在电脑登录，确认不延长链接有效期', async () => {
	const p = panel();
	for (let i = 0; i < 2; i++) {
		await p.click('其他电脑', connecting, link);
		assert.deepEqual(p.calls.at(-1), ['POST', '/siwc/login', {}]);
		assert.equal(p.nodes('code')[0].children[0], 'ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:23456:127.0.0.1:23456 <user>@<your-server>');
		assert.match(p.nodes('row').at(-1).meta, /PowerShell.*Ctrl\+C.*运行网关的电脑/);
		assert.equal(p.nodes('a').length, 0);
		const expiry = p.timers.get(300000);
		const [check] = p.nodes('check');
		assert.equal(check.checked, false);
		assert.match(check.label, /已开启转发.*网关所在电脑/);
		check.onChange(true);
		assert.equal(p.nodes('a')[0].href, authorizationUrl);
		assert.equal(p.timers.get(300000), expiry);
		await p.click('取消登录', disconnected);
		assert.equal(p.timers.size, 0);
	}
});

test('登录只接受官方地址及匹配的本机回调，取消、出错、超时或卸载均清理轮询', async () => {
	for (const extra of [{ ...link, port: 23457 }, { ...link, port: '23456' },
		{ ...link, authorizationUrl: authorizationUrl + '&login_hint=test' },
		{ ...link, authorizationUrl: authorizationUrl.replace('openai.com', 'openai.com.example') }]) {
		const p = panel();
		await p.click(main, connecting, { ...extra, forwarded: true });
		assert.equal(p.nodes('a').length, 0);
		assert.equal(p.timers.size, 0);
		assert.ok(p.messages.length);
	}
	for (const stop of [p => p.click('取消登录', disconnected), p => p.tick({ ...disconnected, error: '已取消' }),
		p => p.expire(), p => p.unmount()]) {
		const p = panel();
		await p.click(main, connecting, forwarded);
		assert.equal(p.timers.size, 2);
		await stop(p);
		assert.equal(p.timers.size, 0);
	}
});

test('读取状态失败或链接超时后隐藏链接，可重新检查并再次连接', async () => {
	for (const stop of [p => p.tick(), p => p.expire()]) {
		const p = panel();
		await p.click(main, connecting, forwarded);
		await stop(p);
		assert.equal(p.timers.size, 0);
		assert.equal(p.nodes('a').length, 0);
		assert.ok(p.button('取消登录'));
		await p.click('重新检查', disconnected);
		assert.deepEqual(p.calls.at(-1), ['GET', '/siwc/status', undefined]);
		await p.click(main, connecting, forwarded);
		assert.equal(p.nodes('a')[0].href, authorizationUrl);
	}
});

test('非主人 QQ 开放 API 下拉选择且屏蔽订阅，缺少确认编号、订阅目录或会话 API 时禁止启用', () => {
	const p = panel({ ...ready, confirmationId: undefined });
	assert.ok(p.button('确认设置并启用').disabled);
	assert.ok(panel({ ...ready, catalog: [] }).button('确认设置并启用').disabled);
	assert.ok(panel({ ...ready, modelReady: false }).button('确认设置并启用').disabled);
	assert.ok(panel(ready, null).button('确认设置并启用').disabled);
	const selects = p.models.filter(n => n.type === 'select').map(n => n['aria-label']);
	assert.ok(selects.includes('抖音群 用的模型'));
	for (const label of ['其他 QQ 私聊', 'B 站视频摘要回传', '私聊默认', '群聊默认'])
		assert.ok(selects.includes(label) && selects.includes(label + '的思考强度'), label);
	assert.ok(!p.models.some(n => n.type === 'optgroup' && n.key === 'chatgpt-siwc'));
	const offered = label => JSON.stringify(p.models.find(n => n.type === 'select' && n['aria-label'] === label)).includes('api-astra');
	assert.equal(offered('私聊默认'), true);
	assert.equal(offered('群聊默认'), false);
});

const modelLabel = '订阅专用模型';
const effortLabel = '订阅思考强度';
const saveLabel = '保存订阅选择';
const catalog = [
	{ id: 'fixture-model', reasoningEfforts: ['medium', 'high'] },
	{ id: 'fixture-plain', reasoningEfforts: [] },
	{ id: 'fixture-one', reasoningEfforts: ['low'] },
];
const enabled = { ...ready, enabled: true, preference: null, catalog };
const fallback = p => p.nodes('p').some(n => /原备用 API.*费用/.test(n.children[0]));

test('同一授权允许切换目录内组合，主聊缺少匹配项时仍可启用并提示备用费用', () => {
	const status = { ...ready, catalog };
	const other = { provider: 'openai', model: 'fixture-model', reasoningEffort: 'medium' };
	const plain = { provider: 'openai', model: 'fixture-plain' };
	for (const selected of [other, { ...other, reasoningEffort: 'high' }, plain]) {
		const p = panel(status, selected);
		assert.equal(p.button('确认设置并启用').disabled, false);
		assert.equal(fallback(p), false);
		assert.equal(p.select(modelLabel), undefined);
		assert.match(p.nodes('summary')[0].children[0], /无需重新授权/);
		assert.ok(p.nodes('div').some(n => n.children[0] === 'fixture-model · 中、高'));
	}
	for (const selected of [sol, { ...other, reasoningEffort: 'low' },
		{ ...other, reasoningEffort: undefined }, { ...plain, reasoningEffort: 'high' }]) {
		const p = panel(status, selected);
		assert.equal(p.button('确认设置并启用').disabled, false);
		assert.ok(fallback(p));
	}
});

test('普通 API 不在 OpenAI 时可独立选择订阅模型，同名不自动授权', async () => {
	const owner = { provider: 'local', model: 'fixture-plain' };
	const p = panel({ ...ready, catalog }, owner);
	assert.equal(p.button('确认设置并启用').disabled, false);
	assert.ok(fallback(p));
	p.prompts.push(true, true);
	await p.click('确认设置并启用', enabled);
	assert.ok(fallback(p));
	assert.equal(p.select(modelLabel).disabled, false);
	p.choose(modelLabel, 'fixture-plain');
	await p.click(saveLabel, { ...enabled, preference: { model: 'fixture-plain' } });
	assert.equal(fallback(p), false);
	assert.equal(p.nodes('row')[0].title.children[0], '已启用订阅优先');
});

test('先启用再选择订阅，只有确认才提交目录中的模型和档位，后续使用新确认编号', async () => {
	const p = panel({ ...ready, catalog });
	p.prompts.push(true);
	await p.click('确认设置并启用', { ...enabled, confirmationId: 'after-enable' });
	assert.match(p.dialogs.at(-1).description, /备用 API.*费用/);
	assert.ok(fallback(p));
	assert.match(p.nodes('row')[0].meta, /OpenAI API.*本人会话绑定有效/);
	assert.equal(p.select(modelLabel).value, '');
	assert.equal(p.select(modelLabel).children[0].children[0], '跟随主人 OpenAI 主聊或备用');
	assert.equal(p.select(effortLabel), undefined);
	assert.ok(p.button(saveLabel).disabled);
	p.choose(modelLabel, 'fixture-model');
	assert.ok(p.button(saveLabel).disabled);
	assert.deepEqual(p.select(effortLabel).children.filter(n => n && !n.disabled).map(n => n.value), ['medium', 'high']);
	p.select(effortLabel).onChange({ target: { value: 'xhigh' } });
	assert.ok(p.button(saveLabel).disabled);
	p.choose(effortLabel, 'high');
	p.update({ ...enabled, confirmationId: 'after-enable' });
	assert.equal(p.select(effortLabel).value, 'high');
	assert.equal(p.calls.length, 1);
	p.prompts.push(false, true);
	await p.click(saveLabel);
	assert.match(p.dialogs.at(-1).description, /fixture-model.*高/);
	assert.equal(p.calls.length, 1);
	const preference = { model: 'fixture-model', reasoningEffort: 'high' };
	await p.click(saveLabel, { ...enabled, confirmationId: 'after-select', preference });
	assert.deepEqual(p.calls.at(-1), ['POST', '/siwc/select', { confirmationId: 'after-enable', selection: preference }]);
	assert.equal(fallback(p), false);
	assert.ok(p.button(saveLabel).disabled);
	p.choose(modelLabel, 'fixture-plain');
	assert.equal(p.select(effortLabel), undefined);
	p.prompts.push(true, true);
	const plain = { model: 'fixture-plain' };
	await p.click(saveLabel, { ...enabled, confirmationId: 'after-plain', preference: plain });
	assert.deepEqual(p.calls.at(-1), ['POST', '/siwc/select', { confirmationId: 'after-select', selection: plain }]);
	p.choose(modelLabel, '');
	await p.click(saveLabel, enabled);
	assert.match(p.dialogs.at(-1).description, /跟随主人 OpenAI 主聊.*备用 API.*费用/);
	assert.deepEqual(p.calls.at(-1), ['POST', '/siwc/select', { confirmationId: 'after-plain', selection: null }]);
	assert.ok(fallback(p));
	assert.ok(p.calls.every(c => c[1].startsWith('/siwc/')));
});

test('已保存组合缺失时回退，目录变化或确认编号过期时不能提交旧草稿', async () => {
	const p = panel({ ...enabled, preference: { model: 'removed' } });
	assert.ok(fallback(p));
	assert.ok(p.select(modelLabel).children.some(o => o?.value === 'removed' && o.disabled));
	p.choose(modelLabel, 'fixture-one');
	assert.equal(p.select(effortLabel).value, 'low');
	p.update({ ...enabled, confirmationId: 'rotated' });
	assert.equal(p.select(modelLabel).value, '');
	assert.ok(p.button(saveLabel).disabled);
	p.choose(modelLabel, 'fixture-one');
	p.update({ ...enabled, confirmationId: 'rotated', catalog: catalog.slice(0, 2) });
	assert.ok(p.button(saveLabel).disabled);
	await p.button(saveLabel).onClick();
	assert.equal(p.calls.length, 0);
	const changed = panel({ ...enabled, preference: { model: 'fixture-model', reasoningEffort: 'missing' } });
	assert.ok(fallback(changed));
	assert.ok(changed.button(saveLabel).disabled);
	changed.choose(effortLabel, 'medium');
	changed.prompts.push(true);
	await changed.click(saveLabel, null);
	assert.match(changed.messages.at(-1), /操作失败/);
	assert.ok(fallback(changed));
	assert.equal(changed.select(effortLabel).value, 'medium');
	assert.ok(panel(enabled, null).select(modelLabel).disabled);
	assert.ok(panel({ ...enabled, confirmationId: '' }).select(modelLabel).disabled);
});

test('桌宠共享单独确认，只列图片 API，取消不会保存授权', async () => {
	const p = panel(ready, sol, 'DesktopShare');
	const label = '授权的视觉 API';
	const save = '保存共享设置';
	const options = p.select(label).children.filter(Boolean);
	assert.deepEqual(options.map(o => o.children[0]), ['未授权', 'openai / ' + sol.model]);
	p.choose('共享模型来源', 'api');
	assert.equal(p.button(save).disabled, true);
	p.choose(label, options[1].value);
	assert.equal(p.nodes('switch').length, 0);
	p.prompts.push(false, true);
	await p.click(save);
	assert.match(p.dialogs[0].description, /窗口画面.*私聊记忆.*费用/);
	assert.deepEqual(p.calls, []);
	p.choose('共享模型来源', 'siwc');
	p.nodes('switch')[0].onChange(true);
	await p.click(save);
	assert.deepEqual(p.calls[0], ['POST', '/desktop-share/config', {
		share:{ route:'siwc', api:{provider:'openai', model:sol.model}, fallback:true },
		expected:{route:'follow', api:null, fallback:false}
	}]);
});

test('共享中的读图需要单独授权，切换模型来源会清除选择', async () => {
	const p = panel(ready, sol, 'DesktopShare');
	const label = '授权的视觉 API';
	const save = '保存共享设置';
	p.choose(label, p.select(label).children.filter(Boolean)[1].value);
	assert.equal(p.nodes('switch').length, 2);
	p.nodes('switch')[1].onChange(true);
	p.choose('共享模型来源', 'siwc');
	assert.equal(p.nodes('switch').length, 1);
	p.choose('共享模型来源', 'follow');
	assert.equal(p.nodes('switch')[1].checked, false);
	p.nodes('switch')[1].onChange(true);
	p.prompts.push(false, true);
	await p.click(save);
	assert.deepEqual(p.calls, []);
	assert.match(p.dialogs[0].description, /本轮截图和参考帧/);
	await p.click(save);
	assert.deepEqual(p.calls[0][2].share, { route:'follow', api:{provider:'openai',model:sol.model},
		fallback:false, retryVision:true });
});
