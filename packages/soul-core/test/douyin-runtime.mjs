import { installTestPersona } from './persona-fixture.mjs';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { importDshPackage } from '../../shared/hostdeps.mjs';

const configPath = '/channels/douyin-config';
const flush = () => new Promise(resolve => setImmediate(resolve));
const video = [{ m: { text: 'https://www.douyin.com/video/123456789012345 https://v.douyin.com/abc/' } }];

async function fixture(t, enabled = false) {
	const home = mkdtempSync(join(tmpdir(), 'soul-douyin-'));
	const saved = process.env.DSH_HOME;
	process.env.DSH_HOME = home;
	installTestPersona(home);
	const requests = [];
	t.mock.method(globalThis, 'fetch', async url => { requests.push(url); throw Error('offline'); });
	const { Context } = await importDshPackage('cordis');
	const { apply, testHooks } = await import('../lib/index.js');
	const host = new Context();
	const events = [];
	let handler, gateway;
	const errors = [];
	const unload = () => host.fiber.dispose();
	t.after(async () => {
		await unload();
		testHooks.douyin = null;
		delete testHooks.douyinSocial;
		if (saved === undefined) delete process.env.DSH_HOME;
		else process.env.DSH_HOME = saved;
		rmSync(home, { recursive: true, force: true });
		assert.deepEqual(requests, []);
		assert.deepEqual(errors, []);
	});
	const hook = testHooks.douyin = {
		detect: async () => {
			events.push('detect');
			return [{ kind: 'edge', name: 'stub', path: 'stub' }];
		},
		launch: async () => {
			events.push('launch');
			return {
				isAlive: () => true, send: async () => ({}),
				eval: async expr => expr === 'location.href' ? 'https://www.douyin.com/' : [],
				quit: async () => events.push('quit'), detach: () => events.push('detach')
			};
		},
		driver: () => ({
			checkLogin: async () => { events.push('login'); return true; },
			list: async () => { events.push('list'); return { ok: true, conversations: [] }; },
			canary: async () => ({ ok: true })
		}),
		firstPollMs: 10, pollRangeMs: [10, 10]
	};
	testHooks.douyinSocial = {
		pollMs: 20,
		driver: { listWorks: async () => { events.push('social'); return []; } }
	};
	await apply({
		tools: { guard: () => () => {}, register: () => () => {}, include: () => () => {} },
		webServer: { register(route) { handler = route.handler; return () => {}; } },
		get(name) {
			if (name === 'connection') return { admit: () => ({ peer: { principal: { kind: 'owner' } } }) };
		},
		on: (...args) => host.on(...args), effect: (...args) => host.effect(...args),
		logger: { error: msg => errors.push(msg) },
		provide(name, value) { if (name === 'fishSoulGateway') gateway = value; }
	}, {
		qq: { enabled: false }, bili: { enabled: false }, stickers: { biliPanel: true },
		douyin: { enabled, browse: { enabled: true, mode: 'browser' }, comments: { enabled: true } },
		embedding: { enabled: false }, proactive: { enabled: false }
	});
	assert.deepEqual(errors, []);
	assert.ok(gateway);
	async function call(path, body) {
		const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]);
		req.method = body === undefined ? 'GET' : 'POST';
		req.url = '/api/plugins/fish-soul' + path;
		req.headers = { 'sec-fetch-site': 'same-origin' };
		let result;
		await handler(req, {
			setHeader() {}, writeHead(code) { assert.equal(code, 200); }, end(data) { result = JSON.parse(data); }
		});
		return result;
	}
	const toggle = async enabled => assert.equal((await call(configPath, { enabled })).ok, true);
	return { home, gateway, call, toggle, events, hook, unload, errors };
}

