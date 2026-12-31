import { activeOwner } from './panel/owner.js';
import { drawReturns } from './draw-return-log.js';
import { conflict, eraseOwnerReturn, readOwnerLog } from './draw-session-store.js';
import { collectPreviews, legacyPreviewId } from './draw-previews.js';
import { deliveryRows, prepareRecordCleanup } from './draw-linked-records.js';

const locks = new WeakSet();
const stale = () => conflict('回传或主会话已变化，刷新后再试。');
const missing = () => ({ linked: false, messages: 0, previews: 0, retained: 0 });

function ownerGuard(deps, current) {
	const { gateway } = deps;
	const owner = activeOwner(gateway);
	const sessionId = owner?.session_id;
	const check = () => {
		const now = activeOwner(gateway);
		if (!current() || now?.id !== owner?.id || now?.session_id !== sessionId) throw stale();
	};
	return { sessionId, check };
}

export async function drawReplyList(deps, current) {
	const { sessionId, check } = ownerGuard(deps, current);
	if (!sessionId) return [];
	const { events, inherited } = await readOwnerLog(deps.gateway.ctx, sessionId);
	check();
	return drawReturns(sessionId, events, inherited).reverse().map(row => ({
		id: row.id, at: row.at, caption: row.caption.slice(0, 2000), count: row.previewIds.length
	}));
}

async function fromPhoto(ctx, sessionId, rows, photo) {
	const { links, jobs } = photo;
	if (links.length) return rows.filter(row => links.some(x => x.sessionId === sessionId && x.request === row.request));
	if (jobs.length) return rows.filter(row => jobs.some(x => x.sessionId === sessionId && 'draw-' + x.id === row.request));
	if (!photo.preview || !rows.some(x => x.previewIds.length)) return [];
	// Never use a caption to pick a session event. Old images are recognizable
	// only while the original preview recipe still produces the very same bytes.
	let id;
	try { id = await legacyPreviewId(ctx, photo.preview); } catch { return []; }
	return rows.filter(x => x.previewIds.includes(id));
}

export async function eraseDraw(deps, current, { id, photo }) {
	const { gateway } = deps;
	if (locks.has(gateway)) throw conflict('上一条绘图记录还在清理，请稍候。');
	locks.add(gateway);
	try {
		const { sessionId, check } = ownerGuard(deps, current);
		const guard = () => {
			check();
			if (photo && !photo.active()) throw stale();
		};
		guard();
		if (photo) {
			deliveryRows(gateway.db, sessionId, null, photo);
			if (photo.scope !== 'all') return missing();
		}
		if (!sessionId && !photo) throw stale();
		let match;
		if (sessionId) {
			const { events, inherited } = await readOwnerLog(gateway.ctx, sessionId);
			const rows = drawReturns(sessionId, events, inherited);
			const hits = photo ? await fromPhoto(gateway.ctx, sessionId, rows, photo) : rows.filter(x => x.id === id);
			if (hits.length > 1) throw conflict('同图有多次回传，请先在回传列表逐条核对。');
			match = hits[0];
		}
		guard();
		if (!match) {
			if (!photo) throw stale();
			prepareRecordCleanup(deps, sessionId, null, photo)();
			return missing();
		}
		let complete;
		const row = await eraseOwnerReturn(gateway.ctx, sessionId, (events, seed) => {
			const found = drawReturns(sessionId, events, seed).find(x => x.id === match.id);
			if (!found) throw stale();
			return found;
		}, selected => {
			guard();
			complete = prepareRecordCleanup(deps, sessionId, selected, photo);
		});
		if (!row || !complete) throw stale();
		complete();
		return { linked: true, messages: 1, ...await collectPreviews(gateway.ctx, row) };
	} finally { locks.delete(gateway); }
}

export async function drawReplyRoute({ path, method, deps, req, send }, current) {
	try {
		if (method === 'GET' && path === '/album/replies') return send(200, { ok: true, items: await drawReplyList(deps, current) });
		if (method !== 'POST' || path !== '/album/replies/delete') return send(404, { ok: false, error: '没有此绘图操作。' });
		const chunks = [];
		let size = 0;
		for await (const chunk of req.iterator({ destroyOnReturn: false })) {
			if ((size += chunk.length) > 1024) { req.resume(); return send(413, { ok: false, error: '请求过大。' }); }
			chunks.push(Buffer.from(chunk));
		}
		let body;
		try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* invalid */ }
		if (body?.confirm !== true || typeof body.id !== 'string' || !/^[0-9a-f]{64}$/.test(body.id))
			return send(400, { ok: false, error: '请确认需要删除的回传。' });
		return send(200, { ok: true, ...await eraseDraw(deps, current, { id: body.id }) });
	} catch (error) {
		if (error.drawConflict) return send(409, { ok: false, error: error.message });
		return send(500, { ok: false, error: '无法处理回传，请检查主会话和存储状态。' });
	}
}
