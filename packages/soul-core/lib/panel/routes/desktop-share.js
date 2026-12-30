import { isDeepStrictEqual } from 'node:util';
import { readShareConfig } from '../../desktop-share.js';

export async function handleDesktopShareRoute({ path, req, send, post, body, guard, deps }) {
	const { getConfig, saveConfig, llmRouter } = deps;
	if (path === '/desktop-share/config' && post) {
		if (!guard()) return true;
		if (!/^application\/json\b/i.test(req?.headers?.['content-type'] ?? '')) {
			send(415, { ok: false, error: '需要 JSON 请求。' });
			return true;
		}
		const b = await body();
		const share = readShareConfig({ desktopPet: { share: b?.share } });
		if (share.route === 'disabled' || !isDeepStrictEqual(share, b?.share)) {
			send(200, { ok: false, error: '请检查共享来源、视觉 API 和备用开关。' });
			return true;
		}
		if (share.api) {
			const { provider, model } = share.api;
			const selected = await llmRouter.validateSelection(share.api);
			let info;
			try { if (selected.ok) info = await llmRouter.llm()?.resolveModelInfo?.(provider, model); }
			catch { /* 不向面板暴露提供方异常内容。 */ }
			if (!selected.ok || selected.selection.provider !== provider || selected.selection.model !== model ||
				!info?.inputModalities?.includes('image')) {
				send(200, { ok: false, error: '请选用当前目录中明确支持图片的 API 模型。' });
				return true;
			}
		}
		if (!isDeepStrictEqual(b.expected, readShareConfig(getConfig()))) {
			send(200, { ok: false, error: '共享设置已变动，请刷新后重试。' });
			return true;
		}
		saveConfig({ desktopPet: { share } });
		send(200, { ok: true, share });
		return true;
	}
	return false;
}
