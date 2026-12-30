import { existsSync } from 'node:fs';
import { pluginVersion } from '../../update-check.js';

export async function handleDiagnoseRoute({ method, path, send, deps }) {
	const { db, getConfig, gateway, channel, bili, getDouyin, life } = deps;
	// ── 一键自检（只读：查不动的那一项标红，不抛 500）──
	if (method === 'GET' && path === '/diagnose') {
		const cfg = getConfig();
		const items = [];
		const item = (key, label, ok, detail, hint) => items.push({ key, label, ok: ok === true, detail: String(detail ?? ''), ...(hint ? { hint } : {}) });
		// 插件版本
		const version = pluginVersion();
		item('version', '插件版本', version !== '0.0.0', version === '0.0.0' ? '读不到 package.json' : `v${version}`);
		// 通道连接（跟 /channels/state 同一份数据）
		const qqSt = channel?.status() ?? null;
		const biliSt = bili?.status() ?? null;
		const qqOn = cfg.qq?.enabled === true;
		const biliOn = cfg.bili?.enabled === true;
		const douyinOn = cfg.douyin?.enabled === true;
		const runtime = douyinOn ? getDouyin() : null;
		const dyRunning = runtime?.douyin?.running === true && runtime.douyinHost?.running === true;
		const chanOk = (!qqOn || qqSt?.connected === true) && (!biliOn || biliSt?.health === 'online') && (!douyinOn || dyRunning);
		item('channels', '通道连接', chanOk, [
			qqOn ? (qqSt?.connected === true ? 'QQ 已连' : 'QQ 没连上') : 'QQ 没开',
			biliOn ? 'B站 ' + (biliSt?.healthLabel ?? '未连接') : 'B站 未启用',
			douyinOn ? (dyRunning ? '抖音 在跑' : '抖音 没跑') : '抖音 没开'
		].join(' · '));
		// QQ 登录态（SnowLuma 连上没有、登的是哪个号）
		if (biliOn) item('bili', 'B 站登录态', biliSt?.health === 'online', biliSt?.healthLabel ?? '未连接');
		if (qqOn) item('qq', 'QQ 登录态', qqSt?.connected === true, qqSt?.connected === true
			? `已登录 ${qqSt.nickname || qqSt.selfId || ''}${qqSt.friendCount != null ? ` · ${qqSt.friendCount} 位好友` : ''}`.trim()
			: `没连上${qqSt?.lastError ? '：' + qqSt.lastError : ''}`);
		if (douyinOn && !runtime) item('douyin-session', '抖音登录', false, '抖音模块未就绪');
		else if (douyinOn) {
			const desc = runtime.sessionStatus();
			item('douyin-session', '抖音登录', desc.ok, desc.detail,
				!desc.hasSession ? '没抓过 cookie，或者抖音还没登录过' : undefined);
		}
		// 记忆条数
		try {
			const n = db.prepare("SELECT COUNT(*) AS n FROM memory WHERE status = 'active' AND valid_to IS NULL").get().n;
			item('memory', '记忆条数', true, `${n} 条`);
		} catch (error) {
			item('memory', '记忆条数', false, `查不到：${String(error instanceof Error ? error.message : error).slice(0, 80)}`);
		}
		// 今日次数（插嘴 / 主动开口）
		try {
			const today = new Date().toDateString();
			const interject = (gateway?.decisions ?? []).filter((d) => d.kind === 'interject' && new Date(d.at).toDateString() === today).length;
			const confirmed = life.stateSnapshot().ownerSocial.confirmed24h;
			item('today', '开口次数', true, `今日插嘴 ${interject} 次 · 近 24 小时主人 QQ 分享已确认 ${confirmed} 次`, '插嘴按本次启动后的动态统计，最多保留 300 条。');
		} catch (error) {
			item('today', '今日次数', false, `查不到：${String(error instanceof Error ? error.message : error).slice(0, 80)}`);
		}
		// 补丁状态（插件包里的 cordis.patch.yml 在不在）
		const patchOk = existsSync(new URL('../../../cordis.patch.yml', import.meta.url));
		item('patch', '补丁状态', patchOk, patchOk ? 'cordis.patch.yml 在' : '没找到 cordis.patch.yml（插件可能没装全）');
		return send(200, { ok: true, items });
	}
	return false;
}
