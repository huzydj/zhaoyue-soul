import { cleanFallbackApi, modelIdentifier } from './model-catalog.js';
export { cleanFallbackApi };

// One choice for the entire turn, including steers and native retries. Sharing a
// session id alone never authorizes a call to either subscription.
const turns = new WeakMap();
let last;
export const DEFAULT_ACP_MODEL = 'gemini-4-neon';
const routes = new Set(['siwc', 'acp', 'api']);
const efforts = new Set(['low', 'medium', 'high', 'xhigh']);

export function acpModelFor(cfg) {
	const raw = cfg?.ownerBrain?.acpModel;
	return typeof raw === 'string' && /^[a-z0-9._-]{2,80}$/i.test(raw.trim())
		? raw.trim() : DEFAULT_ACP_MODEL;
}

export function readOwnerBrain(cfg) {
	const raw = cfg?.ownerBrain;
	const customModel = typeof raw?.acpModel === 'string' && /^[a-z0-9._-]{2,80}$/i.test(raw.acpModel.trim())
		? raw.acpModel.trim() : undefined;
	const fallbackApi = cleanFallbackApi(raw?.fallbackApi);
	const desktopEffort = efforts.has(raw?.desktopEffort) ? raw.desktopEffort : undefined;
	const roomEffort = efforts.has(raw?.roomEffort) ? raw.roomEffort : undefined;
	return {
		// Partial instance overrides must agree with the host schema.
		route: raw == null || (typeof raw === 'object' && !Array.isArray(raw) && raw.route == null)
			? 'siwc' : routes.has(raw.route) ? raw.route : 'api',
		effort: efforts.has(raw?.effort) ? raw.effort : 'high',
		...(typeof raw?.backgroundSiwc === 'boolean' ? { backgroundSiwc: raw.backgroundSiwc } : {}),
		...(customModel ? { acpModel: customModel } : {}),
		...(fallbackApi ? { fallbackApi } : {}),
		...(desktopEffort ? { desktopEffort } : {}),
		...(roomEffort ? { roomEffort } : {})
	};
}

export function channelEffort(cfg, channel) {
	const brain = readOwnerBrain(cfg);
	if (channel === 'desktop-pet' || channel === 'companion') return brain.desktopEffort;
	if (channel === 'room') return brain.roomEffort;
	return undefined;
}

export function ownerTurn(gateway, signal) {
	const pinned = turns.get(signal);
	if (pinned) return pinned;
	const choice = readOwnerBrain(gateway.getConfig?.());
	if (signal) turns.set(signal, choice);
	return choice;
}

// Only record local descriptions and public model identifiers. Never retain
// request bodies, account identifiers, error objects or the signal itself.
const observations = new WeakMap();
const entryNames = new Map([
	['qq-private', 'qq'], ['qq', 'qq'], ['dsh', 'web'], ['web', 'web'],
	['bili-private', 'bili'], ['bili', 'bili'], ['room', 'room'], ['desktop-pet', 'desktop-pet']
]);

export const ownerEntry = channel => entryNames.get(channel);

export function recordBrain(route, reason, gateway, channel, selection = {}, tier = 'primary') {
	const { provider, model, reasoningEffort } = selection;
	const entry = ownerEntry(channel);
	last = Object.freeze({
		route, reason, at: Date.now(), tier,
		...(entry ? { channel: entry } : {}),
		...(modelIdentifier(provider) ? { provider } : {}),
		...(modelIdentifier(model) ? { model } : {}),
		...(modelIdentifier(reasoningEffort) ? { reasoningEffort } : {})
	});
	if (!gateway) return;
	const byChannel = observations.get(gateway)?.byChannel ?? {};
	if (entry) byChannel[entry] = last;
	observations.set(gateway, { last, byChannel });
}

export function brainObservation(gateway) {
	const state = gateway ? observations.get(gateway) : { last };
	return {
		...(state?.last ? { last: { ...state.last } } : {}),
		...(state?.byChannel ? { byChannel: { ...state.byChannel } } : {})
	};
}