test('关闭时从核心入口到面板、自检、视频和 B 站 WebP 均不加载抖音运行模块', async t => {
	const loaded = new Set(), addon = new Set();
	const adapter = new URL('../../../addons/douyin/', import.meta.url).href;
	const lib = new URL('../lib/', import.meta.url).href;
	const hooks = registerHooks({
		load(url, context, next) {
			if (url.startsWith(adapter)) addon.add(url.slice(adapter.length));
			if (url.startsWith(lib)) loaded.add(url.slice(lib.length));
			return next(url, context);
		}
	});
	t.after(() => hooks.deregister());
	t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
	const { gateway, home, call, events, toggle, errors } = await fixture(t);
	assert.equal(gateway.douyin, null);
	assert.equal(gateway.douyinBrowser, null);
	assert.equal((await call(configPath, { masterName: '测试' })).ok, true);
	const patch = JSON.parse(readFileSync(join(home, 'fish-soul-config.json'), 'utf8')).douyin;
	assert.deepEqual(patch, { masterName: '测试' });
	const state = (await call('/channels/state')).douyin;
	assert.equal(state.enabled, false);
	assert.equal(state.masterName, '测试');
	assert.equal(state.host.state, 'stopped');
	assert.equal(state.channel.running, false);
	const diagnosis = await call('/diagnose');
	assert.equal(diagnosis.items.some(x => x.key === 'douyin-session'), false);
	for (const action of ['browser/start', 'browser/rescan', 'screenshot', 'self-check', 'browse-now', 'comments-now']) {
		assert.equal((await call('/douyin/' + action, { checkLogin: true })).ok, false);
	}
	assert.deepEqual(await gateway.videoNotes(video), []);
	const { loadSharp, sniffImage } = await import('../lib/imageconv.js');
	const sharp = await loadSharp();
	const still = await sharp({ create: { width: 4, height: 4, channels: 3, background: 'green' } }).webp().toBuffer();
	const animated = await sharp(Buffer.concat([Buffer.alloc(48, 10), Buffer.alloc(48, 245)]),
		{ raw: { width: 4, height: 8, channels: 3, pageHeight: 4 } }).webp({ delay: [160, 160] }).toBuffer();
	writeFileSync(join(home, 'still.webp'), still);
	writeFileSync(join(home, 'animated.webp'), animated);
	const row = { workspace_path: home, channel_id: 'bili:12' };
	const refs = [{ value: 'still.webp' }, { value: 'animated.webp' }];
	const images = await gateway.dmImages(row, refs, {});
	assert.deepEqual(images.map(x => [x.type, sniffImage(x.bytes), x.width, x.height]), [['png', 'png', 4, 4], ['gif', 'gif', 4, 4]]);
	assert.equal((await sharp(images[1].bytes, { animated: true }).metadata()).pages, 2);
	assert.deepEqual((await gateway.dmImages(row, refs, {})).map(x => x.path), images.map(x => x.path));
	assert.deepEqual(readFileSync(join(home, 'animated.webp')), animated);
	t.mock.timers.tick(100);
	await flush();
	assert.deepEqual(events, []);
	assert.equal(existsSync(join(home, 'fish-soul', 'douyin-browser')), false);
	assert.equal(gateway.db.prepare("SELECT count(*) n FROM sqlite_master WHERE name IN ('douyin_inbox','douyin_post_job')").get().n, 0);
	assert.ok(loaded.has('index.js') && loaded.has('gateway-video.js'));
	assert.equal(addon.size, 0);
	const light = new Set(['panel/routes/douyin.js']);
	assert.deepEqual([...loaded].filter(path => path.includes('douyin') && !light.has(path)), []);

	// An incomplete optional install must leave the panel usable and support retry.
	const missing = registerHooks({
		resolve(specifier, context, next) {
			if (specifier === '@zhaoyue-soul/addon-douyin') {
				throw Object.assign(new Error("Cannot find package '@zhaoyue-soul/addon-douyin'"), { code: 'ERR_MODULE_NOT_FOUND' });
			}
			return next(specifier, context);
		}
	});
	try {
		const failure = await call(configPath, { enabled: true });
		assert.equal(failure.ok, false);
		assert.equal(failure.saved, true);
		assert.match(failure.error, /未安装抖音插件/);
		assert.match(errors.shift(), /未安装抖音插件/);
		assert.equal(gateway.douyin, null);
		assert.equal((await call('/diagnose')).items.find(x => x.key === 'douyin-session').ok, false);
		assert.equal(addon.size, 0);
	} finally {
		missing.deregister();
	}

	// 同一进程从刚才的设置页启用，验证加载钩子能观测到实际模块。
	await Promise.all([toggle(true), toggle(true)]);
	await flush();
	for (const file of ['index.js', 'channel.js', 'http.js', 'social.js', 'inbox.js', 'browse.js',
		'vendor/douyin-bridge/browser.mjs']) assert.ok(addon.has(file), file);
	assert.deepEqual(events, ['detect', 'launch']);
	assert.equal((await call('/channels/state')).douyin.host.state, 'running');
});

