import { createHash } from 'node:crypto';
import {
  audioLookup, roomProbe, VoiceService, isQwenTts, isStepExpressiveModel, isStepfunTts, mp3ToPcm,
  parseFiniteFloat, pcmToMp3, qwenTier, timeoutMs, voiceScript,
} from '@zhaoyue-soul/core/voice';
import { segmentLimit, splitSpeech } from './speech-segments.mjs';
import { scrubSensitive } from './companion/sanitize.mjs';
import { roomRemoteSttUrl, roomSttPort } from './room-stt.mjs';

export { allowedPorts, localSttPort, roomRemoteSttUrl, roomSttPort } from './room-stt.mjs';

const sampleRate = 16_000;
const cacheLifetime = 30 * 86400_000;
const cacheItems = 256;
const cacheBytes = 16 * 1024 * 1024;
const maxSamples = sampleRate * 30;
const maxWavBytes = maxSamples * 2 + 65_536;
const pcmSubtype = '0100000000001000800000aa00389b71';
const previewText = process.env.ZHAOYUE_VOICE_PREVIEW_TEXT || '你好，语音测试正常。';
const silence = /^\s*(?:\[(?:不回|沉默)\]|【(?:不回|沉默)】)\s*$/u;
export const replyScript = (answer) => {
  // 保留首行合法【语气：…】与 <cot> 供语音引擎使用，同时剥除后续行首残留的 [语音] 与【语气：…】防串进合成脚本
  const lines = String(answer ?? '').replace(/\r\n?/g, '\n').split('\n').map((line, idx) => {
    const noTag = line.replace(/^[^\S\r\n]*\[语音\][^\S\r\n]*/u, '');
    return idx === 0 ? noTag : noTag.replace(/^[^\S\r\n]*【语气[：:][^】\n]*(?:】|$)[^\S\r\n]*/u, '');
  });
  return voiceScript(lines.join('\n'));
};

const EMOTE_INSTRUCTION = {
  cheer: '开心轻快',
  amused: '俏皮带笑',
  curious: '好奇轻扬',
  worried: '关切轻柔',
  sleepy: '轻声带点困意',
  focused: '认真专注',
};

export class VoiceError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const invalidWav = () => new VoiceError(400, 'invalid_wav', '请用单声道、16 kHz、16-bit PCM WAV 录音。');
const tooLong = () => new VoiceError(413, 'audio_too_long', '录音最长 30 秒，请分段录制。');

export async function readRecording(request) {
  const type = String(request.headers['content-type'] ?? '').split(';', 1)[0].trim().toLowerCase();
  if (type !== 'audio/wav') throw new VoiceError(415, 'unsupported_media_type', '请以 audio/wav 上传录音。');
  if (Number(request.headers['content-length']) > maxWavBytes) throw tooLong();
  let size = 0;
  const chunks = [];
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > maxWavBytes) throw tooLong();
    chunks.push(chunk);
  }
  return normalizeWav(Buffer.concat(chunks));
}

function validPcm(fmt) {
  if (fmt.length < 16) return false;
  const format = fmt.readUInt16LE(0);
  if (format !== 1 && !(format === 0xfffe && fmt.length >= 40 && fmt.readUInt16LE(16) >= 22
      && fmt.readUInt16LE(18) === 16 && fmt.subarray(24, 40).toString('hex') === pcmSubtype)) return false;
  return fmt.readUInt16LE(2) === 1 && fmt.readUInt32LE(4) === sampleRate
    && fmt.readUInt32LE(8) === sampleRate * 2 && fmt.readUInt16LE(12) === 2 && fmt.readUInt16LE(14) === 16;
}

