import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../lib/client.models.js', import.meta.url), 'utf8');

// Exercise the real panel handlers against a synthetic server snapshot. No provider requests.
function panel({ fetch, ...overrides } = {}) {
	const providers = [
		{ id: 'parallel', label: 'Parallel', seconds: 14, usedToday: 7 },
		{ id: 'tavily', label: 'Tavily MCP', seconds: 12, usedToday: 20, limit: 20, ready: false },
		{ id: 'brave', label: 'Brave', needsKey: true, hasApiKey: true, apiKeyMasked: '***brave' },
		{ id: 'tavily-api', label: 'Tavily 直连', needsKey: true, ready: false },
		{ id: 'searxng', label: 'SearXNG', needsBaseURL: true, baseURL: 'https://search.example' },
		{ id: 'host', label: 'DSH', ready: null }
	].map(p => ({ seconds: 15, usedToday: 0, limit: null, ready: true, ...p }));
	let w = {
		primary: 'parallel', secondary: 'tavily', providers, sessionAllow: 'memory',
		localVideoMaxMiB: 32, localVideoMaxSeconds: 120, videoSummarizerURL: '',
		fetch: { mode: 'off', url: '', available: true, extractAvailable: true, ...fetch }, ...overrides
	};
	const state = [], calls = [], notes = [];
	let cursor, WebSearch, failure, loads = 0;
	const react = { useState(initial) {
		const i = cursor++;
		if (!(i in state)) state[i] = initial;
		return [state[i], value => { state[i] = value; }];
	} };
	const load = ({ factory }) => { ({ WebSearch } = factory(() => react)); };
	runInNewContext(source.replace('return { ModelsPane };', 'return { WebSearch };'), { window: { __ModuleLoader__: { load } }, URL });
	const h = (type, props, ...children) => ({ type, ...props, children });
	const ui = { h, Secret: 'secret', Muted: String, Tag: String, State: (_, text) => text,
		Row: (p, ...kids) => h('row', p, p.title, p.hint, p.meta, ...kids), Group: (p, ...kids) => h('group', p, p.aside, ...kids),
		Button: (p, label) => h('button', { ...p, label }), Seg: p => h('segment', p), Input: p => h('input', p),
		Select: (p, ...options) => h('select', p, ...options) };
	function readback(base, { apiKey, ...fields } = {}) {
		const next = { ...base, ...fields };
		if (apiKey !== undefined) Object.assign(next, { hasApiKey: !!apiKey, apiKeyMasked: apiKey ? '***saved' : '' });
		return next;
	}
	const api = async (_, path, body) => {
		calls.push([path, JSON.parse(JSON.stringify(body))]);
		if (failure) return { ok: false, error: failure };
		if (path === '/web/test') return { ok: true, provider: 'parallel', count: 2, latencyMs: 1400 };
		const { engines, fetch, ...other } = body.web ?? {};
		return { ok: true, web: { ...w, ...other, sessionAllow: body.sessionAllow ?? w.sessionAllow,
			providers: w.providers.map(p => readback(p, engines?.[p.id])), fetch: readback(w.fetch, fetch) } };
	};
	const nodes = () => {
		cursor = 0;
		const list = [];
		function visit(node) {
			if (!node) return;
			list.push(node);
			node.children?.forEach(visit);
		}
		visit(WebSearch({ w, ui, api, saved: value => { w = value; }, notify: text => notes.push(text),
			load: async () => { loads++; return { ok: true }; } }));
		return list;
	};
	const field = label => nodes().find(n => (n.label ?? n['aria-label']) === label);
	const change = (label, value) => {
		const n = field(label);
		assert.ok(n && !n.disabled, label);
		n.onChange(n.type === 'segment' ? value : { target: { value } });
	};
	return { calls, notes, field, change, fail: value => { failure = value; }, get loads() { return loads; },
		text: () => nodes().filter(n => typeof n === 'string').join(' '),
		save: () => field('保存联网设置').onClick() };
}

