// QQ message expansion. Files and images share one bounded NapCat decoder.
// Download permissions and file roots stay with the channel adapters.
import { isOwnerPrivateMessage } from './qq-documents.js';
import { expandForwards } from './qq-forwards.js';
import { fishSoulDir } from './storage/instance.js';
import { FORWARD_MARK, QQ_IMAGE_SLOT, sanitizeUserText } from './channels/onebot.js';
import { readAttachment, attachmentConfig } from './attachments.js';
import { UNHEARD } from './voice.js';
import { fetchImageBytes, service } from './gateway-util.js';
import { isSafeNapcatKey, readNapcatFile } from './qq-video.js';
import { safeDownload } from './safe-download.js';
import { ordinaryChatAllowed } from './chat-route.js';

const documentMarkers = new RegExp('(【文件(?:：[^】]*)?】|' + RegExp.escape(FORWARD_MARK) + ')');

// 单独读取附件没有收件批次。跟随消息展开的读取则在撤回时随原消息失效。
function readPermission(gateway, m) {
	const reads = gateway.inbound?.reads.has(m) ? gateway.inbound.reads : null;
	return () => !gateway.stopped && (!reads || (reads.has(m) && ordinaryChatAllowed(gateway, m.channelId)));
}

export async function expandQqMessage(gateway, m) {
	const reads = gateway.inbound.reads;
	reads.add(m);
	const current = readPermission(gateway, m);
	if (m.imageText) {
		m.text = m.imageText;
		delete m.imageText;
	}
	try {
		if (m.records?.length) await gateway.hearVoice(m);
		if (!current()) return false;
		// File contents and forwarded quotes cannot request a video task.
		if (isOwnerPrivateMessage(gateway, m)) {
			m.videoShareText = String(m.text ?? '').replaceAll(QQ_IMAGE_SLOT, '');
		}
		if (m.files?.length || m.forwards?.length) await gateway.readAttachments(m);
		return current();
	} finally {
		reads.delete(m);
		if (!m.documentParts && m.text.includes(QQ_IMAGE_SLOT)) {
			m.imageText = m.text;
			m.text = m.text.replaceAll(QQ_IMAGE_SLOT, '');
		}
	}
}

/** QQ 语音 → 文字（语音没开 / 听不了就保持"暂时听不了"）。 */
export async function hearVoice(gateway, m) {
	const { voice, channel, log } = gateway;
	const current = readPermission(gateway, m);
	m.voice = true;
	// 这里以前是静默 return：语音没开 / key 没填全时，消息里只剩「听不了」占位，
	// 从日志完全看不出是被配置挡掉的还是接口挂了。留一行，别让用户瞎猜。
	if (voice === null) { log('warn', '[fish-soul] 收到语音但语音服务没起来，按「听不到」处理'); return; }
	if (!voice.readyFor('stt')) { log('warn', '[fish-soul] 收到语音但「听」没就绪（语音开关 / key / 模型），按「听不到」处理'); return; }
	const parts = [];
	for (const rec of m.records.slice(0, 2)) {
		if (!current()) return;
		const bytes = await voice.fetchQqRecord(channel, rec);
		if (!current()) return;
		// 「听不到」有两种完全不同的原因，日志里要分得开，否则只能靠猜：
		// 拿不到音频（get_record 失败 / 地址被拒）vs 音频拿到了但识别失败（接口 / key / 模型）
		if (bytes === null) {
			log('warn', `[fish-soul] 语音取不到音频（get_record 和 url 都没拿到），这条按「听不到」处理；file=${String(rec?.file ?? '').slice(0, 40)}`);
		}
		const text = bytes ? await voice.transcribe(bytes) : null;
		if (!current()) return;
		if (bytes && text === null) {
			log('warn', `[fish-soul] 音频拿到了（${bytes.length} 字节）但识别失败：${voice.lastError || '接口没回文字'}`);
		}
		parts.push(text === null ? '【语音（没听清）】' : `【语音转写】${sanitizeUserText(text)}`);
	}
	let i = 0;
	m.text = String(m.text ?? '').split(UNHEARD).map((seg, idx, arr) => (idx < arr.length - 1 ? seg + (parts[i++] ?? UNHEARD) : seg)).join('');
}

