import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../lib/client.draw.js', import.meta.url), 'utf8');
const preset = { engine: 'flare', fallback: 'seedream', resolution: '1k', quality: 'medium', complexity: 'medium' };
const fixture = {
	ok: true, mounted: true, revision: 'base', locked: [], keyed: [],
	scenes: { daily: { label: '日常' }, comic: { label: '漫画' } },
	config: { chat: preset, morning: preset, wallpaper: preset, engines: { flare: 'image-fast', seedream: 'image-alt' },
		providers: {}, scenes: {}, postprocess: {}, sampling: {} }
};
const workflow = {
	3: { class_type: 'KSampler', inputs: { positive: ['6', 0], negative: ['7', 0], latent_image: ['5', 0], seed: 42, cfg: 7 } },
	5: { class_type: 'EmptyLatentImage', inputs: { width: 768, height: 1024 } },
	6: { class_type: 'CLIPTextEncode', inputs: { text: 'blue', clip: ['4', 1] } },
	7: { class_type: 'CLIPTextEncode', inputs: { text: '' } },
	9: { class_type: 'SaveImage', inputs: { images: ['8', 0] } }
};

// Mount only the chunk. Run the actual handlers, including their async saves,
// against a synthetic API. No host instance, credentials or provider needed.
async function mount(initial = fixture, save) {
	const slots = new Map();
	const events = [], pendingDraw = { current: false };
	let values, cursor, Pane;
	const h = (type, props, ...children) => ({ type, props: { ...props, children: children.flat() } });
	const react = {
		createElement: h, Fragment: 'fragment',
		useState(init) {
			const a = values, i = cursor++;
			if (!(i in a)) a[i] = typeof init === 'function' ? init() : init;
			return [a[i], v => { a[i] = typeof v === 'function' ? v(a[i]) : v; }];
		},
		useRef: value => react.useState({ current: value })[0],
		useEffect(fn, deps) {
			const i = cursor++, last = values[i];
			if (last?.deps.every((d, j) => d === deps[j])) return;
			last?.close?.();
			values[i] = { close: fn(), deps };
		}
	};
	const load = ({ factory }) => { Pane = factory(() => react).DrawingPane; };
	runInNewContext(source, { Blob, URL, AbortController, window: {
		__ModuleLoader__: { load }, addEventListener() {}, removeEventListener() {}
	} });
	const ui = { h, Switch: 'switch', Seg: 'segment', useConfirm: () => [async () => true, null] };
	for (const name of ['Button', 'Row', 'Area', 'Input', 'Select', 'Num']) ui[name] = h.bind(null, name);
	ui.Group = (props, ...children) => h('section', {}, props.aside, ...children);
	ui.Muted = ui.Empty = text => h('span', {}, text);
	async function api(method, path, body) {
		const sent = body ? JSON.parse(JSON.stringify(body)) : null;
		events.push({ method, path, body: sent });
		if (path === '/draw/state') return structuredClone(initial);
		if (path === '/draw/preview') return { ok: true, preview: { fullPrompt: '模拟拼装', engine: 'comfy' } };
		if (path === '/draw/save') return save ? save(sent) : { ...initial, revision: 'new', config: sent.config, keyed: Object.keys(sent.keys) };
		assert.fail(path);
	}
	function* nodes(node) {
		if (typeof node?.type === 'function') {
			if (!slots.has(node.type)) slots.set(node.type, []);
			values = slots.get(node.type);
			cursor = 0;
			yield* nodes(node.type(node.props));
		} else if (node?.props) {
			yield node;
			for (const child of node.props.children) yield* nodes(child);
		}
	}
	const render = () => [...nodes(h(Pane, { api, ui, pendingDraw, notify() {} }))];
	render();
	await new Promise(resolve => setImmediate(resolve));
	const label = name => render().find(n => (n.props['aria-label'] ?? n.props.label) === name)?.props;
	const button = name => render().find(n => n.type === 'Button' && n.props.children.includes(name))?.props;
	return {
		events, pendingDraw, render, label, button, tab: name => label('绘图设置分区').onChange(name),
		click: name => button(name).onClick(), input: (name, value) => label(name).onChange({ target: { value } }),
		text: () => render().flatMap(n => n.props.children).filter(s => typeof s === 'string').join('')
	};
}

test('绘图接口恢复后可直接重新读取，旧错误消失并显示设置', async () => {
	const response = { ok: false, error: '网关版本过旧' };
	const p = await mount(response);
	assert.match(p.text(), /网关版本过旧/);
	assert.equal(p.button('保存设置'), undefined);
	Object.assign(response, fixture);
	await p.click('重新读取');
	assert.doesNotMatch(p.text(), /网关版本过旧/);
	assert.ok(p.button('保存设置'));
	assert.deepEqual(p.events.map(e => e.path), ['/draw/state', '/draw/state']);
});

