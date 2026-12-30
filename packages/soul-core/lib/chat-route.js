// Ordinary chats keep the same source, local account and session anchor
// from admission through delivery. Re-read the policy at each handoff.
import { biliChatInScope, qqChatInScope } from './channel-settings.js';
import { proactiveTargetAllowed } from './life-delivery.js';
import { platformOf, splitChannelId } from './gateway-util.js';
import { activeSessionBinding, bindingSnapshot, boundSession, sameBinding } from './session-binding.js';
import { SOURCE_BILI } from './gateway-constants.js';
import { currentBiliIdentity } from './account-identity.js';

export function sourceRevision(gateway, source) {
	return gateway.privateBindings?.[source]?.epoch ?? 0;
}

function linkedIdentity(gateway, source) {
	// With QQ on, the live anchor already proves the link. Without it the
	// DSH id stays the same even if the Bili contact changes QQ identity.
	return source.startsWith('bili:') && !gateway.isMasterChannel(source) && gateway.biliLinks && !gateway.qqConfig().enabled
		? currentBiliIdentity(gateway, source.slice(5)).qq : '';
}

export function peerAllowed(id, cfg) {
	return id === cfg.masterUid || cfg.allowList.includes(id);
}

export function chatAnchor(gateway, source) {
	if (!source.startsWith('bili:') && !(source.startsWith('private:') && gateway.isMasterChannel(source) && gateway.sessionOwnerChat)) return source;
	const [, id] = splitChannelId(source);
	return gateway.sessionOwnerChat({
		channelId: source, chatType: 'private', targetId: id, userId: id
	}).channelId;
}

export function channelAccount(gateway, source) {
	const [kind] = splitChannelId(source);
	const self = kind === 'bili' ? gateway.bili?.client?.uid :
		kind === 'private' || kind === 'group' ? gateway.channel?.selfId : undefined;
	return String(self ?? '');
}

// Keep this out of the prompt. It follows the pending message in ReplyTurns
// and, for a confirmed transport failure, in the local retry queue.
export function chatReplyBinding(gateway, sessionId, { channelId, proactive, speakers }) {
	const row = boundSession(gateway, sessionId);
	if (!Number.isSafeInteger(row?.id)) return;
	const source = channelId || row.channel_id;
	const target = gateway.replyChannelFor({ id: sessionId }, source);
	const account = channelAccount(gateway, source);
	const destination = source !== target ? channelAccount(gateway, target) : '';
	const epoch = sourceRevision(gateway, source);
	const linked = linkedIdentity(gateway, source);
	return {
		kind: 'chat-reply', sessionId, bindingId: row.id, source, target,
		owner: gateway.isMasterChannel(source), proactive: proactive === true,
		...(epoch ? { epoch } : {}), ...(linked ? { linked } : {}),
		...(source.startsWith('douyin-group:') && speakers ? { members: speakers.map(s => s.userId) } : {}),
		...(account ? { account } : {}), ...(destination ? { destination } : {})
	};
}

// Capture just the routing facts that cannot be allowed to change while
// building a batch. A later policy check still reads the live settings.
export function inboundRoute(gateway, source) {
	const anchor = chatAnchor(gateway, source);
	const epoch = sourceRevision(gateway, source), linked = linkedIdentity(gateway, source);
	const own = gateway.isMasterChannel(source), self = channelAccount(gateway, source);
	const group = source.startsWith('douyin-group:');
	return {
		anchor,
		current: items => ordinaryChatAllowed(gateway, source, group ? items.map(({ m }) => m.userId) : undefined) &&
			sourceRevision(gateway, source) === epoch && linkedIdentity(gateway, source) === linked &&
			gateway.isMasterChannel(source) === own && channelAccount(gateway, source) === self && chatAnchor(gateway, source) === anchor
	};
}

export function ordinaryChatAllowed(gateway, source, members) {
	const [kind, id] = splitChannelId(source);
	if (gateway.stopped || !id) return false;
	if (kind === 'bili') {
		const cfg = gateway.biliConfig();
		return cfg.enabled && cfg.autoReply && biliChatInScope(cfg, id) && (peerAllowed(id, cfg) ||
			(cfg.replyMutual && gateway.bili?.cachedMutual?.(id) === true));
	}
	if (kind === 'douyin' || kind === 'douyin-group') {
		const cfg = gateway.douyinConfig();
		if (!cfg.enabled || !cfg.autoReply) return false;
		if (kind === 'douyin') return cfg.replyAll || peerAllowed(source, cfg);
		return cfg.groupReply && !!members?.length && members.every(userId => cfg.replyAll || peerAllowed(userId, cfg));
	}
	const cfg = gateway.qqConfig();
	return cfg.enabled && qqChatInScope(cfg, gateway.masterQq?.(), source) && (kind === 'private' || (kind === 'group' && gateway.groupAllowed(id, cfg)));
}

