import { sessionAllowMode } from '../../tool-catalog.js';
import { FEATURES } from '../../llm.js';
import { backgroundSettings, saveBackground } from '../../background-settings.js';
import { WEB_PROVIDERS, webSearchConfig, webPolicyPatch } from '../../websearch.js';
import { backgroundRoutes } from '../models.js';
import { getLocalVideoLimits, setLocalVideoLimits, setVideoSummarizerUrl, videoSummarizerBase } from '@zhaoyue-soul/shared/video';
import { localVideoPolicy } from '@zhaoyue-soul/shared/video-policy';
import { maskKey, str } from './http.js';

/** 按功能选的模型：保留路由及可选思考档位，空 = 跟 DSH 默认。 */
function cleanModels(raw) {
	const out = {};
	for (const [feature] of FEATURES) {
		if (!Object.hasOwn(raw, feature)) continue;
		const v = raw?.[feature];
		if (v === null || v === undefined || v === '') { out[feature] = null; continue; }
		const provider = str(v.provider, 100); const model = str(v.model, 200);
		const reasoningEffort = str(v.reasoningEffort, 100);
		if (!provider || !model) return null;
		out[feature] = { provider, model, reasoningEffort: reasoningEffort || null };
	}
	return out;
}

function cleanPrices(raw) {
	const out = {};
	for (const [model, p] of Object.entries(raw ?? {}).slice(0, 100)) {
		const m = str(model, 200);
		if (m === '') continue;
		if (p === null) { out[m] = null; continue; }
		const num = (x) => { const n = Number(x); return Number.isFinite(n) && n >= 0 ? Math.round(n * 10000) / 10000 : 0; };
		out[m] = { in: num(p?.in), out: num(p?.out) };
	}
	return out;
}

