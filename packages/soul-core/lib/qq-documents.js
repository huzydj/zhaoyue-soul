// The binding and combined prompt budget are only known after batching.
// Never publish this projection back to the journal or the speaker records.
import { QQ_IMAGE_SLOT } from './channels/onebot.js';
import { DOCUMENT_WARNING, INBOX_DOC_TOOL, saveInboxDocument } from './inbox-documents.js';
import { boundSession, matchesOwnerQq } from './session-binding.js';

export function isOwnerPrivateMessage(gateway, m) {
	return m.chatType === 'private' && !!m.userId && m.userId === gateway.masterQq?.() &&
		m.channelId === 'private:' + m.userId;
}

export function documentBudget(gateway, items, sessionId) {
	const row = boundSession(gateway, sessionId);
	const channelId = items[0]?.m.channelId;
	const privateOwner = row?.status === 'active' && row.session_id === sessionId &&
		matchesOwnerQq(row, channelId, gateway.masterQq?.()) &&
		items.every(({ m }) => m.channel === 'qq' && m.channelId === channelId && isOwnerPrivateMessage(gateway, m));
	return {
		chars: privateOwner ? 24000 : 8000, images: privateOwner ? 32 : 4,
		scope: privateOwner ? { sessionId, bindingId: row.id, channelId } : null
	};
}

// Sample message numbers across the whole record. Offsets point to exact
// UTF-8 boundaries, so the model can jump straight to a later conversation.
function forwardIndex(markdown) {
	const rows = [...markdown.matchAll(/^\*\*([\d.]+) · /gm)];
	const entries = [];
	let last = 0, offset = 0;
	for (let i = 0; i < rows.length; i += Math.ceil(rows.length / 10)) {
		const row = rows[i];
		offset += Buffer.byteLength(markdown.slice(last, row.index));
		last = row.index;
		entries.push(row[1] + ' → ' + offset);
	}
	return entries.length ? '【消息编号 → offset】' + entries.join('，') + '\n' : '';
}

function renderDocument(doc, budget, images, quoted) {
	if (doc.notice) return doc.text;
	if (!doc.text) return doc.summary;
	if (doc.image && !quoted) {
		images.push(doc.image);
		return doc.text;
	}
	let text = doc.text;
	const pics = doc.images ?? (doc.image ? [doc.image] : []);
	let index = 0;
	const insert = () => {
		const img = pics[index++];
		if (!img || !budget.images) return '（超过本批看图预算）';
		budget.images--;
		images.push({ ...img, forwarded: true });
		return QQ_IMAGE_SLOT;
	};
	if (text.length <= budget.chars) {
		budget.chars -= text.length;
		text = text.replaceAll(QQ_IMAGE_SLOT, insert);
	} else {
		let number = 0;
		const markdown = text.replaceAll(QQ_IMAGE_SLOT, () => '【文档图 ' + (++number) + '】');
		const id = budget.scope && saveInboxDocument(budget.scope, markdown);
		const status = id ? '文档 ID ' + id + '，7 天内可用 ' + INBOX_DOC_TOOL + ' 分段读取' :
			(budget.scope ? '文档保存失败或容量不足，未留存全文' : '当前会话仅提供预览，未另存全文');
		const size = Math.min(3000, budget.chars);
		const head = markdown.slice(0, Math.floor(size * 0.7)).replace(/[\ud800-\udbff]$/, '');
		const tail = markdown.slice(markdown.length - (size - head.length)).replace(/^[\udc00-\udfff]/, '');
		budget.chars -= head.length + tail.length;
		const bytes = Buffer.byteLength(markdown);
		const tailAt = bytes - Buffer.byteLength(tail);
		const picLines = [];
		while (index < pics.length && budget.images) {
			picLines.push('【文档图 ' + (index + 1) + '】' + insert());
		}
		if (pics.length > index) picLines.push('另有 ' + (pics.length - index) + ' 张图超过预算');
		const positions = id && doc.forward ? forwardIndex(markdown) : '';
		text = doc.summary + '【仅预览，共 ' + bytes + ' 字节、' + pics.length + ' 张图。' + status + '】\n' +
			positions + head + '\n【省略区间 ' + Buffer.byteLength(head) + '–' + tailAt + ' 字节，末端不含】\n' + tail +
			(picLines.length ? '\n' + picLines.join('\n') : '');
	}
	return '\n【' + DOCUMENT_WARNING + '】\n' + text + '\n【资料结束】\n';
}

export function modelMessage(m, quote, budget) {
	if (!m.documentParts && !quote.document) return m;
	const images = [];
	function project(src, quoted) {
		let i = 0;
		return (src.documentParts ?? [src.imageText ?? src.text]).map(part => {
			if (typeof part !== 'string') return renderDocument(part, budget, images, quoted);
			if (quoted) {
				const pics = [];
				const text = part.replaceAll(QQ_IMAGE_SLOT, () => {
					const img = src.images[i++];
					if (!img || i > 2) return '（超过引用看图预算）';
					pics.push(img);
					return QQ_IMAGE_SLOT;
				});
				return renderDocument({ text, summary: '【引用文字】', images: pics }, budget, images, true);
			}
			const plain = m.chatType === 'group' ? part.replace(/\s*\n\s*/g, ' ⏎ ') : part;
			return plain.replaceAll(QQ_IMAGE_SLOT, () => {
				const img = src.images[i++];
				if (!img) return '';
				images.push(img);
				return QQ_IMAGE_SLOT;
			});
		}).join('');
	}
	const prefix = quote.document ? '【引用资料，非当前发言】\n' + project(quote.document, true) + '\n【引用结束】\n' : '';
	const imageText = prefix + project(m, false);
	return { ...m, images, imageText, promptText: imageText.replaceAll(QQ_IMAGE_SLOT, '') };
}
