/**
 * stickers.js —— 收藏别人发的表情包。
 *
 * 网关把每轮转进会话的图片（字节 + 是不是表情）记在这里；模型在回复里写一行 [收藏表情:名字]，
 * 就把这轮（或最近 10 分钟内）对方发的那张表情存到工作区 _stickers/名字.扩展名，以后能用 ![名字](_stickers/…) 发。
 * 同一张图（sha1）只存一次；每天最多存 perDay 张；_stickers 里最多 300 张。
 * _stickers 目录里的文件本身就是本体：主人自己放进去的图也在面板清单里（不写 kv），能改名、能删。
 */
import { splitStickerSheet } from './sticker-sheet.js';
import { civilDate } from './civil-time.js';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, extname, join, resolve } from 'node:path';
import { getKv, setKv } from './storage/kv.js';
import { blobToF32, normalizeToBlob } from './retrieval.js';

/**
 * `[收藏表情:得意猫|得意,猫]` —— 竖线后面是标签（可选，逗号 / 顿号分隔）。
 * 只写名字（`[收藏表情:得意猫]`）也照旧能用，标签留空。
 */
export const COLLECT_RE = /\[(?:收藏表情|存表情)\s*[:：]\s*([^\]\n|｜]{1,30})(?:[|｜]([^\]\n]{1,60}))?\]/g;
/** 标签个数 / 每个标签的字数上限。 */
const TAG_MAX = 6;
const TAG_LEN = 8;
/** 没标签的老记录共用这一个空数组（不每个都 new 一个）。 */
const EMPTY_TAGS = Object.freeze([]);
const RECENT_MS = 10 * 60_000;
const DIR_CAP = 300;
const EXT = { 'image/png': 'png', 'image/gif': 'gif', 'image/jpeg': 'jpg', 'image/webp': 'webp' };
const IMAGE_EXT = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp']);

/** 同一个工作区？路径写法可能不一样（相对 / 绝对），比绝对路径。 */
const sameWs = (a, b) => {
	const x = String(a ?? ''); const y = String(b ?? '');
	if (x === '' || y === '') return false;
	try { return resolve(x) === resolve(y); } catch { return x === y; }
};

/**
 * OneBot 的 summary 里哪些是废话。
 * 实测 5 张收藏里 3 张是 `[动画表情]`——这种当标签等于没标签，还占位。
 */
const SUMMARY_NOISE = new Set(['动画表情', '表情', '图片', '表情图', '其他', '未知', 'mface', 'face', 'image']);

/**
 * 从 OneBot 的 summary 里捡标签：`[可以可以]` → `['可以可以']`，`[动画表情]` → `[]`。
 * 白捡的，不用额外调模型。捡不到就返回空数组，调用方自己决定要不要退。
 */
export function tagsFromSummary(summary) {
	const raw = String(summary ?? '').trim().replace(/^[\[［]|[\]］]$/g, '').trim();
	if (raw === '' || SUMMARY_NOISE.has(raw.toLowerCase())) return [];
	// 一句话的 summary（`[柴犬笑]`）当标签；太长或带标点的不要（那是描述不是标签）
	if ([...raw].length > TAG_LEN || /[，。！？!?,.\s]/.test(raw)) return [];
	return [raw];
}

/**
 * 拿表情的「感觉」去和库里每张比，返回最像的几张（按相似度降序）。
 *
 * 为什么要 top-N 而不是 top-1：实测同一感觉下「小兔ok」和「兔子OK」两张都对，
 * 精确取第一张会让每次都是同一张。V1 实测 top3 命中 6/6，所以候选池 5 张够。
 *
 * @param {{vec: Float32Array, pool: Array<{file: string, vec: Float32Array}>}} p
 * @returns {Array<{file: string, sim: number}>}
 */
export function rankByFeel({ vec, pool, top = 5 }) {
	const sims = [];
	for (const one of pool) {
		if (!one.vec || one.vec.length !== vec.length) continue;
		let s = 0;
		for (let i = 0; i < vec.length; i++) s += vec[i] * one.vec[i];
		sims.push({ file: one.file, sim: s });
	}
	sims.sort((a, b) => b.sim - a.sim);
	return sims.slice(0, Math.max(1, top));
}

