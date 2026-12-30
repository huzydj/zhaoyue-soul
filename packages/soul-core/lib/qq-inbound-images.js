import { QQ_IMAGE_SLOT } from './channels/onebot.js';
import { animatedSheet, sheetNote } from './gifsheet.js';
import { loadSharp, sniffImage } from './imageconv.js';
import { isOwnerPrivateMessage } from './qq-documents.js';
import { readMessageImage } from './qq-inbound-files.js';
import { platformOf, service } from './gateway-util.js';

const MiB = 1024 * 1024;
const MAX_INLINE_IMAGES = 20;
const MAX_SAVED_IMAGES = 32;
const MAX_INLINE_BYTES = 12 * MiB;
const MAX_DOWNLOAD_BYTES = 50 * MiB;
const DOWNLOAD_TIMEOUT_MS = 20_000;
const DOWNLOAD_CONCURRENCY = 4;
const MAX_DIMENSION = 1800;
const EXTRA_SHARP_FORMATS = new Set(['heif', 'tiff', 'png', 'jpeg', 'webp', 'gif']);

const textPart = text => ({ type: 'text', text });

function ownerPrivate(gateway, items) {
	return items.length > 0 && items.every(({ m }) => isOwnerPrivateMessage(gateway, m));
}

// DSH can add a read-only path to a model request even for inline images.
// Only retain guest/group references when the provider has no such mapping.
export function restrictQqImages(gateway, items, store, content) {
	if (platformOf(items[0]?.m.channelId) !== 'qq' || ownerPrivate(gateway, items)) return content;
	const fs = service(gateway.ctx, 'fs');
	return content.map(block => {
		if (block.type !== 'image') return block;
		if (!block.offloaded) {
			try {
				const host = store.imageHostPath?.(block.attachment);
				if (host === undefined || fs?.processPathFromHostPath?.(host) === undefined) return block;
			} catch { /* An unknown mapping cannot establish that the path is hidden. */ }
		}
		return textPart('【当前会话无法安全展示此图，未提供画面】');
	});
}

async function fitImage(bytes, format, targetBytes, maxDimension, { force = false } = {}) {
	if (!force && bytes.length <= targetBytes && format !== 'gif') return { bytes, format };
	const sharp = await loadSharp();
	if (!sharp) return null;
	try {
		for (const [dimension, quality] of [
			[maxDimension, 88],
			[maxDimension, 78],
			[Math.min(maxDimension, 1440), 78],
			[Math.min(maxDimension, 1080), 68]
		]) {
			const data = await sharp(bytes, { limitInputPixels: 64e6 }).autoOrient()
				.resize(dimension, dimension, { fit: 'inside', withoutEnlargement: true })
				.webp({ quality, smartSubsample: true }).toBuffer();
			if (data.length <= targetBytes) return { bytes: data, format: 'webp' };
		}
	} catch { /* Keep any source DSH can validate as an attachment. */ }
	return null;
}

/** 尝试用 sharp 把 AVIF / HEIC / TIFF 等扩展光栅格式转成 WebP。 */
async function transcodeExtraFormat(bytes, targetBytes, maxDimension) {
	const sharp = await loadSharp();
	if (!sharp) return null;
	try {
		const meta = await sharp(bytes, { limitInputPixels: 64e6 }).metadata();
		if (!EXTRA_SHARP_FORMATS.has(meta?.format)) return null;
		return await fitImage(bytes, 'webp', targetBytes, maxDimension, { force: true });
	} catch {
		return null;
	}
}

async function loadEntryBytes(entry, gateway, authorized) {
	const failures = [];
	const onFail = (info) => {
		if (!info) return;
		const why = info.detail ? `${info.reason}(${info.detail})` : String(info.reason ?? '');
		if (why) failures.push(info.host ? `${why}@${info.host}` : why);
	};
	const bytes = await readMessageImage(gateway, entry, {
		maxBytes: MAX_DOWNLOAD_BYTES, timeoutMs: DOWNLOAD_TIMEOUT_MS, onFail, authorized
	}).catch(() => null);
	return { bytes, failDetail: failures.join(' / ') };
}

function downloadFailReason(detail) {
	if (/too-large/i.test(detail)) return '单图超过 50 MiB 下载上限';
	if (/timeout/i.test(detail)) return '图片下载超时';
	return '下载失败或单图超限';
}

