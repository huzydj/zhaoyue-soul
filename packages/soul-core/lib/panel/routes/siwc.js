import { manageSiwc, siwcStatus } from '../../siwc-gate.js';
import { withHealth } from './model-state.js';

export async function handleSiwcRoute({ method, path, req, send, post, body, guard, deps }) {
	const { gateway } = deps;
	if (path.startsWith('/siwc/')) {
		if (!guard()) return true;
		const action = path.slice('/siwc/'.length);
		if (action === 'status' && method === 'GET') send(200, { ok: true, siwc: withHealth(gateway, siwcStatus()) });
		else if (post && /^(login|cancel|refresh|enable|select|pause|logout)$/.test(action)) {
			if (!/^application\/json\b/i.test(req.headers?.['content-type'] ?? '')) {
				send(415, { ok: false, error: '需要 JSON 请求。' });
			} else {
				const result = await manageSiwc(action, await body());
				if (result.siwc) result.siwc = withHealth(gateway, result.siwc);
				send(200, result);
			}
		} else send(404, { ok: false, error: '没有这个订阅操作。' });
		return true;
	}
	return false;
}
