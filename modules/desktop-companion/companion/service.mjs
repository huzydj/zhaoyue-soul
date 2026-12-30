import { randomUUID } from 'node:crypto';
import { measureCompanionRequest } from '@zhaoyue-soul/core/sdk';
import { desktopExpression } from '../expression.mjs';
import { applyFeedback, deliverHeartbeat, processObservation } from './delivery.mjs';
import {
  CompanionError, cancelTurn, checkSource, clearObservationBackoff, clearSpeech, createGrant,
  discard, grantState, interruptions, releaseGrant, renewLease, speechAllowed, waitWithSignal,
} from './grant-state.mjs';
import { isPresetPrompt } from './presets.mjs';
import { finishShare } from './recap.mjs';
import { bounded, companionAnswer } from './sanitize.mjs';
import { recordExchange, updateObservations } from './timeline.mjs';
import { askOwner, buildPrompts, observationPrompt, presetPrompt } from './vision.mjs';

export { CompanionError, waitWithSignal } from './grant-state.mjs';
export { companionRequest } from './request.mjs';
export { companionAnswer, scrubSensitive } from './sanitize.mjs';

// Each stage has its own deadline. Closing the grant still takes precedence.
async function openingStep(opening, run, timeoutMessage) {
  const signal = AbortSignal.any([opening, AbortSignal.timeout(10_000)]);
  try { return await waitWithSignal(run(signal), signal); }
  catch (error) {
    opening.throwIfAborted();
    if (signal.aborted) throw new CompanionError(504, 'share_timeout', timeoutMessage);
    throw error;
  }
}

export class Companion {
  current = null;
  stopping = null;

  constructor({ context, persist, pending, prepare, infer, mainChat, canRemember = () => true, roomPtt, voiceConfig }) {
    Object.assign(this, { context, persist, pending, prepare, infer, mainChat, canRemember, roomPtt, voiceConfig });
  }

  async start(options) {
    if (this.current || this.stopping) throw new CompanionError(409, 'companion_busy');
    if (typeof this.infer !== 'function') throw new CompanionError(503, 'vision_unavailable');
    const grant = createGrant(options, this.stop.bind(this));
    this.current = grant;
    const { id } = grant;
    const opening = new AbortController();
    grant.controllers.set('opening', opening);
    try {
      grant.identity = await openingStep(opening.signal, () => this.context(grant.goal), '读取共享上下文超时，请稍后重试。');
      this.get(id);
      grant.seed = grant.identity?.seed;
      if (!grant.seed || !this.canRemember(grant.identity)) throw new CompanionError(503, 'owner_session_unavailable');
      if (this.prepare) {
        grant.route = await openingStep(opening.signal, signal => this.prepare(signal), '共享模型预检超时，请稍后重试。');
        this.get(id);
        if (!this.canRemember(grant.identity)) throw new CompanionError(503, 'owner_session_unavailable');
      }
      grant.prompts = buildPrompts(grant, this.voiceConfig);
      this.heartbeat(id);
      this.roomPtt?.share(this, grant);
      return {
        id, state: this.stateOf(grant), ...grant.route?.info,
        ...(grant.local ? { localObservation: true, pendingDays: 7 } : {}),
        ...(grant.v2 ? { deliveryVersion: 2 } : {}),
        ...(grant.displayAck ? { displayAck: true } : {}),
        ...(grant.voice ? { voice: true } : {}),
      };
    } catch (error) {
      if (this.current === grant) await this.stop(id, false, 'init_failed');
      throw error;
    } finally {
      grant.controllers.delete('opening');
    }
  }

  get(id) {
    if (this.current?.id !== id) throw new CompanionError(410, 'companion_closed');
    return this.current;
  }

  stateOf(grant) {
    return grantState(grant);
  }

  heartbeat(id, signals = {}) {
    const grant = this.get(id);
    checkSource(grant, signals?.sourceEpoch);
    renewLease(grant, this.stop.bind(this));
    return deliverHeartbeat(grant, signals);
  }

