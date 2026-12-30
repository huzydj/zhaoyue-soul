import assert from 'node:assert/strict';
import test from 'node:test';
import { authHeaders, previewProvider, providerUrl, requestProvider, validateProvider } from './providers.mjs';

const png64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const png = Buffer.from(png64, 'base64');
const ref = { buffer: png, mime: 'image/png', filename: 'local-name.png' };
const sample = { prompt: '折纸 "{{seed}}"\n晨光', width: 768, height: 1024, steps: 18, cfg: 6.5, seed: 0 };
const http = {
	type: 'http', url: 'https://images.example.org/draw', model: 'example',
	body: { model: '{{model}}', caption: '题目 {{prompt}}', settings: ['{{ seed }}', '{{width}}', '{{cfg}}', false] },
};
const comfy = {
	type: 'comfyui', url: 'https://images.example.org/comfy/', pollMs: 100,
	workflow: {
		'3': { class_type: 'KSampler', inputs: { seed: 5, steps: '{{steps}}', positive: ['6', 0] } },
		'6': { class_type: 'CLIPTextEncode', inputs: { text: '' }, _meta: { title: 'local caption' } },
		'7': { class_type: 'PreviewImage', inputs: { images: ['3', 0] } },
		'8': { class_type: 'SaveImage', inputs: { images: ['3', 0] } },
		'9': { class_type: 'SaveImage', inputs: { images: ['3', 0] } },
	},
	bindings: { prompt: '6.text', seed: '3.seed' },
};
const run = (provider, fetchImpl, opts) => requestProvider({ provider, vars: sample, fetchImpl, ...opts });
const unknown = error => error.noFallback === true && !/private|example\.org/.test(error.message);
const rejected = error => !error.noFallback && !/private|example\.org/.test(error.message);

test('服务地址、认证和模板错误在提交前发现，预览不执行代码或递归展开主人输入', () => {
	for (const url of ['file:///image.png', '/prompt', 'https://name:test@example.org', 'https://example.org/?key=test', 'data:abc']) {
		assert.throws(() => providerUrl(url), /绘图地址/);
	}
	assert.deepEqual(authHeaders({}, 'should-not-use'), {});
	assert.throws(() => authHeaders({ auth: 'bearer' }, ''), /密钥/);
	for (const bad of [
		{ auth: 'unknown' }, { body: [] }, { body: { fixed: 'no input' } }, { resultType: 'xml' },
		{ resultPath: 'data..url' }, { resultPath: 'constructor.name' }, { body: { prompt: '{{prompt}} {{apiKey}}' } },
		{ body: { prompt: '{{prompt}} {{images}}' } }, { body: JSON.parse('{"prompt":"{{prompt}}","__proto__":{}}') },
	]) assert.throws(() => validateProvider({ ...http, ...bad }));
	const preview = previewProvider({ ...http, auth: 'bearer' }, sample);
	assert.deepEqual(preview, {
		method: 'POST', url: http.url,
		body: { model: 'example', caption: '题目 ' + sample.prompt, settings: [0, 768, 6.5, false] },
	});
});

test('HTTP 先按请求展开参数与多张参考图，再按点路径读取 Base64 成图', async () => {
	const provider = { ...http, auth: 'x-api-key', body: { ...http.body, refs: '{{images}}' }, resultPath: 'results.0.image' };
	const original = structuredClone(provider);
	const preview = previewProvider(provider, sample);
	assert.deepEqual(preview.body.refs, ['[参考图]']);
	const { buffer, used } = await run(provider, (url, init) => {
		assert.equal(url, http.url);
		assert.equal(init.method, 'POST');
		assert.equal(init.redirect, 'manual');
		assert.equal(init.headers['X-API-Key'], 'fixture');
		assert.deepEqual(JSON.parse(init.body), {
			...preview.body, refs: ['data:image/png;base64,' + png64, 'data:image/webp;base64,YWJj'],
		});
		return Response.json({ results: [{ image: 'data:image/png;base64,' + png64 }] });
	}, { apiKey: 'fixture', refList: [ref, { mime: 'image/webp', buffer: Buffer.from('abc') }] });
	assert.deepEqual(used, new Set(['model', 'prompt', 'seed', 'width', 'cfg', 'images']));
	assert.deepEqual(buffer, png);
	assert.deepEqual(provider, original);
	assert.deepEqual((await run(http, () => Response.json({ data: [{ b64_json: png64 }] }))).buffer, png);
	assert.deepEqual((await run({ ...http, resultType: 'binary' }, () => new Response(png))).buffer, png);
});

