import { handleModelsRoute } from './models.js';
import { handleVoiceRoute } from './voice.js';
import { handleStickersRoute } from './stickers.js';
import { handleCommunityRoute } from './community.js';
import { handleOnboardingRoute } from './onboarding.js';
import { handleSiwcRoute } from './siwc.js';
import { handleConversationRoute } from './conversation.js';
import { handleBehaviorRoute } from './behavior.js';
import { handleDesktopShareRoute } from './desktop-share.js';
import { handleChatModelsRoute } from './chat-models.js';
import { handleMemoryRoute } from './memory.js';

// Existing request limits are part of each panel endpoint's contract. File
// uploads in the sticker handler have a separate binary and JSON limit.
const domains = new Map([
	['models', { handle: handleModelsRoute, limit: 256 * 1024 }],
	['web', { handle: handleModelsRoute, limit: 256 * 1024 }],
	['voice', { handle: handleVoiceRoute, limit: 256 * 1024 }],
	['stickers', { handle: handleStickersRoute, limit: 256 * 1024 }],
	['import', { handle: handleCommunityRoute, limit: 256 * 1024 }],
	['slang', { handle: handleCommunityRoute, limit: 256 * 1024 }],
	['onboarding', { handle: handleOnboardingRoute, limit: 256 * 1024 }],
	['siwc', { handle: handleSiwcRoute, limit: 64 * 1024 }],
	['conversation', { handle: handleConversationRoute, limit: 64 * 1024 }],
	['behavior', { handle: handleBehaviorRoute, limit: 64 * 1024 }],
	['groups', { handle: handleBehaviorRoute, limit: 64 * 1024 }],
	['desktop-share', { handle: handleDesktopShareRoute, limit: 64 * 1024 }],
	['chat-models', { handle: handleChatModelsRoute, limit: 64 * 1024 }],
	['memory', { handle: handleMemoryRoute, limit: 64 * 1024 }],
	['diary', { handle: handleMemoryRoute, limit: 64 * 1024 }]
]);

export async function handleSettingsRoute(request) {
	const { req, method, path, send, readBody, sameOrigin } = request;
	const domain = domains.get(path.split('/', 2)[1]);
	if (!domain) return false;
	const body = async () => {
		const raw = await readBody(req);
		if (raw.length > domain.limit) throw new Error('请求太大');
		return JSON.parse(raw || '{}');
	};
	const guard = () => {
		if (sameOrigin(req)) return true;
		send(403, { ok: false, error: 'forbidden' });
		return false;
	};
	return domain.handle({ ...request, post: method === 'POST', body, guard });
}
