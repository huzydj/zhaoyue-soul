import { canDeliverCasual } from './casual-delivery.js';
import { deliveryFor } from './delivery-state.js';
import { platformOf } from './gateway-util.js';
import { prepareReply } from './reply-preparation.js';
import { sendDmReply } from './dm-reply.js';
import { sendQqReply } from './qq-reply.js';

export { sendReply, canDeliverBoundReply } from './reply-target.js';
export { sendProgressMessage } from './reply-progress.js';
export { onSessionEvent } from './reply-events.js';

export async function sendTurnReply(gateway, sessionId, st, row, signal) {
	if (st.foreignMixed || st.mixedInputs || st.recalled) return false;
	const binding = st.replyBinding ?? st.chatBinding;
	const current = () => !gateway.stopped &&
		(!st.lifePendingId || deliveryFor(gateway).hasWaiter(st.lifeRequestId)) &&
		(!binding || (sessionId === binding.sessionId && gateway.canDeliverBoundReply(binding, row.channel_id)));
	const canSend = () => !signal?.aborted &&
		(!st.draw || (!st.draw.signal.aborted && st.draw.pending())) && current();
	if (!canSend()) return false;
	const isCasual = Boolean(st.casualRequestId && !st.casualSuperseded);
	if (isCasual && !canDeliverCasual(gateway, sessionId, st.casualRequestId, row.channel_id)) {
		st.casualReceipt = 'interrupted';
		return false;
	}
	const turn = { sessionId, st, row, binding, signal, current, canSend, isCasual };
	const reply = await prepareReply(gateway, turn);
	if (!canSend()) return false;
	if (!reply) {
		if (isCasual) st.casualReceipt = 'silent';
		return true;
	}
	const platform = platformOf(row.channel_id);
	if (platform === 'bili' || platform === 'douyin') return sendDmReply(gateway, turn, reply, platform);
	if (platform === 'qq') return sendQqReply(gateway, turn, reply);
	return false;
}