test('未启用插件时仅显示启用说明，不显示可保存的假配置', async () => {
	const p = await mount({ ok: true, mounted: false });
	assert.match(p.text(), /character-draw/);
	assert.equal(p.button('保存设置'), undefined);
	await p.click('重新检查');
	assert.deepEqual(p.events.map(e => e.path), ['/draw/state', '/draw/state']);
});

test('显式允许参考图，切换服务地址清空授权和密钥，离线预览与保存分开', async () => {
	const p = await mount();
	p.input('新服务标识', 'images');
	p.click('添加服务');
	p.input('服务基址', 'https://one.example/v1');
	p.input('模型名称', 'test-1');
	p.input('API 密钥', 'first-fixture');
	assert.equal(p.label('允许向此服务发送参考图').checked, false);
	p.label('允许向此服务发送参考图').onChange(true);
	assert.equal(p.label('同源下载也使用密钥').checked, false);
	p.label('同源下载也使用密钥').onChange(true);
	p.input('服务基址', 'https://two.example/v1');
	assert.equal(p.label('API 密钥').value, '');
	assert.equal(p.label('同源下载也使用密钥').checked, false);
	assert.equal(p.label('允许向此服务发送参考图').checked, false);
	p.input('API 密钥', 'second-fixture');
	p.click('用于三个档位并关闭备用');
	p.tab('preview');
	p.input('创意', '雪中的邮筒');
	await p.click('预览请求');
	assert.match(p.text(), /模拟拼装/);
	assert.equal(p.pendingDraw.current, true);
	assert.doesNotMatch(JSON.stringify(p.events), /first-fixture|second-fixture/);
	const { body } = p.events.at(-1);
	assert.equal(body.sample.prompt, '雪中的邮筒');
	assert.equal(body.revision, 'base');
	for (const mode of ['chat', 'morning', 'wallpaper']) {
		assert.equal(body.config[mode].engine, 'images');
		assert.equal(body.config[mode].fallback, 'none');
	}
	assert.equal(body.config.morning.scheduleId, undefined);
	p.input('创意', '蓝天');
	assert.doesNotMatch(p.text(), /模拟拼装/);
	await p.click('保存设置');
	assert.deepEqual(p.events.at(-1).body.keys, { images: 'second-fixture' });
	assert.doesNotMatch(JSON.stringify(p.events.at(-1).body.config), /second-fixture/);
	p.tab('service');
	assert.equal(p.label('API 密钥').value, '');
	assert.equal(p.pendingDraw.current, false);
	assert.match(p.label('API 密钥').placeholder, /留空保留/);
	p.input('认证方式', 'x-api-key');
	assert.doesNotMatch(p.label('API 密钥').placeholder, /留空保留/);
});

test('导入 API 工作流按输入连线识别映射，禁止选择连线并可手动改映射', async () => {
	const p = await mount();
	p.input('新增服务类型', 'comfyui');
	p.click('添加服务');
	assert.equal(p.label('服务基址').value, 'http://127.0.0.1:8188/api');
	const upload = file => p.label('导入工作流').onChange({ target: { files: [file] } });
	await upload({ size: 1048577, text: assert.fail });
	assert.match(p.text(), /超过 1 MiB/);
	await upload({ text: async () => '{"nodes":[],"links":[]}' });
	assert.match(p.text(), /API 格式/);
	const withImage = { ...workflow, 10: { class_type: 'LoadImage', inputs: { image: 'input.png' } } };
	await upload({ text: async () => JSON.stringify(withImage) });
	assert.equal(p.label('绑定参考图').value, '');
	p.label('允许向此服务发送参考图').onChange(true);
	p.click('重新识别常用节点');
	assert.equal(p.label('绑定参考图').value, '10.image');
	await upload({ text: async () => JSON.stringify(workflow) });
	assert.equal(p.label('绑定正向提示词').value, '6.text');
	assert.equal(p.label('绑定宽度').value, '5.width');
	assert.equal(p.label('绑定正向提示词').children.some(item => item?.props?.value === '6.clip'), false);
	p.input('绑定负向提示词', '');
	p.input('成图节点', '9');
	await p.click('保存设置');
	const { comfy } = p.events.at(-1).body.config.providers;
	assert.deepEqual(comfy.workflow, workflow);
	assert.equal(comfy.outputNode, '9');
	assert.deepEqual(comfy.bindings, { seed: '3.seed', cfg: '3.cfg', prompt: '6.text', width: '5.width', height: '5.height' });
});

