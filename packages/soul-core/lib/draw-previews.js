import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync, unlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { dshHome } from '@zhaoyue-soul/shared/instance';
import { service } from './gateway-util.js';
import { importDshPackage } from './hostdeps.mjs';

export async function legacyPreviewId(ctx, produce) {
	const host = service(ctx, 'attachments');
	if (!host?.normalizationPolicy || !host.imageLimits) return;
	const { prepareImageFile } = await importDshPackage('dsh-attachment-local');
	const { ref } = await prepareImageFile({ data: await produce(), mediaType: 'image/webp' },
		host.imageLimits, host.normalizationPolicy);
	return ref.attachmentId;
}

// Attachment objects are shared across sessions. Only collect named preview
// objects on the known DSH backend. A partial scan, changes during scanning,
// an unflushed writer or another reference always wins over reclamation.
export async function collectPreviews(ctx, row) {
	const ids = new Set(row.previewIds);
	const result = { previews: 0, retained: ids.size };
	if (!ids.size) return result;
	try {
		const attachments = service(ctx, 'attachments');
		const sessions = service(ctx, 'sessions');
		const store = service(ctx, 'sessionPersistence');
		const root = resolve(dshHome(), 'attachments', 'v1');
		if (attachments?.root !== root || realpathSync(root) !== root) return result;
		const free = new Set(row.input.data.content.filter(b => b.type === 'image' &&
			/^preview-\d+\.webp$/.test(b.attachment?.name)).map(b => b.attachment.attachmentId).filter(id => ids.has(id)));
		const scan = events => {
			for (const e of events) {
				if (!free.size) break;
				const text = JSON.stringify(e);
				for (const id of free) if (text.includes(id)) free.delete(id);
			}
		};
		await store.flush();
		const before = await store.list();
		for (const entry of before) {
			if (!free.size || entry.formatStatus !== 'current' || entry.location?.kind !== 'jsonl') return result;
			const log = await store.readStoredLog(entry.location.path, entry.header.id);
			if (log.tornTruncateTo != null || log.recoveredTail?.length) return result;
			scan(log.events);
		}
		const after = await store.list();
		const revisions = new Map(before.map(x => [x.header.id, x.revision]));
		if (before.length !== after.length || after.some(x => !x.revision || revisions.get(x.header.id) !== x.revision)) return result;
		for (const live of sessions.list()) scan(live.snapshotEvents());
		for (const id of free) {
			const hash = id.slice(7);
			if (!/^[0-9a-f]{64}$/.test(hash)) continue;
			const path = join(root, 'objects', hash.slice(0, 2), hash);
			const st = lstatSync(path, { throwIfNoEntry: false });
			if (!st) { result.retained--; continue; }
			if (!st.isFile() || st.nlink !== 1 || st.size > 20 * 1024 * 1024 || realpathSync(path) !== path ||
				createHash('sha256').update(readFileSync(path)).digest('hex') !== hash) continue;
			unlinkSync(path);
			result.previews++;
			result.retained--;
		}
	} catch { /* Report unverified or shared objects separately. */ }
	return result;
}
