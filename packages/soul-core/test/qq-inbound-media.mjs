import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { importDshPackage } from '../../shared/hostdeps.mjs';
const { Context } = await importDshPackage('cordis');
const { LocalAttachmentStore } = await importDshPackage('dsh-attachment-local');
import { normalizeMessageEvent, QQ_IMAGE_SLOT, sanitizeFileName } from '../lib/channels/onebot.js';
import { modelMessage } from '../lib/qq-documents.js';
import { ChatGateway } from '../lib/gateway.js';
import { admitQqPrivateImages } from '../lib/qq-inbound-images.js';
import { loadSharp } from '../lib/imageconv.js';
import { isSafeNapcatKey, napcatMediaRoot, readNapcatFile } from '../lib/qq-video.js';

function makeGateway(t, { calls = [], download = null, saveBinary = true, readText = true } = {}) {
	const root = mkdtempSync(join(tmpdir(), 'fish-qq-media-'));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const store = new LocalAttachmentStore(new Context(), { dshHome: root });
	const logs = [];
	const gw = Object.assign(Object.create(ChatGateway.prototype), {
		ctx: { get: (k) => (k === 'attachments' ? store : undefined) },
		masterQq: () => '12345',
		workspacePath: () => root,
		getConfig: () => ({ qq: { enabled: true }, attachments: { readText, saveBinary } }),
		log: (level, msg) => logs.push([level, msg]),
		stickers: { remember() {} },
		attachmentDownload: download,
		channel: {
			connected: true,
			call: async (action, params) => {
				calls.push([action, params]);
				throw new Error(`unexpected OneBot call: ${action}`);
			}
		}
	});
	return { gw, root, store, logs };
}

async function imageBatchFixture(t) {
	const sharp = await loadSharp();
	const png = await sharp({ create: { width: 12, height: 12, channels: 3, background: 'blue' } }).png().toBuffer();
	const { gw, logs } = makeGateway(t, { download: async url => url.endsWith('/expired') ? null : png });
	const image = (id, sub_type = 0) => ({ type: 'image', data: { url: 'https://cdn.example/' + id, sub_type } });
	const row = (id, ...message) => ({ m: normalizeMessageEvent({
		post_type: 'message', message_type: 'private', user_id: '12345', message_id: id, message
	}) });
	const admit = (items, options = {}) => admitQqPrivateImages(gw, items.map(({ m }) => m.text), items, 'sess-batch', {
		quoteLines: items.map(() => ''), quotedImages: [], videoNotes: [], pureSticker: false, ...options
	});
	return { logs, image, row, admit };
}

test('QQ 私聊逐条发图按整批连续编号，下一批单图从 1 开始', async (t) => {
	const { image, row, admit } = await imageBatchFixture(t);
	for (const count of [6, 1]) {
		const items = Array.from({ length: count }, (_, i) => row('pic-' + i, image(i)));
		const res = await admit(items);
		assert.deepEqual(res.notice, { failed: 0, retained: 0 });
		assert.deepEqual(res.content.map(block => block.attachment?.name ?? block.text),
			items.flatMap((_, i) => [`${i ? '\n' : ''}【图片】（第${i + 1}张）`, `qq-pic-${i}-1.png`]));
	}
});

test('QQ 私聊连发按整批图片编号，失败保留原位，引用图和附件名仍对应原消息', async (t) => {
	const { logs, image, row, admit } = await imageBatchFixture(t);
	const items = [
		row('a', image('first')),
		row('b', { type: 'text', data: { text: '接下来' } }),
		row('c', { type: 'reply', data: { id: 'old' } }, image('expired'), image('sticker', 1)),
		row('d', image('last'))
	];
	delete items[3].m.imageText; // 无插槽的消息走末尾补图路径。
	const res = await admit(items, {
		quoteLines: ['', '', '引用上文\n', ''],
		quotedImages: [{ img: image('old').data, m: items[2].m, quoteId: 'old' }]
	});
	assert.deepEqual(res.notice, { failed: 1, retained: 0 });
	assert.deepEqual(res.content.slice(0, -1).map(block => block.attachment?.name ?? block.text), [
		'【图片】（第1张）', 'qq-a-1.png', '\n接下来',
		'\n引用上文\n【图片】（第2张）', '【本张未收到：下载失败或单图超限】',
		'【表情图】（第3张）', 'qq-c-2.png',
		'\n【图片】\n【第4张图片】', 'qq-d-1.png',
		'【下面这些是被引用的那条消息里的图】', 'qq-old-1.png'
	]);
	assert.ok(logs.some(([, msg]) => msg.includes('messageId=c 第1张')));
});

