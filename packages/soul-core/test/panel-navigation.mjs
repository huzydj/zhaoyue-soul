import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

// 挂载导航、搜索、检索和人格页。禁用 effect 和联网，按需载入本地分块。
const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
const persona = readFileSync(new URL('../lib/client.persona.js', import.meta.url), 'utf8');
function panel(fetch, confirm = assert.fail) {
	let view, state, cursor;
	const react = {
		Component: class {},
		Fragment: 'fragment',
		createElement: (type, props, ...children) => ({ type, props: { ...props, children: children.flat() } }),
		useEffect() {}, useLayoutEffect() {}, useCallback: fn => fn,
		useRef: initial => react.useState({ current: initial })[0],
		useState(initial) {
			const values = state, i = cursor++;
			if (!(i in values)) values[i] = typeof initial === 'function' ? initial() : initial;
			return [values[i], value => { values[i] = typeof value === 'function' ? value(values[i]) : value; }];
		}
	};
	const load = ({ factory }) => factory(name => name === 'react' ? react : null).apply({
		effect: fn => fn(),
		slots: {
			inject(name, fn) { if (name === 'settings.section') fn(); },
			register(_, component) { view = component; }
		}
	});
	runInNewContext(source, { window: { __ModuleLoader__: { load }, confirm }, URL, fetch });
	const shellState = [''], searchState = []; // useCss 初值视为已完成加载。
	const render = (component, props, values) => { state = values; cursor = 0; return component(props); };
	function* tree(node) {
		if (!node?.props) return;
		yield node;
		for (const child of node.props.children) yield* tree(child);
	}
	const shell = () => [...tree(render(view, {}, shellState))];
	const element = name => shell().find(node => node.type?.name === name);
	const results = () => {
		const { type, props } = element('SettingSearch');
		return [...tree(render(type, props, searchState))];
	};
	const input = () => results().find(node => node.type === 'input').props;
	const key = (key, isComposing = false) => input().onKeyDown({ key, nativeEvent: { isComposing }, preventDefault() {}, stopPropagation() {} });
	const search = value => {
		input().onChange({ target: { value } });
		return results().filter(node => node.props.role === 'option').map(node => node.props);
	};
	return {
		search, key, input, element,
		channel(name, data, values = [], notify = assert.fail) {
			const node = element(name);
			return [...tree(render(node.type, { ...node.props, data, refresh: () => {}, notify }, values))];
		},
		persona(values, confirm = assert.fail, notify = () => {}) {
			const chunk = element('ChunkTab');
			let mod;
			runInNewContext(persona, { window: { __ModuleLoader__: { load: ({ factory }) => { mod = factory(() => react); } } } });
			const Pane = chunk.props.pick(mod);
			const { props } = render(chunk.type, chunk.props, [{ Pane }]);
			const ui = { ...props.ui, useConfirm: () => [confirm, null] };
			const root = render(Pane, { ...props, ui, notify }, values);
			const view = [...tree(root)].find(n => typeof n.type === 'function');
			const nodes = [...tree(render(view.type, view.props, []))];
			return {
				text: nodes.flatMap(n => n.props.children).filter(x => ['string', 'number'].includes(typeof x)).join(''),
				buttons: label => nodes.filter(n => n.type === 'button' && n.props.children.includes(label)).map(n => n.props)
			};
		},
		renderNode(node, props = {}, values = []) {
			return [...tree(render(node.type, { ...node.props, ...props }, values))];
		},
		chunkProps() {
			const { type, props } = element('ChunkTab');
			return render(type, props, [{ Pane: 'fixture' }]).props;
		},
		chunkUi() { return this.chunkProps().ui; },
		overviewPart(data, name, values = []) {
			const chunk = element('ChunkTab');
			const source = readFileSync(new URL('../lib/client.overview.js', import.meta.url), 'utf8');
			let mod;
			runInNewContext(source, { window: { __ModuleLoader__: { load: ({ factory }) => { mod = factory(() => react); } } } });
			const home = render(chunk.props.pick(mod), { ...this.chunkProps(), data }, []);
			const body = render(home.type, home.props, []);
			if (!name) return [...tree(body)];
			const part = [...tree(body)].find(n => n.type?.name === name);
			return [...tree(render(part.type, part.props, values))];
		},
		notices(data, values) {
			const nodes = this.overviewPart(data, 'NoticeHistory', values);
			return {
				text: nodes.flatMap(n => n.props.children).filter(x => typeof x === 'string').join(''),
				selects: nodes.filter(n => n.props.selectProps).map(n => n.props.selectProps)
			};
		},
		conversation(draft, status = {}) {
			const chunk = element('ChunkTab');
			const source = readFileSync(new URL('../lib/client.behavior.js', import.meta.url), 'utf8');
			let mod;
			runInNewContext(source, { window: { __ModuleLoader__: { load: ({ factory }) => { mod = factory(() => react); } } } });
			const Pane = chunk.props.pick(mod);
			const { props } = render(chunk.type, chunk.props, [{ Pane }]);
			const form = render(Pane, props, []);
			return [...tree(render(form.type, form.props, [{ values: draft, ...status }, draft]))];
		},
		retrieval(data, values = [], overrides = {}) {
			const node = element('RetrievalPane');
			return [...tree(render(node.type, { ...node.props, data, ...overrides }, values))];
		},
		group: () => element('GroupedTabs').props,
		tabs: () => element('Tabs')?.props,
		view: () => element('Seg')?.props,
		guide: () => shell().find(node => node.props.className === 'fs-guide-link').props.onClick()
	};
}

test('最近主会话实时步骤分别展示思考档位和声明工具数，保留零值', () => {
	const p = panel();
	p.search('工具声明数')[0].onClick();
	const at = Date.now();
	const step = { at, channel: 'desktop', first: 1, route: 'siwc', model: 'gpt-6.3-astra', effort: 'medium', tools: 29, calls: 0 };
	const owner = { total: { calls: 2 }, recent: [step, { ...step, at: at - 1000, tools: 0, effort: 'high' }] };
	const nodes = p.overviewPart({ at, host: { liveAll: { owner } } }, 'LiveAllReport');
	const table = nodes.find(n => n.props['aria-label'] === '最近主会话实时步骤');
	const [head, body] = table.props.children;
	const index = head.props.children[0].props.children.findIndex(cell => cell.props.children[0] === '工具声明数');
	assert.ok(index >= 0);
	const [first, second] = body.props.children.map(row => row.props.children.map(cell => cell.props.children[0]));
	assert.equal(first[index], '29');
	assert.equal(second[index], '0');
	assert.ok(first.some(value => value.includes('medium')));
	assert.ok(second.some(value => value.includes('high')));
});

