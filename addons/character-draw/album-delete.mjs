import { createHash } from 'node:crypto';
import { readFileSync, unlinkSync } from 'node:fs';
import { basename, join, relative } from 'node:path';
import { generatedName, notesFile, readFlags, readSettings, regular, replace, settings } from './album-store.mjs';
import { catalog, currentPhoto, invalidateCatalog, photoBytes, photoRevision } from './album-catalog.mjs';

const changed = () => ({ status: 409, error: '照片已更改或暂不可用，请刷新后核对' });

function withoutPhoto(lines, paths, name, digest) {
	// Older rows sometimes only carry an absolute image path. Preserve unrelated
	// rows byte-for-byte, including comments, malformed data and line endings.
	return lines.replace(/[^\n]+\n?/g, line => {
		let entry;
		try { entry = JSON.parse(line); } catch { return line; }
		if (generatedName(paths, entry?.relPath || entry?.image) !== name) return line;
		return entry.sha256 && entry.sha256 !== digest ? line : '';
	});
}

// All album edits run through the shared edit queue. Read the ledgers *after*
// the asynchronous host hook. No await between reading and replacing them, so
// synchronous appends from other in-flight drawings cannot be lost.
function erase(paths, row, files, sha256, active) {
	const { id } = row.item;
	const changes = [];
	const edit = (file, transform) => {
		if (!regular(file)) return;
		const before = readFileSync(file, { flag: readFlags, encoding: 'utf8' });
		const after = transform(before);
		if (before !== after) changes.push({ file, before, after });
	};
	for (const file of files.records)
		edit(file, text => withoutPhoto(text, paths, basename(row.file), sha256));
	edit(files.prefs, text => {
		const prefs = JSON.parse(text);
		prefs.favorites = prefs.favorites.filter(key => key !== id);
		delete prefs.feedback?.[id];
		delete prefs.styles?.[id];
		return JSON.stringify(prefs);
	});
	edit(files.manifest, text => {
		const frame = JSON.parse(text);
		frame.images = frame.images.filter(file => file !== basename(files.slide));
		return JSON.stringify(frame);
	});
	const slide = regular(files.slide) && readFileSync(files.slide, { flag: readFlags });
	let saved = 0, removed = false;
	try {
		for (const { file, after } of changes) { replace(file, after); saved++; }
		if (slide) { unlinkSync(files.slide); removed = true; }
		// Delete the original last so a failed edit can be retried from the panel.
		if (!active()) throw new Error('照片已更改');
		unlinkSync(row.file);
	} catch (error) {
		if (removed) replace(files.slide, slide);
		for (const { file, before } of changes.slice(0, saved).reverse()) replace(file, before);
		throw error;
	} finally { invalidateCatalog(); }
}

export async function deletePhoto(paths, { id, revision, scope }, mounted, drawOps) {
	const row = (await catalog(paths, { refresh: true })).get(id);
	if (!row) return null;
	const active = () => mounted() && currentPhoto(paths, row);
	if (revision !== photoRevision(row) || !active()) return changed();
	let sha256;
	try { sha256 = createHash('sha256').update(await photoBytes(row)).digest('hex'); }
	catch { return changed(); }
	if (!active()) return changed();
	const dir = join(paths.dshHome, 'fish-soul', 'album-frame');
	const files = { records: [paths.historyPath, notesFile(paths)], prefs: settings(paths),
		manifest: join(dir, 'index.json'), slide: join(dir, id + '.jpg') };
	// Reject unsafe or broken state before any irreversible conversation edit.
	for (const file of [...files.records, files.manifest, files.slide]) regular(file);
	readSettings(paths);
	if (regular(files.manifest) && !Array.isArray(JSON.parse(readFileSync(files.manifest, { flag: readFlags })).images))
		throw new Error('相框目录无效');
	if (scope === 'all' && !drawOps?.beforeDelete)
		return { status: 409, error: '会话清理暂不可用，未删除照片' };
	const relPath = relative(paths.workspace, row.file).replaceAll('\\', '/');
	let result;
	try {
		result = await drawOps?.beforeDelete?.({ relPath, sha256, scope, active });
	} catch (error) {
		if (Number.isInteger(error?.status) && error.status >= 400 && error.status <= 599 && error.message)
			return { status: error.status, error: error.message };
		return { status: 500, error: '无法核对关联记录，请稍后重试' };
	}
	if (scope === 'all' && typeof result?.linked !== 'boolean')
		return { status: 409, error: '无法确认关联会话的清理结果，已保留照片' };
	if (!active()) return result?.linked && scope === 'all' ?
		{ status: 409, error: '已处理关联会话，照片已更改或暂不可用，请刷新后核对' } : changed();
	try { erase(paths, row, files, sha256, active); }
	catch {
		return { status: 500, error: '无法完成相册清理，请核对目录权限并重试' +
			(scope === 'all' ? '。关联会话可能已清理' : '') };
	}
	return { ok: true, linked: result?.linked === true, messages: result?.messages ?? 0,
		previews: result?.previews ?? 0, retained: result?.retained ?? 0 };
}