test('两项使用同一服务目录。可交换优先级，服务用量和待保存设置不跟着位置走', async () => {
	const p = panel();
	const ids = label => p.field(label).children.slice(1).map(n => n.value);
	assert.deepEqual(ids('第一优先'), ids('第二优先'));
	assert.match(p.text(), /第一优先 已接入.*今日 7 次 不限.*第二优先 未接入.*今日 20 \/ 20 次 已用完/);
	assert.doesNotMatch(p.text(), /补查|自动切换到备用|undefined/);
	assert.equal(p.field('保存联网设置').disabled, true);
	p.change('Parallel 每日上限', '500');
	p.change('Tavily MCP 每日上限', '');
	p.change('Tavily MCP 超时秒数', '25');
	p.change('第二优先', 'parallel');
	assert.equal(p.field('第一优先').value, 'tavily');
	assert.match(p.text(), /第一优先 未接入.*今日 20 次.*第二优先 已接入.*今日 7 \/ 500 次/);
	p.field('交换顺序').onClick();
	assert.equal(p.field('第一优先').value, 'parallel');
	p.change('第一优先', 'tavily');
	assert.deepEqual(p.calls, []);
	await p.save();
	assert.deepEqual(p.calls, [['/models/config', { web: { primary: 'tavily', secondary: 'parallel', engines: {
		parallel: { limit: 500 }, tavily: { limit: null, seconds: 25 }
	} } }]]);
	assert.equal(p.field('Parallel 超时秒数').value, '14');
	assert.equal(p.field('Tavily MCP 每日上限').value, '');
	assert.equal(p.field('保存联网设置').disabled, true);
});

test('第二项可留空，第一项关闭清空第二项，网页读取仍可独立设置', async () => {
	const p = panel();
	p.change('第二优先', '');
	assert.equal(p.field('第二优先').children.find(c => c.value === 'parallel').disabled, true);
	p.change('第二优先', 'parallel');
	assert.equal(p.field('第二优先').value, '');
	await p.save();
	assert.deepEqual(p.calls[0][1].web, { primary: 'parallel', secondary: '' });
	p.change('第二优先', 'brave');
	p.change('Brave API Key', 'unsaved');
	p.change('第一优先', '');
	assert.equal(p.field('第二优先').disabled, true);
	assert.equal(p.field('第二优先').value, '');
	assert.equal(p.field('Brave API Key'), undefined);
	assert.equal(p.field('测一次'), undefined);
	p.change('网页读取方式', 'http');
	await p.save();
	assert.deepEqual(p.calls[1][1].web, { primary: '', secondary: '', fetch: { mode: 'http' } });
	p.change('第一优先', 'host');
	assert.match(p.text(), /待确认/);
	assert.equal(p.field('DSH 超时秒数'), undefined);
	p.change('第二优先', 'searxng');
	assert.equal(p.field('DSH 超时秒数').value, '15');
	assert.equal(p.field('SearXNG 地址').value, 'https://search.example');
	p.change('SearXNG 地址', 'https://new.example');
	await p.save();
	assert.deepEqual(p.calls[2][1].web, { primary: 'host', secondary: 'searxng', engines: { searxng: { baseURL: 'https://new.example' } } });
});

test('校验每日上限、直连和 MCP 单项超时及总等待。保存失败保留草稿，撤销恢复', async () => {
	const p = panel();
	for (const value of ['0', '', '1.5', '26', '1e1']) {
		p.change('Parallel 超时秒数', value);
		assert.equal(p.field('保存联网设置').disabled, true);
		await p.save();
	}
	p.change('第一优先', 'brave');
	p.change('Brave 超时秒数', '45');
	assert.match(p.text(), /55 秒/);
	assert.equal(p.field('保存联网设置').disabled, true);
	p.change('Tavily MCP 超时秒数', '10');
	p.change('Brave 超时秒数', '46');
	assert.equal(p.field('保存联网设置').disabled, true);
	p.change('Brave 超时秒数', '45');
	p.change('Brave 每日上限', '501');
	assert.equal(p.field('保存联网设置').disabled, true);
	assert.deepEqual(p.calls, []);
	p.change('Brave 每日上限', '0');
	assert.match(p.text(), /已禁用/);
	p.fail('模拟保存失败');
	await p.save();
	assert.deepEqual(p.calls[0][1].web.engines, { brave: { seconds: 45, limit: 0 }, tavily: { seconds: 10 } });
	assert.equal(p.notes[0], '模拟保存失败');
	assert.equal(p.field('Brave 每日上限').value, '0');
	p.field('撤销修改').onClick();
	assert.equal(p.field('第一优先').value, 'parallel');
	assert.equal(p.field('Tavily MCP 超时秒数').value, '12');
});

