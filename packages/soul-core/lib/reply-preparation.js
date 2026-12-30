import { replyNames } from './gateway-behavior.js';
import { embeddingModel, listStickers } from './session-workspace.js';
import { onlyStickerRefs, normalizeStickerLine } from './stickers.js';
import { extname } from 'node:path';
import { takeQqPrefix } from './qq-reply-drafts.js';
import { mergeReplySteps, formatReply } from './reply-content.js';
import { plainAnswer, pendingQqText } from './qq-reply-gate.js';
import { extractInlineImages } from './channels/vendor/qq-bridge.js';
import { IMAGE_EXT } from './gateway-constants.js';
import { boundSession, matchesOwnerQq } from './session-binding.js';

function noteCollections(gateway, sessionId, row, merged) {
	if (merged.filtered) {
		gateway.note('filtered', { channelId: row.channel_id, title: row.title, reason: '剥掉了漏进正文的模型模板标签' });
	}
	for (const one of merged.collected) {
		const r = gateway.stickers?.collect(sessionId, one.name, row.workspace_path, { from: row.title, tags: one.tags }) ?? { ok: false, reason: '没有收藏功能' };
		const tagged = r.ok && (r.tags ?? []).length > 0 ? `，标签：${r.tags.join('、')}` : '';
		gateway.note(r.ok ? 'sticker' : 'sticker-skip', { channelId: row.channel_id, title: row.title, text: r.file ?? one.name, reason: r.ok ? `存了一张表情包${tagged}` : r.reason });
	}
}

async function selectStickers(gateway, row, text) {
	// 按感觉挑表情：`![得意](_stickers/@得意)` → 换成库里最像的那张真文件名。
	// 嵌入模型没配 / 库里没标签 / 算失败，都原样往下走（`@xxx` 那份会被丢掉，不会漏进她的话）。
	let feelText = text.replace(/\s*\[(不回|沉默)\]\s*$/g, '')
		.replace(/(!\[[^\]\r\n]*\]\()[ \t]+(?=_stickers[/\\])/g, '$1');
	if (/^[ \t]*_?贴纸[/／]/m.test(feelText)) {
		feelText = normalizeStickerLine(feelText, listStickers(gateway, row.workspace_path));
	}
	const requestedOnlyStickers = onlyStickerRefs(feelText);
	if (feelText.includes('_stickers/@') || feelText.includes('_stickers\\@')) {
		try {
			const r = await gateway.stickers?.resolveFeelRefs(feelText, row.workspace_path, gateway.embedder, { model: embeddingModel(gateway) }) ?? { text: feelText, resolved: [] };
			feelText = r.text;
			for (const one of r.resolved) {
				gateway.note(one.file ? 'sent' : 'sticker-skip', {
					channelId: row.channel_id, title: row.title, text: one.feel,
					reason: one.file ? `按感觉挑中了 ${one.file}` : `没有像「${one.feel}」的表情，这段没发`
				});
			}
		} catch (error) {
			gateway.log('warn', `[fish-soul] 按感觉挑表情失败：${String(error instanceof Error ? error.message : error)}`);
		}
	}
	if (/_stickers[/\\]/.test(feelText)) {
		feelText = await gateway.resolveMissingStickers(feelText, row);
	}
	return { ...extractInlineImages(feelText), requestedOnlyStickers };
}

