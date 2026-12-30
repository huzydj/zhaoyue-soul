import { partialBiliHistory, partialQqHistory } from './delivery-history.js';
import { deliveryFor } from './delivery-state.js';
import { boundSession, activeOwnerBinding, matchesOwnerQq } from './session-binding.js';
import { platformOf } from './gateway-util.js';
import { chatTargetActive, chatReplyBinding } from './chat-route.js';
import { sameQqReplyOrigin } from './qq-reply-origin.js';
import { trackBiliInterruption } from './reply-continuation.js';

/** 把一轮的最终回复发回 QQ：按空行拆成几条连发，图片跟在最后。 */
export async function sendReply(gateway, sessionId, st) {
	const bound = boundSession(gateway, sessionId);
	if (bound === undefined) return false;
	const source = st.channelId || bound.channel_id;
	const target = gateway.replyChannelFor({ id: sessionId }, source);
	if (platformOf(target) === 'hub') return false;
	const row = target === bound.channel_id ? bound : { ...bound, channel: platformOf(target), channel_id: target };
	const turnPlatform = platformOf(source);
	const platform = platformOf(row.channel_id);
	// 抖音回合绝不能借 QQ 通道泄露输出（含 replyTarget='qq' 或旧 QQ 共享会话重放抖音回合）；
	// 仅允许独立抖音会话且已核验单聊会话 ID 的出站通过。
	if (turnPlatform === 'douyin') {
		if (platform !== 'douyin' || platformOf(bound.channel_id) !== 'douyin') return false;
		if (!/^0:1:\d+:\d+$/.test(String(st?.convId ?? '').trim())) return false;
	}
	if (gateway.stopped) return false;
	if (!st.replyBinding) st.chatBinding ??= chatReplyBinding(gateway, sessionId, st);
	let onInput, pendingDelivery, biliHistory;
	if (source === target && platform === 'qq' && st.qqInput) {
		const history = partialQqHistory(gateway, sessionId, st);
		onInput = gateway.inbound?.continuation?.track({
			sessionId, owner: gateway.masterQq(), row: bound, st, onPartial: history?.onPartial,
		});
		if (onInput) pendingDelivery = history?.pendingDelivery;
	}
	if (source === target && platform === 'bili') {
		onInput = trackBiliInterruption(st);
		biliHistory = partialBiliHistory(gateway, sessionId, st);
		pendingDelivery = biliHistory?.pendingDelivery;
	}
	const send = deliveryFor(gateway).beginSend(row.channel_id, sessionId, { inputIds: st.inputIds, onInput, pendingDelivery });
	try {
		return await gateway.sendTurnReply(sessionId, st, row, send.signal);
	} finally {
		if (st.heldReceipt) st.heldReceipt.pending = false;
		// Keep the live view until the durable receipt has replaced it.
		try { (st.qqDelivery ?? biliHistory)?.settle(); }
		finally { send.finish(); }
	}
}

export function canDeliverBoundReply(gateway, binding, channelId) {
	if (gateway.stopped || !Number.isSafeInteger(binding?.bindingId)) return false;
	if (binding.kind === 'chat-reply') return chatTargetActive(gateway, binding, channelId);
	const { sessionId, bindingId, biliChannel } = binding;
	if (biliChannel) {
		if (gateway.biliSummaryBinding(sessionId, biliChannel)?.bindingId !== bindingId ||
			gateway.replyChannelFor({ id: sessionId }, biliChannel) !== channelId) return false;
		if (channelId === biliChannel) return true;
	}
	// A disconnected QQ client can still queue for a later retry. Recheck
	// the same session and generation on every send, including after restart.
	return channelId === 'private:' + gateway.masterQq() && gateway.qqConfig().enabled &&
		sameQqReplyOrigin(gateway, channelId, binding.qqOrigin) &&
		!gateway.isPaused(channelId, { cleanup: false }) &&
		matchesOwnerQq(activeOwnerBinding(gateway, sessionId, bindingId), channelId, gateway.masterQq());
}
