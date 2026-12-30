import { createHash } from 'node:crypto';
import { imageDecoder, readGeneratedImage, resolveSafeGeneratedImage } from './draw-engine.mjs';

const MAX_QQ_BYTES = 20 * 1024 * 1024;

// Send downscaled previews to the model. Hold the verified original bytes
// outside DSH, so a caption, an edited path or a sticker cannot replace them.
export async function prepareDrawResults(batch, paths, attachments, signal) {
	const images = [];
	const albumImages = [];
	const content = [{ type: 'text', text: '' }];
	for (const [i, item] of batch.items.entries()) {
		signal.throwIfAborted();
		const label = '第 ' + (i + 1) + ' 张';
		const r = item.result;
		if (!r) {
			content.push({ type: 'text', text: label + (item.interrupted ? '因服务重启中断，结果待核对。' : '生成失败。') });
			continue;
		}
		try {
			const file = resolveSafeGeneratedImage(r.relPath, paths);
			const bytes = readGeneratedImage(file, MAX_QQ_BYTES);
			if (createHash('sha256').update(bytes).digest('hex') !== r.sha256) throw new Error('绘图文件已变更');
			const data = await imageDecoder()(bytes, { limitInputPixels: 20_000_000 })
				.autoOrient().resize(1280, 1280, { fit: 'inside', withoutEnlargement: true }).webp({ quality: 88 }).toBuffer();
			signal.throwIfAborted();
			const attachment = await attachments.saveImage({ data, mediaType: 'image/webp', name: 'preview-' + (i + 1) + '.webp' });
			if (!attachment?.attachmentId && !attachment?.id) throw new Error('预览未保存');
			images.push(bytes);
			albumImages.push({ relPath: r.relPath, sha256: r.sha256 });
			const note = [r.scene, r.engine, r.quality, r.size, r.seconds + 's', r.stickers].filter(Boolean).join(' · ');
			content.push({ type: 'text', text: label + '（' + note + '）' }, { type: 'image', attachment });
		} catch {
			signal.throwIfAborted();
			content.push({ type: 'text', text: label + '已生成，但原件或预览不可用，本次不附送。' });
		}
	}
	signal.throwIfAborted();
	content[0].text = '【之前请求的绘图结果】共 ' + batch.items.length + ' 张。' +
		(images.length ? '请看随附的 ' + images.length + ' 张预览，以自己的口吻配一条简短文字。系统会把相应原图按请求顺序和配文一起发到原 QQ 私聊。' :
			'没有可发送的图片，请简短说明原因。') +
		'如有失败或中断请说明。此刻尚未送达。只回复正文，不插图片、路径或链接，不调用工具、不重复生成。';
	return { content, images, albumImages };
}
