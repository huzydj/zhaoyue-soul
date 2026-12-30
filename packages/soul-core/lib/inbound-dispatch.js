// A single batch can include several speakers. Assemble the content before
// publishing any speaker/receipt state to the shared DSH agent.
import { sanitizeName } from './channels/onebot.js';
import { askedForVoice } from './voice.js';
import { platformOf, sessionChannelOf } from './gateway-util.js';
import { modelMessage } from './qq-documents.js';
import { groupLine } from './qq-group-inbox.js';
import { SOURCE_QQ, SOURCE_BILI, SOURCE_DOUYIN } from './gateway-constants.js';

export function batchSpeakers(items) {
	// 说话人：按人合并本批文字，保留"最后开口"的顺序
	const byUser = new Map();
	for (const { m, person } of items) {
		const prev = byUser.get(m.userId);
		byUser.delete(m.userId);
		byUser.set(m.userId, {
			person, userId: m.userId,
			displayName: sanitizeName(m.nickname || person?.display_name || m.userId, m.userId),
			text: [prev?.text, m.text].filter(Boolean).join('\n')
		});
	}
	return [...byUser.values()];
}

// No access to the host, credential-bearing channel objects or database here.
// Each media operation is scoped to this batch and its current authorization.
export async function batchContent(chat, items, { budget, quoteOf, readQuoted, videos, admitImages, current }) {
	const platform = platformOf(chat.channelId);
	const stickerCollectible = items.some(({ m }) =>
		(m.images ?? []).some((img) => img?.sticker === true) || /【表情图】/.test(m.text)
	);
	const explicitSticker = stickerCollectible || items.some(({ m }) => /【表情(?:：[^】]*)?】/.test(m.text));
	const plainWithoutMedia = items.map(({ m }) => String(m.text ?? '')
		.replace(/【(?:表情(?:图|：[^】]*)?|图片)】|\s/g, '')).join('');
	const shortText = [...plainWithoutMedia].length <= 8;
	const lines = [];
	const quoteLines = [];
	const quotedImages = [];
	const projected = [];
	for (const item of items) {
		const { m } = item;
		const quote = platform === 'qq' ? await quoteOf(m.replyId) : { line: '', images: [] };
		if (!current()) return;
		if (quote.document) {
			// get_msg can describe the bot's own message. Use the verified
			// conversation for media requests, never an embedded sender.
			Object.assign(quote.document, { channelId: m.channelId, userId: m.userId, chatType: m.chatType });
			await readQuoted(quote.document, m.documentBudget);
			if (!current()) return;
		}
		const view = budget ? modelMessage(m, quote, budget) : m;
		projected.push({ ...item, m: view });
		quoteLines.push(quote.line);
		const group = chat.chatType === 'group';
		const text = group && budget && view.imageText ? view.imageText : view.promptText ?? m.text;
		const body = quote.line + (text || '（空消息）');
		if (!group) lines.push(body);
		else if (view.promptText !== undefined) lines.push(groupLine(m.nickname, m.userId, quote.line) + text);
		else lines.push(groupLine(m.nickname, m.userId, body));
		for (const img of quote.images) quotedImages.push({ img, m, quoteId: String(m.replyId ?? ''), quoted: true });
	}
	const imageCount = projected.reduce((n, { m }) => n + (m.images?.length ?? 0), 0);
	const mixedPhotos = platform === 'qq' && explicitSticker && (quotedImages.length > 0 ||
		items.some(({ m }) => /【图片】/.test(m.text) || m.images?.some(img => !img.sticker)));
	const pureSticker = !items.some(({ m }) => m.documentParts) && platform === 'qq' && explicitSticker && !mixedPhotos && !plainWithoutMedia &&
		items.every(({ m }) => !m.replyId && !m.voice && m.images?.length && m.images.every(img => img.sticker === true));
	if (!current()) return;
	const videoNotes = await videos();
	if (!current()) return;
	const admitted = await admitImages([...lines, ...videoNotes], projected, {
		imageCount, quoteLines, quotedImages, videoNotes, pureSticker
	});
	if (!admitted || !current()) return;
	const { content, shortAnimation, notice } = admitted;
	const softSticker = platform === 'qq' && shortAnimation && shortText && imageCount === 1 && !quotedImages.length;
	return {
		content, pureSticker, notice,
		stickers: {
			stickerIn: explicitSticker || softSticker,
			mixedPhotos,
			stickerOnly: explicitSticker ? !mixedPhotos && shortText && !/[?？]/.test(plainWithoutMedia)
				: softSticker && plainWithoutMedia === '',
			stickerCollectible
		}
	};
}