test('超过 10 MiB 的 PNG 大图可下载并经 sharp 压缩入库', { timeout: 30_000 }, async (t) => {
	const sharp = await loadSharp();
	assert.equal(typeof sharp, 'function');
	const width = 2200;
	const height = 2200;
	const bigPng = await sharp(randomBytes(width * height * 3), { raw: { width, height, channels: 3 } })
		.png({ compressionLevel: 0 })
		.toBuffer();
	assert.ok(bigPng.length > 12 * 1024 * 1024, `expected >12 MiB PNG, got ${bigPng.length}`);

	const seen = [];
	const { gw, store } = makeGateway(t, {
		download: async (url, opts) => {
			seen.push({ url, maxBytes: opts.maxBytes, timeoutMs: opts.timeoutMs });
			return bigPng.length <= opts.maxBytes ? bigPng : null;
		}
	});
	const m = normalizeMessageEvent({
		post_type: 'message',
		message_type: 'private',
		user_id: '12345',
		message_id: 'big-png-1',
		message: [
			{ type: 'image', data: { url: 'https://cdn.example/big.png', file: 'big.png' } },
			{ type: 'text', data: { text: '看看这张大图' } }
		]
	});
	const res = await admitQqPrivateImages(gw, [m.text], [{ m }], 'sess-1', {
		quoteLines: [''], quotedImages: [], videoNotes: [], pureSticker: false
	});
	assert.equal(res.notice.failed, 0);
	assert.equal(seen.length, 1);
	assert.equal(seen[0].maxBytes, 50 * 1024 * 1024);
	assert.ok(seen[0].timeoutMs >= 20_000);
	const imgBlock = res.content.find((b) => b.type === 'image');
	assert.ok(imgBlock);
	assert.equal(imgBlock.attachment.mediaType, 'image/webp');
	assert.ok(imgBlock.attachment.bytes <= 4 * 1024 * 1024);
	const stored = await store.readImage(imgBlock.attachment);
	assert.ok(stored.data.byteLength > 0);
});

test('以文件形式发送的 WebP 与 TIFF 图片直接转入看图链路并支持 get_file 兜底', async (t) => {
	const sharp = await loadSharp();
	const webp = await sharp({ create: { width: 64, height: 64, channels: 4, background: { r: 40, g: 120, b: 220, alpha: 1 } } })
		.webp().toBuffer();
	const tiff = await sharp({ create: { width: 48, height: 48, channels: 3, background: { r: 220, g: 80, b: 60 } } })
		.tiff().toBuffer();

	const calls = [];
	const { gw } = makeGateway(t, {
		calls,
		download: async (url) => (url === 'https://cdn.example/f-webp' ? webp : null)
	});
	gw.channel.call = async (action, params) => {
		calls.push([action, params]);
		if (action === 'get_private_file_url' && params.file_id === 'id-webp') return { url: 'https://cdn.example/f-webp' };
		if (action === 'get_private_file_url' && params.file_id === 'id-tiff') throw new Error('unsupported');
		if (action === 'get_file' && params.file_id === 'id-tiff') return { data: { base64: tiff.toString('base64'), file_size: tiff.length } };
		throw new Error(`unexpected ${action}`);
	};

	const m = normalizeMessageEvent({
		post_type: 'message',
		message_type: 'private',
		user_id: '12345',
		message_id: 'file-imgs',
		message: [
			{ type: 'file', data: { file: 'astra-portrait-very-long-name-20261224.webp', file_id: 'id-webp', file_size: String(webp.length) } },
			{ type: 'text', data: { text: '和这张' } },
			{ type: 'file', data: { file: 'scan.tiff', file_id: 'id-tiff', file_size: String(tiff.length) } }
		]
	});
	assert.equal(m.files.length, 0);
	assert.equal(m.images.length, 2);
	assert.equal(m.images[0].fromFile, true);
	assert.equal(m.images[0].name.endsWith('.webp'), true);

	const res = await admitQqPrivateImages(gw, [m.text], [{ m }], 'sess-2', {
		quoteLines: [''], quotedImages: [], videoNotes: [], pureSticker: false
	});
	assert.equal(res.notice.failed, 0);
	const imgBlocks = res.content.filter((b) => b.type === 'image');
	assert.equal(imgBlocks.length, 2);
	assert.equal(imgBlocks[0].attachment.mediaType, 'image/webp');
	assert.equal(imgBlocks[1].attachment.mediaType, 'image/webp');
	assert.ok(calls.some(([a, p]) => a === 'get_file' && p.file_id === 'id-tiff'));
});