function normalizeWav(bytes) {
  if (bytes.length < 44 || bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.toString('ascii', 8, 12) !== 'WAVE'
      || bytes.readUInt32LE(4) !== bytes.length - 8) throw invalidWav();
  let fmt, data;
  let offset = 12;
  while (offset + 8 <= bytes.length) {
    const kind = bytes.toString('ascii', offset, offset + 4);
    const length = bytes.readUInt32LE(offset + 4);
    const end = offset + 8 + length;
    if (end + (length % 2) > bytes.length) throw invalidWav();
    if (kind === 'fmt ') {
      if (fmt) throw invalidWav();
      fmt = bytes.subarray(offset + 8, end);
    } else if (kind === 'data') {
      if (data) throw invalidWav();
      data = bytes.subarray(offset + 8, end);
    }
    offset = end + (length % 2);
  }
  if (offset !== bytes.length || !fmt || !validPcm(fmt) || !data?.length || data.length % 2) throw invalidWav();
  if (data.length / 2 > maxSamples) throw tooLong();
  return pcmWav(data);
}

function requireRoomStt(config) {
  const port = roomSttPort(config);
  if (port) return { ...config, sttBaseURL: `http://127.0.0.1:${port}/v1`, _roomLocal: true };
  const remote = roomRemoteSttUrl(config);
  if (remote) return { ...config, sttBaseURL: remote, _roomLocal: false };
  throw new VoiceError(503, 'room_stt_not_local', '房间录音默认仅使用本机 OpenAI 兼容转写服务；如需使用非本机转写，请在语音设置中开启「房间允许非本机转写」。');
}

function pcmWav(data) {
  // Forward only PCM data with a standard header, dropping optional WAV metadata.
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

function cleanSpokenFragment(raw) {
  return String(raw ?? '')
    .replace(/^\s*\[(?:语音|不回|沉默)\]\s*/gmu, '')
    .replace(/^\s*【语气[：:][^】\n]*(?:】|$)\s*/gmu, '')
    .replace(/```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)/g, ' ')
    .replace(/!?\[([^\]\n]*)\]\((?:[^()]|\([^()]*\))*\)/g, (match, label) => match.startsWith('!') ? ' ' : label)
    .replace(/https?:\/\/[^\s<>()，。！？；、]+/gi, '')
    .replace(/<\/?[a-z][^>]*>/gi, '')
    .replace(/^[ \t]*(?:#{1,6}[ \t]+|>[ \t]*|[-*+][ \t]+|\d+[.)][ \t]+)/gm, '')
    .replace(/[`*_~]/g, '')
    .replace(/\s*\[(?:不回|沉默)\]\s*$/u, '');
}

export function speechText(answer, limit) {
  if (silence.test(String(answer ?? ''))) return '';
  const text = cleanSpokenFragment(replyScript(answer).text)
    .replace(/\s+/g, ' ')
    .trim();
  return limit === undefined ? text : [...text].slice(0, limit).join('').trimEnd();
}

/**
 * 把 raw 对应到 speechText(raw) 的 [fromOffset, toOffset) 区间后按 limit 切句，
 * 并把精确对齐的 <cot> spans 绑定到每一段，保证 part 与 speechText+splitSpeech 逐字一致。
 */
