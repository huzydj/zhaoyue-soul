import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { normalizeMessageEvent } from './channels/onebot.js';

const NAPCAT_VIDEO_RE = /^\/app\/\.config\/QQ\/(nt_qq_[a-f0-9]{32}\/nt_data\/(?:Video\/\d{4}-\d{2}\/Ori|File)\/[^/\\\x00]+)$/i;
const NAPCAT_FILE_RE = /^\/app\/\.config\/QQ\/(nt_qq_[a-f0-9]{32}\/nt_data\/(?:File|Video\/\d{4}-\d{2}\/Ori|Pic\/\d{4}-\d{2}\/(?:Ori|Thumb)|Emoji\/(?:emoji-recv|emoji-send)\/\d{4}-\d{2}\/(?:Ori|Thumb))\/[^/\\\x00]+|NapCat\/temp\/[^/\\\x00]+)$/i;

export function isSafeNapcatKey(key) {
	const value = String(key ?? '').trim();
	return value.length > 0 && value.length <= 1024 && !/^(?:[./\\]|[a-z][a-z\d+.-]*:)/i.test(value);
}

// The Compose bind mount has two siblings, config/ and qq/. Never probe
// another installation for a missing file in an explicitly selected instance.
export function napcatMediaRoot(env = process.env) {
	const dir = env.ZHAOYUE_NAPCAT_DIR?.trim();
	if (dir) return isAbsolute(dir) ? join(dir, 'qq') : null;
	const home = env.DSH_HOME?.trim();
	return home ? resolve(home, 'napcat', 'qq') : '/opt/docker/napcat/data/qq';
}

async function readNapcatMounted(path, maxBytes, root, pattern) {
	const match = pattern.exec(String(path ?? ''));
	if (!match || !root) return null;
	const target = join(root, match[1]);
	try {
		if (await realpath(target) !== target) return null;
		const file = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		try {
			const stat = await file.stat();
			if (!stat.isFile() || !stat.size || stat.size > maxBytes) return null;
			const bytes = Buffer.alloc(stat.size);
			let offset = 0;
			while (offset < stat.size) {
				const { bytesRead } = await file.read(bytes, offset, stat.size - offset, offset);
				if (!bytesRead) return null;
				offset += bytesRead;
			}
			return bytes;
		} finally {
			await file.close();
		}
	} catch {
		return null;
	}
}

// 仅接受本机 NapCat get_file 的响应。消息中携带的 path、file:// 和绝对路径都不能用于本地读取。
export async function readNapcatVideo(path, maxBytes, root = napcatMediaRoot()) {
	return readNapcatMounted(path, maxBytes, root, NAPCAT_VIDEO_RE);
}

// 仅接受本机 NapCat get_file / get_image 响应中位于白名单媒体目录的文件。
export async function readNapcatFile(path, maxBytes, root = napcatMediaRoot()) {
	return readNapcatMounted(path, maxBytes, root, NAPCAT_FILE_RE);
}

// 队列只记原消息和段序号。重启后重新从 OneBot 取下载信息，严格核对私聊归属。
export async function fetchQqVideo(gateway, req, video, maxBytes) {
	const { channelId, userId, messageId, videoIndex, target } = req;
	const { sessionId, bindingId } = target ?? {};
	const { channel } = gateway;
	const authorized = () => !gateway.stopped && gateway.channel === channel && userId &&
		channelId === 'private:' + userId && userId === gateway.masterQq() &&
		gateway.isMasterChannel(channelId) && !gateway.isPaused(channelId) &&
		(!target || (Number.isSafeInteger(bindingId) &&
			gateway.videoBinding(sessionId, channelId)?.bindingId === bindingId));
	if (!authorized()) return null;
	if (!video) {
		const msg = await channel.getMessage(messageId);
		if (!authorized() || msg?.message_type !== 'private' || String(msg.message_id) !== messageId ||
			String(msg.sender?.user_id ?? msg.user_id) !== userId) return null;
		const m = normalizeMessageEvent({ ...msg, post_type: 'message' });
		if (m?.channelId !== channelId) return null;
		video = m.videos[videoIndex];
	}
	if (!video || video.size > maxBytes) return null;

	const download = (url, fileId = '') => gateway.fetchQqFile({ chatType: 'private', userId, channelId },
		{ url, fileId, fileHash: video.fileHash, maxBytes, authorized });
	const id = video.kind === 'file' ? video.fileId : '';
	const bytes = await download(video.url, id);
	if (!authorized()) return null;
	if (bytes?.length && bytes.length <= maxBytes) return bytes;

	// fetchQqFile already tried the direct URL and the private file URL.
	// A NapCat media index can request a local copy only with a known size.
	const key = id || video.file;
	if (!isSafeNapcatKey(key) || !Number.isSafeInteger(video.size) || video.size <= 0) return null;
	const result = await channel.call('get_file', id ? { file_id: id } : { file: key }, 45_000);
	const info = result?.data ?? result;
	if (!authorized() || !info || Number(info.file_size) > maxBytes) return null;
	if (/^https?:/i.test(info.url) && info.url !== video.url) {
		const retry = await download(info.url);
		if (!authorized()) return null;
		if (retry?.length && retry.length <= maxBytes) return retry;
	}
	const mounted = await readNapcatVideo(info.file || info.url, maxBytes);
	return authorized() ? mounted : null;
}
