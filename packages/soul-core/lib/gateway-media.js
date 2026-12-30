/** Shared image admission and outbound files. Other channels own their own addressing and receipts. */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { extname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fishSoulDir } from './storage/instance.js';
import { MAX_INPUT_BYTES, prepareImage } from './imageconv.js';
import { animatedSheet, sheetNote } from './gifsheet.js';
import { readMessageImage } from './qq-inbound-files.js';
import { restrictQqImages } from './qq-inbound-images.js';
import { QQ_IMAGE_SLOT } from './channels/onebot.js';
import { IMAGE_EXT } from './gateway-constants.js';
import { MAX_IMAGE_BYTES, mediaTypeOf, isInside, platformOf, service } from './gateway-util.js';

// Legacy imports. The gateway dispatches DMs without going through media admission.
export { onBiliMessage, onDouyinMessage, masterDouyinConvId, relayTo, sendBili, sendDouyin } from './gateway-dm.js';
export { voiceRelayTarget, relayDmVoice } from './gateway-dm-voice.js';
export { videoNotes } from './gateway-video.js';
export { fetchQqVideo } from './qq-video.js';

const MAX_INBOUND_IMAGES = 4;
const SHORT_STICKER_MS = 3000;
const MAX_DM_IMAGES = 2;

// Direct images take precedence. Never present a quoted image as the sender's sticker.
function imageEntries(items, quotedImages) {
	const entries = [];
	for (const { m } of items) {
		for (const img of m.images ?? []) {
			entries.push({ img, m, quoted: false });
			if (entries.length === MAX_INBOUND_IMAGES) return entries;
		}
	}
	for (const entry of quotedImages ?? []) {
		entries.push({ ...entry, quoted: true });
		if (entries.length === MAX_INBOUND_IMAGES) break;
	}
	return entries;
}

export async function admitImages(gateway, text, items, sessionId = '', { quotedImages, authorized = () => !gateway.stopped } = {}) {
	const entries = imageEntries(items, quotedImages);
	const slots = platformOf(items[0]?.m.channelId) === 'qq' && text.includes(QQ_IMAGE_SLOT) ? text.split(QQ_IMAGE_SLOT) : null;
	const fallback = { content: [{ type: 'text', text: slots ? slots.join('【本张未收到】') : text }], shortAnimation: false };
	if (!entries.length) return fallback;
	const attachments = service(gateway.ctx, 'attachments');
	const { log } = gateway;
	if (!attachments?.admitPromptContent) {
		log('warn', `[fish-soul] 有 ${entries.length} 张图片，但 DSH 附件服务不可用，这轮只转文字（messageId=${entries.map(({ m }) => m.messageId || '?').join(',')}）`);
		return fallback;
	}
	// Keep an entry for failed images so later pictures stay with their own captions.
	const inline = [];
	const tail = slots ? [] : [...fallback.content];
	let shortAnimation = false;
	let quotedStarted = false;
	for (const [i, entry] of entries.entries()) {
		const { m, img, quoted } = entry;
		const id = entry.quoteId || m.messageId || '?';
		const onFail = ({ reason, host }) => log('warn',
			`[fish-soul] 图片取不到字节，这张只转文字：messageId=${id} 第${i + 1}张 原因=${reason} 主机=${host || '（没有可用的图片地址）'}`);
		let bytes;
		try { bytes = await readMessageImage(gateway, entry, { maxBytes: MAX_IMAGE_BYTES, onFail, authorized }); }
		catch { onFail({ reason: 'exception' }); }
		if (!authorized()) return fallback;
		const blocks = slots && !quoted ? (inline[i] = []) : tail;
		if (!bytes?.length) {
			if (slots && !quoted) blocks.push({ type: 'text', text: '【本张未收到】' });
			continue;
		}
		const mediaType = mediaTypeOf(bytes);
		if (!quoted && !img.forwarded) {
			gateway.stickers?.remember(sessionId, { bytes, mediaType, sticker: img.sticker === true, summary: img.summary, from: m.nickname || m.userId });
		} else if (quoted && !quotedStarted) {
			blocks.push({ type: 'text', text: '【下面这些是被引用的那条消息里的图】' });
			quotedStarted = true;
		}
		const name = `qq-${entry.quoteId || m.messageId || 'x'}-${i + 1}`;
		const sheet = await animatedSheet(bytes, { log }).catch(() => null);
		if (!authorized()) return fallback;
		if (sheet) {
			if (!quoted && !img.forwarded && img.sticker !== true &&
				(sheet.durationMs > 0 ? sheet.durationMs <= SHORT_STICKER_MS : sheet.pages === 2)) shortAnimation = true;
			blocks.push({ type: 'image', data: sheet.bytes.toString('base64'), mediaType: 'image/png', name: name + '-frames.png' });
			blocks.push({ type: 'text', text: sheetNote(sheet) });
		} else {
			blocks.push({ type: 'image', data: bytes.toString('base64'), mediaType, name: name + '.' + mediaType.split('/')[1] });
		}
	}
	const parts = slots ? slots.flatMap((part, i) => {
		const blocks = part ? [{ type: 'text', text: part }] : [];
		if (i < slots.length - 1) blocks.push(...(inline[i] ?? [{ type: 'text', text: '【本张超过本轮看图预算】' }]));
		return blocks;
	}).concat(tail) : tail;
	if (!parts.some(block => block.type === 'image')) return { content: parts, shortAnimation };
	try {
		const content = await attachments.admitPromptContent(parts);
		return { content: restrictQqImages(gateway, items, attachments, content), shortAnimation };
	} catch (error) {
		log('warn', `[fish-soul] 图片交给 DSH 失败（这轮只转文字）：${String(error instanceof Error ? error.message : error)}`);
		return fallback;
	}
}

