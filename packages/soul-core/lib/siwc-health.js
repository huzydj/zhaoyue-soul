// One current incident per instance. Keep it outside the grant record: losing
// the grant or the whole provider is exactly when we need this information.
import { getKv, setKv } from './storage/kv.js';
import { civilStamp } from './civil-time.js';
import { readOwnerBrain } from './owner-brain.js';
import { normalizeModel } from './owner-metric.js';
import { createOwnerNotices } from './owner-notices.js';
import { modelSourceLabel } from './model-history.js';

const key = 'siwc.health';
const noticeKey = 'siwc.subscription';
const reasons = {
	disconnected: 'ChatGPT 订阅未连接，请检查登录和启用状态。',
	auth: 'ChatGPT 授权已失效，请重新登录并确认启用。',
	startup: '重启后未恢复 ChatGPT 订阅，请检查登录和启用状态。',
	missing: '未加载 ChatGPT 订阅插件，请检查实例配置。',
	quota: 'ChatGPT 返回用量上限，请核对额度。',
	catalog: 'ChatGPT 订阅模型或思考档位不可用，请检查模型设置。',
	temporary: 'ChatGPT 订阅暂不可用，请稍后检查。',
};
const catalogChannels = {
	qq: 'QQ 私聊', 'qq-video': 'QQ 视频回传', 'qq-draw': 'QQ 绘图回传', 'qq-casual': 'QQ 主动消息', bili: 'B 站私信',
	web: '网页聊天', room: '房间语音', 'desktop-pet': '桌宠聊天', companion: '桌宠共享', summary: '会话压缩',
};
const stamp = at => civilStamp(at).slice(0, 19).replace('T', ' ');

const accountFailure = reason => reason === 'auth' || reason === 'quota';

