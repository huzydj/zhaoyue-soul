// The host's owner-only panel gate handles authentication before these routes.
import { lstatSync, readdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { albumDir, cleanText, ensureLocalDir, briefText, idPattern, settings, maxSettings, validInterval, regular, readSettings, replace } from './album-store.mjs';
import { catalog, listPhotos, photoBytes, photoRevision } from './album-catalog.mjs';
import { deletePhoto } from './album-delete.mjs';
export { creativeFeedback, recordAlbumEvent } from './album-store.mjs';

const frameFile = /^[a-f0-9]{64}\.jpg$/;
const scopes = ['photo', 'scene', 'global'];

function favoriteStyles(favorites, index) {
	const styles = {};
	for (const id of favorites) {
		const item = index.get(id)?.item;
		if (!item?.scene || !item.outfit) continue;
		const { scene, outfit, prompt, creation } = item;
		if (prompt && (prompt.startsWith(outfit) || outfit.includes(prompt))) continue;
		if (creation?.prompt && outfit.includes(creation.prompt)) continue;
		const tag = briefText(outfit, 36);
		if (tag) styles[id] = { scene, tag };
	}
	return styles;
}

function serialize(prefs) {
	const text = JSON.stringify(prefs);
	if (Buffer.byteLength(text) > maxSettings) throw new Error('收藏记录过大');
	return text;
}

async function saveSettings(paths, previous, prefs, index, active) {
	const { favorites, frame } = prefs;
	const file = settings(paths);
	const dir = join(paths.dshHome, 'fish-soul', 'album-frame');
	if (!frame.enabled && !lstatSync(dir, { throwIfNoEntry: false })) return replace(file, serialize(prefs));
	ensureLocalDir(dir);
	const manifest = join(dir, 'index.json');
	const images = [], created = [];
	let saved = false;
	try {
		for (const id of frame.enabled ? favorites : []) {
			if (images.length >= 100) break;
			const photo = index.get(id);
			if (!photo) continue;
			const name = id + '.jpg', slide = join(dir, name);
			if (!regular(slide)) {
				let jpeg;
				try { jpeg = await photoBytes(photo, 1920); }
				catch { continue; } // Missing or damaged favorites never block removing another photo.
				if (!active()) throw new Error('相册已停止');
				replace(slide, jpeg);
				created.push(slide);
			}
			images.push(name);
		}
		if (!active()) throw new Error('相册已停止');
		// The display reads only the manifest. Publish it last, after preferences
		// succeeded, so a failed enable never makes a new photo visible.
		replace(file, serialize(prefs));
		saved = true;
		replace(manifest, JSON.stringify({ version: 1, ...frame, images }));
	} catch (error) {
		for (const slide of created) try { unlinkSync(slide); } catch { /* pruned on next edit */ }
		if (saved) replace(file, JSON.stringify(previous));
		throw error;
	}
	for (const name of readdirSync(dir)) {
		if (frameFile.test(name) && !images.includes(name)) unlinkSync(join(dir, name));
	}
}

// Serialize edits across panel tabs while an earlier frame is still encoding.
let edits = Promise.resolve();
function update(paths, action, body, active, drawOps) {
	const pending = edits.then(async () => {
		if (!active()) return null;
		if (action === 'delete') return deletePhoto(paths, body, active, drawOps);
		const previous = readSettings(paths);
		const prefs = { ...previous };
		const index = action === 'frame' && !body.enabled ? null : await catalog(paths);
		if (action === 'feedback') {
			prefs.styles = favoriteStyles(prefs.favorites, index);
			const row = index.get(body.id);
			if (!row || !active()) return null;
			const { scene } = row.item;
			if (body.text.trim() && body.scope === 'scene' && !scene) return null;
			const text = cleanText(body.text, 120);
			if (text) {
				try { await photoBytes(row); } catch { return null; }
			}
			if (!active()) return null;
			prefs.feedback = { ...previous.feedback };
			delete prefs.feedback[body.id];
			if (text) prefs.feedback[body.id] = { scope: body.scope, scene, text };
			ensureLocalDir(albumDir(paths));
			replace(settings(paths), serialize(prefs));
			return { ok: true, feedback: prefs.feedback[body.id] || null };
		}
		if (action === 'favorite') {
			const row = index.get(body.id);
			if (!row) return null;
			if (body.favorite) {
				try { await photoBytes(row); } catch { return null; }
			}
			prefs.favorites = prefs.favorites.filter(id => id !== body.id);
			if (body.favorite) prefs.favorites.unshift(body.id);
		} else {
			prefs.frame = { enabled: body.enabled, intervalSeconds: body.intervalSeconds };
		}
		if (!active()) return null;
		ensureLocalDir(albumDir(paths));
		if (index) prefs.styles = favoriteStyles(prefs.favorites, index);
		await saveSettings(paths, previous, prefs, index, active);
		return { ok: true, frame: prefs.frame, favorite: body.favorite };
	});
	edits = pending.catch(() => {});
	return pending;
}

export async function handleAlbumRoute({ method, path, url, req, res, send, readBody, sameOrigin, deps, current, drawOps }, paths) {
	const fail = (code, error) => send(code, { ok: false, error });
	const missing = () => fail(404, '图片不存在或已更改，请刷新相册');
	const active = () => !deps?.gateway?.stopped && !req.aborted && current?.() !== false;
	res.setHeader('cache-control', 'private, no-store');
	res.setHeader('x-content-type-options', 'nosniff');
	res.setHeader('cross-origin-resource-policy', 'same-origin');
	if (!sameOrigin(req)) return fail(403, '仅限本页面访问');
	if (!active()) return fail(409, '相册已停止，请重新进入');
	try {
		const params = url.searchParams;
		if (method === 'GET' && path === '/album/list') {
			// A new listing must see imports even on filesystems with coarse
			// directory timestamps. Thumbnails and further pages share this scan.
			const rows = await catalog(paths, { refresh: !params.has('after') });
			if (!active()) return fail(409, '相册已停止，请重新进入');
			const page = listPhotos(rows, readSettings(paths), params);
			return page ? send(200, page) : fail(400, '筛选条件或分页位置无效，请刷新相册');
		}
		if (method === 'GET' && ['/album/photo', '/album/thumb', '/album/image'].includes(path)) {
			const id = params.get('id');
			if (!idPattern.test(id)) return missing();
			const row = (await catalog(paths)).get(id);
			if (!row || !active()) return missing();
			if (path === '/album/photo') {
				const prefs = readSettings(paths);
				return send(200, { ok: true, revision: photoRevision(row),
					item: { ...row.item, favorite: prefs.favorites.includes(id), feedback: prefs.feedback[id] } });
			}
			const tiny = path === '/album/thumb';
			let bytes;
			try { bytes = await photoBytes(row, tiny ? 480 : 0); }
			catch { return missing(); }
			if (!active()) return missing();
			if (!tiny && params.get('download') === '1') {
				const ext = row.format === 'jpeg' ? 'jpg' : row.format;
				res.setHeader('content-disposition', 'attachment; filename="photo-' + id.slice(0, 12) + '.' + ext + '"');
			}
			res.writeHead(200, { 'content-type': 'image/' + (tiny ? 'jpeg' : row.format), 'content-length': bytes.length });
			res.end(bytes);
			return true;
		}
		if (method === 'POST' && ['/album/favorite', '/album/frame', '/album/feedback', '/album/delete'].includes(path)) {
			if (Number(req.headers?.['content-length']) > 2048) return fail(413, '请求过大');
			let body;
			try {
				const raw = await readBody(req);
				if (Buffer.byteLength(raw) > 2048) return fail(413, '请求过大');
				body = JSON.parse(raw);
			} catch { return fail(400, '请求格式无效'); }
			const action = path.slice('/album/'.length);
			if (action !== 'frame' && (typeof body?.id !== 'string' || !idPattern.test(body.id))) return fail(400, '照片标识无效');
			if (action === 'delete' && (body.confirm !== true || !['album', 'all'].includes(body.scope) ||
				typeof body.revision !== 'string' || !idPattern.test(body.revision) || Object.keys(body).length !== 4))
				return fail(400, '请重新打开照片，选择删除范围并确认');
			if (action === 'feedback' && (!scopes.includes(body.scope) || typeof body.text !== 'string' || body.text.length > 120 ||
				(body.text.trim() && !cleanText(body.text, 120)))) return fail(400, '请检查评价范围和内容，最多 120 字');
			if (action === 'favorite' && typeof body.favorite !== 'boolean') return fail(400, '收藏参数无效');
			if (action === 'frame' && (typeof body?.enabled !== 'boolean' || !validInterval(body.intervalSeconds)))
				return fail(400, '相框参数无效');
			if (!active()) return fail(409, '相册已停止，请重新进入');
			const next = await update(paths, action, body, active, drawOps);
			if (next?.error) return fail(next.status, next.error);
			return next ? send(200, next) : missing();
		}
		return fail(404, '未找到相册操作');
	} catch {
		return fail(500, '无法读写私人相册，请检查实例的相册记录与目录权限');
	}
}
