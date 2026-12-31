import { localTimeLabel } from './civil-time.js';
/** 只投影鱼面板可以读写的设置。模型、鉴权、提醒权限和原始提示词均不经此接口。 */
const fields = {
	correctionTone: ['natural', 'playful'],
	replyTokens: [1024, 32768, 8192],
	compactToolPrompts: true,
	compactHistoryHints: true,
	focusedOwnerHistory: false,
	focusedModels: 'text',
	imageTurns: [0, 64, 3],
	reasoningChars: [0, 256000, 0],
	contextLimit: [0, 10000000, 0],
	idleDelayMs: [0, 86400000, 900000],
	idleThreshold: [24000, 10000000, 64000],
	pressureDelayMs: [0, 86400000, 10000],
	pressureThreshold: [24000, 10000000, 128000],
	emergencyPercent: [10, 100, 80],
	retainTokens: [4096, 96000, 10000],
	summaryTokens: [2048, 8192, 8192],
	followUpSmart: false,
	replyWindowMinutes: [1, 120, 10],
	adaptiveBatch: true,
	batchMs: [0, 15000, 3000],
	batchMaxMs: [1000, 60000, 20000]
};
const qqKeys = new Set(['adaptiveBatch', 'batchMs', 'batchMaxMs', 'followUpSmart', 'replyWindowMinutes']);
const periods = {
	morning: ['早上或上午', 0, 11],
	noon: ['中午', 11, 14],
	afternoon: ['下午', 12, 17],
	evening: ['晚上', 18, 23]
};
const keys = [...Object.keys(fields), ...Object.keys(periods)];
function fallback(key) {
	if (Object.hasOwn(periods, key)) return '';
	const rule = fields[key];
	if (rule === 'text') return '';
	if (!Array.isArray(rule)) return rule;
	return typeof rule[0] === 'number' ? rule[2] : rule[0];
}
function parseModelList(value) {
	const raw = Array.isArray(value) ? value : typeof value === 'string' ? value.split(/[\n,，]+/) : null;
	if (!raw) return null;
	const out = [];
	for (const item of raw) {
		if (typeof item !== 'string') return null;
		const s = item.trim();
		if (!s) continue;
		if (!/^[a-z0-9._/-]{2,120}$/i.test(s)) return null;
		if (!out.includes(s)) out.push(s);
	}
	return out.length <= 20 ? out : null;
}
function valid(key, value) {
	if (Object.hasOwn(periods, key)) {
		if (value === '') return true;
		const [, min, max] = periods[key];
		if (typeof value !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) return false;
		const hour = Number(value.slice(0, 2));
		return hour >= min && hour <= max;
	}
	const rule = fields[key];
	if (rule === 'text') return typeof value === 'string' && parseModelList(value) !== null;
	if (typeof rule === 'boolean') return typeof value === 'boolean';
	return typeof rule[0] === 'number'
		? Number.isSafeInteger(value) && value >= rule[0] && value <= rule[1]
		: rule.includes(value);
}

export const conversationDefaults = Object.freeze(Object.fromEntries(keys.map(k => [k, fallback(k)])));

// The same policy prices a prepared attempt, the most recent idle route,
// and the panel's preview for a manually limited model.
export function compactionBudget(prefs, physical, reply = prefs.replyTokens) {
	const size = Math.min(physical > 0 ? physical : Infinity, prefs.contextLimit || Infinity);
	const threshold = Math.max(1, Math.floor(Math.min(size * prefs.emergencyPercent / 100,
		size - reply, size - prefs.summaryTokens)));
	const pressureThreshold = Math.max(1, Math.min(prefs.pressureThreshold, Math.floor(threshold * 0.9)));
	return {
		size, reply, threshold, pressureThreshold,
		idleThreshold: Math.max(1, Math.min(prefs.idleThreshold, pressureThreshold, Math.floor(threshold * 0.8))),
		pressureDelayMs: Math.min(prefs.idleDelayMs, prefs.pressureDelayMs)
	};
}

// The tail and the new checkpoint have to fit together on the next call,
// with room for a reply. A smaller actual route gets priced per attempt.
function enoughContext(prefs) {
	return !prefs.contextLimit || prefs.retainTokens + prefs.summaryTokens + prefs.replyTokens < prefs.contextLimit;
}

