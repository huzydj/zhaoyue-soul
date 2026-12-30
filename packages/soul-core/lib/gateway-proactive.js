import { randomUUID } from 'node:crypto';
import { currentChatPerson } from './session-identity.js';
import { sanitizeUserText } from './channels/onebot.js';
import { splitChannelId, sessionChannelOf, service } from './gateway-util.js';
import { pollRoutineDelivery } from './routine-delivery.js';
import { deliveryFor } from './delivery-state.js';
import { observedVideo, ownerActivity } from './owner-social.js';
import { proactiveTargetAllowed, queueLifeDelivery } from './life-delivery.js';
import { chatAnchor, channelAccount, chatReplyBinding, openChatTurn } from './chat-route.js';
import { casualReady, isCasualChannelBusy } from './casual-delivery.js';
import { SOURCE_PROACTIVE } from './gateway-constants.js';

export { deliverCodexResult } from './cli-reply.js';
export { isCasualChannelBusy, verifiedCasualProactive } from './casual-delivery.js';

export function checkRoutineDue(gateway) {
	return pollRoutineDelivery(gateway, service(gateway.ctx, 'schedule'));
}

/**
 * 主动开口：往目标会话里递一条 fish-soul/proactive 触发消息，让会话里的模型带着上下文自己写，
 * 等这一轮结束、目标渠道确认投递后才返回结果（LifeEngine 据此记配额 / 重试待办）。
 *
 * 超时（模型 5 分钟没写完）会把 meta.timedOut 置 true 再返回 false：调用方要能分清
 * 「慢」和「发不出去」，这两种的重试策略不一样（#80）。
 */
export async function triggerProactive(gateway, channelId, reason, meta = {}) {
	const { origin = 'idle', pendingId } = meta;
	if (meta.origin === 'idle' && channelId === `private:${gateway.masterQq()}`) {
		meta.receipt = 'silent';
		return false;
	}
	const interrupted = () => {
		if (origin === 'casual') meta.receipt = 'interrupted';
		return false;
	};
	if (gateway.stopped || (origin === 'casual' && isCasualChannelBusy(gateway, channelId))) return interrupted();
	if (origin === 'share' && pendingId) {
		const row = gateway.db.prepare('SELECT share_url FROM pending WHERE id=?').get(pendingId);
		const video = row && observedVideo(gateway.db, row.share_url);
		if (!video) { meta.receipt = 'interrupted'; return false; }
		const text = `${video.body}\n${video.url}`;
		meta.receipt = queueLifeDelivery(gateway, pendingId, channelId, [{ type: 'text', data: { text } }], text);
		return meta.receipt === 'queued';
	}
	const [kind, id] = splitChannelId(channelId);
	const anchor = chatAnchor(gateway, channelId);
	const account = channelAccount(gateway, channelId);
	const chat = { channelId, chatType: kind === 'group' ? 'group' : 'private', targetId: id, title: '' };
	const opened = await openChatTurn(gateway, chat, {
		anchor, proactive: true,
		allowed(binding, agent) {
			if (!proactiveTargetAllowed(gateway, channelId) || chatAnchor(gateway, channelId) !== anchor ||
				channelAccount(gateway, channelId) !== account ||
				!(kind === 'bili' ? gateway.bili : gateway.channel)?.connected) return false;
			return !binding || origin !== 'casual' || casualReady(gateway, channelId, agent.id, binding.id, meta.ownerAt);
		}
	});
	if (!opened?.current()) return interrupted();
	const { agent, binding } = opened;
	const person = currentChatPerson(gateway, channelId);
	const chatBinding = chatReplyBinding(gateway, agent.id, { channelId, proactive: true });
	return followup({
		agent, bindingId: binding.id, chat, person, chatBinding,
		replyChannel: chatBinding?.target ?? gateway.replyChannelFor(agent, channelId),
		workspacePath: binding.workspace_path ?? gateway.workspacePath(),
		profile: gateway.moodOf(person),
		ownerAt: origin === 'casual' ? (Number.isFinite(meta.ownerAt) ? meta.ownerAt : ownerActivity(gateway.db)) : undefined,
		soul: gateway.soul, replies: gateway.replies, delivery: deliveryFor(gateway),
		note: detail => gateway.note('proactive', detail)
	}, reason, meta);
}

// Share the same reply reservation and receipt mechanism across destinations.
// From this point the delivery proof, not the gateway, identifies the recipient.
async function followup({
	agent, bindingId, chat, person, chatBinding, replyChannel, workspacePath, profile, ownerAt,
	soul, replies, delivery, note
}, reason, meta) {
	const { channelId, targetId: id } = chat;
	const { origin = 'idle', pendingId } = meta;
	const msgId = randomUUID();
	const displayReason = origin === 'casual' ? String(meta.reasonSummary || '白天随性冒泡') : String(reason);
	const undo = soul.beginTurn(agent.id, {
		channel: sessionChannelOf(channelId),
		channelId,
		replyChannel,
		speakers: person !== null ? [{ person, userId: id, displayName: person.display_name, text: displayReason }] : [],
		proactive: true,
		...(origin === 'casual' ? { casualProactiveId: msgId } : {}),
		workspacePath
	});
	note({ channelId, reason: sanitizeUserText(displayReason).slice(0, 60) });
	const casual = origin === 'casual' ? {
		sessionId: String(agent.id), bindingId, channelId,
		ownerAt,
		startedAt: Date.now()
	} : undefined;
	const release = replies.reserve(agent.id, msgId, channelId, { profile, chatBinding });
	const waiter = delivery.waitFor(msgId, meta, {
		casual, sessionId: agent.id, releaseUnclaimed: () => { release(); undo?.(); }
	});
	try {
		const promptBody = origin === 'casual' && typeof meta.promptText === 'string' && meta.promptText.trim() !== ''
			? meta.promptText
			: `【主动开口】${soul.nowLabel()}，你想主动找${chat.chatType === 'group' ? '群里的大家' : '对方'}说话。` +
				`理由：${sanitizeUserText(reason)}。直接写要发出去的那条消息，像平时聊天一样自然，` +
				'别提"系统""提醒任务""主动开口"这些字眼。';
		const accepted = agent.followup({
			id: msgId,
			role: 'user',
			content: [{ type: 'text', text: promptBody }],
			source: { kind: SOURCE_PROACTIVE, channelId, reason: displayReason, origin, chatBindingId: bindingId,
				...(pendingId != null ? { pendingId } : {}), ...(origin === 'casual' ? { casualId: msgId } : {}) }
		});
		// Some hosts wait for the turn to finish before acknowledging followup.
		// Cancellation and the receipt deadline still release the caller.
		return await Promise.race([waiter.promise, Promise.resolve(accepted).then(() => waiter.promise)]);
	} catch (error) {
		waiter.cancel();
		throw error;
	}
}