async function prepare(entry, { gateway, store, targetBytes, maxDimension, inline, authorized }) {
	if (!store?.saveImage) return { reason: '附件服务不可用' };
	const { bytes, failDetail } = await loadEntryBytes(entry, gateway, authorized);
	if (!authorized()) return;
	if (!bytes) return { reason: downloadFailReason(failDetail), failDetail };
	const storeMaxBytes = store.imageLimits?.maxImageBytes ?? MAX_INLINE_BYTES;
	const storeMaxDim = store.imageLimits?.maxImageDimension ?? 8192;
	let format = sniffImage(bytes);
	let view = null;
	let sheet = null;
	if (!format) {
		const converted = await transcodeExtraFormat(bytes, Math.min(targetBytes, storeMaxBytes), maxDimension);
		if (!converted) return { reason: '图片格式无法识别' };
		view = converted;
		format = converted.format;
	} else {
		sheet = format === 'gif' || format === 'webp' ? await animatedSheet(bytes).catch(() => null) : null;
		view = sheet ? { bytes: sheet.bytes, format: 'png' } : { bytes, format };
	}
	// Quoted pictures retain unscaled admission unless they exceed DSH's own byte limit.
	const needsFitForStore = view.bytes.length > storeMaxBytes;
	const fitted = inline
		? (entry.quoted && !sheet && !needsFitForStore
			? view : await fitImage(view.bytes, view.format, Math.min(targetBytes, storeMaxBytes), maxDimension))
		: (needsFitForStore ? await fitImage(view.bytes, view.format, storeMaxBytes, maxDimension) : null);
	const save = async ({ bytes, format }, suffix = '') => {
		if (!authorized()) return;
		const mediaType = `image/${format}`;
		if (store.imageLimits?.mediaTypes && !store.imageLimits.mediaTypes.includes(mediaType)) {
			throw new Error('Unsupported QQ image format');
		}
		return store.saveImage({ data: bytes, mediaType, name: `${entry.name}${suffix}.${format}` });
	};
	const origFormat = sniffImage(bytes);
	const stickerSource = origFormat ? { bytes, mediaType: `image/${origFormat}` } : { bytes: view.bytes, mediaType: `image/${view.format}` };
	try {
		const ref = await save(fitted ?? view, sheet ? '-frames' : '');
		return { ref, sheet, inline: inline && !!fitted, source: stickerSource };
	} catch (error) {
		// 超宽/超高或超出 DSH 字节上限时，再尝试用 sharp 缩边压缩一次
		if ((error?.code === 'IMAGE_DIMENSION_TOO_LARGE' || error?.code === 'IMAGE_TOO_LARGE' || error?.code === 'IMAGE_TOO_MANY_PIXELS') &&
			(!fitted || fitted.bytes === view.bytes)) {
			const shrunk = await fitImage(view.bytes, view.format, Math.min(targetBytes, storeMaxBytes), Math.min(maxDimension, storeMaxDim), { force: true });
			if (shrunk) {
				try {
					const ref = await save(shrunk, sheet ? '-frames' : '');
					return { ref, sheet, inline, source: { bytes: shrunk.bytes, mediaType: `image/${shrunk.format}` } };
				} catch { /* Report below. */ }
			}
		}
		if (sheet || (fitted && fitted.bytes !== bytes && bytes.length <= storeMaxBytes && origFormat)) {
			try { return { ref: await save({ bytes, format: origFormat }), inline: false }; } catch { /* Report below. */ }
		}
		return { reason: error?.code === 'IMAGE_TOO_LARGE' ? '单图超过附件限制' : '图片无法解码或保存' };
	}
}

