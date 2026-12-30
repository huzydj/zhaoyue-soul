import { civilDate, civilStamp } from './civil-time.js';
/**
 * time-util.js —— 文件名与计时工具。
 */

/**
 * 等一会儿。定时器 unref，不让这个等待挡住 Node 进程退出
 *（后台轮询里 sleep 时，宿主要退出就退，别被一条 sleep 吊住）。
 */
export const sleep = (ms) => new Promise((r) => { const t = setTimeout(r, ms); t.unref?.(); });

/** 两位补零：1 → '01'（备份文件名 / 时间戳格式化共用）。 */
export function pad2(n) {
	return String(n).padStart(2, '0');
}

/** 本地时间 YYYYMMDD-HHmmss（备份目录名）。 */
export function stampLocal(ms) {
	return civilStamp(ms).slice(0, 19).replaceAll('-', '').replace('T', '-').replaceAll(':', '');
}

/** 本地时间 YYYYMMDD（导出文件名）。 */
export function dateCompact(d = new Date()) {
	return civilDate(d.getTime()).replaceAll('-', '');
}

/** Optional video notes and mood hints may arrive after the reply deadline. */
export async function withTimeout(promise, ms) {
	let timer;
	try {
		return await Promise.race([promise, new Promise(resolve => {
			timer = setTimeout(() => resolve([]), ms);
			timer.unref?.();
		})]);
	} catch { return []; }
	finally { clearTimeout(timer); }
}

export function sleepAbortable(ms, signal) {
	if (!(ms > 0) || signal?.aborted) return Promise.resolve(!signal?.aborted);
	return new Promise((resolve) => {
		const onAbort = () => { clearTimeout(timer); resolve(false); };
		const timer = setTimeout(() => {
			signal?.removeEventListener('abort', onAbort);
			resolve(true);
		}, ms);
		timer.unref?.();
		signal?.addEventListener('abort', onAbort, { once: true });
	});
}
