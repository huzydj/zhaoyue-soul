import { SEARCH_SECONDS, fetchEndpoint, localExtractor, pageService } from '@zhaoyue-soul/shared/web-search';

// MCP and direct Tavily are separate accounts, with separate credentials and quotas.
export const WEB_PROVIDERS = [
	{ id: 'parallel', label: 'Parallel（MCP）', hint: '请检查网关的 Parallel 连接' },
	{ id: 'tavily', label: 'Tavily（MCP）', hint: '请检查网关的 Tavily 连接' },
	{ id: 'bocha', label: '博查', needsKey: true, hint: '在 open.bochaai.com 申请密钥' },
	{ id: 'tavily-api', label: 'Tavily（API）', needsKey: true, hint: '在 app.tavily.com 申请密钥' },
	{ id: 'brave', label: 'Brave Search', needsKey: true, hint: '在 api-dashboard.search.brave.com 申请密钥' },
	{ id: 'searxng', label: 'SearXNG', needsBaseURL: true, hint: '填写服务根地址，需启用 JSON 输出' },
	{ id: 'host', label: 'DSH 默认搜索', hint: '跟随宿主当前配置的搜索服务' }
];
const providers = new Map(WEB_PROVIDERS.map(p => [p.id, p]));
const integer = (n, min, max) => Number.isInteger(n) && n >= min && n <= max;
const validLimit = n => n === null || integer(n, 0, 500);
const maxSeconds = id => providers.get(id)?.needsKey || id === 'searxng' ? 45 : 25;
const text = value => typeof value === 'string' ? value.trim() : '';
const fetchMode = value => value === 'off' || value === 'http' || pageService(value);

function baseAddress(value) {
	const url = URL.parse(text(value));
	return url && /^https?:$/.test(url.protocol) && !url.username && !url.password && !/[?#]/.test(value) && url.port !== '0'
		? url.href.replace(/\/+$/, '') : '';
}

function fetchSettings(raw, routed) {
	const saved = raw.fetch;
	if (saved?.mode !== undefined) {
		const url = fetchEndpoint(saved.url) ?? '';
		const mode = fetchMode(saved.mode) ? saved.mode : 'off';
		// Bind a credential to the destination even if another configuration layer overrides the URL.
		const apiKey = url && url === fetchEndpoint(saved.keyURL) ? text(saved.apiKey) : '';
		return { mode, url, apiKey, keyURL: apiKey ? url : '' };
	}
	const env = process.env.ZHAOYUE_WEB_EXTRACT_URL?.trim();
	const url = localExtractor(env || text(raw.extractURL) || 'http://127.0.0.1:8039/extract') ?? '';
	const enabled = raw.enabled === true && (!raw.provider || raw.provider === 'host') && raw.allowFetch === true;
	return { mode: !enabled ? 'off' : routed && url ? 'extract' : 'http', url, legacy: true, fromEnv: !!env };
}

/** Read legacy settings only when the two explicit slots have never been saved. */
export function webSearchConfig(raw = {}, routed = false) {
	const old = raw.routing ?? {};
	const legacyId = raw.provider === 'tavily' ? 'tavily-api' : raw.provider || 'host';
	let primary = raw.primary, secondary = raw.secondary;
	if (primary === undefined && secondary === undefined && raw.enabled === true) {
		primary = legacyId;
		if (routed && primary === 'host') {
			primary = old.primary === 'tavily' ? 'tavily' : 'parallel';
			if (old.fallback !== false) secondary = primary === 'parallel' ? 'tavily' : 'parallel';
		}
	}
	if (!providers.has(primary)) primary = '';
	if (!primary || !providers.has(secondary) || secondary === primary) secondary = '';
	const engines = {};
	const legacyLimit = integer(raw.perDay, 0, 500) ? raw.perDay : 20;
	for (const { id, label, needsKey, needsBaseURL } of WEB_PROVIDERS) {
		const saved = raw.engines?.[id];
		const mcp = Object.hasOwn(SEARCH_SECONDS, id);
		const limit = mcp && validLimit(old[id + 'Limit']) ? old[id + 'Limit'] : id === 'parallel' ? null : legacyLimit;
		const seconds = mcp ? old[id + 'Seconds'] : raw.timeoutSeconds;
		const keyId = id === 'tavily-api' ? 'tavily' : id;
		engines[id] = {
			label, limit: validLimit(saved?.limit) ? saved.limit : limit,
			seconds: integer(saved?.seconds, 1, maxSeconds(id)) ? saved.seconds :
				integer(seconds, 1, maxSeconds(id)) ? seconds : SEARCH_SECONDS[id] ?? 15,
			apiKey: needsKey ? text(saved?.apiKey ?? raw.apiKeys?.[keyId]) : '',
			baseURL: needsBaseURL ? baseAddress(saved?.baseURL ?? raw.baseURL) : ''
		};
	}
	const fetch = fetchSettings(raw, routed);
	return {
		primary, secondary, engines, fetch, routed, legacyId,
		// Derived views for the tool catalog. Never save a second enable switch.
		enabled: !!primary, allowFetch: fetch.mode !== 'off',
		provider: routed || (primary === 'host' && !secondary) ? 'host' : 'custom',
		perDay: engines[primary]?.limit
	};
}

function fields(input, allowed) {
	if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(k => !allowed.includes(k)))
		throw new Error('联网设置格式已更新，请刷新页面后重试');
}
function secret(value) {
	if (typeof value !== 'string' || value.length > 1024 || /••|[\r\n]/.test(value)) throw new Error('请重新输入密钥');
	return value.trim();
}

