import { execFileSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';

// Only the operator's runner configuration can select a command or probe.
// Keep command lines, response bodies, URLs and stderr out of owner callbacks.
export async function restartService(serviceName, { command, healthUrl } = {}, {
	exec = execFileSync, request = fetch, now = Date.now, wait = sleep,
} = {}) {
	const target = healthUrl?.trim();
	if (target) {
		const url = URL.parse(target);
		if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash)
			return { ok: false, error: '健康检查地址无效，未执行重启' };
	}
	const options = { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 30_000 };
	try {
		if (command) exec('bash', ['-c', command], options);
		else exec('systemctl', ['--user', 'restart', serviceName], options);
	} catch {
		return { ok: false, error: '重启命令执行失败' };
	}
	if (command && !target) return { ok: true, detail: '自定义重启命令已执行，未检查服务状态' };

	const deadline = now() + 25_000;
	let active = false;
	while (now() < deadline) {
		active = !!command;
		if (!command) {
			try {
				active = exec('systemctl', ['--user', 'is-active', serviceName], { ...options, timeout: 3000 }).trim() === 'active';
			} catch { active = false; }
		}
		if (active) {
			if (!target) return { ok: true, detail: '用户服务已运行（active），未检查应用健康状态' };
			try {
				const res = await request(target, { signal: AbortSignal.timeout(2000), redirect: 'error' });
				await res.body?.cancel();
				if (res.ok) return { ok: true, detail: '重启命令已执行，HTTP 健康检查通过' };
			} catch { /* The application may still be starting. */ }
		}
		await wait(1000);
	}
	return { ok: false, error: active ? '重启后 HTTP 健康检查未通过' : '重启后未确认用户服务进入 active 状态' };
}
