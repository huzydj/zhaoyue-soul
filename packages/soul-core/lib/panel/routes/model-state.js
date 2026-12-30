import { chatModelsConfig, defaultQqModel, resolveChatModel } from '../../chat-models.js';
import { readShareConfig } from '../../desktop-share.js';
import { astraModel } from '../../model-catalog.js';
import { siwcStatus } from '../../siwc-gate.js';
import { listChatSessions } from '../../storage/sessions.js';
import { DEFAULT_ACP_MODEL, readOwnerBrain } from '../../owner-brain.js';
import { ownerTarget, ownerBrainStatus } from '../owner.js';
import { ownerRoutes } from '../models.js';

export function panelChats(db) {
	const rows = [...listChatSessions(db, 'qq'), ...listChatSessions(db, 'bili'), ...listChatSessions(db, 'douyin')];
	const seen = new Set();
	return rows.filter((r) => !seen.has(r.channel_id) && seen.add(r.channel_id)).map((r) => ({ channelId: r.channel_id, title: r.title || r.channel_id }));
}

export function withHealth(gateway, status) {
	return gateway?.siwcHealth ? { ...status, health: gateway.siwcHealth.status() } : status;
}

export async function modelsState({ getConfig, db, gateway, llmRouter, ownerPreferences }, { includeCalls = false } = {}) {
	const config = getConfig();
	const raw = config.chatModels;
	const providers = [];
	for (const p of llmRouter?.providers?.() ?? []) providers.push({ ...p, models: (await llmRouter.models(p.id))
		.map(m => astraModel.test(m.id) ? { ...m, astra: true } : m) });
	const cfg = chatModelsConfig(raw);
	const known = (p) => providers.length === 0 || providers.some((x) => x.id === p);
	const owner = gateway?.masterQq?.() ?? config.masterQqUin;
	const primary = ownerTarget(gateway);
	const hostDefault = llmRouter?.hostDefault?.(true) ?? null;
	const shared = id => (owner && id === 'private:' + owner) ||
		(config.bili?.masterUid && id === 'bili:' + config.bili.masterUid);
	const resolved = id => {
		const key = shared(id) ? primary : id;
		return resolveChatModel(raw, key, { known, master: owner ?? '' }) ?? defaultQqModel(key, owner);
	};
	const list = panelChats(db);
	if (!list.some(c => c.channelId === primary)) list.unshift({ channelId: primary, title: '主人主会话' });
	for (const { channelId } of cfg.overrides) {
		if (!list.some(c => c.channelId === channelId)) list.push({ channelId, title: channelId });
	}
	return {
		config: cfg, providers, siwc: withHealth(gateway, siwcStatus()), hostDefault, defaultAcpModel: DEFAULT_ACP_MODEL,
		routes: ownerRoutes(config, resolved(primary) ?? hostDefault),
		lastVision: gateway?.desktopPetStatus?.()?.lastVision ?? null,
		ownerBrain: { ...readOwnerBrain(getConfig()), ...ownerBrainStatus(gateway, { includeCalls }) },
		ownerPreferences: ownerPreferences?.(), desktopShare: readShareConfig(config),
		chats: list.map((c) => ({ ...c, primary: c.channelId === primary, override: cfg.overrides.find((o) => o.channelId === c.channelId) ?? null,
			sharedOwner: c.channelId !== primary && !!shared(c.channelId),
			resolved: resolved(c.channelId) }))
	};
}
