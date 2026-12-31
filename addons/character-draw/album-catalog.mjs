import { createHash } from 'node:crypto';
import { createReadStream, lstatSync, realpathSync } from 'node:fs';
import { open, readdir } from 'node:fs/promises';
import { extname, isAbsolute, join, relative, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { albumFields, generatedName, notesFile, readFlags } from './album-store.mjs';
import { imageDecoder, readGeneratedImage } from './draw-engine.mjs';
import { scenes } from './scenes.mjs';

const maxBytes = 32 * 1024 * 1024;
const sceneIds = new Map(Object.entries(scenes).map(([id, { label }]) => [label, id]));
// Two generations of the draw engine used 2 and 6 random bytes respectively.
const generated = /^[a-z0-9_-]+-(chat|morning|wallpaper)-(\d{4})(\d\d)(\d\d)-(\d\d)(\d\d)(\d\d)-(?:[a-f0-9]{4}|[a-f0-9]{12})\.(png|jpe?g|webp)$/i;
const imageType = { '.jpg': 'jpeg', '.jpeg': 'jpeg', '.webp': 'webp', '.png': 'png' };
const hash = input => createHash('sha256').update(input).digest('hex');
const stamp = stat => stat && [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':');
const localFile = stat => stat?.isFile() && stat.nlink === 1;

function localStat(file) {
	const stat = lstatSync(file, { throwIfNoEntry: false });
	if (stat && !stat.isSymbolicLink() && realpathSync(file) === resolve(file)) return stat;
}

function roots(paths) {
	const root = resolve(paths.generatedDir);
	const files = [paths.historyPath, notesFile(paths)];
	const folder = localStat(root);
	if (!folder?.isDirectory()) return null;
	const attachments = paths.attachmentsDir && relative(resolve(paths.attachmentsDir), root);
	if (attachments != null && !isAbsolute(attachments) && !attachments.startsWith('..')) return null;
	const exclude = new Set();
	for (const ref of paths.excludeRefs || []) {
		if (!ref) continue;
		const name = resolve(paths.workspace, ref);
		try { exclude.add(realpathSync(name)); } catch { exclude.add(name); }
	}
	const records = [];
	for (const file of files) {
		const stat = localStat(file);
		if (localFile(stat)) records.push([file, stamp(stat)]);
	}
	const key = JSON.stringify([root, paths.workspace, stamp(folder), records, [...exclude]]);
	return { root, records, exclude, key };
}

const validDate = day => /^\d{4}-\d\d-\d\d$/.test(day) &&
	Number.isFinite(Date.parse(day)) && new Date(day).toISOString().slice(0, 10) === day;

function timestamp(ts) {
	if (typeof ts !== 'string' || !validDate(ts.slice(0, 10))) return;
	return ts.match(/^\d{4}-\d\d-\d\d(?:[T ](?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d)?/)[0].replace(' ', 'T');
}

async function metadata(paths, records) {
	const rows = new Map();
	for (const [file] of records) {
		const input = createReadStream(file, { flags: readFlags, encoding: 'utf8' });
		for await (const line of createInterface({ input, crlfDelay: Infinity })) {
			let event;
			try { event = JSON.parse(line); } catch { continue; }
			if (!event || (event.status && !['generated', 'sent'].includes(event.status))) continue;
			const name = generatedName(paths, event.relPath || event.image);
			if (!name) continue;
			let row = rows.get(name) || {};
			// A filename may be reused by a replacement. Never attach details
			// from a different, known generation to the new digest.
			const digest = typeof event.sha256 === 'string' && /^[a-f0-9]{64}$/.test(event.sha256) ? event.sha256 : null;
			if (digest && row.sha256 && digest !== row.sha256) row = {};
			const ts = timestamp(event.ts);
			if (ts && (!row.ts || ts < row.ts)) row.ts = ts;
			// The compact morning log sometimes stores the first words of the
			// prompt under 'outfit'. Avoid inventing a clothing tag from that.
			const fields = albumFields(event);
			if (typeof event.outfit === 'string' && typeof event.prompt === 'string' && event.prompt.startsWith(event.outfit) &&
				!event.tags?.outfit_style) delete fields.outfit;
			if (event.status === 'generated') delete fields.caption;
			if (digest) row.sha256 = digest;
			Object.assign(row, fields);
			rows.set(name, row);
		}
	}
	return rows;
}

async function candidate(root, name, data) {
	const match = name.match(generated);
	if (!data && !match) return;
	const taken = match && timestamp(match.slice(2, 5).join('-') + 'T' + match.slice(5, 8).join(':'));
	if (!data && taken?.length !== 19) return;
	const file = join(root, name);
	const format = imageType[extname(name).toLowerCase()];
	const fd = await open(file, readFlags);
	try {
		const stat = await fd.stat();
		if (!localFile(stat) || stat.size < 13 || stat.size > maxBytes) return;
		const bytes = Buffer.alloc(12);
		if ((await fd.read(bytes)).bytesRead !== bytes.length) return;
		if (format === 'png' ? bytes.toString('hex', 0, 8) !== '89504e470d0a1a0a' :
			format === 'jpeg' ? bytes.toString('hex', 0, 3) !== 'ffd8ff' :
			format !== 'webp' || bytes.toString('latin1', 0, 4) !== 'RIFF' || bytes.toString('latin1', 8, 12) !== 'WEBP') return;
		const { sha256, ...fields } = data || {};
		const id = hash(name + '\0' + (sha256 || [stat.size, stat.mtimeMs].join(':')));
		const mode = fields.mode || match?.[1];
		const ts = fields.ts || taken;
		// The default text-only tool and older history rows can carry a category
		// without a preset. Keep those visible under the same label as the card.
		const scene = fields.scene || (mode === 'morning' || mode === 'wallpaper' ? mode :
			sceneIds.get(fields.category) || fields.category || '');
		const sceneLabel = Object.hasOwn(scenes, scene) ? scenes[scene].label : fields.category || scene;
		return { file, format, sha256, stamp: stamp(stat), item: { ...fields, id, mode, scene, sceneLabel, ts, date: ts?.slice(0, 10) } };
	} finally { await fd.close(); }
}

async function scan(paths, { root, records, exclude }) {
	const history = await metadata(paths, records);
	const files = (await readdir(root, { withFileTypes: true }))
		.filter(entry => entry.isFile() && !exclude.has(join(root, entry.name)));
	const rows = [];
	for (let i = 0; i < files.length; i += 12) {
		const batch = await Promise.all(files.slice(i, i + 12).map(({ name }) =>
			candidate(root, name, history.get(name)).catch(() => null)));
		for (const row of batch) if (row) rows.push(row);
	}
	rows.sort((a, b) => (b.item.ts || '').localeCompare(a.item.ts || '') || a.item.id.localeCompare(b.item.id));
	return new Map(rows.map(row => [row.item.id, row]));
}

// One shared, short-lived scan for a mounted instance and its parallel thumbnail
// requests. No image bytes in this cache. Reads always revalidate the file.
let last;
export function invalidateCatalog() { last = undefined; }

export function photoRevision(row) {
	return hash(row.item.id + '\0' + row.stamp);
}

export function currentPhoto(paths, row) {
	const source = roots(paths);
	return Boolean(source && !source.exclude.has(row.file) && stamp(localStat(row.file)) === row.stamp);
}

export async function catalog(paths, { refresh = false } = {}) {
	const source = roots(paths);
	if (!source) return new Map();
	if (!refresh && source.key === last?.key && Date.now() < last.until) return last.promise;
	const promise = scan(paths, source);
	last = { key: source.key, until: Date.now() + 15_000, promise };
	try { return await promise; }
	catch (error) {
		if (last?.promise === promise) last = undefined;
		throw error;
	}
}

export async function photoBytes(row, edge) {
	const file = row.file;
	const stat = localStat(file);
	if (!localFile(stat) || stamp(stat) !== row.stamp) throw new Error('图片已更改');
	const bytes = readGeneratedImage(file, maxBytes);
	if (stamp(localStat(file)) !== row.stamp || (row.sha256 && hash(bytes) !== row.sha256)) throw new Error('图片已更改');
	const source = imageDecoder()(bytes, { limitInputPixels: 20_000_000, failOn: 'warning' });
	const meta = await source.metadata();
	if (!meta.width || !meta.height || meta.format !== row.format || meta.pages > 1) throw new Error('无效图片');
	if (!edge) {
		if (row.format === 'png' && !bytes.includes(Buffer.from('0000000049454e44ae426082', 'hex'))) throw new Error('图片不完整');
		await source.greyscale().raw().toBuffer();
		return bytes;
	}
	return source.rotate().resize(edge, edge, { fit: 'inside', withoutEnlargement: true })
		.flatten({ background: '#ffffff' }).jpeg({ quality: edge > 512 ? 88 : 78 }).toBuffer();
}

export function listPhotos(index, prefs, params) {
	const from = params.get('from'), to = params.get('to');
	const after = params.get('after'), limit = Number(params.get('limit') || '24');
	const scene = params.get('scene'), engine = params.get('engine');
	const outfit = (params.get('outfit') || '').trim().toLowerCase();
	const starred = params.get('favorite') === '1';
	if ((from && !validDate(from)) || (to && !validDate(to)) || (from && to && from > to) ||
		!Number.isInteger(limit) || limit < 1 || limit > 60 || outfit.length > 160 ||
		scene?.length > 64 || engine?.length > 64 || (after && !/^[a-f0-9]{64}$/.test(after))) return null;
	const favorites = new Set(prefs.favorites.filter(id => index.has(id)));
	const scenesSeen = new Map(), engines = new Set(), outfits = new Set();
	const rows = [];
	for (const { item } of index.values()) {
		if (item.scene) scenesSeen.set(item.scene, item.sceneLabel);
		if (item.engine) engines.add(item.engine);
		if (item.outfit && outfits.size < 300) outfits.add(item.outfit);
		const favorite = favorites.has(item.id);
		if ((starred && !favorite) || (scene && item.scene !== scene) || (engine && item.engine !== engine)) continue;
		if ((from && (!item.date || item.date < from)) || (to && (!item.date || item.date > to))) continue;
		if (outfit && !item.outfit?.toLowerCase().includes(outfit)) continue;
		const { id, date, sceneLabel, aspect } = item;
		rows.push({ id, date, sceneLabel, aspect, favorite });
	}
	const start = after ? rows.findIndex(item => item.id === after) + 1 : 0;
	if (after && !start) return null;
	const items = rows.slice(start, start + limit);
	return {
		ok: true, mounted: true, items, total: rows.length, favorites: favorites.size,
		next: start + limit < rows.length ? items.at(-1).id : null, frame: prefs.frame,
		options: { scenes: [...scenesSeen], engines: [...engines], outfits: [...outfits] },
	};
}
