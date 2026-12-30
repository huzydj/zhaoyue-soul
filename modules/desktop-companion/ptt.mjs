import { createConnection } from 'node:net';
import { VoiceError } from './voice.mjs';

const unavailable = () => new VoiceError(503, 'ptt_unavailable', '房间麦克风暂不可用，请稍后重试。');
const expired = () => new VoiceError(409, 'ptt_expired', '共享或录音已结束，请重新按键。');
const busy = () => new VoiceError(409, 'ptt_busy', '房间语音正在使用，请稍后再试。');
const maxPcm = 32 * 16_000 * 2; // includes microphone pre-roll
const maxEncoded = Math.ceil(maxPcm / 3) * 4;

async function audioId(request, family) {
  if (request.method !== 'POST') throw new VoiceError(405, 'method_not_allowed', '请使用 POST 请求。');
  if (request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json')
    throw new VoiceError(415, 'unsupported_media_type', '请使用 JSON 请求。');
  const large = () => new VoiceError(413, 'request_too_large', '音频请求过大。');
  if (Number(request.headers['content-length']) > 256) throw large();
  const chunks = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > 256) throw large();
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (typeof value?.id === 'string' && /^[a-f0-9]{32}$/.test(value.id) && Object.keys(value).length === 1)
      return value.id;
  } catch { /* malformed JSON */ }
  throw new VoiceError(400, 'invalid_' + family + '_id', '音频编号格式无效。');
}

// One command per connection. Limit total time and bytes, including fragmented replies.
async function command(path, op, id, signal) {
  const localAudio = op.startsWith('audio_');
  const timeout = AbortSignal.timeout(op === 'stop' ? 2000 : 1000);
  const socket = createConnection({ path, signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
  try {
    socket.write(JSON.stringify({ op, id }) + '\n');
    const chunks = [];
    let size = 0;
    for await (const chunk of socket) {
      size += chunk.length;
      if (size > (op === 'stop' ? maxEncoded + 512 : 1024)) throw unavailable();
      chunks.push(chunk);
      const newline = chunk.indexOf(10);
      if (newline < 0) continue;
      if (newline !== chunk.length - 1) throw unavailable();
      const reply = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (reply?.ok === false) {
        const status = [400, 409, 410, 413, 422, 429, 503].includes(reply.status) ? reply.status : 503;
        const message = typeof reply.error === 'string' && /^[\p{Script=Han}，。！？、（）\s]{1,96}$/u.test(reply.error)
          ? reply.error : (status === 409 ? busy() : unavailable()).message;
        const code = status === 409 ? 'busy' : 'unavailable';
        throw new VoiceError(status, (localAudio ? 'audio_' : 'ptt_') + code, message);
      }
      if (reply?.ok !== true) throw unavailable();
      if (localAudio) return { ok: true, coordinated: true };
      if (op !== 'stop') return;
      if (typeof reply.pcm !== 'string' || reply.pcm.length > maxEncoded) throw unavailable();
      const pcm = Buffer.from(reply.pcm, 'base64');
      if (pcm.length > maxPcm || pcm.length % 2 || pcm.toString('base64') !== reply.pcm) throw unavailable();
      return pcm;
    }
    throw unavailable();
  } catch (error) {
    // A desktop-only installation has no room listener to pause. An existing
    // listener timing out or rejecting the claim must never look like success.
    if (localAudio && (error.code === 'ENOENT' || error.code === 'ECONNREFUSED'))
      return { ok: true, coordinated: false };
    if (localAudio && !(error instanceof VoiceError && error.code.startsWith('audio_')))
      throw new VoiceError(503, 'audio_unavailable', '房间语音协调暂不可用。');
    throw error instanceof VoiceError ? error : unavailable();
  } finally {
    socket.destroy();
  }
}

export class RoomPtt {
  constructor(path = `${process.env.XDG_RUNTIME_DIR || '/run/user/' + process.getuid()}/zhaoyue-ptt.sock`) {
    this.path = path;
  }

  share(companion, grant) {
    // Sharing authorizes the optional room-array PTT, without muting wake.
    this.lease = { companion, grant };
  }

  live(lease) {
    return lease && lease === this.lease && lease.companion.current === lease.grant &&
      Date.now() < Math.min(lease.grant.leaseUntil, lease.grant.expiresAt);
  }

  release(grant) {
    const lease = this.lease;
    if (!lease || lease.grant !== grant) return;
    this.lease = null;
    if (this.recording) this.finish(this.recording, true);
  }

  // Desktop-local microphones and actual speaker playback are independent of
  // screen sharing. Only the room process arbitrates these leases. No audio
  // leaves the client here, and an HTTP stream ending cannot stop playback.
  async audio(op, request, bridge) {
    const id = await audioId(request, 'audio');
    if (op !== 'stop' && op !== 'cancel') {
      if (!bridge.enabled() || bridge.closed)
        throw new VoiceError(503, 'desktop_pet_disabled', '桌宠接入已关闭。');
      if (!bridge.ownerBinding({ remember: false })?.session)
        throw new VoiceError(503, 'owner_session_unavailable', '主人主会话未就绪。');
      bridge.lastActivityAt = Date.now();
    }
    return command(this.path, 'audio_' + op, id);
  }

  finish(recording, cancel) {
    if (recording !== this.recording) return;
    this.recording = null;
    clearTimeout(recording.timer);
    recording.abort.abort();
    if (cancel) void command(this.path, 'cancel', recording.id).catch(() => {});
  }

  check(lease, bridge) {
    if (!bridge.enabled() || bridge.closed) throw new VoiceError(503, 'desktop_pet_disabled', '桌宠接入已关闭。');
    if (!this.live(lease) || !lease.companion.canRemember(lease.grant.identity) ||
        lease.grant.userState.titleSensitive || lease.grant.pausedReason) throw expired();
  }

  async handle(op, request, response, bridge, voice) {
    const id = await audioId(request, 'ptt');
    bridge.lastActivityAt = Date.now();
    let recording = this.recording;
    if (op === 'cancel') {
      if (recording?.id === id) this.finish(recording, false);
      await command(this.path, 'cancel', id);
      return { ok: true };
    }
    if (!voice) throw unavailable();
    const lease = this.lease;
    this.check(lease, bridge);
    if (op === 'start') {
      if (recording) throw busy();
      voice.checkPtt();
      recording = this.recording = { id, view: lease.grant.view, abort: new AbortController() };
    } else if (recording?.id !== id || recording.stopping) throw expired();
    if (op === 'stop') {
      recording.stopping = true;
      clearTimeout(recording.timer);
    }
    const signal = recording.abort.signal;
    const valid = () => {
      this.check(lease, bridge);
      if (signal.aborted || lease.grant.view !== recording.view || response.destroyed) throw expired();
    };
    const dropped = () => {
      if (!response.writableFinished && !(op === 'ping' && recording.stopping)) this.finish(recording, true);
    };
    response.once('close', dropped);
    try {
      valid();
      const pcm = await command(this.path, op, id, signal);
      valid();
      if (op === 'stop') {
        const text = await voice.transcribePtt(pcm, AbortSignal.any([signal, AbortSignal.timeout(20_000)]));
        valid();
        this.finish(recording, false);
        return { ok: true, text };
      }
      if (!recording.stopping) {
        clearTimeout(recording.timer);
        recording.timer = setTimeout(() => this.finish(recording, true), 3000);
        recording.timer.unref();
      }
      return { ok: true };
    } catch (error) {
      if (!(op === 'ping' && recording.stopping))
        this.finish(recording, !(op === 'start' && error.code === 'ptt_busy'));
      throw error;
    }
  }
}
