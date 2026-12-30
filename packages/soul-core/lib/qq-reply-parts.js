import { voiceFailReason } from './gateway-dm-voice.js';
import { moodVoice } from './gateway-behavior.js';
import { resolveImageFile, attachmentSegment } from './gateway-media.js';
import { splitMessageSegments } from './channels/vendor/qq-bridge.js';
import { normSentText, capParagraphs } from './behavior.js';
import { MAX_PARAGRAPHS } from './gateway-constants.js';

async function collectImages(gateway, { row, canSend }, { refs, attachments }) {
	const workspacePath = row.workspace_path;
	const images = [];
	for (const g of refs) {
		const seg = resolveImageFile(gateway, g.value, workspacePath);
		if (seg !== null) images.push(seg);
	}
	for (const block of attachments) {
		if (!canSend()) break;
		const seg = await attachmentSegment(gateway, block);
		if (seg !== null) images.push(seg);
	}
	return images;
}

export async function prepareQqParts(gateway, turn, reply) {
	const { st, row } = turn;
	const images = await collectImages(gateway, turn, reply);
	const { imageStatus } = reply;
	let items = reply.items;
	// 过程说明常比跨轮去重的最短字数还短，也要去掉本轮原样复述的那一段。
	if (st.progressSends && items.length > 0) {
		const progress = st.progressSends.filter((entry) => entry.channelId === row.channel_id);
		const results = await Promise.allSettled(progress.map((entry) => entry.send));
		const sent = new Set(progress.filter((_, i) => results[i].status === 'fulfilled').map((entry) => entry.norm));
		items = items.filter((item) => !sent.has(normSentText(item.text)));
	}
	// 跨条复读守卫：短时间内同一频道又要发一模一样的内容 → 直接拦掉
	if (items.length > 0) {
		const keptTexts = new Set(gateway.history.dropRepeats(row, items.map((x) => x.text)).map((t) => normSentText(t)));
		items = items.filter((item) => keptTexts.has(normSentText(item.text)));
	}
	if (st.qqDelivery && (reply.reduced || items.length < reply.items.length)) st.qqDelivery.reduced = true;
	if (imageStatus) items.unshift({ kind: 'text', text: imageStatus });
	const isGroup = row.channel_id.startsWith('group:');
	// QQ 群保留 5 段防刷屏上限；QQ 私聊不限制气泡条数，避免末尾空行段被强行糊成一坨。
	if (isGroup) {
		// A trailing voice needs its own message. Leave one slot for the images.
		const separateImage = images.length > 0 && items.at(-1)?.kind === 'voice';
		items = capParagraphs(items, MAX_PARAGRAPHS - (separateImage ? 1 : 0), {
			degradeVoice: (item) => item.text,
			mergeText: (text, pair) => ({ kind: 'text', text, held: pair.flatMap(item => item.held ?? []) })
		});
	}
	return { items, images, isGroup, imageOrigin: reply.imageOrigin };
}

async function voiceSegment(gateway, { st, row, signal }, profile, item) {
	const vCfg = gateway.voice?.getConfig?.();
	const speakMode = vCfg?.speak ?? 'mirror';
	const voiceReady = Boolean(gateway.voice?.readyFor?.('tts')) && speakMode !== 'never';
	const voiceAllowed = voiceReady && (speakMode === 'sometimes' ||
		(item.voiceRequested ?? (st.voiceIn === true || st.askedVoice === true)));
	const moodOk = moodVoice(gateway, profile);
	const bytes = item.text !== '' && voiceAllowed && moodOk && !signal?.aborted
		? await gateway.voice?.synthesize(item.script, { expressive: true, signal }) ?? null
		: null;
	if (bytes) return { type: 'record', data: { file: 'base64://' + bytes.toString('base64') } };
	if (signal?.aborted) return;
	const reason = !voiceAllowed
		? (speakMode === 'never' ? '已设为不发语音' : !gateway.voice?.readyFor?.('tts') ? voiceFailReason(gateway, item.text) : '本轮未触发语音回应条件')
		: !moodOk ? `${profile.mood || profile.tone || '心情'}，不想说话` : voiceFailReason(gateway, item.text);
	gateway.note('filtered', { channelId: row.channel_id, title: row.title, text: item.text, reason: `语音没发成（${reason}），改成打字` });
}

// Text, optional voice and held-answer fragments stay with their physical
// message. Image-only messages and empty text cannot shift later receipts.
export async function composeQqMessages(gateway, turn, profile, { items, images, isGroup, imageOrigin }) {
	const { st, canSend } = turn;
	const replyTo = isGroup ? st.replyTo ?? undefined : undefined;
	st.replyTo = null;
	const messages = [];
	for (const item of items) {
		if (!canSend()) return [];
		const text = String(item.text ?? '').trim();
		if (!text) continue;
		const voice = item.kind === 'voice' ? await voiceSegment(gateway, turn, profile, item) : null;
		// Private chats must never interpret a literal mention as a group command.
		const segs = voice ? [voice] : isGroup ? splitMessageSegments(text) : [{ type: 'text', data: { text } }];
		messages.push({ segs, text, voiced: Boolean(voice), held: item.held, origin: item.origin });
	}
	if (images.length) {
		const last = messages.at(-1);
		if (last && !last.voiced) last.segs.push(...images);
		else messages.push({ segs: images, voiced: false, origin: imageOrigin });
	}
	if (replyTo && messages.length && !messages[0].voiced) {
		messages[0].segs.unshift({ type: 'reply', data: { id: String(replyTo) } });
	}
	return messages;
}
