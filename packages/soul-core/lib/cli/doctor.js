// The static model plan and diagnostic probes share one read-only interface.
export { FEATURES, TASKS, backgroundRule, validateBackground, videoWatcherEnabled } from '../background-policy.js';
export { cleanChatApi, cleanFallbackApi, ordinaryProvider, modelIdentifier } from '../model-catalog.js';
export { chatModelsConfig, qqFlash, resolveChatModel, validateChatModels } from '../chat-models.js';
export { OWNER_WEB_CHANNEL_ID } from '@zhaoyue-soul/shared/channel-hints';
export { readShareConfig } from '../desktop-share.js';
export { readOwnerBrain } from '../owner-brain.js';
export { fishSoulConfigSchema } from '../config-schema.js';
export { ownerRecallLimits } from '../recall-limits.js';
export { rerankConfig, resolveRerankTarget } from '../rerank.js';
export { biliLinkError } from '../account-identity.js';
export { voiceConfig, VoiceService } from '../voice.js';
