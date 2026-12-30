import { deliveryReceipt } from '@zhaoyue-soul/shared/delivery-receipt';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { EventEmitter } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { localHint, roomHint, SOURCE_DESKTOP_PET, SOURCE_ROOM_VOICE } from '@zhaoyue-soul/shared/channel-hints';
import { stripVoiceControls } from '@zhaoyue-soul/shared/voice-text';
import { roomProbe } from '@zhaoyue-soul/core/voice';
import { desktopExpression } from './expression.mjs';
import {
  DEFAULT_DESKTOP_TERMINAL_HOSTS, localTimeZone, roomToolAllowed, deviceToolDenial,
  isDesktopTerminalTool, validRoomMatch,
} from '@zhaoyue-soul/core/sdk';
import { CompanionError } from './companion/grant-state.mjs';
import { companionRequest } from './companion/request.mjs';
import { companionAnswer } from './companion/sanitize.mjs';
import { VoiceError } from './voice.mjs';
import { serveReplyStream } from './reply-stream.mjs';

const requestPath = /^\/v1\/(room\/)?requests\/([^/?]+)(\/voice(?:\/stream)?)?$/i;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
// Durable namespace outside the public UUID receipt and audio replay APIs.
export const shared = id => typeof id === 'string' && id.startsWith('share:');
// Match the admitted owner's words only, never OCR, scene notes or past turns.
const noTools = /(?:不要|不用|别|禁止|无需|不许)\s*再?\s*(?:使用|调用|用)?\s*(?:任何\s*)?工具/u;
const noComputer = /(?:不要|不用|别|禁止|无需|不许)\s*再?\s*(?:(?:操作|动|控制)(?:我的)?电脑|(?:使用|调用|用)?\s*open[\s_-]*terminal)/iu;
const companionPath = /^\/v1\/companion\/(?:start|([0-9a-f-]{36})\/(heartbeat|observe|chat|stop|voice))$/i;
const limitedBody = 32_768;
const terminalPrefix = 'mcp__openterminal__';
// DSH stores its own context as user/message alongside the actual channel input.
const contextSources = new Set(['runtime-context', 'time-context', 'agent-instructions', 'skill-catalog', 'compact-checkpoint']);
// DSH adds model switch notices during prompt assembly. An actual inbox claim
// must still count as input, even if it carries the same source kind.
function modelSwitchNotice(message, requestId) {
  const source = message.source;
  return source?.kind === 'model-selection' && source.form === 'notice'
    && typeof source.summary === 'string' && !('rpcId' in source)
    && message.role === 'user' && typeof message.id === 'string' && message.id !== requestId
    && message.content?.length === 1 && message.content[0]?.type === 'text';
}

// A context-only step keeps a user boundary when owner-compaction prunes
// its snapshot. Only the recorded replacement can be ignored, never a claim.
function retiredSnapshot(session, event) {
  const { data, surfaceOp: op, sourceEventSeqs: sources, seq } = event;
  if (data.source?.kind !== 'owner-context-retired' || op?.op !== 'replace' ||
      op.startSeq !== op.endSeq || sources?.length !== 1 || sources[0] !== op.startSeq ||
      data.role !== 'user' || Object.keys(data.source).length !== 1 || data.content?.length !== 1 ||
      data.content[0]?.type !== 'text' || data.content[0].text !== '[运行状态更新]' ||
      session.eventAt?.(seq) !== event) return false;
  const old = session.eventAt(op.startSeq);
  const prune = session.eventAt(seq - 1);
  return old?.type === 'user/message' && old.data.source?.kind === 'runtime-context' &&
    (old.data.source.form === undefined || old.data.source.form === 'snapshot') &&
    prune?.type === 'compaction/prune' && prune.data.shadowedSeqs?.length === 1 && prune.data.shadowedSeqs[0] === op.startSeq;
}

export const terminalHost = DEFAULT_DESKTOP_TERMINAL_HOSTS[0];
export const SOURCE_ROOM_VOICE_KIND = SOURCE_ROOM_VOICE;
const toolLabels = {
  desktop_screenshot: '正在看主力机屏幕',
  desktop_action: '正在操作主力机桌面',
  browser_view: '正在查看主力机浏览器',
  browser_action: '正在操作主力机浏览器',
  exec_command: '正在主力机运行命令',
  exec_status: '正在查看主力机命令状态',
  file_op: '正在查看主力机文件',
};

const hash = (value) => createHash('sha256').update(value).digest('hex');
const matches = (message, id) => {
  const kind = message?.source?.kind;
  return (kind === SOURCE_DESKTOP_PET || kind === SOURCE_ROOM_VOICE_KIND || kind === 'user')
    && message.source.rpcId === id && message.id === id;
};
const terminal = (name) => name.startsWith(terminalPrefix);

function reservedParent(parent, session, id, after) {
  return parent?.reserved === id && parent.session === session && parent.id === after &&
    performance.now() < parent.until;
}

