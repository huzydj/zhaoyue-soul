import { existsSync, readFileSync } from 'node:fs';
import { join, basename, resolve } from 'node:path';
import { listStickers } from '../../session-workspace.js';
import { stickerConfig } from '../../stickers.js';
import { sniffImage } from '../../maibot-extras.js';

const IMPORT_BODY_MAX = 6 * 1024 * 1024;   // 一张图的 base64 + JSON 兜底上限
const IMPORT_BYTES_MAX = 4 * 1024 * 1024;  // 解码后的图片上限
const MIME = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' };
const MEDIA_TYPES = new Set(Object.values(MIME));

/** base64 严一点：只认标准字母表 + 合法长度，别的编码直接拒。 */
const isBase64 = (s) => s.length > 0 && s.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(s);

export async function handleStickersRoute({ method, path, url, req, res, send, readBody, post, body, guard, deps }) {
	const { getConfig, saveConfig, stickers, gateway } = deps;
	/** 同一个工作区？路径写法可能不一样（相对 / 绝对），比绝对路径。 */
	const sameWorkspace = (a, b) => {
		const x = String(a ?? ''); const y = String(b ?? '');
		if (x === '' || y === '') return false;
		try { return resolve(x) === resolve(y); } catch { return x === y; }
	};
	/** ws 得是认得的工作区（当前工作区 / 收藏记录里出现过的），不能随便指个目录来读、改、删文件。 */
	const knownWorkspace = (p) => {
		const ws = String(p ?? '');
		if (ws === '') return false;
		if (sameWorkspace(ws, gateway?.workspacePath?.() ?? '')) return true;
		return (stickers?.collected() ?? []).some((x) => sameWorkspace(x.workspacePath, ws));
	};

	// ── 契约 26~28：表情包 ──
	if (path === '/stickers/state' && method === 'GET') {
		if (!stickers) { send(200, { ok: false, error: '表情包没起来' }); return true; }
		const ws = gateway?.workspacePath?.() ?? '';
		const items = stickers.list(ws);
		send(200, { ok: true, config: stickerConfig(getConfig().stickers), items, workspacePath: ws, inWorkspace: listStickers({ stickers }, ws).length });
		return true;
	}
	if (path === '/stickers/file' && method === 'GET') {
		const file = basename(String(url.searchParams.get('file') ?? ''));
		const ws = String(url.searchParams.get('ws') ?? '');
		// 只有清单里真实存在的才给读（收藏的 + 主人自己放进 _stickers 的）
		const hit = knownWorkspace(ws) ? stickers?.list(ws).find((x) => x.file === file && sameWorkspace(x.workspacePath, ws) && x.exists === true) : null;
		const ext = file.split('.').pop()?.toLowerCase() ?? '';
		const full = hit ? join(hit.workspacePath, '_stickers', file) : '';
		if (!hit || !MIME[ext] || !existsSync(full)) { send(404, { ok: false, error: 'not found' }); return true; }
		res.writeHead(200, { 'content-type': MIME[ext], 'cache-control': 'private, max-age=300' });
		res.end(readFileSync(full));
		return true;
	}
	if (path === '/stickers/config' && post) {
		if (!guard()) return true;
		const b = await body();
		const s = {};
		if (b.collect !== undefined) s.collect = b.collect === true;
		if (b.perDay !== undefined && Number.isFinite(Number(b.perDay))) s.perDay = Math.min(100, Math.max(0, Math.floor(Number(b.perDay))));
		// B站 私信平台表情面板（默认关）
		if (b.biliPanel !== undefined) s.biliPanel = b.biliPanel === true;
		if (b.biliPanelListed !== undefined && Number.isFinite(Number(b.biliPanelListed))) {
			s.biliPanelListed = Math.min(60, Math.max(0, Math.floor(Number(b.biliPanelListed))));
		}
		saveConfig({ stickers: s });
		send(200, { ok: true, config: stickerConfig({ ...(getConfig().stickers ?? {}), ...s }) });
		return true;
	}
	if (path === '/stickers/rename' && post) {
		if (!guard()) return true;
		const b = await body();
		if (!stickers) { send(200, { ok: false, error: '表情包没起来' }); return true; }
		const ws = String(b.workspacePath ?? '');
		if (!knownWorkspace(ws)) { send(200, { ok: false, error: '没有这张' }); return true; }
		const r = stickers.rename(basename(String(b.file ?? '')), String(b.name ?? ''), ws);
		send(200, r.ok ? { ok: true, file: r.file } : { ok: false, error: r.reason ?? '改名失败' });
		return true;
	}
	if (path === '/stickers/delete' && post) {
		if (!guard()) return true;
		const b = await body();
		const ws = String(b.workspacePath ?? '');
		const ok = knownWorkspace(ws) && stickers?.remove(basename(String(b.file ?? '')), ws) === true;
		send(200, ok ? { ok: true } : { ok: false, error: '没有这张' });
		return true;
	}
	// 主人从面板导入本地图片：只进当前工作区，不占每天收藏的额度
	if (path === '/stickers/import' && post) {
		if (!guard()) return true;
		if (!stickers) { send(200, { ok: false, error: '表情包没起来' }); return true; }
		const ws = gateway?.workspacePath?.() ?? '';
		if (ws === '') { send(200, { ok: false, error: 'QQ 工作区还没准备好（先连一次 QQ）' }); return true; }
		let raw = '';
		try { raw = await readBody(req); } catch { send(200, { ok: false, error: '请求没读完' }); return true; }
		if (raw.length > IMPORT_BODY_MAX) { send(200, { ok: false, error: '图片太大了（超过 4MB）' }); return true; }
		let b;
		try { b = JSON.parse(raw || '{}'); } catch { send(200, { ok: false, error: '请求格式不对' }); return true; }
		const b64 = String(b.base64 ?? '');
		if (!isBase64(b64)) { send(200, { ok: false, error: '图片编码不对' }); return true; }
		const bytes = Buffer.from(b64, 'base64');
		if (bytes.length === 0) { send(200, { ok: false, error: '没有图片内容' }); return true; }
		if (bytes.length > IMPORT_BYTES_MAX) { send(200, { ok: false, error: '图片太大了（超过 4MB）' }); return true; }
		if (b.mediaType !== undefined && b.mediaType !== '' && !MEDIA_TYPES.has(String(b.mediaType))) { send(200, { ok: false, error: '图片类型不对' }); return true; }
		const mediaType = sniffImage(bytes);
		if (mediaType === null) { send(200, { ok: false, error: '不是支持的图片格式' }); return true; }
		const r = stickers.importImage({ bytes, mediaType, name: String(b.name ?? ''), workspacePath: ws, from: '主人' });
		send(200, r.ok ? { ok: true, file: r.file } : { ok: false, error: r.reason ?? '导入失败', full: r.full === true, dup: r.dup === true });
		return true;
	}
	return false;
}