test('重复热启停只保留一轮私信和社交轮询，视频跟随当前客户端，关闭取消在途请求', async t => {
	t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
	const { gateway, call, events, toggle, hook } = await fixture(t);
	await Promise.all([toggle(true), toggle(true)]);
	await flush();
	const first = gateway.douyin;
	const browser = gateway.douyinBrowser;
	assert.equal(first.host, browser.host);
	browser.describe = async refs => [...refs.ids, ...refs.shorts];
	assert.deepEqual(await gateway.videoNotes(video), ['123456789012345', 'https://v.douyin.com/abc/']);
	t.mock.timers.tick(10);
	await flush();
	t.mock.timers.tick(10);
	await flush();
	assert.equal(events.filter(e => e === 'login').length, 2);
	assert.equal(events.filter(e => e === 'social').length, 1);
	let inFlight;
	hook.fetch = (_url, { signal }) => new Promise((_, reject) => {
		inFlight = signal;
		signal.addEventListener('abort', () => reject(signal.reason), { once: true });
	});
	const lookup = browser.resolveShort('https://v.douyin.com/abc/');
	assert.equal(inFlight.aborted, false);
	await Promise.all([toggle(false), toggle(false)]);
	assert.equal(inFlight.aborted, true);
	assert.equal(await lookup, '');
	assert.equal(first.timer, null);
	assert.ok(first.host.disposed && !first.host.stopCollector);
	assert.equal(gateway.douyin, null);
	assert.equal(gateway.douyinBrowser, null);
	assert.deepEqual(await gateway.videoNotes(video), []);
	assert.equal((await call('/channels/state')).douyin.social, null);
	const stopped = events.slice();
	assert.equal(stopped.filter(e => e === 'quit').length, 1);
	t.mock.timers.tick(100);
	await flush();
	assert.deepEqual(events, stopped);

	await toggle(true);
	await flush();
	assert.notEqual(gateway.douyin, first);
	assert.notEqual(gateway.douyinBrowser, browser);
	assert.equal(events.filter(e => e === 'launch').length, 2);
	t.mock.timers.tick(10);
	await flush();
	assert.equal(events.filter(e => e === 'login').length, 3);
});

test('WebP 动图转为 GIF 超出平台预算时改用首帧 PNG，并复用缓存', async t => {
	const { loadSharp, MAX_OUTPUT_BYTES, prepareImage, sniffImage } = await import('../lib/imageconv.js');
	const sharp = await loadSharp();
	const cacheDir = mkdtempSync(join(tmpdir(), 'oversize-animation-'));
	t.after(() => rmSync(cacheDir, { force: true, recursive: true }));
	const src = join(cacheDir, 'animated.webp');
	const animated = await sharp(Buffer.concat([Buffer.alloc(48, 10), Buffer.alloc(48, 245)]),
		{ raw: { width: 4, height: 8, channels: 3, pageHeight: 4 } }).webp({ delay: [160, 160] }).toBuffer();
	writeFileSync(src, animated);
	const gif = t.mock.method(sharp.prototype, 'gif', () => ({
		toBuffer: async () => Buffer.alloc(MAX_OUTPUT_BYTES + 1, 'GIF89a')
	}));
	const result = await prepareImage(src, { cacheDir });
	assert.equal(gif.mock.callCount(), 1);
	assert.equal(sniffImage(result.bytes), 'png');
	assert.deepEqual([result.width, result.height], [4, 4]);
	assert.equal((await prepareImage(src, { cacheDir })).path, result.path);
	assert.equal(gif.mock.callCount(), 1);
});

