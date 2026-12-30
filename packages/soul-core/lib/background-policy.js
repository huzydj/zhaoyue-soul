import { modelIdentifier as name, ordinaryProvider } from './model-catalog.js';

// 纯配置模块。启动器、插件和设置页共用这张表，不在这里读账号、联网或打开数据库。
export const FEATURES = [
	['dream', '整理记忆 / 写印象'], ['extract', '聊完记一下'], ['schedule', '排日程'],
	['browse', '刷视频写感受'], ['videoWatch', '私聊深看视频'], ['social', '发动态 / 回评论'], ['import', '导入聊天记录'],
	['slang', '学习说法'], ['diary', '写日记'], ['mood', '判断心情'], ['other', '其他']
];

// 最后一列只是资格上限。每次请求还要由业务侧核对实际输入的来源。
export const TASKS = [
	['extract', 'extract', '对话提炼', true],
	['reflection', 'extract', '自我反思', true],
	['dream', 'dream', '整理个人记忆', true],
	['importDream', 'dream', '整理导入内容', false],
	['slang', 'slang', '学习聊天习惯', true],
	['diary', 'diary', '写日记', true],
	['weekly', 'diary', '压缩成周记', true],
	['schedule', 'schedule', '生成日程', true],
	['mood', 'mood', '判断心情', true],
	['biliPick', 'browse', 'B 站选片', true],
	['biliSearch', 'browse', 'B 站搜索', true],
	['biliWatch', 'browse', 'B 站观看与感受', true],
	['biliFrame', 'browse', '聊天分享的 B 站分镜', false],
	['biliComment', 'browse', 'B 站主动评论', true],
	['biliCommentReply', 'browse', 'B 站回复视频评论', false],
	['douyinFrame', 'browse', '抖音分析分镜', true],
	['douyinWatch', 'browse', '抖音观看与感受', true],
	['videoWatch', 'videoWatch', '长视频看片笔记', true],
	['biliPost', 'social', 'B 站发动态', true],
	['douyinPost', 'social', '抖音发动态', true],
	['biliReply', 'social', 'B 站回复动态评论', false],
	['douyinReply', 'social', '抖音回复评论', false],
	['douyinCaption', 'social', '抖音图文配色', false],
	['douyinMusic', 'social', '抖音配乐', false],
	['importText', 'import', '导入文字提炼', false],
	['importVision', 'import', '导入图片识别', false],
	['importHistory', 'import', '导入历史整理', false]
].map(([id, feature, label, eligible]) => ({ id, feature, label, eligible }));

const tasks = new Map(TASKS.map(t => [t.id, t]));
const features = new Set(FEATURES.map(([id]) => id));
const personal = new Set(TASKS.filter(t => t.eligible).map(t => t.feature));
const reusable = new Set(['extract', 'dream', 'slang', 'diary']);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
	&& Object.getPrototypeOf(value) === Object.prototype;
const number = value => Number.isSafeInteger(value) && value > 0 && value <= 2147483647;
const effort = value => typeof value === 'string' && /^[a-z0-9_-]{1,32}$/i.test(value);
const validApi = value => object(value) && ordinaryProvider(value.provider) && name(value.model)
	&& (value.reasoningEffort == null || effort(value.reasoningEffort))
	&& Object.keys(value).every(k => ['provider', 'model', 'reasoningEffort'].includes(k));

