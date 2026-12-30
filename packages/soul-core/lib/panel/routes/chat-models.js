import { CHAT_DEFAULTS, chatModelsConfig, validateChatModels } from '../../chat-models.js';
import { cleanFallbackApi, readOwnerBrain } from '../../owner-brain.js';
import { ownerBrainStatus } from '../owner.js';
import { modelsState } from './model-state.js';

export async function handleChatModelsRoute({ path, req, send, post, body, guard, deps }) {
	const { getConfig, saveConfig, llmRouter, gateway } = deps;
	// ── 契约 39：按聊天选模型（私聊 / 群聊默认；单个聊天 channelId + selection，null = 跟默认）──
	if (path === '/chat-models/config' && post) {
		if (!guard()) return true;
		const b = await body();
		// Keep the owner's per-turn preference independent of saved API models and SIWC authorization.
		if (b?.ownerBrain !== undefined || b?.inheritOwnerSetting !== undefined) {
			if (!/^application\/json\b/i.test(req?.headers?.['content-type'] ?? '')) {
				send(415, { ok: false, error: '需要 JSON 请求。' });
				return true;
			}
			if (b.inheritOwnerSetting !== undefined) {
				const pref = deps.ownerPreferences?.();
				if (!pref || !pref.overrides.includes(b.inheritOwnerSetting) || b.expected !== pref.revision ||
					Object.keys(b).some(key => key !== 'inheritOwnerSetting' && key !== 'expected')) {
					send(200, { ok: false, error: '主脑设置已变动或此字段不能恢复继承，请刷新后重试。' });
					return true;
				}
				saveConfig({}, { field: b.inheritOwnerSetting, revision: b.expected });
				send(200, { ok: true, ownerBrain: { ...readOwnerBrain(getConfig()), ...ownerBrainStatus(gateway) } });
				return true;
			}
			const selected = b.ownerBrain;
			const next = readOwnerBrain(b);
			const allowedKeys = new Set(['route', 'effort', 'acpModel', 'fallbackApi', 'desktopEffort', 'roomEffort', 'backgroundSiwc']);
			const clearAcp = selected?.acpModel === '' || selected?.acpModel === null;
			const clearFallback = selected?.fallbackApi === null;
			const clearDesktopEffort = selected?.desktopEffort === '' || selected?.desktopEffort === null;
			const clearRoomEffort = selected?.roomEffort === '' || selected?.roomEffort === null;
			const validAcp = selected?.acpModel === undefined || clearAcp ||
				(typeof selected.acpModel === 'string' && selected.acpModel.trim() === next.acpModel);
			const cleanFallback = selected?.fallbackApi !== undefined && !clearFallback ? cleanFallbackApi(selected.fallbackApi) : undefined;
			const validFallback = selected?.fallbackApi === undefined || clearFallback || Boolean(cleanFallback);
			const validDesktopEffort = selected?.desktopEffort === undefined || clearDesktopEffort || selected.desktopEffort === next.desktopEffort;
			const validRoomEffort = selected?.roomEffort === undefined || clearRoomEffort || selected.roomEffort === next.roomEffort;
			if (Object.keys(b).some(k => k !== 'ownerBrain' && k !== 'expected') ||
				!selected || typeof selected !== 'object' || Array.isArray(selected) ||
				selected.route !== next.route || selected.effort !== next.effort ||
				(selected.backgroundSiwc !== undefined && typeof selected.backgroundSiwc !== 'boolean') ||
				!validAcp || !validFallback || !validDesktopEffort || !validRoomEffort ||
				Object.keys(selected).some(k => !allowedKeys.has(k))) {
				send(200, { ok: false, error: '主脑配置、渠道思考档位、ACP 模型或备用 API 无效。' });
				return true;
			}
			if (cleanFallback && typeof llmRouter?.validateSelection === 'function') {
				const check = await llmRouter.validateSelection(cleanFallback);
				if (!check.ok) {
					send(200, { ok: false, error: check.error || '备用 API 模型或思考档位当前不可用。' });
					return true;
				}
			}
			const current = readOwnerBrain(getConfig());
			if (b.expected && (b.expected.route !== current.route || b.expected.effort !== current.effort ||
				(selected.backgroundSiwc !== undefined && b.expected.backgroundSiwc !== current.backgroundSiwc))) {
				send(200, { ok: false, error: '主脑选择已变动，请刷新后重试。' });
				return true;
			}
			const savedBrain = { route: next.route, effort: next.effort };
			if (selected.backgroundSiwc !== undefined) savedBrain.backgroundSiwc = next.backgroundSiwc;
			if (clearAcp) savedBrain.acpModel = null;
			else if (selected.acpModel !== undefined) savedBrain.acpModel = next.acpModel;
			if (clearFallback) savedBrain.fallbackApi = null;
			else if (cleanFallback) savedBrain.fallbackApi = { ...cleanFallback, reasoningEffort: cleanFallback.reasoningEffort ?? null };
			if (clearDesktopEffort) savedBrain.desktopEffort = null;
			else if (selected.desktopEffort !== undefined) savedBrain.desktopEffort = next.desktopEffort;
			if (clearRoomEffort) savedBrain.roomEffort = null;
			else if (selected.roomEffort !== undefined) savedBrain.roomEffort = next.roomEffort;
			saveConfig({ ownerBrain: savedBrain });
			send(200, { ok: true, ownerBrain: { ...readOwnerBrain(getConfig()), ...ownerBrainStatus(gateway) } });
			return true;
		}
		const curOverrides = JSON.stringify(getConfig().chatModels?.overrides);
		const cur = chatModelsConfig(getConfig().chatModels);
		const next = { ...cur };
		for (const kind of CHAT_DEFAULTS) if (b[kind] !== undefined) next[kind] = b[kind];
		if (Array.isArray(b.overrides)) next.overrides = b.overrides;
		if (typeof b.channelId === 'string' && b.channelId !== '') {
			next.overrides = next.overrides.filter((o) => o.channelId !== b.channelId);
			if (b.selection) next.overrides.push({ ...b.selection, channelId: b.channelId });
		}
		const clean = chatModelsConfig(next);
		if (CHAT_DEFAULTS.some(kind => b[kind]?.provider === 'chatgpt-siwc') ||
			b.selection?.provider === 'chatgpt-siwc' ||
			(Array.isArray(b.overrides) && b.overrides.some(o => o?.provider === 'chatgpt-siwc'))) {
			send(200, { ok: false, error: '订阅不能设为普通 API。' });
			return true;
		}
		let toCheck;
		try {
			const master = gateway?.masterQq?.() ?? getConfig().masterQqUin;
			toCheck = validateChatModels(b, master);
			if (b.selection) {
				toCheck.push(...validateChatModels({ overrides: [{ ...b.selection, channelId: b.channelId }] }, master));
				if (!clean.overrides.some(o => o.channelId === b.channelId)) throw new Error('聊天标识无效或超过 200 项');
			}
		} catch (error) {
			send(200, { ok: false, error: error.message }); return true;
		}
		if (typeof llmRouter?.validateSelection === 'function') {
			for (const sel of toCheck) {
				const check = await llmRouter.validateSelection(sel);
				if (!check.ok) { send(200, { ok: false, error: check.error || '所选模型或思考档位当前不可用' }); return true; }
			}
		}
		// 路由写盘用深合并。显式清空旧档位，以免切换到默认后仍继承上一次的 high。
		const changes = {};
		for (const kind of CHAT_DEFAULTS) if (b[kind] !== undefined) {
			changes[kind] = clean[kind] && { ...clean[kind], reasoningEffort: clean[kind].reasoningEffort ?? null };
		}
		if (Array.isArray(b.overrides) || b.channelId) {
			if (JSON.stringify(getConfig().chatModels?.overrides) !== curOverrides) {
				send(200, { ok: false, error: '单独设置已变动，请刷新后重试' }); return true;
			}
			changes.overrides = clean.overrides;
		}
		saveConfig({ chatModels: changes });
		const targetChannel = typeof b.channelId === 'string' && b.channelId !== '' ? b.channelId : undefined;
		const cleared = Boolean((targetChannel && !b.selection) || b.private === null || b.group === null || b.guest === null || Array.isArray(b.overrides));
		if (Object.keys(changes).some(key => key !== 'biliSummary'))
			await gateway?.syncLiveChatModels?.({ channelId: targetChannel, cleared });
		send(200, { ok: true, ...(await modelsState(deps)) });
		return true;
	}
	return false;
}
