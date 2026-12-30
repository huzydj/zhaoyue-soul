import { SOURCE_QQ } from '@zhaoyue-soul/shared/channel-hints';
import { extractBlockPhase, supportsReplyPhase } from './reply-phase.js';
import { stripModelTags, stripVoiceControls } from './behavior.js';
import { parseCollect } from './stickers.js';
import { matchesOwnerQq } from './session-binding.js';

// Read phase metadata via provider adapters. Neither native replay content nor
// reasoning is a source of outbound text. An unknown version still strips
// recognizable commentary but never promotes a draft to final.
export function qqAnswer(message, fallback) {
	const source = message?.source;
	if (message?.role !== 'assistant' || !Array.isArray(message.content) || source?.kind !== 'model' ||
		(!source.replayState && !Array.isArray(source.replyPhases)) ||
		!supportsReplyPhase(source.provider, source)) return { text: fallback, final: false };
	const text = [];
	let final = true;
	for (const [i, block] of message.content.entries()) {
		if (block?.type === 'reasoning') continue;
		if (block?.type !== 'text' || typeof block.text !== 'string') { final = false; continue; }
		const { phase, trustedFinal } = extractBlockPhase(source, block, i, message.content.length);
		if (phase === 'commentary') continue;
		if (phase !== 'final_answer' || !trustedFinal) final = false;
		text.push(block.text);
	}
	return { text: text.join('\n').trim(), final: final && text.length > 0 };
}

// A correction or new constraint can invalidate a completed answer. Check every
// line of the batch before promising to send any earlier reply.
const revise = /说错|发错|打错|写错|记错|搞错|纠正|更正|不是|不对|算了|取消|撤[回销]|作废|收回|忽略|别(?:再|发|说|回|用|提|管|理|动|讲|弄|看|急)|不要|不用|不必|不想|不需要|不发|先别|先不|停一下|等一下|等下|等会|稍等|等等|才有空|没空|只能|改[成到为下口]|改一?下|换[个成一下]|重新|重来|先停|打住|暂缓|^\s*(?:停|别|不)[。！!，,\s]*$|\b(?:stop|cancel|ignore|instead|wait|never\s*mind|correction)\b/ium;

export function admittedOwner(claim, message, bound, owner) {
	const src = message?.source;
	// The pre-admission preview only has the anchor channel. Admission can
	// additionally reject an expired binding generation.
	const row = typeof bound === 'string' ? { channel_id: bound } : bound;
	const channelId = src?.channelId;
	return claim?.origin === 'qq' && claim.verified && claim.requestId && claim.requestId === message?.id &&
		message.role === 'user' && src?.kind === SOURCE_QQ && src.chatType === 'private' &&
		matchesOwnerQq(row, channelId, owner) && channelId === 'private:' + src.userId &&
		(typeof bound === 'string' || (row.status === 'active' && (claim.bindingId == null || claim.bindingId === row.id))) &&
		Array.isArray(src.speakers) && src.speakers.length > 0 && src.speakers.every(s => 'private:' + s?.userId === channelId);
}

