import { apiProviders, apiSelection, validateApiSelection } from './model-catalog.js';
import { chatModelCandidates, defaultQqModel, resolveChatModel } from './chat-models.js';
import { OWNER_WEB_CHANNEL_ID } from './gateway-constants.js';
import { service } from './gateway-util.js';

function hostSelection(gateway) {
	try { return apiSelection(service(gateway.ctx, 'agentDefaultModel')?.currentSelection?.()); }
	catch { return null; }
}

export async function modelSelection(gateway) {
	const saved = hostSelection(gateway);
	if (saved) return saved;
	// DSH 0.4 lists providers and models separately. Keep the first ordinary
	// provider's order and never try a different account on a catalog error.
	const llm = service(gateway.ctx, 'llm');
	const provider = apiProviders(llm)?.[0]?.id;
	if (!provider || typeof llm.listModels !== 'function') return;
	try {
		const models = await llm.listModels(provider);
		const first = apiSelection({ provider, model: models?.[0]?.id });
		return hostSelection(gateway) ?? first ?? undefined;
	} catch { return hostSelection(gateway) ?? undefined; }
}

export async function modelFor(gateway, channelId) {
	// DSH needs the model in the immutable creation options for {{model}}.
	const configured = gateway.chatModelFor(channelId);
	if (configured) return configured;
	const fallback = await modelSelection(gateway);
	// A chat override may have been saved while the catalog was loading.
	return gateway.chatModelFor(channelId) ?? fallback;
}

async function firstValidModel(gateway, candidates) {
	for (const candidate of candidates) {
		const selected = await validateChatModelCandidate(gateway, candidate);
		if (selected) return selected;
	}
	return null;
}

/** 这个聊天用哪个模型（设置页「模型 · 聊天用哪个模型」）；未配的非主人 QQ 兜底 Flash，其余 null = 跟 DSH 默认。 */
export function chatModelFor(gateway, channelId, { hostDefault = false } = {}) {
	const config = gateway.getConfig();
	if ((config.masterQqUin && channelId === 'private:' + config.masterQqUin) ||
		(config.bili?.masterUid && channelId === 'bili:' + config.bili.masterUid)) channelId = OWNER_WEB_CHANNEL_ID;
	const providers = apiProviders(service(gateway.ctx, 'llm'));
	const known = id => providers === null || providers.some(p => p.id === id);
	const sel = resolveChatModel(config.chatModels, channelId, { known, master: config.masterQqUin ?? '' }) ?? defaultQqModel(channelId, config.masterQqUin);
	if (sel || !hostDefault) return apiSelection(sel);
	// 订阅只认可宿主明确保存的默认值。modelSelection() 还会猜测目录第一项。
	return hostSelection(gateway);
}

// 实际发起请求时按准备会话时的同一顺序查找模型，避免恢复已下架的单聊覆盖。
export async function validGuestModelFor(gateway, channelId) {
	const config = gateway.getConfig();
	const candidates = chatModelCandidates(config.chatModels, channelId, config.masterQqUin ?? '');
	return firstValidModel(gateway, candidates);
}

export async function validateChatModelCandidate(gateway, sel) {
	const result = await validateApiSelection(service(gateway.ctx, 'llm'), sel);
	// resolveCallConfig materializes adapter defaults. Preserve an omitted
	// effort so a validation does not turn a default into a durable choice.
	return result.selection ? apiSelection(result.selection, Boolean(sel.reasoningEffort)) : null;
}

function sameModel(left, right) {
	return left === right || (left && right && left.provider === right.provider && left.model === right.model &&
		left.reasoningEffort === right.reasoningEffort);
}

// Different channels sharing a session always use the anchor's model.
// A delayed catalog lookup may finish after the user changes settings,
// unbinds the session or stops the gateway. Only the latest request may apply.
class SessionModels {
	#active = new Map();