function checkedVoiceAuth(value) {
  if (!validRoomMatch(value)) return null;
  const { score, threshold, mode } = value;
  const proof = { verified: true, score, threshold, mode };
  if (value.after !== undefined) {
    if (mode !== 'follow' || typeof value.after !== 'string' || !uuid.test(value.after)) return null;
    proof.after = value.after;
  }
  return proof;
}

export class Bridge {
  constructor(path, ownerSession, resolveAgent, soul, enabled = () => true, beforeFollowup = null) {
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA busy_timeout = 3000;
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS request (
        id TEXT PRIMARY KEY, session TEXT NOT NULL, digest TEXT NOT NULL, body TEXT,
        status TEXT NOT NULL DEFAULT 'queued', admitted INTEGER NOT NULL DEFAULT 0,
        detail TEXT, created INTEGER NOT NULL, last_tool TEXT, channel TEXT NOT NULL DEFAULT 'desktop-pet'
      )`);
    const columns = this.db.prepare('PRAGMA table_info(request)').all();
    if (!columns.some(({ name }) => name === 'last_tool')) {
      this.db.exec('ALTER TABLE request ADD COLUMN last_tool TEXT');
    }
    if (!columns.some(({ name }) => name === 'channel')) {
      this.db.exec("ALTER TABLE request ADD COLUMN channel TEXT NOT NULL DEFAULT 'desktop-pet'");
    }
    if (!columns.some(({ name }) => name === 'voice_auth')) {
      this.db.exec('ALTER TABLE request ADD COLUMN voice_auth TEXT');
    }
    if (!columns.some(({ name }) => name === 'binding_id')) {
      this.db.exec('ALTER TABLE request ADD COLUMN binding_id INTEGER');
    }
    // Standalone clients can still supply a session ID. The gateway supplies
    // the active row, so pre-upgrade requests cannot assume a new binding.
    this.ownerBinding = options => {
      const row = ownerSession(options);
      if (typeof row === 'string') return { session: row, binding_id: null };
      if (row?.status === 'active' && Number.isSafeInteger(row.id)) {
        return { session: row.session_id, binding_id: row.id };
      }
    };
    this.resolveAgent = resolveAgent;
    this.soul = soul;
    this.enabled = enabled;
    this.beforeFollowup = beforeFollowup;
    this.lastActivityAt = this.db.prepare("SELECT MAX(created) AS time FROM request WHERE channel = 'desktop-pet'").get().time;
    this.launching = new Set();
    this.active = new Map();
    this.shares = new Map();
    this.claims = new Map();
    // At most one completed, ordinary room reply is eligible for a waiting
    // supplement. Never reconstruct this short-lived grant after a restart.
    this.followParent = null;
    this.roomEnabled = true;
    this.changes = new EventEmitter();
  }

  get(id) {
    return this.db.prepare('SELECT * FROM request WHERE id = ?').get(id);
  }

  currentBinding(row) {
    if (shared(row.id)) {
      const share = this.shares.get(row.id);
      if (!share || share.revoked) return false;
      try {
        if (!share.signal.aborted && !this.closed && this.enabled() && share.validate() &&
            this.matchesBinding(row)) return true;
      } catch { /* A lost grant cannot resume after a transient failure. */ }
      share.revoked = true;
      return false;
    }
    return this.matchesBinding(row);
  }

  matchesBinding(row) {
    const live = this.ownerBinding({ remember: false });
    return !!live && row.session === live.session && row.binding_id === live.binding_id;
  }

  maySupplement(id, session) {
    const parent = this.followParent;
    return !!parent && parent.id === id && parent.session === session && !parent.reserved &&
      performance.now() < parent.until && !this.active.has(session) && !this.claims.has(session) &&
      this.currentBinding(parent);
  }

  validRoomRow(row) {
    return this.roomEnabled && row?.channel === 'room' && uuid.test(row.id)
      && ['queued', 'waiting', 'tool'].includes(row.status) && row.created <= Date.now() && Date.now() - row.created < 900_000
      && typeof row.body === 'string' && hash(row.body) === row.digest
      && this.currentBinding(row);
  }

  isVerifiedRoomRequest(session, id, voiceAuth, claimedText, turn, forExecution = false) {
    if (this.closed || !this.roomEnabled) return false;
    if (turn !== undefined || forExecution) {
      const active = this.active.get(session);
      if (active?.channel !== 'room' || active.id !== id || active.turn !== turn ||
          active.mixed || (forExecution && !active.seen)) return false;
    }
    const auth = checkedVoiceAuth(voiceAuth);
    if (!auth || typeof id !== 'string' || !uuid.test(id)) return false;
    const row = this.get(id);
    return row?.session === String(session) && row.admitted === 1
      && row.voice_auth === JSON.stringify(auth)
      && this.validRoomRow(row)
      && (claimedText === undefined || claimedText === `${roomHint}\n${row.body}`);
  }

  verifiedMessage(session, id, message) {
    return message?.role === 'user' && message.source?.kind === SOURCE_ROOM_VOICE_KIND
      && message.id === id && message.source.rpcId === id && message.content?.length === 1
      && message.content[0]?.type === 'text' && typeof message.content[0].text === 'string'
      && this.isVerifiedRoomRequest(session, id, message.source.voiceAuth, message.content[0].text);
  }

  // The DSH session is shared with QQ. Only the exact admitted desktop message
  // in this turn may use its tool surface, including after an approval wait.
  isVerifiedDesktopRequest(session, id, text, turn, forExecution = false) {
    if (this.closed || !this.enabled() || typeof id !== 'string' || !id || !Number.isSafeInteger(turn)) return false;
    const active = this.active.get(session);
    if (active?.channel !== 'desktop-pet' || active.id !== id || active.turn !== turn ||
        active.mixed || (forExecution && !active.seen) || !this.currentBinding(active)) return false;
    const row = this.get(id);
    return row?.session === session && row.channel === 'desktop-pet' && row.admitted === 1 &&
      ['waiting','tool'].includes(row.status) && typeof row.body === 'string' &&
      active.body === row.body && hash(row.body) === row.digest && text === `${localHint}\n${row.body}`;
  }

  async sharedChat({ text, context, frame, signal, validate, v2 }) {
    signal.throwIfAborted();
    if (this.closed || !validate()) throw new CompanionError(410, 'companion_closed');
    const id = 'share:' + randomUUID();
    const done = Promise.withResolvers();
    this.shares.set(id, { context, frame, signal, validate, v2, finish: done.resolve });
    const cancel = () => this.cancelShare(id);
    signal.addEventListener('abort', cancel, { once: true });
    try {
      const [row, code, status] = await this.put(id, text);
      if (!row) throw new CompanionError(status, code);
      const answer = await done.promise;
      signal.throwIfAborted();
      if (!this.currentBinding(row)) throw new CompanionError(410, 'companion_closed');
      if (!answer) throw new CompanionError(502, 'companion_model_failed');
      return answer;
    } finally {
      signal.removeEventListener('abort', cancel);
      this.shares.delete(id);
    }
  }

  cancelShare(id) {
    const share = this.shares.get(id);
    if (!share) return;
    this.shares.delete(id);
    this.state(id, 'failed', '共享提问已取消。');
    share.finish();
    const agent = share.agent;
    if (!agent) return;
    const active = this.active.get(String(agent.id));
    // Never cancel another channel's turn or clear the owner's other inputs.
    try {
      if (active?.id === id && !active.mixed) agent.cancel?.({ kind: 'user' }, { keepInbox: true });
      else if (agent.inbox?.nextTurn?.some(message => matches(message, id))) agent.inbox.remove(id);
    } catch { /* A disposed agent can no longer accept cancellation. The receipt is already invalid. */ }
  }

  async put(id, text, channel = 'desktop-pet', voiceAuth = null) {
    const auth = channel === 'room' && checkedVoiceAuth(voiceAuth);
    if (channel === 'room' && (!auth || !this.roomEnabled || !uuid.test(id))) return [null, 'room_voice_unverified', 403];
    const row = this.get(id);
    if (row?.channel === 'room' && channel === 'room' && row.voice_auth !== '{}' && row.voice_auth !== JSON.stringify(auth)) {
      return [null, 'request_conflict', 409];
    }
    if (row) return row.channel === channel && row.digest === hash(text) ? [row] : [null, 'request_conflict', 409];
    if (channel === 'desktop-pet' && !this.enabled()) return [null, 'desktop_pet_disabled', 503];
    const binding = this.ownerBinding();
    if (!binding?.session) return [null, 'owner_session_unavailable', 503];
    if (auth?.after && !this.maySupplement(auth.after, binding.session)) return [null, 'supplement_expired', 409];
    this.db.prepare('INSERT INTO request (id, session, binding_id, digest, body, created, channel, voice_auth) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, binding.session, binding.binding_id, hash(text), text, Date.now(), channel, auth ? JSON.stringify(auth) : null);
    if (auth?.after) this.followParent.reserved = id;
    else this.followParent = null;
    if (channel === 'room') roomProbe('room_put', id);
    void this.launch(id);
    return [this.get(id)];
  }

  state(id, status, detail = null, startedTool = null) {
    if ((status === 'completed' || status === 'failed') && this.get(id)?.channel === 'room') {
      roomProbe(status === 'completed' ? 'room_complete' : 'room_failed', id);
    }
    const { changes } = this.db.prepare(`UPDATE request SET status = ?, detail = ?,
      last_tool = COALESCE(?, last_tool),
      voice_auth = CASE WHEN ? IN ('completed', 'failed') AND voice_auth IS NOT NULL THEN '{}' ELSE voice_auth END,
      body = CASE WHEN ? IN ('completed', 'failed') THEN NULL ELSE body END
      WHERE id = ? AND status NOT IN ('completed', 'failed')`).run(status, detail, startedTool, status, status, id);
    if (status === 'completed' || status === 'failed')
      this.shares.get(id)?.finish(status === 'completed' ? detail : undefined);
    this.changes.emit(id);
    return changes > 0;
  }

  async launch(id) {
    if (this.launching.has(id) || this.closed) return;
    this.launching.add(id);
    try {
      const row = this.get(id);
      if (!row || row.admitted || row.status !== 'queued') return;
      if (!this.currentBinding(row)) return this.state(id, 'failed', '主会话绑定已改变，请重新发送。');
      const room = row.channel === 'room';
      const auth = room && checkedVoiceAuth(JSON.parse(row.voice_auth));
      if (room && (!auth || !this.validRoomRow(row))) return this.state(id, 'failed', '房间语音未通过验证，请重新说一遍。');
      const { agent } = await this.resolveAgent(row.session);
      if (this.closed) return;
      if (String(agent?.id) !== row.session || !this.currentBinding(row)) return this.state(id, 'failed', '原来绑定的会话暂时不可用。');
      this.db.prepare('UPDATE request SET admitted = 1 WHERE id = ?').run(id);
      const kind = room ? SOURCE_ROOM_VOICE_KIND : SOURCE_DESKTOP_PET;
      const hint = room ? roomHint : localHint;
      const source = { kind, rpcId: id, clientTimeZone: localTimeZone() };
      if (room) source.voiceAuth = auth;
      await this.beforeFollowup?.(agent);
      if (this.closed) return;
      if (!this.currentBinding(row)) return this.state(id, 'failed', '主会话绑定已改变，请重新发送。');
      const message = {
        id, role: 'user', source,
        content: [{ type: 'text', text: `${hint}\n${row.body}` }],
      };
      if (room && !this.verifiedMessage(agent.id, id, message)) return this.state(id, 'failed', '房间语音验证已失效，请重新说一遍。');
      if (auth?.after && !reservedParent(this.followParent, row.session, id, auth.after)) {
        return this.state(id, 'failed', '这条补充的前一轮已经改变，请重新说一遍。');
      }
      if (shared(id)) this.shares.get(id).agent = agent;
      agent.followup(message);
    } catch {
      if (!this.closed) this.state(id, 'failed', '当前无法接收这条消息。');
    } finally {
      this.launching.delete(id);
    }
  }

  async recover() {
    const pending = this.db.prepare(`SELECT * FROM request WHERE status IN ('queued', 'waiting', 'tool')
      ORDER BY created, rowid`).all();
    // Room proofs belong to this process only. Invalidate the entire previous
    // batch before resolving any agent, which may itself resume a pending turn.
    for (const row of pending) {
      if (row.channel === 'room') this.state(row.id, 'failed', '房间语音服务已重启，请重新说一遍。');
      if (shared(row.id)) this.state(row.id, 'failed', '共享提问已失效，请重新发送。');
    }
    // The earlier host can have sent a request before it stopped. Never submit it again.
    for (const row of pending) {
      if (!row.admitted) continue;
      try {
        const { agent } = await this.resolveAgent(row.session);
        if (this.closed) return;
        if (agent?.inbox.nextTurn.some((m) => matches(m, row.id))) agent.inbox.remove(row.id);
      } catch {
        if (this.closed) return;
      }
      this.state(row.id, 'failed', '会话服务重启了，这条消息的回复未确认。');
    }
    for (const row of pending) if (!row.admitted && row.channel !== 'room' && !shared(row.id)) await this.launch(row.id);
  }

  claimed({ agent, message, turn }) {
    if (contextSources.has(message?.source?.kind)) return;
    const key = String(agent.id);
    const parent = this.followParent;
    if (parent?.session === key) this.followParent = null;
    const prior = this.claims.get(key);
    const mixed = !!prior && prior.turn === turn;
    const current = this.active.get(key);
    const room = message?.source?.kind === SOURCE_ROOM_VOICE_KIND;
    this.claims.set(key, { turn, room: room || (mixed && prior.room), mixed });
    if (mixed && current?.turn === turn) {
      current.mixed = true;
      this.resetDraft(current);
    }
    const id = message?.source?.rpcId;
    if (!id || !matches(message, id)) return;
    const row = this.get(id);
    if (row?.session !== key || !row.admitted || row.status !== 'queued') return;
    if (!this.currentBinding(row) || (shared(id) && this.shares.get(id).agent !== agent) ||
        (row.channel === 'room') !== room || (room && !this.verifiedMessage(key, id, message)) ||
        (!room && (message.source.kind !== SOURCE_DESKTOP_PET || message.role !== 'user' ||
          message.content?.length !== 1 || message.content[0]?.type !== 'text' ||
          typeof row.body !== 'string' || hash(row.body) !== row.digest || message.content[0].text !== `${localHint}\n${row.body}`))) {
      this.state(id, 'failed', '消息来源或语音验证不匹配。');
      return;
    }
    if (mixed) {
      this.state(id, 'failed', '有其他输入插进了这一轮，请重新发一条。');
      return;
    }
    if (room && message.source.voiceAuth.after && !reservedParent(parent, key, id, message.source.voiceAuth.after)) {
      this.state(id, 'failed', '这条补充的前一轮已经改变，请重新说一遍。');
      return;
    }
    if (room) roomProbe('room_claim', id);
    const active = {
      id, turn, agent, session: key, binding_id: row.binding_id, channel: row.channel || 'desktop-pet', body: row.body,
      proof: room ? message.source.voiceAuth : null,
      tools: new Map(), answer: '', mixed: false, seen: false, draft: '', attempt: null,
    };
    this.active.set(row.session, active);
    this.state(id, 'waiting');
    if (row.body !== null) {
      if (active.channel === 'room') {
        if (this.soul.beginRoomVoiceTurn?.(row.session, row.body, id) === false) {
          this.active.delete(key);
          this.state(id, 'failed', '房间语音未获得本轮身份。');
          return;
        }
        active.waitForReceipt = this.soul.roomReminderTurn?.(row.session, id, row.body) === true;
      }
      else if (shared(id)) {
        active.waitForReceipt = true;
        this.soul.beginDesktopPetTurn?.(key, row.body, id, signal => {
          const share = this.shares.get(id);
          if (signal && signal === share?.acpSignal && !signal.aborted && !active.mixed &&
              this.active.get(key) === active && this.currentBinding(active)) return share.context;
        });
      } else this.soul.beginDesktopPetTurn?.(row.session, row.body, id);
    }
  }

  discarded({ agent, message }) {
    const id = message?.source?.rpcId;
    if (!id || !matches(message, id)) return;
    const row = this.get(id);
    if (row?.session === String(agent.id)) this.state(id, 'failed', '这条排队消息已被取消。');
  }

  resetDraft(active) {
    active.attempt?.controller.abort();
    active.attempt = null;
    active.draft = '';
    this.changes.emit(active.id);
  }

  frame({ agent, frame }) {
    const active = this.active.get(String(agent.id));
    if (!active?.seen || active.mixed || active.waitForReceipt) return;
    if (!this.currentBinding(active)) {
      active.mixed = true;
      this.resetDraft(active);
      return;
    }
    if (frame.type === 'start') {
      if (frame.turn !== active.turn) return;
      if (active.channel === 'room') roomProbe('room_attempt', active.id);
      this.resetDraft(active);
      active.attempt = { id: frame.attemptId, controller: new AbortController() };
      return;
    }
    if (frame.attemptId !== active.attempt?.id) return;
    if (frame.type === 'end') {
      if (frame.outcome.eventType !== 'assistant/message') this.resetDraft(active);
      return;
    }
    const chunk = frame.chunk;
    if (chunk.type === 'tool-call-delta' || (chunk.type === 'block-start' && chunk.blockType === 'tool-call')) {
      this.resetDraft(active);
    } else if (chunk.type === 'text-delta' && active.draft.length < 32768) {
      if (active.channel === 'room' && !active.draft && chunk.text) roomProbe('room_text', active.id);
      active.draft += chunk.text.slice(0, 32768 - active.draft.length);
      this.changes.emit(active.id);
    }
  }

  event(session, event) {
    const sessionId = String(session.id);
    if (event.type === 'turn/end' && this.claims.get(sessionId)?.turn === event.data?.turn) this.claims.delete(sessionId);
    const active = this.active.get(sessionId);
    if (!active) return;
    const data = event.data;
    if (active.channel === 'room' && event.type === 'step/start' && data?.turn === active.turn) {
      roomProbe('room_step', active.id);
    }
    if (event.type === 'user/message') {
      if (matches(data, active.id) && (active.channel === 'room'
        ? this.verifiedMessage(sessionId, active.id, data)
        : data.source.kind === SOURCE_DESKTOP_PET && data.content?.length === 1 &&
          data.content[0]?.type === 'text' && data.content[0].text === `${localHint}\n${active.body}`)) active.seen = true;
      else if (!contextSources.has(data.source?.kind) && !modelSwitchNotice(data, active.id) && !retiredSnapshot(session, event) && !deliveryReceipt(session, event)) {
        active.mixed = true;
        this.resetDraft(active);
      }
      return;
    }
    if (data?.turn !== active.turn) return;
    if (event.type === 'assistant/message' && data.interrupted) {
      this.resetDraft(active);
      if (shared(active.id)) active.answer = '';
    }
    if (event.type === 'assistant/message' && !data.interrupted) {
      const blocks = data.message?.content ?? [];
      const answer = blocks.filter((block) => block.type === 'text').map((block) => block.text).join('').trim();
      const tools = blocks.some((block) => block.type === 'tool-call');
      if (tools || !answer.startsWith(active.draft.trimStart())) {
        this.resetDraft(active);
      }
      if (shared(active.id)) active.answer = tools ? '' : answer;
      else if (answer || !tools) active.answer = answer;
    }
    if (event.type !== 'turn/end') return;
    const share = this.shares.get(active.id);
    const displayed = share && companionAnswer(active.answer, share.v2).answer;
    if (!this.currentBinding(active) || (share && !displayed)) active.mixed = true;
    if (active.channel === 'room' && !this.isVerifiedRoomRequest(sessionId, active.id, active.proof)) active.mixed = true;
    if (active.channel === 'room' && data.reason?.kind === 'completed' && active.seen && !active.mixed) {
      active.answer = this.soul.roomReminderReply?.(sessionId, active.id, active.body, active.answer) ?? active.answer;
    }
    this.active.delete(sessionId);
    this.clearTurn(sessionId, active);
    if (data.reason?.kind === 'completed' && active.seen && !active.mixed) {
      if (active.channel === 'room' && !active.waitForReceipt && !this.get(active.id).last_tool) {
        this.followParent = { id: active.id, session: sessionId, binding_id: active.binding_id, until: performance.now() + 20000 };
      }
      if (!this.state(active.id, 'completed', active.answer)) return;
      if (active.body) {
        try {
          const answer = displayed ?? stripVoiceControls(active.answer);
          this.soul.confirmLocalReply?.(sessionId, answer, active.turn);
          if (active.channel === 'room') this.soul.recordRoomVoiceTurn?.(active.id, active.body, answer);
          else this.soul.recordDesktopPetTurn?.(active.id, active.body, answer);
        } catch { /* The receipt is already complete. */ }
      }
      return;
    }
    this.resetDraft(active);
    this.state(active.id, 'failed', active.mixed ? '有其他输入插进了这一轮，请重新发一条。' : '这一轮没有正常结束。');
  }

  denial(exec) {
    const session = String(exec.agent?.id ?? exec.sessionId);
    const active = this.active.get(session);
    const claim = this.claims.get(session);
    if (!active && !claim?.room) return;
    if (!active || active.agent !== exec.agent || active.mixed || claim?.mixed || !active.seen || active.turn !== claim?.turn ||
        exec.signal?.aborted || exec.parent || this.closed || !this.currentBinding(active))
      return '本轮请求或主会话绑定已失效。';
    if (active.channel === 'desktop-pet' && !this.isVerifiedDesktopRequest(session, active.id,
        localHint + '\n' + active.body, active.turn, true)) return '桌宠本轮请求已失效。';
    if (active.channel === 'desktop-pet' && (noTools.test(active.body) ||
        (isDesktopTerminalTool(exec.name) && noComputer.test(active.body))))
      return '主人本轮明确要求不执行此操作，请只用文字说明。';
    if (active.channel === 'room' && (!roomToolAllowed(exec.name, this.extensions, { agent: exec.agent, config: this.getConfig?.() })
        || (active.proof?.after && exec.name.startsWith('schedule_'))
        || !this.isVerifiedRoomRequest(session, active.id, active.proof, undefined, active.turn, true))) {
      return '房间语音本轮不能使用这个工具。';
    }
    return deviceToolDenial(exec, {
      channel: active.channel,
      extension: this.extensions?.ownerTool?.(exec.name),
      screenGrant: host => this.extensions?.bridge('desktop-pet')?.screenGrant?.(session, active.binding_id, host),
      hosts: this.trustedHosts?.() ?? DEFAULT_DESKTOP_TERMINAL_HOSTS,
    });
  }

  async guard(exec, next) {
    const reason = this.denial(exec);
    return reason ? { kind: 'deny', reason } : next();
  }

  async execute(exec, next) {
    const reason = this.denial(exec);
    if (reason) return { isError: true, error: { message: reason }, content: [{ type: 'text', text: reason }] };
    const sessionId = String(exec.agent?.id);
    const active = this.active.get(sessionId);
    if (!active) return next();
    if (shared(active.id) && (active.mixed || !active.seen || !this.currentBinding(active)))
      return { isError: true, content: [{ type: 'text', text: '共享提问已失效。' }] };
    if (active.channel === 'room' && exec.name?.startsWith('schedule_')) {
      active.waitForReceipt = true;
      this.resetDraft(active);
    }
    const label = terminal(exec.name) ? toolLabels[exec.name.slice(terminalPrefix.length)] ?? '正在查看主力机' : '正在调用工具';
    active.tools.set(exec.callId, label);
    this.state(active.id, 'tool', label, exec.name);
    try {
      return await next();
    } finally {
      active.tools.delete(exec.callId);
      if (this.active.get(sessionId) === active) {
        const remaining = Array.from(active.tools.values()).at(-1);
        this.state(active.id, remaining ? 'tool' : 'waiting', remaining);
      }
    }
  }

  clearTurn(sessionId, active) {
    if (active.channel === 'room') this.soul.clearRoomVoiceTurn?.(sessionId);
    else this.soul.clearDesktopPetTurn?.(sessionId);
  }

  dispose(sessionId) {
    if (this.followParent?.session === sessionId) this.followParent = null;
    this.claims.delete(sessionId);
    const active = this.active.get(sessionId);
    for (const [id, share] of this.shares) {
      if (id !== active?.id && String(share.agent?.id) === sessionId) this.state(id, 'failed', '会话已关闭，这一轮未完成。');
    }
    if (!active) return;
    this.resetDraft(active);
    this.active.delete(sessionId);
    this.clearTurn(sessionId, active);
    this.state(active.id, 'failed', '会话已关闭，这一轮未完成。');
  }

  close() {
    this.closed = true;
    for (const id of this.shares.keys()) this.cancelShare(id);
    this.claims.clear();
    for (const [sessionId, active] of this.active) {
      this.resetDraft(active);
      this.clearTurn(sessionId, active);
    }
    this.active.clear();
    this.db.close();
  }
}

function respond(response, status, data) {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  response.end(JSON.stringify(data));
}

function receipt(response, row, includeLastTool = false, canSupplement) {
  const { status, detail } = row;
  const body = { status };
  if (canSupplement !== undefined) body.canSupplement = canSupplement;
  if (status === 'tool') body.tool = detail;
  if (status === 'completed') {
    body.answer = detail;
    if (row.channel === 'desktop-pet') body.expression = desktopExpression(detail);
  }
  if (status === 'failed') body.error = detail;
  if (includeLastTool && row.last_tool) body.lastTool = row.last_tool;
  respond(response, status === 'completed' || status === 'failed' ? 200 : 202, body);
}

function audioResponse(response, bytes) {
  response.writeHead(200, {
    'Content-Type': 'audio/mpeg', 'Content-Length': bytes.length, 'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  response.end(bytes);
}

async function serveVoice(bridge, voice, operation, channel, id, request, response) {
  const method = operation === 'transcription' ? 'POST' : 'GET';
  if (request.method !== method) throw new VoiceError(405, 'method_not_allowed', '这个语音接口不支持该请求方式。');
  if (operation === 'reply' && !id) throw new VoiceError(400, 'invalid_request_id', '请求编号格式无效。');
  if (!voice) throw new VoiceError(503, 'voice_unavailable', '语音服务暂未就绪。');
  if (channel === 'desktop-pet') bridge.lastActivityAt = Date.now();
  if (operation === 'transcription') return respond(response, 200, { text: await voice.transcribe(request, channel) });
  const audio = operation === 'preview' ? await voice.preview() : await voice.reply(id, channel);
  audioResponse(response, audio);
}

async function readText(request) {
  const chunks = [];
  let size = 0;
  // Drain at most the configured payload, including when no Content-Length was supplied.
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limitedBody) return [null, 413];
    chunks.push(chunk);
  }
  try {
    const parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
    if (typeof parsed?.text === 'string' && parsed.text.trim() && !parsed.text.includes('\u0000')) return [parsed];
  } catch { /* Invalid JSON or invalid UTF-8. */ }
  return [null, 400];
}

export function serverFor(bridge, token, voice, companion, roomToken = null) {
  const authorized = Buffer.from(hash(`Bearer ${token}`));
  // A desktop credential never authenticates a room utterance.
  const roomKey = roomToken && roomToken !== token ? Buffer.from(hash(`Bearer ${roomToken}`)) : null;
  return createServer({ requestTimeout: 15_000, headersTimeout: 5_000, connectionsCheckingInterval: 1_000 }, async (request, response) => {
    const [path, query] = request.url.split('?', 2);
    const match = requestPath.exec(path);
    const roomTranscription = request.url === '/v1/room/voice/transcriptions';
    const channel = match?.[1] || roomTranscription || path === '/v1/room/health' ? 'room' : 'desktop-pet';
    const id = match && uuid.test(match[2]) ? match[2].toLowerCase() : null;
    const ptt = /^\/v1\/voice\/ptt\/(start|ping|stop|cancel)$/.exec(request.url);
    const audio = /^\/v1\/voice\/audio\/(capture|play|ping|stop|cancel)$/.exec(request.url);
    let operation = audio ? 'audio' : ptt ? 'ptt' : null;
    if (match?.[3] === '/voice/stream') operation = 'stream';
    else if (match?.[3]) operation = 'reply';
    else if (roomTranscription || request.url === '/v1/voice/transcriptions') operation = 'transcription';
    else if (request.url === '/v1/voice/preview') operation = 'preview';
    try {
      const expected = channel === 'room' ? roomKey : authorized;
      if (!expected || !timingSafeEqual(expected, Buffer.from(hash(request.headers.authorization ?? '')))) {
        return respond(response, 401, operation ? { code: 'unauthorized', error: '鉴权失败，请检查连接配置。' } : { code: 'unauthorized' });
      }
      if (path === '/v1/health' || path === '/v1/room/health') {
        if (request.method !== 'GET') return respond(response, 405, {code: 'method_not_allowed'});
        if (!bridge.health) return respond(response, 503, {code: 'not_ready'});
        return respond(response, 200, await bridge.health());
      }
      if (audio) {
        if (!companion?.roomPtt) throw new VoiceError(503, 'audio_unavailable', '房间语音协调暂不可用。');
        const result = await companion.roomPtt.audio(audio[1], request, bridge);
        if (!response.destroyed) respond(response, 200, result);
        return;
      }
      if (ptt) {
        if (!companion?.roomPtt) throw new VoiceError(503, 'ptt_unavailable', '房间麦克风暂不可用。');
        const result = await companion.roomPtt.handle(ptt[1], request, response, bridge, voice);
        if (!response.destroyed) respond(response, 200, result);
        return;
      }
      const share = companionPath.exec(request.url);
      if (share) {
        const enabled = bridge.enabled();
        const speech = share[2] === 'voice';
        const client = speech || share[2] === 'chat' || share[2] === 'observe' ? new AbortController() : null;
        if (client) response.once('close', () => client.abort());
        const result = await companionRequest(enabled || share[2] === 'stop' ? companion : null,
          request, share, { forceDiscard: !enabled, voice, signal: client?.signal });
        if (!speech) return respond(response, 200, result);
        if (response.destroyed) return;
        if (!bridge.enabled()) return respond(response, 409, { code: 'companion_voice_cancelled' });
        response.writeHead(200, {
          'Content-Type': 'audio/pcm', 'Content-Length': result.length, 'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        });
        return response.end(result);
      }
      if (operation === 'stream') {
        if (request.method !== 'GET') return respond(response, 405, {code: 'method_not_allowed'});
        if (!id) return respond(response, 400, {code: 'invalid_request_id'});
        return await serveReplyStream(bridge, voice, channel, id, new URLSearchParams(query).get('audio') !== '0', response);
      }
      if (operation) return await serveVoice(bridge, voice, operation, channel, id, request, response);
      if (!id) return respond(response, 404, { code: 'not_found' });
      if (channel === 'desktop-pet' && (request.method === 'GET' || request.method === 'PUT')) bridge.lastActivityAt = Date.now();
      if (request.method === 'GET') {
        const row = bridge.get(id);
        if (row?.channel !== channel) return respond(response, 404, { code: 'unknown_request' });
        const checkParent = channel === 'room' && new URLSearchParams(query).get('supplement') === '1';
        return receipt(response, row, true, checkParent ? bridge.maySupplement(id, row.session) : undefined);
      }
      if (request.method !== 'PUT') return respond(response, 405, { code: 'method_not_allowed' });
      if (Number(request.headers['content-length']) > limitedBody) {
        return respond(response, 413, { code: 'request_too_large' });
      }
      const [body, bad] = await readText(request);
      if (bad) return respond(response, bad, { code: bad === 413 ? 'request_too_large' : 'invalid_text' });
      const [row, error, errorStatus] = await bridge.put(id, body.text, channel, channel === 'room' ? body.voiceAuth : null);
      return row ? receipt(response, row) : respond(response, errorStatus, { code: error });
    } catch (error) {
      if (response.headersSent || response.destroyed) return;
      if (error instanceof VoiceError || error instanceof CompanionError) return respond(response, error.status, { code: error.code, error: error.message });
      if (operation) return respond(response, 500, { code: 'voice_error', error: '语音请求未能完成，请稍后再试。' });
      respond(response, 500, { code: 'bridge_error' });
    }
  });
}

// A failed bind should not silently disable the bridge for the lifetime of DSH.
export function listenWithRetry(server, {
  host = '127.0.0.1', port = 17743, report = code => console.error(`[desktop-pet] listener error: ${code}`),
} = {}) {
  if (!['127.0.0.1', 'localhost'].includes(host)) throw new Error('Desktop bridge requires a loopback host');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid desktop bridge port');
  let attempt = 0, timer, retryAt = null, lastError = null, stopped = false;
  const retry = error => {
    if (stopped || timer || server.listening) return;
    lastError = error.code ?? error.name;
    const delay = Math.min(30_000, 1000 * 2 ** Math.min(5, attempt++));
    retryAt = Date.now() + delay;
    report(lastError);
    timer = setTimeout(start, delay);
    timer.unref();
  };
  function start() {
    timer = null;
    retryAt = null;
    if (stopped || server.listening) return;
    // Always bind the literal address, even if the user specified localhost.
    try { server.listen(port, '127.0.0.1'); } catch (error) { retry(error); }
  }
  server.on('error', retry);
  server.on('listening', () => {
    clearTimeout(timer);
    timer = null;
    attempt = 0;
    retryAt = lastError = null;
    if (stopped) server.close();
  });
  start();
  return {
    status: () => ({ listening: server.listening, lastError, retryAt }),
    stop() {
      stopped = true;
      clearTimeout(timer);
      retryAt = null;
      server.close();
    },
  };
}
