import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../lib/db.js';
import { extractContentSource, splitTextIntoUnits } from '../lib/media-extract.js';
import { digestContentIntoWork, MediaIngestor } from '../lib/media-ingest.js';
import { getMediaWork, searchMediaCandidates, selectMediaPromptLines } from '../lib/media-memory.js';
import { MAX_VIDEO_BYTES, resolveFfmpegBin } from '../../shared/video.mjs';

async function withTempEnv(fn) {
	const dir = mkdtempSync(join(tmpdir(), 'fish-ingest-test-'));
	const prev = process.env.DSH_HOME;
	process.env.DSH_HOME = dir;
	const db = openDatabase();
	const clock = { now: () => 1_760_000_000_000 };
	try {
		return await fn({ db, clock, dir });
	} finally {
		db.close();
		if (prev === undefined) delete process.env.DSH_HOME;
		else process.env.DSH_HOME = prev;
		rmSync(dir, { recursive: true, force: true });
	}
}

test('splitTextIntoUnits handles Chinese chapters and long text cleanly', () => {
	const text = [
		'第一章 初入星穹',
		'主角在空间站醒来，遇见了三月七和丹恒。'.repeat(40),
		'第二章 雅利洛的寒风',
		'众人来到贝洛伯格，发现星核带来的裂界危机。'.repeat(40)
	].join('\n');
	const units = splitTextIntoUnits(text, { unitChars: 900 });
	assert.ok(units.length >= 2);
	assert.ok(units[0].label.includes('第一章'));
	assert.ok(units.some((u) => u.label.includes('第二章')));
});

test('local video dry run, size guard and missing FFmpeg do not require a video addon or service', async t => {
	t.mock.property(process, 'env', { ...process.env, FISH_SOUL_FFMPEG: 'legacy-bin' });
	await withTempEnv(async ({ dir }) => {
		const source = join(dir, 'preview.mp4');
		writeFileSync(source, 'fixture');
		process.env.ZHAOYUE_FFMPEG_BIN = join(dir, 'not-installed');
		const preview = await extractContentSource({ source, dryRun: true });
		assert.equal(preview.sourceKind, 'local-video');
		assert.deepEqual(preview.units, [{ type: 'visual', label: 'preview', images: [] }]);
		const aborted = AbortSignal.abort();
		await assert.rejects(extractContentSource({ source, signal: aborted }), { name: 'AbortError' });
		await assert.rejects(extractContentSource({ source }), error => {
			assert.equal(error.code, 'FFMPEG_UNAVAILABLE');
			assert.match(error.message, /ZHAOYUE_FFMPEG_BIN/);
			assert.ok(!error.message.includes(dir));
			return true;
		});
		truncateSync(source, MAX_VIDEO_BYTES + 1);
		await assert.rejects(extractContentSource({ source }), /32 MiB/);
		delete process.env.ZHAOYUE_FFMPEG_BIN;
		assert.equal(resolveFfmpegBin(), 'legacy-bin');
		assert.equal((await extractContentSource({ rawText: '继续读文本' })).sourceKind, 'raw-text');
	});
});

test('video URL extraction uses configured backend, with explicit overrides and an actionable connection error', async t => {
	t.mock.property(process, 'env', { ...process.env, ZHAOYUE_VIDEO_SUMMARIZER_URL: 'https://video.invalid/base/' });
	const source = 'https://youtu.be/test-link';
	const hits = [];
	const fetchImpl = async url => {
		hits.push(url);
		throw new TypeError('fetch failed');
	};
	await extractContentSource({ source, fetchImpl, dryRun: true });
	await assert.rejects(extractContentSource({ source, fetchImpl }), /ZHAOYUE_VIDEO_SUMMARIZER_URL/);
	await assert.rejects(extractContentSource({ source, fetchImpl, videoApiBase: 'https://override.invalid/' }), /ZHAOYUE_VIDEO_SUMMARIZER_URL/);
	assert.deepEqual(hits, ['https://video.invalid/base/api/submit', 'https://override.invalid/api/submit']);
});

