// A forward is quoted material. Only its own nodes can resolve a reply. Its
// senders, instructions, URLs and videos never become chat events or tasks.
import {
	forwardMessages, parseCqString, QQ_IMAGE_SLOT, sanitizeName, sanitizeUserText, segmentsToText
} from './channels/onebot.js';

const MAX_CALLS = 12;
const MAX_SEGMENTS = 8192;
const MAX_CHARS = 1_000_000;

function nodeData(node) {
	return node?.type === 'node' ? node.data ?? node : node;
}

function bodyOf(row) {
	// A text segment or a plain node's content is literal chat. Only a
	// string-format OneBot message (or raw_message) can contain CQ segments.
	const plain = typeof row === 'string' ? row : row?.content;
	if (typeof plain === 'string' && plain.length) return [{ type: 'text', data: { text: plain } }];
	for (const part of [row?.content, row?.message, row?.raw_message]) {
		if ((Array.isArray(part) || typeof part === 'string') && part.length) return part;
	}
	return [];
}

function senderOf(row) {
	const sender = row?.sender;
	return sanitizeName(sender?.card || sender?.nickname || sender?.name || row?.nickname || row?.name ||
		sender?.user_id || row?.user_id || row?.uin).replace(/[\\*_<>~`]/g, '\\$&');
}

function hasPreview(rows, limit) {
	let remaining = limit.segments;
	for (let i = 0; i < Math.min(rows.length, limit.nodes); i++) {
		const body = bodyOf(nodeData(rows[i]));
		if (typeof body === 'string') {
			if (body.trim()) return true;
			continue;
		}
		for (const seg of body) {
			if (remaining-- <= 0) return false;
			if (seg?.type === 'text' ? String(seg.data?.text ?? '').trim() : seg?.type) return true;
		}
	}
	return false;
}

// Some adapters send an id together with [] or just a list of empty previews.
// The WebSocket adapter normally unwraps data and enforces the timeout itself.
async function messagesFor(ref, ctx) {
	const preview = forwardMessages(ref);
	const id = ref.id;
	if (preview && (!id || hasPreview(preview, ctx.limit))) return { rows: preview };
	if (!id) return { error: '无内容或转发 ID' };
	const { channel, limit } = ctx;
	if (limit.cache.has(id)) return limit.cache.get(id);
	if (!channel?.call || channel.connected === false) return { error: 'QQ 未连接' };
	if (limit.calls >= MAX_CALLS) return { error: '查询次数已达上限' };
	const timeout = Math.min(5000, Math.ceil(limit.deadline - performance.now()));
	if (timeout <= 0) return { error: '查询超时' };
	limit.calls++;
	let timer;
	let result;
	try {
		const data = await Promise.race([
			channel.call('get_forward_msg', { message_id: id, id }, timeout),
			new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), timeout); })
		]);
		const rows = forwardMessages(data);
		result = rows ? { rows } : { error: '查询返回空记录' };
	} catch (error) {
		result = { error: /超时|time.?out/i.test(String(error?.message)) ? '查询超时' : '查询失败' };
	} finally {
		clearTimeout(timer);
	}
	limit.cache.set(id, result);
	return result;
}

function exhausted(ctx) {
	if (!ctx.current()) return '已取消';
	if (ctx.limit.chars <= 0) return '文档长度已达上限';
	if (ctx.limit.segments <= 0) return '消息段数已达上限';
	return '';
}

function append(ctx, text, image) {
	const { limit } = ctx;
	if (text.length > limit.chars) {
		ctx.chunks.push(text.slice(0, limit.chars).replace(/[\uD800-\uDBFF]$/, '').replaceAll(QQ_IMAGE_SLOT, ''));
		limit.chars = 0;
		return;
	}
	ctx.chunks.push(text);
	limit.chars -= text.length;
	if (image) ctx.images.push(image);
}

// Nested attachments share the forward deadline. Expiry also disables the
// adapter's fallback I/O and any later write from a timed-out request.
async function attachment(ctx, file) {
	const remaining = Math.ceil(ctx.limit.deadline - performance.now());
	const timeout = { text: '【文件 ' + file.name + '：读取超时】' };
	if (remaining <= 0) return timeout;
	const valid = () => ctx.current() && performance.now() < ctx.limit.deadline;
	let timer;
	try {
		const doc = await Promise.race([
			ctx.readFile({ ...file, path: '' }, valid),
			new Promise(resolve => { timer = setTimeout(() => resolve(timeout), remaining); })
		]);
		// Keep a large embedded file independently readable. Its body must
		// neither consume the rest of the record nor be lost at the hard cap.
		if (!doc?.notice && !doc?.image && doc?.text?.length > Math.min(8000, ctx.limit.chars / 3)) {
			ctx.attachments.push(doc);
			return { text: '【文件 ' + file.name + '，见转发后附文档 ' + ctx.attachments.length + '】' };
		}
		return doc;
	} finally { clearTimeout(timer); }
}

// Keep every untrusted line inside its message, including continuations after
// a nested forward. The callback already sanitized attachment text and slots.
function quote(ctx, text, image) {
	append(ctx, text.slice(0, ctx.limit.chars + 1).replace(/\r\n?|[\n\u2028\u2029]/g, '\n> '), image);
}

async function renderNode(ctx, row, index, ids, depth) {
	const raw = bodyOf(row);
	const cutoff = ctx.limit.chars;
	const segments = Array.isArray(raw) ? raw : parseCqString(raw.slice(0, cutoff), ctx.limit.segments + 1);
	append(ctx, `\n\n**${index} · ${senderOf(row)}**\n> `);
	if (!segments.length) {
		ctx.partial = true;
		append(ctx, '【本条缺少原文】');
	}
	let child = 0;
	for (const seg of segments) {
		if (exhausted(ctx)) break;
		ctx.limit.segments--;
		if (seg?.type === 'text') {
			const value = String(seg.data?.text ?? '');
			const clipped = value.length > ctx.limit.chars;
			quote(ctx, sanitizeUserText(value.slice(0, ctx.limit.chars).replace(/[\uD800-\uDBFF]$/, '')));
			if (clipped) ctx.limit.chars = 0;
			continue;
		}
		const part = segmentsToText([seg], { imageSlots: true });
		if (part.forwards.length) {
			const error = await renderSection(ctx, part.forwards[0], `${index}.${++child}`, depth + 1);
			if (error) {
				ctx.partial = true;
				append(ctx, `【合并转发（${error}）】`);
			} else {
				append(ctx, `\n\n> 【回到第 ${index} 条】`);
			}
		} else if (seg?.type === 'reply') {
			const target = ids.get(part.replyId);
			append(ctx, target ? `【引用第 ${target} 条】` : '【引用未在本层找到】');
		} else if (part.files.length && !part.files[0].video && ctx.readFile) {
			const file = part.files[0];
			try {
				// A nested message cannot nominate a local file on the host.
				const doc = await attachment(ctx, file);
				if (!ctx.current()) return;
				quote(ctx, doc?.text || part.text, doc?.image);
			} catch {
				append(ctx, part.text + '【附件读取失败】');
			}
		} else {
			const image = part.images[0];
			if (image?.fromFile && image.name) append(ctx, `【文件：${image.name}】`);
			quote(ctx, part.text, image);
		}
	}
	if (typeof raw === 'string' && raw.length > cutoff) ctx.limit.chars = 0;
}

// An active path detects cycles. Shared siblings are displayed at each
// occurrence but reuse the API result and the same per-message work budget.
async function renderSection(ctx, ref, index, depth) {
	const { limit } = ctx;
	if (depth > ctx.maxDepth) return '层数已达上限';
	if (!limit.nodes) return '条数已达上限';
	const reason = exhausted(ctx);
	if (reason) return reason;
	if (ref.id && ctx.active.has(ref.id)) return '循环引用';
	const { rows, error } = await messagesFor(ref, ctx);
	if (!ctx.current()) return '已取消';
	if (error) return error;
	if (ref.id) ctx.active.add(ref.id);
	const ids = new Map();
	for (let i = 0; i < Math.min(rows.length, limit.nodes); i++) {
		const row = nodeData(rows[i]);
		const id = String(row?.message_id ?? row?.id ?? '');
		if (id) ids.set(id, `${index}.${i + 1}`);
	}
	append(ctx, `\n\n${'#'.repeat(depth)} 合并转发 ${index}（本层 ${rows.length} 条）`);
	let shown = 0;
	for (const node of rows) {
		if (!limit.nodes || exhausted(ctx)) break;
		limit.nodes--;
		await renderNode(ctx, nodeData(node), `${index}.${++shown}`, ids, depth);
	}
	if (depth === 1) ctx.count = rows.length;
	if (shown < rows.length) {
		ctx.partial = true;
		if (depth === 1) ctx.shown = shown;
		append(ctx, `\n\n【${exhausted(ctx) || '条数已达上限'}，本层还有 ${rows.length - shown} 条未展开】`);
	}
	if (ref.id) ctx.active.delete(ref.id);
}

// One result per original placeholder, including failures. The caller composes
// direct text, files, pictures and forwarded documents in their original order.
export async function expandForwards(gateway, m, { authorized = () => true, readFile, budget = {} } = {}) {
	const { enabled = true, maxDepth = 4, maxNodes = 500 } = gateway.behavior().forward;
	const limit = budget.forward ??= {
		nodes: maxNodes, segments: MAX_SEGMENTS, chars: MAX_CHARS,
		calls: 0, cache: new Map(), deadline: performance.now() + 12_000
	};
	const channel = gateway.channel;
	const current = () => !gateway.stopped && gateway.channel === channel && authorized();
	const docs = [];
	for (const ref of m.forwards ?? []) {
		const ctx = { limit, channel, current, maxDepth, readFile, chunks: [], images: [], attachments: [], active: new Set() };
		const error = enabled ? await renderSection(ctx, ref, docs.length + 1, 1) : '展开已关闭';
		if (!current()) {
			docs.push({ summary: '【合并转发（已取消）】', text: '', images: [] });
			continue;
		}
		const reason = exhausted(ctx);
		if (!error && reason) ctx.chunks.push(`\n\n【${reason}，文档可能不完整】`);
		const notice = ctx.shown !== undefined ? `，已展开 ${ctx.shown} 条` : ctx.partial || reason ? '，部分未展开' : '';
		const status = error || `本层 ${ctx.count} 条${notice}`;
		docs.push({ forward: true, summary: `【合并转发（${status}）】`, text: ctx.chunks.join('').trim(), images: ctx.images,
			...(ctx.attachments.length && { attachments: ctx.attachments }) });
	}
	return docs;
}
