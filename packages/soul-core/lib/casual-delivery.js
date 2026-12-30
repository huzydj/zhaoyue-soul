import { fishSoulDir } from './storage/instance.js';
import { evaluateCasualDue } from './casual-proactive.js';
import { ownerActivity } from './owner-social.js';
import { deliveryFor } from './delivery-state.js';
import { activeOwnerBinding, matchesOwnerQq } from './session-binding.js';
import { PROACTIVE_TURN_TIMEOUT_MS } from './gateway-constants.js';

/** 白天随性冒泡前检查主人 QQ 通道是否空闲可用。 */
export function isCasualChannelBusy(gateway, channelId) {
	if (!gateway.masterQq() || channelId !== `private:${gateway.masterQq()}` || gateway.stopped) return true;
	if (!gateway.qqConfig().enabled || !gateway.channel?.connected || gateway.isPaused(channelId)) return true;
	if (gateway.inbound?.busy(channelId) || deliveryFor(gateway).isSending(channelId) || gateway.outbox?.hasQueued(channelId)) return true;
	const anchorId = gateway.ownerAnchorSession?.({ remember: false })?.session_id;
	if (anchorId && gateway.hasActiveReply(anchorId)) return true;
	return gateway.replies.busy(channelId, { includeQueued: true });
}

// Opening the agent and applying its model can both yield to new owner input.
export function casualReady(gateway, channelId, sessionId, bindingId, ownerAt) {
	return !isCasualChannelBusy(gateway, channelId) &&
		matchesOwnerQq(activeOwnerBinding(gateway, String(sessionId), bindingId), channelId, gateway.masterQq()) &&
		(!Number.isFinite(ownerAt) || ownerActivity(gateway.db) === ownerAt);
}

/** 校验一条正在进行中的白天随性冒泡凭据，仅允许受控主动冒泡在启用时走订阅路由。 */
export function verifiedCasualProactive(gateway, sessionId, casualId) {
	const entry = casualId && deliveryFor(gateway).casualEntry(String(casualId));
	if (!entry) return false;
	const c = gateway.getConfig().proactive?.casual;
	if (gateway.getConfig().proactive?.enabled === false || c?.enabled !== true || c?.useSubscription === false) return false;
	const masterChannel = `private:${gateway.masterQq()}`;
	if (!gateway.masterQq() || entry.channelId !== masterChannel || entry.sessionId !== String(sessionId)) return false;
	if (!matchesOwnerQq(activeOwnerBinding(gateway, entry.sessionId, entry.bindingId), masterChannel, gateway.masterQq())) return false;
	if (Date.now() - entry.startedAt >= PROACTIVE_TURN_TIMEOUT_MS) return false;
	if (Number.isFinite(entry.ownerAt) && ownerActivity(gateway.db) !== entry.ownerAt) return false;
	return gateway.qqConfig().enabled === true && !gateway.isPaused(masterChannel);
}

// The owner may speak, mute, change policy or receive a reminder during generation or typing.
export function canDeliverCasual(gateway, sessionId, requestId, channelId) {
	const entry = deliveryFor(gateway).casualEntry(requestId);
	if (!entry || entry.sessionId !== String(sessionId) ||
		entry.channelId !== channelId || channelId !== 'private:' + gateway.masterQq() ||
		!matchesOwnerQq(activeOwnerBinding(gateway, entry.sessionId, entry.bindingId), channelId, gateway.masterQq()) ||
		gateway.stopped || !gateway.qqConfig().enabled || gateway.isPaused(channelId) || !gateway.channel?.connected ||
		gateway.inbound?.busy(channelId) || gateway.outbox.hasQueued(channelId) ||
		Date.now() - entry.startedAt >= PROACTIVE_TURN_TIMEOUT_MS ||
		ownerActivity(gateway.db) !== entry.ownerAt) return false;
	return evaluateCasualDue({
		db: gateway.db, proactiveCfg: gateway.getConfig().proactive, channelId, requestId, homeDir: fishSoulDir()
	}).due;
}
