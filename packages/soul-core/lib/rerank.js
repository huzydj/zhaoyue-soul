// Reranking supports both a configured HTTP/HTTPS endpoint (local TEI /rerank or
// standard /v1/rerank services with optional model and Bearer key) and the legacy
// ZHAOYUE_RERANK_PORT loopback fallback when baseURL is left empty.
export function rerankPort(value = process.env.ZHAOYUE_RERANK_PORT) {
	if (typeof value === 'string' && /^[1-9]\d{3,4}$/.test(value)) value = Number(value);
	return Number.isInteger(value) && value >= 1024 && value <= 65535 ? value : null;
}

export function rerankOriginOf(value) {
	if (typeof value !== 'string') return null;
	const trimmed = value.trim();
	if (!trimmed) return null;
	try {
		const url = new URL(trimmed);
		return /^https?:$/.test(url.protocol) && !url.username && !url.password && !url.search && !url.hash ? url.origin : null;
	} catch { return null; }
}

export function normalizeRerankUrl(value) {
	if (typeof value !== 'string') return null;
	const trimmed = value.trim();
	if (!trimmed) return '';
	if (!rerankOriginOf(trimmed)) return null;
	return trimmed.replace(/\/+$/, '');
}

function sanitizeModelLabel(value) {
	if (typeof value !== 'string') return null;
	const trimmed = value.trim();
	return /^[\w./:@+-]{1,80}$/.test(trimmed) ? trimmed : null;
}

function maskSecret(key) {
	if (typeof key !== 'string' || !key) return '';
	if (key.length <= 8) return '****';
	return `${key.slice(0, 4)}…${key.slice(-4)}`;
}

export const RERANK_DEFAULTS = Object.freeze({
	enabled: true,
	baseURL: '',
	model: '',
	apiKey: '',
	maxCandidates: 8,
	minScore: 0.45,
	timeoutMs: 450
});

const valid = {
	enabled: v => typeof v === 'boolean',
	baseURL: v => typeof v === 'string' && normalizeRerankUrl(v) !== null,
	model: v => typeof v === 'string' && v.trim().length <= 120,
	apiKey: v => typeof v === 'string' && v.length <= 512,
	maxCandidates: v => Number.isInteger(v) && v >= 1 && v <= 8,
	minScore: v => Number.isFinite(v) && v >= 0 && v <= 1,
	timeoutMs: v => Number.isInteger(v) && v >= 100 && v <= 5000
};

export function rerankConfig(raw) {
	const base = Object.fromEntries(Object.entries(RERANK_DEFAULTS).map(([key, fallback]) =>
		[key, valid[key](raw?.[key]) ? raw[key] : fallback]));
	base.baseURL = normalizeRerankUrl(base.baseURL) ?? '';
	base.model = base.model.trim();
	return base;
}

export function rerankPublicConfig(raw) {
	const cfg = rerankConfig(raw);
	const { apiKey, ...rest } = cfg;
	return { ...rest, hasApiKey: Boolean(apiKey), apiKeyMasked: maskSecret(apiKey) };
}

export function resolveRerankTarget(raw, envPort = process.env.ZHAOYUE_RERANK_PORT) {
	const cfg = rerankConfig(raw);
	if (cfg.baseURL) {
		const url = new URL(cfg.baseURL);
		const path = url.pathname.replace(/\/+$/, '');
		const hasRerankSuffix = /\/reranks?$/i.test(path);
		const endpoint = hasRerankSuffix ? cfg.baseURL : `${cfg.baseURL}/rerank`;
		const isV1 = /\/v\d+(?:\/|$)/i.test(new URL(endpoint).pathname);
		return {
			endpoint,
			origin: url.origin,
			protocol: isV1 ? 'v1' : 'tei',
			model: cfg.model,
			apiKey: cfg.apiKey,
			source: 'custom'
		};
	}
	const port = rerankPort(envPort);
	if (!port) return null;
	const origin = `http://127.0.0.1:${port}`;
	return {
		endpoint: `${origin}/rerank`,
		origin,
		protocol: 'tei',
		model: cfg.model,
		apiKey: cfg.apiKey,
		source: 'env'
	};
}

export function hasRerankEndpoint(raw, envPort = process.env.ZHAOYUE_RERANK_PORT) {
	return resolveRerankTarget(raw, envPort) !== null;
}

