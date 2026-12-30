/**
 * sdk.js —— Public cross-package contract for @zhaoyue-soul/core.
 *
 * Hosts constructing a gateway import ChatGateway from @zhaoyue-soul/core/gateway.
 * CLI checks and offline reports have separate /cli and /observer entry points.
 */
export {
	DEFAULT_DESKTOP_TERMINAL_HOSTS, DESKTOP_TERMINAL_TOOLS, desktopTerminalHosts, isDesktopTerminalTool,
	requiresScreenGrant, deviceToolDenial
} from './device-policy.js';
export { MASTER_COMPANION_GLOBAL_ALLOW, SCHEDULE_TOOLS } from './tool-catalog.js';
export {
	OWNER_WEB_CHANNEL_ID, SOURCE_BILI, SOURCE_CODEX_RESULT, SOURCE_DESKTOP_PET, SOURCE_DOUYIN, SOURCE_PROACTIVE,
	SOURCE_QQ, SOURCE_ROOM_VOICE
} from './gateway-constants.js';
export { roomToolAllowed } from './owner-host-tools.js';
export {
	activeOwnerBinding, activeOwnerAnchor, ownerAnchor, isOwnerAnchorRow, delegatedAgent, independentOwnerAgent
} from './session-binding.js';

export { createExtensionRegistry, globalExtensions } from './extensions.js';
export { conversationDefaults, readConversation, useFocusedHistory } from './conversation-settings.js';
export { channelEffort, cleanFallbackApi, ownerTurn, readOwnerBrain, recordBrain } from './owner-brain.js';
export { readShareConfig } from './desktop-share.js';
export { companionApi } from './companion-api.js';
export {
	companionSiwc, companionSiwc as companionAstra, companionImage, openCompanionFrame, companionModel, companionSiwcStatus,
	prepareCompanionSiwc, consumeSiwcStep, registerSiwc, siwcChoice, siwcSummaryAvailable, subscriptionBase,
} from './siwc-gate.js';
export { reminderClaim } from './turn-authority.js';
export { mayFallback, streamOwnerSummary } from './siwc-summary.js';
export { onLoopRequest } from './loop-request.js';
export { prepareOwnerCall, solCacheAvailable, stableQuestions } from './sol-cache.js';
export { limitSiwcImages, noteOwnerProjection } from './compaction.js';
export { projectCompanionSearch } from './companion-search.js';
export { localTimeZone } from './civil-time.js';
export { localHint, roomHint } from '@zhaoyue-soul/shared/channel-hints';
export { timingFor as qqTimingFor } from './qq-timing.js';
export { roomProbe } from './room-probe.js';
export { validRoomMatch } from './room-voice-proof.js';
export { audioLookup, measureCompanionRequest } from './companion-metric.js';
export { stripVoiceControls } from '@zhaoyue-soul/shared/voice-text';
export { pendingShares } from './pending-shares.js';
export {
	isDashScopeStt,
	isMinimaxStt,
	isQwenTts,
	isStepExpressiveModel,
	isStepfunTts,
	mp3ToPcm,
	parseFiniteFloat,
	pcmToMp3,
	qwenTier,
	stepExpressivePromptLines,
	timeoutMs,
	voiceConfig,
	voiceScript,
	VoiceService,
} from './voice.js';
export { dshHome } from '@zhaoyue-soul/shared/instance';
export { fishSoulDir, configPath } from './storage/instance.js';
export { importDshPackage, loadHostDeps } from './hostdeps.mjs';

export { beginModelCall } from './model-history.js';