function batchPayload(chat, items, speakers, interject, payloadId, { content, pureSticker, notice }) {
	const { channelId } = chat;
	const platform = platformOf(channelId);
	const last = items.at(-1).m;
	const inboxIds = items.map(x => x.m.inboxId).filter(Boolean);
	const mentionItem = [...items].reverse().find(({ m }) => m.mentioned)?.m ?? last;
	// 插话不引用（像自然接话）；戳一戳没有真的消息可引用。replyTo 跟着这条 followup 消息的 source 走，不存共享 Map——并发 dispatch 各带各的，不会张冠李戴
	const replyTo = chat.chatType === 'group' && !interject && !String(mentionItem.messageId).startsWith('poke-') ? mentionItem.messageId : null;
	return {
		id: payloadId,
		role: 'user',
		content,
		source: {
			kind: platform === 'bili' ? SOURCE_BILI : platform === 'douyin' ? SOURCE_DOUYIN : SOURCE_QQ,
			channelId,
			chatType: chat.chatType,
			...(chat.chatType === 'group' ? { groupId: chat.targetId } : {}),
			userId: last.userId,
			messageId: last.messageId,
			mentioned: items.some(({ m }) => m.mentioned),
			voiceIn: items.some(({ m }) => m.voice === true),
			askedVoice: askedForVoice(speakers),
			...(pureSticker ? { pureSticker: true } : {}),
			...(notice?.failed || notice?.retained ? { qqImageNotice: notice } : {}),
			speakers: speakers.map((s) => ({ userId: s.userId, nickname: s.displayName })),
			batch: items.length,
			...(platform === 'qq' && items.some(({ m }) => m.documentParts || m.replyId) ? {
				qqDocumentSummary: items.map(({ m }) => m.text).join('\n'),
				qqDirectText: items.map(({ m }) => m.directText ?? '').join('\n')
			} : {}),
			...(inboxIds.length ? { inboxIds } : {}),
			// 抖音目标会话 ID 与展示名：跟着这一轮的 source 走，会话按身份隔离、出站按展示名找会话+convId 核验。
			...(platform === 'douyin' && last.convId ? { convId: String(last.convId) } : {}),
			...(platform === 'douyin' && (last.peerName || last.nickname) ? { peerName: String(last.peerName || last.nickname) } : {}),
			replyTo
		}
	};
}

// Publish the exact DSH message and stage its speaker/receipt proof together.
// Speaker state becomes visible only when ReplyTurns activates the message.
export async function deliverBatch({
	agent, chat, items, timing, speakers, media, payloadId, replyChannel, workspacePath, backlog,
	chatBinding, ownerQq, biliReceipt
}, { inbound, replies, beginTurn, profileFor, onSteer }) {
	const { channelId } = chat;
	const platform = platformOf(channelId);
	const last = items.at(-1).m;
	// 只有插话（没有一条是点名 / 接着听的）才算"她自己想说"
	const interject = chat.chatType === 'group' && items.every((x) => x.interject === true);
	const payload = batchPayload(chat, items, speakers, interject, payloadId, media);
	const turn = {
		channel: sessionChannelOf(channelId),
		channelId,
		replyChannel,
		speakers, recallInboundId: String(last.messageId),
		recallPayloadId: platform === 'qq' || biliReceipt ? payloadId : undefined,
		routineReceivedAt: platform === 'qq' && !items.some(({ m }) => m.replyId) ? last.timeMs : undefined,
		backlog,
		interject,
		voiceIn: items.some(({ m }) => m.voice === true),
		...media.stickers,
		workspacePath
	};
	const activeTurn = replies.get(agent.id);
	// A later QQ supplement must not jump ahead of a queued Bili or Web turn.
	const canSteer = typeof agent.steer === 'function' && agent.status === 'running' && !agent.inbox?.nextTurn?.length &&
		activeTurn?.fromUs === true && !activeTurn.desktopPet && !activeTurn.proactive && !activeTurn.recalled && !activeTurn.foreignMixed && activeTurn.channelId === channelId &&
		(platform !== 'douyin' || activeTurn.convId === String(last.convId ?? ''));
	// All fallible setup belongs to the same rollback as followup/steer.
	let release, revokeBili;
	try {
		if (chatBinding) payload.source.chatBindingId = chatBinding.bindingId;
		if (chatBinding?.epoch) payload.source.chatEpoch = chatBinding.epoch;
		if (biliReceipt) revokeBili = inbound.reserveBili(agent, payload, biliReceipt.bindingId, biliReceipt.minutes, biliReceipt.draft);
		if (ownerQq) {
			inbound.payload = items.every(i => !i.backfill && Number.isFinite(i.received))
				? { id: payload.id, session: agent.id, until: Date.now() + 20_000 } : undefined;
		}
		timing?.open(payload.id);
		release = replies.reserve(agent.id, payload.id, channelId, {
			chatBinding, prepare: () => beginTurn(turn),
			...(platform === 'qq' ? { input: { agent, ids: items.map(({ m }) => m.messageId) } } : {}),
			profile: profileFor(turn.speakers.at(-1)?.person), interject: turn.interject
		});
		if (canSteer) {
			await agent.steer(payload);
			onSteer();
		} else {
			await agent.followup(payload);
		}
	} catch (error) {
		release?.();
		if (inbound.payload?.id === payload.id) inbound.payload = undefined;
		revokeBili?.();
		throw error;
	}
}