export function validateRerankPatch(body) {
	if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
	const keys = Object.keys(body);
	if (!keys.length) return false;
	return keys.every(k => {
		if (k === 'clearApiKey') return typeof body[k] === 'boolean';
		if (k === 'expected') return body[k] && typeof body[k] === 'object' && !Array.isArray(body[k]);
		return Object.hasOwn(valid, k) && valid[k](body[k]);
	});
}

// Never carry an existing API key onto a different server origin.
export function prepareRerankSave(body, savedRaw = {}) {
	const saved = rerankConfig(savedRaw);
	const expected = body.expected;
	if (expected !== undefined && (
		(expected.baseURL !== undefined && normalizeRerankUrl(expected.baseURL) !== saved.baseURL) ||
		(expected.model !== undefined && String(expected.model).trim() !== saved.model)
	)) {
		return { error: [409, '重排配置已变化，请刷新或撤销草稿后重试'] };
	}
	const patch = {};
	for (const k of ['enabled', 'maxCandidates', 'minScore', 'timeoutMs']) {
		if (body[k] !== undefined) patch[k] = body[k];
	}
	if (body.model !== undefined) patch.model = body.model.trim();
	const nextBaseURL = body.baseURL !== undefined ? normalizeRerankUrl(body.baseURL) : saved.baseURL;
	if (body.baseURL !== undefined) patch.baseURL = nextBaseURL;
	const originChanged = nextBaseURL !== saved.baseURL && rerankOriginOf(nextBaseURL) !== rerankOriginOf(saved.baseURL);
	if (body.clearApiKey === true) {
		patch.apiKey = '';
	} else if (typeof body.apiKey === 'string' && body.apiKey.trim()) {
		patch.apiKey = body.apiKey.trim();
	} else if (originChanged) {
		patch.apiKey = '';
	}
	return { patch };
}

let reranking = false, retryAfter = 0, last = null, lastProbe = null, probing = false;
function publicProbe(probe) {
	if (!probe) return null;
	const { targetEndpoint: _e, targetModel: _m, ...rest } = probe;
	return rest;
}
export function rerankState(raw) {
	const target = resolveRerankTarget(raw);
	const envPort = rerankPort();
	const matchedProbe = target && lastProbe &&
		lastProbe.targetEndpoint === target.endpoint &&
		(lastProbe.targetModel || '') === (target.model || '')
		? publicProbe(lastProbe)
		: null;
	return {
		config: rerankPublicConfig(raw),
		defaults: rerankPublicConfig(RERANK_DEFAULTS),
		endpoint: target?.endpoint ?? null,
		source: target?.source ?? null,
		protocol: target?.protocol ?? null,
		fallbackEndpoint: envPort ? `http://127.0.0.1:${envPort}/rerank` : null,
		last,
		lastProbe: matchedProbe
	};
}

function parseScores(payload, expectedLen) {
	const list = Array.isArray(payload) ? payload
		: Array.isArray(payload?.results) ? payload.results
		: Array.isArray(payload?.output?.results) ? payload.output.results
		: Array.isArray(payload?.data) ? payload.data
		: null;
	if (!list || list.length !== expectedLen) throw Error('invalid scores');
	const normalized = list.map(item => ({
		index: item?.index,
		score: typeof item?.score === 'number' ? item.score : item?.relevance_score
	}));
	if (new Set(normalized.map(item => item.index)).size !== expectedLen ||
		normalized.some(item => !Number.isInteger(item.index) || item.index < 0 || item.index >= expectedLen ||
			!Number.isFinite(item.score) || item.score < 0 || item.score > 1)) {
		throw Error('invalid scores');
	}
	return normalized;
}

async function requestScores(target, query, texts, signal) {
	const headers = { 'content-type': 'application/json' };
	if (target.apiKey) headers.authorization = `Bearer ${target.apiKey}`;
	const payload = target.protocol === 'v1'
		? { ...(target.model ? { model: target.model } : {}), query, documents: texts }
		: { query, texts, ...(target.model ? { model: target.model } : {}) };
	const res = await fetch(target.endpoint, {
		method: 'POST', headers, redirect: 'error',
		body: JSON.stringify(payload), signal
	});
	if (!res.ok) throw Error('unavailable');
	return parseScores(await res.json(), texts.length);
}

