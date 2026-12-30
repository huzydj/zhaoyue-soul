// Diagnostics only. Do not print values, walk dynamic maps or treat third-party
// options as mistakes in the core schema.
import { importDshPackage } from '@zhaoyue-soul/shared/hostdeps';
import { localVideoPolicy } from '@zhaoyue-soul/shared/video-policy';
import { fishSoulConfigSchema, ownerRecallLimits, rerankConfig, resolveRerankTarget, biliLinkError } from '@zhaoyue-soul/core/cli/doctor';

const z = (await importDshPackage('schemastery', { optional: true }))?.default;
const sections = z && fishSoulConfigSchema(z).dict;
const top = 'stateDir profile web model providers siwc bridge personaFile quirksDir settingsSource core addons room panel dsh retrieval timeZone roleTimeZone localVideo';
const fixed = {
	web: 'host port publicUrl trustedHosts tlsCert tlsKey',
	bridge: 'host port enabled',
	model: 'id name provider api apiKeyEnv baseURL displayName reasoningEfforts input maxTokens contextWindow extraModels',
	dsh: 'bundles overlayFile',
	panel: 'units backupDir',
	retrieval: 'rerankPort',
	room: 'python voice display',
	settingsSource: 'path sections'
};

export function checkKeys(config, local, warn) {
	function inspect(obj, valid, name) {
		if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return;
		const fields = new Set(typeof valid === 'string' ? valid.split(' ') : valid);
		for (const key of Object.keys(obj)) if (!fields.has(key)) {
			const label = /^[A-Za-z][a-zA-Z0-9_-]{0,39}$/.test(key) ? key : '(已隐藏)';
			warn(name + '.' + label + ' 未识别，检查拼写或扩展版本');
		}
	}
	inspect(config, top, 'instance');
	for (const [section, valid] of Object.entries(fixed)) inspect(config[section], valid, section);
	if (!sections) return warn('宿主缺少配置描述，已跳过核心字段提示');
	for (const [name, layer] of [['core', config.core], ['local', local]]) {
		inspect(layer, [...Object.keys(sections), 'conversation', 'routines', 'commandAliases'], name);
		for (const section of ['memory', 'ownerBrain', 'retrieval', 'embedding', 'storage', 'sessions', 'qq', 'bili', 'douyin', 'desktopPet']) {
			const schema = sections[section]?.dict;
			if (schema) inspect(layer?.[section], Object.keys(schema), name + '.' + section);
		}
		const share = layer?.desktopPet?.share;
		inspect(share, 'route api fallback retryVision', name + '.desktopPet.share');
		inspect(share?.api, 'provider model', name + '.desktopPet.share.api');
	}
}

export function reportSettings(i, settings, local, envSettings, { check, warn, info }) {
	checkKeys(i.config, local, warn);
	const issue = biliLinkError(settings.bili, settings.masterQqUin);
	if (issue) check(false, issue);
	for (const key of ['qq', 'bili']) {
		const ownerOnly = settings[key]?.ownerOnly;
		if (ownerOnly !== undefined && typeof ownerOnly !== 'boolean') check(false, key + '.ownerOnly 必须为布尔值');
		if (ownerOnly === true) info(key + ' 仅限主人' + (settings[key].enabled ? '' : '（通道未启用）'));
	}
	if (i.offline) warn('隔离恢复状态，启动已锁定。核对恢复清单和待处理任务后再解除。');
	if (settings.douyin?.groupReply) warn('抖音群回复暂不支持，此项不会生效');
	if (settings.douyin?.browse?.shareInDm) warn('抖音私信分享暂不支持，仅可发往已获准的 QQ 目标');
	const zone = i.env.ZHAOYUE_TIME_ZONE || 'Asia/Shanghai';
	info('当地时区 ' + zone + '，角色时区 ' + (i.env.ZHAOYUE_ROLE_TIME_ZONE || zone));
	const video = localVideoPolicy({}, i.env, settings.tools?.web);
	info('本地视频上限 ' + video.maxMiB + ' MiB、开头 ' + video.maxSeconds + ' 秒');
	const limits = ownerRecallLimits(settings.retrieval);
	const port = i.env.ZHAOYUE_RERANK_PORT;
	const target = resolveRerankTarget(settings.retrieval?.rerank, port);
	const rank = !target ? '未配置重排地址，关闭' : rerankConfig(settings.retrieval?.rerank).enabled ? target.endpoint.replace(/^https?:\/\//, '') : '偏好已关闭';
	info('主人记忆上限 ' + limits.topK + ' 条、' + limits.charBudget + ' 字符，降级 ' + limits.fallbackTopK + ' 条。重排 ' + rank);
	info(settings.memory?.autoExtract ? '自动提炼已开启，按完整消息及预算分批确认' : '自动提炼已关闭，新增流水仅保留为短期上下文');
	if (!i.opts.sources) return;
	const layers = [['宿主默认', {}], ...(i.file ? [['template', i.layers[0]],
		...(i.config.settingsSource ? [['settingsSource', i.layers[1]]] : []), ['instance.core', i.config.core]] : []),
		['local', local], ['env', envSettings]];
	info('同名字段覆盖顺序 ' + layers.map(([name]) => name).join(' → ') + '，数组整体替换');
	const fields = {
		ownerBrain: ['route', 'effort', 'desktopEffort', 'roomEffort', 'acpModel', 'fallbackApi', 'backgroundSiwc'],
		desktopPet: ['enabled', 'share'],
		qq: ['ownerOnly'],
		bili: ['ownerOnly'],
		memory: ['autoExtract', 'idleMinutes', 'maxLines'],
		retrieval: ['topK', 'tokenBudget', 'ownerTopK', 'ownerCharBudget', 'ownerFallbackTopK', 'rerank'],
		voice: ['enabled', 'sttProvider', 'ttsProvider', 'sttApiKey', 'ttsApiKey'],
		embedding: ['enabled', 'baseURL', 'model', 'apiKey'],
		sessions: ['workspacePath', 'replyTarget']
	};
	for (const [section, names] of Object.entries(fields)) {
		for (const field of names) {
			const from = layers.filter(([, layer]) => Object.hasOwn(layer?.[section] ?? {}, field)).map(([name]) => name);
			if (from.length) info(section + '.' + field + ' ← ' + from.reverse().join(' ← '));
		}
	}
	if (i.file && i.env.DSH_HOME !== i.fromBase(i.config.stateDir || 'state')) warn('命令或环境覆盖了配置的 stateDir，实例面板的主机操作已禁用');
	if (i.customApp) warn('环境指定了宿主程序或路径');
}
