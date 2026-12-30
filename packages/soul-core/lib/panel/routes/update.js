// 兼容旧面板的只读版本查询，所有历史写入口均已永久关闭。
import { pluginVersion } from '../../update-check.js';

export async function handleUpdateRoute({ method, path, req, send, sameOrigin }) {
	if (!path.startsWith('/update/')) return false;
	if (method !== 'POST' && !(method === 'GET' && path === '/update/state')) return false;
	if (!sameOrigin(req)) {
		send(403, { ok: false, error: 'forbidden' });
	} else if (method === 'POST') {
		send(410, { ok: false, error: '当前实例使用本机版本，请在源码目录更新。' });
	} else {
		send(200, {
			ok: true, current: pluginVersion(), locked: true,
			latest: null, hasUpdate: false, checkedAt: null, checking: false, autoCheck: false
		});
	}
	return true;
}