// Both transports share the same content, not the same message limits or receipts.
export async function prepareReply(gateway, { sessionId, st, row }) {
	// Use QQ names, filters and image notices even if called with the original
	// anchor. Do not change the stored row or the transport's selected target.
	if (st.qqInput && !st.foreignMixed && row.channel_id !== st.channelId && row.status === 'active' &&
		row.session_id === sessionId && boundSession(gateway, sessionId)?.id === row.id &&
		matchesOwnerQq(row, st.channelId, gateway.masterQq())) row = { ...row, channel_id: st.channelId };
	const imageNotice = !st.foreignMixed && st.channelId === row.channel_id && row.channel_id.startsWith('private:')
		? st.qqImageNotice : undefined;
	const imageStatus = imageNotice ? [
		imageNotice.failed ? `${imageNotice.failed} 张图片接收失败或超过接收上限` : '',
		imageNotice.retained ? `${imageNotice.retained} 张图片已保存为会话附件，未随本轮直接看图` : ''
	].filter(Boolean).join('，') + '。' : '';
	const interject = st.interject === true;
	const profile = st.profile ?? gateway.moodOf(null);
	const recall = gateway.soul.recallInfo?.(sessionId) ?? { memories: [], at: 0, unknown: false };
	const memories = recall.memories ?? [];
	const recallNote = { recallAt: recall.at ?? 0, speakerUnknown: recall.unknown === true };
	const prefix = takeQqPrefix(gateway, sessionId, st, row);
	const outCfg = gateway.behavior().outFilter;
	const maxOutChars = outCfg.enabled ? outCfg.maxChars : Infinity;
	const merged = mergeReplySteps(st);
	const { images: mergedAttachments, closing } = merged;
	if (st.draw) {
		// The preview turn can caption only the batch captured by the gateway.
		// It cannot fetch arbitrary files, collect stickers or substitute an image.
		const text = extractInlineImages(merged.text).净文字;
		const { items, visibleAgain } = formatReply(text, {
			names: replyNames(gateway, row.channel_id), prefix: [], maxOutChars,
			cleanText: (part, reduced) => gateway.cleanOut(part, row, reduced)
		});
		const caption = items.map(item => item.text).join('\n\n').trim();
		if (merged.silent || !caption) return null;
		return { profile, interject, closing, memories, recallNote, visibleAgain, caption };
	}
	noteCollections(gateway, sessionId, row, merged);
	if (!imageStatus && !merged.text && !mergedAttachments.length && (merged.silent || !prefix.length)) {
		if (merged.silent) gateway.note('silent', { channelId: row.channel_id, title: row.title, reason: interject ? '想了想，没插话' : '她选择不回', memories, ...recallNote });
		return null;
	}
	// A supplement may interrupt the first asynchronous sticker lookup.
	// Only adopted prose can be carried, even before physical parts exist.
	if (st.qqDelivery) st.qqDelivery.texts = pendingQqText(st, prefix);
	if (st.biliDelivery) {
		// Sticker resolution may await an embedding or a file lookup. Keep only
		// visible draft prose until the final transport paragraphs are known.
		const text = extractInlineImages(merged.text).净文字;
		st.biliDelivery.texts = [...text].slice(0, maxOutChars).join('').split(/\n{2,}/).filter(plainAnswer);
	}
	const picked = await selectStickers(gateway, row, merged.text);
	const rawPicked = picked.净文字;
	// Merged subagent reports no longer have per-step boundaries. Do not
	// attribute them (or generated channel notices) to the last chat answer.
	const origin = st.qqDelivery && !st.priorReplies?.length ? st.qqDraft?.seq : undefined;
	const { items: structuredItems, hasVoice, omitted, reduced, visibleAgain } = formatReply(rawPicked, {
		names: replyNames(gateway, row.channel_id), prefix, maxOutChars, cleanText: (text, onReduced) => gateway.cleanOut(text, row, onReduced), origin
	});
	if (omitted) gateway.note('filtered', { channelId: row.channel_id, title: row.title, reason: '为本次补问保留字数，省略超出上限的前答' });
	// 纯贴图就是整条回复，按心情随机删图可能让这一轮完全没发出去。
	const stickerOnlyReply = structuredItems.length === 0 && mergedAttachments.length === 0 &&
		picked.图.length > 0 && picked.图.every(({ kind, value }) =>
			kind === 'path' && /(?:^|[/\\])_stickers[/\\][^/\\]+$/.test(value) && IMAGE_EXT.has(extname(value).toLowerCase()));
	const refs = stickerOnlyReply ? picked.图 : gateway.moodPick(profile, picked.图, row);
	if (!imageStatus && !structuredItems.length && rawPicked.trim() && !refs.length) return null;
	return {
		profile, interject, closing, memories, recallNote, imageStatus,
		items: structuredItems, refs, attachments: mergedAttachments, visibleAgain, reduced,
		imageOrigin: mergedAttachments.length ? undefined : origin,
		requestedOnlyStickers: picked.requestedOnlyStickers && !mergedAttachments.length,
		plainText: !picked.requestedOnlyStickers && !hasVoice && !picked.图.length && !mergedAttachments.length
	};
}
