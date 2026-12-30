// Additional image backends. Only template values can be supplied by a draw task.
import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';

const MiB = 1024 * 1024;
const MAX_IMAGE = 20 * MiB;
const variables = new Set([
	'prompt', 'negative', 'model', 'size', 'width', 'height', 'seed', 'quality',
	'steps', 'cfg', 'scene', 'mode', 'aspect', 'image', 'images',
]);
const reserved = new Set(['__proto__', 'prototype', 'constructor']);
const record = value => value !== null && typeof value === 'object' &&
	(Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
const safeKey = key => key && !reserved.has(key);
const validNode = value => typeof value === 'string' && safeKey(value) && /^[\w:-]+$/.test(value);

// Never echo remote failure payloads, URLs, exception causes or headers to a tool.
export class ProviderError extends Error {}
function check(condition, message) {
	if (!condition) throw new ProviderError(message);
}

export function providerUrl(value) {
	const url = typeof value === 'string' && /^https?:\/\//i.test(value) && URL.parse(value);
	check(url && !url.username && !url.password && !/[?#\\\r\n]/.test(value),
		'绘图地址必须是 HTTP(S) 地址，不能含账号、密码、查询参数或片段。');
	return url;
}

export function authHeaders(provider, apiKey) {
	const mode = provider.auth ?? 'none';
	if (mode === 'none') return {};
	check(mode === 'bearer' || mode === 'x-api-key', '不支持的绘图认证方式。');
	check(typeof apiKey === 'string' && apiKey.trim() && !/[\r\n]/.test(apiKey), '请为此绘图服务单独配置密钥。');
	return mode === 'bearer' ? { Authorization: 'Bearer ' + apiKey.trim() } : { 'X-API-Key': apiKey.trim() };
}

function resultPath(provider) {
	const path = provider.resultPath || (provider.resultType === 'url' ? 'data.0.url' : 'data.0.b64_json');
	check(typeof path === 'string' && path.split('.').every(safeKey), '成图字段请填有效的点分路径。');
	return path.split('.');
}

function workflowTemplate({ workflow, bindings = {}, outputNode, pollMs = 1000 }) {
	check(record(workflow) && Object.keys(workflow).length && !Array.isArray(workflow.nodes),
		'请导入 ComfyUI 的 API 格式工作流，使用节点编号作为键。');
	check(Number.isInteger(pollMs) && pollMs >= 100 && pollMs <= 60000, '轮询间隔应为 100～60000 毫秒。');
	const nodes = {};
	for (const [id, node] of Object.entries(workflow)) {
		check(validNode(id) && record(node) && typeof node.class_type === 'string' &&
			node.class_type.trim() && record(node.inputs), 'ComfyUI 节点需要编号、class_type 和 inputs。');
		// Omit editor metadata. Bindings override the corresponding input in this copy only.
		nodes[id] = { class_type: node.class_type, inputs: { ...node.inputs } };
	}
	if (outputNode != null && outputNode !== '') {
		check((validNode(outputNode) || Number.isSafeInteger(outputNode)) && Object.hasOwn(nodes, outputNode),
			'工作流里找不到指定的成图节点。');
	}
	check(record(bindings), 'ComfyUI 参数映射需要 JSON 对象。');
	const mapped = new Set();
	for (const [key, path] of Object.entries(bindings)) {
		const [id, field, extra] = typeof path === 'string' ? path.split('.') : [];
		check(variables.has(key) && key !== 'images' && validNode(id) && safeKey(field) && extra === undefined &&
			Object.hasOwn(nodes, id) && Object.hasOwn(nodes[id].inputs, field), 'ComfyUI 参数映射需指向有效的节点编号.输入名。');
		const current = nodes[id].inputs[field];
		check(!mapped.has(path) && (current === null || typeof current !== 'object'), '参数映射不能重复或覆盖节点连线。');
		mapped.add(path);
		nodes[id].inputs[field] = '{{' + key + '}}';
	}
	return nodes;
}

function compose(provider, vars, images) {
	check(record(provider) && ['http', 'comfyui'].includes(provider.type), '不支持的绘图服务类型。');
	const base = providerUrl(provider.url).href;
	check(['none', 'bearer', 'x-api-key'].includes(provider.auth ?? 'none'), '不支持的绘图认证方式。');
	const comfy = provider.type === 'comfyui';
	const used = new Set();
	// Limit expansion even for a small template repeating a large input.
	let remaining = 64 * MiB;
	function slot(key) {
		check(variables.has(key) && !(comfy && key === 'images'), '未知模板变量。ComfyUI 的参考图请使用 image。');
		used.add(key);
		const value = key === 'images' ? images : key === 'image' ? images[0] :
			(vars?.[key] ?? (key === 'model' ? provider.model : '') ?? '');
		check(value !== undefined, '此绘图模板需要一张参考图。');
		remaining -= key === 'images' ? images.reduce((n, item) => n + item.length, 0) : Buffer.byteLength(String(value));
		check(remaining >= 0, '绘图请求展开后过大，请减少参考图或重复变量。');
		return value;
	}
	function render(value, depth = 0) {
		check(depth <= 48, '绘图模板嵌套过深。');
		if (Array.isArray(value)) return value.map(item => render(item, depth + 1));
		if (record(value)) {
			const out = {};
			for (const [key, nested] of Object.entries(value)) {
				check(safeKey(key), '绘图模板包含无效字段名。');
				out[key] = render(nested, depth + 1);
			}
			return out;
		}
		if (typeof value !== 'string') {
			check(value === null || typeof value === 'boolean' || Number.isFinite(value), '绘图模板只能包含 JSON 值。');
			return value;
		}
		const whole = value.match(/^\{\{\s*(\w+)\s*\}\}$/);
		if (whole) return slot(whole[1]);
		return value.replace(/\{\{([^{}]*)\}\}/g, (_, token) => {
			const key = token.trim();
			check(key !== 'images' && key !== 'image', '参考图变量需要独占一个 JSON 值。');
			return String(slot(key));
		});
	}

	let body, url = base;
	if (comfy) {
		const prompt = workflowTemplate(provider);
		for (const node of Object.values(prompt)) node.inputs = render(node.inputs);
		body = { prompt };
		url = base.replace(/\/+$/, '') + '/prompt';
	} else {
		check(record(provider.body), 'HTTP 绘图请求体需要 JSON 对象。');
		check(['base64', 'url', 'binary'].includes(provider.resultType ?? 'base64'), '不支持的绘图结果类型。');
		if (provider.resultType !== 'binary') resultPath(provider);
		body = render(provider.body);
	}
	check(used.has('prompt'), '请绑定 prompt 或在模板中填入 {{prompt}}。');
	return { request: { method: 'POST', url, body }, base: base.replace(/\/+$/, ''), used };
}

function templateRequest(provider, vars, refCount) {
	const result = compose(provider, vars, refCount === 0 ? [] : ['[参考图]']);
	const { used } = result;
	check(!refCount || used.has('image') || used.has('images'), '此绘图模板没有参考图输入。');
	check(!used.has('image') || refCount == null || refCount === 1, 'image 需要且只支持一张参考图。');
	return result;
}

export function previewProvider(provider, vars, hasReference) {
	return templateRequest(provider, vars, hasReference == null ? undefined : Number(hasReference)).request;
}

export function validateProvider(provider) {
	const { used } = templateRequest(provider, {});
	check(!used.has('image') || provider.useReferences === true, '模板已绑定必填参考图，请允许此服务接收参考图或移除映射。');
	check(!provider.useReferences || used.has('image') || used.has('images'),
		'已允许发送参考图。请绑定参考图输入，或关闭此服务的参考图开关。');
}

async function readBytes(response, limit, signal) {
	const reader = response.body?.getReader();
	check(reader, '绘图服务返回空内容。');
	const cancel = () => { void reader.cancel().catch(() => {}); };
	signal?.addEventListener('abort', cancel, { once: true });
	const chunks = [];
	let size = 0;
	try {
		check(!(Number(response.headers.get('content-length')) > limit), '绘图响应超过大小上限。');
		while (true) {
			signal?.throwIfAborted();
			const { done, value } = await reader.read();
			if (done) break;
			size += value.byteLength;
			check(size <= limit, '绘图响应超过大小上限。');
			chunks.push(value);
		}
		signal?.throwIfAborted();
		check(size, '绘图服务返回空内容。');
		return Buffer.concat(chunks, size);
	} finally {
		signal?.removeEventListener('abort', cancel);
		cancel();
	}
}

export async function readJson(response, signal, limit = 4 * MiB) {
	try {
		const bytes = await readBytes(response, limit, signal);
		return JSON.parse(bytes.toString('utf8'));
	} catch (error) {
		signal?.throwIfAborted();
		if (error instanceof ProviderError) throw error;
		throw new ProviderError('绘图服务未返回有效 JSON。');
	}
}

async function send(fetchImpl, url, init, signal, onRefusal) {
	signal?.throwIfAborted();
	const response = await fetchImpl(url, { ...init, redirect: 'manual', signal });
	if (signal?.aborted || !response.ok || response.redirected) {
		void response.body?.cancel().catch(() => {});
		signal?.throwIfAborted();
		// Only a clear refusal permits another possibly billable submission.
		if ([400, 401, 403, 404, 405, 413, 415, 422, 429].includes(response.status)) onRefusal?.();
		throw new ProviderError('绘图服务 HTTP ' + response.status);
	}
	return response;
}

export async function downloadImage(value, { baseUrl, fetchImpl = globalThis.fetch, signal, headers }) {
	const url = typeof value === 'string' && value.trim() && URL.parse(value, baseUrl);
	check(url && url.origin === providerUrl(String(baseUrl)).origin && !url.username && !url.password &&
		/^https?:$/.test(url.protocol), '仅可下载与绘图服务同源的成图地址。');
	try {
		const response = await send(fetchImpl, url.href, { method: 'GET', headers }, signal);
		return await readBytes(response, MAX_IMAGE, signal);
	} catch (error) {
		if (signal?.aborted) signal.throwIfAborted();
		if (error instanceof ProviderError) throw error;
		throw new ProviderError('下载成图失败。');
	}
}

async function httpImage(provider, response, fetchImpl, signal, headers) {
	if (provider.resultType === 'binary') return readBytes(response, MAX_IMAGE, signal);
	let value = await readJson(response, signal, 28 * MiB);
	for (const field of resultPath(provider)) {
		check(value && typeof value === 'object' && Object.hasOwn(value, field), '绘图响应缺少指定的成图字段。');
		value = value[field];
	}
	if (provider.resultType === 'url') return downloadImage(value, {
		baseUrl: provider.url, fetchImpl, signal, headers: provider.downloadAuth === true ? headers : undefined,
	});
	const data = typeof value === 'string' && value.trim().replace(/^data:image\/(png|jpe?g|webp);base64,/i, '');
	check(data && data.length % 4 !== 1 && /^[A-Za-z0-9+/]+={0,2}$/.test(data), '成图字段应为 Base64 图片。');
	const bytes = Buffer.from(data, 'base64');
	check(bytes.length && bytes.length <= MAX_IMAGE, '成图超过大小上限或内容为空。');
	return bytes;
}

function safeFile(name, subfolder = '') {
	check(typeof name === 'string' && typeof subfolder === 'string' && !name.includes('/') &&
		[...(subfolder ? subfolder.split('/') : []), name].every(part =>
			part && !/[\\:\x00-\x1f]/.test(part) && part !== '.' && part !== '..'), 'ComfyUI 返回的图片名称无效。');
	return subfolder ? subfolder + '/' + name : name;
}

async function uploadImage(ref, request, signal) {
	const form = new FormData();
	form.append('image', new Blob([ref.buffer], { type: ref.mime }), 'draw-' + randomUUID() + '.' + ref.mime.slice(6));
	form.append('type', 'input');
	const file = await readJson(await request('/upload/image', { method: 'POST', body: form }), signal);
	check(!file?.type || file.type === 'input', 'ComfyUI 参考图上传失败。');
	return safeFile(file?.name, file?.subfolder);
}

async function comfyImage(provider, response, request, signal, onRefusal) {
	const id = (await readJson(response, signal))?.prompt_id;
	check(validNode(id), 'ComfyUI 没有返回有效任务号。');
	for (;;) {
		const history = await readJson(await request('/history/' + encodeURIComponent(id)), signal);
		check(record(history), 'ComfyUI 任务记录无效。');
		const item = Object.hasOwn(history, id) && history[id];
		if (item?.status?.status_str === 'error') {
			onRefusal();
			throw new ProviderError('ComfyUI 报告工作流执行失败。');
		}
		if (!item || item.status?.completed === false) {
			await wait(provider.pollMs ?? 1000, undefined, { signal });
			continue;
		}
		const ids = provider.outputNode != null && provider.outputNode !== '' ?
			[String(provider.outputNode)] : Object.keys(item.outputs ?? {});
		for (const key of ids) {
			const images = item.outputs?.[key]?.images;
			const file = Array.isArray(images) && images.find(entry => entry?.type === 'output');
			if (!file) continue;
			safeFile(file.filename, file.subfolder);
			const query = new URLSearchParams({ filename: file.filename, subfolder: file.subfolder ?? '', type: 'output' });
			return readBytes(await request('/view?' + query), MAX_IMAGE, signal);
		}
		throw new ProviderError('ComfyUI 任务已结束，但未找到成图。请检查保存图像节点。');
	}
}

export async function requestProvider({
	provider, vars, refList = [], apiKey, fetchImpl = globalThis.fetch, signal, timeoutMs = 300_000,
}) {
	signal?.throwIfAborted();
	let preview, base, headers, used;
	try {
		({ request: preview, base, used } = templateRequest(provider, vars, refList.length));
		headers = authHeaders(provider, apiKey);
		check(refList.every(ref => /^image\/(png|jpeg|webp)$/.test(ref.mime) && Buffer.isBuffer(ref.buffer) && ref.buffer.length) &&
			refList.reduce((n, ref) => n + ref.buffer.length, 0) <= 32 * MiB, '参考图格式无效或超过大小上限。');
	} catch (error) {
		// Invalid task inputs are not a refusal from the configured service.
		throw Object.assign(error, { noFallback: true });
	}

	const timer = new AbortController();
	const timeout = setTimeout(() => timer.abort(), timeoutMs);
	const active = signal ? AbortSignal.any([signal, timer.signal]) : timer.signal;
	const start = Date.now();
	let submitted = false;
	const onRefusal = () => { submitted = false; };
	try {
		const comfy = provider.type === 'comfyui';
		const request = (path, init) => send(fetchImpl, base + path, { method: 'GET', ...init, headers }, active);
		let body = preview.body;
		if (refList.length) {
			const images = comfy ? [await uploadImage(refList[0], request, active)] :
				refList.map(ref => 'data:' + ref.mime + ';base64,' + ref.buffer.toString('base64'));
			body = compose(provider, vars, images).request.body;
		}
		const init = { method: preview.method, headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
		active.throwIfAborted();
		submitted = true;
		const response = await send(fetchImpl, preview.url, init, active, onRefusal);
		const buffer = comfy ? await comfyImage(provider, response, request, active, onRefusal) :
			await httpImage(provider, response, fetchImpl, active, headers);
		active.throwIfAborted();
		return { buffer, used, seconds: Math.round((Date.now() - start) / 100) / 10 };
	} catch (cause) {
		const error = signal?.aborted ? new DOMException('绘图已取消。', 'AbortError') :
			timer.signal.aborted ? new ProviderError('绘图请求超时。') :
			cause instanceof ProviderError ? cause : new ProviderError('绘图服务请求异常。');
		if (submitted) {
			error.noFallback = true;
			if (error instanceof ProviderError) error.message += ' 任务可能已提交，请先核对服务端记录，避免重复生成。';
		}
		throw error;
	} finally {
		clearTimeout(timeout);
	}
}
