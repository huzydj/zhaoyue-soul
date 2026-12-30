import { BILI_RECEIPT, QQ_RECEIPT } from './delivery-receipt.mjs';

export const OWNER_WEB_CHANNEL_ID = 'owner:master';
export const SOURCE_QQ = 'fish-soul/qq';
export const SOURCE_PROACTIVE = 'fish-soul/proactive';
export const SOURCE_BILI = 'fish-soul/bili';
export const SOURCE_DOUYIN = 'fish-soul/douyin';
export const SOURCE_DESKTOP_PET = 'fish-soul/desktop-pet';
export const SOURCE_ROOM_VOICE = 'fish-soul/room-voice';

// Context written into DSH history is skipped by cache selection and
// compaction. Live bridge events have their own stricter request checks.
const historyMetadata = new Set(['time-context', 'runtime-context', 'model-selection', 'owner-context-retired', QQ_RECEIPT, BILI_RECEIPT]);
export function isHistoryMetadata(source) {
  return historyMetadata.has(source?.kind);
}

// 桥接验声、授权和 DSH 原始消息始终用长前缀。只有发往模型的副本可缩写。
export const localHint = '【主人从桌宠发来。直接用文字回复桌宠。操作电脑前核对本轮工具权限和授权主机，按主人本轮的请求操作。】';
export const roomHint = '【主人通过房间语音发来，回复只在本机朗读。用自然口语，按问题需要回答完整。需要展开时用自然停顿和明确的句号分句。操作前核对本轮授权和主人的明确请求。】\n'
  + '房间屏幕可随台词表演。平常直接说话。当你的语气明确时，可在台词前加一个【语气：俏皮】这样的标记，从俏皮、害羞、惊讶、悲伤、生气、困倦中选一个。';

export function localChannelSource(channel) {
  if (channel === 'desktop-pet') return SOURCE_DESKTOP_PET;
  if (channel === 'room') return SOURCE_ROOM_VOICE;
}

// 历史压缩与请求缓存必须识别完全相同的前缀，包含末尾空格。
export function localHistoryPrefix(kind) {
  if (kind === SOURCE_DESKTOP_PET) return '[桌宠] ';
  if (kind === SOURCE_ROOM_VOICE) return '[房间语音] ';
}

// 只提取匹配当前入口的正文。验签、声纹回执和 DSH 消息仍保留原文。
export function localMessageBody(kind, text) {
  const hint = kind === SOURCE_DESKTOP_PET ? localHint : kind === SOURCE_ROOM_VOICE ? roomHint : undefined;
  return hint && text.startsWith(hint + '\n') ? text.slice(hint.length + 1) : text;
}

// 只处理桥接协议的单段原文。调用方先核对入站记录或本轮凭据，短标签不代表授权。
export function localRequestText(message) {
  const { source, content, id, role } = message;
  const prefix = localHistoryPrefix(source?.kind);
  if (!prefix || role !== 'user' || source.principal !== undefined ||
      typeof id !== 'string' || !id || id !== source.rpcId ||
      (source.kind === SOURCE_ROOM_VOICE && source.voiceAuth?.verified !== true) ||
      !Array.isArray(content) || content.length !== 1 || content[0]?.type !== 'text' || typeof content[0].text !== 'string') return;
  const text = content[0].text;
  const body = localMessageBody(source.kind, text);
  if (body !== text) return prefix + body;
}

/** channel_id → 平台：bili:<UID> 是 B站私信，douyin:<名字> / douyin-group:<群名> 是抖音私信 / 群聊，desktop-pet:/room:/companion: 是主人内部端，其余（private:/group:）是 QQ。 */
export function platformOf(channelId) {
  const s = String(channelId ?? '');
  if (s.startsWith('bili:')) return 'bili';
  if (s.startsWith('douyin:') || s.startsWith('douyin-group:')) return 'douyin';
  if (s.startsWith('desktop-pet:')) return 'desktop-pet';
  if (s.startsWith('room:')) return 'room';
  if (s.startsWith('companion:')) return 'companion';
  if (s.startsWith('owner:')) return 'hub';
  return 'qq';
}

/** channel_id → [种类, id]（抖音名字里可能有冒号，只切第一个）。 */
export function splitChannelId(channelId) {
  const s = String(channelId ?? '');
  const i = s.indexOf(':');
  return i < 0 ? [s, ''] : [s.slice(0, i), s.slice(i + 1)];
}

/** 内部 channel 名（memory.channel / 会话上下文用）。 */
export function sessionChannelOf(channelId) {
  const [kind] = splitChannelId(channelId);
  if (kind === 'bili') return 'bili-private';
  if (kind === 'douyin') return 'douyin-private';
  if (kind === 'douyin-group') return 'douyin-group';
  if (kind === 'desktop-pet') return 'desktop-pet';
  if (kind === 'room') return 'room';
  if (kind === 'companion') return 'companion';
  if (kind === 'owner') return 'dsh';
  return kind === 'group' ? 'qq-group' : 'qq-private';
}

/** 通道 id → 给人看的平台名（跨平台注入时标明「这句是在哪儿说的」）。 */
export function platformLabelOf(channelId) {
  const kind = sessionChannelOf(channelId);
  if (kind === 'bili-private') return 'B站私信';
  if (kind === 'douyin-private') return '抖音私信';
  if (kind === 'douyin-group') return '抖音群';
  if (kind === 'desktop-pet') return 'Windows 桌宠';
  if (kind === 'room') return '房间语音';
  if (kind === 'companion') return '窗口陪伴';
  if (kind === 'dsh') return 'Web 主会话';
  if (kind === 'qq-group') return 'QQ 群';
  return 'QQ 私聊';
}

/** 是不是群聊（QQ 群 / 抖音群）。 */
export function isGroupChannelId(channelId) {
  const s = String(channelId ?? '');
  return s.startsWith('group:') || s.startsWith('douyin-group:');
}

/** 群聊小结记在谁名下：QQ 群是 group:<群号>，抖音群是 group:douyin-group:<群名>。 */
export function groupOwnerOf(channelId) {
  const s = String(channelId ?? '');
  return s.startsWith('group:') ? s : `group:${s}`;
}