export function sliceSpeechSegments(raw, fromOffset, toOffset, limit, instructionOverride = '') {
  const fullText = speechText(raw);
  const start = Math.max(0, fromOffset ?? 0);
  const end = toOffset === undefined ? fullText.length : Math.min(fullText.length, toOffset);
  const tail = fullText.slice(start, end).trim();
  if (!tail) return [];
  const parsed = replyScript(raw);
  const instruction = instructionOverride || parsed.instruction || '';
  const parts = splitSpeech(tail, limit);
  let ranges = null;
  if (Array.isArray(parsed.spans) && parsed.spans.some((s) => s.cue)) {
    const aligned = [];
    let cursor = 0;
    let ok = true;
    for (const span of parsed.spans) {
      const cleaned = cleanSpokenFragment(span.text).replace(/\s+/g, ' ').trim();
      if (!cleaned) continue;
      let idx = fullText.indexOf(cleaned, cursor);
      if (idx === -1 || idx > cursor + 2) { ok = false; break; }
      aligned.push({ start: idx, end: idx + cleaned.length, cue: span.cue });
      cursor = idx + cleaned.length;
    }
    if (ok && aligned.length > 0) ranges = aligned;
  }
  let pos = start;
  const out = [];
  for (const part of parts) {
    const pStart = fullText.indexOf(part, pos);
    const segStart = pStart >= 0 ? pStart : pos;
    const segEnd = segStart + part.length;
    pos = segEnd;
    let spans = null;
    if (ranges) {
      const segSpans = [];
      let cur = segStart;
      for (const r of ranges) {
        if (r.end <= segStart) continue;
        if (r.start >= segEnd) break;
        const a = Math.max(segStart, r.start);
        const b = Math.min(segEnd, r.end);
        if (a > cur) segSpans.push({ cue: '', text: fullText.slice(cur, a) });
        // 仅在 <cot> 真正起始的那一段放 cue，跨段续接不再重复触发同一个动作标签
        const cue = r.cue && r.start >= segStart ? r.cue : '';
        segSpans.push({ cue, text: fullText.slice(a, b) });
        cur = b;
      }
      if (cur < segEnd) segSpans.push({ cue: '', text: fullText.slice(cur, segEnd) });
      if (segSpans.some((s) => s.cue)) spans = segSpans;
    }
    out.push({ text: part, script: { ...parsed, text: part, instruction, spans } });
  }
  return out;
}

const localQwen = config => isQwenTts(config.ttsBaseURL, config.ttsModel, config.ttsProvider);
const stepfunTts = config => isStepfunTts(config.ttsBaseURL, config.ttsModel, config.ttsProvider);
const stepExpressiveActive = config => stepfunTts(config) && config?.stepExpressive === true
  && isStepExpressiveModel(config.ttsBaseURL, config.ttsModel, config.ttsProvider);
const streamTts = config => localQwen(config) || stepfunTts(config);

function backendIdentity(config, script) {
  const fields = ['ttsBaseURL', 'ttsProvider', 'ttsModel', 'ttsVoice', 'volcAppId', 'volcCluster', 'volcResourceId', 'volcEndpoint'];
  const parts = fields.map((field) => config[field]);
  if (localQwen(config)) {
    const tier = qwenTier(config, script);
    parts.push('qwentts', tier.voice, tier.seed);
  } else if (stepfunTts(config)) {
    const speed = parseFiniteFloat(config.ttsSpeed) ?? 1.0;
    const volume = parseFiniteFloat(config.ttsVolume) ?? 1.0;
    const map = Array.isArray(config.pronunciationMap) ? config.pronunciationMap : [];
    const expressive = stepExpressiveActive(config);
    if (!expressive && speed === 1.0 && volume === 1.0 && map.length === 0) {
      parts.push('stepfun');
    } else if (!expressive) {
      parts.push('stepfun', speed, volume, map);
    } else {
      parts.push('stepfun', speed, volume, map, 'expressive',
        config.stepBaseInstruction || '', script?.instruction || '', script?.spans ?? null);
    }
  }
  return parts;
}

function previewKey(config) {
  const identity = JSON.stringify([previewText, ...backendIdentity(config, voiceScript(previewText))]);
  return 'preview:' + createHash('sha256').update(identity).digest('hex');
}

function replyKey(id, answer, config) {
  if (!streamTts(config)) {
    // A request id alone cannot identify the voice or how much text was synthesized.
    const identity = JSON.stringify([...backendIdentity(config, replyScript(answer)), config.maxChars, answer]);
    return `reply:whole:${id}:${createHash('sha256').update(identity).digest('hex').slice(0, 16)}`;
  }
  const identity = JSON.stringify([...backendIdentity(config, replyScript(answer)), segmentLimit(config)]);
  const tag = localQwen(config) ? 'qwentts' : 'stepfun';
  return `reply:${tag}:full:${id}:${createHash('sha256').update(identity).digest('hex').slice(0, 16)}`;
}

