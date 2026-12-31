// Authenticated panel entry. Keep the request gate active during startup
// and delegate settings to the same per-instance services as the gateway.
import { ownerAvailability } from './panel/owner.js';
import { drawReplyRoute, eraseDraw } from './draw-erasure.js';
import { localTimeZone, roleTimeZone } from './civil-time.js';
import { readBody, sameOrigin } from './panel/routes/http.js';
import { handleChannelRoute } from './panel/routes/channels.js';
import { createBiliRoutes } from './panel/routes/bili.js';
import { syncPrivateBindings } from './private-bindings.js';
import { handleQuirkRoute } from './panel/routes/quirks.js';
import { readFileSync } from 'node:fs';
import { handleDouyinRoute } from './panel/routes/douyin.js';
import { handleSoulRoute } from './panel/routes/soul.js';
import { handleSettingsRoute } from './panel/routes/settings.js';
import { handleUpdateRoute } from './panel/routes/update.js';
import { handleWorldInfoRoute } from './panel/routes/worldinfo.js';
import { handleMediaRoute } from './panel/routes/media.js';
import { handlePersonaRoute } from './panel/routes/persona.js';
import { createHostReader } from './panel/host.js';
import { panelOverview } from './panel/overview.js';
import { handleInspectionRoute } from './panel/routes/inspection.js';
import { handleRetrievalRoute } from './panel/routes/retrieval.js';
import { handleLifeRoute } from './panel/routes/life.js';
import { handleDiagnoseRoute } from './panel/routes/diagnose.js';

const API_PREFIX = '/api/plugins/fish-soul';

/**
 * @param {object} deps
 * @param {import('node:sqlite').DatabaseSync} deps.db
 * @param {import('./clock.js').VirtualClock} deps.clock
 * @param {import('./retrieval.js').EmbeddingClient} deps.embedder
 * @param {import('./retrieval.js').VectorWorker} deps.worker
 * @param {ReturnType<typeof import('./channel-runtime.js').createChannels>} deps.channels
 * @param {ReturnType<typeof import('./memory-runtime.js').createMemoryServices>} deps.memory
 * @param {ReturnType<typeof import('./search-runtime.js').createSearch>} deps.search
 * @param {() => object} deps.getConfig
 * @param {(patch: object) => void} deps.saveConfig 持久化 fish-soul-config.json
 * @param {(level: string, msg: string) => void} [deps.log]
 * @param {import('./gateway.js').ChatGateway} [deps.gateway]
 */