export function useFocusedHistory(prefs, route) {
	if (prefs?.focusedOwnerHistory !== true) return false;
	if (!route?.provider || !route?.model) return false;
	const list = parseModelList(prefs?.focusedModels) ?? [];
	if (list.length > 0) {
		const full = `${route.provider}/${route.model}`;
		return list.includes(full) || list.includes(route.model);
	}
	return true;
}

export function readConversation(config = {}) {
	const out = {};
	for (const key of keys) {
		const source = qqKeys.has(key) ? config.qq : Object.hasOwn(periods, key) ? config.routines?.namedTimes : config.conversation;
		let value = source?.[key];
		if (key === 'focusedModels' && Array.isArray(value)) {
			const parsed = parseModelList(value);
			value = parsed ? parsed.join(', ') : '';
		}
		out[key] = valid(key, value) ? value : conversationDefaults[key];
	}
	// 文件被手工编辑成不可能的保留量时，仍让压缩有机会释放空间。
	// Older installations may have saved only the tail size under the previous 96k default.
	const minimum = out.retainTokens + out.summaryTokens;
	if (config.conversation?.idleThreshold === undefined && minimum >= 32000 && minimum < 96000) out.idleThreshold = 96000;
	else if (minimum >= out.idleThreshold) out.retainTokens = Math.floor(out.idleThreshold / 4);
	// Preserve a legacy high idle threshold when the second tier is absent.
	if (config.conversation?.pressureThreshold === undefined)
		out.pressureThreshold = Math.max(out.pressureThreshold, out.idleThreshold);
	return out;
}

export function conversationPatch(config, changes, expected) {
	if (!changes || typeof changes !== 'object' || Array.isArray(changes) || !Object.keys(changes).length) throw new Error('请选择需要保存的设置');
	const current = readConversation(config);
	const patch = {};
	for (const [k, v] of Object.entries(changes)) {
		if (!keys.includes(k)) throw new Error('含有未开放的设置');
		if (expected !== undefined && current[k] !== expected?.[k]) throw new Error('这项设置已在别处改动，请重新读取');
		if (!valid(k, v)) {
			if (Object.hasOwn(periods, k)) throw new Error(periods[k][0] + '的时间超出该时段');
			const rule = fields[k];
			throw new Error(Array.isArray(rule) && typeof rule[0] === 'number'
				? '请输入 ' + rule[0] + ' 到 ' + rule[1] + ' 的整数' : '设置值无效');
		}
		if (qqKeys.has(k)) (patch.qq ??= {})[k] = v;
		else if (Object.hasOwn(periods, k)) (patch.routines ??= { namedTimes: {} }).namedTimes[k] = v;
		else if (k === 'focusedModels') (patch.conversation ??= {})[k] = parseModelList(v) ?? [];
		else (patch.conversation ??= {})[k] = v;
	}
	const next = { ...current, ...changes };
	if (next.retainTokens + next.summaryTokens >= next.idleThreshold) throw new Error('保留原文与摘要上限之和必须小于空闲压缩阈值');
	if (next.pressureThreshold < next.idleThreshold) throw new Error('高压压缩阈值不能低于常规空闲压缩阈值');
	if (!enoughContext(next)) throw new Error('主会话上下文上限须大于保留近期原文、摘要上限和单次回复上限之和，填 0 可跟随模型窗口');
	if (patch.qq && next.adaptiveBatch && next.batchMs > next.batchMaxMs) throw new Error('整批最长等待不能短于基础等待');
	return patch;
}

/** 仅在有创建提醒权限的房间轮次调用。空白时段继续澄清。 */
export function reminderTimeHint(config) {
	const settings = readConversation(config);
	const entries = Object.entries(periods).filter(([k]) => settings[k]).map(([k,[label]]) => label + ' ' + settings[k]);
	return entries.length ? '[房间提醒时段] 只说时段且没有具体钟点时，按本人设定的' + localTimeLabel() + '换算，' + entries.join('，') + '。其余模糊时间先确认。' : '';
}
