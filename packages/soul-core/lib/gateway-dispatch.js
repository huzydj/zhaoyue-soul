// Pin the source and session generation while the gateway opens an agent and
// resolves media. The batch assembler and DSH handoff receive only their inputs.
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { platformOf } from './gateway-util.js';
import { chatReplyBinding, inboundRoute, openChatTurn } from './chat-route.js';
import { documentBudget } from './qq-documents.js';
import { readAttachments } from './qq-inbound-files.js';
import { admitQqPrivateImages } from './qq-inbound-images.js';
import { groupInboxFor } from './qq-group-inbox.js';
import { typing } from './qq-interactions.js';
import { pendingQqStep } from './qq-batch.js';
import { recordSessionInbound } from './storage/sessions.js';
import { batchSpeakers, batchContent, deliverBatch } from './inbound-dispatch.js';

function mediaFor(gateway, chat, items, sessionId, payloadId, current) {
	const qq = platformOf(chat.channelId) === 'qq';
	return {
		current,
		budget: qq ? documentBudget(gateway, items, sessionId) : null,
		quoteOf: id => gateway.quoteOf(id, chat),
		readQuoted: (document, budget) => readAttachments(gateway, document, { quoted: true, authorized: current, budget }),
		videos: () => gateway.videoNotes(items, { sessionId, payloadId }, current),
		admitImages(lines, projected, { imageCount, quoteLines, quotedImages, videoNotes, pureSticker }) {
			if (qq && chat.chatType === 'private' && imageCount > 0) {
				return admitQqPrivateImages(gateway, lines, projected, sessionId, {
					quoteLines, quotedImages, videoNotes, pureSticker, authorized: current
				});
			}
			return gateway.admitImages(lines.join('\n'), projected, sessionId, { quotedImages, authorized: current });
		}
	};
}

export async function dispatch(gateway, channelId, items, timing, batch) {
	if (!items.length || batch?.revoked || gateway.stopped) return;
	const first = items[0].m;
	const { inbound, replies, soul, db } = gateway;
	const window = inbound.quick;
	const quick = window?.channelId === channelId && window.messageId === first.messageId ? window : undefined;
	const platform = platformOf(channelId);
	const isBili = platform === 'bili';
	const route = batch?.route ?? inboundRoute(gateway, channelId);
	// userId 一起带上：B站 是 UID、抖音 是 `uid:<id>`（会话名会被改，认人靠它，见 personKeyOf）
	const chat = { channelId, chatType: first.chatType, targetId: first.targetId, title: first.chatType === 'private' ? first.nickname : '', userId: first.userId };
	const opened = await openChatTurn(gateway, chat, {
		anchor: route.anchor, allowed: () => !batch?.revoked && !quick?.recalled && route.current(items)
	});
	if (!opened?.current()) return;
	const { agent, binding, current } = opened;
	if (platform === 'qq') typing(gateway, first);
	const speakers = batchSpeakers(items);
	await gateway.judgeTurn(channelId, speakers);
	if (!current()) return;
	const payloadId = randomUUID();
	const media = await batchContent(chat, items, mediaFor(gateway, chat, items, agent.id, payloadId, current));
	if (!media || !current()) return;
	const last = items.at(-1).m;
	// A later text must not pass a slower media batch or acknowledge it on Bili.
	if (batch?.done && (!await inbound.waitForEarlier(batch) || !current())) return;
	if (platform === 'qq') {
		const pending = pendingQqStep(gateway, agent, channelId);
		if (pending && (!await pending || !current())) return;
		if (quick) quick.payloadId = payloadId;
		inbound.embedding?.dispatch(items, agent.id, payloadId, timing);
	}
	const chatBinding = chatReplyBinding(gateway, agent.id, { channelId, speakers });
	const ownerBili = isBili && (chatBinding?.owner ?? gateway.isMasterChannel(channelId)) && items.every(({ m }) =>
		m.chatType === 'private' && m.channelId === channelId && m.targetId === m.userId &&
		channelId === 'bili:' + m.userId && /^[1-9]\d*$/.test(m.userId) && /^\d+$/.test(m.messageId));
	const backlog = chat.chatType === 'group'
		? groupInboxFor(gateway).takeBacklog(channelId, new Set(items.map(({ m }) => m.messageId))) : [];
	const bili = isBili && gateway.bili;
	const account = bili?.client?.uid;
	const draft = batch?.biliDraft;
	// A later batch member may be source.messageId. Check the whole batch and
	// the route including the account, owner, session and binding generation.
	const resume = ownerBili && draft && isDeepStrictEqual(draft.binding, chatBinding) &&
		items.some(({ m }) => m.messageId === draft.incomingId);
	const batchData = {
		agent, chat, items, timing, speakers, media, payloadId, backlog, chatBinding,
		replyChannel: chatBinding?.target ?? gateway.replyChannelFor(agent, channelId),
		workspacePath: binding.workspace_path ?? gateway.workspacePath(),
		ownerQq: platform === 'qq' && channelId === 'private:' + gateway.masterQq(),
		biliReceipt: ownerBili ? { bindingId: binding.id, minutes: gateway.biliConfig().replyWindowMinutes,
			draft: resume ? draft : undefined } : undefined
	};
	recordSessionInbound(db, agent.id, binding.id);
	await deliverBatch(batchData, {
		inbound, replies,
		beginTurn: turn => soul.beginTurn(agent.id, turn),
		profileFor: person => gateway.moodOf(person),
		onSteer: () => gateway.note('steer', { channelId, reason: '思考中收到新补充，已合并进本轮' })
	});
	// A handoff may finish after the account or client has been replaced.
	if (bili && !gateway.stopped && gateway.bili === bili && bili.client?.uid === account)
		void bili.ack(first.targetId, last.messageId);
	return true;
}
