// One small read model for both DSH panel slots. Deliberately keep private identities, rule text,
// raw errors, provider credentials and the underlying schedule/voice records on their own pages.
import { behaviorConfig } from '../behavior.js';
import { activeOwner, ownerApi, ownerBrainStatus } from './owner.js';
import { casualStatusSnapshot } from '../casual-proactive.js';
import { compactionBudget, readConversation } from '../conversation-settings.js';
import { qqReminderAddress } from '../reminder-targets.js';
import { readVecMeta } from '../storage/vector-meta.js';
import { growthActivity, growthConfig, growthState } from '../growth.js';
import { hasPartnerBaseline } from '../owner-relationship.js';
import { hasRerankEndpoint, rerankPublicConfig } from '../rerank.js';
import { siwcStatus, subscriptionApi } from '../siwc-gate.js';
import { readOwnerBrain } from '../owner-brain.js';
import { stickerConfig } from '../stickers.js';
import { isStepExpressiveModel } from '../voice.js';

const safe = fn => { try { return fn(); } catch { return null; } };
const count = n => Number.isSafeInteger(n) && n >= 0 ? n : null;
const choice = (raw, options) => options.includes(raw) ? raw : null;
const model = v => {
	if (typeof v !== 'string') return null;
	const s = v.trim();
	return s ? (/^[\w./:@+-]{1,80}$/.test(s) ? s : '自定义模型') : null;
};
function selectedModel(item) {
	return item ? { model: model(item.model), effort: choice(item.reasoningEffort,
		['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']) } : null;
}

function modelSummary(cfg, gateway, subscription, now, router) {
	const base = ownerApi(cfg, gateway, router);
	const brain = readOwnerBrain(cfg);
	const route = subscriptionApi(base, brain.fallbackApi);
	const prefs = readConversation(cfg);
	const { compactToolPrompts, compactHistoryHints, focusedOwnerHistory, retainTokens,
		contextLimit, idleDelayMs, emergencyPercent } = prefs;
	const { idleThreshold, pressureThreshold, pressureDelayMs, threshold } = compactionBudget(prefs);
	const sub = subscription();
	return {
		ownerBrain: { ...brain, ...ownerBrainStatus(gateway) },
		api: selectedModel(base), subscription: selectedModel(sub.preference ?? (route?.provider === 'openai' ? route : null)),
		subscriptionSelected: !!route && (route.provider === 'openai' || !!sub.preference?.model),
		connected: sub.connected === true, enabled: sub.enabled === true, catalog: sub.modelReady === true,
		cooldownUntil: count(sub.cooldownUntil) > now ? sub.cooldownUntil : null,
		weeklyPercent: count(sub.weeklyPercent), compactToolPrompts, compactHistoryHints, focusedOwnerHistory, retainTokens,
		contextLimit, idleThreshold, idleDelayMs, pressureThreshold, pressureDelayMs, emergencyPercent, emergencyThreshold: count(threshold)
	};
}

function voiceSummary(voice) {
	const v = voice.state();
	const step = isStepExpressiveModel('', v.ttsModel, v.ttsProvider);
	return {
		enabled: v.enabled === true, speak: choice(v.speak, ['never', 'mirror', 'sometimes']),
		tts: model(v.ttsModel), stt: model(v.sttModel), expressive: step ? v.stepExpressive === true : null,
		ttsReady: voice.readyFor('tts') === true, sttReady: voice.readyFor('stt') === true,
		ttsLeft: count(v.ttsLeft), ttsLimit: count(v.ttsPerDay), sttLeft: count(v.sttLeft), sttLimit: count(v.sttPerDay)
	};
}

