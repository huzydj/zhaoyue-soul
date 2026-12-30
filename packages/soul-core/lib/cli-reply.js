import { currentChatPerson } from './session-identity.js';
import { splitChannelId, sessionChannelOf, service } from './gateway-util.js';
import { boundSession, activeOwnerBinding } from './session-binding.js';
import { SOURCE_CODEX_RESULT, OWNER_WEB_CHANNEL_ID } from './gateway-constants.js';
import { qqReplyOrigin, sameQqReplyOrigin } from './qq-reply-origin.js';

/** CLI 结果只回发起任务的原绑定。false 等待恢复，stale 终止旧任务的回传。 */
export async function deliverCodexResult(gateway, job, text) {
	const { sessionId, bindingId, channelId } = job ?? {};
	if (!sessionId || !Number.isSafeInteger(bindingId) || typeof channelId !== 'string') return 'stale';
	const local = channelId === '' || channelId === OWNER_WEB_CHANNEL_ID;
	const [kind, id] = splitChannelId(channelId);
	const chat = { channelId, chatType: 'private', targetId: id, title: '' };
	const qqOrigin = job.qqOrigin ?? qqReplyOrigin(gateway, channelId);
	const binding = { kind: 'cli-reply', sessionId, bindingId, ...(qqOrigin && { qqOrigin }),
		...(kind === 'bili' ? { biliChannel: channelId } : {}) };
	const available = (agent) => {
		if (gateway.stopped) return false;
		const row = activeOwnerBinding(gateway, sessionId, bindingId);
		if (!row || (agent && agent.id !== sessionId) || !sameQqReplyOrigin(gateway, channelId, qqOrigin)) return 'stale';
		if (local) {
			if (channelId && channelId !== row.channel_id) return 'stale';
		} else {
			if (!['private', 'bili'].includes(kind) || !gateway.isMasterChannel(channelId) ||
				gateway.sessionOwnerChat(chat).channelId !== row.channel_id) return 'stale';
			if ((kind === 'private' && !gateway.channel?.connected) ||
				!gateway.canDeliverBoundReply(binding, gateway.replyChannelFor({ id: sessionId }, channelId))) return false;
		}
		return !gateway.isPaused(row.channel_id) && !gateway.hasActiveReply(sessionId);
	};
	const initial = available();
	if (initial !== true) return initial;
	const agent = local
		? (await service(gateway.ctx, 'sessionController')?.resolveAgent?.(sessionId))?.agent
		: await gateway.ensureSession(chat);
	if (!agent) return false;
	const opened = available(agent);
	if (opened !== true) return opened;
	let undo, release;
	const messageId = `codex-${job.id}`;
	if (!local) {
		await gateway.applyChatModelFor(agent, channelId);
		const ready = available(agent);
		if (ready !== true) return ready;
		const person = currentChatPerson(gateway, channelId);
		undo = gateway.soul.beginTurn(agent.id, {
			channel: sessionChannelOf(channelId),
			channelId,
			replyChannel: gateway.replyChannelFor(agent, channelId),
			speakers: person !== null ? [{ person, userId: id, displayName: person.display_name, text }] : [],
			workspacePath: boundSession(gateway, agent.id)?.workspace_path ?? gateway.workspacePath()
		});
		release = gateway.replies.reserve(agent.id, messageId, channelId, { replyBinding: binding });
	}
	try {
		await agent.followup({
			id: messageId,
			role: 'user',
			content: [{ type: 'text', text }],
			source: { kind: SOURCE_CODEX_RESULT, channelId: local ? '' : channelId, jobId: String(job.id ?? '') }
		});
	} catch (error) {
		release?.();
		undo?.();
		throw error;
	}
	return true;
}