export function plainAnswer(text) {
	return !!stripVoiceControls(text).trim() && !/!\[|【收尾】|\[(?:不回|沉默|skip|收藏表情|存表情|整轮重答|仅发前答|CQ:)|_stickers[/\\]|^_?贴纸[/／]|^\s*(?:\x60{3}|~{3})/im.test(text) &&
		!stripModelTags(text).changed;
}

function answerBody(text) {
	return parseCollect(text).text.replace(/!\[[^\]\r\n]*\]\([ \t]*_stickers[/\\][^()/\\\r\n]+\)/g, '').trim();
}

// Before asynchronous sticker lookup / attachment preparation there are no
// transport parts yet. Use the same verified prose as the same-turn hold.
export function pendingQqText(st, prefix) {
	const answers = prefix.map(part => part.text);
	const text = st.qqDraft?.phase === 'final' && answerBody(st.text);
	if (text && plainAnswer(text)) answers.push(text);
	return answers.flatMap(part => stripVoiceControls(part).split(/\n{2,}/));
}

export function replyChars(text) {
	return [...stripVoiceControls(text).trim()].length;
}

// OneBot supplies a placeholder even if attachment admission failed. Only
// gateway-media's frame sheet note may add text after an admitted sticker.
const sheetNote = /^（这是动图，共 \d+ 帧(?:，约 \d+\.\d 秒)?。上面那张是从左到右、从上到下按时间顺序抽的 \d+ 帧）$/;
export function stickerSupplement(message, claim) {
	const { source, content } = message;
	if (source?.pureSticker !== true || source.voiceIn || source.replyTo || source.askedVoice ||
		!Array.isArray(content) || content[0]?.type !== 'text' || typeof content[0].text !== 'string') return false;
	const marker = content[0].text;
	const placeholder = /【表情(?:图|：[^【】\r\n]+)?】/g;
	const placeholders = marker.match(placeholder);
	if (!placeholders || marker.replace(placeholder, '').trim()) return false;
	const lines = [marker];
	let images = 0;
	for (let i = 1; i < content.length; i++) {
		const block = content[i];
		if (block?.type === 'image' && typeof block.attachment?.attachmentId === 'string' && block.attachment.attachmentId) images++;
		else if (block?.type === 'text' && content[i - 1].type === 'image' && sheetNote.test(block.text)) lines.push(block.text);
		else return false;
	}
	return images <= placeholders.length && lines.join('\n') === claim?.text;
}

// Return false to rewrite, or the part to keep. An empty part preserves the
// existing queue (multiple claims or just a sticker between two supplements).
// Preview before context refresh must not mutate the queue.
export function holdForSupplement(st, message, owner, bound, outFilter, claim = st.reminderClaim) {
	if (!st.qqAdmitted || !admittedOwner(claim, message, bound, owner) ||
		st.qqAdmitted.turn !== claim.turn || st.qqAdmitted.requestId === claim.requestId ||
		!st.qqInput || !st.fromUs || st.foreignMixed || st.mixedInputs || st.recalled || st.proactive || st.desktopPet || st.channelId !== message.source.channelId ||
		st.lastStepSource !== 'chat' || st.priorReplies.length || st.images.length ||
		message.source.voiceIn || message.source.replyTo || !Array.isArray(message.content)) return false;
	if (message.source.pureSticker) {
		if (!stickerSupplement(message, claim)) return false;
	} else {
		// Keep verified final answers until the turn closes. An extra line can
		// be a follow-up that the model answers without repeating the first reply.
		// Existing installations may explicitly request a full rewrite on text.
		if (process.env.FISH_QQ_MERGE_TEXT === '1') return false;
		const [block] = message.content;
		const text = block?.text;
		if (message.content.length !== 1 || block?.type !== 'text' || typeof text !== 'string' || !text.trim() ||
			text !== claim.text || /【(?:引用|图片|表情|视频|文件|语音)|^\s*\//m.test(text) ||
			revise.test(text.normalize('NFKC').replace(/[ \t]+/g, ' ').replace(/([是对要用想])不\1/g, '$1'))) return false;
	}
	if (st.text && st.qqDraft?.phase !== 'final') return false;
	const held = st.qqDraft?.held?.kind === 'final' ? st.qqDraft.held.parts : [];
	// Only the last step may collect or send a sticker. Never re-run these
	// actions against a different inbound image if another steer arrives.
	const text = answerBody(st.text);
	if (!text) return held.length ? { text: '' } : false;
	if (!plainAnswer(text) || held.length >= 4) return false;
	const size = held.reduce((n, item) => n + replyChars(item.text), replyChars(text));
	if (size >= (outFilter.enabled ? outFilter.maxChars : 4096)) return false;
	return { text, voiceRequested: st.askedVoice || st.voiceIn };
}

// Only confirmed physical sends may appear outside the collapsed DSH process.
// The lookup key is the last inbound payload UUID, never the user's QQ number.
export class HeldReceipts {
	#entries = new Map();

	begin(id, sessionId, row, channelId = row.channel_id) {
		if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(id)) return;
		const entry = { sessionId, channelId, anchor: row.channel_id, bindingId: row.id, pending: true, parts: [] };
		if (this.#entries.has(id)) this.#forget(id);
		this.#entries.set(id, entry);
		entry.timer = setTimeout(() => this.#forget(id), 6 * 3600_000);
		entry.timer.unref();
		if (this.#entries.size > 48) this.#forget(this.#entries.keys().next().value);
		return entry;
	}

	read(id, owner, currentSession) {
		const entry = this.#entries.get(id);
		const current = entry && currentSession(entry.sessionId);
		if (current?.status !== 'active' || current.id !== entry.bindingId || current.channel_id !== entry.anchor ||
			current.session_id !== entry.sessionId || !matchesOwnerQq(current, entry.channelId, owner))
			return { pending: false, parts: [] };
		return { pending: entry.pending, parts: entry.parts };
	}

	#forget(id) {
		clearTimeout(this.#entries.get(id)?.timer);
		this.#entries.delete(id);
	}

	forgetSession(sessionId) {
		for (const [id, entry] of this.#entries) if (entry.sessionId === sessionId) this.#forget(id);
	}

	clear() { for (const id of this.#entries.keys()) this.#forget(id); }
}