function fetchPatch(edit, current) {
	fields(edit, ['mode', 'url', 'apiKey']);
	const mode = edit.mode === undefined ? current.mode : edit.mode;
	const raw = edit.url === undefined ? current.url : edit.url;
	const url = fetchEndpoint(raw) ?? '';
	const service = pageService(mode);
	if (!fetchMode(mode) || typeof raw !== 'string' || ((service || raw.trim()) && !url))
		throw new Error('请填写本机或局域网 HTTP(S) 地址，或云端 HTTPS 地址。不要包含账号、查询参数或片段');
	if (edit.apiKey && (!edit.mode || !edit.url)) throw new Error('请同时确认网页服务方式和密钥对应的地址');
	const changed = url !== current.url || mode !== current.mode;
	const key = edit.apiKey === undefined ? changed ? '' : current.apiKey : secret(edit.apiKey);
	if (key && !service) throw new Error('仅网页服务可配置密钥');
	return { mode, url, ...(edit.apiKey !== undefined || changed ? { apiKey: key, keyURL: key ? url : '' } : {}) };
}

/** A single atomic edit. Engine settings stay with the engine, never with a slot. */
export function webPolicyPatch(input, current) {
	fields(input, ['primary', 'secondary', 'engines', 'fetch', 'videoSummarizerURL', 'localVideoMaxMiB', 'localVideoMaxSeconds']);
	const patch = {};
	const edits = input.engines === undefined ? {} : input.engines;
	fields(edits, [...providers.keys()]);
	if (input.primary !== undefined || input.secondary !== undefined || input.engines !== undefined) {
		const primary = input.primary === undefined ? current.primary : input.primary;
		const secondary = input.secondary !== undefined ? input.secondary : input.primary === undefined ? current.secondary : '';
		for (const id of [primary, secondary])
			if (id !== '' && (!providers.has(id) || (id === 'host' && current.routed))) throw new Error('请选择有效的搜索引擎');
		if (secondary && (!primary || primary === secondary)) throw new Error('请先选第一优先，两项不能重复');
		if (input.primary !== undefined || input.secondary !== undefined) {
			patch.primary = primary;
			patch.secondary = secondary;
		}
		for (const [id, edit] of Object.entries(edits)) {
			const definition = providers.get(id);
			fields(edit, ['limit', 'seconds', ...(definition.needsKey ? ['apiKey'] : []), ...(definition.needsBaseURL ? ['baseURL'] : [])]);
			if (edit.limit !== undefined && !validLimit(edit.limit)) throw new Error('每日上限请填 0–500 的整数，或选择不限');
			if (edit.seconds !== undefined && !integer(edit.seconds, 1, maxSeconds(id)))
				throw new Error(definition.label + ' 的等待时间须为 1–' + maxSeconds(id) + ' 秒');
			const engine = { ...edit };
			if (edit.apiKey !== undefined) engine.apiKey = secret(edit.apiKey);
			if (edit.baseURL !== undefined) {
				engine.baseURL = baseAddress(edit.baseURL);
				if (typeof edit.baseURL !== 'string' || (!engine.baseURL && edit.baseURL.trim()))
					throw new Error('请检查 SearXNG 服务地址，不要包含账号或查询参数');
			}
			(patch.engines ??= {})[id] = engine;
		}
		const seconds = id => edits[id]?.seconds ?? current.engines[id].seconds;
		if (secondary && seconds(primary) + seconds(secondary) > 55) throw new Error('两项等待时间合计不能超过 55 秒');
	}
	if (input.fetch !== undefined) patch.fetch = fetchPatch(input.fetch, current.fetch);
	return patch;
}

const clip = (s, n) => {
	const t = String(s ?? '').replace(/\s+/g, ' ').trim();
	return t.length > n ? `${t.slice(0, n)}…` : t;
};
const siteOf = (url) => { try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; } };