test('共享统计逐轮展示桌宠提交的帧数和实际处理方式，直读不重复计算模型步骤', () => {
	const p = panel();
	p.search('工具声明数')[0].onClick();
	const row = { kind:'CHAT', currentFrames:1, historyFrames:0, observationChars:180,
		observationTruncated:false, timelineChars:30, timelineTruncated:true, ms:380 };
	const liveScreen = { audio:{ hits:0, misses:0 }, byKind:{ CHAT:{ requests:3, ok:3, calls:0, usageCalls:0 } },
		recent:[{...row,visionMode:'direct'}, {...row,visionMode:'fallback',historyFrames:1}, {...row,visionMode:'unavailable'}] };
	const data = { at:Date.now(), host:{ liveScreen } };
	const screen = () => p.overviewPart(data,'ScreenReport');
	const table = () => screen().find(n => n.props['aria-label'] === '最近成功的共享提问');
	const cells = table().props.children[1].props.children.map(r=>r.props.children.map(c=>c.props.children[0]));
	assert.deepEqual(Array.from(cells[0]),['共享问答','主聊直读','1 / 0','180 字','30 字（已截断）','380 ms']);
	assert.equal(cells[1][1],'备用读图');
	assert.equal(cells[1][2],'1 / 1');
	assert.equal(cells[2][1],'降级为文字');
	delete liveScreen.recent;
	assert.equal(table(),undefined);
});

test('缓存诊断区分供应商复用与订阅增量，分叉从首条输入计数，未知值和旧记录不虚报', () => {
	const p = panel();
	p.search('首次分叉')[0].onClick();
	assert.equal(p.view().value, 'cache');
	const at = Date.now();
	const base = { at, channel: 'room', first: 1, route: 'siwc', model: 'gpt-6.3-astra' };
	const full = { ...base, transport: 'ws-full', transportReason: 'prefix-changed', firstDifference: 0, input: 100,
		cacheReadPct: 91, delta: 0, imagesDropped: 0, snapshotsRetired: 2 };
	const recent = [
		full,
		{ ...base, transport: 'ws-incremental', transportReason: 'continued', delta: 1, input: 200 },
		{ ...base, transport: 'http', transportReason: 'websocket-disabled' },
		{ ...base, transport: 'http-fallback', transportReason: 'connection-limit' },
		{ ...base, transport: 'DO_NOT_SHOW', transportReason: 'DO_NOT_SHOW' },
		{ ...full, transportReason: 'constructor', imagesDropped: -1, snapshotsRetired: null },
		{ ...base, delta: 0 }
	];
	const total = { calls: recent.length, cacheReadPct: 91, cacheReadTokens: 91, inputTokens: 100, deltaHits: 1, deltaSteps: 3,
		transportSteps: 5, transportCounts: { 'ws-full': 2, 'ws-incremental': 1, http: 1, 'http-fallback': 1 },
		transportReasons: { 'prefix-changed': 1, continued: 1, 'connection-limit': 1, DO_NOT_SHOW: 12 },
		imagesDropped: 0, snapshotsRetired: 2 };
	const nodes = p.overviewPart({ at, host: { liveAll: { owner: { total, recent } } } }, 'LiveAllReport');
	const text = nodes.flatMap(n => n.props.children).filter(x => typeof x === 'string').join('');
	assert.match(text, /供应商缓存复用91\.00%.*SIWC 增量续传33\.3%/);
	assert.match(text, /WS 增量 1 步 · WS 全量 2 步 · HTTP 直连 1 步 · HTTP 回退 1 步/);
	assert.match(text, /已记录的未续传原因 · 输入前缀变化 1 步 · WS 连接数达上限 1 步/);
	assert.match(text, /历史图片退出 0 张 · 上下文快照清理 2 份/);
	assert.doesNotMatch(text, /DO_NOT_SHOW|constructor|第 0 条|接续上一响应 1 步/);
	const table = nodes.find(n => n.props['aria-label'] === '最近主会话实时步骤');
	const rows = table.props.children[1].props.children.map(row =>
		Object.fromEntries(row.props.children.slice(1).map(c => [c.props['data-heading'], c.props.children[0]])));
	assert.deepEqual(rows.map(r => r['SIWC 传输与原因']), [
		'WS 全量\n输入前缀变化\n首次分叉在第 1 条输入', 'WS 增量\n接续上一响应',
		'HTTP 直连\n未启用 WS', 'HTTP 回退\nWS 连接数达上限', '—', 'WS 全量', '未增量续传'
	]);
	assert.equal(rows[0]['图片退出 / 快照清理'], '0 张 / 2 份');
	assert.equal(rows[1]['输入 / 复用'], '200\n—');
	assert.equal(rows[6]['图片退出 / 快照清理'], '—');
	assert.doesNotMatch(text, /资料转摘要|带回原文/);
});

test('资料变化与传输原因分列，保留零值、缺项和窄屏逐行标签', () => {
	const p = panel();
	assert.equal(p.search('资料转摘要')[0].children[1], '性能与费用');
	p.search('带回原文')[0].onClick();
	assert.equal(p.view().value, 'cache');
	const at = Date.now();
	const base = { at, channel: 'qq', first: 1, route: 'siwc', model: 'gpt-6.3-astra', transport: 'ws-full' };
	const recent = [
		{ ...base, transportReason: 'prefix-changed', firstDifference: 2, documentsCollapsed: 2, documentsRestored: 0 },
		{ ...base, transportReason: 'cold-connection', documentsRestored: 1 },
		{ ...base, transportReason: 'prefix-changed', firstDifference: 0 },
		{ ...base, route: 'api', documentsCollapsed: 3, documentsRestored: 2 }
	];
	const total = { calls: recent.length, documentsCollapsed: 2, documentsRestored: 1 };
	const data = { at, host: { liveAll: { owner: { total, recent } } } };
	const state = [];
	const read = () => p.overviewPart(data, 'LiveAllReport', state);
	const nodes = read();
	const text = nodes.flatMap(n => n.props.children).filter(x => typeof x === 'string').join('');
	assert.match(text, /资料转摘要 2 条 · QQ 追问临时带回原文 1 条/);
	assert.match(text, /相对上一步的变化。同一步的资料变化未必导致分叉。/);
	const table = nodes.find(n => n.props['aria-label'] === '最近主会话实时步骤');
	const [head, body] = table.props.children;
	const headings = head.props.children[0].props.children.slice(1).map(cell => cell.props.children[0]);
	const rows = body.props.children.map(row => {
		const cells = row.props.children.slice(1);
		assert.deepEqual(cells.map(c => c.props['data-heading']), headings);
		return Object.fromEntries(cells.map(c => [c.props['data-heading'], c.props.children[0]]));
	});
	assert.deepEqual(rows.map(r => r['资料转摘要 / 带回原文']), ['2 条 / 0 条', '— / 1 条', '—', '—']);
	assert.deepEqual(rows.map(r => r['SIWC 传输与原因']), [
		'WS 全量\n输入前缀变化\n首次分叉在第 3 条输入', 'WS 全量\n新建连接', 'WS 全量\n输入前缀变化\n首次分叉在第 1 条输入', '—'
	]);
	const toggle = nodes => nodes.find(n => n.props.className === 'fs-link fs-step-toggle').props;
	assert.equal(toggle(nodes)['aria-expanded'], false);
	toggle(nodes).onClick();
	assert.equal(toggle(read())['aria-expanded'], true);
});

