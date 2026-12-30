import { readBody, sameOrigin, submittedFields, maskKey } from './http.js';
import { readVecMeta, writeVecMeta } from '../../storage/vector-meta.js';
import { automaticEmbeddingTimeout, MIN_EMBEDDING_PROBE_MS } from '../../retrieval.js';
import { ownerRecallLimits, ownerRecallSettings } from '../../recall-limits.js';
import { hasRerankEndpoint, prepareRerankSave, probeRerank, rerankHealth, rerankPublicConfig, rerankState, validateRerankPatch } from '../../rerank.js';

// Never reuse an existing credential on a different server. A draft may span several
// polling cycles, so also check which server the user was editing before applying it.
function embeddingOrigin(value) {
	try {
		const url = new URL(value);
		return /^https?:$/.test(url.protocol) && !url.username && !url.password && !url.search && !url.hash ? url.origin : null;
	} catch { return null; }
}
function embeddingIssue(body, saved = {}) {
	const expected = body.expected;
	if (expected !== undefined && (expected?.baseURL !== (saved.baseURL ?? '') || expected?.model !== (saved.model ?? '') ||
		(expected.enabled !== undefined && expected.enabled !== (saved.enabled !== false)))) {
		return [409, '嵌入配置已变化，请撤销草稿后重新核对'];
	}
	if (body.baseURL !== undefined && body.baseURL !== saved.baseURL) {
		const origin = embeddingOrigin(body.baseURL);
		if (!origin) return [400, '请填写不含登录信息、查询参数和片段的 HTTP 或 HTTPS 嵌入地址'];
		if (origin !== embeddingOrigin(saved.baseURL) && saved.apiKey && !body.apiKey?.trim()) {
			return [400, '更换服务器后请填写对应密钥，原密钥不会发往新地址'];
		}
	}
	return null;
}

