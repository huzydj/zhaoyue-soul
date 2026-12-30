/**
 * gifsheet.js —— 动图（gif / 动 webp）抽几帧拼成一张静态图。
 *
 * 为什么要这个：QQ 发来的表情包一半是动图，模型一次只能看一张静态图，
 * 只给第一帧就只看到开头——「乖宝」那张 30 帧，最后一帧是核爆，光看第一帧
 * 就是个乖巧的白毛，整段笑点全丢了。这里按时间均匀抽 9 帧，从左到右、
 * 从上到下拼成一张，再告诉模型抽了几帧、总共多长，看图和文字对得上。
 *
 * sharp 走宿主自带的（app/node_modules/sharp），轮子不重复装。
 * 找不到 sharp、读不出来、不是多帧：返回 null，调用方照旧发原来那张。
 */
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

/** 抽几帧。9 帧 3x3，一张图看完一个动作。 */
export const MAX_FRAMES = 9;
/** 每格边长（像素）和格间距。 */
const CELL = 180;
const GAP = 6;
/** 拼出来的图超过这个大小就不用（1.5 MB，再怎么也比原图小）。 */
const MAX_SHEET_BYTES = 1536 * 1024;

let sharpPromise = null;

/** 找一个能用的 sharp：环境变量指过来的 → 宿主 node_modules → 普通 import。 */
function loadSharp() {
	sharpPromise ??= (async () => {
		const tryPath = async (p) => {
			try {
				const m = await import(pathToFileURL(p).href);
				const s = m?.default ?? m;
				return typeof s === 'function' ? s : null;
			} catch { return null; }
		};
		const trySpec = async (from, spec) => {
			try {
				const resolved = createRequire(from).resolve(spec);
				return await tryPath(resolved);
			} catch { return null; }
		};
		const fromEnv = String(process.env.FISH_SOUL_SHARP ?? '').trim();
		if (fromEnv !== '') {
			for (const p of [join(fromEnv, 'dist', 'index.cjs'), join(fromEnv, 'lib', 'index.js')]) {
				if (!existsSync(p)) continue;
				const s = await tryPath(p);
				if (s) return s;
			}
		}
		// 从入口脚本（dsh 的 bin.js）往上找 node_modules/sharp，宿主装在哪都能摸到
		let dir = '';
		try { dir = dirname(process.argv[1] ?? ''); } catch { dir = ''; }
		for (let i = 0; dir !== '' && i < 8; i++) {
			const marker = join(dir, 'package.json');
			if (existsSync(marker)) {
				const s = await trySpec(marker, 'sharp');
				if (s) return s;
			}
			const parent = dirname(dir);
			if (parent === dir) break;
			dir = parent;
		}
		return await trySpec(process.cwd() + '/package.json', 'sharp') ?? await trySpec(import.meta.url, 'sharp');
	})().catch(() => null);
	return sharpPromise;
}

/** 每帧多少毫秒（gif 的 delay 数组；webp 不一定有）。 */
function totalDelay(meta) {
	const delays = Array.isArray(meta?.delay) ? meta.delay : [];
	const sum = delays.reduce((a, b) => a + (Number(b) > 0 ? Number(b) : 0), 0);
	return Number.isFinite(sum) ? sum : 0;
}

/**
 * 动图 → 抽帧拼图。
 * @param {Buffer} bytes 原图
 * @param {{max?: number, log?: (level: string, msg: string) => void}} [opts]
 * @returns {Promise<{bytes: Buffer, pages: number, sampled: number, durationMs: number} | null>}
 */
export async function animatedSheet(bytes, { max = MAX_FRAMES, log = () => {} } = {}) {
	if (!Buffer.isBuffer(bytes) || bytes.length === 0) return null;
	const sharp = await loadSharp();
	if (sharp === null) { log('warn', '[fish-soul] 没有 sharp，动图按一帧发'); return null; }
	let meta;
	try {
		meta = await sharp(bytes, { animated: true }).metadata();
	} catch (error) {
		log('warn', `[fish-soul] 读动图失败：${String(error instanceof Error ? error.message : error)}`);
		return null;
	}
	const pages = Number(meta?.pages ?? 1);
	const pageWidth = Number(meta?.width ?? 0);
	const pageHeight = Number(meta?.pageHeight ?? 0);
	if (!Number.isFinite(pages) || pages < 2 || pageWidth <= 0 || pageHeight <= 0) return null;

	const count = Math.min(pages, Math.max(2, max));
	const picks = [];
	for (let i = 0; i < count; i++) picks.push(Math.round((i * (pages - 1)) / (count - 1)));

	// 每帧按原比例缩进 CELL×CELL 的格子
	const frames = [];
	for (const page of picks) {
		try {
			const frame = await sharp(bytes, { page, pages: 1 })
				.resize(CELL, CELL, { fit: 'contain', background: { r: 255, g: 255, b: 255, alpha: 1 } })
				.png()
				.toBuffer();
			frames.push(frame);
		} catch (error) {
			log('warn', `[fish-soul] 抽第 ${page} 帧失败：${String(error instanceof Error ? error.message : error)}`);
		}
	}
	if (frames.length < 2) return null;

	const cols = 3;
	const rows = Math.ceil(frames.length / cols);
	const width = cols * CELL + (cols + 1) * GAP;
	const height = rows * CELL + (rows + 1) * GAP;
	const layers = frames.map((input, i) => ({
		input,
		left: GAP + (i % cols) * (CELL + GAP),
		top: GAP + Math.floor(i / cols) * (CELL + GAP)
	}));
	let out;
	try {
		out = await sharp({ create: { width, height, channels: 4, background: { r: 255, g: 255, b: 255, alpha: 1 } } })
			.composite(layers)
			.png()
			.toBuffer();
	} catch (error) {
		log('warn', `[fish-soul] 拼动图帧失败：${String(error instanceof Error ? error.message : error)}`);
		return null;
	}
	if (out.length > MAX_SHEET_BYTES) { log('warn', `[fish-soul] 动图帧拼图 ${(out.length / 1048576).toFixed(1)} MB，太大不发`); return null; }
	return { bytes: out, pages, sampled: frames.length, durationMs: totalDelay(meta) };
}

/** 抽帧拼图旁边配的一句话（模型看字和图对得上，不用猜顺序）。 */
export function sheetNote({ pages, sampled, durationMs }) {
	const secs = durationMs > 0 ? `，约 ${(durationMs / 1000).toFixed(1)} 秒` : '';
	return `（这是动图，共 ${pages} 帧${secs}。上面那张是从左到右、从上到下按时间顺序抽的 ${sampled} 帧）`;
}
