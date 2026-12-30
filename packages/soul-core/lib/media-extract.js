/**
 * media-extract.js —— 统一多格式内容提取器，把小说/剧情文本、EPUB、文字/图片 PDF、漫画 CBZ/CBR、
 * 图片目录、本地视频、B站/YouTube 剧情视频（含多 P）和 Wiki/专栏网页统一转换成标准「阅读单元」数组：
 *   - 文本单元：{ type: 'text', label, text }
 *   - 视觉单元：{ type: 'visual', label, text?, images: [{ data(base64), mediaType, name }] }
 */
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, extname, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { isIP } from 'node:net';
import { lookup } from 'node:dns/promises';
import { analyzeLocalVideo, getLocalVideoLimits, getLocalVideoMaxBytes, fetchVideoService, videoSummarizerBase } from '@zhaoyue-soul/shared/video';

const execFileAsync = promisify(execFile);
const python = process.env.ZHAOYUE_PYTHON?.trim() || 'python3';

const TEXT_EXTS = new Set(['.txt', '.md', '.markdown', '.text', '.log', '.rst', '.csv', '.json', '.html', '.htm', '.srt', '.ass', '.vtt']);
const IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif', '.bmp', '.avif']);
const VIDEO_EXTS = new Set(['.mp4', '.mkv', '.mov', '.webm', '.avi', '.m4v', '.3gp', '.flv']);
const CHAPTER_RE = /^(?:第\s*[零一二三四五六七八九十百千万两\d]+\s*[章回卷节幕话部篇].{0,40}|(?:Chapter|CHAPTER|Episode|EP|Vol\.?|Volume|Act|Part|Prologue|Epilogue)\s*[\dIVXivx]+.{0,40}|#{1,3}\s+.{1,50}|(?:序章|楔子|前言|引子|尾声|终章|番外|后记|间章|幕间).{0,30})$/;
const VIDEO_HOST_RE = /(?:^|\.)(?:bilibili\.com|b23\.tv|youtube\.com|youtu\.be)$/i;

const naturalCmp = (a, b) => a.localeCompare(b, 'zh-Hans-CN', { numeric: true, sensitivity: 'base' });

function decodeBuffer(buf) {
	if (buf.length >= 2 && ((buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff))) {
		try { return new TextDecoder(buf[0] === 0xff ? 'utf-16le' : 'utf-16be').decode(buf); } catch { /* fallthrough */ }
	}
	try {
		return new TextDecoder('utf-8', { fatal: true }).decode(buf);
	} catch {
		try { return new TextDecoder('gb18030').decode(buf); } catch { return buf.toString('utf8'); }
	}
}

export function stripHtml(html) {
	return String(html ?? '')
		.replace(/<script[\s\S]*?<\/script>/gi, '\n')
		.replace(/<style[\s\S]*?<\/style>/gi, '\n')
		.replace(/<(?:nav|footer|header|aside|noscript|svg)[\s\S]*?<\/(?:nav|footer|header|aside|noscript|svg)>/gi, '\n')
		.replace(/<\/(?:p|div|li|h[1-6]|tr|section|article|blockquote|br)\s*>/gi, '\n')
		.replace(/<br\s*\/?>/gi, '\n')
		.replace(/<[^>]+>/g, '')
		.replace(/&nbsp;/gi, ' ')
		.replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/&amp;/gi, '&').replace(/&quot;/gi, '"').replace(/&#39;/gi, "'")
		.replace(/[ \t]+\n/g, '\n')
		.replace(/\n{3,}/g, '\n\n')
		.trim();
}

/** 按章节标题与目标字数切分长文本，兼顾连载小说、剧情解包和无标题长文。 */
export function splitTextIntoUnits(rawText, { baseLabel = '', unitChars = 4800, maxUnits = 80 } = {}) {
	const text = String(rawText ?? '').replace(/\r\n?/g, '\n').trim();
	if (!text) return [];
	const lines = text.split('\n');
	const sections = [];
	let curTitle = baseLabel || '正文';
	let curBuf = [];
	for (const line of lines) {
		const trimmed = line.trim();
		if (trimmed.length >= 2 && trimmed.length <= 60 && CHAPTER_RE.test(trimmed)) {
			if (curBuf.join('\n').trim().length > 0) sections.push({ label: curTitle, text: curBuf.join('\n').trim() });
			curTitle = trimmed.replace(/^#+\s*/, '').slice(0, 50);
			curBuf = [];
		} else {
			curBuf.push(line);
		}
	}
	if (curBuf.join('\n').trim().length > 0) sections.push({ label: curTitle, text: curBuf.join('\n').trim() });
	if (sections.length === 0) return [];

	// 合并过短章节、拆分过长章节，使每个阅读单元落在合适字数区间
	const units = [];
	let pendingLabel = '';
	let pendingText = '';
	const flush = () => {
		const t = pendingText.trim();
		if (!t) return;
		units.push({ type: 'text', label: pendingLabel || baseLabel || `第 ${units.length + 1} 段`, text: t });
		pendingLabel = '';
		pendingText = '';
	};

	for (const sec of sections) {
		if (sec.text.length > unitChars * 1.25) {
			flush();
			const paras = sec.text.split(/\n{2,}/);
			let part = '', partIdx = 1;
			for (const p of paras) {
				if (part.length > 0 && part.length + p.length + 2 > unitChars) {
					units.push({ type: 'text', label: `${sec.label}（${partIdx++}）`, text: part.trim() });
					part = p;
				} else {
					part = part ? `${part}\n\n${p}` : p;
				}
				// 极端无空行超长段兜底按字切
				while (part.length > unitChars * 1.3) {
					units.push({ type: 'text', label: `${sec.label}（${partIdx++}）`, text: part.slice(0, unitChars).trim() });
					part = part.slice(unitChars);
				}
			}
			if (part.trim()) units.push({ type: 'text', label: partIdx > 1 ? `${sec.label}（${partIdx}）` : sec.label, text: part.trim() });
			continue;
		}
		if (pendingText && pendingText.length + sec.text.length + 20 > unitChars) flush();
		if (!pendingLabel) pendingLabel = sec.label;
		else if (sec.label !== pendingLabel && !pendingLabel.includes('～')) pendingLabel = `${pendingLabel}～${sec.label}`.slice(0, 60);
		else if (pendingLabel.includes('～')) pendingLabel = `${pendingLabel.split('～')[0]}～${sec.label}`.slice(0, 60);
		pendingText = pendingText ? `${pendingText}\n\n【${sec.label}】\n${sec.text}` : `【${sec.label}】\n${sec.text}`;
	}
	flush();
	return units.slice(0, maxUnits);
}

/** 用本机 Python Pillow 将多张漫画页/扫描 PDF 页拼成 2×2 高清联络图（兼顾文字清晰度与视觉 token 成本）。 */
async function buildVisualContactSheets(imagePaths, { pagesPerSheet = 4, sheetsPerUnit = 2, maxUnits = 36, labelPrefix = '画面', maxWidth = 1600, signal } = {}) {
	if (!imagePaths.length) return [];
	const workDir = mkdtempSync(join(tmpdir(), 'fish-sheets-'));
	try {
		const pyScript = `
import sys, json, os, math
from PIL import Image, ImageDraw, ImageOps

paths = json.loads(sys.argv[1])
out_dir = sys.argv[2]
per_sheet = int(sys.argv[3])
max_w = int(sys.argv[4])

out = []
for si in range(0, len(paths), per_sheet):
    batch = paths[si:si + per_sheet]
    imgs = []
    for p in batch:
        try:
            im = ImageOps.exif_transpose(Image.open(p)).convert("RGB")
            imgs.append(im)
        except Exception:
            pass
    if not imgs:
        continue
    cols = 2 if len(imgs) > 1 else 1
    rows = math.ceil(len(imgs) / cols)
    cell_w = max_w // cols
    resized = []
    max_h = 0
    for im in imgs:
        scale = min(1.0, cell_w / max(1, im.width))
        nw = max(1, int(im.width * scale))
        nh = max(1, int(im.height * scale))
        if nh > 1500:
            s2 = 1500 / nh
            nw = max(1, int(nw * s2))
            nh = 1500
        rim = im.resize((nw, nh), Image.Resampling.LANCZOS)
        resized.append(rim)
        if nh > max_h:
            max_h = nh
    pad = 8
    canvas = Image.new("RGB", (cols * cell_w + (cols + 1) * pad, rows * max_h + (rows + 1) * pad), (245, 245, 245))
    draw = ImageDraw.Draw(canvas)
    for idx, rim in enumerate(resized):
        r, c = divmod(idx, cols)
        x = pad + c * (cell_w + pad) + (cell_w - rim.width) // 2
        y = pad + r * (max_h + pad) + (max_h - rim.height) // 2
        canvas.paste(rim, (x, y))
        page_num = si + idx + 1
        draw.rectangle([x + 4, y + 4, x + 56, y + 26], fill=(0, 0, 0))
        draw.text((x + 10, y + 8), f"P{page_num}", fill=(255, 255, 255))
    out_path = os.path.join(out_dir, f"sheet-{si // per_sheet:04d}.jpg")
    canvas.save(out_path, "JPEG", quality=82, optimize=True)
    out.append({"path": out_path, "start": si + 1, "end": si + len(batch)})
print(json.dumps(out))
`;
		const { stdout } = await execFileAsync(python, ['-c', pyScript, JSON.stringify(imagePaths), workDir, String(pagesPerSheet), String(maxWidth)], {
			maxBuffer: 16 * 1024 * 1024, signal
		});
		const sheets = JSON.parse(stdout || '[]');
		const units = [];
		for (let i = 0; i < sheets.length; i += sheetsPerUnit) {
			if (units.length >= maxUnits) break;
			const group = sheets.slice(i, i + sheetsPerUnit);
			const startPage = group[0].start;
			const endPage = group[group.length - 1].end;
			const images = group.map((g, idx) => ({
				data: readFileSync(g.path).toString('base64'),
				mediaType: 'image/jpeg',
				name: `pages-${g.start}-${g.end}-${idx}.jpg`
			}));
			units.push({
				type: 'visual',
				label: `${labelPrefix} 第 ${startPage}–${endPage} 页`,
				pageRange: [startPage, endPage],
				images
			});
		}
		return units;
	} finally {
		rmSync(workDir, { recursive: true, force: true });
	}
}

/** 1. 纯文本 / Markdown / 剧情文本文件 */
export async function extractTextFile(filePath, opts = {}) {
	const buf = readFileSync(filePath);
	const raw = decodeBuffer(buf);
	const ext = extname(filePath).toLowerCase();
	const text = ext === '.html' || ext === '.htm' ? stripHtml(raw) : raw;
	const base = basename(filePath, ext);
	return {
		sourceKind: 'text',
		detectedTitle: base,
		units: splitTextIntoUnits(text, { baseLabel: base, ...opts })
	};
}

/** 2. EPUB 电子书（按 OPF spine 阅读顺序解析，纯 Python stdlib） */
export async function extractEpub(filePath, opts = {}) {
	const pyScript = `
import sys, json, zipfile, posixpath, xml.etree.ElementTree as ET
from html.parser import HTMLParser

class TextGrab(HTMLParser):
    def __init__(self):
        super().__init__()
        self.skip = 0
        self.parts = []
        self.title = ""
        self.in_h = False
    def handle_starttag(self, tag, attrs):
        t = tag.lower()
        if t in ("script", "style", "svg"): self.skip += 1
        elif t in ("p", "div", "br", "li", "h1", "h2", "h3", "h4", "section", "blockquote"):
            self.parts.append("\\n")
            if t in ("h1", "h2", "h3") and not self.title: self.in_h = True
    def handle_endtag(self, tag):
        t = tag.lower()
        if t in ("script", "style", "svg") and self.skip > 0: self.skip -= 1
        if t in ("h1", "h2", "h3"): self.in_h = False
    def handle_data(self, data):
        if self.skip: return
        self.parts.append(data)
        if self.in_h and len(self.title) < 60: self.title += data

path = sys.argv[1]
title = ""
chapters = []
with zipfile.ZipFile(path, "r") as z:
    names = z.namelist()
    opf_path = None
    if "META-INF/container.xml" in names:
        root = ET.fromstring(z.read("META-INF/container.xml"))
        for el in root.iter():
            if el.tag.endswith("rootfile") and el.attrib.get("full-path"):
                opf_path = el.attrib["full-path"]
                break
    ordered = []
    if opf_path and opf_path in names:
        opf_dir = posixpath.dirname(opf_path)
        opf = ET.fromstring(z.read(opf_path))
        manifest = {}
        for el in opf.iter():
            if el.tag.endswith("title") and el.text and not title:
                title = el.text.strip()
            elif el.tag.endswith("item") and el.attrib.get("id") and el.attrib.get("href"):
                manifest[el.attrib["id"]] = posixpath.normpath(posixpath.join(opf_dir, el.attrib["href"]))
        for el in opf.iter():
            if el.tag.endswith("itemref") and el.attrib.get("idref") in manifest:
                ordered.append(manifest[el.attrib["idref"]])
    if not ordered:
        ordered = sorted([n for n in names if n.lower().endswith((".xhtml", ".html", ".htm"))])
    for item in ordered:
        if item not in names: continue
        raw = z.read(item)
        try: html = raw.decode("utf-8")
        except Exception: html = raw.decode("gb18030", errors="ignore")
        p = TextGrab()
        p.feed(html)
        txt = "\\n".join([ln.strip() for ln in "".join(p.parts).splitlines() if ln.strip()])
        if len(txt) >= 20:
            chapters.append({"title": p.title.strip()[:50], "text": txt})
print(json.dumps({"title": title, "chapters": chapters}, ensure_ascii=False))
`;
	const { stdout } = await execFileAsync(python, ['-c', pyScript, filePath], {
		maxBuffer: 64 * 1024 * 1024, signal: opts.signal
	});
	const parsed = JSON.parse(stdout || '{}');
	const full = (parsed.chapters || []).map((c, i) => `【${c.title || `第 ${i + 1} 节`}】\n${c.text}`).join('\n\n');
	const detectedTitle = parsed.title || basename(filePath, extname(filePath));
	return {
		sourceKind: 'epub',
		detectedTitle,
		chapterCount: (parsed.chapters || []).length,
		units: splitTextIntoUnits(full, { baseLabel: detectedTitle, ...opts })
	};
}

/**
 * 3. PDF 提取器（自动识别文字型 PDF、图片/扫描型 PDF 与图文混合 PDF）：
 *  - 先用 pdfinfo + pdftotext 按页抽字；
 *  - 文字丰富的页面走文本切分；无字/少字页面（<80 字/页，如扫描版小说、设定集、漫画 PDF）自动用 pdftoppm 渲染并拼联络图送视觉模型阅读！
 */
export async function extractPdf(filePath, { maxPages = 160, unitChars = 4800, maxUnits = 60, dryRun = false, signal } = {}) {
	let pageCount = 0;
	let detectedTitle = basename(filePath, extname(filePath));
	try {
		const { stdout } = await execFileAsync('pdfinfo', [filePath], { signal });
		const pm = stdout.match(/^Pages:\s*(\d+)/m);
		if (pm) pageCount = Number(pm[1]);
		const tm = stdout.match(/^Title:\s*(.+)$/m);
		if (tm && tm[1].trim() && tm[1].trim().length <= 80) detectedTitle = tm[1].trim();
	} catch { /* fallback below */ }

	const effectivePages = pageCount > 0 ? Math.min(pageCount, maxPages) : maxPages;
	const { stdout: rawText } = await execFileAsync('pdftotext', ['-f', '1', '-l', String(effectivePages), filePath, '-'], {
		maxBuffer: 64 * 1024 * 1024, signal
	});
	const pages = rawText.split('\f');
	if (pages.length > 1 && pages[pages.length - 1].trim() === '') pages.pop();
	const totalPages = Math.max(pageCount ? Math.min(pageCount, maxPages) : pages.length, pages.length);

	const textPages = [];
	const imagePageNums = [];
	for (let i = 0; i < totalPages; i++) {
		const t = String(pages[i] ?? '').trim();
		const compactLen = t.replace(/\s+/g, '').length;
		if (compactLen >= 80) textPages.push({ page: i + 1, text: t });
		else imagePageNums.push(i + 1);
	}

	const isScanned = imagePageNums.length > 0 && (textPages.length === 0 || imagePageNums.length / Math.max(1, totalPages) >= 0.35);
	const mode = textPages.length > 0 && imagePageNums.length > 0 ? 'pdf-hybrid' : isScanned ? 'pdf-image' : 'pdf-text';
	const units = [];

	if (textPages.length > 0) {
		const joined = textPages.map((p) => `【第 ${p.page} 页】\n${p.text}`).join('\n\n');
		units.push(...splitTextIntoUnits(joined, { baseLabel: detectedTitle, unitChars, maxUnits }));
	}

	if (imagePageNums.length > 0 && units.length < maxUnits) {
		if (dryRun) {
			const estUnits = Math.ceil(imagePageNums.length / 8);
			for (let i = 0; i < Math.min(estUnits, maxUnits - units.length); i++) {
				const s = imagePageNums[i * 8];
				const e = imagePageNums[Math.min(imagePageNums.length - 1, (i + 1) * 8 - 1)];
				units.push({ type: 'visual', label: `${detectedTitle} 图像页 P${s}–P${e}`, images: [] });
			}
		} else {
			const renderDir = mkdtempSync(join(tmpdir(), 'fish-pdf-'));
			try {
				// 渲染需视觉识别的连续区间（限最多 96 张图片页防爆成本）
				const capped = imagePageNums.slice(0, 96);
				const ranges = [];
				for (const p of capped) {
					const last = ranges[ranges.length - 1];
					if (last && last[1] + 1 === p) last[1] = p;
					else ranges.push([p, p]);
				}
				const rendered = [];
				for (const [s, e] of ranges) {
					const prefix = join(renderDir, `r_${String(s).padStart(4, '0')}`);
					await execFileAsync('pdftoppm', ['-jpeg', '-r', '135', '-f', String(s), '-l', String(e), filePath, prefix], { signal });
					const files = readdirSync(renderDir)
						.filter((f) => f.startsWith(`r_${String(s).padStart(4, '0')}-`) && f.endsWith('.jpg'))
						.sort(naturalCmp);
					for (const f of files) rendered.push(join(renderDir, f));
				}
				const visualUnits = await buildVisualContactSheets(rendered, {
					pagesPerSheet: 4, sheetsPerUnit: 2, maxUnits: Math.max(1, maxUnits - units.length),
					labelPrefix: detectedTitle, signal
				});
				units.push(...visualUnits);
			} finally {
				rmSync(renderDir, { recursive: true, force: true });
			}
		}
	}

	return {
		sourceKind: mode,
		detectedTitle,
		pageCount: pageCount || totalPages,
		textPages: textPages.length,
		imagePages: imagePageNums.length,
		units
	};
}

/** 递归收集目录内所有图片（自然排序，保留子目录章节分组）。 */
function walkImages(rootDir) {
	const out = [];
	const visit = (dir) => {
		const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => naturalCmp(a.name, b.name));
		for (const ent of entries) {
			if (ent.name.startsWith('.') || ent.name === '__MACOSX') continue;
			const full = join(dir, ent.name);
			if (ent.isDirectory()) visit(full);
			else if (ent.isFile() && IMAGE_EXTS.has(extname(ent.name).toLowerCase())) out.push(full);
		}
	};
	visit(rootDir);
	return out;
}

/** 4. 漫画包 CBZ / CBR 与图片目录（安全解压 + 防路径穿越 + 2×2 联络图批处理） */
export async function extractComicArchiveOrDir(targetPath, { maxPages = 160, maxUnits = 32, dryRun = false, signal } = {}) {
	const st = statSync(targetPath);
	const ext = st.isDirectory() ? '' : extname(targetPath).toLowerCase();
	const detectedTitle = basename(targetPath, ext);
	let tmpDir = null;
	let scanRoot = targetPath;
	try {
		if (!st.isDirectory()) {
			tmpDir = mkdtempSync(join(tmpdir(), 'fish-comic-'));
			scanRoot = tmpDir;
			if (ext === '.cbz' || ext === '.zip') {
				const pyUnzip = `
import sys, os, zipfile
src, dst = sys.argv[1], os.path.abspath(sys.argv[2])
with zipfile.ZipFile(src, "r") as z:
    for info in z.infolist():
        if info.is_dir(): continue
        name = info.filename
        # 尝试修正非 UTF-8 压缩包中文文件名
        if not (info.flag_bits & 0x800):
            try: name = name.encode("cp437").decode("gb18030")
            except Exception: pass
        out = os.path.abspath(os.path.join(dst, name))
        if not (out == dst or out.startswith(dst + os.sep)): continue
        os.makedirs(os.path.dirname(out), exist_ok=True)
        with z.open(info) as f_in, open(out, "wb") as f_out:
            f_out.write(f_in.read())
`;
				await execFileAsync(python, ['-c', pyUnzip, targetPath, tmpDir], { signal });
			} else if (ext === '.cbr' || ext === '.rar') {
				// 优先 unrar，回退 7z / bsdtar
				let extracted = false;
				for (const [cmd, args] of [
					['unrar', ['x', '-o+', '-inul', targetPath, tmpDir + '/']],
					['7z', ['x', '-y', `-o${tmpDir}`, targetPath]],
					['bsdtar', ['-xf', targetPath, '-C', tmpDir]]
				]) {
					try {
						await execFileAsync(cmd, args, { signal });
						extracted = true;
						break;
					} catch (err) {
						if (err?.code === 'ENOENT') continue;
						throw err;
					}
				}
				if (!extracted) throw new Error('未找到 unrar / 7z / bsdtar，无法解压 CBR 漫画包');
			} else {
				throw new Error(`不支持的漫画格式：${ext}`);
			}
		}

		const allImages = walkImages(scanRoot).slice(0, maxPages);
		if (allImages.length === 0) throw new Error('未找到任何可读取的漫画图片页');

		// 按所在子目录分章（扁平压缩包归为同一组）
		const groups = new Map();
		for (const p of allImages) {
			const relDir = relative(scanRoot, join(p, '..'));
			const key = relDir && relDir !== '.' ? relDir : detectedTitle;
			if (!groups.has(key)) groups.set(key, []);
			groups.get(key).push(p);
		}

		const units = [];
		for (const [groupLabel, imgs] of groups) {
			if (units.length >= maxUnits) break;
			if (dryRun) {
				const est = Math.ceil(imgs.length / 8);
				for (let i = 0; i < Math.min(est, maxUnits - units.length); i++) {
					units.push({ type: 'visual', label: `${groupLabel} 第 ${i * 8 + 1}–${Math.min(imgs.length, (i + 1) * 8)} 页`, images: [] });
				}
			} else {
				const partUnits = await buildVisualContactSheets(imgs, {
					pagesPerSheet: 4, sheetsPerUnit: 2, maxUnits: maxUnits - units.length,
					labelPrefix: groupLabel, signal
				});
				units.push(...partUnits);
			}
		}

		return {
			sourceKind: st.isDirectory() ? 'image-dir' : ext.slice(1),
			detectedTitle,
			pageCount: allImages.length,
			units
		};
	} finally {
		if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
	}
}

/** 5. B 站 / YouTube 剧情视频（支持单链接与 B 站多 P 合集，复用图文总结服务） */
async function resolveBiliMultiParts(url, { allParts = false, parts = '', maxParts = 12, fetchImpl = fetch, signal } = {}) {
	let target = url;
	if (/^https?:\/\/b23\.tv\//i.test(target)) {
		const res = await fetchImpl(target, { method: 'HEAD', redirect: 'follow', signal: signal ?? AbortSignal.timeout(10_000) });
		if (res.url) target = res.url;
	}
	const bvMatch = target.match(/BV[0-9A-Za-z]{10}/);
	if (!bvMatch) return [{ url: target, label: '视频' }];
	const bvid = bvMatch[0];
	const baseUrl = `https://www.bilibili.com/video/${bvid}`;
	if (!allParts && !parts) {
		const pNum = new URL(target).searchParams.get('p');
		return [{ url: pNum ? `${baseUrl}?p=${pNum}` : baseUrl, label: pNum ? `P${pNum}` : '正片' }];
	}
	// 查询 B 站分 P 列表
	const infoRes = await fetchImpl(`https://api.bilibili.com/x/web-interface/view?bvid=${bvid}`, {
		headers: { 'user-agent': 'Mozilla/5.0' }, signal: signal ?? AbortSignal.timeout(10_000)
	});
	const info = infoRes.ok ? await infoRes.json() : null;
	const pages = Array.isArray(info?.data?.pages) ? info.data.pages : [];
	if (pages.length <= 1) return [{ url: baseUrl, label: info?.data?.title || '正片', videoTitle: info?.data?.title || '' }];

	let wanted = pages.map((p) => p.page);
	if (parts) {
		const set = new Set();
		for (const seg of String(parts).split(/[,，\s]+/).filter(Boolean)) {
			const r = seg.match(/^(\d+)-(\d+)$/);
			if (r) { for (let k = Number(r[1]); k <= Number(r[2]); k++) set.add(k); }
			else if (/^\d+$/.test(seg)) set.add(Number(seg));
		}
		if (set.size > 0) wanted = wanted.filter((p) => set.has(p));
	}
	return pages.filter((p) => wanted.includes(p.page)).slice(0, maxParts).map((p) => ({
		url: `${baseUrl}?p=${p.page}`,
		label: `P${p.page} ${String(p.part ?? '').trim()}`.trim(),
		videoTitle: info?.data?.title || ''
	}));
}

export async function extractVideoUrl(url, { allParts = false, parts = '', maxParts = 12, videoApiBase, dryRun = false, fetchImpl = fetch, signal, onProgress } = {}) {
	const items = await resolveBiliMultiParts(url, { allParts, parts, maxParts, fetchImpl, signal });
	const detectedTitle = items[0]?.videoTitle || '视频剧情';
	if (dryRun) {
		return {
			sourceKind: 'video-url',
			detectedTitle,
			partCount: items.length,
			units: items.map((it) => ({ type: 'text', label: it.label, text: `[待分析视频] ${it.url}` }))
		};
	}

	const base = videoSummarizerBase(videoApiBase);
	const units = [];
	for (let i = 0; i < items.length; i++) {
		if (signal?.aborted) throw new Error('任务已取消');
		const it = items[i];
		onProgress?.(i, items.length, `分析视频 ${it.label}`);
		const subRes = await fetchVideoService(fetchImpl, `${base}/api/submit`, {
			method: 'POST', headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ url: it.url, mode: 'storyboard', purpose: '', maxFrames: 128, maxSheets: 6 }),
			signal: signal ?? AbortSignal.timeout(30_000)
		});
		if (!subRes.ok) throw new Error(`视频服务提交失败（HTTP ${subRes.status}）`);
		const sub = await subRes.json();
		if (!sub?.id) throw new Error('视频服务未返回任务号');

		// 轮询等待图文总结（单 P 最多等 6 分钟）
		const deadline = Date.now() + 6 * 60_000;
		let job = null;
		while (Date.now() < deadline) {
			if (signal?.aborted) throw new Error('任务已取消');
			await new Promise((r) => setTimeout(r, 3000));
			const pollRes = await fetchVideoService(fetchImpl, `${base}/api/jobs/${encodeURIComponent(sub.id)}`, { signal: AbortSignal.timeout(15_000) });
			if (!pollRes.ok) continue;
			job = await pollRes.json();
			if (job.status === 'done' || job.status === 'error') break;
		}
		if (job?.status !== 'done') throw new Error(`视频分析失败：${job?.error ?? '超时'}`);

		const title = String(job.title || it.videoTitle || it.label).trim();
		const summary = String(job.summary ?? '').trim();
		const transcript = String(job.transcript ?? '').trim();
		const body = [
			`视频标题：${title}`,
			`分集：${it.label}`,
			summary ? `画面与剧情总结：\n${summary}` : '',
			transcript ? `台词转写节选：\n${transcript.slice(0, 3500)}` : ''
		].filter(Boolean).join('\n\n');

		if (summary || transcript.length >= 80) {
			units.push({ type: 'text', label: it.label, text: body });
		} else if (job.storyboard) {
			// 无摘要无字幕时拉分镜图交给视觉模型读画面
			const manifest = typeof job.storyboard === 'string' ? JSON.parse(job.storyboard) : job.storyboard;
			const count = Math.min(4, (manifest?.images ?? []).length);
			const images = [];
			for (let si = 0; si < count; si++) {
				const ir = await fetchVideoService(fetchImpl, `${base}/api/jobs/${encodeURIComponent(sub.id)}/storyboards/${si}.png`, { signal: AbortSignal.timeout(20_000) });
				if (ir.ok) images.push({ data: Buffer.from(await ir.arrayBuffer()).toString('base64'), mediaType: 'image/png', name: `sb-${si}.png` });
			}
			if (images.length > 0) units.push({ type: 'visual', label: it.label, text: body, images });
		}
	}

	return { sourceKind: 'video-url', detectedTitle, partCount: items.length, units };
}

