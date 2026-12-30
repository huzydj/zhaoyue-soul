// 只预览静态选择。不要在实例检查时探测订阅、模型端点或输出账号和单聊标识。
import {
	FEATURES, TASKS, backgroundRule, validateBackground, videoWatcherEnabled, cleanChatApi, cleanFallbackApi,
	chatModelsConfig, qqFlash, resolveChatModel, validateChatModels, OWNER_WEB_CHANNEL_ID, readShareConfig, readOwnerBrain
} from '@zhaoyue-soul/core/cli/doctor';
import { directVideoEnabled, videoPolicy } from '@zhaoyue-soul/shared/video-policy';

const choice = sel => [sel.provider, sel.model, sel.reasoningEffort].filter(Boolean).join('/');

export function configuredApis(settings) {
	const choices = [
		...validateBackground(settings),
		...validateChatModels(settings.chatModels, settings.masterQqUin)
	];
	function add(raw, clean, path) {
		if (raw == null) return;
		if (!clean || (raw.reasoningEffort && !clean.reasoningEffort)) throw new Error(path + ' 的普通 API 或档位无效');
		choices.push(clean);
	}
	const fallback = settings.ownerBrain?.fallbackApi;
	add(fallback, cleanFallbackApi(fallback), 'ownerBrain.fallbackApi');
	const share = readShareConfig(settings);
	if (share.api) choices.push(share.api);
	for (const [key] of FEATURES) {
		const raw = settings.models?.[key];
		if (raw?.provider || raw?.model) add(raw, cleanChatApi(raw), 'models.' + key);
	}
	return choices;
}

export function ownerApi(settings, primary) {
	return resolveChatModel(settings.chatModels, OWNER_WEB_CHANNEL_ID) ?? primary;
}

function sharePlan(settings, primary) {
	if (settings.desktopPet?.enabled === false) return '桌宠已停用';
	const share = readShareConfig(settings);
	if (share.route === 'disabled') return '配置无效，已停用';
	const follow = share.route === 'follow';
	const route = follow ? readOwnerBrain(settings).route : share.route;
	const via = follow ? '跟随主聊 ' : '指定来源 ';
	const api = share.api ? choice(share.api) : '';
	if (route === 'api') {
		const owner = ownerApi(settings, primary);
		const permitted = api && (!follow || (share.api.provider === owner.provider && share.api.model === owner.model));
		return via + 'API · ' + (permitted ? api : '未授权匹配的视觉 API，无法共享') + ' · 不使用备用';
	}
	const source = route === 'siwc' ? 'SIWC' : 'ACP 不支持屏幕共享';
	return via + source + ' · ' + (share.fallback ? '启动时可备用 ' + api : '不允许启动备用') +
		(share.retryVision && route === 'siwc' ? ' · 主聊回退到 ' + api + ' 时允许读图' : '');
}

export function modelPlan(config, settings, primary) {
	const chat = chatModelsConfig(settings.chatModels);
	const sub = settings.ownerBrain?.backgroundSiwc === true;
	const addon = config.addons?.['deep-video'];
	const direct = addon && directVideoEnabled(videoPolicy(addon === true ? {} : addon), settings);
	const plan = [
		'离线配置预览。只在对应功能运行时生效，实际请求仍需核实来源、绑定、登录状态和模型能力。',
		'主人主聊 ' + readOwnerBrain(settings).route + ' · 普通 API 默认 ' + choice(ownerApi(settings, primary)),
		'桌宠共享 ' + sharePlan(settings, primary),
		(settings.qq?.ownerOnly === true ? 'QQ 仅限主人' : '其他 QQ 私聊 ' + choice(chat.guest ?? cleanFallbackApi(chat.private) ?? qqFlash) +
			' · QQ 群 ' + choice(cleanFallbackApi(chat.group) ?? qqFlash)) +
			(settings.bili?.ownerOnly === true ? ' · B 站仅限主人' : '') + ' · B 站摘要 ' + choice(chat.biliSummary ?? qqFlash) +
			' · 单聊覆盖 ' + chat.overrides.length + ' 项',
		'本人后台订阅授权' + (sub ? '已开' : '已关')
	];
	for (const task of TASKS) {
		const rule = backgroundRule(settings, task.feature, task.id);
		const watcher = task.id === 'videoWatch';
		const budget = rule.maxTokens === 'auto' ? 'auto/' + rule.retryTokens : rule.maxTokens;
		const api = 'API ' + choice(rule.api ?? primary) + ' · ' + budget;
		let route;
		if (watcher && !direct) route = addon ? '当前使用服务摘要，无独立助手' : '未启用深看插件';
		else if (rule.route === 'off' || (watcher && !videoWatcherEnabled(settings))) route = watcher ? '只取抽样材料' : '模型已停用';
		else if (!sub || rule.route === 'api') route = api;
		else {
			const fallback = rule.fallback === 'api' ? api : watcher ? '只取抽样材料' : '停止';
			route = '本人 SIWC ' + rule.model + '/' + rule.reasoningEffort + (rule.cache ? ' · 前缀复用' : ' · 独立请求') +
				' · ' + rule.timeoutMs + 'ms → ' + fallback;
			if (rule.fallback !== 'api' && !watcher) route += ' · 非本人 ' + api;
		}
		plan.push('[模型] ' + task.id + ' · ' + task.label + ' · ' + route);
	}
	return plan;
}
