// 适配 video-summarizer 的 storyboard 接口。抽样上限与交给主聊的材料预算分开。
const modes = new Set(['auto', 'service', 'direct']);
const strategies = new Set(['auto', 'compact', 'standard', 'native', 'skim', 'full', 'brief']);
const bounds = {
	maxFrames: [128, 128], maxSheets: [6, 6], longAfterSec: [900, 86400],
	directSheets: [4, 6], transcriptChars: [8000, 64000], watcherChars: [24000, 128000],
	noteChars: [2000, 16000], previewSheets: [2, 2], fallbackSheets: [3, 6], fallbackChars: [4000, 64000]
};

export function videoPolicy(config = {}) {
	for (const key of Object.keys(config)) {
		if (!['mode', 'base', 'strategy'].includes(key) && !Object.hasOwn(bounds, key))
			throw new Error('Unknown deep-video option: ' + key);
	}
	const { mode = 'auto', strategy = 'auto' } = config;
	if (!modes.has(mode)) throw new Error('Invalid deep-video.mode');
	if (!strategies.has(strategy)) throw new Error('Invalid deep-video.strategy');
	if (config.base !== undefined) {
		const url = typeof config.base === 'string' && URL.parse(config.base);
		if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash)
			throw new Error('Invalid deep-video.base. Use an HTTP(S) service URL without credentials.');
	}
	const policy = { mode, strategy };
	for (const [key, [initial, limit]] of Object.entries(bounds)) {
		const value = config[key] === undefined ? initial : config[key];
		if (!Number.isSafeInteger(value) || value < 1 || value > limit) throw new Error('deep-video.' + key + ' must be in 1..' + limit);
		policy[key] = value;
	}
	for (const key of ['directSheets', 'previewSheets', 'fallbackSheets']) policy[key] = Math.min(policy[key], policy.maxSheets);
	return policy;
}

export function directVideoEnabled(policy, config) {
	return policy.mode === 'direct' || (policy.mode === 'auto' && config?.ownerBrain?.backgroundSiwc === true);
}

export function videoViewerState(policy, direct, watcher) {
	const { mode, strategy, maxFrames, maxSheets, longAfterSec, directSheets } = policy;
	const long = watcher ? '长片先取独立笔记，助手不可用时交回抽样材料。'
		: `长片助手未启用，最多转交 ${policy.fallbackSheets} 张抽样图和 ${policy.fallbackChars} 字材料。`;
	const flow = direct
		? `时长不超过 ${longAfterSec} 秒时直接看最多 ${directSheets} 张图和台词。${long}`
		: '优先使用视频服务的摘要，按需附图。服务的摘要模型可能单独计费。';
	return {
		mode, direct, watcher: direct && watcher, strategy, maxFrames, maxSheets, longAfterSec, directSheets,
		description: `主人 QQ 私聊链接最多抽 ${maxFrames} 格、${maxSheets} 张分镜。${flow}B 站私信仍走视频服务摘要。`
	};
}

// Per-instance ceilings for local files. Defaults stay conservative (32 MiB / 120 s),
// while operators on capable hardware can raise them up to safe physical limits (256 MiB / 1800 s).
export function localVideoPolicy(config = {}, env = {}, web) {
	if (!config || typeof config !== 'object' || Array.isArray(config) ||
		Object.keys(config).some(key => !['maxMiB', 'maxSeconds'].includes(key)))
		throw new Error('Expected localVideo to contain only maxMiB and maxSeconds');
	function limit(key, name, fallback, maxCap, saved) {
		const configured = config[key] === undefined ? fallback : config[key];
		const rawEnv = env[name];
		const fromEnv = rawEnv === undefined ? undefined : (/^[1-9]\d*$/.test(rawEnv) ? Number(rawEnv) : NaN);
		if (!Number.isInteger(configured) || configured < 1 || configured > maxCap)
			throw new Error('Expected localVideo.' + key + ' to be an integer in 1..' + maxCap);
		if (fromEnv !== undefined && (!Number.isInteger(fromEnv) || fromEnv < 1 || fromEnv > maxCap))
			throw new Error('Expected ' + name + ' to be an integer in 1..' + maxCap);
		// A panel edit overrides just that field, even when it equals the stock default.
		return Number.isInteger(saved) && saved >= 1 && saved <= maxCap ? saved : fromEnv ?? configured;
	}
	return {
		maxMiB: limit('maxMiB', 'ZHAOYUE_LOCAL_VIDEO_MIB', 32, 256, web?.localVideoMaxMiB),
		maxSeconds: limit('maxSeconds', 'ZHAOYUE_LOCAL_VIDEO_SECONDS', 120, 1800, web?.localVideoMaxSeconds)
	};
}