function memorySummary(cfg, db, worker) {
	const r = rerankPublicConfig(cfg.retrieval?.rerank);
	const rerank = {
		enabled: Boolean(r.enabled && hasRerankEndpoint(cfg.retrieval?.rerank)),
		model: model(r.model),
		maxCandidates: r.maxCandidates,
		minScore: r.minScore,
		timeoutMs: r.timeoutMs
	};
	const meta = readVecMeta(db);
	const cov = worker.coverageSnapshot();
	return {
		embedding: cfg.embedding?.enabled !== false, model: model(cfg.embedding?.model), dim: count(meta?.dim),
		status: choice(meta?.status, ['building', 'paused', 'stale', 'ready', 'error']),
		total: count(cov.totalActiveCount), missing: count(cov.unvectorizedNewCount), rerank
	};
}

function casualSummary({ db, gateway, life }, cfg, master, qq, morning, now) {
	const p = cfg.proactive ?? {};
	const target = life.masterChannel(p);
	const snap = casualStatusSnapshot(db, p, now, {
		channelId: target === master ? target : '', morningAt: morning?.lastClaimAt,
		blocked: target && !life.cooledFor(target)
	});
	const paused = master && gateway?.isPaused?.(master, { cleanup: false });
	const { hours, sentToday, maxPerDay, unanswered, maxUnanswered, recheckAt, mutedUntil, manualUntil,
		pending, topicPaused, lastSentAt, useSubscription } = snap;
	const reason = ['disabled', 'no_target', 'daily_cap'].includes(snap.reason) ? snap.reason :
		mutedUntil ? 'muted' : paused ? 'chat_paused' : !qq.enabled ? 'qq_disabled' : !qq.connected ? 'offline' : snap.reason;
	return {
		enabled: p.enabled !== false && snap.enabled, hours, sentToday, maxPerDay, unanswered, maxUnanswered,
		reason, recheckAt: reason === snap.reason ? recheckAt : null, mutedUntil, manualUntil, pending, topicPaused, lastSentAt, useSubscription,
		lastReceipt: choice(snap.lastReceipt, ['sent', 'unknown', 'silent', 'interrupted', 'failed'])
	};
}

export function panelOverview(deps, host, now = Date.now(), subscription = siwcStatus) {
	const { db, worker, channel, persona, voice } = deps;
	const cfg = deps.getConfig();
	const master = cfg.masterQqUin ? 'private:' + cfg.masterQqUin : '';
	const qq = { enabled: cfg.qq?.enabled === true, connected: channel?.connected === true, bound: !!master };
	return {
		openNotices: deps.gateway?.ownerNotices?.countOpen() ?? 0,
		ok: true, at: now, host, qq, partner: hasPartnerBaseline(persona), personaName: persona?.name || '',
		ownerBound: safe(() => Boolean(deps.owner ? deps.owner.row : activeOwner(deps.gateway))),
		casual: safe(() => casualSummary(deps, cfg, master, qq, host.morning, now)),
		models: safe(() => modelSummary(cfg, deps.gateway, subscription, now, deps.llmRouter)),
		voice: safe(() => voiceSummary(voice)), voiceWrite: cfg.routines?.allowVoiceScheduleWrite === true,
		qqReminderReady: !!qqReminderAddress(deps.gateway, cfg),
		memory: safe(() => memorySummary(cfg, db, worker)),
		behavior: safe(() => {
			const b = behaviorConfig(cfg.behavior);
			return { mood: b.moodAffects, turnMood: b.turnMood.enabled, collect: stickerConfig(cfg.stickers).collect };
		}),
		growth: safe(() => {
			const cfgGrowth = growthConfig(cfg.growth);
			const items = growthState(db, deps.clock.now());
			const { lastDigestAt, lastEvidenceAt } = growthActivity(db);
			return { enabled: cfgGrowth.enabled, autoExtract: cfg.memory?.autoExtract !== false,
				active: items.filter(i => i.status === 'active').length,
				observing: items.filter(i => i.status === 'candidate').length,
				pending: items.filter(i => i.status === 'pending').length, lastDigestAt, lastEvidenceAt };
		})
	};
}
