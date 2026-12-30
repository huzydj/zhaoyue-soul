import { apiSelection } from './model-catalog.js';

// A chat API alone never grants permission to send a screen to it.
const disabled = Object.freeze({ route: 'disabled', api: null, fallback: false });
export function readShareConfig(config) {
	const raw = config?.desktopPet?.share;
	if (raw === undefined) return { route: 'follow', api: null, fallback: false };
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return disabled;
	const { route = 'follow', fallback = false, retryVision = false } = raw;
	const api = apiSelection(raw.api, false);
	if (!['follow', 'siwc', 'api'].includes(route) || typeof fallback !== 'boolean' ||
		(raw.api != null && !api) || ((route === 'api' || fallback) && !api) ||
		(route === 'api' && fallback) || typeof retryVision !== 'boolean' ||
		(retryVision && (route !== 'follow' || !api))) return disabled;
	// The original fallback flag only covers starting a share. Older grants
	// never opt in to forwarding a frame after a subscription failure.
	return { route, api, fallback, ...(retryVision ? { retryVision } : {}) };
}
