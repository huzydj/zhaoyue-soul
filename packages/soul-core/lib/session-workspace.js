// DSH workspace registration and the local media visible to a session.
import { existsSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import { service } from './gateway-util.js';
import { fishSoulDir } from './storage/instance.js';
import { IMAGE_EXT, IMAGE_LIST_LIMIT } from './gateway-constants.js';

export function workspacePath(gateway) {
	const configured = String(gateway.getConfig().sessions?.workspacePath ?? '').trim();
	return configured !== '' ? resolve(configured) : dedicatedWorkspacePath();
}

export function workspaceRegistry(ctx) {
	return service(ctx, 'workspaceRegistry');
}

// In DSH 0.4 a workspace owns a default environment. Its id is not a path.
export function workspaceDirectory(registry, workspace) {
	if (workspace?.defaultEnvironmentId != null && registry?.environments?.mainDirectory) {
		try { return registry.environments.mainDirectory(workspace.defaultEnvironmentId); }
		catch { return undefined; }
	}
	return workspace?.path;
}

export function listWorkspaces(gateway) {
	try {
		const reg = workspaceRegistry(gateway.ctx);
		const rows = typeof reg?.list === 'function' ? reg.list() : [];
		return (rows ?? []).flatMap(w => {
			const path = workspaceDirectory(reg, w);
			return path ? [{ path, title: w.title ?? '', sessionCount: w.sessionIds?.length ?? 0 }] : [];
		});
	} catch {
		return [];
	}
}

export async function ensureWorkspace(gateway, path = workspacePath(gateway)) {
	mkdirSync(path, { recursive: true });
	mkdirSync(join(path, '_stickers'), { recursive: true });
	const reg = workspaceRegistry(gateway.ctx);
	if (reg === null || typeof reg.create !== 'function') return { path, attachSession: async () => {} };
	const title = resolve(path) === resolve(dedicatedWorkspacePath()) ? '伙伴' : undefined;
	return await reg.create(path, title);
}

function stickerFiles(dir) {
	try { return readdirSync(dir).filter(f => IMAGE_EXT.has(extname(f).toLowerCase())); }
	catch { return []; }
}

function stickerTags(stickers, path) {
	const tagged = new Map();
	try {
		for (const item of stickers?.list(path) ?? []) {
			if (item.tags?.length && (!item.workspacePath || resolve(item.workspacePath) === resolve(path)))
				tagged.set(item.file, item.tags);
		}
	} catch { /* Labels are optional. Keep on-disk files available. */ }
	return tagged;
}

function visibleStickers(files, tags) {
	files.sort();
	if (files.length <= 32) return files;
	return [...files.filter(file => tags.has(file)), ...files.filter(file => !tags.has(file))].slice(0, 32);
}

export function listStickers({ stickers }, path) {
	if (!path) return [];
	const files = stickerFiles(join(path, '_stickers'));
	return visibleStickers(files, files.length > 32 ? stickerTags(stickers, path) : undefined);
}

export function stickerManifest({ stickers }, path) {
	if (!path) return [];
	const files = stickerFiles(join(path, '_stickers'));
	if (!files.length) return [];
	const tags = stickerTags(stickers, path);
	return visibleStickers(files, tags).map(file => ({ file, tags: tags.get(file) ?? [] }));
}

/** 当前嵌入模型 id（换模型后老的向量就不算数了，得重打）。 */
export function embeddingModel(gateway) {
	try {
		const cfg = typeof gateway.embeddingCfg === 'function' ? gateway.embeddingCfg() : gateway.embeddingCfg;
		return String(cfg?.model ?? '');
	} catch { return ''; }
}

/**
 * 发图清单（给模型看的）：_stickers/ 里的表情包 + （images.sendAny 打开时）工作区里任意图片。
 * 都是相对工作区根的路径，模型照着写 ![说明](相对路径) 就能发出去。
 */
export function listImages(gateway, workspacePath) {
	const ws = String(workspacePath ?? '').trim();
	const stickers = listStickers(gateway, ws).map(file => `_stickers/${file}`);
	const sendAny = gateway.getConfig?.()?.images?.sendAny === true;
	if (!sendAny || ws === '') return stickers;
	let extra;
	try { extra = scanWorkspaceImages(ws); } catch { return stickers; }
	// 表情包保底收录：它们和新图赛 mtime 会被挤出去（老逻辑保证表情包一直在清单里）
	const keep = Math.min(stickers.length, IMAGE_LIST_LIMIT);
	const rest = extra.sort((a, b) => b.mtimeMs - a.mtimeMs || (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0)).slice(0, IMAGE_LIST_LIMIT - keep);
	return [...stickers.slice(0, keep), ...rest.map(image => image.rel)];
}

/**
 * 兜底修复模型写错后缀或编造的不存在 `_stickers/` 文件名，避免静默丢图。
 * 只处理 `_stickers/<单文件名>`；含 `..` 或子路径的仍交由 safeLocalImagePath 拦截告警。
 */
export async function resolveMissingStickers(gateway, text, row) {
	const ws = String(row?.workspace_path ?? '').trim();
	if (ws === '') return text;
	const dir = join(ws, '_stickers');
	if (!existsSync(dir)) return text;
	const re = /!\[([^\]\r\n]*)\]\(\s*_stickers[/\\]([^)\s/\\]+)\s*\)/g;
	const matches = [...String(text ?? '').matchAll(re)];
	if (matches.length === 0) return text;
	let allFiles;
	const stemOf = (name) => String(name ?? '').replace(/\.(png|jpe?g|gif|webp)$/i, '').trim().toLowerCase();
	const genericAlt = new Set(['表情', '表情包', '贴图', '贴纸', '图片', 'sticker', 'image', 'img']);
	let out = String(text ?? '');
	const seen = new Set();
	for (const m of matches) {
		const [whole, rawAlt, rawFile] = m;
		if (seen.has(whole)) continue;
		seen.add(whole);
		const file = String(rawFile ?? '').trim();
		if (file === '' || file.startsWith('@') || file === '.' || file === '..' || file.includes('..')) continue;
		if (existsSync(join(dir, file))) continue;
		const targetStem = stemOf(file);
		let hit = (allFiles ??= stickerFiles(dir)).find((f) => f.toLowerCase() === file.toLowerCase() || stemOf(f) === targetStem) ?? null;
		if (hit === null && typeof gateway.stickers?.pickByFeel === 'function') {
			const alt = String(rawAlt ?? '').trim();
			const queries = [];
			if (alt !== '' && !genericAlt.has(alt.toLowerCase())) queries.push(alt);
			if (targetStem !== '' && !queries.some((q) => q.toLowerCase() === targetStem)) queries.push(targetStem);
			for (const q of queries) {
				try {
					const r = await gateway.stickers.pickByFeel(ws, q, gateway.embedder, { model: embeddingModel(gateway), top: 5 });
					if (r?.ok && r.file && existsSync(join(dir, r.file))) { hit = r.file; break; }
				} catch { /* 继续试下一个词 */ }
			}
		}
		if (hit !== null) {
			gateway.log('warn', `[fish-soul] 贴图路径自动纠正：_stickers/${file} -> _stickers/${hit}`);
			gateway.note('sent', { channelId: row.channel_id, title: row.title, text: hit, reason: `贴图名 ${file} 不存在，自动换成 ${hit}` });
			out = out.split(whole).join(`![${rawAlt}](_stickers/${hit})`);
		} else {
			gateway.log('warn', `[fish-soul] 贴图文件不存在且未匹配到替代：_stickers/${file}`);
			gateway.note('sticker-skip', { channelId: row.channel_id, title: row.title, text: file, reason: `库里没有 _stickers/${file}，也没找到相近贴图` });
			out = out.split(whole).join('');
		}
	}
	return out.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