async function readJson(res, label) {
	const text = await res.text();
	if (!res.ok) {
		let msg = text.slice(0, 200);
		try { const j = JSON.parse(text); msg = j.message ?? j.msg ?? j.error?.message ?? j.error ?? j.detail ?? msg; } catch { /* 原样 */ }
		throw new Error(`${label} 返回 ${res.status}：${typeof msg === 'string' ? msg : JSON.stringify(msg).slice(0, 200)}`);
	}
	try { return JSON.parse(text); } catch { throw new Error(`${label} 返回的不是 JSON`); }
}

/**
 * 搜一下。
 * @returns {Promise<{answer:string, results:Array<{title:string,url:string,site:string,date:string,snippet:string}>}>}
 */
export async function webSearch(cfg, query, { fetchImpl = globalThis.fetch, signal, count = 6 } = {}) {
	const q = String(query ?? '').trim().slice(0, 250);
	if (q === '') throw new Error('搜什么？query 是空的');
	const n = Math.min(10, Math.max(1, count));
	const norm = (arr) => arr.filter((r) => r && (r.title || r.snippet)).slice(0, n)
		.map((r) => ({ title: clip(r.title, 80), url: String(r.url ?? ''), site: clip(r.site || siteOf(r.url), 40), date: String(r.date ?? '').slice(0, 10), snippet: clip(r.snippet, 300) }));

	if (cfg.provider === 'bocha') {
		const res = await fetchImpl('https://api.bochaai.com/v1/web-search', {
			redirect: 'error', method: 'POST', signal,
			headers: { Authorization: `Bearer ${cfg.apiKey}`, 'Content-Type': 'application/json' },
			body: JSON.stringify({ query: q, summary: true, count: n, freshness: 'noLimit' })
		});
		const j = await readJson(res, '博查');
		if (typeof j.code === 'number' && j.code !== 200) throw new Error(`博查：${j.msg ?? j.message ?? j.code}`);
		const items = j.data?.webPages?.value ?? j.webPages?.value ?? [];
		return { answer: '', results: norm(items.map((x) => ({ title: x.name, url: x.url, site: x.siteName, date: x.datePublished ?? x.dateLastCrawled, snippet: x.summary || x.snippet }))) };
	}
	if (cfg.provider === 'tavily-api') {
		const res = await fetchImpl('https://api.tavily.com/search', {
			redirect: 'error', method: 'POST', signal,
			headers: { Authorization: `Bearer ${cfg.apiKey}`, 'Content-Type': 'application/json' },
			body: JSON.stringify({ query: q, max_results: n, include_answer: true })
		});
		const j = await readJson(res, 'Tavily');
		return { answer: clip(j.answer, 400), results: norm((j.results ?? []).map((x) => ({ title: x.title, url: x.url, date: x.published_date, snippet: x.content }))) };
	}
	if (cfg.provider === 'brave') {
		const u = `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(q)}&count=${n}`;
		const res = await fetchImpl(u, { redirect: 'error', signal, headers: { Accept: 'application/json', 'X-Subscription-Token': cfg.apiKey } });
		const j = await readJson(res, 'Brave');
		return { answer: '', results: norm((j.web?.results ?? []).map((x) => ({ title: x.title, url: x.url, date: x.page_age ?? x.age, snippet: String(x.description ?? '').replace(/<[^>]+>/g, '') }))) };
	}
	if (cfg.provider === 'searxng') {
		const u = `${cfg.baseURL}/search?q=${encodeURIComponent(q)}&format=json`;
		const res = await fetchImpl(u, { redirect: 'error', signal, headers: { Accept: 'application/json' } });
		if (res.status === 403) throw new Error('SearXNG 返回 403：settings.yml 的 search.formats 里要加上 json');
		const j = await readJson(res, 'SearXNG');
		return { answer: (j.answers ?? [])[0] ? clip(j.answers[0], 400) : '', results: norm((j.results ?? []).map((x) => ({ title: x.title, url: x.url, date: x.publishedDate, snippet: x.content }))) };
	}
	throw new Error('没选自己的搜索服务');
}

/** 给模型看的文本。 */
export function formatSearch(query, { answer, results }) {
	if (results.length === 0 && !answer) return `搜「${query}」没搜到东西。`;
	const lines = [`搜「${query}」的结果（用自己的话说给对方听，别贴链接）：`];
	if (answer) lines.push(`概要：${answer}`);
	results.forEach((r, i) => {
		lines.push(`${i + 1}. ${r.title}${r.site ? `（${r.site}${r.date ? ` ${r.date}` : ''}）` : r.date ? `（${r.date}）` : ''}\n   ${r.snippet}${r.url ? `\n   ${r.url}` : ''}`);
	});
	return lines.join('\n');
}