test('运行总览能查询系统通知，按事件和历次投递状态筛选', () => {
	const p = panel();
	p.search('系统通知')[0].onClick();
	const at = Date.now();
	const overview = { at, openNotices: 1, host: {}, qq: {} };
	const items = [
		{ id: '1', source: 'bili', firstAt: at, lastAt: at, reason: '授权失效', notice: 'sending',
			deliveries: [{ kind: 'failure', at, notice: 'sending' }] },
		{ id: '2', source: 'siwc', lastSuccessAt: at - 3300, firstAt: at - 3000, lastAt: at, recoveredAt: at,
			fallbackAt: at - 2000, reason: '订阅断开', notice: 'sent',
			deliveries: [{ kind: 'failure', at: at - 3000, notice: 'unknown' }, { kind: 'recovery', at, notice: 'sent' }] }
	];
	const state = [true, { ok: true, items }, {}, 8];
	const get = () => p.notices(overview, state);
	assert.match(get().text, /1 项未恢复.*等待回执.*授权失效.*订阅断开.*上次成功.*首次实际回退.*恢复时间.*投递结果未知.*QQ 已受理/);
	assert.deepEqual(get().selects.map(s => s['aria-label']), ['全部来源', '全部时间', '全部事件', '全部投递状态']);
	get().selects[3].onChange({ target: { value: 'unknown' } });
	assert.doesNotMatch(get().text, /授权失效/);
	assert.match(get().text, /订阅断开/);
	get().selects[2].onChange({ target: { value: 'open' } });
	assert.match(get().text, /没有符合条件的记录/);
});

test('搜索屏幕共享直达记忆与待办中的共享待确认分区', () => {
	const p = panel();
	const hit = p.search('屏幕共享').find(row => row.children[1] === '记忆与待办');
	assert.ok(hit);
	hit.onClick();
	assert.equal(p.group().value, 'memory');
	assert.equal(p.tabs().value, 'memories');
	assert.equal(p.view().value, 'pending');
	assert.ok(p.element('PendingShares'));
});

test('6 大类导航保留旧页面重定向，绘图、相册与其他分块互不串页', () => {
	const p = panel();
	const expected = [
		'overview', 'sessions', 'metrics',
		'persona', 'relationship', 'expression', 'journal', 'life', 'draw', 'album',
		'memories', 'people', 'works', 'retrieval',
		'qq', 'bili', 'douyin', 'voice-room', 'desktop-pet',
		'chat-models', 'conversation',
		'backups', 'system'
	];
	const seen = [];
	for (const group of ['overview', 'character', 'memory', 'channels', 'models', 'maintenance']) {
		p.group().onChange(group);
		if (group === 'models') assert.equal(p.tabs().value, 'chat-models');
		for (const [id, title] of p.tabs().items) {
			seen.push(id);
			p.tabs().onChange(id);
			assert.equal(p.group().value, group);
			assert.equal(p.tabs().value, id);
			assert.equal(p.search(title)[0].children[1], title);
		}
	}
	assert.deepEqual(seen.sort(), expected.sort());
	for (const [legacyId, targetPage, targetView, file, section] of [
		['overview', 'overview', undefined, 'client.overview.js', 'overview'],
		['cache', 'metrics', 'cache', 'client.overview.js', 'cache'],
		['usage', 'metrics', 'usage', 'client.models.js', 'usage'],
		['draw', 'draw', undefined, 'client.draw.js', undefined],
		['album', 'album', undefined, 'client.album.js', undefined],
		['room-voice', 'voice-room', 'room-voice', 'client.overview.js', 'room-voice'],
		['voice', 'voice-room', 'voice', 'client.models.js', 'voice'],
		['recovery', 'backups', 'recovery', 'client.overview.js', 'recovery'],
		['archives', 'backups', 'archives', 'client.soul.js', 'archives'],
		['relationship', 'relationship', 'relationship', 'client.persona.js', 'relationship'],
		['growth', 'relationship', 'growth', 'client.persona.js', 'growth'],
		['rerank', 'retrieval', 'rerank', 'client.soul.js', 'rerank'],
		['thoughts', 'journal', 'thoughts', 'client.persona.js', 'thoughts'],
		['changes', 'journal', 'changes', 'client.persona.js', 'changes'],
		['diary', 'journal', 'diary', 'client.behavior.js', 'diary'],
		['weekly', 'journal', 'weekly', 'client.soul.js', 'weekly'],
		['activity', 'journal', 'activity', 'client.soul.js', 'activity'],
		['chat-models', 'chat-models', 'chat-models', 'client.behavior.js', 'models'],
		['models', 'chat-models', 'feature-models', 'client.models.js', 'models'],
		['conversation', 'conversation', 'conversation', 'client.behavior.js', 'conversation-core'],
		['web', 'conversation', 'web', 'client.models.js', 'web'],
		['groups', 'qq', 'groups', 'client.behavior.js', 'groups']
	]) {
		p.tabs().onChange(legacyId);
		assert.equal(p.tabs().value, targetPage, legacyId);
		if (targetView !== undefined) assert.equal(p.view().value, targetView, legacyId);
		const props = p.element('ChunkTab').props;
		assert.equal(props.file, file, legacyId);
		assert.equal(props.section, section, legacyId);
	}
	// 传感器已从桌面桌宠挪入语音与房间状态页；QQ 互动与合批、房间语音提醒均归位。
	p.tabs().onChange('desktop-pet');
	assert.equal(p.element('SensorProvidersCard'), undefined);
	p.tabs().onChange('room-voice');
	assert.ok(p.element('SensorProvidersCard'));
	p.tabs().onChange('conversation', 'qq');
	assert.equal(p.tabs().value, 'qq');
	assert.equal(p.view().value, 'qq-habits');
	p.tabs().onChange('conversation', 'room');
	assert.equal(p.tabs().value, 'voice-room');
	assert.equal(p.view().value, 'room-reminder');
	const room = (voiceWriteEnabled, qqReminderReady) => p.conversation(
		{ morning: '08:00', noon: '12:00', afternoon: '15:00', evening: '20:00' }, { voiceWriteEnabled, qqReminderReady }
	).flatMap(n => n.props.children).filter(x => typeof x === 'string').join('');
	const roomText = room(true, false);
	assert.match(roomText, /提醒写入权限/);
	assert.match(roomText, /QQ 投递不可用/);
	assert.match(roomText, /DSH 主会话/);
	assert.match(room(true, true), /已开启/);
	assert.match(room(false, true), /已关闭/);
	assert.doesNotMatch(roomText, /空闲压缩阈值|自适应合批/);
});