/** 6. 本地视频文件（共用分镜提取器 + 可选 ASR 转写） */
export async function extractLocalVideoFile(filePath, { transcribe, signal, dryRun = false } = {}) {
	signal?.throwIfAborted();
	const { maxMiB } = getLocalVideoLimits();
	if (statSync(filePath).size > getLocalVideoMaxBytes()) throw new Error(`视频超过 ${maxMiB} MiB，无法分析`);
	const detectedTitle = basename(filePath, extname(filePath));
	if (dryRun) {
		return { sourceKind: 'local-video', detectedTitle, units: [{ type: 'visual', label: detectedTitle, images: [] }] };
	}
	const bytes = readFileSync(filePath);
	const { images, text } = await analyzeLocalVideo(bytes, { transcribe, signal, detailed: true });
	return {
		sourceKind: 'local-video',
		detectedTitle,
		units: [{
			type: images.length > 0 ? 'visual' : 'text',
			label: detectedTitle,
			text,
			images: images.map((img, i) => ({ data: img.data.toString('base64'), mediaType: img.mediaType, name: `frame-${i}.jpg` }))
		}]
	};
}

/** 7. 网页 / Wiki / 专栏 URL（防内网 SSRF） */
function isPrivateIp(ip) {
	if (!ip) return true;
	const clean = ip.replace(/^::ffff:/i, '');
	if (clean === '::1' || clean.startsWith('fc') || clean.startsWith('fd') || clean.startsWith('fe80:')) return true;
	const parts = clean.split('.').map(Number);
	if (parts.length !== 4 || parts.some(Number.isNaN)) return false;
	return parts[0] === 10 || parts[0] === 127 || parts[0] === 0 ||
		(parts[0] === 169 && parts[1] === 254) ||
		(parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) ||
		(parts[0] === 192 && parts[1] === 168);
}

