import { civilDate } from './civil-time.js';
import { getKv, setKv } from './storage/kv.js';
import { webSearchConfig, ownSearchReady, webSearch } from './websearch.js';
import { OWN_WEB_TOOL } from './tool-catalog.js';

export function createSearch({ ctx, db, getConfig, gateway, testHooks }) {
	// ── 上网查：宿主的 web_search / web_fetch，或自己填 key 的搜索服务（fish_search）；默认关，按天限次数 ──
	function webConfig() {
		return webSearchConfig(getConfig().tools?.web ?? {});
	}
	// #26：DSH 的联网工具（dsh-tool-web）是按会话 / agent 挂的，插件自己的 ctx.tools 里经常查不到，
	// 以前查不到就当"没有"，开关被锁死、会话里也不给这两个工具。现在查不到只算"不确定"：照样能开，
	// 真没有时模型调不到、日志里有报错；DSH 任何会话里真的调过一次 web_search，就记下来显示「用过」。
	let hostWebSeen = Number(getKv(db, 'web.hostSeen', 0)) || 0;
	function markHostWebSeen() {
		if (Date.now() - hostWebSeen < 3600_000) return;
		hostWebSeen = Date.now();
		setKv(db, 'web.hostSeen', hostWebSeen);
	}
	/** 'found'（插件这边查得到）| 'seen'（DSH 里调用过）| 'unknown'（查不到，可能是按会话挂的）。 */
	function hostWebState() {
		try { if (typeof ctx.tools?.get === 'function' && ctx.tools.get('web_search') !== undefined) return 'found'; } catch { /* 当查不到 */ }
		return hostWebSeen > 0 ? 'seen' : 'unknown';
	}
	function hostWebAvailable() {
		return hostWebState() !== 'unknown';
	}
	/** 选中的搜索服务能不能用（不看开关和次数）。DSH 自带的检测不出来，不拦。 */
	function hasWebTools() {
		const w = webConfig();
		return w.provider === 'host' ? true : ownSearchReady(w);
	}
	const webToolName = () => (webConfig().provider === 'host' ? 'web_search' : OWN_WEB_TOOL);
	async function runWebSearch(query, { signal, count } = {}) {
		return webSearch(webConfig(), query, { fetchImpl: (...args) => (testHooks.webFetch ?? globalThis.fetch)(...args), signal, count });
	}
	function hostSearchRouted() {
		const web = ctx.get('web');
		const id = web?.config?.searchProvider?.get() ?? web?.searchProviderEnv;
		return webConfig().provider === 'host' && id === 'parallel-deepseek-tavily' && web.searchProviders.has(id);
	}
	function webDayKey(bucket) {
		const key = `web.count.${civilDate(Date.now())}`;
		return bucket ? `${key}.${bucket}` : key;
	}
	function webUsedToday(bucket) {
		return Number(getKv(db, webDayKey(bucket), 0)) || 0;
	}
	function reserveWebUse(bucket) {
		const key = webDayKey(bucket);
		const used = Number(getKv(db, key, 0)) || 0;
		if (used >= webConfig().perDay) return false;
		setKv(db, key, used + 1);
		return true;
	}
	function routedWebUsage() {
		return hostSearchRouted() ? { deepseek: webUsedToday('deepseek'), tavily: webUsedToday('tavily') } : null;
	}
	function noteWebUse(sessionId, name) {
		gateway.note('web', { channelId: gateway.chatForSession(String(sessionId))?.channel_id ?? '', reason: name === 'web_fetch' ? '打开了一个网页' : '上网查了一下' });
	}

	return {
		webConfig, hasWebTools, webToolName, runWebSearch, webUsedToday, routedWebUsage,
		hostWebState, hostWebAvailable, markHostWebSeen, noteWebUse, reserveWebUse, hostSearchRouted,
		reserveWebFallback(provider) {
			const w = webConfig();
			return w.enabled && w.provider === 'host' && reserveWebUse(provider);
		},
	};
}