test('WebP 无法转换时不借用抖音窗口，B 站跳过不支持的图片，抖音保留原图降级', async t => {
	t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
	const { home, gateway } = await fixture(t, true);
	await flush();
	const { prepareImage } = await import('../lib/imageconv.js');
	const row = { workspace_path: home, channel_id: 'bili:12' };
	// 即使有运行中的专用浏览器，转换失败也不能把图片交给它。
	const file = join(home, 'broken.webp');
	writeFileSync(file, Buffer.from('RIFF....WEBP'));
	const convert = t.mock.fn();
	gateway.douyin.host.canvasConvert = convert;
	assert.equal(await prepareImage(file, { cacheDir: home, canvasConvert: convert }), null);
	assert.deepEqual(await gateway.dmImages(row, [{ value: file }], {}), []);
	const [raw] = await gateway.dmImages({ ...row, channel_id: 'douyin:12' }, [{ value: file }], {});
	assert.equal(raw.converted, false);
	assert.equal(convert.mock.callCount(), 0);
});

test('抖音启动中关闭会回收迟到的浏览器，下一轮等待回收且卸载后不再轮询', async t => {
	t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
	const { gateway, toggle, events, hook, unload } = await fixture(t, true);
	await flush();
	assert.equal(gateway.douyin.running, true);
	await toggle(false);
	const pending = Promise.withResolvers();
	const launch = hook.launch;
	hook.launch = async () => { const b = await launch(); await pending.promise; return b; };
	await toggle(true);
	await flush();
	const late = gateway.douyin;
	const stop = toggle(false);
	await flush();
	assert.ok(late.host.disposed);
	const restart = toggle(true);
	await flush();
	assert.deepEqual(events, ['detect', 'launch', 'quit', 'detect', 'launch']);
	pending.resolve();
	await Promise.all([stop, restart]);
	await flush();
	assert.deepEqual(events.slice(-3), ['quit', 'detect', 'launch']);
	assert.equal(late.host.browser, null);
	assert.equal(late.host.stopCollector, null);
	const current = gateway.douyin;
	const login = Promise.withResolvers();
	current.driver.checkLogin = () => login.promise;
	t.mock.timers.tick(10);
	await flush();
	await unload();
	login.resolve(true);
	t.mock.timers.tick(100);
	await flush();
	assert.equal(current.timer, null);
	assert.equal(events.at(-1), 'detach');
	assert.ok(!events.includes('list'));
});

test('更换错误的浏览器设置可以热恢复，启动中关闭会等到旧进程退出，改设置不会解除暂停', async t => {
	t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
	const { call, toggle, hook, gateway, events } = await fixture(t);
	const launch = hook.launch;
	let broken = true;
	hook.launch = async options => {
		if (broken) throw Error('测试浏览器不可用');
		return launch(options);
	};
	await toggle(true);
	await flush();
	const host = gateway.douyin.host;
	assert.equal(host.state, 'error');
	broken = false;
	assert.ok((await call(configPath, { browser: { kind: 'chrome' } })).ok);
	await flush();
	assert.equal(host.state, 'running');
	await toggle(false);
	const pending = Promise.withResolvers();
	hook.launch = async options => { const browser = await launch(options); await pending.promise; return browser; };
	await toggle(true);
	await flush();
	const starting = gateway.douyin.host;
	assert.equal(starting.state, 'starting');
	const close = call('/douyin/browser/close', {});
	await flush();
	pending.resolve();
	assert.equal((await close).ok, true);
	assert.equal(starting.state, 'paused');
	assert.equal(starting.browser, null);
	assert.equal(events.at(-1), 'quit');
	const before = events.length;
	assert.ok((await call(configPath, { browser: { kind: 'edge' } })).ok);
	await flush();
	assert.equal(events.length, before);
	assert.ok((await call('/douyin/browser/start', {})).ok);
	assert.equal(starting.running, true);
});

test('抖音运行模块上次初始化失败时允许面板显式重试', async () => {
	const { handleDouyinRoute } = await import('../lib/panel/routes/douyin.js');
	let runtime, result, count = 0;
	const deps = {
		getConfig: () => ({ douyin: { enabled: true } }), getDouyin: () => runtime,
		syncDouyin() {
			count++;
			runtime = { douyin: { running: true }, douyinHost: { start: async ({ resume }) => resume } };
		}
	};
	await handleDouyinRoute({ method:'POST', path:'/douyin/browser/start', deps,
		readBody:async () => '{}', sameOrigin: () => true, send: (_, data) => { result = data; } });
	assert.equal(count, 1);
	assert.equal(result.ok, true);
});

