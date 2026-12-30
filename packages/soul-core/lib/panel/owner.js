// 只读。旧会话候选、QQ 账号和已归档记录都不能代替活动主会话。
import { OWNER_WEB_CHANNEL_ID } from '../gateway-constants.js';
import { service } from '../gateway-util.js';
import { resolveChatModel } from '../chat-models.js';
import { brainObservation } from '../owner-brain.js';
import { modelCalls } from '../model-history.js';
import { agyAvailable } from '../agy-acp.js';

export function ownerBrainStatus(gateway, { includeCalls = false } = {}) {
	const calls = includeCalls && modelCalls(gateway?.db);
	return {
		available: agyAvailable(),
		...(calls?.length ? { calls } : {}),
		...brainObservation(gateway)
	};
}

export function activeOwner(gateway) {
	const row = gateway?.ownerAnchorSession?.({ remember: false });
	return row?.status === 'active' && row.session_id ? row : null;
}

// Distinguish a durable binding from an available DSH session. A cold
// metadata check must never open an agent or pick a replacement session.
export async function ownerAvailability(gateway) {
	const row = activeOwner(gateway);
	if (!row) return { row: null };
	const id = row.session_id;
	const sessions = service(gateway.ctx, 'sessions');
	if (service(gateway.ctx, 'agents')?.get?.(id)?.session || sessions?.get?.(id)) return { row };
	const store = service(gateway.ctx, 'sessionPersistence');
	if (typeof store?.stat !== 'function') return { row };
	try {
		const snapshot = await store.stat(id);
		const current = activeOwner(gateway);
		if (current?.id !== row.id || current?.session_id !== id)
			return { row: null, issue: '主会话已变更，请刷新后核对' };
		if (!snapshot) return { row: null, missing: true, issue: '未找到原主会话，请先恢复原会话，或在 Web 中明确换绑' };
		return { row };
	} catch {
		return { row: null, issue: '暂时无法核实主会话，请检查 DSH 存储后重试' };
	}
}

export function ownerTarget(gateway) {
	return gateway?.ownerBindingTarget?.() || OWNER_WEB_CHANNEL_ID;
}

export function ownerApi(cfg, gateway, router) {
	const providers = router?.providers?.();
	const known = id => !providers?.length || providers.some(p => p.id === id);
	return resolveChatModel(cfg.chatModels, ownerTarget(gateway), { known }) ?? router?.hostDefault?.(true);
}
