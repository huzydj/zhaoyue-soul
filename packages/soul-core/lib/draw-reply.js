import { SOURCE_PROACTIVE } from './gateway-constants.js';
import { currentChatPerson } from './session-identity.js';
import { boundSession } from './session-binding.js';
import { issueDrawReply } from './video-reply.js';

export function captureDrawTurn(gateway, exec) {
	const st = gateway.replies.get(exec.agent?.id);
	const route = gateway.currentTurnRoute(exec);
	if (!route?.channelId.startsWith('private:')) return st?.qqInput ? false : undefined;
	const chat = st?.chatBinding;
	const valid = () => st?.fromUs && st.qqInput && !st.foreignMixed && !st.mixedInputs &&
		!st.recalled && !st.shortInput?.recalled && !st.proactive && st.chatBinding === chat;
	if (!valid() || !exec.callId || !exec.agent?.session || !st.inputIds?.size || !Number.isSafeInteger(st.reminderClaim?.turn) ||
		!route.qqOrigin || chat?.kind !== 'chat-reply' || !chat.owner || chat.proactive || chat.source !== route.channelId ||
		chat.target !== chat.source || chat.sessionId !== route.sessionId || chat.bindingId !== route.bindingId ||
		chat.account !== route.qqOrigin.account || (chat.epoch ?? 0) !== route.qqOrigin.epoch ||
		!gateway.canDeliverBoundReply(chat, chat.target)) return false;
	return { session: exec.agent.session, turn: st.reminderClaim.turn, callId: exec.callId,
		binding: { ...chat }, inputIds: [...st.inputIds].map(String), valid };
}

// The callback owns a new, reply-only turn, never a steer. A nearby human
// message has priority until the exact followup is reserved.
export async function deliverDrawReply(gateway, batch, signal, commit, material) {
	const { binding, inputIds } = batch;
	const { sessionId, bindingId, source: channelId, account, epoch = 0 } = binding;
	const available = agent => !signal.aborted && !gateway.stopped && gateway.channel?.connected &&
		gateway.canDeliverBoundReply(binding, channelId) && !gateway.hasActiveReply(sessionId) &&
		!gateway.inbound.busy(channelId) && !gateway.delivery.isSending(channelId) && !gateway.outbox.hasQueued(channelId) &&
		(!agent || (agent.id === sessionId && agent.status !== 'running' && !agent.inbox?.hasPending));
	if (!available()) return 'busy';
	const userId = gateway.masterQq();
	const agent = await gateway.ensureSession({ channelId, chatType: 'private', targetId: userId, title: '' });
	if (!agent || !available(agent)) return 'busy';
	const { content, images, albumImages, review } = await material();
	if (!available(agent)) return 'busy';
	await gateway.applyChatModelFor(agent, channelId);
	if (!available(agent)) return 'busy';
	const person = currentChatPerson(gateway, channelId);
	if (!person || person.canonical_id !== 'master') return 'failed';
	const id = 'draw-' + batch.id + (batch.redrawn ? '-retry' : '');
	const message = { id, role: 'user', content, source: {
		kind: SOURCE_PROACTIVE, origin: 'character-draw', drawRequestId: id, channelId, chatBindingId: bindingId
	} };
	const revoke = issueDrawReply(gateway, {
		sessionId, bindingId, qqOrigin: { source: channelId, account, epoch }
	}, message);
	if (!revoke) return 'failed';
	const target = { ...binding, drawRequestId: id, drawInputIds: inputIds, drawImages: albumImages };
	const draw = { images, signal, review };
	const release = gateway.replies.reserve(sessionId, id, channelId, {
		chatBinding: target, replyBinding: target, input: { agent, ids: inputIds },
		prepare() {
			const st = gateway.replies.get(sessionId);
			st.draw = draw;
			gateway.soul.beginTurn(sessionId, {
				channel: 'qq-private', channelId, replyChannel: channelId, proactive: true, drawRequestId: id,
				speakers: [{ person, userId, displayName: person.display_name, text: '之前请求的绘图结果已返回' }],
				workspacePath: boundSession(gateway, sessionId)?.workspace_path || gateway.workspacePath()
			});
		}
	});
	const waiter = gateway.delivery.waitFor(id, {}, { sessionId, releaseUnclaimed: release });
	draw.pending = waiter.pending;
	const removeUnclaimed = () => agent.inbox?.remove?.(id);
	const abort = () => {
		if (gateway.replies.get(sessionId)?.draw === draw) gateway.replies.get(sessionId).recalled = true;
		// Revoking an in-flight send blocks retries but cannot undo a QQ receipt.
		if (!draw.attempted) waiter.cancel();
	};
	signal.addEventListener('abort', abort, { once: true });
	try {
		if (!commit()) return 'cancelled';
		// Stop waiting even if a busy host has not finished accepting the
		// followup. An expired waiter can never authorize a later send.
		const accepted = Promise.resolve(agent.followup(message)).then(() => {
			if (!waiter.pending() && !draw.receipt) removeUnclaimed();
			return waiter.promise;
		});
		const completed = await Promise.race([accepted, waiter.promise]);
		if (completed && !signal.aborted && !draw.attempted && draw.decision?.redo?.size)
			return { redo: draw.decision.redo, keep: draw.decision.keep };
		// Neither followup acceptance nor a successful turn is a QQ receipt.
		if (signal.aborted && (!draw.attempted || draw.receipt === 'failed')) return 'cancelled';
		return draw.receipt ?? 'unknown';
	} finally {
		review?.close?.();
		signal.removeEventListener('abort', abort);
		waiter.cancel();
		release();
		revoke();
		if (!draw.receipt) removeUnclaimed();
	}
}
