import { CompanionError, interruptions } from './grant-state.mjs';

const validJpeg = data => data.length >= 4 && data.length <= 600000 && data.readUInt16BE() === 0xffd8;

function decodeFrame(value) {
  if (typeof value !== 'string' || value.length > 800000 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value))
    throw new CompanionError(415, 'invalid_image');
  const frame = Buffer.from(value, 'base64');
  if (!validJpeg(frame)) throw new CompanionError(415, 'invalid_image');
  return frame;
}

export async function companionRequest(companion, request, match, {forceDiscard = false, voice, signal} = {}) {
  if (request.method !== 'POST') throw new CompanionError(405, 'method_not_allowed');
  const [, id, action] = match;
  if (!companion) throw new CompanionError(503, 'companion_disabled');
  const image = action === 'observe';
  // A current frame and one optional historical frame, each capped at 600k.
  const jsonImage = image && /^application\/json\b/i.test(request.headers?.['content-type'] ?? '');
  const limit = image ? (jsonImage ? 832000 : 600000) : action === 'chat' ? 1650000 : 24576;
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > limit) throw new CompanionError(413, 'request_too_large');
    chunks.push(chunk);
  }
  const body = Buffer.concat(chunks);
  if (action === 'heartbeat') {
    let signals = {};
    if (body.length > 0) {
      try { signals = JSON.parse(body); } catch { throw new CompanionError(400, 'invalid_json'); }
    }
    return companion.heartbeat(id, signals);
  }
  if (action === 'stop') {
    let opts = {};
    if (body.length > 0) {
      try { opts = JSON.parse(body); } catch { throw new CompanionError(400, 'invalid_json'); }
      if (!opts || typeof opts !== 'object' || Array.isArray(opts) ||
        ('remember' in opts && typeof opts.remember !== 'boolean')) throw new CompanionError(400,'invalid_json');
    }
    if (('pending' in opts && typeof opts.pending !== 'boolean') || (opts.pending && opts.remember))
      throw new CompanionError(400, 'invalid_json');
    const remember = forceDiscard ? false : opts.remember;
    const reason = !forceDiscard && opts.pending === true
      ? (interruptions.has(opts.reason) ? opts.reason : 'disconnected')
      : remember === false ? 'privacy' : 'user';
    return companion.stop(id, remember, reason, opts.feedback, opts.observations);
  }
  if (image) {
    let frame = body, observations;
    if (jsonImage) {
      let data;
      try { data = JSON.parse(body); } catch { throw new CompanionError(400, 'invalid_json'); }
      frame = decodeFrame(data?.imageBase64);
      observations = data.observations;
    } else if (request.headers['content-type'] !== 'image/jpeg' || !validJpeg(body))
      throw new CompanionError(415, 'invalid_image');
    const title = typeof request.headers['x-window-title'] === 'string'
      ? decodeURIComponent(request.headers['x-window-title']).slice(0, 80) : '';
    const numberHeader = key => {
      const value = request.headers[key];
      if (value === undefined) return undefined;
      if (typeof value !== 'string' || !/^\d+$/.test(value)) throw new CompanionError(400, 'invalid_metadata');
      return Number(value);
    };
    return companion.observe(id, frame, {
      observations, signal, title, sourceEpoch: numberHeader('x-source-epoch'), roundId: numberHeader('x-game-round'),
    });
  }
  let data;
  try { data = JSON.parse(body); } catch { throw new CompanionError(400, 'invalid_json'); }
  if (!data || typeof data !== 'object') throw new CompanionError(400, 'invalid_json');
  if (!id) return companion.start({ ...data, voice: !!voice && data.voice === true });
  if (action === 'voice') return companion.speech(id, data, voice, signal);
  const text = data.text;
  if (typeof text !== 'string' || !text.trim()) throw new CompanionError(400, 'invalid_text');
  const frame = data.imageBase64 === undefined ? undefined : decodeFrame(data.imageBase64);
  const historyJpeg = data.historyImageBase64 === undefined ? undefined : decodeFrame(data.historyImageBase64);
  if (historyJpeg && !frame) throw new CompanionError(415, 'invalid_image');
  const fromPreset = typeof data.fromPreset === 'boolean' ? data.fromPreset : undefined;
  const inputSource = typeof data.inputSource === 'string' ? data.inputSource
    : typeof data.source === 'string' ? data.source : undefined;
  return companion.chat(id, text, frame, { detail: data.detail === true, fromPreset, inputSource, feedback: data.feedback,
    observations: data.observations, historyJpeg, sourceEpoch: data.sourceEpoch, signal });
}
