// One latest model attempt per known source. Only completed receipts survive a
// restart. Never persist an in-flight request, user data, error text or signal.
import { FEATURES, TASKS } from './background-policy.js';
import { getKv, setKv } from './storage/kv.js';
import { modelIdentifier } from './model-catalog.js';

const key = 'models.latestCalls';
const pending = new WeakMap();
const labels = new Map([
	['web', 'Web 主聊'], ['qq', 'QQ 主聊'], ['bili', 'B 站私信'], ['desktop-pet', '桌宠主聊'], ['room', '房间语音'],
	['companion', '桌宠共享视觉'], ['companion-summary', '桌宠共享小结'], ['summary', '主会话压缩'],
	['qq-casual', 'QQ 主动消息'], ['qq-video', 'QQ 视频回传'], ['qq-draw', 'QQ 绘图回传'], ['bili-video', 'B 站视频回传'],
	...TASKS.map(({ id, label }) => ['task.' + id, '后台 · ' + label]),
	...FEATURES.map(([id, label]) => ['feature.' + id, '后台 · ' + label]),
]);
const reasons = new Map([
	['siwc-unavailable', '订阅暂不可用'], ['siwc-failed', '订阅请求失败'], ['siwc-ineligible', '本轮不使用订阅'],
	['acp-unavailable', 'ACP 不可用或本轮不适用'], ['first-failed', '第一备用不可用'],
	['host', '任务 API 不可用，改用宿主默认'], ['vision', '首选视觉模型不可用'],
	['summary', '紧急压缩时订阅不可用'], ['manual', 'ACP 手动压缩使用 API']
]);
const results = ['success', 'failed', 'cancelled'];
const identifier = value => modelIdentifier(value) && !/:\/\/|^(?:sk-|bearer:)|^[^/]+@[^/]+\.[^/]+$/i.test(value);

export function backgroundSource(rule) {
	return rule.task ? 'task.' + rule.task : 'feature.' + rule.feature;
}

export function modelSourceLabel(source) {
	return source === 'background' ? '后台任务' : labels.get(source);
}

function selection({ route, provider, model, reasoningEffort, tier, cause }) {
	return {
		route, tier: ['fallback', 'session', 'host'].includes(tier) ? tier : 'primary',
		...(identifier(provider) ? { provider } : {}),
		...(identifier(model) ? { model } : {}),
		...(identifier(reasoningEffort) && /^[a-z0-9_-]{1,32}$/i.test(reasoningEffort) ? { reasoningEffort } : {}),
		...(reasons.has(cause) ? { cause } : {})
	};
}

const routeKnown = route => ['siwc', 'api', 'acp'].includes(route);
function stored(db) {
	const records = getKv(db, key);
	const out = {};
	if (!records || typeof records !== 'object') return out;
	for (const [source, entry] of Object.entries(records)) {
		if (!labels.has(source) || !routeKnown(entry?.route) || !results.includes(entry.status) ||
			!Number.isSafeInteger(entry.at) || !Number.isSafeInteger(entry.finishedAt)) continue;
		const { at, finishedAt, status } = entry;
		out[source] = { ...selection(entry), at, finishedAt, status };
	}
	return out;
}

// Bind the completion to this exact dispatch. An older, slower request must
// neither replace a newer result nor clear a more recent in-flight attempt.
export function beginModelCall(db, source, options) {
	if (!db?.isOpen || !labels.has(source) || !routeKnown(options?.route)) return;
	let active = pending.get(db);
	if (!active) pending.set(db, active = new Map());
	const call = { ...selection(options), at: Date.now(), status: 'requested' };
	active.set(source, call);
	return status => {
		if (active.get(source) !== call) return;
		active.delete(source);
		if (!db.isOpen || !results.includes(status)) return;
		try {
			const records = stored(db);
			records[source] = { ...call, status, finishedAt: Date.now() };
			setKv(db, key, records);
		} catch { /* Never interrupt the model stream or force a retry for a diagnostic write. */ }
	};
}

export function modelCalls(db) {
	if (!db?.isOpen) return [];
	let records;
	try { records = stored(db); } catch { records = {}; }
	for (const [source, entry] of pending.get(db) ?? []) records[source] = entry;
	return Object.entries(records).map(([source, entry]) => ({
		source, label: labels.get(source), ...entry, reason: reasons.get(entry.cause)
	})).sort((a, b) => (b.finishedAt ?? b.at) - (a.finishedAt ?? a.at));
}