test('HTTP 只从同源下载，下载不含认证，拒绝重定向和跨域成图', async () => {
	const provider = { ...http, auth: 'bearer', resultType: 'url' };
	const opts = { apiKey: 'fixture' };
	const calls = [];
	const result = await run(provider, (url, init) => {
		calls.push({ url, init });
		return calls.length === 1 ? Response.json({ data: [{ url: '/result.png?download=1' }] }) : new Response(png);
	}, opts);
	assert.deepEqual(result.buffer, png);
	assert.equal(calls[0].init.headers.Authorization, 'Bearer fixture');
	assert.equal(calls[1].url, 'https://images.example.org/result.png?download=1');
	assert.equal(calls[1].init.headers, undefined);
	assert.equal(calls[1].init.redirect, 'manual');
	for (const target of ['//other.example.org/img', 'http://images.example.org/img', 'https://name:test@images.example.org']) {
		let n = 0;
		await assert.rejects(run({ ...provider, downloadAuth: true }, () => {
			n++;
			return Response.json({ data: [{ url: target }] });
		}, opts), unknown);
		assert.equal(n, 1);
	}
	await assert.rejects(run(provider, () => Response.redirect('https://other.example.org'), opts), unknown);
	let count = 0;
	await assert.rejects(run({ ...provider, downloadAuth: true }, (url, init) => {
		count++;
		return init.method === 'POST' ? Response.json({ data: [{ url: '/result' }] }) : Response.redirect('https://other.example.org');
	}, opts), unknown);
	assert.equal(count, 2);
});

test('服务拒绝可回退，提交结果未知或成图损坏不重画，错误不带服务正文与密钥', async () => {
	await assert.rejects(run(http, () => new Response('private', { status: 422 })), rejected);
	await assert.rejects(run(http, () => new Response('private', { status: 502 })), unknown);
	await assert.rejects(run(http, () => { throw new Error('private'); }), unknown);
	await assert.rejects(run(http, () => Response.json({ error: 'private' })), unknown);
	await assert.rejects(run(http, () => Response.json({ data: [{ b64_json: 'private!' }] })), unknown);
	await assert.rejects(run(http, () => new Response('private invalid JSON')), unknown);
	let cancelled = 0;
	for (const headers of [{ 'content-length': String(22 * 1024 * 1024) }, {}]) {
		const chunk = new Uint8Array(1024 * 1024);
		const stream = new ReadableStream({ pull: c => c.enqueue(chunk), cancel: () => { cancelled++; } });
		await assert.rejects(run({ ...http, resultType: 'binary' }, () => new Response(stream, { headers })), unknown);
	}
	assert.equal(cancelled, 2);
});

test('ComfyUI 验证 API 节点、变量和连线，预览不改写工作流或附带编辑器元数据', () => {
	for (const bad of [
		{ workflow: { nodes: [], links: [] } }, { workflow: { '1': {} } }, { outputNode: '42' }, { pollMs: 1 },
		{ bindings: { prompt: '3.positive' } }, { bindings: { prompt: '6.text', seed: '6.text' } },
		{ bindings: { prompt: '6.missing' } }, { bindings: { prompt: '__proto__.value' } },
		{ bindings: { prompt: '6.text', images: '3.seed' } }, { bindings: {} },
	]) assert.throws(() => validateProvider({ ...comfy, ...bad }));
	const preview = previewProvider(comfy, sample);
	assert.equal(preview.url, comfy.url + 'prompt');
	assert.equal(preview.body.prompt[6].inputs.text, sample.prompt);
	assert.equal(preview.body.prompt[6]._meta, undefined);
	assert.deepEqual(preview.body.prompt[3].inputs, { seed: 0, steps: 18, positive: ['6', 0] });
	assert.equal(comfy.workflow[6].inputs.text, '');
	assert.equal(comfy.workflow[3].inputs.seed, 5);
});

