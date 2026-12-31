// Private notes supplement the existing draw history. Failure here must never
// retry a paid generation or turn a confirmed delivery into an unknown one.
import { randomBytes } from 'node:crypto';
import { appendFileSync, constants, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

export const readFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
export const albumDir = paths => join(paths.dshHome, 'fish-soul', 'private-album');
export const notesFile = paths => join(albumDir(paths), 'events.jsonl');

export function ensureLocalDir(dir) {
	if (!lstatSync(dir, { throwIfNoEntry: false })) {
		ensureLocalDir(dirname(dir));
		mkdirSync(dir, { mode: 0o700 });
	}
	if (realpathSync(dir) !== resolve(dir) || !lstatSync(dir).isDirectory()) throw new Error('相册目录不可用');
}

// Paths come from local generation records, never a panel query. Only a file
// directly in this instance's configured output directory may join the album.
export function generatedName(paths, value) {
	if (typeof value !== 'string' || !value || value.includes('\0')) return;
	const file = resolve(paths.workspace, value.replaceAll('\\', '/'));
	const name = basename(file);
	if (dirname(file) === resolve(paths.generatedDir) && !name.startsWith('.') &&
		!name.includes(':') && /\.(?:png|jpe?g|webp)$/i.test(name)) return name;
}

export function cleanText(raw, max = 160) {
	if (typeof raw !== 'string') return undefined;
	const text = raw.trim().replace(/!\[[^\]\n]*\]\([^\n)]*\)/g, '')
		.replace(/(?:[A-Za-z]:[\\/]|\/(?:home|tmp|var|root|srv|opt|mnt|Users)\/|(?:_generated|attachments)[\\/])[^\s，。]+/g, '[本机文件]')
		.trim().slice(0, max);
	if (text && text !== '未记录' && text !== '未分类') return text;
}

// Explicit allowlist. Never store request headers, file paths or provider errors.
function creationFields(data) {
	if (!data || typeof data !== 'object') return;
	const result = {};
	for (const [key, limit] of Object.entries({ prompt: 24000, negative: 8000, outfit: 3000, model: 160,
		engine: 64, size: 48, quality: 48, complexity: 48 })) {
		const value = cleanText(data[key], limit);
		if (value) result[key] = value;
	}
	for (const key of ['steps', 'cfg', 'seed', 'seconds', 'referenceCount', 'complexity', 'quality']) {
		if (Number.isFinite(data[key])) result[key] = data[key];
	}
	if (Array.isArray(data.attempts)) {
		const attempts = [];
		for (const attempt of data.attempts.slice(0, 12)) {
			const engine = cleanText(attempt?.engine, 64);
			const status = cleanText(attempt?.status, 32);
			const reason = cleanText(attempt?.reason, 32);
			if (engine && ['failed', 'success'].includes(status)) attempts.push({ engine, status,
				...(/^(?:http_\d{3}|timeout|configuration|network|response)$/.test(reason) && { reason }) });
		}
		if (attempts.length) result.attempts = attempts;
	}
	if (Object.keys(result).length) return result;
}

export function albumFields(event) {
	const values = {
		creation: creationFields(event.creation),
		scene: cleanText(event.scene, 48),
		mode: cleanText(event.mode, 24),
		aspect: cleanText(event.aspect, 24),
		engine: cleanText(event.engine, 64),
		model: cleanText(event.model),
		outfit: cleanText(event.tags?.outfit_style) || cleanText(event.outfit),
		category: cleanText(event.tags?.category, 64),
		prompt: cleanText(event.prompt, 3000),
		text: cleanText(event.text, 1000),
		caption: cleanText(event.caption, 1800),
	};
	return Object.fromEntries(Object.entries(values).filter(([, value]) => value));
}