test('QQ 图片直链失效时通过安全键调 get_image 兜底，并拒绝危险路径键', async (t) => {
	const sharp = await loadSharp();
	const webp = await sharp({ create: { width: 32, height: 32, channels: 3, background: 'green' } }).webp().toBuffer();
	const calls = [];
	const { gw, logs } = makeGateway(t, {
		calls,
		download: async (url, opts) => {
			if (url === 'https://cdn.example/expired') {
				opts.onFail?.({ reason: 'http-status', detail: '403' });
				return null;
			}
			if (url === 'https://cdn.example/fresh') return webp;
			return null;
		}
	});
	gw.channel.call = async (action, params) => {
		calls.push([action, params]);
		if (action === 'get_image' && params.file === 'abc123.webp') return { data: { url: 'https://cdn.example/fresh', file_size: webp.length } };
		throw new Error(`unexpected ${action}`);
	};

	const m = normalizeMessageEvent({
		post_type: 'message',
		message_type: 'private',
		user_id: '12345',
		message_id: 'img-fallback',
		message: [
			{ type: 'image', data: { url: 'https://cdn.example/expired', file: 'abc123.webp' } },
			{ type: 'image', data: { file: 'file:///etc/passwd' } }
		]
	});
	const res = await admitQqPrivateImages(gw, [m.text], [{ m }], 'sess-3', {
		quoteLines: [''], quotedImages: [], videoNotes: [], pureSticker: false
	});
	assert.equal(res.notice.failed, 1);
	assert.equal(res.content.filter((b) => b.type === 'image').length, 1);
	assert.deepEqual(calls, [['get_image', { file: 'abc123.webp' }]]);
	assert.ok(logs.some(([, msg]) => msg.includes('no-image-source')));
});

