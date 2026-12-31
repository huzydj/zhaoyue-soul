import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../lib/client.album.js', import.meta.url), 'utf8');
const photo = { id: '1'.repeat(64), date: '2026-01-02', sceneLabel: '插画', favorite: false };
const another = { ...photo, id: '2'.repeat(64), date: '2026-01-01' };
const page = {
	ok: true, mounted: true, items: [photo], next: photo.id, total: 2, favorites: 0,
	options: { scenes: [['daily', '日常']], engines: ['engine'], outfits: ['花园裙'] },
	frame: { enabled: false, intervalSeconds: 30 },
};

// Exercise the same lazy-loaded chunk contract as the panel, without browser
// dependencies. Effects run after each render, with isolated state per component.
function view(reply, confirm = () => assert.fail('unplanned confirmation')) {
	const calls = [], hooks = new Map(), effects = [], jumps = [];
	let active, slot, pane;
	const h = (type, props, ...children) => ({ type, props: { ...props, children } });
	const react = {
		createElement: h, Fragment: 'fragment',
		useState(initial) {
			const state = active, i = slot++;
			if (!(i in state)) state[i] = typeof initial === 'function' ? initial() : initial;
			return [state[i], next => { state[i] = typeof next === 'function' ? next(state[i]) : next; }];
		},
		useRef(value) { return react.useState({ current: value })[0]; },
		useEffect(effect, deps) {
			const state = active, i = slot++;
			if (state[i] && !deps.some((dep, k) => dep !== state[i].deps[k])) return;
			effects.push(() => { state[i]?.cleanup?.(); state[i] = { deps, cleanup: effect() }; });
		},
	};
	const load = chunk => {
		assert.equal(chunk.chunk, 'client.album.js');
		assert.equal(chunk.id, '@zhaoyue-soul/core');
		pane = chunk.factory(() => react).AlbumPane;
	};
	runInNewContext(source, { window: { __ModuleLoader__: { load } }, URLSearchParams });
	const api = async (method, path, body) => {
		calls.push({ method, path, body: body && JSON.parse(JSON.stringify(body)) });
		return reply(method, path, body);
	};
	const ui = { h, Empty: text => h('p', null, text), Muted: text => h('span', null, text),
		useConfirm: () => [confirm, null], localTime: ms => new Date(ms).toISOString(),
		Button: (props, ...children) => h('button', props, ...children) };
	const props = { api, apiBase: '/proxy/api/plugins/fish-soul', ui, jump: key => jumps.push(key) };
	const nodes = [];
	function render(node, key) {
		if (!node?.props) return;
		if (typeof node.type === 'function') {
			const name = key + node.type.name + (node.props.key || '');
			if (!hooks.has(name)) hooks.set(name, []);
			active = hooks.get(name);
			slot = 0;
			return render(node.type(node.props), name);
		}
		nodes.push(node);
		node.props.children.flat().forEach((child, i) => render(child, key + '.' + i));
	}
	async function refresh() {
		await new Promise(resolve => setImmediate(resolve));
		nodes.length = 0;
		render(h(pane, props), 'root');
		for (const effect of effects.splice(0)) effect();
	}
	const by = type => nodes.filter(node => node.type === type).map(node => node.props);
	const button = label => by('button').find(node => node.children.includes(label) || node['aria-label'] === label);
	const text = () => nodes.flatMap(node => node.props.children).filter(s => typeof s === 'string').join('');
	return { refresh, calls, jumps, by, button, text };
}

test('相册接口恢复后可直接刷新，旧错误消失并显示缩略图', async () => {
	let response = { ok: false, error: '网关版本过旧' };
	const v = view(() => response);
	await v.refresh();
	await v.refresh();
	assert.match(v.text(), /网关版本过旧/);
	assert.equal(v.by('img').length, 0);
	response = page;
	await v.button('刷新').onClick();
	await v.refresh();
	assert.doesNotMatch(v.text(), /网关版本过旧/);
	assert.equal(v.by('img').length, 1);
	assert.deepEqual(v.calls.map(c => c.path), ['/album/list', '/album/list']);
});