export function recordAlbumEvent(paths, event) {
	try {
		const name = generatedName(paths, event.relPath);
		// A late receipt must not recreate the record after its photo was deleted.
		if (!name || !regular(join(paths.generatedDir, name))) return false;
		const row = { relPath: event.relPath, ts: cleanText(event.ts, 40), ...albumFields(event) };
		if (/^[0-9a-f]{64}$/.test(event.sha256)) row.sha256 = event.sha256;
		// Private linkage only. Neither field belongs in albumFields() or panel JSON.
		if (typeof event.drawRequestId === 'string' && /^draw-[a-zA-Z0-9_.:-]{1,75}$/.test(event.drawRequestId)) {
			row.drawRequestId = event.drawRequestId;
			if (typeof event.sessionId === 'string' && /^[^\x00-\x1f\x7f]{1,180}$/.test(event.sessionId))
				row.sessionId = event.sessionId;
		}
		ensureLocalDir(albumDir(paths));
		const file = notesFile(paths);
		const stat = lstatSync(file, { throwIfNoEntry: false });
		if (stat && (!stat.isFile() || stat.nlink !== 1)) return false;
		appendFileSync(file, JSON.stringify(row) + '\n', {
			mode: 0o600, flag: constants.O_APPEND | constants.O_CREAT | constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
		});
		return true;
	} catch { return false; }
}

export const idPattern = /^[a-f0-9]{64}$/;
export const settings = paths => join(albumDir(paths), 'settings.json');
export const maxSettings = 4 * 1024 * 1024;
export const validInterval = seconds => Number.isInteger(seconds) && seconds >= 10 && seconds <= 3600;

export function regular(file) {
	const stat = lstatSync(file, { throwIfNoEntry: false });
	if (stat && (!stat.isFile() || stat.nlink !== 1 || realpathSync(file) !== resolve(file))) throw new Error('相册文件无效');
	return stat;
}

export function replace(file, content) {
	const tmp = file + '.' + randomBytes(8).toString('hex') + '.tmp';
	try {
		writeFileSync(tmp, content, { flag: 'wx', mode: 0o600, flush: true });
		renameSync(tmp, file);
	} catch (error) {
		if (error.code !== 'EEXIST') try { unlinkSync(tmp); } catch { /* best effort */ }
		throw error;
	}
}

export function readSettings(paths) {
	const file = settings(paths);
	const stat = regular(file);
	if (!stat) return { favorites: [], feedback: {}, styles: {}, frame: { enabled: false, intervalSeconds: 30 } };
	if (stat.size > maxSettings) throw new Error('收藏记录过大');
	const prefs = JSON.parse(readFileSync(file, { flag: readFlags, encoding: 'utf8' }));
	if (!Array.isArray(prefs?.favorites) || !prefs.favorites.every(id => typeof id === 'string' && idPattern.test(id)) ||
		typeof prefs.frame?.enabled !== 'boolean' || !validInterval(prefs.frame.intervalSeconds)) throw new Error('收藏记录无效');
	return {
		favorites: [...new Set(prefs.favorites)],
		feedback: prefs.feedback || {},
		styles: prefs.styles || {},
		frame: { enabled: prefs.frame.enabled, intervalSeconds: prefs.frame.intervalSeconds },
	};
}

export function briefText(raw, length) {
	return cleanText(raw, length)?.replace(/https?:\/\/\S+|\[本机文件\]|(?:[A-Za-z]:[\\/]|(?:^|[\s（(：:])(?:\.{1,2}|~)?[\\/])\S+/gi, '')
		.replace(/\s+/g, ' ').trim();
}

// A small snapshot of a favorite's style tag is kept at edit time. A drawing
// brief never has to open the image folder or read the generation ledger.
export async function creativeFeedback(paths, scene) {
	try {
		const { feedback, favorites, styles } = readSettings(paths);
		const recent = Object.values(feedback).reverse();
		const lines = [];
		for (const scope of ['scene', 'global']) {
			const notes = recent.filter(note => note.scope === scope && (scope === 'global' || (scene && note.scene === scene)))
				.map(note => briefText(note.text, 120)).filter(Boolean).slice(0, 2);
			if (notes.length) lines.push((scope === 'scene' ? '此场景' : '通用') + '偏好：' + notes.join('；'));
		}
		const tags = new Set();
		for (const id of favorites) {
			const style = styles[id];
			if (!scene || style?.scene !== scene) continue;
			const tag = briefText(style.tag, 36);
			if (tag) tags.add(tag);
			if (tags.size >= 3) break;
		}
		if (tags.size) lines.push('同场景收藏风格（弱偏好，勿照搬）：' + [...tags].join('、'));
		return lines.join('\n');
	} catch { return ''; } // Optional preferences must not block drawing.
}