test('地址包含账号、查询或片段时，不向预览或保存接口提交', async () => {
	const p = await mount();
	p.click('添加服务');
	for (const address of ['https://images.example/?key=sample', 'http://user:pass@example.test', 'https://example.test/#sample']) {
		p.tab('service');
		p.input('服务基址', address);
		p.tab('preview');
		await p.click('预览请求');
		assert.match(p.text(), /查询参数/);
		assert.ok(!p.text().includes(address));
		await p.click('保存设置');
		assert.equal(p.events.length, 1);
	}
});

test('自定义 HTTP 的 JSON 草稿跨分区保留，错误不回显内容，切换结果类型同步路径', async () => {
	const p = await mount();
	p.input('新增服务类型', 'http');
	p.click('添加服务');
	p.input('接口地址', 'https://images.example/create');
	p.input('请求 JSON', 'unfinished-private-field');
	p.tab('preview');
	await p.click('预览请求');
	assert.equal(p.events.length, 1);
	assert.match(p.text(), /JSON 对象/);
	assert.doesNotMatch(p.text(), /unfinished-private-field/);
	p.tab('service');
	assert.equal(p.label('请求 JSON').value, 'unfinished-private-field');
	p.input('请求 JSON', '{"input":"{{prompt}}","steps":"{{steps}}"}');
	p.input('返回类型', 'url');
	assert.equal(p.label('响应字段路径').value, 'data.0.url');
	assert.equal(p.label('同源下载也使用密钥'), undefined);
	p.input('认证方式', 'bearer');
	p.label('同源下载也使用密钥').onChange(true);
	p.input('认证方式', 'x-api-key');
	assert.equal(p.label('同源下载也使用密钥').checked, false);
	p.label('同源下载也使用密钥').onChange(true);
	p.input('返回类型', 'binary');
	assert.equal(p.label('响应字段路径'), undefined);
	assert.equal(p.label('同源下载也使用密钥'), undefined);
	await p.click('保存设置');
	const { custom } = p.events.at(-1).body.config.providers;
	assert.equal(custom.resultPath, undefined);
	assert.equal(custom.downloadAuth, undefined);
	assert.deepEqual(custom.body, { input: '{{prompt}}', steps: '{{steps}}' });
});

test('实例覆盖字段只读，参数按真实类型提交，保存冲突不丢草稿', async () => {
	const sample = { ...fixture, locked: ['providers', 'chat.engine', 'scenes.comic.style'],
		config: { ...fixture.config, scenes: { comic: { style: 'paper' } } } };
	const p = await mount(sample, () => ({ ok: false, error: '其他窗口已保存' }));
	assert.equal(p.button('添加服务').disabled, true);
	p.tab('routes');
	assert.equal(p.label('主服务').disabled, true);
	p.input('选择场景', 'comic');
	assert.equal(p.label('场景风格').disabled, true);
	p.input('提示词引导 CFG', '4.5');
	p.input('固定宽度', '768');
	p.input('固定高度', '1024');
	p.tab('prompt');
	p.click('填入示例');
	p.input('负向提示词', '文字');
	p.tab('post');
	p.input('文件格式', 'webp');
	p.input('压缩质量', '85');
	p.label('移除图片元数据').onChange(true);
	p.label('自动保存四格贴纸').onChange(false);
	await p.click('保存设置');
	assert.match(p.text(), /其他窗口已保存/);
	assert.equal(p.pendingDraw.current, true);
	const { config } = p.events.at(-1).body;
	assert.deepEqual(config.sampling, { cfg: 4.5, width: 768, height: 1024 });
	assert.deepEqual(config.postprocess, { format: 'webp', quality: 85, stripMetadata: true, saveStickers: false });
	assert.equal(config.scenes.comic.style, 'paper');
	assert.match(config.promptTemplate, /{{composed}}/);
	p.tab('prompt');
	assert.equal(p.label('负向提示词').value, '文字');
	await p.click('放弃改动');
	assert.equal(p.label('负向提示词').value, '');
	assert.equal(p.pendingDraw.current, false);
});

test('旧服务不能覆盖，已选择的服务不能直接删除', async () => {
	const p = await mount();
	for (const id of ['flare', 'none', 'constructor', 'prototype', 'bad.name']) {
		p.input('新服务标识', id);
		p.click('添加服务');
		assert.equal(p.label('编辑服务'), undefined);
	}
	p.input('新服务标识', 'daily-images');
	p.click('添加服务');
	p.click('用于三个档位并关闭备用');
	p.tab('service');
	await p.click('移除');
	assert.match(p.text(), /请先在场景中改用其他服务/);
	assert.equal(p.label('编辑服务').value, 'daily-images');
	assert.equal(p.events.length, 1);
});