// Keep the document bodies off m.text. The batcher sees only the sender's
// words and structural summaries, including when a lookup fails.
export async function readAttachments(gateway, m, {
	authorized = readPermission(gateway, m), quoted = false, budget = { files: 0, bytes: 0 }
} = {}) {
	const owner = isOwnerPrivateMessage(gateway, m);
	const channel = gateway.channel;
	const current = () => authorized() && gateway.channel === channel && (!owner || m.userId === gateway.masterQq());
	const deepVideo = !quoted && owner && m.videos?.length && service(gateway.ctx, 'fishVideoDeep');
	const config = attachmentConfig(gateway.getConfig());
	const read = (file, nested, valid = current) => readAttachment(file, {
		...config, owner, privateChat: m.chatType === 'private', budget, authorized: valid,
		quoted: nested, roots: !nested && owner ? [gateway.workspacePath(), fishSoulDir()] : [],
		fetchFile: options => gateway.fetchQqFile(m, { ...options, allowGetFile: !nested || owner, authorized: valid })
	});
	const forwards = m.forwards?.length ? await expandForwards(gateway, m, {
		budget, authorized: current, readFile: (file, valid) => read(file, true, valid)
	}) : [];
	if (!current()) return;
	const parts = [];
	let forwardIndex = 0, fileIndex = 0;
	const original = m.imageText ?? m.text;
	// Split only the original placeholders. A replacement, including a literal
	// "$&" or a quoted filename, can never consume a later segment.
	const tokens = original.split(documentMarkers);
	for (const [pos, piece] of tokens.entries()) {
		if (pos % 2 === 0) {
			if (piece) parts.push(piece);
			continue;
		}
		if (piece === FORWARD_MARK) {
			const doc = forwards[forwardIndex++];
			parts.push(doc ?? piece, ...(doc?.attachments ?? []));
		} else {
			const file = m.files[fileIndex++];
			if (!file || (deepVideo && file.video)) parts.push(piece);
			else parts.push(await read(file, quoted));
			if (!current()) return;
		}
	}
	m.documentParts = parts;
	m.text = parts.map(p => typeof p === 'string' ? p : p.summary).join('').replaceAll(QQ_IMAGE_SLOT, '');
	// Only a live quote can reuse the remaining work allowance.
	if (!quoted && m.replyId) m.documentBudget = budget;
}

const maxImageBytes = 50 * 1024 * 1024;
const maxFileBytes = 32 * 1024 * 1024;

function mediaReader(gateway, { limit, timeoutMs, onFail, authorized, originalUrl }) {
	const tried = new Set(originalUrl ? [String(originalUrl).trim()] : []);
	const fetch = gateway.attachmentDownload ?? safeDownload;
	const active = () => !gateway.stopped && (!authorized || authorized() === true);
	async function download(rawLink) {
		const link = String(rawLink ?? '').trim();
		if (!/^https?:/i.test(link) || tried.has(link) || !active()) return null;
		tried.add(link);
		try {
			const bytes = await fetch(link, { maxBytes: limit, timeoutMs, onFail });
			return active() && bytes?.length && bytes.length <= limit ? bytes : null;
		} catch { return null; }
	}

	async function readResult(result) {
		const info = result?.data ?? result;
		if (!active() || !info || typeof info !== 'object') return null;
		if (Number(info.file_size) > limit) {
			onFail?.({ reason: 'too-large', detail: `file_size=${info.file_size}` });
			return null;
		}
		const remote = await download(info.url);
		if (!active()) return null;
		if (remote) return remote;
		if (typeof info.base64 === 'string' && info.base64.length) {
			if (info.base64.length > Math.ceil(limit / 3) * 4) {
				onFail?.({ reason: 'too-large', detail: 'base64' });
				return null;
			}
			const bytes = Buffer.from(info.base64, 'base64');
			if (bytes.length > 0 && bytes.length <= limit) return bytes;
		}
		const local = await readNapcatFile(info.file || info.url, limit);
		return active() ? local : null;
	}
	return { active, download, readResult };
}