test('绘图和相册按需载入，未保存的绘图配置可取消离开', () => {
	const warnings = [];
	const p = panel(undefined, message => { warnings.push(message); return false; });
	p.search('ComfyUI 工作流')[0].onClick();
	const drawing = p.element('ChunkTab').props;
	assert.equal(p.group().value, 'character');
	assert.equal(drawing.pick({ DrawingPane: 'drawing' }), 'drawing');
	drawing.pendingDraw.current = true;
	p.search('私人相册')[0].onClick();
	assert.equal(p.tabs().value, 'draw');
	assert.match(warnings[0], /绘图设置/);
	drawing.pendingDraw.current = false;
	p.search('原图下载')[0].onClick();
	assert.equal(p.tabs().value, 'album');
	assert.equal(p.element('ChunkTab').props.pick({ AlbumPane: 'photos' }), 'photos');
});

test('概览主聊配置按自定义上限展示调整后的两档空闲时间和强制线', () => {
	const p = panel();
	p.search('工具声明数')[0].onClick();
	const nodes = p.overviewPart({ at:Date.now(), host:{}, models:{ contextLimit:100000,
		idleThreshold:64000, idleDelayMs:900000, pressureThreshold:72000, pressureDelayMs:10000,
		emergencyPercent:80, emergencyThreshold:80000, retainTokens:16000 } });
	const text = nodes.flatMap(n => n.props.children).filter(x => typeof x === 'string').join('');
	assert.match(text, /100,000 上限估算.*64,000 \/ 900 秒.*72,000 \/ 10 秒.*80%.*80,000.*16,000/);
});

test('主人会话压缩沿用主脑，展示两档空闲时间和强制线，不恢复旧模型档位与失败开关', () => {
	const p = panel();
	assert.equal(p.search('M4摘要思考档位').length, 0);
	assert.equal(p.search('失败时尝试主聊模型').length, 0);
	p.search('紧急压缩')[0].onClick();
	assert.equal(p.element('ChunkTab').props.destination.section, 'summary');
	const nodes = p.conversation({ contextLimit:100000, idleDelayMs:900000, idleThreshold:64000,
		pressureDelayMs:10000, pressureThreshold:128000, emergencyPercent:80, reasoningChars:0,
		retainTokens:6000, summaryTokens:4096 }, {
		limits:{size:100000,idleThreshold:64000,pressureThreshold:72000,threshold:80000}
	});
	const text = nodes.flatMap(n => n.props.children).filter(x => typeof x === 'string').join('');
	assert.match(text, /ChatGPT 订阅.*思考档位.*空闲压缩延后.*紧急压缩.*备用 API/);
	assert.match(text, /Neon.*自行管理上下文.*手动 \/compact.*备用 API.*常规 API.*主聊/);
	assert.doesNotMatch(text, /M4 摘要|失败时尝试主聊模型/);
	assert.match(text, /100000.*常规 64000.*高压 72000.*发前强制 80000/);
	for (const [label, value] of [['主会话上下文上限',100000],['常规空闲等待',900],['空闲压缩阈值',64000],
		['高压空闲等待',10],['高压压缩阈值',128000],['发前强制压缩比例',80],['可读推理文本提前压缩',0],
		['保留近期原文',6000],['API 摘要输出上限',4096]]) {
		assert.equal(nodes.find(n => n.props['aria-label'] === label)?.props.value, value, label);
	}
});

test('心事只有待处理项能放下或完成，删除须确认，失败保留原记录，解绑不显示旧内容', async () => {
	const at = Date.parse('2026-01-06T09:30:00+08:00');
	const thoughts = ['open', 'parked', 'done', 'expired'].map((status, n) =>
		({ id: 't' + n, sourceId: n + 1, at: at - n, expiresAt: at + 86400000, text: '合成心事' + n, status }));
	const values = [{ together: { bound: true, thoughts } }];
	const requests = [], notices = [];
	let allow = false;
	const p = panel(async (url, init) => {
		assert.equal(url, '/api/plugins/fish-soul/persona/together');
		assert.equal(init.method, 'POST');
		const body = JSON.parse(init.body);
		requests.push(body);
		if (body.action === 'park') return Response.json({ ok: false, error: '合成冲突' }, { status: 400 });
		const list = body.action === 'remove' ? thoughts.filter(i => i.id !== body.id) :
			thoughts.map(i => i.id === body.id ? { ...i, status: 'done' } : i);
		return Response.json({ ok: true, together: { bound: true, thoughts: list } });
	});
	p.search('心事')[0].onClick();
	const view = () => p.persona(values, opts => { assert.ok(opts.danger); return allow; }, message => notices.push(message));
	assert.match(view().text, /不会自动发消息.*合成心事0.*2026-01-07 09:30 到期/u);
	assert.equal(view().buttons('标为完成').length, 1);
	assert.equal(view().buttons('放下').length, 1);
	assert.equal(view().buttons('删除').length, 4);
	await view().buttons('删除')[3].onClick();
	assert.equal(requests.length, 0);
	allow = true;
	await view().buttons('删除')[3].onClick();
	assert.doesNotMatch(view().text, /合成心事3/);
	await view().buttons('放下')[0].onClick();
	assert.equal(notices.at(-1), '合成冲突');
	await view().buttons('标为完成')[0].onClick();
	assert.equal(view().buttons('放下').length, 0);
	assert.deepEqual(requests, [{ id: 't3', action: 'remove' }, { id: 't0', action: 'park' }, { id: 't0', action: 'done' }]);
	values[0].together.bound = false;
	assert.doesNotMatch(view().text, /合成心事/);
	view().buttons('设置主会话')[0].onClick();
	assert.equal(p.tabs().value, 'sessions');
});

