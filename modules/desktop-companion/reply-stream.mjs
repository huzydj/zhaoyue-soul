import { once } from 'node:events';
import { VoiceError, replyScript, sliceSpeechSegments, speechText } from './voice.mjs';
import { segmentLimit } from './speech-segments.mjs';
import { roomProbe } from '@zhaoyue-soul/core/voice';
import { desktopExpression } from './expression.mjs';

// Each reader keeps one pending notification. A slow transport picks up the latest
// snapshot without retaining a queue of tokens or blocking the DSH event loop.
async function* snapshots(bridge, id, signal) {
  let dirty = true;
  let resume;
  const change = () => { dirty = true; resume?.(); };
  bridge.changes.on(id, change);
  signal.addEventListener('abort', change, { once: true });
  try {
    for (;;) {
      if (!dirty) await new Promise(resolve => { resume = resolve; });
      resume = null;
      signal.throwIfAborted();
      dirty = false;
      const row = bridge.get(id);
      if (row.status === 'failed') throw new VoiceError(409, 'request_failed', row.detail);
      const active = bridge.active.get(row.session);
      const draft = active?.id === id && active.seen && !active.mixed ? active : null;
      const final = row.status === 'completed';
      yield { final, text: final ? row.detail ?? '' : draft?.draft ?? '',
        attempt: draft?.attempt, status: row.status, tool: row.status === 'tool' ? row.detail : undefined };
      if (final) return;
    }
  } finally {
    bridge.changes.off(id, change);
    signal.removeEventListener('abort', change);
  }
}

const CLOSED_COT_RE = /<cot\s+text=(?:"[^"<>\r\n()（）]{1,16}"|'[^'<>\r\n()（）]{1,16}'|[^\s<>"'()（）]{1,16})>[^<>]*<\/cot>/giu;

