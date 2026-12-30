// Host-facing dependencies of owner-compaction. Avoid the full SDK, including
// the gateway, device permissions, media retrieval and audio providers.
export { activeOwnerAnchor, delegatedAgent, independentOwnerAgent, isOwnerAnchorRow } from './session-binding.js';
export { beginModelCall } from './model-history.js';
export { conversationDefaults, readConversation, useFocusedHistory } from './conversation-settings.js';
export { mayFallback, streamOwnerSummary } from './siwc-summary.js';
export { ownerTurn, readOwnerBrain } from './owner-brain.js';
export { onLoopRequest } from './loop-request.js';
export { prepareOwnerCall, solCacheAvailable, stableQuestions } from './sol-cache.js';
export { projectCompanionSearch } from './companion-search.js';
export { timingFor as qqTimingFor } from './qq-timing.js';
export { siwcChoice, siwcSummaryAvailable, subscriptionBase } from './siwc-gate.js';
export { noteOwnerProjection } from './siwc-cache.js';
export { limitSiwcImages } from './siwc-images.js';