test('按场景单独关闭复杂度和备用服务，档位设置独立；切回跟随会移除覆盖', async () => {
	const p = await mount({ ...fixture, config: { ...fixture.config, scenes: {
		comic: { complexity: null, engine: 'seedream', fallback: 'none' }
	} } });
	p.tab('routes');
	p.input('选择场景', 'comic');
	assert.equal(p.label('场景复杂度').value, 'off');
	assert.equal(p.label('复杂度').children.some(o => o.props.value === ''), false);
	assert.equal(p.label('场景复杂度').children.some(o => o.props.value === ''), true);
	assert.equal(p.label('场景备用服务').value, 'none');
	p.input('场景风格', 'paper');
	p.input('复杂度', 'high');
	await p.click('保存设置');
	const first = p.events.at(-1).body.config;
	assert.equal(first.chat.complexity, 'high');
	assert.equal(first.scenes.comic.complexity, null);
	p.input('场景复杂度', '');
	p.input('场景备用服务', '');
	p.input('场景主服务', '');
	p.input('复杂度', 'off');
	await p.click('保存设置');
	assert.deepEqual(p.events.at(-1).body.config.scenes.comic, { style: 'paper' });
	assert.equal(p.events.at(-1).body.config.chat.fallback, 'seedream');
	assert.equal(p.events.at(-1).body.config.chat.complexity, null);
});

test('现有服务省略认证和返回类型时沿用无密钥和 Base64，不写入额外配置', async () => {
	const custom = { type: 'http', url: 'https://images.example', body: { prompt: '{{prompt}}' } };
	const p = await mount({ ...fixture, config: { ...fixture.config, providers: { custom } } });
	assert.equal(p.label('认证方式').value, 'none');
	assert.equal(p.label('返回类型').value, 'base64');
	assert.equal(p.label('API 密钥'), undefined);
	p.input('模型名称', 'offline');
	await p.click('保存设置');
	assert.deepEqual(p.events.at(-1).body.config.providers.custom, { ...custom, model: 'offline' });
});

test('紧凑工作流格式化后超过 1 MiB，重新加载仍可预览和保存', async () => {
	const large = { ...workflow, 8: { class_type: 'Example', inputs: { text: 'x'.repeat(1048100) } } };
	assert.ok(JSON.stringify(large).length < 1048576 && JSON.stringify(large, null, 2).length > 1048576);
	const model = { type: 'comfyui', url: 'http://localhost:8188', auth: 'none', workflow: large, bindings: { prompt: '6.text' } };
	const p = await mount({ ...fixture, config: { ...fixture.config, providers: { comfy: model } } });
	p.tab('preview');
	await p.click('预览请求');
	assert.equal(p.events.at(-1).path, '/draw/preview');
	p.tab('service');
	p.input('查询间隔（毫秒）', '500');
	await p.click('保存设置');
	assert.equal(p.events.at(-1).body.config.providers.comfy.workflow[8].inputs.text.length, 1048100);
});

test('主模型创作指引、全局策略与场景覆盖分别保存，场景可恢复继承', async () => {
	const p = await mount({ ...fixture, locked: ['creativeGuide.outfit', 'scenes.comic.enginePolicy'],
		config: { ...fixture.config, promptMode: 'classic', enginePolicy: 'auto',
			creativeGuide: { outfit: '保留' }, scenes: { comic: { enginePolicy: 'auto' } } } });
	p.tab('prompt');
	assert.equal(p.label('服装设计').disabled, true);
	p.input('审美方向', '明快');
	p.input('希望避免', '重复');
	p.input('构图偏好', '留白');
	p.input('提示词模式', 'concise');
	p.tab('routes');
	p.input('引擎选择', 'panel');
	p.input('选择场景', 'comic');
	assert.equal(p.label('场景引擎选择').disabled, true);
	p.input('选择场景', 'daily');
	p.input('场景引擎选择', 'auto');
	await p.click('保存设置');
	const config = p.events.at(-1).body.config;
	assert.equal(config.enginePolicy, 'panel');
	assert.equal(config.promptMode, 'concise');
	assert.equal(config.scenes.daily.enginePolicy, 'auto');
	assert.deepEqual(config.creativeGuide, { aesthetic: '明快', avoid: '重复', composition: '留白', outfit: '保留' });
	p.input('场景引擎选择', '');
	await p.click('保存设置');
	assert.deepEqual(p.events.at(-1).body.config.scenes, { daily: {}, comic: { enginePolicy: 'auto' } });
});

test('QQ 验图默认允许一次返工，关闭后持久化为布尔值', async () => {
	const p = await mount();
	p.tab('routes');
	const name = 'QQ 验图自动返工';
	assert.equal(p.label(name).checked, true);
	p.label(name).onChange(false);
	assert.equal(p.label(name).checked, false);
	await p.click('保存设置');
	assert.equal(p.events.at(-1).body.config.autoRedraw, false);
});