test('B 站未登录不预热，验证后立即加载，关闭时撤销刷新', async t => {
	const { BiliEmotes } = await import('../lib/bili-emotes.js');
	const list = t.mock.method(BiliEmotes.prototype, 'list', async () => []);
	const intervals = t.mock.method(globalThis, 'setInterval');
	const cleared = t.mock.method(globalThis, 'clearInterval');
	const { gateway, call } = await fixture(t);
	assert.equal(list.mock.callCount(), 0);
	gateway.bili.client.verify = async () => {};
	const toggle = async enabled => assert.equal((await call('/channels/bili-config', { enabled })).ok, true);
	await toggle(true);
	assert.equal(list.mock.callCount(), 0);
	const { client } = gateway.bili;
	Object.defineProperty(client, 'hasCredentials', { get: () => true });
	client.setAuthorization('verified');
	assert.equal(list.mock.callCount(), 1);
	const timer = intervals.mock.calls.findLast(c => c.arguments[1] === 3600_000);
	assert.ok(timer);
	await toggle(false);
	assert.ok(cleared.mock.calls.some(c => c.arguments[0] === timer.result));
	timer.arguments[0]();
	assert.equal(list.mock.callCount(), 1);
});

test('B 站表情数量随配置更新，登出时取消旧缓存和在途结果', async t => {
	t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
	const { gateway, call } = await fixture(t);
	const { client } = gateway.bili;
	const { BiliEmotes } = await import('../lib/bili-emotes.js');
	const run = t.mock.method(BiliEmotes.prototype, 'list');
	const response = { data: { packages: [{ text: '通用', emote: [{ text:'[笑哭]' }, { text:'[喜欢]' }] }] } };
	const pending = Promise.withResolvers();
	client.verify = async () => {};
	client.call = async () => response;
	await call('/channels/bili-config', { enabled:true });
	Object.defineProperty(client, 'hasCredentials', { get: () => true });
	client.setAuthorization('verified');
	await flush();
	const box = run.mock.calls[0].this;
	assert.equal(box.codes.length, 2);
	gateway.getConfig().stickers.biliPanelListed = 1;
	client.setAuthorization('verified');
	await flush();
	assert.equal(box.codes.length, 1);
	client.call = async () => pending.promise;
	gateway.getConfig().stickers.biliPanelListed = 2;
	client.setAuthorization('verified');
	assert.ok(box.pending);
	client.setAuthorization('invalid');
	assert.equal(box.codes.length, 0);
	pending.resolve(response);
	await flush();
	assert.equal(box.codes.length, 0);
	assert.equal(box.pending, null);
});

test('抖音设置在关闭时仍可开启，过期的运行状态不会触发截图或浏览器重扫', async () => {
	let pane, toggle, rescan, login = false;
	const react = { useState: value => [value, () => {}], useEffect() {} };
	const load = ({ factory }) => { pane = factory(() => react).DouyinPane; };
	runInNewContext(readFileSync(new URL('../lib/client.douyin.js', import.meta.url), 'utf8'),
		{ window: { __ModuleLoader__: { load } } });
	const ui = {
		useForm: (_, init) => [init()], Switch: 'switch',
		h(type, props) {
			if (type?.name === 'LoginView') login = true;
			if (type === 'switch' && props.label === '抖音接入') toggle = props;
		},
		IconButton(_, label, action, options) { if (label === '重新查找') rescan = options; },
		Row() {}, Muted() {}, Group() {}, Select() {}, Area() {}, Button() {}, Tag() {}, State() {}, Input() {}, Num() {}
	};
	const calls = [];
	pane({
		ui, data: { douyin: { enabled: false, host: { state: 'running' } } }, refresh() {},
		api: async (method, path, body) => { calls.push([method, path, body.enabled]); return { ok: true }; }
	});
	assert.equal(login, false);
	assert.equal(rescan.disabled, true);
	assert.equal(toggle.disabled, false);
	await toggle.onChange(true);
	assert.deepEqual(calls, [['POST', configPath, true]]);
});