export function chatTargetActive(gateway, binding, channelId, members) {
	return matchesChatRoute(gateway, binding, channelId, members, true);
}

// Pausing prevents new sends. It does not undo a confirmed owner delivery.
// Require the same account, owner, active binding and transport for logging.
export function canRecordQqReceipt(gateway, binding, channelId) {
	return binding?.kind === 'chat-reply' && binding.owner && !binding.proactive &&
		binding.source === channelId && binding.target === channelId &&
		matchesChatRoute(gateway, binding, channelId, undefined, false);
}

function matchesChatRoute(gateway, binding, channelId, members, sending) {
	const { sessionId, bindingId, source, owner, proactive } = binding;
	const anchor = activeSessionBinding(gateway, sessionId, bindingId);
	if (!anchor || typeof source !== 'string' || gateway.isMasterChannel(source) !== owner ||
		(binding.epoch ?? 0) !== sourceRevision(gateway, source) ||
		(binding.linked ?? '') !== linkedIdentity(gateway, source) ||
		(binding.target && binding.target !== channelId) ||
		gateway.replyChannelFor({ id: sessionId }, source) !== channelId) return false;
	if (sending && (gateway.isPaused(source, { cleanup: false }) ||
		(source !== anchor.channel_id && gateway.isPaused(anchor.channel_id, { cleanup: false })))) return false;
	if (chatAnchor(gateway, source) !== anchor.channel_id) return false;
	// A Bili DM can be configured to reply through a linked QQ account.
	if (source !== channelId && platformOf(channelId) === 'qq' &&
		!qqChatInScope(gateway.qqConfig(), gateway.masterQq?.(), channelId)) return false;
	// A disconnected OneBot adapter can only queue. Check the actual account
	// on reconnect, once the transport can send and knows its own identity.
	const matches = (id, expected) => !expected || channelAccount(gateway, id) === expected ||
		(platformOf(id) === 'qq' && gateway.channel?.connected === false);
	if (!matches(source, binding.account) || !matches(channelId, binding.destination)) return false;
	return proactive ? proactiveTargetAllowed(gateway, source) : ordinaryChatAllowed(gateway, source, members);
}

// Locally queued input must still belong to the same live route when the host
// claims it. Historical DSH messages and external bridges use their own proofs.
export function pendingChatAllowed(gateway, sessionId, message) {
	const id = message.source?.chatBindingId;
	if (id === undefined) return true;
	const binding = gateway.replies.pendingChat(sessionId, message);
	// Only admission can use the original group speakers. This never gives
	// a group the verified one-to-one conversation required for delivery.
	if (binding) return binding.bindingId === id && chatTargetActive(gateway, binding, binding.target, binding.members);
	// DSH can replay Bilibili history to the ordinary API. The original
	// single-use receipt and outbound reservation must never be reissued.
	const { kind, channelId } = message.source;
	if (kind !== SOURCE_BILI || !channelId?.startsWith('bili:')) return false;
	if ((message.source.chatEpoch ?? 0) !== sourceRevision(gateway, channelId)) return false;
	const row = activeSessionBinding(gateway, sessionId, id);
	return !!row && chatAnchor(gateway, channelId) === row.channel_id &&
		ordinaryChatAllowed(gateway, channelId) && !gateway.isPaused(channelId) && !gateway.isPaused(row.channel_id);
}

// Both arriving batches and proactive followups can wait for the same DSH
// agent. Pin the binding generation once, then re-read channel consent after
// every suspension. A restored row for the same generation remains valid.
export async function openChatTurn(gateway, chat, { anchor, allowed, proactive = false }) {
	const { channelId } = chat;
	const ready = (binding, agent) => !gateway.stopped && !gateway.isPaused(channelId) &&
		(anchor === channelId || !gateway.isPaused(anchor)) && allowed(binding, agent);
	if (!ready()) return;
	const agent = await gateway.ensureSession(chat);
	const binding = boundSession(gateway, agent.id);
	if (!binding || binding.channel_id !== anchor) return;
	const saved = bindingSnapshot(binding);
	const current = () => sameBinding(boundSession(gateway, agent.id), saved) && ready(binding, agent);
	if (!current()) return;
	if (proactive || agent.status !== 'running') await gateway.applyChatModelFor(agent, channelId);
	if (!current()) return;
	return { agent, binding, current };
}
