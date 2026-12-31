// DSH chat preset selection, local tool masks and their lifetime. A preset
// controls what an agent sees. Every execution still goes through tool-policy.
import { INBOX_DOC_TOOL } from '@zhaoyue-soul/shared/qq-document';
import { importDshPackage } from './hostdeps.mjs';
import { service } from './gateway-util.js';
import { webSearchConfig } from './websearch.js';
import { AgentScopes } from './hook-scope.js';
import { CompanionSetupError } from './gateway-constants.js';
import { isDesktopTerminalTool } from './device-policy.js';
import {
	CHAT_TOOLS, OWN_WEB_TOOL, RETIRED_SEARCH_TOOL, MASTER_COMPANION_GLOBAL_ALLOW, MEMORY_TOOLS, OWNER_TOOLS,
	SCHEDULE_TOOLS, defaultHostDenied, HIDDEN_CHAT_SECTIONS
} from './tool-catalog.js';

export function createAgentSetup({
	ctx, getConfig, log, isMasterChannel, isSlimOwner, sessionOpenFor, extensions, ownerToolNames = () => extensions?.ownerToolNames() ?? [],
	toolCatalog, reminderAllowed, attachSections, webConfig
}) {
	const scopes = new AgentScopes();

	function mountSections(agentCtx, register) {
		const scope = scopes.for(agentCtx);
		if (scope.mounted) return;
		register(scope.keep, scope.hiddenToolSections ??= new Set());
		scope.mounted = true;
	}

	// DSH may restore the same agent through both the factory and agent/created.
	// Publish the in-flight setup once. A retry gets a clean set of local hooks.
	function setup(agentCtx, channelId, agent) {
		const owner = isSlimOwner(channelId);
		const scope = scopes.for(agentCtx);
		if (scope.owner && owner) {
			scope.channelId = channelId;
			scope.owner.channelId = channelId;
			return scope.owner.ready;
		}
		const ready = configureAgent(scope, agentCtx, channelId, agent, owner).catch(error => {
			scope.dispose();
			if (!owner) throw error;
			throw new CompanionSetupError('主人会话未能加载陪伴工具：' + error.message, { cause: error });
		});
		if (owner) scope.owner = { channelId, ready };
		return ready;
	}

	/**
	 * QQ 会话用哪个预设（#73）。
	 *
	 * PTC 预设（Programmatic Tool Calling）里模型**只能直接调 run_code**，
	 * 别的工具全变成 run_code 程序里的 SDK 绑定。而这个插件的护栏不放行 run_code
	 * （它能跑任意程序），于是宿主默认预设在 PTC 模式时，QQ 会话：
	 *   · 记忆工具调不到 —— 模型的唯一出口被堵死，整个会话是哑的；
	 *   · 压缩也落地不了 —— 宿主的压缩是一次独立的模型调用，它会带上这个会话的工具表，
	 *     表里只有 run_code，护栏一拦就失败重试（报错刷屏、上下文继续涨）。
	 *
	 * 所以 QQ 会话改用非 PTC 预设（宿主默认本来就是 standard）：工具直接暴露，
	 * 「只放记忆工具 + 上网查、run_code 始终不放行」这条约定才成立。
	 * 只影响插件自己建的聊天会话 —— 主人在 DSH 里自己开的会话不受影响。
	 *
	 * @returns {Promise<string|undefined>} 预设 id；undefined = 用宿主默认
	 */
	async function presetFor(channelId = '') {
		const presets = service(ctx, 'agentPresets');
		if (isSlimOwner(channelId)) return 'companion';
		if (isMasterChannel(channelId) && getConfig().tools?.companionSlim !== false) {
			try {
				const rows = await presets?.list?.();
				if (rows?.some((row) => row.id === 'companion' && !row.broken)) return 'companion';
			} catch { /* fall back to the host preset */ }
		}
		if (!presets || typeof presets.resolve !== 'function') return undefined;
		let cur = null;
		try { cur = await presets.resolve(); } catch { return undefined; }
		const id = typeof cur?.id === 'string' ? cur.id : '';
		if (id === '' || cur?.broken) return undefined; // 读不到 / 坏了 → 照旧（挂载时宿主自己会兜底）
		if (!await isPtcPreset(presets, id)) return id;
		const alt = await nonPtcPreset(presets, id);
		if (alt === undefined) {
			log('warn', '[fish-soul] 宿主默认预设在 PTC 模式，又找不到别的预设：QQ 会话可能调不动工具（去 DSH 里换一个预设）');
			return id;
		}
		log('info', `[fish-soul] 宿主默认预设在 PTC 模式，QQ 会话改用 ${alt}（PTC 下只能直接调 run_code，护栏不放行）`);
		return alt;
	}

	/** 这个预设是不是 PTC（模型只能直接调 run_code 的那种）。 */
	async function isPtcPreset(presets, id) {
		if (typeof presets.readDocument === 'function') {
			try {
				const doc = await presets.readDocument(id);
				const text = typeof doc === 'string' ? doc : doc?.content;
				if (typeof text === 'string' && text.trim() !== '') return /tool-(?:executor|registry)-ptc/.test(text);
			} catch { /* 读不到就按 id 猜 */ }
		}
		return /(^|[-_])ptc($|[-_])/i.test(String(id));
	}

	/** 找一个不是 PTC 的预设（优先 standard）。 */
	async function nonPtcPreset(presets, current) {
		if (typeof presets.list !== 'function') return undefined;
		let rows = [];
		try { rows = await presets.list(); } catch { return undefined; }
		const cands = (Array.isArray(rows) ? rows : [])
			.filter((r) => r && typeof r.id === 'string' && r.id !== current && !r.broken);
		const std = cands.find((r) => r.id === 'standard');
		if (std !== undefined) return std.id;
		for (const r of cands) if (!await isPtcPreset(presets, r.id)) return r.id;
		return undefined;
	}

	// DSH 0.4 captures the model's exact tool objects after claiming the
	// inbox, before the prompt waterfall. A native root sees all live
	// registrations, including preset inclusions and agent-local overrides.
	// It must not read ctx.tools.get()/getAll() recursively.
	function mountTools(agentCtx, channelId, agent) {
		const scope = scopes.for(agentCtx);
		scope.channelId = channelId;
		return scope.tools ??= installTools(scope, agentCtx, agent).catch(error => {
			scope.dispose();
			throw error;
		});
	}

	async function installTools(scope, agentCtx, agent) {
		const registry = service(agentCtx, 'tools');
		if (typeof registry?.setRoot !== 'function') throw new Error('缺少 DSH 会话工具注册表');
		const { NativeToolRegistry } = await importDshPackage('dsh-tool-registry-native');
		if (!scope.active()) throw new Error('会话已释放');
		const root = new NativeToolRegistry();
		const hidden = scope.hiddenToolSections ??= new Set();
		const select = viewer => {
			if (viewer !== agent || !scope.active()) return [];
			const definitions = root.getAll(agent);
			const channel = scope.channelId;
			const { companionSlim, masterDenyTools, web: webSettings } = getConfig().tools ?? {};
			const open = sessionOpenFor(channel);
			const master = isMasterChannel(channel);
			const slim = companionSlim !== false;
			const actual = toolCatalog?.(agent, definitions);
			let selected = actual;
			if (!selected) {
				// Host previews have no claim. Guests cannot see a private
				// extension just because it was registered in the global layer.
				const extra = new Set(ownerToolNames());
				selected = definitions.filter(({ name }) => {
					// Only the verified owner's live catalog can grant page reads.
					if (name === 'web_fetch') return false;
					if (!master && (extra.has(name) || name === INBOX_DOC_TOOL)) return false;
					if (!master && SCHEDULE_TOOLS.includes(name)) return reminderAllowed?.(agent.id, name);
					if (!open) return master ? MEMORY_TOOLS.has(name) : CHAT_TOOLS.includes(name) ||
						name === 'web_search' || name === OWN_WEB_TOOL;
					if (!slim) return masterDenyTools === false || !defaultHostDenied(name);
					return master ? OWNER_TOOLS.has(name) || name === INBOX_DOC_TOOL || extra.has(name)
						: MASTER_COMPANION_GLOBAL_ALLOW.includes(name);
				});
			}
			// Quota is enforced at execution, never when building a cache
			// prefix. Show only the configured route in live and idle views.
			const web = webConfig?.() ?? webSearchConfig(webSettings);
			selected = selected.filter(({ name }) => {
				if (name === 'web_search') return web.enabled && web.provider === 'host';
				if (name === OWN_WEB_TOOL) return web.enabled && web.provider === 'custom';
				return name !== RETIRED_SEARCH_TOOL;
			});
			const shown = new Set(selected.map(tool => tool.name));
			for (const { name } of definitions) {
				const label = 'tool:' + name;
				if (!shown.has(name) || isDesktopTerminalTool(name)) hidden.add(label);
				else hidden.delete(label);
			}
			return selected;
		};
		scope.keep(registry.setRoot({
			register: root.register.bind(root),
			include: root.include.bind(root),
			getAll: select,
			get: (name, viewer) => select(viewer).find(tool => tool.name === name)
		}));
		// Do not let a direct execution request for a hidden tool bypass
		// the native declaration filter or the turn-specific global guard.
		scope.keep(registry.guard(exec => exec.agent === agent && !select(agent).some(tool => tool.name === exec.name)
			? '这个工具没有向本轮开放' : undefined));
	}

	/** Both the QQ factory and the host resume lifecycle configure the same agent scope. */
	async function configureAgent(scope, agentCtx, channelId, agent, owner) {
		const hiddenToolSections = scope.hiddenToolSections ??= new Set();
		// 人格卡 + 此刻状态只挂在这个 agent 的 scope 上，不注册全局段 —— 宿主自己的会话根本看不到（#41 架构方案）
		try {
			attachSections(agentCtx);
		} catch (error) {
			// 注不上不拦着建会话：宁可她少一张人格卡，也别整个聊天哑掉（人格卡是真身份，但比「不回」轻）
			log('error', `[fish-soul] 人格注入挂不上：${String(error instanceof Error ? error.message : error)}`);
		}
		const presets = service(ctx, 'agentPresets');
		if (owner) {
			const current = presets?.composedPreset?.(agentCtx);
			if (!current) await presets.mount(agentCtx, 'companion');
			else if (current !== 'companion') {
				await presets.recompose(agentCtx, 'companion');
				// A live Web agent already fired agent/created under its old
				// preset. recompose() only emits tools/change. Ask the new
				// preset to refresh agent-specific web readiness before its
				// first step, without writing a permanent preset selection.
				const { scopeTarget } = await importDshPackage('dsh-scope');
				agentCtx.emit(scopeTarget(agent, agent), 'web/providers-changed');
			}
			if (presets.composedPreset(agentCtx) !== 'companion') throw new Error('陪伴预设挂载失败');
		} else if (presets && typeof presets.mount === 'function') {
			const presetId = await presetFor(channelId);
			if (!scope.active()) throw new Error('会话已释放');
			try {
				await presets.mount(agentCtx, presetId);
			} catch (error) {
				log('warn', `[fish-soul] 挂预设失败（按默认预设重试）：${String(error instanceof Error ? error.message : error)}`);
				try { await presets.mount(agentCtx); } catch (error2) {
					log('warn', `[fish-soul] 挂默认预设失败（按无预设继续）：${String(error2 instanceof Error ? error2.message : error2)}`);
				}
			}
		}
		if (!scope.active()) throw new Error('会话已释放');
		const { companionSlim, masterDenyTools } = getConfig().tools ?? {};
		const open = sessionOpenFor(channelId);
		if (!open || companionSlim !== false || masterDenyTools !== false) {
			for (const name of HIDDEN_CHAT_SECTIONS) hiddenToolSections.add(name);
			if (open && companionSlim !== false) hiddenToolSections.add('mcp-resource-servers');
		}
		await mountTools(agentCtx, scope.owner?.channelId ?? channelId, agent);
	}

	return {
		setup, presetFor, mountSections, mountTools,
		isOwner: agentCtx => !!scopes.get(agentCtx)?.owner,
		close: () => scopes.close()
	};
}