test('搜索只有主动测试才扣次，未保存不可测，成功显示命中服务，失败也刷新用量', async () => {
	const p = panel({ primary: 'tavily', secondary: 'parallel' });
	assert.match(p.text(), /计入今日用量/);
	assert.deepEqual(p.calls, []);
	await p.field('刷新用量').onClick();
	assert.equal(p.loads, 1);
	assert.deepEqual(p.calls, []);
	await p.field('测一次').onClick();
	assert.deepEqual(p.calls, [['/web/test', { query: '今天有什么新闻' }]]);
	assert.match(p.text(), /Parallel · 搜到 2 条 · 1.4 秒/);
	assert.equal(p.loads, 2);
	p.change('第一优先', 'brave');
	assert.doesNotMatch(p.text(), /搜到 2 条/);
	assert.equal(p.field('测一次').disabled, true);
	await p.field('测一次').onClick();
	assert.equal(p.calls.length, 1);
	p.field('撤销修改').onClick();
	p.fail('查询超时');
	await p.field('测一次').onClick();
	assert.match(p.text(), /查询超时/);
	assert.equal(p.loads, 3);
});

test('双直连密钥按服务隔离，留空不改，显式清除只影响目标服务，切换丢弃隐藏草稿', async () => {
	const p = panel({ primary: 'brave', secondary: 'tavily-api' });
	assert.equal(p.field('Brave API Key').placeholder, '***brave');
	p.change('Brave API Key', '   ');
	assert.equal(p.field('保存联网设置').disabled, true);
	p.change('Brave API Key', 'unsaved');
	p.change('第一优先', 'searxng');
	assert.equal(p.field('Tavily 直连 API Key').value, '');
	p.change('第一优先', 'brave');
	assert.equal(p.field('Brave API Key').value, '');
	p.change('Tavily 直连 API Key', '  test-key ');
	p.field('交换顺序').onClick();
	assert.equal(p.field('Tavily 直连 API Key').value, '  test-key ');
	p.field('清除密钥').onClick();
	assert.equal(p.field('Brave API Key').disabled, true);
	p.field('取消清除').onClick();
	assert.equal(p.field('Brave API Key').disabled, false);
	p.field('清除密钥').onClick();
	await p.save();
	assert.deepEqual(p.calls[0][1].web.engines, { 'tavily-api': { apiKey: 'test-key' }, brave: { apiKey: '' } });
	assert.equal(p.field('Tavily 直连 API Key').value, '');
	assert.equal(p.field('Tavily 直连 API Key').placeholder, '***saved');
	assert.equal(p.field('Brave API Key').placeholder, '未填写');
});

test('正文提取和服务代读区分外发内容，更换模式或地址不带旧密钥，环境初值可改', async () => {
	const p = panel({ fetch: { mode: 'extract', url: 'http://127.0.0.1:8039/extract', fromEnv: true,
		hasApiKey: true, apiKeyMasked: '***extract', extractAvailable: false } });
	const label = 'Bearer Key（选填）';
	assert.equal(p.field(label).placeholder, '***extract');
	assert.match(p.text(), /网址和网页 HTML.*插件未启用.*环境变量/);
	p.change(label, 'draft');
	p.change('网页正文提取地址', 'https://cloud.example/extract');
	assert.equal(p.field(label).value, '');
	assert.equal(p.field(label).placeholder, '未填写');
	assert.match(p.text(), /清除原密钥/);
	p.change(label, 'next-draft');
	p.change('网页读取方式', 'remote');
	assert.match(p.text(), /仅把网址发给代读服务/);
	assert.equal(p.field(label).value, '');
	p.change('网页代读服务地址', 'https://read.example/');
	p.change(label, 'remote-test-key');
	await p.save();
	assert.deepEqual(p.calls[0][1], { web: { fetch: { mode: 'remote', url: 'https://read.example/', apiKey: 'remote-test-key' } } });
	p.field('清除密钥').onClick();
	await p.save();
	assert.deepEqual(p.calls[1][1].web, { fetch: { mode: 'remote', url: 'https://read.example/', apiKey: '' } });
	p.change(label, 'unused');
	p.change('网页读取方式', 'off');
	assert.equal(p.field(label), undefined);
	await p.save();
	assert.deepEqual(p.calls[2][1].web, { fetch: { mode: 'off' } });
});