test('恋人基线直达共同经历，按时间倒序展示感想、变化和跨日反思证据，跳转到管理页', async () => {
	const at = Date.parse('2026-01-06T09:30:00+08:00'), day = Math.floor((at + 8 * 3600_000) / 86_400_000);
	const experiences = [1, 2].map(i => ({ id: 'e' + i, text: '经历' + i, reflection: '感想' + i, at: at + i, sourceId: i }));
	const values = [{
		together: { bound: true, experiences },
		growth: {
			config: { enabled: true },
			activity: { reflection: { at, status: 'recorded', candidateId: 2, sourceCount: 6, days: 3 } },
			items: [
				{ id: 1, text: '早期设定', status: 'active', inPrompt: true, by: 'user', updatedAt: at - 1, label: '性格' },
				{ id: 2, text: '近期观察', status: 'candidate', by: 'reflection', updatedAt: at, n: 0, days: 0, requiredCount: 5,
					requiredDays: 3, label: '性格', reflection: { at, sourceIds: [10, 11], days: [day - 1, day - 2] } }
			]
		}
	}];
	const p = panel(async (_, init) => {
		assert.deepEqual(JSON.parse(init.body), { id: 'e2', action: 'remove' });
		return Response.json({ ok: true, together: { bound: true, experiences: experiences.slice(0, 1) } });
	});
	p.tabs().onChange('relationship');
	p.persona(values).buttons('查看共同经历')[0].onClick();
	assert.equal(p.tabs().value, 'journal');
	assert.equal(p.view().value, 'changes');
	const view = p.persona(values, opts => opts.danger);
	assert.match(view.text, /经历2.*感想2.*经历1.*感想1/u);
	assert.match(view.text, /新增观察 · g2.*参考 6 条自述，跨 3 天/u);
	assert.match(view.text, /观察中.*近期观察.*证据 0 \/ 5 次.*#10（2026-01-05）.*#11（2026-01-04）.*早期设定/u);
	assert.equal(view.buttons('标为完成').length, 0);
	await view.buttons('删除')[0].onClick();
	assert.doesNotMatch(p.persona(values).text, /经历2|感想2/);
	view.buttons('管理成长记录')[0].onClick();
	assert.equal(p.tabs().value, 'relationship');
	assert.equal(p.view().value, 'growth');
	p.search('反思')[0].onClick();
	assert.equal(p.tabs().value, 'journal');
	assert.equal(p.view().value, 'changes');
	p.persona(values).buttons('查看她的记忆')[0].onClick();
	assert.equal(p.element('ChunkTab').props.destination.owner, 'self');
});

test('跨年来源日序按 UTC 解码，纽约浏览器中仍与上海日历一致', () => {
	const previous = process.env.TZ;
	const at = Date.parse('2026-01-01T00:01:00+08:00');
	const day = Math.floor((at + 8 * 3600_000) / 86_400_000);
	const growth = { items: [{ id: 1, label: '性格', text: '跨年观察', status: 'candidate', by: 'reflection',
		n: 0, requiredCount: 5, days: 0, requiredDays: 3, reflection: { at, sourceIds: [1, 2], days: [day, day - 1] } }] };
	try {
		for (const zone of ['America/New_York', 'Asia/Shanghai', 'UTC']) {
			process.env.TZ = zone;
			const p = panel();
			p.tabs().onChange('changes');
			const { text } = p.persona([{ growth, together: { bound: true, experiences: [] } }]);
			assert.match(text, /2026-01-01 00:01.*#1（2026-01-01）、#2（2025-12-31）/u, zone);
		}
	} finally {
		if (previous === undefined) delete process.env.TZ;
		else process.env.TZ = previous;
	}
});

test('绘图与相册入口识别旧网关的 not found，重新读取可恢复，保留其他错误', async () => {
	let status = 404, body = { ok: false, error: 'not found' };
	const headers = { 'x-zhaoyue-time-zone': 'UTC' };
	const p = panel(async () => Response.json(body, { status, headers }));
	p.tabs().onChange('draw');
	const { api } = p.chunkProps();
	for (const path of ['/draw/state', '/album/list', '/album/list?scene=daily']) {
		const result = await api('GET', path);
		assert.equal(result.ok, false);
		assert.match(result.error, path.startsWith('/draw/') ? /绘图设置/ : /私人相册/);
		assert.match(result.error, /网关.*版本.*重启.*刷新/);
	}
	for (const path of ['/album/photo?id=unknown', '/draw/state/extra', '/other']) {
		assert.equal((await api('GET', path)).error, 'not found');
	}
	assert.equal((await api('POST', '/draw/state')).error, 'not found');
	delete headers['x-zhaoyue-time-zone'];
	assert.equal((await api('GET', '/draw/state')).error, 'not found', '代理返回的同名错误不应被误判');
	headers['x-zhaoyue-time-zone'] = 'UTC';
	body = { ok: false, error: '未启用绘图插件。' };
	assert.equal((await api('GET', '/draw/state')).error, body.error);
	status = 503;
	body = { ok: false, starting: true };
	assert.match((await api('GET', '/album/list')).error, /还在启动/);
	status = 200;
	body = { ok: true, mounted: false };
	assert.equal((await api('GET', '/album/list')).mounted, false);
	body.mounted = true;
	assert.equal((await api('GET', '/draw/state')).mounted, true);
});

test('面板按实例响应里的当地时区显示回执和夏令时，与浏览器和角色时区分开', async () => {
	const p = panel(async () => Response.json({ ok:true }, { headers:{
		'x-zhaoyue-time-zone':'America/New_York', 'x-zhaoyue-role-time-zone':'Asia/Tokyo'
	} }));
	p.tabs().onChange('overview');
	const { api,ui } = p.chunkProps();
	assert.equal((await api('GET','/panel/overview')).ok,true);
	assert.equal(ui.timeZoneLabel, 'America/New_York');
	const start=Date.parse('2026-03-08T06:59:00Z');
	assert.equal(ui.localTime(start,'full'),'2026-03-08 01:59');
	assert.equal(ui.localTime(start+60_000,'full'),'2026-03-08 03:00');
	assert.equal(ui.localTime(start,'clock','Asia/Tokyo'),'15:59:00');
	assert.equal(ui.morningLabel({sentAt:start},start),'01:59 已发');
});

test('早安日程先调度再发送，计划推进到明天也不能冒充今天的回执', () => {
	const p = panel();
	p.tabs().onChange('overview');
	const { morningLabel } = p.chunkUi();
	const at = Date.parse('2026-01-06T08:30:00+08:00');
	const plan = { active: true, scheduledAt: at };
	assert.equal(morningLabel(plan, at - 1), '08:30 计划');
	assert.equal(morningLabel(plan, at), '已到点，待确认');
	const next = { ...plan, scheduledAt: at + 86400000 };
	assert.equal(morningLabel(next, at), '01-07 08:30 计划');
	const dispatched = { ...next, dispatchedAt: at };
	assert.equal(morningLabel(dispatched, at), '已调度，待回执');
	assert.equal(morningLabel({ ...dispatched, pending:true }, at), '回执待核对');
	const sent = { ...dispatched, sentAt:at + 60000 };
	assert.equal(morningLabel(sent, at + 60000), '08:31 已发');
	assert.equal(morningLabel({ ...sent, pending:true }, at + 60000), '08:31 已发，另有待核对');
});

test('早安未发送时显示日程停用或等待超时，已有回执优先', () => {
	const p = panel();
	p.tabs().onChange('overview');
	const { morningLabel } = p.chunkUi();
	const at = Date.parse('2026-01-06T08:30:00+08:00');
	const active = { active: true, dispatchedAt: at, scheduledAt: at + 86400000 };
	const paused = { ...active, active: false };
	assert.equal(morningLabel(paused, at), '已暂停');
	assert.equal(morningLabel(active, at + 3600000), '已调度，待回执');
	assert.equal(morningLabel(active, at + 3600001), '已调度，未见回执');
	for (const task of [active, paused]) {
		assert.equal(morningLabel({ ...task, pending: true }, at + 7200000), '回执待核对');
		assert.equal(morningLabel({ ...task, sentAt: at }, at + 7200000), '08:30 已发');
	}
});

test('设置名、旧名称、复合关键词、全角与大小写；浏览搜索不切走表单', () => {
	const p = panel();
	for (const [term, title, expectedView] of [
		['声纹', '语音与房间', 'room-voice'], ['Git', '备份与存档', 'recovery'], ['首页', '运行总览', undefined], ['缓存命中', '性能与费用', 'cache'],
		['很熟', '关系与成长', 'relationship'], ['好感度', '关系与成长', 'relationship'], ['人格成长', '关系与成长', 'growth'], ['重排', '检索与调试', 'rerank'],
		['角色 聊天模型', '主聊与分流', 'chat-models'], ['ＳＯＬ 私聊', '主聊与分流', 'chat-models'], ['Qwen 覆盖', '主聊与分流', 'chat-models'],
		['ChatGPT 订阅', '主聊与分流', 'chat-models'], ['siwc', '主聊与分流', 'chat-models'],
		['固定版本', '关于与界面', undefined],
		['相处约定', '关系与成长', 'growth'], ['模型 语音', '语音与房间', 'voice'], ['平台 桌宠', '桌面桌宠', undefined],
		['TtS', '语音与房间', 'voice'], ['推理 思考档位', '主聊与分流', 'feature-models'], ['导入 聊天记录', '备份与存档', 'backups'],
		['自适应合批', 'QQ', 'qq-habits'], ['QQ 连发', 'QQ', 'qq-habits'], ['回复时限', 'QQ', 'qq-habits'], ['群聊自主收尾', 'QQ', 'qq-habits'],
		['房间语音提醒', '语音与房间', 'room-reminder'], ['中午', '语音与房间', 'room-reminder'], ['晚上', '语音与房间', 'room-reminder']
	]) {
		const top = p.search(term)[0];
		assert.equal(top.children[1], title, term);
		if (expectedView) {
			top.onClick();
			assert.equal(p.view()?.value, expectedView, term);
		}
	}
	for (const term of ['空闲压缩', '纠正', '摘要 思考', '提示词', '回复上限'])
		assert.equal(p.search(term)[0].children[1], '上下文与搜索', term);
	for (const [term, key] of [['纠正','tone'], ['摘要 思考','summary'],
		['历史思考','history'], ['历史图片','history'], ['精简工具说明','history'], ['按话题回忆','history'], ['关键原话','history']]) {
		p.search(term)[0].onClick();
		assert.equal(p.element('ChunkTab').props.destination.section, key, term);
	}
	p.tabs().onChange('retrieval');
	assert.equal(p.search('无此页').length, 0);
	p.key('Enter');
	assert.equal(p.tabs().value, 'retrieval');
	p.key('Escape');
	assert.equal(p.input()['aria-expanded'], false);
});

test('从成长记录和关键词可直达自动整理，普通向量入口仍在页首', () => {
	const p = panel();
	p.tabs().onChange('growth');
	p.element('ChunkTab').props.jump('retrieval', 'digest');
	const pane = () => p.element('RetrievalPane').props;
	assert.equal(pane().destination.section, 'digest');
	for (const term of ['自动整理', '聊完自动记', '攒多少句', '累计句数', '聊天原文']) {
		p.search(term)[0].onClick();
		assert.equal(pane().destination.section, 'digest', term);
	}
	p.search('向量索引')[0].onClick();
	assert.equal(pane().destination, null);
});

test('异常或过期索引可全量重建，健康索引有缺项时只提示补齐', () => {
	const p = panel();
	p.tabs().onChange('retrieval');
	const config = { enabled:true, hasApiKey:true, baseURL:'https://demo.invalid', model:'fixture' };
	const coverage = { totalActiveCount:3, vectorizedCount:2, unvectorizedNewCount:1 };
	for (const [status, label] of [['error','重建全部'],['stale','重建全部'],['paused','继续重建'],['ready','补齐缺项'],['building','暂停重建']]) {
		const controls = p.retrieval({config,coverage,vecMeta:{modelId:'fixture',generationId:2,dim:4,status}})
			.filter(e => e.type==='button' && !e.props.disabled).flatMap(e => e.props.children);
		assert.ok(controls.includes(label),status + ' ' + controls.join(','));
	}
});

test('测试失败和保存冲突均立即刷新，另一窗口关闭混合检索后仍能撤销草稿', async () => {
	const requests = [];
	const p = panel(async (url, init) => {
		requests.push({url,body:JSON.parse(init.body)});
		return Response.json({ ok:false,error:'测试用响应' }, { status:url.endsWith('/probe') ? 200 : 409 });
	});
	p.tabs().onChange('retrieval');
	const config = { enabled:true, hasApiKey:true, baseURL:'https://demo.invalid', model:'fixture' };
	const values = [];
	let refreshed=0;
	const render = (patch={}) => p.retrieval({config:{...config,...patch}},values,
		{ refresh:async () => { refreshed++; }, notify:()=>{} });
	const button = (nodes,label) => nodes.find(e => e.type==='button' && e.props.children.includes(label));
	const model = nodes => nodes.find(e => e.props['aria-label']==='嵌入模型').props;
	await button(render(),'测试').props.onClick();
	assert.equal(refreshed,1);
	assert.equal(requests[0].body.draft,false);
	model(render()).onChange({target:{value:'draft-model'}});
	await button(render(),'保存嵌入设置').props.onClick();
	assert.equal(refreshed,2);
	assert.equal(requests.length,2);
	assert.equal('apiKey' in requests[1].body,false);
	assert.equal(model(render()).value,'draft-model');
	assert.equal(button(render({model:'updated'}),'保存嵌入设置').props.disabled,true);
	const external = render({enabled:false});
	assert.equal(model(external).value,'draft-model');
	assert.equal(button(external,'保存嵌入设置').props.disabled,true);
	button(external,'撤销修改').props.onClick();
	assert.equal(button(render({enabled:false}),'撤销修改'),undefined);
	assert.equal(model(render({model:'updated'})).value,'updated');
	assert.equal(requests.length,2);
});

test('输入法确认不跳转，键盘与点击均可直达，返回分类和关闭引导时恢复原页', () => {
	const p = panel();
	p.search('');
	p.key('ArrowDown');
	p.key('Enter', true);
	assert.equal(p.tabs().value, 'overview');
	p.key('Enter');
	assert.equal(p.tabs().value, 'conversation');
	p.search('相处约定')[0].onClick();
	assert.equal(p.group().value, 'character');
	assert.equal(p.tabs().value, 'relationship');
	assert.equal(p.view().value, 'growth');
	p.group().onChange('models');
	assert.equal(p.tabs().value, 'conversation');
	p.guide();
	assert.equal(p.tabs(), undefined);
	p.guide();
	assert.equal(p.tabs().value, 'conversation');
	p.guide();
	p.element('Onboarding').props.onGo('voice');
	assert.equal(p.group().value, 'channels');
	assert.equal(p.tabs().value, 'voice-room');
	assert.equal(p.view().value, 'voice');
});

test('可直接搜索两个仅主人开关，开启后隐藏失效规则，群管理与浏览开关保留', async () => {
	const requests = [];
	const p = panel(async (url, init) => {
		requests.push([url, JSON.parse(init.body)]);
		return Response.json({ ok: true });
	});
	for (const [id, name, label, hidden, visible] of [
		['qq', 'ChannelPane', '仅主人私聊', '所有群', '群管理'],
		['bili', 'BiliPane', '仅主人私信', '互关的人也回', '空闲时自己刷']
	]) {
		p.search(label)[0].onClick();
		const show = ownerOnly => p.channel(name, { [id]: { enabled: true, ownerOnly } });
		const before = show(false);
		const toggle = nodes => nodes.find(n => n.props.label === label)?.props;
		assert.equal(toggle(before).checked, false);
		assert.ok(before.some(n => n.props.label === hidden));
		await toggle(before).onChange(true);
		assert.deepEqual(requests.at(-1), ['/api/plugins/fish-soul/channels/' + id + '-config', { ownerOnly: true }]);
		const after = show(true);
		assert.equal(toggle(after).checked, true);
		assert.ok(!after.some(n => n.props.label === hidden));
		assert.ok(after.some(n => n.props.label === visible));
		await toggle(after).onChange(false);
		assert.deepEqual(requests.at(-1), ['/api/plugins/fish-soul/channels/' + id + '-config', { ownerOnly: false }]);
	}
});

test('必需步骤单独计数，主会话配置不依赖 QQ 页面，取消换绑不提交', async () => {
	const calls = [], prompts = [], messages = [];
	let accepted = false;
	const p = panel(async (url, init) => {
		calls.push([url, JSON.parse(init.body)]);
		return Response.json({ ok: true, migratedSchedules: 2 });
	}, value => { prompts.push(value); return accepted; });
	p.guide();
	const guide = { personaName: '星星', steps: [
		{ id: 'model', title: '模型', done: true },
		{ id: 'session', title: '选择主会话', done: false, tab: 'sessions' },
		{ id: 'qq', title: 'QQ', optional: true, done: true }
	] };
	const nodes = p.channel('Onboarding', null, [guide]);
	assert.match(JSON.stringify(nodes), /星星 · 开始 · 1\/2/);
	nodes.find(n => n.props['aria-label'] === '设置选择主会话').props.onClick();
	assert.equal(p.tabs().value, 'sessions');
	assert.equal(p.search('默认权限模式')[0].children[1], '主会话与权限');
	const state = [];
	const candidate = { sessionId: 'web-b', title: '历史对话', createdAt: 1000 };
	const ob = { needsSelection: true, channelId: 'private:123', recentMasterSessions: [candidate] };
	const show = () => p.channel('SessionsPane', {
		sessions: { ownerBinding: ob, targetChannel: 'owner:master' }
	}, state, message => messages.push(message));
	const select = label => show().find(n => n.props.selectProps?.['aria-label'] === label).props.selectProps;
	const button = text => show().find(n => n.type === 'button' && n.props.children.includes(text)).props;
	assert.match(JSON.stringify(show()), /请选择要继续的对话/);
	assert.equal(button('绑定主会话').disabled, true);
	assert.equal(button('应用到当前会话').disabled, true);
	assert.equal(select('选择主人会话').value, '');
	select('选择主人会话').onChange({ target: { value: 'web-b' } });
	await button('绑定主会话').onClick();
	assert.deepEqual(calls, []);
	assert.match(prompts[0], /web-b.*独立对话[\s\S]*B 站.*不开放工具/);
	ob.anchorSessionId = 'web-a';
	ob.needsSelection = false;
	accepted = true;
	await button('切换主会话').onClick();
	assert.match(prompts[1], /web-a.*web-b/);
	assert.deepEqual(calls[0], ['/api/plugins/fish-soul/sessions/bind-owner', { sessionId: 'web-b', targetChannel: 'owner:master' }]);
	assert.match(messages[0], /同步了 2/);
	ob.recentMasterSessions = [];
	assert.equal(show().some(n => n.props.selectProps?.['aria-label'] === '选择主人会话'), false);
	await select('默认权限模式').onChange({ target: { value: 'read-only' } });
	assert.deepEqual(calls[1], ['/api/plugins/fish-soul/sessions/permission-preset', { preset: 'read-only', applyNow: false }]);
	p.tabs().onChange('qq');
	assert.doesNotMatch(JSON.stringify(p.channel('ChannelPane', { qq: { enabled: true } })), /默认权限模式|选择主人会话|切换主会话/);
	p.tabs().onChange('bili');
	const bili = enabled => JSON.stringify(p.channel('BiliPane', { bili: { enabled, authInvalid: true, health: enabled ? 'invalid' : 'disabled', healthLabel: enabled ? '登录失效' : '未启用', lastError: '登录错误' } }));
	assert.doesNotMatch(bili(false), /登录失效|登录错误|未登录/);
	assert.match(bili(true), /登录失效/);
});

test('Web 标题栏用宿主会话 ID 确认切换，不将旧 QQ 号或未绑定状态当作目标', async () => {
	let action, anchor, accepted = false, active = 'web-a';
	const prompts = [], requests = [];
	const react = {
		Component: class {}, createElement: (type, props, label) => ({ type, props, label }),
		useState: initial => initial === null ? [anchor, next => { anchor = next; }] : [initial, () => {}],
		useEffect: fn => { if (!anchor) fn(); }
	};
	const load = ({ factory }) => factory(name => name === 'react' ? react : null).apply({
		effect: fn => fn(), slots: {
			inject(name, fn) { if (name === 'conversation.session.header.actions') fn(); },
			register(_, component) { action = component; }
		}
	});
	const fetch = async (url, init) => {
		if (init.method === 'GET') return Response.json({ ok: true, sessionId: active, channelId: 'owner:master', targetChannel: 'owner:master' });
		const body = JSON.parse(init.body);
		requests.push([url, body]);
		active = body.sessionId;
		return Response.json({ ok: true, sessionId: active });
	};
	runInNewContext(source, { URL, AbortController, fetch, window: {
		__ModuleLoader__: { load }, alert: assert.fail, confirm: value => { prompts.push(value); return accepted; }
	} });
	const render = (sessionId, row = {}) => action({ sessionId, useSessions: f => f({ byId: { [sessionId]: row } }) });
	assert.equal(render('web-b', { parentSession: 'web-a' }), null);
	assert.equal(render('web-b'), null);
	await new Promise(resolve => setImmediate(resolve));
	assert.equal(render('web-b').label, '切换主会话');
	await render('web-b').props.onClick();
	assert.equal(requests.length, 0);
	assert.match(prompts[0], /web-a.*web-b[\s\S]*定时任务/);
	accepted = true;
	await render('web-b').props.onClick();
	assert.deepEqual(requests, [['/api/plugins/fish-soul/sessions/bind-owner', { sessionId: 'web-b', targetChannel: 'owner:master' }]]);
	assert.equal(render('web-b').label, '已绑定主会话');
	assert.equal(render('web-b').props.disabled, true);
	assert.equal(render('web-c'), null);
});


test('主动目标失配在主动开口页可见提示、可留空跟随，且不显示号码或登录故障', async () => {
	const requests = [];
	const p = panel(async (url, init) => {
		requests.push([url, JSON.parse(init.body)]);
		return Response.json({ ok: true });
	});
	p.tabs().onChange('life');
	const data = {
		clock: { virtualNowMs: Date.now(), timeScale: 1 }, today: {}, ownerSocial: {}, routinePilot: {},
		casualProactive: { enabled: false }, proactiveConfig: { enabled: true, activeHours: [7, 22], scheduleEnabled: true,
			targets: { masterPrivateChannelId: 'private:101', selfGroupChannelIds: [] } },
		proactiveTarget: { status: 'mismatch', qqEnabled: false, qqConfigured: true }
	};
	const nodes = p.channel('LifePane', data, []);
	const text = nodes.flatMap(n => n.props.children ?? []).filter(x => typeof x === 'string').join(' ');
	assert.match(text, /不一致/);
	assert.match(text, /QQ 未启用/);
	assert.doesNotMatch(text, /登录故障|登录失败|101/);
	assert.equal(nodes.some(n => n.props.value === 'private:101'), false);
	const buttons = nodes.filter(n => n.type === 'button' && n.props.children?.includes('留空跟随'));
	assert.equal(buttons.length, 1);
	const [follow] = buttons;
	assert.ok(follow);
	await follow.props.onClick();
	await new Promise(r => setTimeout(r, 0));
	assert.deepEqual(requests.at(-1), ['/api/plugins/fish-soul/life/proactive-config', { targets: { masterPrivateChannelId: '' } }]);
});

test('自动整理说明关闭期间内容仅限手动处理、七天过期且重新打开不补处理', () => {
	const p = panel();
	p.tabs().onChange('retrieval');
	const pane = p.retrieval({ config: {}, coverage: {}, vecMeta: {}, rerank: {} });
	const digest = pane.find(n => n.type?.name === 'DigestGroup');
	assert.ok(digest);
	const data = { autoExtract: false, idleMinutes: 30, maxLines: 30, transcriptReview: false,
		pending: 2, pendingQueue: { automatic: 1, manual: 1, total: 2, expiresInDays: 7 }, running: false, last: null };
	const rendered = p.renderNode(digest, { notify: () => {} }, [data]);
	const text = rendered.flatMap(n => n.props.children ?? []).filter(x => typeof x === 'string').join(' ');
	assert.match(text, /手动处理/);
	assert.match(text, /七天|7 天/);
	assert.match(text, /重新打开不会(?:自动)?补处理/);
	assert.match(text, /自动待办 1/);
	assert.match(text, /手动待办 1/);
});

test('B站设置与共享回复位置文案说明已共用主会话的主人入口仍原路回复', () => {
	const p = panel();
	p.tabs().onChange('sessions');
	const sessions = p.channel('SessionsPane', { sessions: {
		ownerBinding: { anchorSessionId: 'sess', anchorTitle: '主会话', boundSchedules: [], recentMasterSessions: [], defaultPermissionPreset: 'auto' },
		targetChannel: 'owner:master', workspaces: [], chats: [], replyTarget: 'qq'
	} });
	const sessionText = sessions.flatMap(n => n.props.children ?? []).filter(x => typeof x === 'string').join(' ');
	assert.match(sessionText, /一律回 QQ/);
	assert.match(sessionText, /原路回复|原入口回复/);
	p.tabs().onChange('bili');
	const bili = p.channel('BiliPane', { bili: { enabled: true, loggedIn: true, uid: '100', uname: '合成', browse: {}, masterUid: '100' } });
	const biliText = bili.flatMap(n => n.props.children ?? []).filter(x => typeof x === 'string').join(' ');
	assert.match(biliText, /一律回 QQ/);
	assert.match(biliText, /原路回复|原入口回复/);
});