// Keep only timing and counts from a real turn. A panel probe has its own state and cooldown.
export async function localScores(query, rows, signal, cfg) {
	const normalized = rerankConfig(cfg);
	const target = resolveRerankTarget(normalized);
	if (!target || signal?.aborted || normalized.enabled === false) return null;
	if (reranking || Date.now() < retryAfter) {
		last = { at: Date.now(), status: reranking ? 'busy' : 'cooldown' };
		return null;
	}
	reranking = true;
	const started = Date.now();
	const timeout = AbortSignal.timeout(normalized.timeoutMs);
	try {
		const scores = await requestScores(target, query, rows.map(row => row.content.slice(0, 480)),
			signal ? AbortSignal.any([signal, timeout]) : timeout);
		last = { at: Date.now(), status: 'ok', latencyMs: Date.now() - started, candidates: rows.length,
			passed: scores.filter(x => x.score >= normalized.minScore).length, minScore: normalized.minScore };
		return scores;
	} catch {
		if (!signal?.aborted) {
			retryAfter = Date.now() + 3000;
			last = { at: Date.now(), status: timeout.aborted ? 'timeout' : 'unavailable', latencyMs: Date.now() - started };
		}
		return null;
	} finally { reranking = false; }
}

export function rerankHealth(raw) {
	return readHealth(resolveRerankTarget(raw));
}

async function readHealth(target) {
	if (!target) return null;
	try {
		const headers = target.apiKey ? { authorization: `Bearer ${target.apiKey}` } : undefined;
		const res = await fetch(target.origin + '/health', { headers, redirect: 'error', signal: AbortSignal.timeout(1200) });
		if (!res.ok) return null;
		const info = await res.json();
		if (!info || typeof info !== 'object') return null;
		return {
			ready: info.status === 'ok' || info.ok === true,
			model: sanitizeModelLabel(info.model) ?? sanitizeModelLabel(target.model) ?? '已就绪模型',
			device: info.device === 'cuda' ? 'GPU' : info.device === 'cpu' ? 'CPU' : null
		};
	} catch { return null; }
}

export async function probeRerank(raw, draft) {
	const saved = rerankConfig(raw);
	let effective = saved;
	if (draft && typeof draft === 'object' && !Array.isArray(draft)) {
		if (draft.baseURL !== undefined && normalizeRerankUrl(draft.baseURL) === null) {
			return { ok: false, error: '请填写不含登录信息、查询参数和片段的 HTTP 或 HTTPS 重排地址' };
		}
		const nextBaseURL = draft.baseURL !== undefined ? normalizeRerankUrl(draft.baseURL) : saved.baseURL;
		const sameOrigin = nextBaseURL === saved.baseURL || rerankOriginOf(nextBaseURL) === rerankOriginOf(saved.baseURL);
		const nextApiKey = draft.clearApiKey === true ? ''
			: typeof draft.apiKey === 'string' && draft.apiKey.trim() ? draft.apiKey.trim()
			: sameOrigin ? saved.apiKey : '';
		effective = rerankConfig({
			...saved,
			baseURL: nextBaseURL,
			...(typeof draft.model === 'string' ? { model: draft.model } : {}),
			...(valid.timeoutMs(draft.timeoutMs) ? { timeoutMs: draft.timeoutMs } : {}),
			apiKey: nextApiKey
		});
	}
	const target = resolveRerankTarget(effective);
	if (!target) return { ok: false, error: '请先填写重排服务地址，或在实例配置中指定本机重排端口' };
	if (reranking || probing) return { ok: false, error: '重排正在使用中，稍后再试' };
	probing = true;
	let timeout;
	let health = null;
	try {
		health = await readHealth(target);
		if (health && !health.ready) throw Error('health');
		const start = Date.now();
		timeout = AbortSignal.timeout(effective.timeoutMs);
		const scores = await requestScores(target, '怎么泡一杯茶？', ['周末在公园放风筝。', '茶叶用热水冲泡。'], timeout);
		const score = scores.find(s => s.index === 1).score;
		const status = score > scores.find(s => s.index === 0).score ? 'ok' : 'order';
		lastProbe = {
			...(health ?? {}),
			model: health?.model ?? sanitizeModelLabel(target.model) ?? null,
			at: Date.now(), status, score: Math.round(score * 1000) / 1000,
			latencyMs: Date.now() - start, timeoutMs: effective.timeoutMs,
			targetEndpoint: target.endpoint, targetModel: target.model || ''
		};
	} catch {
		lastProbe = {
			...(health ?? {}),
			at: Date.now(), status: timeout?.aborted ? 'timeout' : 'unavailable', timeoutMs: effective.timeoutMs,
			targetEndpoint: target.endpoint, targetModel: target.model || ''
		};
	} finally { probing = false; }
	return { ok: true, probe: publicProbe(lastProbe), health };
}