// Only commit whole sentences of plain speech (or complete closed <cot> spans) early.
// Markdown links, other inline directions and unfinished tags hold back the affected tail.
function speakablePrefix(raw) {
  const trimmed = String(raw ?? '').trimStart();
  const leadMatch = trimmed.match(/^(?:\[语音\]\s*)?(?:【语气[：:][^】\n]+】\s*)?/u);
  const lead = leadMatch ? leadMatch[0] : '';
  const body = trimmed.slice(lead.length);
  if (!body || /^(?:\[(?:语(?:音)?)?|【(?:语(?:气(?:[：:][^】\n]*)?)?)?)$/u.test(trimmed)) return null;
  // Walk valid closed <cot> spans; stop before the first unclosed '<' so finished prior sentences can still speak early.
  let readyEnd = body.length;
  let hasPendingTag = false;
  let cursor = 0;
  CLOSED_COT_RE.lastIndex = 0;
  let match;
  while ((match = CLOSED_COT_RE.exec(body)) !== null) {
    const gap = body.slice(cursor, match.index);
    const lt = gap.indexOf('<');
    if (lt !== -1) { readyEnd = cursor + lt; hasPendingTag = true; break; }
    cursor = match.index + match[0].length;
  }
  if (!hasPendingTag) {
    const lt = body.indexOf('<', cursor);
    if (lt !== -1) { readyEnd = lt; hasPendingTag = true; }
  }
  const readyBody = body.slice(0, readyEnd);
  const checkPlain = readyBody.replace(CLOSED_COT_RE, (whole) => whole.replace(/^<cot\b[^>]*>|<\/cot>$/giu, ''));
  if (!checkPlain.trim() || /[【】\[\]<>`~*_#|]/u.test(checkPlain) || /https?:/iu.test(checkPlain)) return null;
  const readyRaw = lead + readyBody;
  const text = speechText(readyRaw);
  const pattern = hasPendingTag
    ? /[。！？!?]+[”」』’）)]*(?=$|\s*[^\s。！？!?])/gu
    : /[。！？!?]+[”」』’）)]*(?=\s*[^\s。！？!?])/gu;
  const boundary = [...text.matchAll(pattern)].at(-1);
  if (!boundary) return null;
  return { text: text.slice(0, boundary.index + boundary[0].length), raw: readyRaw };
}

async function* sentences(first, updates, limit, signal, result) {
  let spoken = '';
  let current = first;
  for (;;) {
    signal.throwIfAborted();
    const ready = current.final ? { text: speechText(current.text), raw: current.text } : speakablePrefix(current.text);
    const text = ready?.text ?? '';
    if (current.final) result.raw = current.text;
    if ((text || current.final) && !text.startsWith(spoken)) {
      throw new VoiceError(409, 'reply_revised', '回复已经更新，本轮朗读已停止。');
    }
    if (text.length > spoken.length) {
      const from = spoken.length;
      spoken = text;
      for (const seg of sliceSpeechSegments(ready.raw, from, text.length, limit)) {
        yield { text: seg.text, raw: current.text, script: seg.script };
      }
    }
    if (current.final) return;
    const update = await updates.next();
    if (update.done) return;
    current = update.value;
  }
}

async function writeAudio(bridge, voice, channel, id, signal, write) {
  if (!voice) throw new VoiceError(503, 'voice_unavailable', '语音服务暂未就绪。');
  const config = voice.config(channel);
  let sent = false;
  const onAudio = async bytes => {
    if (channel === 'room' && !sent && bytes.length) {
      roomProbe('room_pcm', id);
      sent = true;
    }
    for (let start = 0; start < bytes.length; start += 12288) {
      await write({ type: 'audio', pcm: bytes.subarray(start, start + 12288).toString('base64') });
    }
  };
  const stop = new AbortController();
  const audioSignal = AbortSignal.any([signal, stop.signal]);
  const updates = snapshots(bridge, id, audioSignal);
  try {
    for await (const update of updates) {
      if (update.final) {
        if (speechText(update.text)) {
          if (channel === 'room') roomProbe('room_speakable', id);
          await voice.streamReply(id, channel, {signal: audioSignal, onAudio});
        }
        return;
      }
      if (!update.attempt || !speakablePrefix(update.text)) continue;
      if (channel === 'room') roomProbe('room_speakable', id);
      const result = {};
      const attemptSignal = update.attempt.controller.signal;
      const revise = () => stop.abort(new VoiceError(409, 'reply_revised', '回复已经更新，本轮朗读已停止。'));
      if (attemptSignal.aborted) revise();
      attemptSignal.addEventListener('abort', revise, {once: true});
      const initialInstruction = replyScript(update.text).instruction;
      try {
        await voice.streamSentences(id, channel, { signal: audioSignal, onAudio, instruction: initialInstruction,
          sentences: sentences(update, updates, segmentLimit(config), audioSignal, result), finalAnswer: () => result.raw });
      } finally {
        attemptSignal.removeEventListener('abort', revise);
      }
      return;
    }
  } finally {
    stop.abort();
    await updates.return();
  }
}

async function writeText(bridge, channel, id, signal, write) {
  let previousText = '', previousState;
  for await (const {final, text, status, tool} of snapshots(bridge, id, signal)) {
    if (final || text !== previousText) {
      const event = { type: 'text', text, final };
      if (final && channel === 'desktop-pet') event.expression = desktopExpression(text);
      await write(event);
      previousText = text;
    }
    const state = tool ?? status;
    if (!final && previousState !== state) await write({type: 'status', status, tool});
    previousState = state;
  }
}

export async function serveReplyStream(bridge, voice, channel, id, audio, response) {
  if (bridge.get(id)?.channel !== channel) throw new VoiceError(404, 'unknown_request', '找不到这条消息。');
  if (channel === 'desktop-pet') {
    if (!bridge.enabled()) throw new VoiceError(503, 'desktop_pet_disabled', '桌宠接入已关闭。');
    bridge.lastActivityAt = Date.now();
  }
  const disconnect = new AbortController();
  const signal = AbortSignal.any([disconnect.signal, AbortSignal.timeout(180000)]);
  response.once('close', () => disconnect.abort());
  response.writeHead(200, {'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'});
  response.flushHeaders();
  let audioSent = false;
  const write = async event => {
    signal.throwIfAborted();
    if (event.type === 'audio') audioSent = true;
    if (!response.write(JSON.stringify(event) + '\n')) await once(response, 'drain', {signal});
  };
  try {
    const [, audioError] = await Promise.all([writeText(bridge, channel, id, signal, write),
      audio && writeAudio(bridge, voice, channel, id, signal, write).catch(error => {
        // Stop clients' speaker queues immediately. They can recover the durable
        // text separately while the owner session finishes a revised answer.
        if (audioSent || error?.code === 'reply_revised') throw error;
        return error;
      })]);
    if (audioError) throw audioError;
    await write({type: 'done'});
  } catch (error) {
    if (response.destroyed) return;
    const known = error instanceof VoiceError;
    response.write(JSON.stringify({type: 'error', code: known ? error.code :
      signal.aborted ? 'stream_timeout' : 'stream_failed',
      error: known ? error.message : '流式回复已中断，可按原编号查看最终文字。'}) + '\n');
  } finally {
    disconnect.abort();
    response.end();
  }
}