const fields = {
	route: v => ['api', 'siwc', 'off'].includes(v),
	model: name, reasoningEffort: v => ['default', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(v),
	cache: v => typeof v === 'boolean',
	timeoutMs: number, fallback: v => ['api', 'none'].includes(v),
	api: validApi, hostFallback: v => typeof v === 'boolean',
	maxTokens: v => ['auto', 'uncapped'].includes(v) || number(v),
	retryTokens: number
};

function checkRule(rule, path, eligible, selections) {
	if (rule === null) return;
	if (!object(rule)) throw new Error(path + ' 需要配置对象');
	for (const [key, value] of Object.entries(rule)) {
		if (!Object.hasOwn(fields, key) || (value !== null && !fields[key](value))) throw new Error(path + '.' + key + ' 无效');
		if (key === 'api' && value !== null) selections.push(value);
	}
	if (!eligible && rule.route === 'siwc') throw new Error(path + ' 不允许使用个人订阅');
}

/** null 清除本层覆盖。API 选择整项设置，切换供应商时不能残留另一家的模型或档位。 */
export function validateBackground(config) {
	const flag = config?.ownerBrain?.backgroundSiwc;
	if (flag !== undefined && typeof flag !== 'boolean') throw new Error('ownerBrain.backgroundSiwc 需要布尔值');
	const policy = config?.backgroundModels;
	const selections = [];
	if (policy == null) return selections;
	if (!object(policy)) throw new Error('backgroundModels 需要配置对象');
	for (const [group, rules] of Object.entries(policy)) {
		if (group === 'defaults') checkRule(rules, 'backgroundModels.defaults', true, selections);
		else {
			if (!['features', 'tasks'].includes(group)) throw new Error('backgroundModels 未知配置组 ' + group);
			if (rules === null) continue;
			if (!object(rules)) throw new Error('backgroundModels.' + group + ' 需要配置对象');
			for (const [id, rule] of Object.entries(rules)) {
				const isTask = group === 'tasks';
				if (!(isTask ? tasks : features).has(id)) throw new Error('backgroundModels.' + group + ' 未知项目 ' + id);
				checkRule(rule, 'backgroundModels.' + group + '.' + id, isTask ? tasks.get(id).eligible : personal.has(id), selections);
			}
		}
	}
	return selections;
}

function apply(rule, values) {
	if (!values) return;
	for (const key of Object.keys(fields)) {
		const value = values[key];
		if (value != null) rule[key] = value;
	}
}

export function backgroundRule(config, feature, task) {
	const f = features.has(feature) ? feature : 'other';
	const spec = tasks.get(task);
	const match = spec?.feature === f;
	// 旧调用方只传 feature。传了错误的任务名时不能借用同功能其他任务的授权。
	const eligible = task === undefined ? personal.has(f) : match && spec.eligible;
	const cache = reusable.has(f);
	const rule = {
		route: 'siwc', model: cache ? 'astra' : 'sol', reasoningEffort: cache && f !== 'extract' ? 'medium' : 'low',
		cache, timeoutMs: 120000, fallback: 'api', api: null, hostFallback: true, maxTokens: 'auto', retryTokens: 8000
	};
	if (f === 'videoWatch') Object.assign(rule, { reasoningEffort: 'medium', timeoutMs: 180000, fallback: 'none', hostFallback: false });
	const policy = config?.backgroundModels;
	apply(rule, policy?.defaults);
	const legacy = config?.models?.[f];
	if (legacy && ordinaryProvider(legacy.provider) && name(legacy.model)) {
		rule.api = { provider: legacy.provider, model: legacy.model, ...(legacy.reasoningEffort ? { reasoningEffort: legacy.reasoningEffort } : {}) };
	}
	apply(rule, policy?.features?.[f]);
	if (match) apply(rule, policy?.tasks?.[task]);
	if (!eligible && rule.route === 'siwc') rule.route = 'api';
	return { ...rule, feature: f, task: match ? task : undefined, eligible };
}

export function videoWatcherEnabled(config) {
	const rule = backgroundRule(config, 'videoWatch', 'videoWatch');
	return rule.route === 'api' || (rule.route === 'siwc' && config?.ownerBrain?.backgroundSiwc === true);
}

export function backgroundState(config, catalog) {
	return {
		enabled: config?.ownerBrain?.backgroundSiwc === true,
		policy: config?.backgroundModels ?? {}, catalog,
		features: FEATURES.map(([id, label]) => ({ id, label, rule: backgroundRule(config, id) })),
		tasks: TASKS.map(({ id, feature, label }) => ({ id, label, rule: backgroundRule(config, feature, id) }))
	};
}
