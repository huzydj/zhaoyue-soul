import { createHash } from 'node:crypto';
import { readGeneratedImage, resolveSafeGeneratedImage } from './draw-engine.mjs';
import { recordAlbumEvent } from './album-store.mjs';
import { prepareReview } from './review.mjs';

export const MAX_QQ_BYTES = 20 * 1024 * 1024;

// Pre-upgrade jobs may already have an archived original. Verify the saved
// bytes, then use the same review gate without buying or overwriting anything.
export async function prepareDrawResults(batch, paths, signal, candidates = new Map()) {
	if (!candidates.size) for (const [index, item] of batch.items.entries()) {
		signal.throwIfAborted();
		const r = item.result;
		if (!r?.relPath || !r.sha256) continue;
		try {
			const file = resolveSafeGeneratedImage(r.relPath, paths);
			const bytes = readGeneratedImage(file, MAX_QQ_BYTES);
			if (createHash('sha256').update(bytes).digest('hex') !== r.sha256) continue;
			candidates.set(index, { result: {
				...r, bytes, archived: true, canRedo: false,
				brief: '升级前已保存，原始提示不可用。检查图中人物和构图，无需再次保存。',
				publish({ drawRequestId, sessionId }) {
					if (!recordAlbumEvent(paths, { relPath:r.relPath, sha256:r.sha256, drawRequestId, sessionId }))
						throw new Error('已保存的图片不可用。');
				},
			} });
		} catch { /* Never send a missing or replaced original. */ }
	}
	return prepareReview(batch, candidates, signal);
}
