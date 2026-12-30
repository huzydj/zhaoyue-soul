import { stripVoiceControls } from '@zhaoyue-soul/shared/voice-text';

export const VALID_EMOTES = new Set(['cheer', 'amused', 'curious', 'worried', 'sleepy', 'focused', 'neutral']);

export function bounded(value, size) {
  return typeof value === 'string' ? value.trim().slice(0, size) : '';
}

export function companionAnswer(raw, v2) {
  const tag = v2 && /^\[([a-z]+)\]\s*/.exec(raw);
  const emote = tag && VALID_EMOTES.has(tag[1]) ? tag[1] : null;
  const spokenRaw = emote ? raw.slice(tag[0].length).trim() : raw;
  return { emote, spokenRaw, answer: stripVoiceControls(spokenRaw) };
}

/** Server-side second line of defense: strip file paths, URLs, emails, tokens, and long digit runs. */
export function scrubSensitive(text) {
  return String(text ?? '')
    .replace(/\bhttps?:\/\/\S+/gi, '')
    .replace(/[A-Za-z]:\\[^\s"'<>|]+/g, '')
    .replace(/(?:^|\s)\/(?:home|root|etc|var|tmp|Users|dev|proc|mnt)\/[^\s"'<>|]+/g, ' ')
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '')
    .replace(/\b(?:sk|pk|ghp|gho|xoxb|Bearer)[-_A-Za-z0-9]{8,}\b/g, '')
    .replace(/(?:密码|口令|验证码|校验码|银行卡|手机号|身份证|账号|密钥|password|token|secret|api[_ -]?key|authorization|bearer)\s*[:：=为是]?\s*[^\s，。；]{1,200}/gi, '[已隐藏]')
    .replace(/[A-Za-z\d_+/=-]{36,}/g, '')
    .replace(/\d{7,}/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function normalizeForDedupe(s) {
  return String(s ?? '').replace(/[\s，。！？、,.!?~～…"“”'‘’（）()【】\[\]:：;；]/g, '').toLowerCase();
}
