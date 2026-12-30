// Configuration previews only. Never refresh a catalog, open a grant or infer
// a successful request from these choices.
import { readOwnerBrain, acpModelFor, channelEffort } from '../owner-brain.js';
import { cleanFallbackApi, apiSelection } from '../model-catalog.js';
import { backgroundSiwcPreview, siwcChoice, companionModel, subscriptionApi, subscriptionBase } from '../siwc-gate.js';
import { readShareConfig } from '../desktop-share.js';
import { backgroundSource, modelCalls } from '../model-history.js';

const sameModel = (a, b) => !!a && !!b && a.provider === b.provider && a.model === b.model;

export function ownerRoutes(cfg, session) {
	const brain = readOwnerBrain(cfg);
	const fallback = brain.fallbackApi;
	const base = subscriptionBase(session, fallback);
	function chat(channel) {
		const effort = channelEffort(cfg, channel);
		const api = value => effort && value?.reasoningEffort ? { ...value, reasoningEffort: effort } : value;
		const ordinary = api(cleanFallbackApi(session));
		// Bili never starts an agent-backed ACP turn. No ACP failure
		// occurs, so the session API is selected directly.
		if (channel === 'bili' && brain.route === 'acp') return [{ tier: 'session', route: 'api', ...ordinary }];
		const first = api(fallback);
		const primary = brain.route === 'acp'
			? { route: 'acp', model: acpModelFor(cfg), reasoningEffort: effort ?? brain.effort }
			: brain.route === 'siwc' && base
				? { route: 'siwc', ...siwcChoice(base, channel, cfg) } : null;
		if (!primary) return [{ tier: 'primary', route: 'api', ...ordinary }];
		const chain = [{ tier: 'primary', ...primary }];
		if (first) chain.push({ tier: 'fallback', route: 'api', ...first });
		if (ordinary && (!first || !sameModel(first, ordinary) || first.reasoningEffort !== ordinary.reasoningEffort))
			chain.push({ tier: 'session', route: 'api', ...ordinary });
		return chain;
	}
	const share = readShareConfig(cfg);
	const route = share.route === 'follow' ? brain.route : share.route;
	const screen = [];
	if (route === 'siwc') screen.push({ route, ...companionModel(cfg, session) });
	if (route === 'api' && (share.route !== 'follow' || sameModel(share.api, session)))
		screen.push({ route, ...share.api });
	if (share.fallback && ['siwc', 'acp'].includes(route)) screen.push({ route: 'api', ...share.api, tier: 'fallback' });
	return { main: chat('web'), bili: chat('bili'), desktop: chat('desktop-pet'), room: chat('room'), screen,
		subscriptionApi: subscriptionApi(session, fallback) ?? null };
}

// The legacy per-feature API sits between global defaults and feature rules.
// Read the effective selection via the router so missing providers and
// disabled host retries have the same meaning here as at dispatch.
export async function backgroundRoutes(background, cfg, router) {
	const host = router.hostDefault();
	const calls = modelCalls(router.db);
	const taskFeatures = new Map(background.tasks.map(({ rule }) => [backgroundSource(rule), rule.feature]));
	for (const item of [...background.features, ...background.tasks]) {
		const { rule } = item;
		if (background.enabled && rule.eligible && rule.route === 'siwc') {
			item.subscription = backgroundSiwcPreview(rule);
			if (rule.feature === 'videoWatch') item.imageSubscription = backgroundSiwcPreview(rule, true);
		}
		const policy = background.policy;
		const task = rule.task && policy.tasks?.[rule.task];
		const feature = policy.features?.[rule.feature];
		const legacy = apiSelection(cfg.models?.[rule.feature]);
		const source = key => task?.[key] != null ? 'task' : feature?.[key] != null ? 'feature'
			: key === 'api' && legacy ? 'legacy' : policy.defaults?.[key] != null ? 'global' : 'preset';
		item.sources = Object.fromEntries(['route', 'model', 'reasoningEffort', 'api', 'fallback', 'hostFallback'].map(key => [key, source(key)]));
		// Strict visual imports never retry with another provider. Other
		// tasks can receive either text or strict frames on different calls.
		const strict = rule.task === 'importVision';
		const target = await router.resolve(rule.feature, strict ? { ...rule, hostFallback: false } : rule);
		item.apiChain = target ? [target] : [];
		if (target && !strict && rule.hostFallback && host && !sameModel(host, target)) item.apiChain.push({ ...host, from: 'host' });
		if (rule.hostFallback && (rule.task === 'videoWatch' || rule.task === 'biliWatch')) {
			const visual = await router.resolve(rule.feature, { ...rule, hostFallback: false });
			item.strictApiChain = visual ? [visual] : [];
		}
		item.last = router.stats?.lastCall?.(rule.feature, rule.task);
		const sourceId = backgroundSource(rule);
		item.call = calls.find(call => call.source === sourceId || (!rule.task && taskFeatures.get(call.source) === rule.feature));
	}
	return background;
}