export function createSiwcHealth(gateway) {
	const { db } = gateway;
	const notifications = gateway.ownerNotices ?? createOwnerNotices(gateway);
	const owned = !gateway.ownerNotices;
	const stored = getKv(db, key) ?? {};
	const { sender, recipient, lastLogin, retryAt, retries, notice, ...detector } = stored;
	let state = detector;
	let closed = false;
	const wanted = (explicit = false) => {
		const cfg = gateway.getConfig();
		const brain = readOwnerBrain(cfg);
		return (explicit ? cfg.ownerBrain?.route : brain.route) === 'siwc' || brain.backgroundSiwc === true ||
			(cfg.desktopPet?.enabled !== false && cfg.desktopPet?.share?.route === 'siwc');
	};
	notifications.guard('siwc', () => wanted() && !state.paused);
	const incident = () => state.failureAt && notifications.latest(noticeKey, state.failureAt);
	const newIncident = () => !state.failureAt || !!state.recoveredAt || !!incident()?.closedAt;
	const inactive = () => closed || gateway.stopped;
	function save() {
		try { setKv(db, key, state); return true; }
		catch { gateway.log?.('warn', '[fish-siwc] 订阅状态保存失败'); return false; }
	}
	function message() {
		const affected = state.catalogScopes?.map(scope => catalogChannels[scope]).join('、');
		return affected ? affected + '的 ChatGPT 订阅选型不可用，请检查模型和档位。' : reasons[state.reason];
	}
	function describe() {
		const reason = message() ?? reasons.temporary;
		const model = state.fallbackModel && state.fallbackModel !== 'other' ? '（' + state.fallbackModel + '）' : '';
		const since = '首次发现于 ' + stamp(state.failureAt) + '。';
		if (state.recoveredAt) return 'ChatGPT 订阅推理已于 ' + stamp(state.recoveredAt) + ' 恢复。上次异常' + since +
			(state.fallbackAt ? '期间已调用备用 API，可能产生费用。' : '');
		return reason + since + (state.fallbackAt ? '已调用备用 API' + model + '，可能产生费用。' : '');
	}
	function notify(legacy) {
		const reason = message() ?? reasons.temporary;
		const recorded = notifications.report(noticeKey, state.recoveredAt ? null : reason, {
			failureAt: state.failureAt, lastSuccessAt: state.lastSuccessAt, fallbackAt: state.fallbackAt,
			reason, body: describe(), legacy
		});
		if (recorded || !legacy) save();
	}
	// Previous versions stored the current handoff next to detector state.
	// Preserve pending retry budgets and never replay an unknown outcome.
	const staleScopes = accountFailure(state.reason) && state.catalogScopes;
	if (staleScopes) delete state.catalogScopes;
	if (notice && state.failureAt && !incident()) notify({ ...stored, sender: sender ?? lastLogin });
	else if (staleScopes) save();
	function fail(reason, { model, scope, observedAt } = {}) {
		if (inactive() || !wanted() || state.paused || !Object.hasOwn(reasons, reason)) return;
		const now = Date.now();
		const first = newIncident();
		if (first) {
			const failureAt = Number.isSafeInteger(observedAt) && observedAt > 0 && observedAt <= now ? observedAt : now;
			state = { expected: true, failureAt, lastSuccessAt: state.lastSuccessAt,
				lastModel: state.lastModel, lastRoute: state.lastRoute, lastScope: state.lastScope, reason };
		}
		// A working Bili model or an unrelated compaction cannot establish
		// that the owner's selected chat or vision model is usable again.
		const scoped = reason === 'catalog' && !accountFailure(state.reason) && Object.hasOwn(catalogChannels, scope);
		const added = scoped && !state.catalogScopes?.includes(scope);
		if (added) state.catalogScopes = [...(state.catalogScopes ?? []), scope];
		if (accountFailure(reason)) delete state.catalogScopes;
		// Only a real owner inference falling back can report possible API charges.
		if (model) {
			const firstFallback = !state.fallbackAt;
			state.lastModel = normalizeModel(model);
			state.lastRoute = 'api';
			state.lastScope = modelSourceLabel(scope) ? scope : undefined;
			state.fallbackAt ??= now;
			state.fallbackModel ??= state.lastModel;
			return firstFallback ? notify() : save();
		}
		const changed = reason !== state.reason && (accountFailure(reason) ||
			(state.reason === 'temporary' && reason !== 'temporary'));
		if (changed) state.reason = reason;
		// A network glitch by itself needs a second observation. The adapter
		// and the DSH retry hook can both report the initial refusal.
		if (reason === 'temporary' && now - state.failureAt < 30_000) return save();
		if (first || changed || added || !incident()) notify();
	}
	return {
		close() { closed = true; if (owned) notifications.close(); },
		flush: () => !inactive() && notifications.flush(true),
		status() {
			const { expected, catalogScopes, fallbackModel, ...publicState } = state;
			return { ...publicState, lastScopeLabel: modelSourceLabel(state.lastScope),
				notice: incident()?.notice, message: message(), qqConfigured: notifications.configured(), qqConnected: gateway.channel?.connected === true };
		},
		start(status) {
			if (inactive()) return;
			if (status.enabled) {
				if (state.paused || !state.expected) {
					state.paused = false;
					state.expected = true;
					save();
				}
				// A provider can persist the limit before this detector records it.
				const blockedAt = status.observation?.blockedAt;
				// The health receipt is synchronous; persisting the provider's
				// cleared observation may be interrupted after a real success.
				if (blockedAt && blockedAt >= (state.lastSuccessAt ?? 0) && (newIncident() || !accountFailure(state.reason)))
					fail('quota', { observedAt: blockedAt });
			} else {
				const prior = state.expected || status.confirmedBefore;
				if (prior || wanted(true)) fail(!status.available ? 'missing' : prior ? 'startup' : 'disconnected');
			}
			void notifications.flush();
		},
		pause() {
			if (inactive()) return;
			notifications.cancel('siwc');
			state = { paused: true, expected: false };
			save();
		},
		fail(reason, scope) { fail(reason, { scope }); },
		fallback(model, scope) { fail('temporary', { model, scope }); },
		success(model, scope, source = scope) {
			if (inactive() || state.paused || !wanted()) return;
			if (state.catalogScopes) {
				state.catalogScopes = state.catalogScopes.filter(channel => channel !== scope);
				if (!state.catalogScopes.length) delete state.catalogScopes;
			}
			const recovered = state.failureAt && !state.recoveredAt && !state.catalogScopes;
			state.lastSuccessAt = Date.now();
			state.lastRoute = 'siwc';
			state.lastScope = modelSourceLabel(source) ? source : undefined;
			state.lastModel = normalizeModel(model);
			if (recovered) state.recoveredAt = state.lastSuccessAt;
			if (recovered && incident()) notify();
			else save();
		},
	};
}