export async function fetchQqFile(gateway, m, {
	fileId = '', fileHash = '', url = '', file = '', maxBytes = maxFileBytes, allowGetFile = false, onFail, authorized
} = {}) {
	const limit = Number.isSafeInteger(maxBytes) ? Math.min(maxImageBytes, Math.max(0, maxBytes)) : maxFileBytes;
	const { active, download, readResult } = mediaReader(gateway, { limit, timeoutMs: 20_000, onFail, authorized });
	const direct = await download(url);
	if (!active()) return null;
	if (direct) return direct;
	const { channel } = gateway;
	if (typeof channel?.call !== 'function') return null;
	const id = String(fileId ?? '').trim();
	if (id !== '') {
		try {
			const isGroup = m.chatType === 'group';
			const res = await channel.call(isGroup ? 'get_group_file_url' : 'get_private_file_url', {
				user_id: Number(m.userId) || m.userId,
				group_id: Number(String(m.channelId ?? '').replace(/^group:/, '')) || undefined,
				file_id: id,
				file_hash: fileHash ?? ''
			});
			const link = String(res?.url ?? res?.data?.url ?? '').trim();
			const fetched = await download(link);
			if (fetched && active()) return fetched;
		} catch { /* 继续走兜底 */ }
	}

	if (!allowGetFile || !active()) return null;
	const key = id || String(file).trim();
	if (!isSafeNapcatKey(key)) return null;
	try {
		const res = await channel.call('get_file', id ? { file_id: id } : { file: key }, 30_000);
		return await readResult(res);
	} catch (error) {
		onFail?.({ reason: 'get-file-failed', detail: String(error?.message ?? error).slice(0, 80) });
		return null;
	}
}

export async function fetchQqImageFallback(gateway, _m, img, { maxBytes = maxImageBytes, timeoutMs = 20_000, onFail, authorized } = {}) {
	const key = String(img?.file ?? '').trim();
	if (!isSafeNapcatKey(key) || typeof gateway.channel?.call !== 'function') return null;
	const limit = Number.isSafeInteger(maxBytes) ? Math.min(maxImageBytes, Math.max(0, maxBytes)) : maxImageBytes;
	const { active, readResult } = mediaReader(gateway, { limit, timeoutMs, onFail, authorized, originalUrl: img?.url });
	if (!active()) return null;
	try {
		const result = await gateway.channel.call('get_image', { file: key }, 20_000);
		return await readResult(result);
	} catch (error) {
		onFail?.({ reason: 'get-image-failed', detail: String(error?.message ?? error).slice(0, 80) });
		return null;
	}
}

// Private QQ and the common media path have different budgets but use the
// same download and fallback order. A recalled input must not start new I/O.
export async function readMessageImage(gateway, { m, img }, { maxBytes, timeoutMs, onFail, authorized }) {
	const current = () => !gateway.stopped && (!authorized || authorized());
	if (!current()) return null;
	if (Buffer.isBuffer(img?.bytes) && img.bytes.length) return img.bytes;
	// Never let a guest-supplied forward name an account-wide media cache entry.
	const fallback = !img?.forwarded || isOwnerPrivateMessage(gateway, m);
	if (img?.fromFile && (img.fileId || img.file || img.url) && gateway.fetchQqFile) {
		return gateway.fetchQqFile(m, {
			fileId: img.fileId ?? '', fileHash: img.fileHash ?? '', url: img.url ?? '', file: img.file ?? '',
			maxBytes, allowGetFile: fallback, onFail, authorized: current
		});
	}
	const download = gateway.attachmentDownload ?? safeDownload;
	const bytes = await fetchImageBytes(img, (...args) => current() ? download(...args) : null, onFail, { maxBytes, timeoutMs });
	if (!current()) return null;
	if (bytes || !fallback) return bytes;
	return gateway.fetchQqImageFallback?.(m, img, { maxBytes, timeoutMs, onFail, authorized: current });
}