test('本机 8039 的正文提取与 Open WebUI 代读分别提示正确地址', async () => {
	const p = panel();
	p.change('网页读取方式', 'extract');
	assert.equal(p.field('网页正文提取地址').value, 'http://127.0.0.1:8039/extract');
	p.change('网页读取方式', 'loader');
	assert.equal(p.field('网页代读服务地址').value, 'http://127.0.0.1:8039/');
	await p.save();
	assert.deepEqual(p.calls[0][1].web.fetch, { mode: 'loader', url: 'http://127.0.0.1:8039/' });
	p.change('网页读取方式', 'remote');
	assert.equal(p.field('网页代读服务地址').value, '');
	assert.equal(p.field('保存联网设置').disabled, true);
});

test('只修改网页密钥也要绑定所见目标，单改读取地址不提交旧密钥', async () => {
	const p = panel({ fetch: { mode: 'remote', url: 'https://current.example/read', hasApiKey: true, apiKeyMasked: '***saved' } });
	p.change('Bearer Key（选填）', 'new-key');
	await p.save();
	assert.deepEqual(p.calls[0][1].web, { fetch: { mode: 'remote', url: 'https://current.example/read', apiKey: 'new-key' } });
	p.change('Bearer Key（选填）', 'draft-not-for-another-service');
	p.change('网页代读服务地址', 'https://new.example/read');
	await p.save();
	assert.deepEqual(p.calls[1][1].web, { fetch: { mode: 'remote', url: 'https://new.example/read' } });
});

test('服务模式需要可信地址，禁止凭据、参数、片段和非本地 HTTP。视频和会话设置一并保存或撤销', async () => {
	const p = panel();
	p.change('网页读取方式', 'extract');
	for (const value of ['', 'https://user:pass@read.example', 'https://read.example/?q=1', 'https://read.example/#url',
		'http://remote.example/', 'http://10.example/', 'http://172.32.0.1', 'file:///local']) {
		p.change('网页正文提取地址', value);
		assert.equal(p.field('保存联网设置').disabled, true, value);
		await p.save();
	}
	p.change('网页正文提取地址', 'http://192.168.0.5:8039/extract');
	p.change('聊天会话能用哪些工具', 'master');
	p.change('视频分镜服务地址', 'https://video.example');
	p.change('本地视频最长抽帧', '1801');
	assert.equal(p.field('保存联网设置').disabled, true);
	p.change('本地视频最长抽帧', '1800');
	p.change('本地视频最大体积', '257');
	assert.equal(p.field('保存联网设置').disabled, true);
	p.change('本地视频最大体积', '64');
	assert.deepEqual(p.calls, []);
	await p.save();
	assert.deepEqual(p.calls[0][1], { sessionAllow: 'master', web: { fetch: { mode: 'extract', url: 'http://192.168.0.5:8039/extract' },
		videoSummarizerURL: 'https://video.example', localVideoMaxMiB: 64, localVideoMaxSeconds: 1800 } });
	p.change('聊天会话能用哪些工具', 'all');
	p.change('本地视频最大体积', '32');
	p.field('撤销修改').onClick();
	assert.equal(p.field('聊天会话能用哪些工具').value, 'master');
	assert.equal(p.field('本地视频最大体积').value, '64');
});