export async function handleRetrievalRoute({ method, path, req, send, deps }) {
	const { db, clock, embedder, worker, getConfig, saveConfig } = deps;
	// ── 契约 1：检索配置与索引状态 ──
	if (path === '/retrieval/rerank' || path === '/retrieval/rerank-probe') {
		if (!sameOrigin(req)) return send(403, { ok: false, error: 'forbidden' });
		const raw = () => getConfig().retrieval?.rerank;
		if (method === 'GET' && path === '/retrieval/rerank') {
			const health = await rerankHealth(raw());
			return send(200, { ok: true, health, ...rerankState(raw()) });
		}
		if (method !== 'POST') return send(405, { ok: false, error: 'method' });
		let body;
		try {
			const text = await readBody(req);
			body = text ? JSON.parse(text) : undefined;
		} catch { return send(400, { ok: false, error: '请求格式不正确' }); }
		if (path === '/retrieval/rerank-probe') return send(200, await probeRerank(raw(), body));
		if (!validateRerankPatch(body)) return send(400, { ok: false, error: '请检查重排地址、模型名、候选数（1–8）、分数（0–1）和超时（100–5000 毫秒）' });
		const prepared = prepareRerankSave(body, raw());
		if (prepared.error) return send(prepared.error[0], { ok: false, error: prepared.error[1] });
		saveConfig({ retrieval: { rerank: prepared.patch } });
		const health = await rerankHealth(raw());
		return send(200, { ok: true, health, ...rerankState(raw()) });
	}
	if (method === 'GET' && path === '/retrieval/state') {
		const cfg = getConfig();
		const meta = readVecMeta(db);
		const cov = worker.coverageSnapshot();
		return send(200, {
			ok: true,
			rerank: rerankPublicConfig(cfg.retrieval?.rerank),
			rerankConfigured: hasRerankEndpoint(cfg.retrieval?.rerank),
			ownerLimits: ownerRecallLimits(cfg.retrieval),
			config: {
				enabled: cfg.embedding?.enabled !== false,
				baseURL: cfg.embedding?.baseURL ?? '',
				apiKeyMasked: maskKey(cfg.embedding?.apiKey ?? ''),
				hasApiKey: Boolean(cfg.embedding?.apiKey),
				model: cfg.embedding?.model ?? '',
				batchSize: 32,
				timeoutMs: cfg.embedding?.timeoutMs ?? 800,
				automaticTimeoutMs: automaticEmbeddingTimeout(cfg.embedding),
				probeTimeoutMs: MIN_EMBEDDING_PROBE_MS,
				fusionMethod: cfg.retrieval?.fusionMethod ?? 'rrf',
				rrfK: 60,
				topK: cfg.retrieval?.topK ?? 5,
				tokenBudget: cfg.retrieval?.tokenBudget ?? 1200,
				...ownerRecallSettings(cfg.retrieval)
			},
			vecMeta: meta === null ? null : {
				modelId: meta.model_id,
				dim: meta.dim,
				provider: meta.provider,
				generationId: meta.generation_id,
				builtAt: meta.built_at,
				status: meta.status,
				lastProbeLatencyMs: worker.lastProbeLatencyMs ?? null,
				lastError: worker.lastError
			},
			coverage: cov
		});
	}

	// ── 契约 2：保存检索与融合配置（端点/模型变更触发 stale）──
	if (method === 'POST' && path === '/retrieval/config') {
		if (!sameOrigin(req)) return send(403, { ok: false, error: 'forbidden' });
		let body;
		try { body = JSON.parse(await readBody(req)); } catch { /* rejected below */ }
		const ownerFields = ownerRecallSettings(body);
		if (!body || Array.isArray(body) || typeof body !== 'object' ||
			Object.keys(body).some(k => !Object.hasOwn(ownerFields, k) &&
				!['enabled', 'baseURL', 'model', 'apiKey', 'expected', 'fusionMethod', 'topK', 'tokenBudget'].includes(k)) ||
			['baseURL', 'model', 'apiKey'].some(k => body[k] !== undefined && typeof body[k] !== 'string') ||
			(body.enabled !== undefined && typeof body.enabled !== 'boolean') ||
			(body.fusionMethod !== undefined && !['rrf', 'weighted'].includes(body.fusionMethod)) ||
			Object.entries(ownerFields).some(([key, value]) => body[key] !== undefined && body[key] !== value) ||
			(body.topK !== undefined && (!Number.isInteger(body.topK) || body.topK < 0 || body.topK > 20)) ||
			(body.tokenBudget !== undefined && (!Number.isInteger(body.tokenBudget) || body.tokenBudget < 300 || body.tokenBudget > 4000))) {
			return send(400, { ok: false, error: '请检查检索设置的格式与范围' });
		}
		const cfg = getConfig();
		const issue = embeddingIssue(body, cfg.embedding);
		if (issue) return send(issue[0], { ok: false, error: issue[1] });
		const meta = readVecMeta(db);
		const embedding = submittedFields(body, {
			enabled: body.enabled, baseURL: body.baseURL, model: body.model,
			...(body.apiKey ? { apiKey: body.apiKey } : {})
		});
		const retrieval = submittedFields(body, {
			fusionMethod: body.fusionMethod, topK: body.topK, tokenBudget: body.tokenBudget, ...ownerFields
		});
		// 端点/模型与已建索引不一致 → stale（审查 #08 世代锁前置提示）
		const staleTriggered = meta !== null &&
			((embedding.baseURL !== undefined && embedding.baseURL !== (cfg.embedding?.baseURL ?? '')) ||
			 (embedding.model !== undefined && embedding.model !== meta.model_id));
		saveConfig({
			...(Object.keys(embedding).length ? { embedding } : {}),
			...(Object.keys(retrieval).length ? { retrieval } : {})
		});
		if (staleTriggered || embedding.apiKey) worker.lastProbeLatencyMs = null;
		if (staleTriggered) writeVecMeta(db, { status: 'stale' }, clock.now());
		else if (embedding.enabled === false && meta?.status === 'building') worker.pauseRebuild();
		const after = readVecMeta(db);
		return send(200, {
			ok: true,
			staleTriggered,
			vecMeta: after === null ? null : {
				modelId: after.model_id, dim: after.dim,
				generationId: after.generation_id, status: after.status
			}
		});
	}

	// ── 契约 3：测试连接（["ping"]，800ms 物理超时，自动探测 dim）──
	if (method === 'POST' && path === '/retrieval/probe') {
		if (!sameOrigin(req)) return send(403, { ok: false, error: 'forbidden' });
		let body;
		try { body = JSON.parse(await readBody(req) || '{}'); } catch { /* rejected below */ }
		if (!body || typeof body !== 'object' || Array.isArray(body) ||
			['baseURL', 'model', 'apiKey'].some(k => body[k] !== undefined && typeof body[k] !== 'string') ||
			(body.timeoutMs !== undefined && (!Number.isInteger(body.timeoutMs) || body.timeoutMs < 1 || body.timeoutMs > 30000))) {
			return send(400, { ok: false, error: '请检查嵌入测试参数' });
		}
		const cfg = getConfig();
		const issue = embeddingIssue(body, cfg.embedding);
		if (issue) return send(issue[0], { ok: false, error: issue[1] });
		// 探测使用请求体里的最新配置（允许用户先改再测，未保存也能测）
		const probeCfg = {
			enabled: true,
			baseURL: body.baseURL ?? cfg.embedding?.baseURL ?? '',
			apiKey: body.apiKey ?? cfg.embedding?.apiKey ?? '',
			model: body.model ?? cfg.embedding?.model ?? '',
			timeoutMs: body.timeoutMs ?? 800
		};
		if (!probeCfg.apiKey || !probeCfg.baseURL || !probeCfg.model) {
			return send(200, {
				ok: false, status: 'error', latencyMs: 0,
				fallbackMode: 'bm25-only', errorCode: 'NO_KEY_OR_ENDPOINT',
				message: '未配置 Key / BaseURL / 模型 · 已自动降级为纯 BM25（对话不受影响）'
			});
		}
		const result = await embedder.probeWith(probeCfg);
		const saved = getConfig().embedding ?? {};
		const matches = body.draft !== true && saved.baseURL === probeCfg.baseURL &&
			saved.model === probeCfg.model && saved.apiKey === probeCfg.apiKey;
		if (!result.ok) {
			const hint = {
				HTTP_401: 'Key 无效或已过期', HTTP_403: 'Key 无权限', HTTP_404: 'BaseURL 或模型名不对',
				HTTP_429: '被限流', NETWORK: '网络不可达', BAD_RESPONSE: '返回格式不是 OpenAI embeddings'
			}[result.errorCode] ?? (String(result.errorCode).startsWith('TIMEOUT') ? '超时' : '未知错误');
			if (matches) {
				worker.lastProbeLatencyMs = null;
				worker.lastError = `probe 失败：${result.errorCode}`;
			}
			return send(200, {
				ok: false, status: 'error', latencyMs: result.latencyMs,
				fallbackMode: 'bm25-only', errorCode: result.errorCode,
				message: `${hint}（${result.errorCode}，${result.latencyMs}ms）`
			});
		}
		if (matches) {
			worker.lastProbeLatencyMs = result.latencyMs;
			worker.lastError = null;
		}
		const meta = readVecMeta(db);
		const indexed = meta !== null && meta.dim > 0;
		const dimensionChanged = indexed && meta.dim !== result.detectedDim;
		const modelChanged = indexed && meta.model_id !== probeCfg.model;
		// 只有"尚无索引"时才用探测结果初始化 vec_meta；已有索引时绝不覆盖 model_id/dim——
		// 旧实现在同维度换模型时直接改写 model_id，新旧模型向量混在同一世代且不提示重建。
		if (matches && !indexed && meta?.status !== 'stale') {
			writeVecMeta(db, { model_id: probeCfg.model, dim: result.detectedDim }, clock.now());
		} else if (matches && (dimensionChanged || modelChanged)) {
			writeVecMeta(db, { status: 'stale' }, clock.now());
		}
		const stale = meta?.status === 'stale' || dimensionChanged || modelChanged;
		return send(200, {
			ok: true, status: stale ? 'stale' : 'ready',
			latencyMs: result.latencyMs, detectedDim: result.detectedDim,
			dimensionChanged, modelChanged,
			generationId: readVecMeta(db)?.generation_id ?? 1,
			message: `可用 · 延迟 ${result.latencyMs}ms`
		});
	}

	// ── 契约 4：重建控制（start/pause/resume）──
	if (method === 'POST' && path === '/retrieval/rebuild') {
		if (!sameOrigin(req)) return send(403, { ok: false, error: 'forbidden' });
		const body = JSON.parse(await readBody(req) || '{}');
		const action = body.action;
		if (!['start', 'pause', 'resume'].includes(action)) {
			return send(200, { ok: false, error: "action must be 'start' | 'pause' | 'resume'" });
		}
		const embedding = getConfig().embedding ?? {};
		if (action !== 'pause' && (embedding.enabled === false || !embedding.baseURL || !embedding.model || !embedding.apiKey)) {
			return send(400, { ok: false, error: '请先完成嵌入模型配置' });
		}
		if (action === 'start') {
			const cfg = getConfig();
			const meta = readVecMeta(db);
			const { generationId } = worker.startRebuild({
				modelId: cfg.embedding?.model ?? meta?.model_id ?? ''
			});
			return send(200, { ok: true, status: 'building', generationId, ...worker.coverageSnapshot() });
		}
		if (action === 'pause') worker.pauseRebuild();
		else if (!worker.resumeRebuild()) return send(409, { ok: false, error: '索引配置已经变化，请重新载入后核对' });
		const meta = readVecMeta(db);
		return send(200, {
			ok: true,
			status: meta?.status ?? 'ready',
			generationId: meta?.generation_id ?? 1,
			...worker.coverageSnapshot()
		});
	}
	return false;
}