test('ComfyUI 上传单张参考图，只查询本次任务，选择指定成图节点，保留服务路径前缀', async () => {
	const provider = {
		...comfy, outputNode: '9', auth: 'bearer',
		workflow: { ...comfy.workflow, '10': { class_type: 'LoadImage', inputs: { image: '' } } },
		bindings: { ...comfy.bindings, image: '10.image' },
	};
	const calls = [];
	const result = await run(provider, async (url, init) => {
		const endpoint = url.slice(comfy.url.length);
		calls.push(endpoint.split('?')[0]);
		assert.equal(init.headers.Authorization, 'Bearer fixture');
		assert.equal(init.redirect, 'manual');
		if (endpoint === 'upload/image') {
			const image = init.body.get('image');
			assert.equal(init.body.get('type'), 'input');
			assert.notEqual(image.name, ref.filename);
			assert.equal(image.type, ref.mime);
			assert.deepEqual(Buffer.from(await image.arrayBuffer()), png);
			return Response.json({ name: 'input.png', subfolder: 'draw', type: 'input' });
		}
		if (endpoint === 'prompt') {
			const { prompt } = JSON.parse(init.body);
			assert.equal(prompt[10].inputs.image, 'draw/input.png');
			assert.equal(prompt[6].inputs.text, sample.prompt);
			return Response.json({ prompt_id: 'own-id' });
		}
		if (endpoint === 'history/own-id') {
			if (calls.length === 3) return Response.json({ 'other-id': { outputs: {} } });
			return Response.json({ 'own-id': { status: { completed: true }, outputs: {
				'7': { images: [{ filename: 'temp.png', type: 'temp' }] },
				'8': { images: [{ filename: 'else.png', type: 'output' }] },
				'9': { images: [{ filename: 'out 1.png', subfolder: 'cats/蓝', type: 'output' }] },
			} } });
		}
		assert.deepEqual(Object.fromEntries(new URL(url).searchParams), {
			filename: 'out 1.png', subfolder: 'cats/蓝', type: 'output',
		});
		return new Response(png);
	}, { apiKey: 'fixture', refList: [ref] });
	assert.deepEqual(result.used, new Set(['seed', 'steps', 'prompt', 'image']));
	assert.deepEqual(calls, ['upload/image', 'prompt', 'history/own-id', 'history/own-id', 'view']);
	assert.deepEqual(result.buffer, png);
	assert.equal(provider.workflow[10].inputs.image, '');
});

test('参考图数量和槽位不一致时在上传或付费前拒绝', async t => {
	const fetch = t.mock.fn();
	for (const provider of [comfy, http]) await assert.rejects(run(provider, fetch, { refList: [ref] }), /参考图/);
	const one = { ...http, body: { task: '{{prompt}}', ref: '{{image}}' } };
	await assert.rejects(run(one, fetch, { refList: [ref, ref] }), /一张/);
	await assert.rejects(run(one, fetch), /一张/);
	await assert.rejects(run({ ...comfy, auth: 'bearer' }, fetch), /密钥/);
	assert.equal(fetch.mock.callCount(), 0);
});

test('面板预览按实际参考图状态校验，空数组与必填单图独立处理', async () => {
	const optional = { ...http, body: { task: '{{prompt}}', refs: '{{images}}' } };
	const single = { ...http, body: { task: '{{prompt}}', ref: '{{image}}' } };
	assert.deepEqual(previewProvider(optional, sample, false).body.refs, []);
	assert.deepEqual(previewProvider(optional, sample, true).body.refs, ['[参考图]']);
	assert.throws(() => previewProvider(single, sample, false), /参考图/);
	assert.throws(() => previewProvider(comfy, sample, true), /参考图/);
	assert.equal(previewProvider(single, sample, true).body.ref, '[参考图]');
	await run(optional, (_url, init) => {
		assert.deepEqual(JSON.parse(init.body).refs, []);
		return Response.json({ data: [{ b64_json: png64 }] });
	});
	await run(single, (_url, init) => {
		assert.equal(JSON.parse(init.body).ref, 'data:image/png;base64,' + png64);
		return Response.json({ data: [{ b64_json: png64 }] });
	}, { refList: [ref] });
});