/** 共同校验 QQ 和私信出站图片；返回实际文件路径，失败关闭。 */
function safeLocalImagePath(p, workspacePath, log) {
	let raw = String(p ?? '').trim();
	if (raw === '' || /^https?:\/\//i.test(raw)) return null;
	try { if (raw.startsWith('file://')) raw = fileURLToPath(raw); } catch { return null; }
	const abs = isAbsolute(raw) ? resolve(raw) : resolve(workspacePath, raw);
	const roots = [workspacePath, fishSoulDir()];
	if (!roots.some((root) => isInside(root, abs))) {
		log('warn', `[fish-soul] 拒绝发送工作区外的图片：${raw}`);
		return null;
	}
	if (!IMAGE_EXT.has(extname(abs).toLowerCase())) return null;
	try {
		const realRoots = roots.flatMap((root) => {
			try {
				const path = realpathSync.native(root);
				return statSync(path).isDirectory() ? [path] : [];
			} catch { return []; }
		});
		if (realRoots.length === 0) {
			log('warn', `[fish-soul] 图片允许目录不可用，拒绝发送：${raw}`);
			return null;
		}
		const real = realpathSync.native(abs);
		if (!IMAGE_EXT.has(extname(real).toLowerCase()) || !realRoots.some((root) => isInside(root, real))) return null;
		const st = statSync(real);
		return st.isFile() && st.size <= MAX_INPUT_BYTES ? real : null;
	} catch { return null; }
}

function imageSegment(bytes) {
	return { type: 'image', data: { file: 'base64://' + bytes.toString('base64') } };
}

export function resolveImageFile(gateway, p, workspacePath) {
	const raw = String(p ?? '').trim();
	if (/^https?:\/\//i.test(raw)) return { type: 'image', data: { file: raw } };
	const real = safeLocalImagePath(raw, workspacePath, gateway.log);
	if (!real) return null;
	try { return imageSegment(readFileSync(real)); }
	catch { return null; }
}

// DSH supports both a byte store and the older attachment host-path API.
async function attachmentBytes(attachments, block) {
	try {
		const stored = await attachments?.readImage?.(block.attachment);
		const bytes = stored?.bytes ?? stored?.data;
		if (bytes) return Buffer.from(bytes);
		const path = attachments?.imageHostPath?.(block.attachment);
		if (path) return readFileSync(path);
	} catch { /* Omit this attachment. */ }
	return null;
}

export async function attachmentSegment(gateway, block) {
	const bytes = await attachmentBytes(service(gateway.ctx, 'attachments'), block);
	return bytes && imageSegment(bytes);
}

function cacheAttachment(cacheDir, bytes) {
	const ext = mediaTypeOf(bytes).split('/')[1];
	const file = join(cacheDir, `att-${createHash('sha1').update(bytes).digest('hex').slice(0, 20)}.${ext}`);
	mkdirSync(cacheDir, { recursive: true });
	if (!existsSync(file)) writeFileSync(file, bytes, { flag: 'wx', mode: 0o600 });
	return file;
}

/** B站和抖音优先使用本地图片，余下名额才放 DSH 附件。 */
export async function dmImages(gateway, row, refs, st) {
	const { log } = gateway;
	const cacheDir = join(fishSoulDir(), 'img-cache');
	const files = [];
	for (const ref of refs) {
		const path = safeLocalImagePath(ref.value, row.workspace_path, log);
		if (path) files.push({ raw: ref.value, path });
		if (files.length === MAX_DM_IMAGES) break;
	}
	for (const block of st.images ?? []) {
		if (files.length === MAX_DM_IMAGES) break;
		const bytes = await attachmentBytes(service(gateway.ctx, 'attachments'), block);
		if (!bytes?.length || bytes.length > MAX_INPUT_BYTES) continue;
		try {
			const path = cacheAttachment(cacheDir, bytes);
			files.push({ raw: path, path: realpathSync.native(path) });
		} catch { /* Omit this attachment. */ }
	}
	const out = [];
	for (const { raw, path: file } of files) {
		// Attachment reads or WebP conversion may have suspended us. Recheck
		// the resolved local path at the point where prepareImage reads it.
		if (safeLocalImagePath(raw, row.workspace_path, log) !== file) continue;
		const img = await prepareImage(file, { cacheDir, log, keepWebpIfNoConverter: platformOf(row.channel_id) === 'douyin' });
		if (img) out.push(img);
		else log('warn', `[fish-soul] 这张图发不了（格式不支持或者太大）：${file}`);
	}
	return out;
}

// The drawing addon reserves its receipt before calling us. Only a refusal
// before the transport starts is known to be safe to retry.
export async function sendMorningImage(gateway, exec, { owner, sessionId, caption, bytes }) {
	const channelId = 'private:' + owner;
	if (gateway.stopped || exec?.signal?.aborted || !gateway.channel?.connected || !gateway.qqConfig().enabled ||
		!owner || owner !== gateway.masterQq() || gateway.isPaused(channelId) ||
		!sessionId || sessionId !== String(exec?.agent?.id ?? exec?.sessionId ?? '') ||
		!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > MAX_INPUT_BYTES ||
		!gateway.isDrawTurnAuthorized(exec, 'send_morning')) {
		throw Object.assign(new Error('QQ 未发送，请核对主人会话、授权、暂停状态与图片。'), { unsent: true });
	}
	try {
		return await gateway.channel.send(channelId, [
			{ type: 'text', data: { text: caption } },
			imageSegment(bytes)
		]);
	} catch {
		throw new Error('QQ 发送结果未确认，请先核对回执，勿重复发送。');
	}
}
