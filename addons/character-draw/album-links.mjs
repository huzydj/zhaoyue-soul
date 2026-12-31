import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { notesFile, readFlags, regular } from './album-store.mjs';
import { imageDecoder, readGeneratedImage, resolveSafeGeneratedImage } from './draw-engine.mjs';

const conflict = message => Object.assign(new Error(message), { status: 409 });

// Only accept associations reconstructed on the server. An edited caption,
// guessed path, URL parameter or id in the browser is never an erasure key.
export function albumOperations(paths, getQueue, erase) {
	return {
		async beforeDelete({ relPath, sha256, scope, active }) {
			const queue = getQueue?.();
			if (!queue && existsSync(join(paths.dshHome, 'fish-soul', 'draw-jobs.json')))
				throw conflict('无法核对绘图队列，未删除照片。');
			const jobs = queue?.forgetPhoto(relPath, sha256, { checkOnly: true }) ?? [];
			const notes = [], file = notesFile(paths);
			if (regular(file)) {
				for (const line of readFileSync(file, { flag: readFlags, encoding: 'utf8' }).split('\n')) {
					let row;
					try { row = JSON.parse(line); } catch { continue; }
					if (row?.relPath === relPath && row.sha256 === sha256) notes.push(row);
				}
			}
			if (!active()) throw conflict('相册已变化，请刷新。');
			const result = await erase?.({
				relPath, sha256, scope, active,
				links: notes.filter(x => x.drawRequestId && x.sessionId)
					.map(x => ({ sessionId: x.sessionId, request: x.drawRequestId })),
				jobs, caption: notes.findLast(x => x.caption)?.caption,
				// Legacy jobs expire. Reproduce the old preview in memory only, so
				// a retained copy can still be identified by its exact digest.
				preview: async () => {
					if (!active()) throw conflict('照片已变化，请刷新。');
					const bytes = readGeneratedImage(resolveSafeGeneratedImage(relPath, paths), 20 * 1024 * 1024);
					return imageDecoder()(bytes, { limitInputPixels: 20_000_000 })
						.autoOrient().resize(1280, 1280, { fit: 'inside', withoutEnlargement: true })
						.webp({ quality: 88 }).toBuffer();
				}
			});
			if (active() && (scope === 'album' || result?.linked != null))
				queue?.forgetPhoto(relPath, sha256);
			return result;
		}
	};
}
