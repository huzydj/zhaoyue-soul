import http from 'node:http';
import fs from 'node:fs';

// Never forward credentials, proxies or redirects to a local model server.
function localRequest(path, data, signal, socketPath, target) {
	const hostname = target?.hostname || '127.0.0.1';
	const port = target?.port || 11434;
	return new Promise((resolve, reject) => {
		const req = http.request({
			...(socketPath ? { socketPath } : { hostname, port }), agent: false,
			path, method: data ? 'POST' : 'GET',
			headers: data ? { 'Content-Type': 'application/json' } : {}, signal
		}, res => {
			let body = '';
			res.setEncoding('utf8');
			res.on('error', reject);
			res.on('data', chunk => {
				body += chunk;
				if (body.length > 65536 * (data?.input?.length || 1)) res.destroy(Error('too large'));
			});
			res.on('end', () => {
				try { resolve(res.statusCode === 200 ? JSON.parse(body) : null); }
				catch { resolve(null); }
			});
		});
		req.on('error', reject);
		req.end(data && JSON.stringify(data));
	});
}

const bge = name => {
	const s = String(name ?? '').trim().toLowerCase();
	return s === 'bge-m3' || s === 'bge-m3:latest' || s === 'baai/bge-m3';
};
export { bge as isBgeM3 };
// Keep query and passage embeddings distinct. The alias also identifies the
// quantization used when an index is built on a different host.
export const isQwenEmbedding = model => /^(?:Qwen\/)?Qwen3-Embedding-0\.6B(?:-Q8_0)?$/i.test(model);
export function retrievalQuery(model, text) {
	return isQwenEmbedding(model)
		? 'Instruct: Given a conversation, retrieve relevant personal memories, preferences, past events and media references.\nQuery: ' + text
		: text;
}

export function localEmbeddingTarget(config) {
	if (!config?.enabled || (!bge(config.model) && !isQwenEmbedding(config.model))) return null;
	const extra = String(process.env.FISH_BGE_HOST ?? '').trim().toLowerCase();
	const raw = String(config.baseURL ?? '').trim();
	let url;
	try { url = new URL(raw); } catch { return null; }
	if (url.protocol !== 'http:' || url.username || url.password || url.search || url.hash) return null;
	const path = url.pathname.replace(/\/+$/, '');
	if (path !== '/v1' && path !== '') return null;
	const host = url.hostname.toLowerCase();
	const port = Number(url.port || 80);
	if (!Number.isInteger(port) || port < 1024 || port > 65535) return null;
	if (host === '127.0.0.1' || host === 'localhost') return { hostname: '127.0.0.1', port };
	if (bge(config.model) && extra && host === extra) return { hostname: extra, port };
	return null;
}
export const localBge = config => bge(config?.model) && localEmbeddingTarget(config) !== null;
function gpuSocket() {
	if (process.env.FISH_BGE_GPU === '0' || !process.getuid) return;
	const path = process.env.FISH_BGE_SOCKET || `/run/user/${process.getuid()}/zhaoyue-bge.sock`;
	try {
		const info = fs.lstatSync(path);
		if (info.isSocket() && info.uid === process.getuid() && !(info.mode & 0o077)) return path;
	} catch { /* optional service */ }
}

// Use the pinned local GGUF only for the existing local BGE configuration.
// Each input gets its own 2048-token context. Send longer texts to Ollama
// intact, including when just one member of an index batch is too long.
export async function gpuBge(inputs, signal) {
	if (signal?.aborted || !Array.isArray(inputs) || !inputs.length || inputs.length > 32 ||
		inputs.some(x => typeof x !== 'string' || !x.trim() || Buffer.byteLength(x) > 2046)) return;
	const socket = gpuSocket();
	if (!socket) return;
	try {
		const res = await localRequest('/v1/embeddings', {model:'bge-m3', input:inputs}, signal, socket);
		if (signal?.aborted || !Array.isArray(res?.data) || res.data.length !== inputs.length) return;
		const rows = res.data.sort((a,b) => a.index - b.index);
		if (rows.every((r,i) => r.index === i && Array.isArray(r.embedding) &&
			r.embedding.length === 1024 && r.embedding.every(Number.isFinite) &&
			Math.abs(Math.hypot(...r.embedding) - 1) < 0.001)) return rows.map(r => r.embedding);
	} catch { /* fall through to the original endpoint within the same deadline */ }
}

async function local(load, target) {
	if (load) return localRequest('/api/embed', { model: 'bge-m3', input: [] }, AbortSignal.timeout(8000), undefined, target);
	const socket = gpuSocket();
	if (socket) {
		const info = await localRequest('/health', undefined, AbortSignal.timeout(150), socket).catch(() => null);
		if (info?.status === 'ok') return {models:[{name:'bge-m3'}]};
	}
	if (target && target.port !== 11434) {
		const info = await localRequest('/health', undefined, AbortSignal.timeout(150), undefined, target).catch(() => null);
		if (info?.status === 'ok') return {models:[{name:'bge-m3'}]};
		return null;
	}
	return localRequest('/api/ps', undefined, AbortSignal.timeout(1000), undefined, target);
}

export async function localEmbeddingQuery(model, query, signal, targetOrConfig) {
	if (!bge(model) && !isQwenEmbedding(model)) return;
	const vectors = bge(model) && await gpuBge([query], signal);
	if (vectors) return vectors[0];
	signal?.throwIfAborted();
	const target = targetOrConfig && typeof targetOrConfig.port === 'number' && typeof targetOrConfig.hostname === 'string'
		? { hostname: targetOrConfig.hostname, port: targetOrConfig.port }
		: (targetOrConfig ? localEmbeddingTarget(targetOrConfig) : null);
	if (!bge(model) && target?.hostname !== '127.0.0.1') return;
	const result = await localRequest('/v1/embeddings', { model, input: [retrievalQuery(model, query)] }, signal, undefined, target);
	if (result?.data?.length === 1 && result.data[0]?.index === 0) return result.data[0].embedding;
}

export function makeBgeWarmup(call = local) {
	let next = 0, busy = false;
	return async function warm(config, status = {}) {
		const target = localEmbeddingTarget(config);
		if (!bge(config?.model) || process.env.FISH_QQ_BGE_WARM === '0' || !target ||
			busy || performance.now() < next) return;
		next = performance.now() + 30000;
		busy = true;
		try {
			const info = await call(false, target);
			if (!Array.isArray(info?.models)) return;
			if (info.models.some(m => bge(m.name) && (!m.expires_at || Date.parse(m.expires_at) > Date.now() + 30000))) {
				status.resident = true;
				return;
			}
			status.started = true;
			const res = await call(true, target);
			status.ready = bge(res?.model) && Array.isArray(res.embeddings) && res.embeddings.length === 0;
		} catch { /* the actual query retains its own timeout and lexical fallback */ }
		finally { busy = false; }
	};
}
export const warmBge = makeBgeWarmup();
