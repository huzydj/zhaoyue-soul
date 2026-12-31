import { handleAlbumRoute } from './album.mjs';
import { albumOperations } from './album-links.mjs';
import { generateImage, loadConfig } from './draw-engine.mjs';
import { ProviderError } from './providers.mjs';
import { isObject, RecipeError, requireValue } from './recipe.mjs';
import { drawingState, prepareSettings } from './settings.mjs';

async function limitedBody(req, bytes) {
	const tooLarge = () => { throw Object.assign(new RecipeError('配置过大，请缩小工作流。'), { status: 413 }); };
	if (Number(req.headers?.['content-length']) > bytes) tooLarge();
	const chunks = [];
	let length = 0;
	for await (const chunk of req.iterator({ destroyOnReturn: false })) {
		length += chunk.length;
		if (length > bytes) { req.resume(); tooLarge(); }
		chunks.push(Buffer.from(chunk));
	}
	return Buffer.concat(chunks).toString('utf8');
}

export function createDrawPanel(paths, inline, { getQueue } = {}) {
	return async function drawPanel(request) {
		const { method, path, req, send, current } = request;
		try {
			if (path.startsWith('/album/')) {
				const cfg = loadConfig(paths, inline);
				return await handleAlbumRoute({ ...request, readBody: req => limitedBody(req, 16384),
					drawOps: albumOperations(paths, getQueue, request.eraseDraw) },
					{ ...paths, excludeRefs: [cfg.refImage, cfg.fallbackRefImage].filter(Boolean) });
			}
			if (method === 'GET' && path === '/draw/state') return send(200, drawingState(paths, inline).state);
			if (method !== 'POST' || !['/draw/save', '/draw/preview'].includes(path))
				return send(404, { ok: false, error: '没有此绘图操作。' });
			const data = await limitedBody(req, 4 * 1024 * 1024);
			let body;
			try { body = JSON.parse(data); } catch { /* invalid request */ }
			requireValue(isObject(body), '绘图设置需要 JSON 对象。');
			if (!current()) return send(409, { ok: false, error: '绘图插件已切换，请刷新。' });
			const save = path === '/draw/save';
			const settings = prepareSettings(paths, inline, body, save);
			if (save) return send(200, settings);
			const { prompt, mode, scene, aspect, text, outfit } = body.sample ?? {};
			requireValue(typeof prompt === 'string' && prompt.trim() &&
				[prompt, text, outfit].every(x => x == null || (typeof x === 'string' && x.length <= 4096)),
			'请填写简短的预览内容。');
			// No sample-supplied files, engine override, credentials or dispatch flags.
			const { refImage, ...preview } = await generateImage({
				paths, settings, dryRun: true, prompt, mode, scene, aspect, text, outfit,
			});
			return send(200, { ok: true, preview: { ...preview, useReference: Boolean(refImage) } });
		} catch (error) {
			if (error instanceof RecipeError || error instanceof ProviderError)
				return send(error.status ?? 400, { ok: false, error: error.message });
			if (error?.code) return send(500, { ok: false, error: '本机绘图文件读写失败。请检查目录和权限。' });
			return send(400, { ok: false, error: '请检查服务、场景、参考图和工作流输入配置。' });
		}
	};
}
