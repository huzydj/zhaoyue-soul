import { isGroupChannelId } from './gateway-util.js';
import { OWNER_WEB_CHANNEL_ID } from './gateway-constants.js';
import { cleanChatApi, cleanFallbackApi, astraModel } from './model-catalog.js';

export const CHAT_DEFAULTS = ['private', 'group', 'guest', 'biliSummary'];

// ───────────────────────── 按聊天选模型 ─────────────────────────

export const qqFlash = Object.freeze({ provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'high' });

export function isNonOwnerQq(channelId, master) {
	return /^(private|group):/.test(channelId) && (!master || channelId !== 'private:' + master);
}

/** 非主人 QQ 私聊与群聊未显式指定 API 模型时的默认兜底（订阅始终仅限主人）。 */
export function defaultQqModel(channelId, master) {
	return isNonOwnerQq(channelId, master) ? qqFlash : null;
}

/** @deprecated 兼容别名，实际按「配置优先、缺省兜底 Flash」生效。 */
export const fixedQqModel = defaultQqModel;

export function chatModelsConfig(raw) {
	const seen = new Set();
	const overrides = [];
	for (const o of Array.isArray(raw?.overrides) ? raw.overrides : []) {
		const channelId = String(o?.channelId ?? '').trim().slice(0, 120);
		const sel = cleanChatApi(o);
		if (channelId !== OWNER_WEB_CHANNEL_ID && !/^(private|group|bili|douyin|douyin-group):./.test(channelId)) continue;
		if (sel === null || seen.has(channelId)) continue;
		seen.add(channelId);
		overrides.push({ channelId, ...sel });
	}
	return {
		private: cleanChatApi(raw?.private),
		group: cleanFallbackApi(raw?.group) ?? null,
		guest: cleanFallbackApi(raw?.guest) ?? null,
		biliSummary: cleanFallbackApi(raw?.biliSummary) ?? null,
		overrides: overrides.slice(0, 200)
	};
}

/** Check only the submitted fields. The runtime remains tolerant of old saved settings. */
export function validateChatModels(raw, master = '') {
	if (raw == null) return [];
	if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error('chatModels 需要配置对象');
	const clean = chatModelsConfig(raw);
	const selections = [];
	const check = (item, valid, path) => {
		if (!valid || (item.reasoningEffort && !valid.reasoningEffort))
			throw new Error('chatModels.' + path + ' 的普通 API 模型或思考档位无效');
		selections.push(valid);
	};
	for (const key of CHAT_DEFAULTS) if (raw[key] != null) check(raw[key], clean[key], key);
	if (raw.overrides != null) {
		if (!Array.isArray(raw.overrides) || clean.overrides.length !== raw.overrides.length)
			throw new Error('chatModels.overrides 需要不重复的聊天标识和有效的普通 API，最多 200 项');
		clean.overrides.forEach((sel, i) => {
			if (isNonOwnerQq(sel.channelId, master) && astraModel.test(sel.model))
				throw new Error('其他 QQ 私聊或群聊不能指定 Astra');
			check(raw.overrides[i], sel, 'overrides[' + i + ']');
		});
	}
	return selections;
}

/** 按优先级返回这个聊天的候选模型链（单独指定 → 其他 QQ 私聊专用 → 私聊或群聊默认）。 */
export function chatModelCandidates(raw, channelId, master) {
	const c = chatModelsConfig(raw);
	const isGroup = isGroupChannelId(channelId);
	const guest = master !== undefined && isNonOwnerQq(channelId, master);
	const chain = [];
	const o = c.overrides.find((x) => x.channelId === channelId);
	if (o) chain.push({ provider: o.provider, model: o.model, ...(o.reasoningEffort ? { reasoningEffort: o.reasoningEffort } : {}), from: 'chat' });
	if (guest && !isGroup && c.guest) {
		chain.push({ ...c.guest, from: 'guest' });
	}
	const def = isGroup ? c.group : c.private;
	if (def) chain.push({ ...def, from: isGroup ? 'group' : 'private' });
	return guest ? chain.filter(s => !astraModel.test(s.model)) : chain;
}

/** 这个聊天用哪个模型：单独指定的 → 私聊 / 群聊默认 → null（= 跟 DSH 默认）；提供方已经没了的跳过。 */
export function resolveChatModel(raw, channelId, { known = () => true, master } = {}) {
	return chatModelCandidates(raw, channelId, master).find((s) => known(s.provider)) ?? null;
}