const isMp3 = (bytes) => bytes.length >= 4 && (bytes.toString('ascii', 0, 3) === 'ID3' || (bytes[0] === 255 && (bytes[1] & 224) === 224));

async function waitForAudio(pending, signal) {
  signal.throwIfAborted();
  let abort;
  try {
    const cancelled = new Promise((_, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, {once: true});
    });
    return await Promise.race([pending, cancelled]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

export class DesktopVoice {
  constructor(bridge, voice) {
    this.bridge = bridge;
    this.voice = voice;
    this.inFlight = new Map();
    this.streams = new Map();
    const db = bridge.db;
    db.exec('CREATE TABLE IF NOT EXISTS voice_audio (key TEXT PRIMARY KEY, audio BLOB NOT NULL, saved_at INTEGER NOT NULL DEFAULT 0)');
    if (!db.prepare('PRAGMA table_info(voice_audio)').all().some(col => col.name === 'saved_at')) {
      // Legacy clips have no reliable generation time. Give them one grace window.
      db.exec('BEGIN IMMEDIATE');
      try {
        db.exec('ALTER TABLE voice_audio ADD COLUMN saved_at INTEGER NOT NULL DEFAULT 0');
        db.prepare('UPDATE voice_audio SET saved_at=?').run(Date.now());
        db.exec('COMMIT');
      } catch (error) {
        if (db.isTransaction) db.exec('ROLLBACK');
        throw error;
      }
    }
    this.cached = db.prepare('SELECT audio FROM voice_audio WHERE key=? AND saved_at>?');
    this.save = db.prepare('INSERT OR REPLACE INTO voice_audio (key,audio,saved_at) VALUES (?,?,?)');
    this.prune = db.prepare(`DELETE FROM voice_audio WHERE rowid IN (
      SELECT id FROM (
        SELECT rowid AS id, saved_at, row_number() OVER recent AS position, sum(length(audio)) OVER recent AS bytes
        FROM voice_audio WINDOW recent AS (ORDER BY saved_at DESC, rowid DESC)
      ) WHERE saved_at<=? OR position>? OR bytes>?
    )`);
    this.pruneAudio();
  }

  audioFor(key) {
    const row = this.cached.get(key, Date.now() - cacheLifetime);
    if (row) return Buffer.from(row.audio);
  }

  pruneAudio() {
    this.prune.run(Date.now() - cacheLifetime, cacheItems, cacheBytes);
  }

  storeAudio(key, audio) {
    // A cache failure must not turn delivered speech into a second synthesis.
    const { db } = this.bridge;
    if (this.bridge.closed) return;
    try {
      db.exec('BEGIN IMMEDIATE');
      try {
        this.save.run(key, audio, Date.now());
        this.pruneAudio();
        db.exec('COMMIT');
      } catch (error) {
        if (db.isTransaction) db.exec('ROLLBACK');
        throw error;
      }
    } catch (error) {
      console.warn('[desktop-pet] replay cache write failed', error.code ?? error.name);
    }
  }

  config(channel) {
    if (channel === 'desktop-pet' && !this.bridge.enabled()) throw new VoiceError(503, 'desktop_pet_disabled', '桌宠接入已关闭。');
    const config = this.voice.getConfig();
    if (!config.enabled) throw new VoiceError(503, 'voice_disabled', '语音已关闭。');
    return config;
  }

  checkQuota(kind) {
    if (!this.voice.readyFor(kind)) throw new VoiceError(503, 'voice_not_configured',
      kind === 'stt' ? '语音转写还没配置好。' : '语音合成还没配置好。');
    if (this.voice.availableQuota(kind) <= 0) {
      const exhausted = this.voice.quotaLeft(kind) <= 0;
      throw new VoiceError(429, exhausted ? 'voice_quota_exhausted' : 'voice_quota_busy',
        exhausted ? '今天的语音额度已用完。' : '剩余语音额度正在使用，请稍后再试。');
    }
  }

  async transcribe(request, channel = 'desktop-pet') {
    this.config(channel);
    const audio = await readRecording(request);
    const config = this.config(channel);
    const room = channel === 'room' && requireRoomStt(config);
    this.checkQuota('stt');
    const provider = room ? this.localTranscriber(room) : this.voice;
    const text = await provider.transcribe(audio, { allowEmpty: true });
    if (text === null) throw new VoiceError(502, 'transcription_failed', '语音转写失败，请稍后再试。');
    return text;
  }

  checkPtt() {
    const config = requireRoomStt(this.config('desktop-pet'));
    this.checkQuota('stt');
    return config;
  }

  localTranscriber(config, signal) {
    // Keep the existing ASR adapter and quota accounting, with a pinned destination,
    // no redirects and no provider error text in shared logs.
    const pinnedOrigin = new URL(config.sttBaseURL).origin;
    const isLocal = config._roomLocal !== false && Boolean(roomSttPort(config));
    const local = new VoiceService({
      db: this.voice.db, getConfig: () => config,
      fetchImpl: (url, init) => {
        if (isLocal) {
          if (url !== config.sttBaseURL + '/audio/transcriptions') throw new Error('invalid local ASR path');
        } else {
          let parsed;
          try { parsed = new URL(url); } catch { throw new Error('invalid remote ASR url'); }
          if (parsed.origin !== pinnedOrigin) throw new Error('invalid remote ASR origin');
        }
        return this.voice.fetchImpl(url, { ...init, redirect: 'error', signal: signal ? AbortSignal.any([signal, init.signal]) : init.signal });
      },
    });
    local.pending = this.voice.pending;
    return local;
  }

  async transcribePtt(pcm, signal) {
    const config = this.checkPtt();
    if (!pcm.length) return '';
    const text = await this.localTranscriber(config, signal).transcribe(pcmWav(pcm), { allowEmpty: true });
    if (text === null) throw new VoiceError(503, 'ptt_stt_failed', '房间语音转写暂不可用。');
    return text;
  }

  reply(id, channel = 'desktop-pet') {
    const row = this.bridge.get(id);
    if (row?.channel !== channel) throw new VoiceError(404, 'unknown_request', '找不到这条消息。');
    if (row.status !== 'completed') throw new VoiceError(409, 'reply_not_completed', '这条消息还没有可播放的回复。');
    const config = this.config(channel);
    const key = replyKey(id, row.detail, config);
    if (streamTts(config)) {
      const stream = this.streams.get(id);
      if (stream && replyKey(id, row.detail, stream.config) === key) return stream.promise;
      return this.streamReply(id, channel);
    }
    return this.generate(key, row.detail, config, true);
  }

  streamReply(id, channel, options) {
    const row = this.bridge.get(id);
    if (row?.channel !== channel) throw new VoiceError(404, 'unknown_request', '找不到这条消息。');
    if (row.status !== 'completed') throw new VoiceError(409, 'reply_not_completed', '这条消息还没有可播放的回复。');
    const config = this.config(channel);
    const turnScript = replyScript(row.detail);
    const segs = sliceSpeechSegments(row.detail, 0, undefined, segmentLimit(config));
    function* sentences() {
      for (const seg of segs) yield { raw: row.detail, text: seg.text, script: seg.script };
    }
    return this.streamSentences(id, channel, { ...options, instruction: turnScript.instruction, finalAnswer: () => row.detail,
      sentences: sentences() });
  }

  async playCached(mp3, config, signal, onAudio) {
    if (onAudio) {
      const pcm = await mp3ToPcm(mp3, timeoutMs(config), signal);
      for (let i = 0; i < pcm.length; i += 8192) {
        signal.throwIfAborted();
        await onAudio(pcm.subarray(i, i + 8192));
      }
    }
    return mp3;
  }

  async streamSentences(id, channel, { signal = AbortSignal.timeout(180_000), onAudio, sentences, finalAnswer, instruction }) {
    signal.throwIfAborted();
    const row = this.bridge.get(id);
    if (row?.channel !== channel) throw new VoiceError(404, 'unknown_request', '找不到这条消息。');
    if (row.status === 'failed') throw new VoiceError(409, 'reply_failed', '这条回复已中止。');
    const config = this.config(channel);
    if (!streamTts(config)) {
      throw new VoiceError(501, 'stream_unsupported', '当前语音服务使用整段朗读。');
    }
    const stream = this.streams.get(id);
    if (stream) {
      if (stream.bufferedOnly && row.status === 'completed' &&
          replyKey(id, row.detail, stream.config) === replyKey(id, row.detail, config)) {
        const mp3 = await waitForAudio(stream.promise, signal);
        return this.playCached(mp3, config, signal, onAudio);
      }
      throw new VoiceError(409, 'voice_stream_busy', '这条回复正在朗读。');
    }
    if (row.status === 'completed') {
      const key = replyKey(id, row.detail, config);
      const cached = this.audioFor(key);
      if (!cached && !speechText(row.detail)) throw new VoiceError(422, 'no_speakable_text', '这条回复没有可朗读的文字。');
      audioLookup(!!cached);
      if (cached) return this.playCached(cached, config, signal, onAudio);
    }
    this.checkQuota('tts');
    const expressive = stepExpressiveActive(config);
    const spoken = [];
    const chunks = [];
    let script;
    async function* parts() {
      for await (const item of sentences) {
        const { raw, text } = item;
        script ??= replyScript(raw);
        const segScript = item.script ?? script;
        spoken.push(text);
        yield { text, script: segScript };
      }
    }
    const runStream = localQwen(config) ? this.voice.streamQwen.bind(this.voice) : this.voice.streamStepfun.bind(this.voice);
    const streamOpts = {
      config, signal, maxSegmentChars: segmentLimit(config),
      onTransport: channel === 'room' ? ready => roomProbe(ready ? 'room_tts_ready' : 'room_tts_connect', id) : undefined,
      onAudio: async (chunk) => { await onAudio?.(chunk); chunks.push(chunk); },
      onComplete: async () => {
        const answer = finalAnswer();
        const finalRow = this.bridge.closed ? null : this.bridge.get(id);
        const finalText = speechText(answer);
        // The splitter trims whitespace at sentence boundaries. Check each chunk at its
        // exact position so a revised draft never becomes persistent replay audio.
        let rest = finalText;
        for (const part of spoken) {
          if (!rest.startsWith(part)) throw new VoiceError(409, 'reply_changed', '本轮文字发生变化，朗读已结束。');
          rest = rest.slice(part.length).trimStart();
        }
        if (rest || finalRow?.channel !== channel || finalRow.status !== 'completed' || finalRow.detail !== answer
            || (localQwen(config) && qwenTier(config, script).voice !== qwenTier(config, replyScript(answer)).voice)
            || (expressive && script && script.instruction !== replyScript(answer).instruction)) {
          throw new VoiceError(409, 'reply_changed', '本轮回复未确认，朗读已结束。');
        }
        const mp3 = await pcmToMp3(Buffer.concat(chunks), timeoutMs(config), signal);
        signal.throwIfAborted();
        if (!isMp3(mp3) || mp3.length > 2 * 1024 * 1024) throw new Error('无效的朗读缓存');
        this.storeAudio(replyKey(id, answer, config), mp3);
        return mp3;
      },
    };
    if (!localQwen(config)) {
      streamOpts.expressive = expressive;
      streamOpts.instruction = expressive ? (instruction ?? (row.status === 'completed' ? replyScript(row.detail).instruction : '')) : '';
    }
    const promise = runStream(parts(), streamOpts).catch(error => {
      if (signal.aborted || error instanceof VoiceError) throw error;
      throw new VoiceError(502, 'synthesis_failed', '语音合成中断，请稍后再试。');
    });
    this.streams.set(id, { config, promise, bufferedOnly: !onAudio });
    try {
      return await promise;
    } finally {
      this.streams.delete(id);
    }
  }

  // Screen responses are ephemeral: no private request lookup, audio cache,
  // attachment or replay key. Use the same voice and quota as private speech.
  async companion(answer, signal, options = {}) {
    signal.throwIfAborted();
    const config = this.config('desktop-pet');
    const streamed = streamTts(config);
    const expressive = stepExpressiveActive(config);
    const plain = speechText(answer, streamed ? undefined : config.maxChars);
    const text = scrubSensitive(plain);
    if (!text) throw new VoiceError(422, 'no_speakable_text', '这条回复没有可朗读的文字。');
    const scrubbed = text !== plain;
    const rawScript = replyScript(answer);
    const instruction = rawScript.instruction || (options.emote ? (EMOTE_INSTRUCTION[options.emote] || '') : '');
    this.checkQuota('tts');
    const maxBytes = 48_000 * 180;
    try {
      let pcm;
      if (streamed) {
        const segs = scrubbed
          ? splitSpeech(text, segmentLimit(config)).map(part => ({ text: part, script: { ...voiceScript(part), instruction } }))
          : sliceSpeechSegments(answer, 0, undefined, segmentLimit(config), instruction);
        const parts = function* () {
          for (const seg of segs) yield seg;
        };
        const run = localQwen(config) ? this.voice.streamQwen : this.voice.streamStepfun;
        let bytes = 0;
        const chunks = [];
        const opts = {
          config, signal, maxSegmentChars: segmentLimit(config),
          onAudio: chunk => {
            signal.throwIfAborted();
            if ((bytes += chunk.length) > maxBytes) throw new Error('PCM limit');
            chunks.push(chunk);
          },
          onComplete: () => Buffer.concat(chunks),
        };
        if (!localQwen(config)) {
          opts.expressive = expressive;
          opts.instruction = expressive ? instruction : '';
        }
        pcm = await run.call(this.voice, parts(), opts);
      } else {
        const wholeScript = scrubbed ? { ...voiceScript(text), instruction } : { ...rawScript, instruction };
        const mp3 = await this.voice.synthesize(text, { signal, script: wholeScript, expressive });
        signal.throwIfAborted();
        if (!mp3 || !isMp3(mp3) || mp3.length > 2 * 1024 * 1024) throw new Error('Invalid MP3');
        pcm = await mp3ToPcm(mp3, timeoutMs(config), signal);
      }
      signal.throwIfAborted();
      if (!pcm?.length || pcm.length % 2 || pcm.length > maxBytes) throw new Error('Invalid PCM');
      return pcm;
    } catch {
      signal.throwIfAborted();
      throw new VoiceError(502, 'synthesis_failed', '共享语音暂不可用。');
    }
  }

  preview() {
    const config = this.config('desktop-pet');
    return this.generate(previewKey(config), previewText, config);
  }

  async generate(key, answer, config, replay = false) {
    const cached = this.audioFor(key);
    if (cached) {
      if (replay) audioLookup(true);
      return cached;
    }
    const pending = this.inFlight.get(key);
    if (pending) return pending;
    const script = replyScript(answer);
    const text = speechText(answer, config.maxChars);
    if (!text) throw new VoiceError(422, 'no_speakable_text', '这条回复没有可朗读的文字。');
    this.checkQuota('tts');
    if (replay) audioLookup(false);
    const synthesis = this.synthesize(key, text, script);
    this.inFlight.set(key, synthesis);
    try {
      return await synthesis;
    } finally {
      this.inFlight.delete(key);
    }
  }

  async synthesize(key, text, script) {
    const audio = await this.voice.synthesize(text, { script });
    if (!audio || audio.length > 2 * 1024 * 1024 || !isMp3(audio)) {
      throw new VoiceError(502, 'synthesis_failed', '语音合成失败，请稍后再试。');
    }
    this.storeAudio(key, audio);
    return audio;
  }
}