export async function extractWebUrl(rawUrl, { unitChars = 4800, maxUnits = 40, dryRun = false, fetchImpl = fetch, signal } = {}) {
	const u = new URL(rawUrl);
	if (!['http:', 'https:'].includes(u.protocol)) throw new Error('仅支持 http/https 链接');
	if (isIP(u.hostname)) {
		if (isPrivateIp(u.hostname)) throw new Error('不允许抓取本机或内网地址');
	} else {
		const addrs = await lookup(u.hostname, { all: true }).catch(() => []);
		if (addrs.length === 0 || addrs.some((a) => isPrivateIp(a.address))) throw new Error('不允许抓取本机或内网地址');
	}
	if (dryRun) return { sourceKind: 'web-url', detectedTitle: u.hostname, units: [{ type: 'text', label: u.hostname, text: `[待抓取网页] ${rawUrl}` }] };
	const res = await fetchImpl(rawUrl, {
		headers: { 'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/126.0 Safari/537.36' },
		signal: signal ?? AbortSignal.timeout(20_000)
	});
	if (!res.ok) throw new Error(`抓取网页失败（HTTP ${res.status}）`);
	const html = (await res.text()).slice(0, 4 * 1024 * 1024);
	const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
	const detectedTitle = titleMatch ? stripHtml(titleMatch[1]).slice(0, 80) : u.hostname;
	const text = stripHtml(html);
	if (text.length < 40) throw new Error('网页正文内容过少，可能需登录或动态渲染');
	return {
		sourceKind: 'web-url',
		detectedTitle,
		units: splitTextIntoUnits(text, { baseLabel: detectedTitle, unitChars, maxUnits })
	};
}