test('a disabled plugin links to drawing setup and makes no image requests', async () => {
	const v = view(() => ({ ok: true, mounted: false }));
	await v.refresh();
	await v.refresh();
	assert.match(v.text(), /启用角色绘图插件/);
	v.button('前往绘图设置').onClick();
	assert.deepEqual(v.jumps, ['draw']);
	assert.equal(v.by('img').length, 0);
	assert.equal(v.calls.length, 1);
});

test('cards use lazy thumbnails, forward cursor, show the correct details, and download the matching local original', async () => {
	const v = view((method, path) => {
		if (path.endsWith('/list')) return page;
		if (path.endsWith('?after=' + photo.id)) return { ...page, items: [another], next: null };
		if (path.endsWith('/photo?id=' + photo.id)) return { ok: true, item: { ...photo, prompt: '在花园里读书', caption: '一起读吗？' } };
		if (path.endsWith('/photo?id=' + another.id)) return { ok: true, item: another };
		return assert.fail(path);
	});
	await v.refresh();
	await v.refresh();
	const prefix = '/proxy/api/plugins/fish-soul/album/';
	assert.equal(v.by('img')[0].src, prefix + 'thumb?id=' + photo.id);
	assert.equal(v.by('img')[0].loading, 'lazy');
	await v.button('加载更多').onClick();
	await v.refresh();
	assert.equal(v.by('img').length, 2);
	v.button('查看 插画 · 2026-01-02').onClick();
	await v.refresh();
	await v.refresh();
	assert.equal(v.by('dialog').length, 1);
	assert.match(v.text(), /一起读吗？创作背景在花园里读书/);
	assert.equal(v.by('a')[0].href, prefix + 'image?id=' + photo.id + '&download=1');
	v.button('下一张').onClick();
	await v.refresh();
	assert.doesNotMatch(v.text(), /一起读/);
	await v.refresh();
	assert.match(v.text(), /配文未记录创作背景未记录/);
	assert.equal(v.by('img').at(-1).src, prefix + 'image?id=' + another.id);
	v.button('关闭').onClick();
	await v.refresh();
	assert.equal(v.by('dialog').length, 0);
});

test('queries encode filters and use explicit favorite and frame writes', async () => {
	const v = view((method, path, body) => {
		if (method === 'GET') return page;
		if (path === '/album/favorite') return { ok: true, favorite: body.favorite };
		if (path === '/album/frame') return { ok: true, frame: body };
		assert.fail(path);
	});
	await v.refresh();
	await v.refresh();
	assert.equal(v.calls.filter(x => x.method === 'POST').length, 0);
	const change = (label, value) => [...v.by('input'), ...v.by('select')]
		.find(el => el['aria-label'] === label).onChange({ target: { value } });
	change('服装', '蓝色 & 花纹');
	await v.refresh();
	change('引擎', 'engine');
	await v.refresh();
	change('场景', 'daily');
	await v.refresh();
	change('开始日期', '2026-01-01');
	await v.refresh();
	v.by('form')[0].onSubmit({ preventDefault() {} });
	await v.refresh();
	const params = new URL(v.calls.at(-1).path, 'http://localhost').searchParams;
	assert.equal(params.get('outfit'), '蓝色 & 花纹');
	assert.equal(params.get('from'), '2026-01-01');
	assert.equal(params.get('scene'), 'daily');
	assert.equal(params.get('engine'), 'engine');
	await v.button('收藏 插画 · 2026-01-02').onClick();
	await v.refresh();
	assert.deepEqual(v.calls.at(-1), { method: 'POST', path: '/album/favorite', body: { id: photo.id, favorite: true } });
	assert.equal(v.button('取消收藏 插画 · 2026-01-02')['aria-pressed'], true);
	change('轮播间隔秒数', '90');
	await v.refresh();
	v.by('form')[1].onSubmit({ preventDefault() {} });
	await v.refresh();
	assert.deepEqual(v.calls.at(-1), { method: 'POST', path: '/album/frame', body: { enabled: true, intervalSeconds: 90 } });
	await v.button('关闭轮播').onClick();
	await v.refresh();
	assert.deepEqual(v.calls.at(-1).body, { enabled: false, intervalSeconds: 90 });
	assert.match(v.text(), /房间相框 · 未开启/);
});