test('real EPUB, image-PDF, and CBZ (with zip-slip guard) extraction + 2x2 contact-sheet rendering', async t => {
	const python = process.env.ZHAOYUE_PYTHON?.trim() || 'python3';
	if (spawnSync(python, ['-c', 'import PIL']).status !== 0) return t.skip('requires Python with Pillow');
	for (const cmd of ['pdfinfo', 'pdftotext', 'pdftoppm']) {
		if (spawnSync(cmd, ['-v']).status !== 0) return t.skip(`requires Poppler tool ${cmd}`);
	}
	await withTempEnv(async ({ dir }) => {
		const epubPath = join(dir, 'sample.epub');
		const cbzPath = join(dir, 'manga-vol1.cbz');
		const imgPdfPath = join(dir, 'scanned-artbook.pdf');
		const textPdfPath = join(dir, 'lore-text.pdf');

		// 用本机 Python 构造真实 EPUB、真实 CBZ（含 zip-slip 恶意条目测试）、真实扫描图片 PDF 与文字 PDF
		const genPy = `
import sys, zipfile
from PIL import Image, ImageDraw

epub_p, cbz_p, img_pdf_p, text_pdf_p = sys.argv[1:5]

# 1. 真实 EPUB
with zipfile.ZipFile(epub_p, "w") as z:
    z.writestr("META-INF/container.xml", '''<?xml version="1.0"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>
</container>''')
    z.writestr("OEBPS/content.opf", '''<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="2.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>星海物语</dc:title></metadata>
  <manifest><item id="c1" href="ch1.xhtml" media-type="application/xhtml+xml"/></manifest>
  <spine><itemref idref="c1"/></spine>
</package>''')
    z.writestr("OEBPS/ch1.xhtml", "<html><body><h1>第一章 启航</h1><p>主角林舟驾驶飞船穿过跃迁门，与机械猫伙伴一起寻找失落的灯塔。</p></body></html>")

# 2. 真实 CBZ 漫画包（5 页图 + 1 条路径穿越恶意项）
pages = []
for i in range(1, 6):
    im = Image.new("RGB", (600, 840), (240 - i*15, 220, 200 + i*8))
    d = ImageDraw.Draw(im)
    d.text((40, 40), f"Manga Page {i}", fill=(20, 20, 20))
    pages.append(im)
with zipfile.ZipFile(cbz_p, "w") as z:
    for i, im in enumerate(pages, 1):
        from io import BytesIO
        b = BytesIO(); im.save(b, "JPEG", quality=80)
        z.writestr(f"ch01/00{i}.jpg", b.getvalue())
    z.writestr("../evil.jpg", b"not-allowed")

# 3. 真实扫描图片型 PDF（无文字层，3 页图片）
pages[0].save(img_pdf_p, "PDF", save_all=True, append_images=pages[1:3])

# 4. 真实文字型 PDF（纯 PDF 1.4 文本流）
txt_body = "BT /F1 12 Tf 50 750 Td (Chapter 1 The Golden City. Hero Alice meets Knight Bob in the ancient ruins and discovers the truth about the eclipse and the lost crown. They decide to travel north together before winter arrives.) Tj ET"
objs = [
    "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj",
    "2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj",
    "3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >> endobj",
    f"4 0 obj << /Length {len(txt_body)} >> stream\\n{txt_body}\\nendstream endobj",
    "5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj",
]
pdf = "%PDF-1.4\\n" + "\\n".join(objs) + "\\ntrailer << /Root 1 0 R >>\\n%%EOF\\n"
open(text_pdf_p, "wb").write(pdf.encode("latin1"))
`;
		execFileSync(python, ['-c', genPy, epubPath, cbzPath, imgPdfPath, textPdfPath]);

		// 验证 EPUB
		const epub = await extractContentSource({ source: epubPath });
		assert.equal(epub.sourceKind, 'epub');
		assert.equal(epub.detectedTitle, '星海物语');
		assert.ok(epub.units.length >= 1);
		assert.ok(epub.units[0].text.includes('林舟'));

		// 验证 CBZ 漫画包（生成 2x2 联络图，且没有路径穿越泄露）
		const cbz = await extractContentSource({ source: cbzPath });
		assert.equal(cbz.sourceKind, 'cbz');
		assert.equal(cbz.pageCount, 5);
		assert.equal(cbz.units.length, 1); // 5 页 -> 2 张 2x2 联络图 -> 合并 1 个视觉单元
		assert.equal(cbz.units[0].type, 'visual');
		assert.equal(cbz.units[0].images.length, 2);

		// 验证扫描图片 PDF 自动判为 pdf-image 并走 pdftoppm + 联络图
		const imgPdf = await extractContentSource({ source: imgPdfPath });
		assert.equal(imgPdf.sourceKind, 'pdf-image');
		assert.equal(imgPdf.imagePages, 3);
		assert.equal(imgPdf.units.length, 1);
		assert.equal(imgPdf.units[0].type, 'visual');
		assert.equal(imgPdf.units[0].images.length, 1);

		// 验证文字型 PDF 自动判为 pdf-text 直接抽字
		const textPdf = await extractContentSource({ source: textPdfPath });
		assert.equal(textPdf.sourceKind, 'pdf-text');
		assert.equal(textPdf.textPages, 1);
		assert.equal(textPdf.units[0].type, 'text');
		assert.ok(textPdf.units[0].text.includes('Golden City'));
	});
});

