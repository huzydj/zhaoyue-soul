import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { grabMontage } from '@zhaoyue-soul/core/channel-kit';

// 抖音的 CDN 校验 referer，而且 UA 要求是完整浏览器串（实测空 UA 会被 403）
const DOUYIN_REFERER = 'https://www.douyin.com/';
const DOUYIN_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36';

/**
 * 抖音抽帧：play_addr 直链 → ffmpeg 远程抽帧 → base64。
 *
 * play_addr.url_list 里常有多个备份域名，逐个试（有的是 403 有的是超时）。
 * 和 B站 那条一样：任何一步失败都抛错，调用方自己决定要不要退回纯文字。
 *
 * @param {string[]} urls play_addr.url_list
 * @param {{dir?:string, seconds?:number, step?:number, signal?:AbortSignal, id?:string}} o
 * @returns {Promise<{data:string, mediaType:string, name:string, bytes:number}>}
 */
export async function douyinFrames(urls, { dir, seconds, step, durationMs = 0, signal, id = 'video' } = {}) {
	const list = (Array.isArray(urls) ? urls : []).filter((u) => typeof u === 'string' && u !== '');
	if (list.length === 0) throw new Error('没有播放地址');
	const work = dir ?? join(tmpdir(), 'fish-soul-frames');
	mkdirSync(work, { recursive: true });
	const out = join(work, `dy-${id}-${Date.now()}.jpg`);
	// 抖音的视频普遍很短（15~60 秒）。固定按 60 秒取 9 格，短视频会只出 2~3 格、
	// 下面全黑（2026-11-08 实测：30 秒的视频只出 3 格）。按真实时长铺满 9 格。
	const span = durationMs > 0 ? Math.max(3, Math.floor(durationMs / 1000) - 1) : (seconds ?? 60);
	const gap = Math.max(1, Math.round(span / 9));
	const secs = seconds ?? span;
	let lastError = null;
	try {
		for (const url of list) {
			try {
				await grabMontage(url, out, { seconds: secs, step: step ?? gap, referer: DOUYIN_REFERER, userAgent: DOUYIN_UA, signal });
				const bytes = readFileSync(out);
				return { data: bytes.toString('base64'), mediaType: 'image/jpeg', name: `douyin-${id}-frames.jpg`, bytes: bytes.length };
			} catch (error) {
				lastError = error;
				// 换下一个备份域名再试；signal 取消就别继续了
				if (signal?.aborted) break;
			}
		}
		throw lastError ?? new Error('抽帧失败');
	} finally {
		try { rmSync(out, { force: true }); } catch { /* 删不掉就留着 */ }
	}
}
