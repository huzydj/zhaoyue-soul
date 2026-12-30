// 后台模型面板只接触路由参数、目录和版本。账号凭据不进入请求或响应。
import { createHash } from 'node:crypto';
import { deepMerge } from '@zhaoyue-soul/shared/instance';
import { backgroundState, validateBackground } from './background-policy.js';
import { backgroundSiwcCatalog, siwcSummaryAvailable } from './siwc-gate.js';
import { readOwnerBrain } from './owner-brain.js';

function revision(cfg) {
	return createHash('sha256').update(JSON.stringify([
		cfg.ownerBrain?.backgroundSiwc === true, cfg.backgroundModels ?? {}, cfg.models ?? {}
	])).digest('hex');
}

export function backgroundSettings(cfg) {
	validateBackground(cfg);
	return { ...backgroundState(cfg, backgroundSiwcCatalog()), available: siwcSummaryAvailable(), revision: revision(cfg) };
}

export async function saveBackground(body, { getConfig, saveConfig, llmRouter }) {
	if (Object.keys(body).some(k => !['backgroundSiwc', 'backgroundModels', 'expected'].includes(k))) {
		throw new Error('后台模型请单独保存');
	}
	const patch = {};
	if (body.backgroundSiwc !== undefined) {
		const cfg = getConfig();
		patch.ownerBrain = { ...(!cfg.ownerBrain ? { route: readOwnerBrain(cfg).route } : {}), backgroundSiwc: body.backgroundSiwc };
	}
	if (body.backgroundModels !== undefined) patch.backgroundModels = body.backgroundModels;
	for (const api of validateBackground(patch)) {
		const check = await llmRouter.validateSelection(api);
		if (!check.ok) throw new Error(check.error || '普通 API 配置不可用');
	}
	const cfg = getConfig();
	if (body.expected !== undefined && body.expected !== revision(cfg)) throw new Error('后台模型配置已变动，请刷新后重试');
	validateBackground(deepMerge(cfg, patch));
	saveConfig(patch);
	return backgroundSettings(getConfig());
}
