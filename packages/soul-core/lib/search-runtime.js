import { SEARCH_ROUTE_ID, pageService } from '@zhaoyue-soul/shared/web-search';
import { createChain, mcpBackend, mcpBackends } from '@zhaoyue-soul/shared/search-chain';
import { civilDate } from './civil-time.js';
import { getKv, setKv } from './storage/kv.js';
import { WEB_PROVIDERS, webSearchConfig, webSearch } from './websearch.js';
import { OWN_WEB_TOOL } from './tool-catalog.js';
import { readyHostTool } from './owner-host-tools.js';

export function createSearch({ ctx, db, getConfig, gateway, testHooks }) {
	const host = () => ctx.get?.('web');
	function hostSearchRouted() {
		const web = host();
		return (web?.config?.searchProvider?.get?.() ?? web?.searchProviderEnv) === SEARCH_ROUTE_ID;
	}
	function fetchProvider() {
		try { return host()?.selectFetchProvider?.()?.id; } catch { return undefined; }
	}
	function webConfig() {
		const config = webSearchConfig(getConfig().tools?.web, hostSearchRouted());
		if (pageService(config.fetch.mode))
			config.allowFetch = !!config.fetch.url && fetchProvider() === 'fish-local-extract';
		return config;
	}

	let hostWebSeen = Number(getKv(db, 'web.hostSeen', 0)) || 0;
	function markHostWebSeen() {
		if (Date.now() - hostWebSeen < 3600_000) return;
		hostWebSeen = Date.now();
		setKv(db, 'web.hostSeen', hostWebSeen);
	}

	function rawHost(llmProvider) {
		try {
			const selected = host()?.selectSearchProvider?.(llmProvider);
			if (selected && selected.id !== SEARCH_ROUTE_ID) return selected;
		} catch { /* The model-specific host provider may only be known during a turn. */ }
	}

	// Old MCP counters were already separate. The pre-upgrade direct counter
	// belongs to the previous direct provider for the rest of this civil day.
	function webUsedToday(id, config, day) {
		const total = Number(getKv(db, day + '.' + id, 0)) || 0;
		return id === config.legacyId ? total + (Number(getKv(db, day, 0)) || 0) : total;
	}
	const dayKey = () => 'web.count.' + civilDate(Date.now());
	function reserveWebUse(id = 'host') {
		const config = webConfig();
		if (!config.primary || (id !== config.primary && id !== config.secondary)) return false;
		const { limit } = config.engines[id];
		const day = dayKey();
		if (limit !== null && webUsedToday(id, config, day) >= limit) return false;
		const key = day + '.' + id;
		setKv(db, key, (Number(getKv(db, key, 0)) || 0) + 1);
		return true;
	}

	function webCapabilities(config) {
		const day = dayKey();
		const providers = WEB_PROVIDERS.filter(p => p.id !== 'host' || !config.routed).map(definition => {
			const { id, needsKey, needsBaseURL } = definition;
			const engine = config.engines[id];
			const ready = needsKey ? !!engine.apiKey : needsBaseURL ? !!engine.baseURL :
				id === 'host' ? (rawHost() || hostWebSeen ? true : null) : !!mcpBackend(ctx, id);
			return { ...definition, ready, usedToday: webUsedToday(id, config, day) };
		});
		const provider = fetchProvider();
		let available = !!provider;
		try {
			const id = gateway.ownerAnchorSession?.({ remember: false })?.session_id;
			const owner = id && gateway.agentsService?.()?.get?.(id);
			if (owner && !readyHostTool('web_fetch', owner)) available = false;
		} catch { available = false; }
		return { providers, available, extractAvailable: provider === 'fish-local-extract' };
	}

	const backends = mcpBackends(ctx);
	backends.host = (request, signal, claim) => {
		const provider = rawHost(request.llmProvider);
		if (!provider) throw new Error('宿主未配置搜索服务');
		claim();
		return provider.search(request, signal);
	};
	for (const { id, needsKey, needsBaseURL } of WEB_PROVIDERS) {
		if (!needsKey && !needsBaseURL) continue;
		backends[id] = async ({ query, maxResults }, signal, claim, engine) => {
			if (needsKey ? !engine.apiKey : !engine.baseURL) throw new Error('搜索服务尚未配置');
			claim();
			const { answer, results } = await webSearch({ ...engine, provider: id }, query, {
				fetchImpl: testHooks?.webFetch ?? globalThis.fetch, signal, count: maxResults
			});
			return { content: answer, sources: results.map(row => ({ ...row, publishedAt: row.date })) };
		};
	}
	const route = createChain(backends, { trace: (id, status) => console.info('[fish-web-search] ' + id + ': ' + status) });
	const searchWeb = (request, signal, trace) => route(request, signal, { routing: webConfig, reserve: reserveWebUse, trace });
	async function runWebSearch(query, { signal, count, trace } = {}) {
		const result = await searchWeb({ query, maxResults: count }, signal, trace);
		return { provider: result.provider, answer: result.content, results: result.sources.map(row => ({
			url: row.url, title: row.title ?? '', date: row.publishedAt ?? '', snippet: row.snippet ?? ''
		})) };
	}
	function webToolName() {
		return webConfig().provider === 'host' ? 'web_search' : OWN_WEB_TOOL;
	}
	function noteWebUse(sessionId, name) {
		gateway.note('web', { channelId: gateway.chatForSession(String(sessionId))?.channel_id ?? '', reason: name === 'web_fetch' ? '打开了一个网页' : '上网查了一下' });
	}

	return {
		webConfig, webToolName, runWebSearch, searchWeb, webCapabilities,
		markHostWebSeen, noteWebUse, reserveWebUse, hostSearchRouted
	};
}