export function registerRoutes(ctx, { channels = {}, memory = {}, search = {}, ...core }) {
	const { log, gateway } = core;
	// A form body may still be arriving when a plugin is unloaded. A late
	// save must never restart the previous instance's channel clients.
	const saveConfig = (patch, inherit) => {
		if (gateway?.stopped) throw new Error('网关已停止，请刷新后重试');
		const result = core.saveConfig(patch, inherit);
		if (patch.bili?.enabled !== undefined || patch.stickers?.biliPanel !== undefined ||
			patch.stickers?.biliPanelListed !== undefined) channels.syncBiliEmotes?.();
		if (patch.bili || patch.douyin || patch.qq || patch.ownerBrain || patch.desktopPet || patch.masterQqUin !== undefined)
			gateway?.ownerNotices?.reconcile();
		if (patch.bili || patch.qq || patch.masterQqUin !== undefined) syncPrivateBindings(gateway);
		return result;
	};
	const { bili, biliClient, browser, biliSocial, voice, stickers, slang } = channels;
	const { getDouyin = () => channels, syncDouyin } = channels;
	const { life, journal, digester, diary, weekly, storage, chatArchive, mediaIngestor, backup, historyImporter } = memory;
	const { webConfig, hasWebTools, webUsedToday, routedWebUsage, hostWebAvailable, hostWebState, runWebSearch } = search;
	// Give the panel just its operations. Service lifetimes and internal turn
	// state belong to the application, outside the individual route handlers.
	const deps = {
		...core, saveConfig, get channel() { return channels.channel; }, syncQq: channels.syncQq,
		bili, biliClient, browser, biliSocial, getDouyin, syncDouyin,
		voice, stickers, slang, life, journal, digester, diary, weekly, storage,
		chatArchive, mediaIngestor, backup, historyImporter, webConfig, hasWebTools, webUsedToday,
		routedWebUsage, hostWebAvailable, hostWebState, runWebSearch
	};
	const readHost = createHostReader({ ...deps.hostPanel, morningScheduleId: () => gateway.morningTaskId() });
	const logger = log ?? (() => {});
	const biliRoutes = createBiliRoutes(deps, () => ctx?.get?.('fishVideoDeep'));

	const handler = async (req, res) => {
		const send = (code, obj) => {
			res.writeHead(code, {
				'content-type': 'application/json; charset=utf-8',
				'x-zhaoyue-time-zone': localTimeZone(),
				'x-zhaoyue-role-time-zone': roleTimeZone()
			});
			res.end(JSON.stringify(obj));
			return true;
		};
		try {
			const url = new URL(req.url ?? '/', 'http://localhost');
			const path = url.pathname.replace(API_PREFIX, '') || '/';
			if (path.startsWith('/siwc/') || path.startsWith('/bili/') || path === '/channels/state') res.setHeader('cache-control', 'no-store');
			if (path.startsWith('/persona/') || path.startsWith('/life/') || path.startsWith('/retrieval/') ||
				path === '/panel/overview' || path.startsWith('/inspector/')) res.setHeader('cache-control', 'private, no-store');
			const method = req.method ?? 'GET';
			const request = { method, path, url, req, res, send, readBody, sameOrigin, deps };
			if (path.startsWith('/draw/') || path.startsWith('/album/')) {
				res.setHeader('cache-control', 'private, no-store');
				res.setHeader('x-content-type-options', 'nosniff');
				res.setHeader('cross-origin-resource-policy', 'same-origin');
				if (!sameOrigin(req)) return send(403, { ok: false, error: '请从当前管理面板访问。' });
				const plugin = () => !gateway?.stopped && gateway?.extensions?.toolForRole('draw');
				const draw = plugin();
				if (!draw?.drawPanel) {
					if (method === 'GET' && (path === '/draw/state' || path === '/album/list'))
						return send(200, { ok: true, mounted: false });
					return send(404, { ok: false, error: '未启用绘图插件。' });
				}
				if (method === 'POST' && !/^application\/json(?:\s*;|$)/i.test(req.headers?.['content-type'] ?? ''))
					return send(415, { ok: false, error: '需要 JSON 请求。' });
				const current = () => plugin() === draw;
				if (path === '/album/replies' || path === '/album/replies/delete') return await drawReplyRoute(request, current);
				const erase = path === '/album/delete' && method === 'POST' ?
					photo => eraseDraw(deps, current, { photo }) : undefined;
				return await draw.drawPanel({ method, path, url, req, res, send, sameOrigin, current, eraseDraw: erase });
			}
			if ((path.startsWith('/inspector/') || path === '/qq/held-receipt' || path === '/import/memories') &&
				await handleInspectionRoute(request)) return;
			if (path.startsWith('/retrieval/') && await handleRetrievalRoute(request)) return;
			if (path.startsWith('/life/') && await handleLifeRoute(request)) return;

			if (path === '/panel/overview') {
				if (!sameOrigin(req)) return send(403, { ok: false, error: 'forbidden' });
				if (method !== 'GET') return send(405, { ok: false, error: 'method' });
				try {
					const [host, owner] = await Promise.all([readHost(), ownerAvailability(gateway)]);
					return send(200, panelOverview({ ...deps, owner }, host));
				}
				catch { return send(503, { ok: false, error: '暂时无法读取运行概览' }); }
			}

			if (path.startsWith('/quirks/')) {
				res.setHeader('cache-control', 'private, no-store');
				return await handleQuirkRoute(method, path, req, send, gateway);
			}

			// 面板样式（client.js 只留逻辑，样式单独给）
			if (method === 'GET' && path === '/ui/panel.css') {
				res.writeHead(200, { 'content-type': 'text/css; charset=utf-8', 'cache-control': 'no-cache' });
				res.end(readFileSync(new URL('./panel.css', import.meta.url), 'utf8'));
				return;
			}

			if ((path === '/channels/bili-config' || path.startsWith('/bili/')) && await biliRoutes.handle(request)) return;
			if (await handleChannelRoute(request, biliRoutes.state)) return;

			if (path === '/diagnose' && await handleDiagnoseRoute(request)) return;
			if (await handleDouyinRoute(request)) return;
			if (await handleSoulRoute(request)) return;
			if (await handleSettingsRoute(request)) return;
			// ── 世界书：导入 / 开关 / 扫描深度与预算 / 试一试 ──
			if (await handleWorldInfoRoute(request)) return;
			// ── 作品与见闻库：游戏 / 影视 / 文学 + 自主刷视频独立管理 ──
			if (await handleMediaRoute(request)) return;
			// ── 本机版本（只读）──
			if (await handleUpdateRoute(request)) return;
			// ── 人格：模板 / 编辑 / 导入角色卡 / 撤销 ──
			if (await handlePersonaRoute(request)) return;

			return send(404, { ok: false, error: 'not found' });
		} catch (error) {
			logger('error', `[fish-soul] 路由异常：${String(error instanceof Error ? error.message : error)}`);
			return send(200, { ok: false, error: String(error instanceof Error ? error.message : error) });
		}
	};

	// 有闸门（apply 一开始就挂好的前缀路由）就把真正的处理器交给它；没有就按老办法自己挂。
	(deps.gate ?? mountApiGate(ctx)).ready(handler);
}