	forget(id) { this.#active.delete(id); }
	clear() { this.#active.clear(); }

	apply(gateway, agent, channelId, force) {
		const previous = this.#active.get(agent.id);
		const request = { applied: previous?.applied ?? false };
		this.#active.set(agent.id, request);
		const current = () => !gateway.stopped && this.#active.get(agent.id) === request;
		const fail = error => {
			if (current()) gateway.log('warn', '[fish-soul] 切换模型失败：' + String(error instanceof Error ? error.message : error));
		};
		const select = (cur, next, set) => {
			if (!next || !current() || sameModel(cur, next)) return;
			set(next);
			const effort = next.reasoningEffort ? ' (' + next.reasoningEffort + ')' : '';
			gateway.log('info', '[fish-soul] ' + gateway.titleOf(channelId) + ' 换成模型 ' + next.model + effort);
		};
		try {
			const agents = service(gateway.ctx, 'sessionController')?.agents;
			const model = agent.model;
			const direct = typeof model?.select === 'function' && typeof model.current === 'function';
			if (!direct && (typeof agents?.selectForNextRequest !== 'function' || typeof agents.selectionFor !== 'function')) return;
			const run = async () => {
				if (!current()) return;
				let cur;
				try { cur = direct ? model.current() : agents.selectionFor(agent)?.current; } catch { cur = null; }
				const next = await requestedSelection(gateway, channelId, cur, request, force);
				// Direct Agent selections are possible outside the Web controller.
				if (direct && (!current() || !sameModel(cur, model.current()))) return;
				select(cur, next, value => direct ? model.select(value) : agents.selectForNextRequest(agent, value));
			};
			const pending = typeof agents?.serializeImageAdmission === 'function'
				? agents.serializeImageAdmission(agent, run) : run();
			return Promise.resolve(pending).catch(fail);
		} catch (error) { fail(error); }
	}
}

async function requestedSelection(gateway, channelId, cur, request, force) {
	const { chatModels, masterQqUin } = gateway.getConfig();
	const fallbackQq = defaultQqModel(channelId, masterQqUin);
	const candidates = chatModelCandidates(chatModels, channelId, masterQqUin ?? '');
	if (fallbackQq) candidates.push(fallbackQq);
	if (candidates.length) {
		request.applied = true;
		const next = await firstValidModel(gateway, candidates);
		// Never substitute the owner's default model for a guest.
		if (next || fallbackQq) return next;
	} else {
		if (!force && !request.applied && cur) {
			const result = await validateApiSelection(service(gateway.ctx, 'llm'), cur);
			// A temporary lookup/configuration failure is not evidence that a
			// manually selected route was removed. Do not switch accounts on it.
			if (result.ok || !['NO_ADAPTER', 'UNKNOWN_MODEL', 'INVALID_SELECTION'].includes(result.code)) return null;
		}
		request.applied = false;
	}
	const fallback = await gateway.modelSelection();
	return fallback ? validateChatModelCandidate(gateway, fallback) : null;
}

export function applyChatModelFor(gateway, agent, channelId, { force = false } = {}) {
	if (gateway.stopped) return;
	const models = gateway.sessionModels ??= new SessionModels();
	return models.apply(gateway, agent, gateway.ownerChannelOf(agent) || channelId, force);
}

/** 配置变更或 sessionController 就绪后，立即同步当前已在线的绑定会话。 */
export async function syncLiveChatModels(gateway, { channelId, cleared = false } = {}) {
	if (gateway.stopped) return;
	const agents = gateway.agentsService?.();
	if (!agents || typeof agents.get !== 'function' || typeof gateway.allSessions !== 'function') return;
	const seen = new Set();
	const tasks = [];
	for (const row of gateway.allSessions()) {
		if (row.status !== 'active' || seen.has(row.session_id)) continue;
		seen.add(row.session_id);
		const live = agents.get(row.session_id);
		if (!live) continue;
		const ownerChannel = gateway.ownerChannelOf(live) || row.channel_id;
		if (channelId && row.channel_id !== channelId && ownerChannel !== channelId) continue;
		tasks.push(gateway.applyChatModelFor(live, ownerChannel, { force: cleared }));
	}
	if (tasks.length > 0) await Promise.allSettled(tasks);
}
