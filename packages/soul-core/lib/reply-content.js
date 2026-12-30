// Prepare visible content before either transport interprets stickers,
// speech or control lines. No channel client, database or session mutation.
import { stripModelTags, stripSelfName, splitVoiceBlocks, stripVoiceControls, dedupeParagraphs, normSentText } from './behavior.js';
import { SILENT_RE, VOICE_RE } from './gateway-constants.js';
import { parseClosing } from './gateway-util.js';
import { parseCollect } from './stickers.js';
import { voiceScript } from './voice.js';
import { replyChars } from './qq-reply-gate.js';

export function mergeReplySteps(state) {
	const steps = [...(state.priorReplies ?? []), state];
	const images = steps.flatMap(step => step.images ?? []).slice(0, 10);
	// A hidden block can span several model messages. Preserve boundaries for
	// per-step silence after filtering. Input cannot supply the separator.
	const joined = steps.map(step => String(step.text ?? '').replaceAll('\0', '')).join('\n\0\n');
	const filtered = stripModelTags(joined);
	const parts = [];
	const collected = [];
	let closing = false;
	let silent = false;
	for (const step of filtered.text.split('\0')) {
		const parsed = parseCollect(step);
		collected.push(...parsed.items);
		const visible = parseClosing(parsed.text);
		closing ||= visible.closing;
		const text = visible.text.trim();
		if (SILENT_RE.test(text)) silent = true;
		else if (text) parts.push(text);
	}
	return { text: parts.join('\n\n'), images, collected: collected.slice(0, 2), closing, silent, filtered: filtered.changed };
}

const exact = text => text.trim().replace(/[。！!？?]+$/, '');

// Text and requested speech share one character budget. A held answer
// belongs to an earlier user message and must leave room for the new one.
export function formatReply(text, { names, prefix, maxOutChars, cleanText, origin }) {
	let omitted = false;
	const wholeNoName = stripSelfName(text, names);
	// Reserve space for the latest visible answer, excluding sticker paths and
	// collection controls. A long filename must not evict a completed voice.
	let remaining = maxOutChars - replyChars(wholeNoName);
	// Keep the original request prefix for cosmetic formatting. Dropped or
	// truncated prose, however, cannot be considered delivered in full.
	let reduced = remaining < 0;
	const markReduced = () => { reduced = true; };
	const carry = [];
	for (const part of prefix) {
		const length = replyChars(part.text);
		if (length > remaining) {
			omitted = true;
			break;
		}
		carry.push(part);
		remaining -= length;
	}
	// 在原始行边界（且按 CommonMark 规则跳过围栏代码块）识别真实 [语音] 块与普通文字块，防止代码块示例或句中提及被后续格式化激活成语音。
	const rawBlocks = carry.flatMap(part => splitVoiceBlocks(stripSelfName(part.text, names))
		.map(block => ({ ...block, earlier: part }))).concat(splitVoiceBlocks(wholeNoName));
	const structuredItems = [];
	const seenNorms = [];
	const seenVoiceExact = new Map();
	// A different number, date or polarity in another answer is meaningful.
	// Only compare exact utterances across steps. Keep normal intra-step filtering.
	const earlier = new Set();
	let step = rawBlocks[0]?.earlier;
	const append = item => {
		const seq = step ? step.origin : origin;
		if (seq !== undefined) item.origin = seq;
		structuredItems.push(item);
	};
	const visibleAgain = new Set();
	const duplicate = text => {
		const key = exact(text);
		if (earlier.has(key)) {
			if (!step) visibleAgain.add(key);
		} else if (!dedupeParagraphs([...seenNorms, text].join('\n\n')).dropped) return false;
		reduced = true;
		return true;
	};
	let usedChars = 0;
	for (const blk of rawBlocks) {
		if (usedChars >= maxOutChars) { reduced = true; break; }
		if (blk.earlier !== step) {
			for (const text of seenNorms) earlier.add(exact(text));
			seenNorms.length = 0;
			step = blk.earlier;
		}
		if (blk.kind === 'voice') {
			const script = blk.raw.replace(VOICE_RE, '').trim();
			let plain = stripVoiceControls(voiceScript(script).text);
			if (plain === '') continue;
			const plainChars = [...plain];
			const voiceKey = normSentText(plain);
			// 精确同句语音（含 2 字短语如「晚安。」）去重，防重复合成扣两次配额
			if (duplicate(plain)) continue;
			if (voiceKey !== '' && seenVoiceExact.has(voiceKey)) {
				reduced = true;
				if (!step) visibleAgain.add(seenVoiceExact.get(voiceKey));
				continue;
			}
			const room = maxOutChars - usedChars;
			if (plainChars.length > room) {
				reduced = true;
				if (structuredItems.length > 0) break;
				// 首段即超 outFilter.maxChars：截断并降级为普通文字，避免绕过全局字数上限
				plain = plainChars.slice(0, Math.max(1, room - 1)).join('').replace(/[，,、；;：:]?$/, '') + '…';
				seenNorms.push(plain);
				usedChars += [...plain].length;
				append({ kind: 'text', text: plain });
				break;
			}
			if (voiceKey !== '') seenVoiceExact.set(voiceKey, exact(plain));
			seenNorms.push(plain);
			usedChars += plainChars.length;
			append({ kind: 'voice', script, text: plain, held: step ? [plain] : [], voiceRequested: step?.voiceRequested });
			continue;
		}
		const cleaned = cleanText(blk.raw, markReduced);
		if (cleaned.trim() === '') {
			if (blk.raw.trim()) reduced = true;
			continue;
		}
		for (const p of cleaned.split(/\n{2,}/).map((s) => s.trim()).filter(Boolean)) {
			const pChars = [...p];
			if (duplicate(p)) continue;
			const room = maxOutChars - usedChars;
			if (pChars.length > room) {
				reduced = true;
				if (structuredItems.length > 0) break;
				const cut = pChars.slice(0, Math.max(1, room - 1)).join('').replace(/[，,、；;：:]?$/, '') + '…';
				seenNorms.push(cut);
				usedChars += [...cut].length;
				append({ kind: 'text', text: cut });
				break;
			}
			seenNorms.push(p);
			usedChars += pChars.length;
			append({ kind: 'text', text: p, held: step ? [p] : [] });
		}
	}
	return {
		items: structuredItems, omitted, reduced: omitted || reduced, hasVoice: rawBlocks.some(b => b.kind === 'voice'),
		visibleAgain: text => visibleAgain.has(exact(text))
	};
}