/**
 * 启动闸门：apply 第一行就把 /api/plugins/fish-soul 前缀路由挂上。
 * 初始化没走完时回 503 + 当前步骤；中途失败回 503 + 失败的步骤和原因；走完后转给真正的处理器。
 * 这样设置页 404 只意味着"插件根本没加载"，503 意味着"加载了但卡在 / 挂在某一步"。
 */
export function mountApiGate(ctx, log = () => {}) {
	const state = { phase: 'starting', step: null, index: 0, total: 0, error: null, handler: null };
	ctx.effect(() => ctx.webServer.register({
		kind: 'prefix',
		path: API_PREFIX,
		auth: 'required',
		handler: async (req, res, peer) => {
			// DSH 0.4 has already authenticated the request. Direct callers and
			// older hosts must still pass admission, including during startup.
			const admission = peer === undefined ? ctx.get('connection')?.admit?.(req) : { peer };
			const denied = !admission ? 503 : admission.rejection ??
				(admission.peer?.principal?.kind === 'owner' ? undefined : 403);
			if (denied !== undefined) {
				res.writeHead(denied, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
				res.end(JSON.stringify({ ok: false, error: denied === 503 ? 'DSH 认证服务未就绪' : '请从已登录的 DSH 页面访问' }));
				return;
			}
			if (state.handler) return state.handler(req, res);
			res.writeHead(503, { 'content-type': 'application/json; charset=utf-8', 'retry-after': '2' });
			res.end(JSON.stringify({
				ok: false,
				starting: state.phase === 'starting',
				failed: state.phase === 'failed',
				step: state.step, stepIndex: state.index, stepTotal: state.total,
				error: state.error ?? (state.phase === 'starting' ? '插件还在启动' : null)
			}));
		}
	}), 'dsh-fish-soul: api');
	log('info', `[fish-soul] 启动闸门已挂：${API_PREFIX}（初始化完成前回 503）`);
	return {
		get state() { return { ...state, handler: undefined }; },
		setTotal(n) { state.total = n; },
		step(name) { state.index += 1; state.step = name; },
		ready(handler) { state.handler = handler; state.phase = 'ready'; },
		fail(error) {
			state.phase = 'failed';
			state.error = String(error instanceof Error ? error.message : error);
			state.handler = null;
		}
	};
}