const normFeel = (s) => String(s ?? '').toLowerCase()
	.replace(/\.(png|jpe?g|gif|webp)$/i, '')
	.replace(/[\s\-_.,，。！？!?:：;；、/\\()（）\[\]【】'"`]+/g, '');
const FEEL_STOP_CHARS = new Set([...'了的啊呀呢吧嘛着过个一不很太也在有这那是我你他她它人小大']);

function charBigrams(s) {
	const chars = [...s];
	const out = new Set();
	for (let i = 0; i < chars.length - 1; i++) out.add(chars[i] + chars[i + 1]);
	return out;
}

/**
 * 纯本地词面/标签匹配（不依赖向量模型，覆盖工作区全部真实存在的表情包）。
 * 既用于无向量/嵌入超时兜底，也用于 `@比心`、`@得意` 等明确标签的零延迟命中。
 * @param {{feel: string, items: Array<{file: string, tags?: string[], summary?: string}>, top?: number}} p
 * @returns {Array<{file: string, score: number}>}
 */
export function rankByLexical({ feel, items, top = 5 }) {
	const raw = String(feel ?? '').trim();
	const q = normFeel(raw);
	if (q === '') return [];
	const parts = raw.split(/[\s,，、/|+]+/).map(normFeel).filter(Boolean);
	const qBigrams = charBigrams(q);
	const qChars = new Set([...q]);
	const scored = [];
	for (const item of items ?? []) {
		const file = String(item?.file ?? '');
		if (file === '') continue;
		const base = normFeel(file);
		const tags = (Array.isArray(item.tags) ? item.tags : []).map(normFeel).filter(Boolean);
		const summary = normFeel(tagsFromSummary(item.summary).join(''));
		let score = 0;
		// 1. 精确命中标签或文件名基名
		if (tags.includes(q) || (base !== '' && base === q)) score = Math.max(score, 100);
		// 2. 子串包含（标签优先于文件名）
		for (const t of tags) {
			if (t.includes(q) || (t.length >= 2 && q.includes(t))) {
				score = Math.max(score, 75 + Math.min(q.length, t.length));
			}
			for (const p of parts) {
				if (p.length >= 2 && (t === p || t.includes(p) || (t.length >= 2 && p.includes(t)))) {
					score = Math.max(score, 68 + Math.min(p.length, t.length));
				}
			}
		}
		if (base !== '' && (base.includes(q) || (base.length >= 2 && q.includes(base)))) {
			score = Math.max(score, 65 + Math.min(q.length, base.length));
		}
		for (const p of parts) {
			if (p.length >= 2 && base.includes(p)) score = Math.max(score, 58 + Math.min(p.length, 8));
		}
		if (summary !== '' && (summary === q || summary.includes(q) || (summary.length >= 2 && q.includes(summary)))) {
			score = Math.max(score, 55);
		}
		// 3. 2-gram 与多字重合兜底（处理「比心眼」「拍拍头」这类近词组合）
		if (score === 0) {
			const hay = [base, ...tags, summary].filter(Boolean).join(' ');
			let biHits = 0;
			for (const bg of qBigrams) if (hay.includes(bg)) biHits++;
			if (biHits > 0) {
				score = 25 + biHits * 15;
			} else if (qChars.size >= 2) {
				let chHits = 0;
				for (const ch of qChars) if (hay.includes(ch)) chHits++;
				if (chHits >= 2) {
					score = 10 + chHits * 5;
				} else if (chHits === 1) {
					// 常见 2-3 字情绪近词（如「困倦」命中标签「困了」、「笑死」命中「大笑」）
					for (const ch of qChars) {
						if (FEEL_STOP_CHARS.has(ch)) continue;
						if (tags.some((t) => t.length <= 4 && t.includes(ch))) {
							score = 12;
							break;
						}
					}
				}
			} else if (qChars.size === 1 && hay.includes(q)) {
				score = 15;
			}
		}
		if (score > 0) scored.push({ file, score });
	}
	scored.sort((a, b) => b.score - a.score || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
	return scored.slice(0, Math.max(1, top));
}

/**
 * 回复里的「按感觉挑」写法：`![想表达的感觉](_stickers/@感觉)`。
 * 取出来换成真文件名。没写 `@` 的（正常 `_stickers/兔子OK.gif`）原样不动。
 * @returns {{text: string, feels: Array<{whole: string, feel: string}>}}
 */
export function parseFeelRefs(text) {
	const feels = [];
	const out = String(text ?? '').replace(
		/!\[([^\]\n]*)\]\(\s*_stickers[\\/]@([^)\s]+)\s*\)/g,
		(whole, alt, feel) => { feels.push({ whole, alt: String(alt ?? '').trim(), feel: String(feel).trim() }); return whole; }
	);
	return { text: out, feels };
}

/** 标签串 → 干净的标签数组（去重、限个数和字数）。 */
export function stickerTags(raw) {
	const out = [];
	for (const one of String(raw ?? '').split(/[,，、;；\s]+/)) {
		const t = one.trim().slice(0, TAG_LEN);
		if (t !== '' && !out.includes(t)) out.push(t);
		if (out.length >= TAG_MAX) break;
	}
	return out;
}

/**
 * 回复里的 [收藏表情:名字|标签] 抠出来（发出去的文字里去掉）。
 * @returns {{text: string, items: Array<{name: string, tags: string[]}>, names: string[]}}
 */
export function parseCollect(text) {
	const items = [];
	const out = String(text ?? '').replace(COLLECT_RE, (_m, name, tags) => {
		const n = String(name ?? '').trim();
		if (n !== '') items.push({ name: n, tags: stickerTags(tags) });
		return '';
	})
		.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
	// names 是老接口（调用方按名字取），保留避免改动扩散
	return { text: out, items, names: items.map((x) => x.name) };
}

/** 文件名用的名字：去掉路径符号和空白，≤20 字。 */
export function stickerName(raw) {
	const s = [...String(raw ?? '').trim().replace(/\.(png|jpe?g|gif|webp)$/i, '').replace(/[\\/:*?"<>|\s.\u0000-\u001f]+/g, '').replace(/^_+/, '')].slice(0, 20).join('');
	return s;
}

export function stickerConfig(raw) {
	const v = raw ?? {};
	const n = Number(v.perDay);
	const listed = Number(v.biliPanelListed);
	return {
		collect: v.collect !== false,
		perDay: Number.isFinite(n) ? Math.min(100, Math.max(0, Math.floor(n))) : 10,
		// B站 私信平台表情面板（默认关）
		biliPanel: v.biliPanel === true,
		biliPanelListed: Number.isFinite(listed) ? Math.min(60, Math.max(0, Math.floor(listed))) : 30
	};
}

// EmbeddingClient 每次请求都会热读配置。未指定模型的入口也要按当前模型隔离。
function stickerModel(embedder, requested) {
	if (!embedder) return null;
	const cfg = embedder.getConfig?.();
	if (cfg?.enabled === false || (requested && cfg?.model != null && cfg.model !== requested)) return null;
	return cfg?.model ?? requested;
}

const hasVector = (row, model) => row.vecModel === model && typeof row.vec === 'string' && row.vec !== '';

export class StickerBox {
	/**
	 * @param {object} deps
	 * @param {import('node:sqlite').DatabaseSync} deps.db
	 * @param {() => ReturnType<typeof stickerConfig>} deps.getConfig
	 */
	constructor({ db, getConfig, log }) {
		Object.assign(this, { db, getConfig });
		this.log = log ?? (() => {});
		this.recent = new Map(); // sessionId → [{ bytes, mediaType, sticker, summary, from, at }]
	}

	/** 网关：这轮转进会话的一张图。 */
	remember(sessionId, img) {
		if (!img?.bytes || !EXT[img.mediaType]) return;
		const list = (this.recent.get(sessionId) ?? []).filter((x) => Date.now() - x.at < RECENT_MS);
		list.push({ ...img, at: Date.now() });
		this.recent.set(sessionId, list.slice(-4));
		if (this.recent.size > 200) this.recent.delete(this.recent.keys().next().value);
	}

	collected() {
		return getKv(this.db, 'stickers.collected', []) ?? [];
	}

	/**
	 * 把一批表情的「标签串」嵌成向量存起来（向量塞 kv，实测 300 条 1.62MB / 读 4ms）。
	 * 失败就当没有——出站时按文件名降级，不影响别的。
	 * @returns {Promise<number>} 成功打上向量的条数
	 */
	async embedStickers(workspacePath, embedder, { model = '', timeoutMs = 15_000, signal } = {}) {
		model = stickerModel(embedder, model);
		if (model === null) return 0;
		const all = this.collected();
		const todo = all.filter((x) => sameWs(x.workspacePath, workspacePath) &&
			x.tags?.length && !hasVector(x, model));
		if (todo.length === 0) return 0;
		let n = 0;
		const batchSize = 16;
		for (let start = 0; start < todo.length; start += batchSize) {
			if (signal?.aborted || stickerModel(embedder, model) !== model) break;
			const chunk = todo.slice(start, start + batchSize);
			const texts = chunk.map((x) => x.tags.join('、'));
			const r = await embedder.embed(texts, { timeoutMs, signal });
			if (!r?.vectors || signal?.aborted || stickerModel(embedder, model) !== model) break;
			// 网络等待期间可能新增、删除、改名或改标签，只合并仍匹配的向量。
			const current = this.collected();
			let changed = false;
			for (const [i, original] of chunk.entries()) {
				const one = current.find(x => (original.hash ? x.hash === original.hash : x.file === original.file) && sameWs(x.workspacePath, workspacePath)
					&& x.tags?.join('、') === texts[i]);
				if (!one || one.vecModel !== original.vecModel || one.vec !== original.vec) continue;
				const v = r.vectors[i];
				if (!v) continue;
				one.vec = normalizeToBlob(v).toString('base64');
				one.vecModel = model;
				changed = true;
				n++;
			}
			if (changed) setKv(this.db, 'stickers.collected', current);
		}
		return n;
	}

	/**
	 * 回复正文里的 `![感觉](_stickers/@感觉)` 换成真文件名。
	 * 认不出来的整段去掉（别让 `@xxx` 原样漏到她的话里）。
	 * @returns {Promise<{text: string, resolved: Array<{feel: string, file: string|null}>}>}
	 */
	async resolveFeelRefs(text, workspacePath, embedder, { model = '' } = {}) {
		const parsed = parseFeelRefs(text);
		if (parsed.feels.length === 0) return { text: parsed.text, resolved: [] };
		let out = parsed.text;
		const resolved = [];
		for (const one of parsed.feels.slice(0, 2)) {
			let r = await this.pickByFeel(workspacePath, one.feel, embedder, { model, top: 5 });
			if (!r.ok && one.alt && one.alt !== one.feel) {
				r = await this.pickByFeel(workspacePath, one.alt, embedder, { model, top: 5 });
			}
			resolved.push({ feel: one.feel, file: r.ok ? r.file : null });
			out = out.split(one.whole).join(r.ok ? `![${one.feel}](_stickers/${r.file})` : '');
		}
		return { text: out.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim(), resolved };
	}

	/**
	 * 她说「想发个什么感觉的」→ 找出最像的那张。
	 * 优先使用向量相似度（缺向量时懒补 embedStickers），若精确命中标签或向量不可用则走本地词面/标签兜底，
	 * 覆盖工作区全部真实存在的表情包（不限于提示词前 32 张）。
	 * @returns {Promise<{ok: boolean, file?: string, reason?: string, candidates?: string[], mode?: 'lexical'|'vector'}>}
	 */
	async pickByFeel(workspacePath, feel, embedder, { model = '', avoid = [], top = 5 } = {}) {
		const want = String(feel ?? '').trim();
		if (want === '') return { ok: false, reason: '没说要什么感觉' };
		const existingItems = this.list(workspacePath).filter((x) => x.exists && sameWs(x.workspacePath, workspacePath));
		if (existingItems.length === 0) return { ok: false, reason: '还没有表情包' };
		const existingFiles = new Set(existingItems.map((x) => x.file));
		const limit = Math.max(top, 1);
		const lexRanked = rankByLexical({ feel: want, items: existingItems, top: limit });
		// 精确命中标签或文件名基名（score >= 100）：零延迟直接返回，不必等远程嵌入
		if (lexRanked.length > 0 && lexRanked[0].score >= 100) {
			const fresh = lexRanked.filter((x) => !avoid.includes(x.file));
			const pick = (fresh.length > 0 ? fresh : lexRanked)[0];
			if (pick) return { ok: true, file: pick.file, candidates: lexRanked.map((x) => x.file), mode: 'lexical' };
		}
		if (embedder) {
			try {
				const ranked = await this.#rankStickers(workspacePath, existingFiles, want, embedder, model, limit);
				const fresh = ranked.filter((x) => !avoid.includes(x.file));
				const pick = (fresh.length > 0 ? fresh : ranked)[0];
				if (pick) return { ok: true, file: pick.file, candidates: ranked.map((x) => x.file), mode: 'vector' };
			} catch { /* 嵌入失败继续走词面兜底 */ }
		}
		if (lexRanked.length > 0) {
			const fresh = lexRanked.filter((x) => !avoid.includes(x.file));
			const pick = (fresh.length > 0 ? fresh : lexRanked)[0];
			if (pick) return { ok: true, file: pick.file, candidates: lexRanked.map((x) => x.file), mode: 'lexical' };
		}
		return { ok: false, reason: embedder ? '没找到像的表情' : '没找到像的表情（未配嵌入模型）' };
	}

	async #rankStickers(workspacePath, existingFiles, want, embedder, model, top) {
		model = stickerModel(embedder, model);
		if (model === null) return [];
		const eligible = x => x.tags?.length && existingFiles.has(x.file) && sameWs(x.workspacePath, workspacePath);
		const rows = this.collected().filter(eligible);
		if (!rows.length) return [];
		// 补打与查询共用一次选图的等待预算。预热只完成一半时，先补齐再排名。
		const signal = AbortSignal.timeout(2500);
		const missing = x => eligible(x) && !hasVector(x, model);
		if (rows.some(missing)) {
			await this.embedStickers(workspacePath, embedder, { model, signal });
			if (signal.aborted || stickerModel(embedder, model) !== model || this.collected().some(missing)) return [];
		}
		const r = await embedder.embed([want], { timeoutMs: 2500, signal });
		if (!r?.vectors?.[0] || signal.aborted || stickerModel(embedder, model) !== model) return [];
		const pool = this.collected()
			.filter(x => eligible(x) && hasVector(x, model))
			.map(x => ({ file: x.file, vec: blobToF32(Buffer.from(x.vec, 'base64')) }));
		return rankByFeel({ vec: blobToF32(normalizeToBlob(r.vectors[0])), pool, top });
	}

	/**
	 * 面板清单：收藏记录（含文件已经没了的）+ 当前工作区里主人自己放进 _stickers 的图。
	 * 目录里的图不写 kv、不定时扫，面板打开时现算。
	 * @returns {{file: string, workspacePath: string, from: string, summary: string, tags: string[], at: number, exists: boolean, tracked: boolean}[]}
	 */
	list(workspacePath) {
		const ws = String(workspacePath ?? '').trim();
		const rows = this.collected();
		const items = rows.map((x) => ({
			file: x.file, workspacePath: x.workspacePath, from: x.from ?? '', summary: x.summary ?? '',
			tags: Array.isArray(x.tags) ? x.tags : EMPTY_TAGS, at: x.at ?? 0,
			exists: existsSync(join(x.workspacePath, '_stickers', x.file)), tracked: true
		}));
		if (ws === '') return items;
		const known = new Set(rows.filter((x) => sameWs(x.workspacePath, ws)).map((x) => x.file));
		let names = [];
		try { names = readdirSync(join(ws, '_stickers')); } catch { return items; }
		for (const name of names) {
			if (known.has(name) || !IMAGE_EXT.has(extname(name).slice(1).toLowerCase())) continue;
			let at = 0;
			try { at = statSync(join(ws, '_stickers', name)).mtimeMs; } catch { /* 读不到就当没有 */ }
			items.push({ file: name, workspacePath: ws, from: '主人放的', summary: '', tags: EMPTY_TAGS, at, exists: true, tracked: false });
		}
		return items;
	}

	/**
	 * 改名字：文件真的在 _stickers 里才改；撞名直接拒绝（不自动加序号）；收藏记录里的文件名跟着改，主人自己放的不写 kv。
	 * @returns {{ok: boolean, file?: string, reason?: string}}
	 */
	rename(file, newName, workspacePath) {
		const ws = String(workspacePath ?? '');
		const old = basename(String(file ?? ''));
		if (old === '') return { ok: false, reason: '没有这张' };
		const all = this.collected();
		const hit = all.find((x) => x.file === old && sameWs(x.workspacePath, ws));
		const dir = join(hit?.workspacePath ?? ws, '_stickers');
		const from = join(dir, old);
		if (!existsSync(from)) return { ok: false, reason: '没有这张' };
		const ext = extname(old).slice(1).toLowerCase();
		if (!IMAGE_EXT.has(ext)) return { ok: false, reason: '只支持图片文件' };
		const base = stickerName(basename(String(newName ?? '')));
		if (base === '') return { ok: false, reason: '名字不能用' };
		const target = `${base}.${ext}`;
		if (target === old) return { ok: true, file: old };
		if (existsSync(join(dir, target))) return { ok: false, reason: '已经有同名了' };
		try { renameSync(from, join(dir, target)); } catch { return { ok: false, reason: '改名失败' }; }
		if (hit) {
			hit.file = target;
			setKv(this.db, 'stickers.collected', all.slice(0, DIR_CAP));
		}
		return { ok: true, file: target };
	}

	/**
	 * 存最近一张（优先表情）为 名字.扩展名。
	 * @returns {{ok: boolean, file?: string, reason?: string}}
	 */
	collect(sessionId, rawName, workspacePath, { from = '', tags = [] } = {}) {
		const cfg = this.getConfig();
		if (!cfg.collect) return { ok: false, reason: '收藏表情包关着' };
		const name = stickerName(rawName);
		if (name === '') return { ok: false, reason: '名字不能用' };
		const list = (this.recent.get(sessionId) ?? []).filter((x) => Date.now() - x.at < RECENT_MS);
		const img = [...list].reverse().find((x) => x.sticker);
		if (!img) return { ok: false, reason: '最近没有能存的表情' };
		const day = civilDate(Date.now());
		const today = getKv(this.db, `stickers.day.${day}`, 0) ?? 0;
		if (today >= cfg.perDay) return { ok: false, reason: '今天存够了' };
		const hash = createHash('sha1').update(img.bytes).digest('hex');
		const all = this.collected();
		const dup = all.find((x) => x.hash === hash && sameWs(x.workspacePath, workspacePath));
		if (dup && existsSync(join(workspacePath, '_stickers', dup.file))) return { ok: false, reason: `已经存过了（${dup.file}）`, file: dup.file };
		const dir = join(workspacePath, '_stickers');
		mkdirSync(dir, { recursive: true });
		if (readdirSync(dir).length >= DIR_CAP) return { ok: false, reason: '表情包太多了，先删几张' };
		let file = `${name}.${EXT[img.mediaType]}`;
		for (let i = 2; existsSync(join(dir, file)); i++) file = `${name}${i}.${EXT[img.mediaType]}`;
		writeFileSync(join(dir, file), img.bytes);
		setKv(this.db, `stickers.day.${day}`, today + 1);
		// 她自己没给标签就白捡 summary 的（`[可以可以]` → 标签；`[动画表情]` → 空）
		const clean = stickerTags(Array.isArray(tags) ? tags.join(',') : tags);
		const fromSummary = clean.length === 0 ? tagsFromSummary(img.summary) : [];
		const useTags = clean.length > 0 ? clean : fromSummary;
		all.unshift({
			file, hash, workspacePath, from: String(from).slice(0, 24), summary: String(img.summary ?? '').slice(0, 30),
			tags: useTags, tagsBy: useTags.length > 0 ? (clean.length > 0 ? 'self' : 'summary') : '', at: Date.now()
		});
		setKv(this.db, 'stickers.collected', all.slice(0, DIR_CAP));
		this.recent.set(sessionId, list.filter((x) => x !== img));
		return { ok: true, file, tags: useTags };
	}

	/** 仅接收绘图工具刚生成的四格。异步解码结束后再检查本轮授权。 */
	async importSheet({ bytes, workspacePath, items, authorized }) {
		if (!workspacePath || items?.length !== 4 || !authorized()) return [];
		const pieces = await splitStickerSheet(bytes);
		if (!authorized()) return [];
		return pieces.map((piece, i) => {
			try {
				return this.importImage({ bytes: piece, mediaType: 'image/png', workspacePath, from: '自绘',
					name: items[i].name, summary: items[i].summary, tags: items[i].tags });
			} catch { return { ok: false, reason: '表情库写入失败' }; }
		});
	}

	/**
	 * 导入一张现成的表情（麦麦的表情包库）：不占每天收藏的额度，同一张图（sha1）不重复存，_stickers 满了就停。
	 * @returns {{ok: boolean, file?: string, reason?: string, dup?: boolean}}
	 */
	importImage({ bytes, mediaType, name, workspacePath, from = '', summary = '', tags = [] }) {
		if (!bytes || !EXT[mediaType]) return { ok: false, reason: '不是支持的图片格式' };
		const base = stickerName(name) || 'sticker';
		const hash = createHash('sha1').update(bytes).digest('hex');
		const all = this.collected();
		const dup = all.find((x) => x.hash === hash && sameWs(x.workspacePath, workspacePath));
		if (dup && existsSync(join(workspacePath, '_stickers', dup.file))) return { ok: false, dup: true, reason: `已经有了（${dup.file}）`, file: dup.file };
		const dir = join(workspacePath, '_stickers');
		mkdirSync(dir, { recursive: true });
		if (readdirSync(dir).length >= DIR_CAP) return { ok: false, full: true, reason: '表情包太多了，先删几张' };
		let file = `${base}.${EXT[mediaType]}`;
		for (let i = 2; existsSync(join(dir, file)); i++) file = `${base}${i}.${EXT[mediaType]}`;
		const clean = stickerTags(Array.isArray(tags) ? tags.join(',') : tags);
		const fromSummary = clean.length === 0 ? tagsFromSummary(summary) : [];
		const useTags = clean.length > 0 ? clean : fromSummary;
		all.unshift({
			file, hash, workspacePath, from: String(from).slice(0, 24), summary: String(summary).slice(0, 30),
			tags: useTags, tagsBy: useTags.length > 0 ? (clean.length > 0 ? 'self' : 'summary') : '', at: Date.now()
		});
		const target = join(dir, file);
		writeFileSync(target, bytes, { flag: 'wx' });
		try { setKv(this.db, 'stickers.collected', all.slice(0, DIR_CAP)); }
		catch (error) {
			try { unlinkSync(target); } catch { /* 原始错误优先 */ }
			throw error;
		}
		return { ok: true, file, tags: useTags };
	}

	/** 设置页删一张：收藏的和主人自己放的都能删；文件已经没了就把收藏记录也删掉。 */
	remove(file, workspacePath) {
		const ws = String(workspacePath ?? '');
		const name = basename(String(file ?? ''));
		if (name === '') return false;
		const all = this.collected();
		const hit = all.find((x) => x.file === name && sameWs(x.workspacePath, ws));
		const path = join(hit?.workspacePath ?? ws, '_stickers', name);
		if (!hit && !existsSync(path)) return false;
		try { unlinkSync(path); } catch { /* 已经没了 */ }
		if (hit) setKv(this.db, 'stickers.collected', all.filter((x) => x !== hit));
		return true;
	}
}

export function onlyStickerRefs(text) {
	return /^(?:!\[[^\]\r\n]*\]\(_stickers[/\\][^()/\\\r\n]+\)\s*){1,2}$/.test(parseCollect(text).text.trim());
}

// Repair a standalone sticker shorthand only against our published sticker list.
export function normalizeStickerLine(text, stickers) {
	return text.replace(/^[ \t]*_?贴纸[/／]([^\s/／\\[\]()]+)[ \t]*$/gm,
		(_line, candidate) => {
			const name = candidate.replace(/_$/, '');
			const file = stickers.find(item => item === name || item.slice(0, -extname(item).length) === name);
			return file ? `![表情](_stickers/${file})` : '';
		});
}
