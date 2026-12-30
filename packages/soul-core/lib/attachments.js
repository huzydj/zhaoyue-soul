// QQ file metadata is untrusted, including a forwarded sender's local path.
// Decode the same bytes for a direct attachment and one inside a document.
import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import { isInside } from './gateway-util.js';
import { sniffImage } from './imageconv.js';
import { QQ_IMAGE_SLOT, sanitizeFileName, sanitizeDocumentText } from './channels/onebot.js';
import { fishSoulDir } from './storage/instance.js';
import { privateDirectory } from './inbox-documents.js';

/** 能直接读进提示词的扩展名（常见纯文本与代码，不含 .env 等凭据文件）。 */
const TEXT_EXT = new Set([
	'.txt', '.md', '.markdown', '.log', '.csv', '.tsv', '.json', '.jsonl',
	'.yaml', '.yml', '.toml', '.xml', '.html', '.htm', '.css',
	'.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.py', '.sh', '.sql',
	'.ini', '.cfg', '.conf', '.c', '.cpp', '.h', '.hpp', '.rs', '.go', '.java', '.cs'
]);
const MiB = 1024 * 1024;
const MAX_BINARY_BYTES = 32 * MiB;

export function attachmentConfig(cfg) {
	const a = cfg?.attachments ?? {};
	return { readText: a.readText !== false, saveBinary: a.saveBinary === true };
}

function localBytes(path, roots, maxBytes) {
	const file = resolve(path);
	if (!roots.some(root => root && isInside(root, file)) || isInside(join(fishSoulDir(), 'inbox-docs'), file) ||
		realpathSync(file) !== file) return;
	const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const st = fstatSync(fd);
		if (!st.isFile() || st.size > maxBytes || st.nlink !== 1) return;
		return readFileSync(fd);
	} finally { closeSync(fd); }
}

export async function readAttachment(file, ctx) {
	const label = sanitizeFileName(file.name || file.path) || '未命名';
	const isText = TEXT_EXT.has(extname(label).toLowerCase());
	const decode = isText && ctx.readText;
	const save = ctx.owner && ctx.saveBinary;
	const promote = ctx.privateChat && !isText;
	const status = reason => ({ notice: true, text: '【文件 ' + label + '：' + reason + '】', summary: '【文件附件】' });
	if (!decode && !save && !promote) return status(isText ? '文字读取已关闭' : '未展开');
	const budget = ctx.budget;
	if (budget.files >= 8 || budget.bytes >= MAX_BINARY_BYTES) return status('已达本条附件接收上限');
	const cap = ctx.owner || promote ? MAX_BINARY_BYTES : MiB;
	const maxBytes = Math.min(cap, MAX_BINARY_BYTES - budget.bytes);
	if (file.size > maxBytes) return status(maxBytes === cap ? '超过 ' + (cap / MiB) + ' MiB 接收上限，未下载' : '已达本条附件接收上限');
	if (!ctx.authorized()) return status('已取消');
	budget.files++;
	let bytes, fail;
	try {
		if (file.path && ctx.roots.length) {
			bytes = localBytes(file.path, ctx.roots, maxBytes);
		} else if (file.fileId || file.url || (!ctx.quoted && !file.path && file.rawFile)) {
			bytes = await ctx.fetchFile({
				fileId: file.fileId, fileHash: file.fileHash, url: file.url,
				file: ctx.quoted ? '' : file.rawFile, maxBytes, onFail: info => { fail = info?.reason; }
			});
		}
	} catch { /* Never expose adapter errors, URLs or paths. */ }
	if (!ctx.authorized()) return status('已取消');
	if (bytes?.length > maxBytes || fail === 'too-large' && !bytes) return status('超过接收上限，未下载');
	if (!bytes) return status(fail === 'timeout' ? '下载超时，未收到' : '读取失败或来源不允许');
	budget.bytes += bytes.length;
	if (decode) {
		try {
			const raw = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
			const text = sanitizeDocumentText(raw);
			return {
				text: '【文件 ' + label + ' 内容】\n' + (text || '（空文件）'),
				summary: '【文本附件（' + text.length + ' 字）】'
			};
		} catch {
			if (!save) return status('不是有效 UTF-8，未展开');
		}
	}
	if (promote && sniffImage(bytes)) {
		return { text: '【图片】' + QQ_IMAGE_SLOT, summary: '【图片】',
			image: { bytes, name: label, fromFile: true, sticker: false } };
	}
	if (!save) return status('未展开');
	try {
		const name = label.replace(/[:*?"<>|]/g, '_').replace(/^\.+/, '') || '附件';
		const path = join(privateDirectory('files', true), randomUUID() + '-' + name);
		writeFileSync(path, bytes, { flag: 'wx', mode: 0o600 });
		return status('已保存，未展开。主人私聊附件路径 ' + path);
	} catch { return status('保存失败，未展开'); }
}