export function dedicatedWorkspacePath() {
	return join(fishSoulDir(), 'workspace');
}

/** 文件修改时间（拿不到就当最旧，排序时沉底）。 */
function fileMtime(p) {
	try { return statSync(p).mtimeMs; } catch { return 0; }
}

/**
 * 扫工作区根目录 + 一级子目录里的图片：隐藏目录不看，_stickers 归表情包管不重复收。
 * 返回 [{ rel, mtimeMs }]，rel 是相对工作区根的路径（模型照着写就能发出去）。
 */
function scanWorkspaceImages(workspacePath) {
	const out = [];
	const walk = (dir, prefix, depth) => {
		let entries = [];
		try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
		for (const e of entries) {
			const name = e.name;
			if (name.startsWith('.')) continue;
			const full = join(dir, name);
			if (e.isDirectory()) {
				if (depth <= 0) continue;
				if (prefix === '' && name === '_stickers') continue;
				walk(full, `${prefix}${name}/`, depth - 1);
				continue;
			}
			if (!e.isFile()) continue;
			if (!IMAGE_EXT.has(extname(name).toLowerCase())) continue;
			// 文件名带空格/括号发不出去（markdown ![](...) 解析不了），不进清单
			if (/[\s()#]/.test(name)) continue;
			out.push({ rel: `${prefix}${name}`, mtimeMs: fileMtime(full) });
		}
	};
	walk(workspacePath, '', 1);
	return out;
}