/** 统一入口：自动识别本地文件 / 目录 / URL / 直接粘贴的长文本并提取阅读单元。 */
export async function extractContentSource({ source = '', rawText = '', ...opts }) {
	const s = String(source ?? '').trim();
	if (!s && rawText && String(rawText).trim()) {
		const text = String(rawText).trim();
		return {
			sourceKind: 'raw-text',
			detectedTitle: opts.title || '长文本',
			units: splitTextIntoUnits(text, { baseLabel: opts.arc || opts.title || '正文', ...opts })
		};
	}
	if (!s) throw new Error('请提供文件路径、目录、视频/网页链接或长文本');

	if (/^https?:\/\//i.test(s)) {
		const host = new URL(s).hostname;
		if (VIDEO_HOST_RE.test(host)) return extractVideoUrl(s, opts);
		return extractWebUrl(s, opts);
	}

	const abs = resolve(s);
	if (!existsSync(abs)) throw new Error(`找不到文件或目录：${abs}`);
	const st = statSync(abs);
	if (st.isDirectory()) {
		// 目录里是图片则按漫画/图集读，否则合并读其中的文本文件
		const imgs = walkImages(abs);
		if (imgs.length > 0) return extractComicArchiveOrDir(abs, opts);
		const textFiles = readdirSync(abs).filter((f) => TEXT_EXTS.has(extname(f).toLowerCase())).sort(naturalCmp);
		if (textFiles.length === 0) throw new Error('目录中没有可识别的文本或图片文件');
		const merged = textFiles.map((f) => `【${basename(f, extname(f))}】\n${decodeBuffer(readFileSync(join(abs, f)))}`).join('\n\n');
		return {
			sourceKind: 'text-dir',
			detectedTitle: basename(abs),
			units: splitTextIntoUnits(merged, { baseLabel: basename(abs), ...opts })
		};
	}

	const ext = extname(abs).toLowerCase();
	if (ext === '.pdf') return extractPdf(abs, opts);
	if (ext === '.epub') return extractEpub(abs, opts);
	if (ext === '.cbz' || ext === '.cbr' || ext === '.zip' || ext === '.rar') return extractComicArchiveOrDir(abs, opts);
	if (VIDEO_EXTS.has(ext)) return extractLocalVideoFile(abs, opts);
	if (IMAGE_EXTS.has(ext)) {
		const units = opts.dryRun
			? [{ type: 'visual', label: basename(abs), images: [] }]
			: await buildVisualContactSheets([abs], { pagesPerSheet: 1, sheetsPerUnit: 1, maxUnits: 1, labelPrefix: basename(abs, ext), signal: opts.signal });
		return { sourceKind: 'image', detectedTitle: basename(abs, ext), pageCount: 1, units };
	}
	if (TEXT_EXTS.has(ext) || !ext) return extractTextFile(abs, opts);
	throw new Error(`暂不支持的文件类型：${ext}`);
}