  async #turn(grant, {
    sessionId, tag, text, jpeg, userText, fromPreset, inputSource, historyJpeg, clientSignal, manual, timeoutMs, visual,
  }) {
    const { sourceEpoch, view } = grant;
    if (grant.discard) throw new CompanionError(410, 'companion_closed');
    const abortTag = tag === 'OBS' ? 'observe' : tag === 'SUMMARY' ? 'summary' : 'chat';
    const controller = new AbortController();
    const signal = clientSignal ? AbortSignal.any([controller.signal, clientSignal]) : controller.signal;
    grant.controllers.set(abortTag, controller);
    const deadline = Date.now() + timeoutMs;
    const limit = setTimeout(() => {
      cancelTurn(grant, abortTag, new CompanionError(504, 'companion_timeout'));
    }, timeoutMs);
    try {
      // stop() publishes the stopping grant after starting its async task.
      if (tag === 'SUMMARY') await Promise.resolve();
      const validate = () => !grant.discard && !signal.aborted && grant.sourceEpoch === sourceEpoch &&
        grant.view === view && this.canRemember(grant.identity) &&
        (tag === 'SUMMARY' ? this.stopping?.grant === grant : this.current === grant) &&
        (!manual || Date.now() < Math.min(deadline, grant.expiresAt, grant.leaseUntil)) &&
        (!jpeg || (!grant.userState.titleSensitive && grant.pausedReason !== 'sensitive')) &&
        (tag !== 'OBS' || (!grant.chatBusy && this.stateOf(grant) !== 'paused'));
      if (!validate()) throw new CompanionError(409, 'companion_busy');
      if (manual) {
        return await askOwner(grant, userText, { kind: tag, jpeg, historyJpeg, signal, visual }, validate, this);
      }
      const { chatSystem, observeSystem, summarySystem } = grant.prompts;
      let system = tag === 'OBS' ? observeSystem : tag === 'SUMMARY' ? summarySystem : chatSystem;
      let contextText = '';
      if (grant.local && tag !== 'SUMMARY') {
        const fresh = await waitWithSignal(this.context(grant.goal, userText ?? grant.exchanges.at(-1)?.user.text), signal);
        if (!fresh?.seed || !validate() || !this.canRemember(fresh) ||
            ['ownerId', 'bindingId', 'channelId', 'sessionId'].some(key => fresh[key] !== grant.identity[key]))
          throw new CompanionError(409, 'companion_busy');
        // Stable system/tool prefix. Dynamic evidence is attached only to this turn.
        const fixed = fresh.stableSeed || fresh.seed;
        system = [fixed, tag !== 'OBS' && fresh.privateChatStyle, system].filter(Boolean).join('\n\n');
        if (fresh.stableSeed && fresh.seed.startsWith(fixed)) contextText = fresh.seed.slice(fixed.length).trim() + '\n';
      }
      const answer = await waitWithSignal(this.infer({
        sessionId, kind: tag, system,
        text: contextText + (tag === 'DETAIL' ? '请仔细查看本帧，具体解释相关细节。\n' : '') + text,
        userText: tag === 'CHAT' || tag === 'DETAIL' ? userText : undefined,
        fromPreset: tag === 'CHAT' || tag === 'DETAIL' ? fromPreset : undefined,
        inputSource: tag === 'CHAT' || tag === 'DETAIL' ? inputSource : undefined,
        jpeg, historyJpeg, signal, validate,
      }, grant.route), signal);
      signal.throwIfAborted();
      if (!validate() || !answer.trim()) {
        throw new CompanionError(502, 'companion_model_failed');
      }
      clearObservationBackoff(grant);
      return answer.trim();
    } catch (error) {
      if (clientSignal?.aborted) throw new CompanionError(410, 'companion_closed');
      if (!manual && error?.status !== 410 && error?.status !== 409) {
        grant.failStreak++;
        grant.degradedUntil = Date.now() + Math.min(120_000, 30_000 * grant.failStreak);
      }
      if (error instanceof CompanionError) throw error;
      throw new CompanionError(502, 'companion_model_failed');
    } finally {
      clearTimeout(limit);
      grant.controllers.delete(abortTag);
    }
  }

  observe(id, jpeg, meta = {}) {
    return measureCompanionRequest('OBS', mark => this.#observe(id, jpeg, meta, mark));
  }

  #observe(id, jpeg, meta, mark) {
    const grant = this.get(id);
    checkSource(grant, meta.sourceEpoch);
    if (meta.roundId !== undefined && (!Number.isSafeInteger(meta.roundId) || meta.roundId <= 0))
      throw new CompanionError(400, 'invalid_game_round');
    if (!grant.prompts || grant.observeBusy || grant.chatBusy)
      throw new CompanionError(409, 'companion_busy');
    const paused = this.stateOf(grant) === 'paused';
    if (paused || Date.now() < grant.degradedUntil) {
      mark('skipped');
      return Promise.resolve({ state: paused ? 'paused' : 'degraded' });
    }
    grant.observeBusy = true;
    if (grant.v2) grant.pendingSay = null;
    const epoch = grant.attentionEpoch;
    const view = grant.view;
    return (async () => {
      try {
        updateObservations(grant, meta.observations);
        const text = await this.#turn(grant, {
          sessionId: grant.id + ':obs',
          tag: 'OBS',
          clientSignal: meta.signal,
          text: observationPrompt(grant, meta), jpeg,
          timeoutMs: 25000,
        });
        this.get(id);
        if (meta.signal?.aborted || grant.attentionEpoch !== epoch || grant.chatBusy || this.stateOf(grant) === 'paused') {
          mark('aborted');
          return { state: this.stateOf(grant) };
        }
        return processObservation(grant, text, meta.roundId, mark);
      } catch (error) {
        if (view !== grant.view && error?.code === 'companion_busy') {
          mark('aborted');
          return { state: this.stateOf(grant) };
        }
        throw error;
      } finally {
        grant.observeBusy = false;
      }
    })();
  }

  // An authenticated client may redeem one short-lived reply ID, never supply
  // text for synthesis or look up a message in the persistent private inbox.
  async speech(id, data, voice, clientSignal) {
    const grant = this.get(id);
    if (!voice || !grant.voice) throw new CompanionError(503, 'companion_voice_disabled');
    if (typeof data.voiceId !== 'string' || !Number.isSafeInteger(data.sourceEpoch) ||
        Object.keys(data).some(key => key !== 'voiceId' && key !== 'sourceEpoch'))
      throw new CompanionError(400, 'invalid_voice_request');
    const item = grant.speech;
    const valid = () => grant === this.current && !grant.discard && item === grant.speech &&
      grant.sourceEpoch === data.sourceEpoch && speechAllowed(grant, item.answer) && this.canRemember(grant.identity);
    if (!item || item.id !== data.voiceId || item.controller || Date.now() >= item.expiresAt || !valid())
      throw new CompanionError(409, 'companion_voice_unavailable');
    const controller = item.controller = new AbortController();
    const deadline = AbortSignal.timeout(30_000);
    const signal = AbortSignal.any([controller.signal, deadline, ...(clientSignal ? [clientSignal] : [])]);
    try {
      signal.throwIfAborted();
      const pcm = await waitWithSignal(voice.companion(item.text, signal, { emote: item.emote }), signal);
      if (signal.aborted || !valid()) throw new CompanionError(409, 'companion_voice_cancelled');
      return pcm;
    } catch (error) {
      if (deadline.aborted) throw new CompanionError(504, 'companion_voice_timeout');
      if (signal.aborted) throw new CompanionError(409, 'companion_voice_cancelled');
      throw error;
    } finally {
      if (grant.speech === item) grant.speech = null;
    }
  }

  chat(id, text, image, opts = {}) {
    return measureCompanionRequest(opts.detail ? 'DETAIL' : 'CHAT', (_, visual) => this.#chat(id, text, image, opts, visual));
  }

  #chat(id, text, image, opts, visual) {
    const grant = this.get(id);
    checkSource(grant, opts.sourceEpoch);
    const manual = !!this.mainChat && !isPresetPrompt({ ...opts, userText: text });
    // Never admit a truncated instruction to the owner session.
    if (manual && (text.length > 4000 || text.includes('\0'))) throw new CompanionError(400, 'invalid_text');
    if (!manual) text = bounded(text, 4000);
    if (image && (grant.pausedReason === 'sensitive' || grant.userState.titleSensitive))
      throw new CompanionError(409, 'companion_sensitive');
    if (!grant.prompts || grant.chatBusy) throw new CompanionError(409, 'companion_busy');
    if (grant.displayAck) applyFeedback(grant, opts.feedback);
    // User questions preempt background observation.
    clearSpeech(grant);
    const view = grant.view;
    if (grant.observeBusy) cancelTurn(grant, 'observe', new CompanionError(409, 'companion_busy'));
    grant.pendingSay = null;
    grant.attentionEpoch++;
    grant.chatBusy = true;
    return (async () => {
      try {
        if (image) updateObservations(grant, opts.observations);
        // Keep five seconds for transport inside the client's 50s / 65s deadlines.
        const timeoutMs = image ? (opts.detail ? 60000 : 45000) : 35000;
        const raw = await this.#turn(grant, {
          sessionId: grant.id,
          tag: opts.detail ? 'DETAIL' : 'CHAT',
          userText: text,
          fromPreset: typeof opts.fromPreset === 'boolean' ? opts.fromPreset : undefined,
          inputSource: typeof opts.inputSource === 'string' ? opts.inputSource : undefined,
          clientSignal: opts.signal, visual,
          historyJpeg: grant.local && image ? opts.historyJpeg : undefined,
          manual, text: manual ? text : presetPrompt(grant, text, image), jpeg: image, timeoutMs,
        });
        if (opts.signal?.aborted || this.current !== grant || view !== grant.view || grant.discard)
          throw new CompanionError(410, 'companion_closed');
        const { emote, spokenRaw, answer } = companionAnswer(raw, grant.v2);
        if (!answer) throw new CompanionError(502, 'companion_model_failed');
        recordExchange(grant, text, answer, manual);
        const response = emote ? { answer, emote } : { answer };
        // A deliberate action tag (including [neutral]) wins a conflict. Only
        // derive presentation metadata, never alter the TTS direction or recap.
        if (grant.v2) {
          const expression = desktopExpression(spokenRaw, { explicitOnly: true });
          if (expression && (!emote || emote === expression.emotion)) {
            response.expression = expression;
            response.emote = expression.emotion;
          }
        }
        if (grant.voice && speechAllowed(grant, true)) {
          response.voiceId = randomUUID();
          grant.speech = { id: response.voiceId, text: spokenRaw, emote, answer: true, expiresAt: Date.now() + 30_000 };
        }
        return response;
      } finally {
        delete grant.validateChat;
        grant.chatBusy = false;
      }
    })();
  }

  stop(id, summarize, reason = 'user', feedback, snapshot) {
    // A client deadline may race the server timer. A late explicit choice wins
    // over a still-pending draft, without ever recreating one after a decision.
    if (this.ended && this.ended.id === id && Date.now() < this.ended.until) {
      const last = this.ended;
      if (last.result.pending && (reason === 'privacy' || (reason === 'user' && summarize === true))) {
        if (!this.pending.decide(id, summarize ? 'accept' : 'discard')) throw new CompanionError(410, 'companion_closed');
        last.result = { pending: false, remembered: !!summarize };
      }
      return Promise.resolve(last.result);
    }
    const stopping = this.stopping?.id === id;
    const grant = stopping ? this.stopping.grant : this.get(id);
    const remember = reason === 'user' && (summarize === true || (summarize === undefined && !grant.displayAck));
    const pending = grant.local && interruptions.has(reason) ? this.pending : null;
    if (stopping) {
      if (!remember && !pending) discard(grant);
      return this.stopping.result;
    }
    if (grant.prompts && grant.displayAck && (remember || pending)) {
      applyFeedback(grant, feedback);
      if (!grant.rejectedSource) updateObservations(grant, snapshot);
    }
    this.current = null;
    this.roomPtt?.release(grant);
    releaseGrant(grant);
    // Startup can be interrupted before an identity or a route is available.
    if (!grant.prompts || (!remember && !pending)) discard(grant);
    const result = measureCompanionRequest('SUMMARY', async mark => {
      try {
        return await finishShare(grant, {
          reason, pending, mark,
          canRemember: owner => this.canRemember(owner), persist: this.persist,
          inferSummary: text => this.#turn(grant, {
            sessionId: grant.displayAck ? `${grant.id}:summary` : grant.id,
            tag: 'SUMMARY',
            text, timeoutMs: 20000,
          }),
        });
      } finally {
        discard(grant);
      }
    });
    this.stopping = { id, grant, result };
    void result.then(value => {
      if (grant.local) this.ended = { id, until: Date.now() + 60000,
        result: { pending: !!value.pending, remembered: !!value.remembered } };
    }).catch(() => {});
    void result.finally(() => { this.stopping = null; }).catch(() => {});
    return result;
  }

  close() {
    if (this.current) return this.stop(this.current.id, false, this.current.local ? 'disconnected' : 'shutdown');
    if (this.stopping) return this.stop(this.stopping.id, false, 'shutdown');
  }
}
