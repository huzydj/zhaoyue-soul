// Shared source IDs and gateway defaults.
import { SOURCE_QQ, SOURCE_BILI, SOURCE_DOUYIN, SOURCE_PROACTIVE } from '@zhaoyue-soul/shared/channel-hints';

export { OWNER_WEB_CHANNEL_ID } from '@zhaoyue-soul/shared/channel-hints';
export { SOURCE_QQ, SOURCE_BILI, SOURCE_DOUYIN, SOURCE_PROACTIVE };
export { SOURCE_DESKTOP_PET, SOURCE_ROOM_VOICE } from '@zhaoyue-soul/shared/channel-hints';
export const SOURCE_CODEX_RESULT = 'fish-soul/codex-result';
export const OUR_SOURCES = new Set([SOURCE_QQ, SOURCE_PROACTIVE, SOURCE_BILI, SOURCE_DOUYIN]);
export const SUBAGENT_CALLBACK_SOURCES = new Set(['agent-message', 'subagent-settled']);
export const SUBAGENT_ROUTE_TTL_MS = 2 * 3600_000;
export const SUBAGENT_START_RE = /^\s*started\s+subagent\s+([\w.-]+)\s*$/i;
export const QQ_REMINDER_PREFIX = '【QQ提醒】';
export const QQ_REMINDER_HISTORY_MS = 86400_000;
export const VALID_PERMISSION_PRESETS = new Set(['', 'auto', 'workspace-write', 'read-only', 'danger-full-access']);
export const SESSION_ID_PATTERN = /^(?!\.{1,2}$)[\w.-]+$/;

export class CompanionSetupError extends Error {}
export const MAX_PROGRESS_PER_TURN = 2;
/** 回复里想用语音说的那段：单独一段、以 [语音] 开头。 */
export const VOICE_RE = /^\s*\[语音\]\s*/;
export const SILENT_RE = /^\s*\[(不回|沉默|skip)\]/i; // 开头就是 [不回]：这轮不发（后面跟的解释也不发）
export const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp']);
/** 发图清单最多给模型多少张。 */
export const IMAGE_LIST_LIMIT = 64;
export const MAX_PARAGRAPHS = 5;
export const SEEN_LIMIT = 4000;
export const OWN_LIMIT = 500;
export const PROACTIVE_TURN_TIMEOUT_MS = 5 * 60_000;
export const OWNER_BATCH_HANDOFF_MS = 2500;
/** 群里没点名的话最多攒多少条 / 多久以内的（被叫到时给她看"刚才在聊什么"） */
export const BACKLOG_LIMIT = 12;
export const BACKLOG_MAX_AGE_MS = 15 * 60_000;
export const DECISION_LIMIT = 300;
export const POKE_GAP_MS = 60_000;