test('a failed save leaves the gallery selection unchanged and explains how to retry', async () => {
	const v = view(method => method === 'GET' ? page : { ok: false, error: '未能保存' });
	await v.refresh();
	await v.refresh();
	await v.button('收藏 插画 · 2026-01-02').onClick();
	await v.refresh();
	assert.equal(v.button('收藏 插画 · 2026-01-02')['aria-pressed'], false);
	assert.match(v.text(), /未能保存刷新/);
});

test('detail shows actual creation data, keeps zero values, edits and clears scoped feedback', async () => {
	const v = view((method, path, body) => {
		if (path.endsWith('/list')) return page;
		if (path.endsWith('/feedback')) return { ok: true, feedback: body.text ? body : null };
		return { ok: true, item: { ...photo, scene: 'daily', creation: { prompt: '最终词', seed: 0, seconds: 3,
			attempts: [{ engine: 'demo', status: 'failed', reason: 'timeout' }] } } };
	});
	await v.refresh();
	await v.refresh();
	v.button('查看 插画 · 2026-01-02').onClick();
	await v.refresh();
	await v.refresh();
	assert.match(v.text(), /实际提示词最终词种子0用时（秒）3引擎尝试demo · 失败 · timeout/);
	v.by('select').find(s => s['aria-label'] === '评价范围').onChange({ target: { value: 'scene' } });
	v.by('textarea')[0].onChange({ target: { value: '保留光影' } });
	await v.refresh();
	await v.button('保存评价').onClick();
	await v.refresh();
	assert.deepEqual(v.calls.at(-1), { method: 'POST', path: '/album/feedback', body: { id: photo.id, scope: 'scene', text: '保留光影' } });
	await v.button('撤销评价').onClick();
	await v.refresh();
	assert.equal(v.calls.at(-1).body.text, '');
	assert.equal(v.by('textarea')[0].value, '');
});

test('album deletion requires explicit confirmation, defaults to keeping chat and clears all cached views', async () => {
	let deleted = false;
	const v = view((method, path) => {
		if (path === '/album/list') return deleted ? { ...page, items: [], total: 0, next: null } : page;
		if (path.startsWith('/album/photo?')) return { ok: true, item: photo, revision: 'a'.repeat(64) };
		if (path === '/album/delete') { deleted = true; return { ok: true }; }
		assert.fail(path);
	});
	await v.refresh();
	await v.refresh();
	v.button('查看 插画 · 2026-01-02').onClick();
	await v.refresh();
	await v.refresh();
	v.button('删除照片').onClick();
	await v.refresh();
	assert.match(v.text(), /不可撤销/);
	assert.match(v.text(), /QQ.*备份/);
	assert.equal(v.by('input').find(el => el.type === 'checkbox').checked, false);
	v.button('取消删除').onClick();
	await v.refresh();
	assert.equal(v.button('确认永久删除'), undefined);
	assert.equal(v.calls.some(c => c.method === 'POST'), false);
	v.button('删除照片').onClick();
	await v.refresh();
	await v.button('确认永久删除').onClick();
	await v.refresh();
	assert.deepEqual(v.calls.find(c => c.method === 'POST'), { method: 'POST', path: '/album/delete',
		body: { id: photo.id, revision: 'a'.repeat(64), scope: 'album', confirm: true } });
	assert.equal(v.calls.at(-1).path, '/album/list');
	assert.equal(v.by('dialog').length, 0);
	assert.equal(v.by('img').length, 0);
	assert.match(v.text(), /已删除.*保留.*会话/);
});