test('NapCat 普通文本文件（含长文件名与超过 8KB 的中文全文）、二进制文件、超限报错与无后缀图片提升', async (t) => {
	const sharp = await loadSharp();
	const png = await sharp({ create: { width: 24, height: 24, channels: 3, background: 'purple' } }).png().toBuffer();
	// 构造 > 8KB 的纯中文 UTF-8（每个汉字 3 字节，8192 % 3 === 2，刚好切在汉字中间）
	const longChinese = '昭玥测试中文切分边界'.repeat(600);
	assert.ok(Buffer.byteLength(longChinese, 'utf8') > 8192);
	const pdfBytes = Buffer.from('%PDF-1.4\nhello binary');

	const calls = [];
	const { gw, root } = makeGateway(t, {
		calls,
		download: async (url) => {
			if (url === 'https://cdn.example/md') return Buffer.from(longChinese, 'utf8');
			if (url === 'https://cdn.example/noext-png') return png;
			return null;
		}
	});
	const oldHome = process.env.DSH_HOME;
	process.env.DSH_HOME = root;
	t.after(() => {
		if (oldHome === undefined) delete process.env.DSH_HOME;
		else process.env.DSH_HOME = oldHome;
	});
	gw.channel.call = async (action, params) => {
		calls.push([action, params]);
		if (action === 'get_private_file_url' && params.file_id === 'f-md') return { url: 'https://cdn.example/md' };
		if (action === 'get_private_file_url' && params.file_id === 'f-pdf') return { url: '' };
		if (action === 'get_file' && params.file_id === 'f-pdf') return { data: { base64: pdfBytes.toString('base64'), file_size: pdfBytes.length } };
		if (action === 'get_private_file_url' && params.file_id === 'f-noext') return { url: 'https://cdn.example/noext-png' };
		throw new Error(`unexpected ${action}`);
	};

	const view = m => modelMessage(m, {}, { chars: 24000, images: 32 });

	// 1) 长文件名 .md，8KB 后仍有完整中文
	const mText = normalizeMessageEvent({
		post_type: 'message',
		message_type: 'private',
		user_id: '12345',
		message_id: 'napcat-md',
		message: [{ type: 'file', data: { file: '2026-12-24-very-long-architecture-design-notes-final-v2.md', file_id: 'f-md', file_size: String(Buffer.byteLength(longChinese, 'utf8')) } }]
	});
	assert.ok(mText.files[0].name.endsWith('.md'));
	await gw.readAttachments(mText);
	assert.equal(mText.text, '【文本附件（6000 字）】');
	assert.ok(view(mText).promptText.includes(longChinese));
	assert.doesNotMatch(view(mText).promptText, /只读了前 8KB/);

	// 2) 二进制 PDF 通过 get_file 兜底落盘，保留真实文件名和后缀
	const mPdf = normalizeMessageEvent({
		post_type: 'message',
		message_type: 'private',
		user_id: '12345',
		message_id: 'napcat-pdf',
		message: [{ type: 'file', data: { file: 'spec-document.pdf', file_id: 'f-pdf', file_size: String(pdfBytes.length) } }]
	});
	await gw.readAttachments(mPdf);
	assert.equal(mPdf.text, '【文件附件】');
	const savedPdf = view(mPdf).promptText.match(/附件路径 ([^】]+)】/)[1];
	assert.ok(savedPdf.startsWith(join(root, 'fish-soul', 'files') + '/'));
	assert.ok(savedPdf.endsWith('-spec-document.pdf'));
	assert.equal(existsSync(savedPdf), true);
	assert.deepEqual(readFileSync(savedPdf), pdfBytes);

	// 3) 超过 32 MiB 的大文件明确报超限
	const mHuge = normalizeMessageEvent({
		post_type: 'message',
		message_type: 'private',
		user_id: '12345',
		message_id: 'napcat-huge',
		message: [{ type: 'file', data: { file: 'archive.zip', file_id: 'f-huge', file_size: String(40 * 1024 * 1024) } }]
	});
	await gw.readAttachments(mHuge);
	assert.match(view(mHuge).promptText, /【文件 archive\.zip：超过 32 MiB 接收上限，未下载】/);

	// 4) 无后缀文件经字节嗅探自动提升进看图链路
	const mNoExt = normalizeMessageEvent({
		post_type: 'message',
		message_type: 'private',
		user_id: '12345',
		message_id: 'napcat-noext',
		message: [{ type: 'file', data: { file: 'untitled', file_id: 'f-noext', file_size: String(png.length) } }]
	});
	await gw.readAttachments(mNoExt);
	const picture = view(mNoExt);
	assert.equal(picture.images.length, 1);
	assert.equal(picture.imageText, `【图片】${QQ_IMAGE_SLOT}`);
	assert.equal(picture.text, '【图片】');
	const admitted = await admitQqPrivateImages(gw, [picture.text], [{ m: picture }], 'sess-4', {
		quoteLines: [''], quotedImages: [], videoNotes: [], pureSticker: false
	});
	assert.equal(admitted.notice.failed, 0);
	assert.equal(admitted.content.filter((b) => b.type === 'image').length, 1);
});