test('同一个 ComfyUI 模板并发执行互不覆盖，直接占位符和节点映射可以混用', async () => {
	const provider = { ...comfy, bindings: { seed: '3.seed' },
		workflow: { ...comfy.workflow, '6': { class_type: 'CLIPTextEncode', inputs: { text: 'pic {{prompt}}' } } } };
	const accepted = Promise.withResolvers();
	const calls = [];
	const fetchImpl = async (url, init) => {
		if (url.endsWith('prompt')) {
			const { prompt } = JSON.parse(init.body);
			const seed = prompt[3].inputs.seed;
			calls.push([prompt[6].inputs.text, seed]);
			if (seed === 1) await accepted.promise;
			return Response.json({ prompt_id: 'id-' + seed });
		}
		if (url.includes('/history/')) {
			const id = url.split('/').at(-1);
			return Response.json({ [id]: { outputs: { 8: { images: [{ filename: id + '.png', type: 'output' }] } } } });
		}
		return new Response(new URL(url).searchParams.get('filename'));
	};
	const first = run(provider, fetchImpl, { vars: { ...sample, prompt: 'one', seed: 1 } });
	const second = await run(provider, fetchImpl, { vars: { ...sample, prompt: 'two', seed: 2 } });
	accepted.resolve();
	assert.equal((await first).buffer.toString(), 'id-1.png');
	assert.equal(second.buffer.toString(), 'id-2.png');
	assert.deepEqual(calls, [['pic one', 1], ['pic two', 2]]);
});

test('ComfyUI 仅取最终 output，不取临时预览，不允许换节点补交或重复计费', async () => {
	const request = (record, override = {}) => run({ ...comfy, ...override }, url => {
		if (url.endsWith('/prompt')) return Response.json({ prompt_id: 'p' });
		if (url.endsWith('/history/p')) return Response.json({ p: record });
		assert.equal(new URL(url).searchParams.get('filename'), 'ok.png');
		return new Response(png);
	});
	const good = { outputs: {
		'7': { images: [{ type: 'temp', filename: 'temp.png' }] },
		'8': { images: [{ type: 'output', filename: 'ok.png' }] },
	} };
	assert.deepEqual((await request(good)).buffer, png);
	await assert.rejects(request(good, { outputNode: '9' }), unknown);
	await assert.rejects(request({ outputs: {} }), unknown);
	await assert.rejects(request({ outputs: { '8': { images: [{ type: 'output', filename: '../file' }] } } }), unknown);
	await assert.rejects(request({ status: { status_str: 'error', messages: ['private'] } }), rejected);
	await assert.rejects(run(comfy, () => Response.json({ prompt_id: '../p' })), unknown);
});

test('取消在排队等待中立即生效，不触碰 ComfyUI 全局任务队列', async () => {
	const control = new AbortController();
	const calls = [];
	const started = Promise.withResolvers();
	const pending = run(comfy, url => {
		calls.push(url);
		if (url.endsWith('/prompt')) return Response.json({ prompt_id: 'p' });
		started.resolve();
		return Response.json({});
	}, { signal: control.signal });
	await started.promise;
	control.abort();
	await assert.rejects(pending, { name: 'AbortError', noFallback: true });
	await assert.rejects(run(comfy, url => calls.push(url), { signal: control.signal }), { name: 'AbortError' });
	assert.deepEqual(calls, [comfy.url + 'prompt', comfy.url + 'history/p']);
});

test('整次请求共享超时，提交后读取响应卡住时中止流且禁止回退', async t => {
	t.mock.timers.enable({ apis: ['setTimeout'] });
	let stopped = false;
	const started = Promise.withResolvers();
	const pending = run(http, () => new Response(new ReadableStream({
		pull() { started.resolve(); }, cancel() { stopped = true; },
	})), { timeoutMs: 3200 });
	await started.promise;
	t.mock.timers.tick(3200);
	await assert.rejects(pending, error => unknown(error) && /超时/.test(error.message));
	assert.ok(stopped);
});