export async function handleModelsRoute({ method, path, req, res, send, post, body, guard, deps }) {
	const { getConfig, saveConfig, llmRouter, webConfig, webCapabilities, runWebSearch } = deps;
	const webState = () => {
		const w = webConfig?.() ?? webSearchConfig({});
		const rawWeb = getConfig().tools?.web ?? {};
		const localVideo = getLocalVideoLimits();
		const { providers = WEB_PROVIDERS, available = false, extractAvailable = false } = webCapabilities?.(w) ?? {};
		const { mode, url, apiKey, fromEnv = false } = w.fetch;
		return {
			primary: w.primary, secondary: w.secondary,
			providers: providers.map(definition => {
				const { seconds, limit, apiKey, baseURL } = w.engines[definition.id];
				return { ...definition, seconds, limit, baseURL, hasApiKey: !!apiKey, apiKeyMasked: maskKey(apiKey) };
			}),
			fetch: { mode, url, available, extractAvailable, fromEnv, hasApiKey: !!apiKey, apiKeyMasked: maskKey(apiKey) },
			videoSummarizerURL: str(rawWeb.videoSummarizerURL, 300),
			effectiveVideoSummarizerURL: videoSummarizerBase(str(rawWeb.videoSummarizerURL, 300)),
			localVideoMaxMiB: localVideo.maxMiB,
			localVideoMaxSeconds: localVideo.maxSeconds,
			sessionAllow: sessionAllowMode(getConfig()) // #37 聊天会话工具放行档位
		};
	};

	// ── 契约 21：模型状态（可选模型 / 每个功能用哪个 / 用量 / 上网查）──
	if (path === '/models/state' && method === 'GET') {
		res?.setHeader?.('cache-control', 'private, no-store');
		if (!llmRouter) { send(200, { ok: false, error: '模型路由没起来' }); return true; }
		const providers = [];
		for (const p of llmRouter.providers()) providers.push({ ...p, models: await llmRouter.models(p.id) });
		const cfg = getConfig();
		const background = await backgroundRoutes(backgroundSettings(cfg), cfg, llmRouter);
		const features = background.features.map(({ id, label, apiChain }) => {
			const pick = cfg.models?.[id];
			const selection = pick?.provider && pick.model
				? { provider: pick.provider, model: pick.model, ...(pick.reasoningEffort ? { reasoningEffort: pick.reasoningEffort } : {}) }
				: null;
			return { id, label, selection, resolved: apiChain[0] ?? null };
		});
		send(200, {
			ok: true, providers, features, background, hostDefault: llmRouter.hostDefault(), prices: cfg.modelPrices ?? {},
			usage7: llmRouter.usage(7), usage30: llmRouter.usage(30), lastError: llmRouter.lastError || '', web: webState()
		});
		return true;
	}
	// ── 契约 22：保存按功能选的模型 / 价格 / 上网查 / 会话工具放行档位（#37）──
	if (path === '/models/config' && post) {
		if (!guard()) return true;
		const b = await body();
		if (b?.backgroundModels !== undefined || b?.backgroundSiwc !== undefined) {
			if (!/^application\/json\b/i.test(req?.headers?.['content-type'] ?? '')) {
				send(415, { ok: false, error: '需要 JSON 请求' });
				return true;
			}
			try { send(200, { ok: true, background: await saveBackground(b, deps) }); }
			catch (error) { send(200, { ok: false, error: error.message }); }
			return true;
		}
		const patch = {};
		if (b.models !== undefined) {
			const choices = b.models && typeof b.models === 'object' && !Array.isArray(b.models) && cleanModels(b.models);
			if (!choices || Object.keys(choices).length !== Object.keys(b.models).length) {
				send(200, { ok: false, error: '功能或模型格式无效' }); return true;
			}
			for (const selection of Object.values(choices)) {
				if (selection && llmRouter?.validateSelection) {
					const check = await llmRouter.validateSelection(selection);
					if (!check.ok) { send(200, { ok: false, error: check.error || '模型或思考档位不可用' }); return true; }
				}
			}
			patch.models = choices;
		}
		if (b.prices !== undefined) patch.modelPrices = cleanPrices(b.prices);
		if (b.web !== undefined) {
			const cur = webConfig?.() ?? webSearchConfig({});
			let web;
			try { web = webPolicyPatch(b.web, cur); }
			catch (error) { send(200, { ok: false, error: error.message }); return true; }
			if (typeof b.web.videoSummarizerURL === 'string') {
				const u = str(b.web.videoSummarizerURL, 300).replace(/\/+$/, '');
				if (u === '' || /^https?:\/\/[^@\s?#]+$/i.test(u)) {
					web.videoSummarizerURL = u;
				}
			}
			const lvMiB = b.web.localVideoMaxMiB !== undefined ? Number(b.web.localVideoMaxMiB) : undefined;
			const lvSec = b.web.localVideoMaxSeconds !== undefined ? Number(b.web.localVideoMaxSeconds) : undefined;
			if (lvMiB !== undefined && Number.isInteger(lvMiB) && lvMiB >= 1 && lvMiB <= 256) web.localVideoMaxMiB = lvMiB;
			if (lvSec !== undefined && Number.isInteger(lvSec) && lvSec >= 1 && lvSec <= 1800) web.localVideoMaxSeconds = lvSec;
			patch.tools = { web };
		}
		// #37：聊天会话放行哪些工具（memory / master / all），web 那套要跟着一起带上，别把已有的覆盖丢了
		if (b.sessionAllow !== undefined) {
			const v = String(b.sessionAllow);
			const tools = patch.tools ?? {};
			if (!['memory', 'master', 'all'].includes(v)) {
				send(200, { ok: false, error: '请选择有效的会话工具范围' }); return true;
			}
			tools.sessionAllow = v;
			patch.tools = tools;
		}
		saveConfig(patch);
		const web = patch.tools?.web;
		if (web?.videoSummarizerURL !== undefined) setVideoSummarizerUrl(web.videoSummarizerURL);
		if (web?.localVideoMaxMiB !== undefined || web?.localVideoMaxSeconds !== undefined)
			setLocalVideoLimits(localVideoPolicy({}, process.env, getConfig().tools?.web));
		send(200, { ok: true, web: webState() });
		return true;
	}

	// A manual test follows exactly the same order and spends the same quota as chat.
	if (path === '/web/test' && post) {
		if (!guard()) return true;
		const b = await body();
		if (!webConfig?.().enabled) { send(200, { ok: false, error: '请先选择并保存第一优先' }); return true; }
		const q = str(b.query, 100) || '今天有什么新闻';
		const t0 = Date.now();
		try {
			const attempts = [];
			const r = await runWebSearch(q, { count: 3, trace: (id, status) => attempts.push({ id, status }) });
			if (!r.provider) send(200, { ok: false, attempts, error: r.answer });
			else send(200, { ok: true, provider: r.provider, attempts, query: q, count: r.results.length, latencyMs: Date.now() - t0,
				answer: r.answer, results: r.results.slice(0, 3) });
		} catch {
			send(200, { ok: false, error: '搜索未完成，请检查服务状态和配置' });
		}
		return true;
	}
	return false;
}
