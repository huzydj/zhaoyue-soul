import { changeQuirkPack, listQuirks, loadPacks, QuirkError, quirkDir } from '@zhaoyue-soul/shared/quirk-store';
import { readBody, sameOrigin } from './http.js';

const writes = new Set(['toggle', 'save', 'delete', 'promote', 'enable']);

export async function handleQuirkRoute(method, path, req, send, gateway) {
	if (!sameOrigin(req)) return send(403, { ok: false, error: 'forbidden' });
	const action = path.slice('/quirks/'.length);
	const index = gateway?.quirks;
	const dir = index?.dir ?? quirkDir();
	try {
		if (method === 'GET' && action === 'state') {
			const state = listQuirks(loadPacks(dir));
			void index?.sync();
			const rows = state.rows.map(({ identities, ...row }) => ({
				...row, indexState: row.effective ? index?.status(row.key) ?? 'keywords' : 'inactive'
			}));
			return send(200, { ok: true, ...state, rows, mounted: Boolean(index?.dir) });
		}
		if (method !== 'POST' || !writes.has(action)) return send(404, { ok: false, error: 'not found' });
		let body;
		try { body = JSON.parse(await readBody(req)); }
		catch { return send(400, { ok: false, error: '请求格式无效' }); }
		if (gateway?.stopped || (index?.dir ?? quirkDir()) !== dir) return send(409, { ok: false, error: '词包已切换，请刷新' });
		const result = changeQuirkPack(dir, action, body);
		void index?.sync();
		return send(200, { ok: true, ...result });
	} catch (error) {
		if (error instanceof QuirkError) return send(error.status, { ok: false, error: error.message });
		return send(500, { ok: false, error: '词包读写失败，请检查词包文件后刷新' });
	}
}
