import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { hostAnchorUrl } from '@zhaoyue-soul/shared/hostdeps';

const hostRequire = createRequire(hostAnchorUrl());

// Build only request-scoped image references. Neither transport admits a
// screenshot to the DSH attachment store or to the owner's chat history.
export async function companionContent({ kind, text, jpeg, historyJpeg }, valid) {
	if (!['CHAT', 'DETAIL', 'OBS', 'SUMMARY'].includes(kind) || !text || !valid() ||
		(historyJpeg && (!jpeg || !['CHAT', 'DETAIL'].includes(kind))) ||
		(kind === 'SUMMARY' && jpeg) || (kind === 'OBS' && !jpeg)) throw Error('Invalid companion input');
	const content = [{ type: 'text', text }];
	const images = new Map();
	for (const frame of [jpeg, historyJpeg].filter(Boolean)) {
		if (!Buffer.isBuffer(frame) || frame.length > 600000 || frame.length < 4) throw Error('Invalid frame');
		const { width, height, format } = await hostRequire('sharp')(frame).metadata();
		if (format !== 'jpeg' || !width || !height || !valid()) throw Error('Invalid frame');
		const ref = { attachmentId: 'sha256:' + createHash('sha256').update(frame).digest('hex'),
			mediaType: 'image/jpeg', bytes: frame.length, width, height };
		if (historyJpeg) content.push({ type: 'text', text: images.size ? '历史参考帧，仅用于回顾，不可据此操作。' : '本轮当前画面' });
		images.set(ref, frame);
		content.push({ type: 'image', attachment: ref });
	}
	return { content, images };
}

export async function temporaryFrame(images, ref, target, valid) {
	let data = images.get(ref);
	if (!data || !valid()) throw Error('Frame unavailable');
	let { width, height } = ref;
	if (width > target.width || height > target.height || data.length > target.maxBytes) {
		const result = await hostRequire('sharp')(data)
			.resize(target.width, target.height, { fit: 'inside', withoutEnlargement: true })
			.jpeg().toBuffer({ resolveWithObject: true });
		data = result.data;
		({ width, height } = result.info);
	}
	if (!valid() || data.length > target.maxBytes) throw Error('Frame unavailable');
	return { width, height, data, bytes: data.length, mediaType: ref.mediaType };
}