test('conversation cleanup is opt-in per photo, errors leave the photo and unmatched history is reported', async () => {
	let count = 0;
	const v = view((method, path) => {
		if (path === '/album/list') return { ...page, items: count === 2 ? [photo] : [photo, another] };
		if (path.startsWith('/album/photo?')) return { ok: true,
			item: path.endsWith(photo.id) ? photo : another, revision: 'b'.repeat(64) };
		if (path === '/album/delete') return ++count === 1 ? { ok: false, error: '正在回传中' } : { ok: true, linked: false };
		assert.fail(path);
	});
	await v.refresh();
	await v.refresh();
	v.button('查看 插画 · 2026-01-02').onClick();
	await v.refresh();
	await v.refresh();
	v.button('删除照片').onClick();
	await v.refresh();
	const checkbox = () => v.by('input').find(el => el.type === 'checkbox');
	checkbox().onChange({ target: { checked: true } });
	await v.refresh();
	assert.match(v.text(), /未找到.*关联/);
	assert.match(v.text(), /同一次回传.*预览.*配文.*同批其他.*原图/);
	v.button('下一张').onClick();
	await v.refresh();
	await v.refresh();
	assert.equal(v.button('确认永久删除'), undefined);
	v.button('删除照片').onClick();
	await v.refresh();
	assert.equal(checkbox().checked, false);
	checkbox().onChange({ target: { checked: true } });
	await v.refresh();
	await v.button('确认永久删除').onClick();
	await v.refresh();
	assert.equal(v.calls.at(-1).body.scope, 'all');
	assert.equal(v.calls.at(-1).body.id, another.id);
	assert.equal(v.by('dialog').length, 1);
	assert.match(v.text(), /正在回传中/);
	await v.button('确认永久删除').onClick();
	await v.refresh();
	assert.equal(v.by('dialog').length, 0);
	assert.match(v.text(), /未找到.*本机会话关联/);
	assert.equal(v.by('img').length, 1);
	assert.doesNotMatch(v.text(), /正在回传中/);
});

test('reply management is lazy even in an empty album, confirms a specific reply and reports retained previews', async () => {
	const record = { caption: '冬日', at: Date.UTC(2026, 0, 2), count: 3, id: 'a'.repeat(64) };
	let allow = false, deleted = false;
	const v = view((method, path) => {
		if (path === '/album/list') return { ...page, items: [], total: 0 };
		if (path === '/album/replies') return { ok: true, items: deleted ? [] : [record] };
		if (path === '/album/replies/delete') {
			deleted = true;
			return { ok: true, linked: true, messages: 1, previews: 2, retained: 1 };
		}
		assert.fail(path);
	}, async opts => {
		assert.equal(opts.danger, true);
		assert.match(opts.description, /2026-01-02.*3 张/);
		assert.match(opts.description, /相册.*保留|保留.*相册/);
		assert.match(opts.description, /QQ.*备份/);
		return allow;
	});
	await v.refresh();
	await v.refresh();
	assert.equal(v.calls.length, 1);
	const opened = open => v.by('details').find(d => d.onToggle).onToggle({ currentTarget: { open } });
	opened(true);
	await v.refresh();
	await v.refresh();
	assert.match(v.text(), /冬日/);
	assert.doesNotMatch(v.text(), /a{64}/);
	assert.equal(v.calls.at(-1).path, '/album/replies');
	await v.button('删除回传').onClick();
	await v.refresh();
	assert.equal(deleted, false);
	allow = true;
	await v.button('删除回传').onClick();
	await v.refresh();
	await v.refresh();
	assert.deepEqual(v.calls.find(c => c.method === 'POST'),
		{ method: 'POST', path: '/album/replies/delete', body: { id: record.id, confirm: true } });
	assert.match(v.text(), /清理 1 条关联消息和 2 张预览.*1 张预览.*保留.*刷新/);
	assert.doesNotMatch(v.text(), /冬日/);
	assert.equal(v.button('删除回传'), undefined);
});