/** Admit direct QQ private pictures in OneBot order, with a bounded number of local references. */
export async function admitQqPrivateImages(gateway, lines, items, sessionId, { quoteLines, quotedImages, videoNotes, pureSticker, authorized = () => !gateway.stopped }) {
	const direct = items.flatMap(({ m }, row) => (m.images ?? []).map((img, index) => ({ img, m, row, index })));
	const quoted = quotedImages.slice(0, 2).map(entry => ({ ...entry, quoted: true }));
	const entries = [...direct, ...quoted];
	const store = service(gateway.ctx, 'attachments');
	const owner = ownerPrivate(gateway, items);
	const limits = store?.imageLimits;
	const maxCount = Math.min(MAX_INLINE_IMAGES, limits?.maxImagesPerMessage ?? MAX_INLINE_IMAGES);
	const maxBytes = Math.min(MAX_INLINE_BYTES, limits?.maxMessageImageBytes ?? MAX_INLINE_BYTES);
	const targetBytes = Math.min(limits?.maxImageBytes ?? MAX_INLINE_BYTES, Math.floor(maxBytes / Math.min(entries.length, maxCount)));
	const maxDimension = Math.min(MAX_DIMENSION, limits?.maxImageDimension ?? MAX_DIMENSION);
	const results = [];
	const notice = { retained: 0, failed: 0 };
	let inlineCount = 0, inlineBytes = 0, shortAnimation = false;
	for (let start = 0; start < entries.length && start < MAX_SAVED_IMAGES;) {
		if (!authorized()) return;
		const inline = inlineCount < maxCount;
		if (!inline && !owner) break;
		const width = inline ? Math.min(DOWNLOAD_CONCURRENCY, maxCount - inlineCount) : DOWNLOAD_CONCURRENCY;
		const chunk = entries.slice(start, Math.min(MAX_SAVED_IMAGES, start + width));
		const prepared = await Promise.all(chunk.map((entry, i) => prepare({
			...entry,
			name: `qq-${String(entry.quoteId || entry.m.messageId || 'x').replace(/[^\w-]/g, '_').slice(0, 64)}-${entry.quoted ? start + i - direct.length + 1 : entry.index + 1}`
		}, { gateway, store, targetBytes, maxDimension, inline, authorized })));
		if (!authorized()) return;
		for (const [i, result] of prepared.entries()) {
			const { img, m, quoted, index } = chunk[i];
			if (!result.ref) {
				notice.failed++;
				gateway.log('warn', `[fish-soul] QQ 图片未入库 messageId=${m.messageId} 第${(index ?? start + i - direct.length) + 1}张 ${result.reason}${result.failDetail ? ` (${result.failDetail})` : ''}`);
				results.push([textPart(`【本张未收到：${result.reason}】`)]);
				continue;
			}
			if (!quoted && !img.forwarded && result.source) {
				gateway.stickers?.remember(sessionId, { ...result.source, sticker: img.sticker === true, summary: img.summary, from: m.nickname || m.userId });
			}
			const { ref, sheet } = result;
			if (!quoted && !img.forwarded && sheet && !img.sticker && (sheet.durationMs > 0 ? sheet.durationMs <= 3000 : sheet.pages === 2)) shortAnimation = true;
			if (result.inline && inlineCount < maxCount && inlineBytes + ref.bytes <= maxBytes) {
				inlineCount++;
				inlineBytes += ref.bytes;
				results.push([{ type: 'image', attachment: ref }, ...(sheet ? [textPart(sheetNote(sheet))] : [])]);
			} else if (owner) {
				notice.retained++;
				results.push([textPart('【本张超过本轮看图预算，已保存为会话附件】'), { type: 'image', attachment: ref, offloaded: true }]);
			} else {
				notice.failed++;
				results.push([textPart('【本张超过本轮看图预算】')]);
			}
		}
		start += chunk.length;
	}
	notice.failed += entries.length - results.length;
	const omitted = [textPart(owner ? '【本张超过 QQ 入站保存上限】' : '【本张超过本轮看图预算】')];
	const content = pureSticker ? [textPart(lines.join('\n')), ...results.slice(0, direct.length).flat()] : [];
	let pos = 0;
	if (!pureSticker) {
		for (const [row, { m }] of items.entries()) {
			const count = m.images?.length ?? 0;
			const split = m.imageText?.split(QQ_IMAGE_SLOT);
			const slotted = split?.length === count + 1;
			const parts = slotted ? split : [(m.promptText ?? m.text) || '（空消息）'];
			let pending = (row ? '\n' : '') + quoteLines[row] + parts[0];
			for (let index = 0; index < count; index++) {
				// 展示按整批直接图片计数（含失败占位），附件名和日志仍按原消息计数。
				const number = pos + 1;
				pending += slotted ? `（第${number}张）` : `\n【第${number}张图片】`;
				content.push(textPart(pending), ...(results[pos++] ?? omitted));
				pending = slotted ? parts[index + 1] : '';
			}
			if (pending) content.push(textPart(pending));
		}
		if (videoNotes.length) content.push(textPart('\n' + videoNotes.join('\n')));
	}
	if (quoted.length) {
		content.push(textPart('【下面这些是被引用的那条消息里的图】'));
		for (let i = 0; i < quoted.length; i++) content.push(...(results[direct.length + i] ?? omitted));
	}
	if (notice.failed || notice.retained) {
		content.push(textPart(notice.retained
			? '【请按各图状态作答。仅在实际看到画面后描述图片；已保存的图片可在此会话查阅。】'
			: '【仅在实际看到画面后描述图片。】'));
	}
	return { content: restrictQqImages(gateway, items, store, content), shortAnimation, notice };
}