test('NapCat 仅从当前实例或显式挂载恢复文件、图片和视频，缺失时不跨目录读取', async t => {
	const { gw, root } = makeGateway(t);
	const previous = { DSH_HOME: process.env.DSH_HOME, ZHAOYUE_NAPCAT_DIR: process.env.ZHAOYUE_NAPCAT_DIR };
	t.after(() => {
		for (const [key, value] of Object.entries(previous)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	});
	process.env.DSH_HOME = root;
	delete process.env.ZHAOYUE_NAPCAT_DIR;
	assert.equal(napcatMediaRoot({}), '/opt/docker/napcat/data/qq');
	assert.equal(napcatMediaRoot(), join(root, 'napcat/qq'));
	const name = 'nt_qq_' + 'b'.repeat(32) + '/nt_data/File';
	const path = '/app/.config/QQ/' + name + '/fixture.bin';
	const custom = join(root, 'custom');
	for (const [dir, data] of [[napcatMediaRoot(), 'instance'], [join(custom, 'qq'), 'custom']]) {
		mkdirSync(join(dir, name), { recursive: true });
		writeFileSync(join(dir, name, 'fixture.bin'), data);
	}
	const m = { chatType: 'private', userId: '12345', channelId: 'private:12345' };
	gw.isMasterChannel = id => id === m.channelId;
	gw.isPaused = () => false;
	gw.channel.call = async action => {
		assert.ok(['get_image', 'get_file'].includes(action));
		return { file: path };
	};
	async function check(expected) {
		const content = expected ? Buffer.from(expected) : null;
		assert.deepEqual(await gw.fetchQqFile(m, { file: 'index', allowGetFile: true }), content);
		assert.deepEqual(await gw.fetchQqImageFallback(m, { file: 'index' }), content);
		assert.deepEqual(await gw.fetchQqVideo(m, { file: 'index', size: 8 }, 64), content);
	}
	await check('instance');
	process.env.ZHAOYUE_NAPCAT_DIR = custom;
	await check('custom');
	process.env.ZHAOYUE_NAPCAT_DIR = join(root, 'missing');
	await check(null);
	process.env.ZHAOYUE_NAPCAT_DIR = 'relative/path';
	await check(null);
	delete process.env.ZHAOYUE_NAPCAT_DIR;
	process.env.DSH_HOME = join(root, 'other');
	await check(null);
});

test('readNapcatFile 与 sanitizeFileName 安全边界检查', async (t) => {
	const root = mkdtempSync(join(tmpdir(), 'fish-napcat-sec-'));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const picDir = `nt_qq_${'b'.repeat(32)}/nt_data/Pic/2026-12/Ori/`;
	const fileDir = `nt_qq_${'b'.repeat(32)}/nt_data/File/`;
	mkdirSync(join(root, picDir), { recursive: true });
	mkdirSync(join(root, fileDir), { recursive: true });
	const sample = Buffer.from('hello-napcat');
	writeFileSync(join(root, picDir, 'a.webp'), sample);
	writeFileSync(join(root, fileDir, 'doc.txt'), sample);
	symlinkSync(join(root, picDir, 'a.webp'), join(root, picDir, 'link.webp'));

	assert.deepEqual(await readNapcatFile(`/app/.config/QQ/${picDir}a.webp`, 1024, root), sample);
	assert.deepEqual(await readNapcatFile(`/app/.config/QQ/${fileDir}doc.txt`, 1024, root), sample);
	for (const bad of [
		`/app/.config/QQ/${picDir}link.webp`,
		`/app/.config/QQ/${picDir}../a.webp`,
		'/etc/passwd',
		'file:///tmp/a.webp'
	]) {
		assert.equal(await readNapcatFile(bad, 1024, root), null);
	}
	assert.equal(await readNapcatFile(`/app/.config/QQ/${picDir}a.webp`, 4, root), null);

	assert.equal(isSafeNapcatKey('abc.webp'), true);
	assert.equal(isSafeNapcatKey('file:///etc/passwd'), false);
	assert.equal(isSafeNapcatKey('/etc/passwd'), false);
	assert.equal(isSafeNapcatKey('../secret'), false);

	assert.equal(sanitizeFileName('/tmp/dir/report.txt'), 'report.txt');
	const truncated = sanitizeFileName('a'.repeat(80) + '.webp');
	assert.ok(truncated.length <= 64 && truncated.endsWith('.webp'));
});