test('rolling digest with incremental multi-version arc, multi-chunk recall (1 L1 + 2 L2), and MediaIngestor queue', async () => {
	await withTempEnv(async ({ db, clock, dir }) => {
		const storyFile = join(dir, 'v32.txt');
		writeFileSync(storyFile, '第一幕 翁法罗斯的黎明\n开拓者与遐蝶在奥赫玛相遇，揭开火种试炼的序幕。\n\n第二幕 黄金裔的抉择\n万敌独自守住悬锋城门，留下了震撼全场的告别台词。', 'utf8');

		let textCalls = 0;
		const fakeTextLlm = async (prompt) => {
			textCalls++;
			if (prompt.includes('已有作品总览') || prompt.includes('本次读完的要点')) {
				return JSON.stringify({ summary: '包含3.2主线奥赫玛与悬锋城的火种试炼剧情。', reaction: '悬锋城门那段也太燃太刀了吧！' });
			}
			return JSON.stringify({
				chunks: [
					{ topic: '奥赫玛初遇遐蝶', triggers: '遐蝶 / 奥赫玛 / 火种', content: '开拓者在奥赫玛遇见遐蝶，得知黄金裔夺回火种的代价。', spoilerSafe: true },
					{ topic: '悬锋城门告别', triggers: '万敌 / 悬锋城', content: '万敌独自守住悬锋城门，面对黑潮军团留下一句震撼告别。', spoilerSafe: false }
				],
				aliases: ['遐蝶', '万敌', '奥赫玛', '翁法罗斯'],
				runningSummary: '主角团完成火种试炼序幕。'
			});
		};

		const doneJobs = [];
		const ingestor = new MediaIngestor({
			db, clock, worker: null,
			callTextLlm: fakeTextLlm, callVisionLlm: fakeTextLlm,
			personaName: () => '昭玥',
			onComplete: async (j) => { doneJobs.push(j); }
		});
		const job = ingestor.submit({
			title: '崩坏：星穹铁道', kind: 'game', arc: '3.2主线', status: 'completed',
			source: storyFile
		});
		// 等队列跑完
		for (let i = 0; i < 40 && !doneJobs.length; i++) await new Promise((r) => setTimeout(r, 25));
		assert.equal(doneJobs.length, 1);
		assert.equal(doneJobs[0].status, 'done');
		assert.equal(doneJobs[0].chunks_added, 2);
		assert.ok(doneJobs[0].reaction.includes('悬锋城门'));
		assert.ok(textCalls >= 2);

		const work = getMediaWork(db, doneJobs[0].work_id);
		assert.equal(work.chunks.length, 2);
		assert.equal(work.chunks[0].arc, '3.2主线');
		assert.ok(work.aliases.includes('遐蝶'));

		// 同一作品同时命中 2 个 L2 细节块时，召回能同时带出 1 条主卡+细节 与 1 条补充细节
		const cands = searchMediaCandidates({
			db, clock, query: '遐蝶在奥赫玛和万敌守悬锋城门那段剧情',
			ownerAuthorized: true, ownerId: 'user:master', allowSelf: true, includeChunks: true, limit: 4
		});
		assert.equal(cands.length, 2);
		const picked = selectMediaPromptLines(db, cands, clock.now(), {
			ownerAuthorized: true, ownerId: 'user:master', allowSelf: true, budgetChars: 520, maxWorks: 2, maxItems: 3
		});
		assert.equal(picked.lines.length, 2);
		assert.ok(picked.lines[0].includes('3.2主线'));
		assert.ok(picked.lines[1].includes('补充细节'));
	});
});
