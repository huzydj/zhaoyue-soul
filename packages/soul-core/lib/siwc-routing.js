import { onLoopRequest } from './loop-request.js';
import { projectDrawReview } from './draw-review.js';
import { consumeSummary, denied, mayFallback, partialSummary, summaryDenied } from './siwc-summary.js';
export { mayFallback, streamOwnerSummary } from './siwc-summary.js';
import { isHistoryMetadata } from '@zhaoyue-soul/shared/channel-hints';
import { includesLiveFrame, subscriptionBase } from './siwc-gate.js';
import { getKv, setKv } from './storage/kv.js';
import { astraModel } from './model-catalog.js';
import { timingFor } from './qq-timing.js';
import { service } from './gateway-util.js';
import { stageSiwcPrefix } from './siwc-cache.js';
import { importDshPackage } from './hostdeps.mjs';
import { activeOwnerAnchor, delegatedAgent, independentOwnerAgent, matchesOwnerQq } from './session-binding.js';
import { matchesOwnerInbox, ownerChatMatches } from './turn-authority.js';
import { verifiedCasualTurn, verifiedDrawTurn } from './turn-claim.js';
import { OWNER_WEB_CHANNEL_ID, SOURCE_BILI, SOURCE_DESKTOP_PET, SOURCE_PROACTIVE, SOURCE_QQ, SOURCE_ROOM_VOICE } from './gateway-constants.js';
import { readConversation } from './conversation-settings.js';
import { qqFlash as flash, isNonOwnerQq } from './chat-models.js';
import { matchesOwnerAudience } from './owner-relationship.js';
import { verifiedVideoReply, verifiedBiliSummary } from './video-reply.js';
import { channelEffort, cleanFallbackApi, ownerEntry, ownerTurn, readOwnerBrain, recordBrain } from './owner-brain.js';
import { beginModelCall } from './model-history.js';

// This marker belongs to the running DSH module's WeakSet, not to the
// contents of a message, a session id or a caller-supplied property.
const { CONTEXT_WINDOW_EXCEEDED_CODE, isAgentLoopRequest, LlmError } = await importDshPackage('dsh-llm');
const subscription = 'chatgpt-siwc';
const sameChoice = (actual, selected) => actual.model === selected.model &&
	actual.reasoningEffort === selected.reasoningEffort;

function sameApiTarget(a, b) {
	return Boolean(a && b && a.provider === b.provider && a.model === b.model && a.reasoningEffort === b.reasoningEffort);
}

function matchesCall(actual, planned) {
	// A missing effort lets the adapter supply its default during preparation.
	return actual.provider === planned.provider && actual.model === planned.model &&
		(planned.reasoningEffort === undefined || actual.reasoningEffort === planned.reasoningEffort);
}

function currentDefault(gateway) {
	try { return service(gateway.ctx, 'agentDefaultModel')?.currentSelection?.(); }
	catch { return undefined; }
}

const temporaryModelKey = 'owner.temporaryModel';

// The controller resumes from the last durable header. A matching API name
// alone cannot distinguish an override from a user's deliberate selection.
function savedTemporaryHeader(db, session, bindingId) {
	if (!db?.isOpen || !session.seq || !bindingId) return;
	const saved = getKv(db, temporaryModelKey);
	if (saved?.id !== session.id || saved.bindingId !== bindingId ||
		!Number.isSafeInteger(saved.seq) || saved.seq < 0 || saved.seq >= session.seq) return;
	for (let seq = session.seq - 1; seq >= saved.seq; --seq) {
		const event = session.eventAt(seq);
		if (!event || event.type === 'model/selection') return;
		if (event.type === 'request/header') {
			if (seq === saved.seq && event.time === saved.time) return saved;
			return;
		}
	}
}

function restoreTemporaryHeader(config, prior, selected) {
	if (!sameApiTarget(config, prior?.applied)) return config;
	// Restore routing only. The host may already have updated the response
	// budget or other controls during this request's waterfall.
	const original = cleanFallbackApi(prior.original ?? selected);
	if (!original) throw new Error('主人主会话需要配置可用的非 Astra 备用 API。');
	const { provider, model, reasoningEffort } = original;
	const { reasoningEffort: inherited, ...current } = config;
	return { ...current, provider, model, ...(reasoningEffort === undefined ? {} : { reasoningEffort }) };
}

function applyChannelEffort(choice, channel, cfg) {
	const override = channelEffort(cfg, channel);
	if (!override || !choice || choice.reasoningEffort === undefined) return choice;
	return { ...choice, reasoningEffort: override };
}

function verifiedChannel({ agent, turn, signal }, { gateway, audienceFor, recallFor, sessionFor }, choice) {
	const id = String(agent.id);
	const master = gateway.masterQq();
	const claim = audienceFor(id);
	if (!signal || signal.aborted || !independentOwnerAgent(agent) ||
		claim?.turn !== turn || claim.otherQq || claim.mixedLocal) return;
	const bound = activeOwnerAnchor(gateway, id, claim.bindingId);
	if (!bound || gateway.isPaused(bound.channel_id)) return;
	const hub = bound.channel_id === OWNER_WEB_CHANNEL_ID;
	const selected = gateway.chatModelFor(bound.channel_id, { hostDefault: true });
	const custom = cleanFallbackApi(gateway.getConfig?.()?.ownerBrain?.fallbackApi);
	const anchor = subscriptionBase(selected, custom);
	if (!sameApiTarget(anchor, choice) && !sameApiTarget(subscriptionBase(null, custom), choice)) return;
	// sessionFor rechecks the room proof. Desktop sessions are populated only
	// after the bridge has admitted this exact request to the bound session.
	const session = sessionFor(id);
	if (!session || !matchesOwnerAudience(claim.audience, session)) return;
	if (claim.sourceKind === SOURCE_BILI) {
		if (session.channel === 'bili-private' && matchesOwnerInbox(gateway, bound, claim, session, recallFor(id)) &&
			ownerChatMatches(gateway, bound.channel_id, claim.audience)) return 'bili';
		return;
	}
	// Owner-bound, non-mixed, gateway-issued callbacks only.
	if (!claim.human) {
		if (claim.drawReply && verifiedDrawTurn(gateway, id, claim, session)) return 'qq-draw';
		if (claim.sourceKind === SOURCE_PROACTIVE && claim.replyOnly && claim.toolOrigin === 'blocked' &&
			claim.videoReply && session.proactive === true && session.channel === 'qq-private' &&
			matchesOwnerQq(bound, claim.audience, master) && session.videoRequestId === claim.videoReply.requestId &&
			verifiedVideoReply(gateway, id, claim.videoReply)) return 'qq-video';
		if (verifiedCasualTurn(gateway, id, claim, session, bound)) return 'qq-casual';
		return;
	}
	if (session.proactive) return;
	if (session.channel === 'room' && claim.room) return 'room';
	if (session.channel === 'desktop-pet' && !claim.room && (!hub ||
		gateway.desktopPetVerified?.(id, session.ownerRequestId, claim.claimedText, turn, false))) return 'desktop-pet';
	const recall = recallFor(id);
	if (hub && claim.sourceKind === 'user' && claim.web?.agent === agent && !claim.replyOnly &&
		claim.audience === 'web-owner' && session.channel === 'dsh' && session.channelId === bound.channel_id &&
		recall?.turn === turn && recall.session === session) return 'web';
	if (session.channel === 'qq-private' && matchesOwnerQq(bound, claim.audience, master) &&
		matchesOwnerInbox(gateway, bound, claim, session, recall)) return 'qq';
}

// Observe the provider handoff separately from model selection and delivery.
// A partial stream, an exception or a missing terminal chunk is not a success.
async function* observeStream(db, source, options, stream, tier, cause) {
	const { provider, model, reasoningEffort, signal } = options;
	const route = provider === subscription ? 'siwc' : 'api';
	const selection = { provider, model, reasoningEffort, route, tier, cause };
	const finish = beginModelCall(db, source, selection);
	// One inference and one usage metric, reflected in both route previews.
	const visual = source === 'desktop-pet' && includesLiveFrame(options.messages)
		? beginModelCall(db, 'companion', selection) : undefined;
	let status = 'failed';
	try {
		for await (const chunk of stream) {
			if (chunk.type === 'finish') {
				const kind = chunk.reason?.kind;
				status = kind === 'aborted' ? 'cancelled' : ['stop', 'tool-calls'].includes(kind) ? 'success' : 'failed';
			}
			yield chunk;
		}
	} catch (error) {
		status = 'failed';
		throw error;
	} finally {
		const result = signal?.aborted ? 'cancelled' : status;
		finish?.(result);
		visual?.(result);
	}
}

/** Authorize each agent step, including retries, without changing the saved chat model. */
export function installSiwcRouting(ctx, owner, gate) {
	const { gateway, audienceFor } = owner;
	// DSH keeps the same signal across retries and tool steps. Only the fallback
	// chain survives agent/request. Tickets, output and receipts belong to one
	// attempt, and overflow recovery only lives while request-finish is awaiting DSH.
	const requests = new WeakMap();
	// DSH may seed the next step from our last header. Restore only our own
	// temporary overrides. A fresh user selection wins even for the same model.
	const temporaryHeaders = new WeakMap();
	ctx.on('session/event', (session, event) => {
		if (event.type === 'model/selection') temporaryHeaders.set(session, null);
		if (event.type !== 'request/header' || !gateway.db?.isOpen) return;
		const prior = temporaryHeaders.get(session);
		if (!prior?.bindingId) return;
		const { config, adapterDefaults } = event.data.header;
		const actual = adapterDefaults?.reasoningEffort ? { ...config, reasoningEffort: undefined } : config;
		if (sameApiTarget(actual, prior.applied)) {
			// One owner, one last override. Do not append a synthetic user
			// selection or persist the full request, session history or tools.
			setKv(gateway.db, temporaryModelKey, { ...prior, id: session.id, seq: event.seq, time: event.time });
		}
	});
	const authorizeSummary = gate.installSiwcSummaryGate(ctx);
	const verify = ({ event, base, choice, channel, customFallback }) => {
		const cfg = gateway.getConfig?.();
		const live = readOwnerBrain(cfg);
		if (live.route !== 'siwc' || ((customFallback || live.fallbackApi) && !sameApiTarget(customFallback, live.fallbackApi))) return;
		if (sameChoice(gate.siwcChoice(base, channel, cfg), choice)) return verifiedChannel(event, owner, base);
	};
	const eligible = async step => {
		const { event, channel, choice } = step;
		const trace = channel === 'qq' ? timingFor(event.signal) : undefined;
		trace?.mark('gate');
		try {
			return await gate.canUseSiwc({ ctx, signal: event.signal, ...choice, channel, trace }) === true &&
				verify(step) === channel;
		} catch (error) {
			if (!event.signal.aborted) gate.noteSiwcFailure(error);
			return false;
		} finally { trace?.mark('gateEnd'); }
	};

	// A pending explicit API selection survives a temporary subscription or
	// fallback header. The stock 0.4 preset treats that mismatch as a real
	// switch and prices the wrong model. Limit the pre-step view to the last
	// routed header. The loop keeps its original selection for agent/request.
	ctx.on('agent/pre-step', async (event, next) => {
		const { agent, modelSelection } = event;
		const session = agent.session;
		const last = session?.requestHeader?.()?.config;
		if (!modelSelection || !last || (last.provider === modelSelection.provider && last.model === modelSelection.model) ||
			!independentOwnerAgent(agent)) return next();
		const binding = gateway.chatForSession(agent.id);
		if (!binding || !gateway.isMasterChannel(binding.channel_id)) return next();
		if (!temporaryHeaders.has(session)) temporaryHeaders.set(session, savedTemporaryHeader(gateway.db, session, binding.id));
		const prior = temporaryHeaders.get(session);
		if (last.provider !== subscription &&
			(!prior?.applied || prior.bindingId !== binding.id || !matchesCall(last, prior.applied))) return next();
		event.modelSelection = { provider: last.provider, model: last.model, reasoningEffort: last.reasoningEffort };
		try { return await next(); }
		finally { event.modelSelection = modelSelection; }
	}, { prepend: true });

	onLoopRequest(ctx, gateway, async (event, next, plan) => {
		const { agent, signal } = event;
		timingFor(signal)?.mark('request');
		const retry = requests.get(signal)?.retry;
		const request = { retry, event };
		const caller = audienceFor(agent.id);
		if (caller?.drawReply) {
			// Direct API, subscription and both fallback tiers share the same
			// preview grant, even if the route changes during model preparation.
			request.drawActive = () => caller.turn === event.turn && audienceFor(agent.id) === caller &&
				verifiedDrawTurn(gateway, agent.id, caller, owner.sessionFor(agent.id));
		}
		requests.set(signal, request);
		const checkCurrent = () => {
			signal.throwIfAborted();
			if (requests.get(signal) !== request) throw new Error('本轮模型请求已被替换。');
			if (request.drawActive && !request.drawActive()) throw new Error('绘图回传授权已失效。');
		};
		const config = await next();
		checkCurrent();
		const route = await chooseRoute(event, request, config, checkCurrent);
		checkCurrent();
		if (request.drawActive) {
			const draw = gateway.replies.get(agent.id).draw;
			if (draw.review) request.inspectDraw = projectDrawReview(draw, caller.drawReply.requestId, request.drawActive, plan, signal);
		}
		if (request.owner) request.route = route;
		const same = sameApiTarget(route, config);
		if (same && !request.owner) return route;
		const seed = same ? route : config;
		// Apply the temporary route for one attempt only. Keep the user's
		// original selection and the host's validation of the seed intact.
		request.pending = true;
		plan.route = async (llm, open) => {
			checkCurrent();
			request.pending = false;
			try {
				return await open(route);
			} catch (error) {
				signal.throwIfAborted();
				if (!(error instanceof LlmError)) throw error;
				// An unregistered route can still be served by DSH middleware.
				if (error.code === 'NO_ADAPTER')
					return Object.freeze({ config: route, stream: options => llm.stream(options) });
				if (!request.owner) throw error;
				// DSH does not run request-finish for a thrown prepareCall.
				// Settle this attempt with its original failure. Calling
				// llm.stream here would prepare (and possibly send) it twice.
				const kind = error.code === 'ABORTED' ? 'aborted' : 'error';
				const reason = { kind, failure: error.failure };
				let retryPolicy;
				try { retryPolicy = llm.registration(route.provider).retryPolicy; }
				catch (missing) {
					// The adapter may have been unloaded during preparation.
					// Never let NO_ADAPTER fall through to the original seed.
					if (!(missing instanceof LlmError) || missing.code !== 'NO_ADAPTER') throw missing;
				}
				return Object.freeze({ config: route, retryPolicy, async *stream() {
					signal.throwIfAborted();
					const proof = request.ticket ?? request.retry?.proof;
					if (requests.get(signal) !== request || (proof && verify(proof) !== proof.channel)) return yield denied();
					request.failedPreparation = true;
					yield { type: 'finish', reason };
				} });
			}
		};
		return seed;
	}, { prepend: true });

	async function chooseRoute(event, request, config, checkCurrent) {
		const { agent, signal, turn } = event;
		const { retry } = request;
		const id = String(agent.id);
		const binding = gateway.chatForSession(id);
		const bound = binding?.channel_id;
		const claim = audienceFor(id);
		if (retry?.proof && verify(retry.proof) !== retry.proof.channel)
			throw new Error('原会话授权已失效，已停止 API 回退。');
		const master = gateway.masterQq();
		if (claim?.web && !owner.sessionFor(id)) throw new Error('Web 主会话授权已失效。');
		const otherQq = claim?.turn === turn && claim.otherQq;
		const guestRoute = async () => {
			const guest = otherQq && isNonOwnerQq(claim.audience, master) ? claim.audience : bound;
			const guestModel = isNonOwnerQq(guest, master) ? await gateway.validGuestModelFor?.(guest) : null;
			checkCurrent();
			return guestModel && guestModel.provider !== subscription && !astraModel.test(guestModel.model) ? { ...guestModel } : { ...flash };
		};
		if (isNonOwnerQq(bound, master)) return guestRoute();
		if (!bound || !gateway.isMasterChannel(bound) || delegatedAgent(agent)) {
			if (otherQq) return guestRoute();
			if (config.provider === subscription) return { ...flash };
			return config;
		}
		request.owner = true;
		const cfg = gateway.getConfig?.();
		const customFallback = cleanFallbackApi(cfg?.ownerBrain?.fallbackApi);
		const hub = bound === OWNER_WEB_CHANNEL_ID;
		const selected = gateway.chatModelFor(bound, { hostDefault: hub || bound === 'private:' + master });
		const session = agent.session;
		if (session && !temporaryHeaders.has(session))
			temporaryHeaders.set(session, savedTemporaryHeader(gateway.db, session, binding.id));
		const prior = temporaryHeaders.get(session);
		// DSH 0.4 omits model/selection when Web explicitly picks the exact
		// previous header. Its saved default still changes on that command.
		const hostDefault = currentDefault(gateway);
		const picked = prior && !prior.wasDefault && sameApiTarget(hostDefault, prior.applied);
		const original = prior?.bindingId === binding.id && !picked
			? restoreTemporaryHeader(config, prior, cleanFallbackApi(selected) ?? customFallback) : config;
		const replacedAstra = original.provider !== subscription && astraModel.test(original.model);
		const applyTemporary = (applied, source) => {
			if (session) temporaryHeaders.set(session, sameApiTarget(applied, source) && !replacedAstra ? null : {
				bindingId: binding.id, applied: cleanFallbackApi(applied),
				...(sameApiTarget(hostDefault, applied) ? { wasDefault: true } : {}),
				// A saved/default selection must follow configuration changes.
				original: replacedAstra || sameApiTarget(source, selected) ? null : cleanFallbackApi(source) ?? null,
			});
			return applied;
		};
		// An unrelated QQ input on the hub cannot make its guest model
		// the new default for the next owner turn.
		if (otherQq) return applyTemporary(await guestRoute(), original);
		// A standalone video digest is background work even on the owner's QQ anchor.
		// Never give it the human DM's subscription or change the saved session model.
		if (claim?.turn === turn && claim.biliSummary && claim.sourceKind === SOURCE_PROACTIVE &&
			claim.replyOnly && claim.toolOrigin === 'blocked' && !claim.human && !claim.room && !claim.mixedLocal &&
			verifiedBiliSummary(gateway, id, claim.biliSummary)) {
			request.report = { id, source: 'bili-video', tier: 'primary' };
			return applyTemporary(cleanFallbackApi(gateway.getConfig?.()?.chatModels?.biliSummary) ?? { ...flash }, original);
		}

		// DSH seeds later steps with the last logged header. A previously
		// authorized SIWC step confers no permission on the next one.
		const replyTokens = readConversation(cfg).replyTokens;
		const brain = ownerTurn(gateway, signal);
		// Every verified owner entrance shares the same saved API chain.
		// Never restore a subscription header or an Astra model onto a paid API.
		let base = retry?.sessionApi ?? original;
		if (base.provider === subscription || astraModel.test(base.model)) {
			const restored = cleanFallbackApi(selected) ?? customFallback;
			if (!restored) throw new Error('主人主会话需要配置可用的非 Astra 备用 API。');
			base = { ...restored, maxTokens: replyTokens };
		}
		const sessionChannel = owner.sessionFor?.(id)?.channel;
		const effortChannel = sessionChannel === 'room' || sessionChannel === 'desktop-pet' ? sessionChannel : undefined;
		const useSessionApi = () => applyTemporary(applyChannelEffort(base, effortChannel, cfg), base);
		// 0 = primary brain (SIWC/ACP), 1 = fallbackApi, 2 = session API.
		const stage = retry?.stage ?? 0;
		const recordOwnerApi = (reason, tier = 'session', cause) => {
			if (claim?.turn !== turn || claim.otherQq || claim.mixedLocal || !(hub || bound === 'private:' + gateway.masterQq())) return;
			const source = claim.human ? ownerEntry(sessionChannel) : claim.sourceKind === SOURCE_PROACTIVE &&
				(claim.drawReply ? 'qq-draw' : claim.videoReply ? 'qq-video' : claim.casualId ? 'qq-casual' : undefined);
			if (!source && !claim.human) return;
			cause ??= stage >= 2 ? 'first-failed' : brain.route === 'acp' ? 'acp-unavailable'
				: stage === 1 ? 'siwc-failed' : brain.route === 'siwc' ? 'siwc-unavailable' : undefined;
			request.report = { id, reason, tier, cause, source, channel: sessionChannel, chat: claim.human && event.step === 1 };
		};
		const useTier1Fallback = (reason, proof = retry?.proof) => {
			if (customFallback) {
				const chosen = applyChannelEffort({ ...customFallback, maxTokens: replyTokens }, effortChannel, cfg);
				const tier2Target = applyChannelEffort({ ...base, maxTokens: replyTokens }, effortChannel, cfg);
				const hasTier2 = tier2Target?.provider && tier2Target.provider !== subscription &&
					!astraModel.test(tier2Target.model) && !sameApiTarget(chosen, tier2Target);
				request.tier1 = { hasTier2 };
				request.retry = { stage: 1, proof, sessionApi: base };
				recordOwnerApi(reason, 'fallback');
				return applyTemporary(chosen, base);
			}
			request.retry = { stage: 2, proof, sessionApi: base };
			recordOwnerApi(reason);
			return useSessionApi();
		};
		if (stage >= 2) {
			recordOwnerApi('第一备用不可用，已回退主人会话兜底 API');
			return useSessionApi();
		}
		if (stage === 1) {
			return useTier1Fallback('订阅请求失败，回退至 API');
		}
		const siwcAnchor = subscriptionBase(sameApiTarget(base, selected) ? selected : null, customFallback);
		if (brain.route !== 'siwc' || !siwcAnchor) {
			if (brain.route === 'acp' && brain.fallback && customFallback) {
				return useTier1Fallback(brain.fallback);
			}
			recordOwnerApi(brain.fallback ?? (brain.route === 'api' ? '直接使用 API' : '本轮使用常规 API'),
				brain.route === 'api' ? 'primary' : 'session');
			return useSessionApi();
		}
		const channel = verifiedChannel(event, owner, siwcAnchor);
		if (!channel) {
			recordOwnerApi('本轮不符合订阅条件，使用会话 API', 'session', 'siwc-ineligible');
			return useSessionApi();
		}
		const choice = gate.siwcChoice(siwcAnchor, channel, cfg);
		const step = { event, channel, choice, customFallback, base: siwcAnchor, sessionApi: base,
			consumed: false, output: false };
		const ready = await eligible(step);
		checkCurrent();
		if (ready) request.ticket = step;
		else if (verify(step) === channel) {
			return useTier1Fallback(customFallback ? '订阅暂不可用，已回退第一备用 API' : '订阅暂不可用，已回退 API', step);
		}
		// A revoked owner binding leaves no pending ticket. protectedStream
		// will deny it locally, without sending the old turn to either provider.
		// Never inherit API-only maxTokens, stop or temperature. The caller
		// records this exact config before preparing the immutable request.
		if (session) temporaryHeaders.set(session, null);
		return { provider: subscription, ...choice };
	}

	async function* protectedStream(options, next, step) {
		const { signal } = options;
		const current = () => requests.get(signal)?.ticket === step;
		if (!step || step.consumed || !current() || !isAgentLoopRequest(options) || options.purpose ||
			!sameChoice(options, step.choice) || options.sessionId !== step.event.agent.session.id ||
			verify(step) !== step.channel) {
			yield denied();
			return;
		}
		step.consumed = true;
		if (!await eligible(step) || !current()) {
			const authorized = current() && verify(step) === step.channel;
			yield denied(authorized ? 'SIWC_GATE_CLOSED' : 'SIWC_DENIED');
			return;
		}
		const revoke = gate.markSiwcStep(options, () => current() && verify(step) === step.channel);
		let release;
		try {
			release = stageSiwcPrefix(options, step.event.agent.session, step.event.turn, 'private:' + gateway.masterQq(),
				step.channel, () => { step.output = true; });
			const stream = next();
			if (['qq','bili','web','room','desktop-pet'].includes(step.channel))
				recordBrain('siwc', '主人身份与订阅校验通过', gateway, step.channel, options);
			for await (const chunk of observeStream(gateway.db, step.channel, options, stream)) {
				if (chunk.type !== 'finish') step.output = true;
				else if (chunk.reason?.kind === 'stop' && !signal.aborted && current()) gate.noteSiwcSuccess?.(step.choice.model, step.channel);
				yield chunk;
			}
		} finally {
			release?.();
			revoke();
		}
	}
	async function* timedStream(trace, stream) {
		trace.mark('stream');
		for await (const chunk of stream) {
			trace.mark('firstChunk');
			if (chunk.type === 'text-delta' && chunk.text) trace.mark('firstText');
			yield chunk;
		}
	}
	// Basic runs the overflow summary in the failing step's signal scope. A
	// non-cooperative adapter can finish after cancellation or a rebind. Give
	// the assembler an error instead of a successful checkpoint in that case.
	async function* checkedSummary(options, step, next) {
		const valid = () => requests.get(options.signal)?.recovery === step &&
			options.sessionId === step.event.agent.session.id && verify(step) === step.channel;
		if (!valid()) return yield denied();
		for await (const chunk of next()) {
			if (options.signal.aborted || (chunk.type === 'finish' && !valid())) return yield denied();
			yield chunk;
		}
		if (!valid()) throw new Error('摘要所属的会话或本轮授权已失效。');
	}
	async function* protectedSummary(options, proof, next) {
		const { agent, signal, validate } = proof;
		const { session } = agent;
		const id = String(agent.id);
		const binding = gateway.chatForSession(id)?.id;
		const claim = audienceFor?.(id);
		const recovery = requests.get(signal)?.recovery;
		const seq = session?.seq;
		const marker = seq > 0 ? session.eventAt?.(seq - 1) : undefined;
		const idle = marker?.type === 'compaction/start' && marker.data?.turn === null;
		// The gateway drops live claims at turn/end. Only the last completed
		// exchange can qualify for a separate maintenance ticket. A request
		// header (including one inherited from another turn) proves nothing.
		function completedOwnerChat(channel) {
			let turn, reply, origin;
			for (let i = seq - 2; i >= 0; --i) {
				const { type, data } = session.eventAt(i);
				if (type === 'turn/start') return !!origin && turn === data.turn && (!claim || claim.turn === turn);
				if (type === 'turn/end') {
					if (turn !== undefined || data.reason?.kind !== 'completed' || !Number.isSafeInteger(data.turn)) return false;
					turn = data.turn;
				}
				if (type === 'compaction/summary' || type === 'session/end-seed') return false;
				if (type === 'assistant/message' && !reply) {
					reply = data.message?.source;
					if (turn === undefined || data.turn !== turn || data.interrupted || reply?.kind !== 'model') return false;
				}
				if (type !== 'user/message') continue;
				const src = data.source;
				if (isHistoryMetadata(src)) continue;
				if (!reply || !src || src.principal !== undefined) return false;
				if (src.kind === SOURCE_QQ) {
					// The gateway stamps admitted private input with the activation
					// id. A storage migration or account change preserves that id.
					if (channel !== OWNER_WEB_CHANNEL_ID && src.channelId !== channel) return false;
					if (src.chatBindingId === undefined ? reply.provider !== subscription : src.chatBindingId !== binding) return false;
					if (!src.messageId || src.chatType !== 'private' || !src.userId || src.channelId !== 'private:' + src.userId ||
						!Array.isArray(src.speakers) || src.speakers.length !== 1 || src.speakers[0]?.userId !== src.userId ||
						(origin && origin !== src.channelId)) return false;
					origin = src.channelId;
				} else {
					if (src.kind === SOURCE_ROOM_VOICE && src.voiceAuth?.verified !== true) return false;
					if (origin || ![SOURCE_ROOM_VOICE, SOURCE_DESKTOP_PET].includes(src.kind) ||
						!src.rpcId || src.rpcId !== data.id || reply.provider !== subscription) return false;
					origin = src.kind;
				}
			}
			return false;
		}
		const valid = () => {
			try {
				if (signal.aborted || agent.session !== session || session?.id !== options.sessionId ||
					!independentOwnerAgent(agent) || readOwnerBrain(gateway.getConfig()).route !== 'siwc' ||
					validate() !== true) return false;
				if (recovery && (recovery.event.agent !== agent || requests.get(signal)?.recovery !== recovery ||
					verify(recovery) !== recovery.channel)) return false;
				const row = activeOwnerAnchor(gateway, id, binding);
				const channel = row?.channel_id;
				if (!channel || gateway.isPaused(channel)) return false;
				const hub = channel === OWNER_WEB_CHANNEL_ID;
				if (!hub && (!gateway.masterQq() || !gateway.qqConfig().enabled)) return false;
				const saved = cleanFallbackApi(gateway.chatModelFor(channel, { hostDefault: true }));
				const custom = cleanFallbackApi(gateway.getConfig?.()?.ownerBrain?.fallbackApi);
				const base = subscriptionBase(saved, custom);
				if (!base || audienceFor?.(id) !== claim || (claim && (!claim.human || claim.replyOnly ||
					claim.mixedLocal || claim.otherQq || claim.bindingId !== binding || claim.sourceKind === SOURCE_BILI))) return false;
				if (idle) {
					if (recovery || agent.inbox?.hasPending || session.seq !== seq || !completedOwnerChat(channel)) return false;
				} else if (hub || audienceFor || recovery || marker) {
					if (!claim || (marker && marker.data?.turn !== claim.turn) ||
						!['web', 'qq', 'room', 'desktop-pet'].includes(verifiedChannel({ agent, turn: claim.turn, signal }, owner, base))) return false;
				}
				return !!base.model && sameChoice(gate.siwcChoice(base, undefined, gateway.getConfig?.()), options);
			} catch { return false; }
		};
		const grant = await authorizeSummary(session, options, valid, proof.controller);
		if (!grant) return yield summaryDenied(signal);
		if (grant.unavailable) return yield signal.aborted ? summaryDenied(signal) : denied('SIWC_GATE_CLOSED');
		let output = false, complete, status = 'failed';
		try {
			if (!grant.valid()) return yield summaryDenied(signal);
			complete = beginModelCall(gateway.db, 'summary', {
				route: 'siwc', provider: subscription, model: options.model, reasoningEffort: options.reasoningEffort
			});
			// Wait for adapter cleanup before committing a single terminal
			// chunk. A late exception or revocation must invalidate the result.
			let finish;
			for await (const chunk of next()) {
				if (options.signal.aborted) break;
				if (finish) return yield partialSummary();
				if (chunk.type === 'finish') { finish = chunk; continue; }
				output = true;
				yield chunk;
			}
			if (!grant.valid()) return yield summaryDenied(signal);
			if (!finish) return yield output ? partialSummary() : denied();
			if (finish.reason?.kind === 'error' && output) return yield partialSummary();
			if (finish.reason?.kind === 'stop') {
				status = 'success';
				gate.noteSiwcSuccess?.(options.model, 'summary');
			} else if (finish.reason?.kind === 'aborted') status = 'cancelled';
			yield finish;
		} catch (error) {
			if (!grant.valid()) return yield summaryDenied(signal);
			if (output) return yield partialSummary();
			throw error;
		} finally {
			complete?.(signal.aborted ? 'cancelled' : status);
			grant.revoke();
		}
	}
	async function* unauthorizedAttempt() {
		yield denied();
	}
	async function* trackedApiStream(attempt, stream) {
		for await (const chunk of stream) {
			if (chunk.type !== 'finish') attempt.output = true;
			yield chunk;
		}
	}
	ctx.on('llm/stream', (options, next) => {
		const summary = consumeSummary(options, gateway);
		if (summary) return protectedSummary(options, summary, next);
		const request = requests.get(options.signal);
		const recovery = request?.recovery;
		if (recovery && options.purpose === 'compaction' && options.provider !== subscription) {
			return checkedSummary(options, recovery, next);
		}
		const trace = timingFor(options.signal);
		const loop = !options.purpose && isAgentLoopRequest(options);
		if (loop && request?.drawActive && !request.drawActive()) return unauthorizedAttempt();
		if (loop && request?.route && (request.pending || options.sessionId !== request.event.agent.session.id ||
			!matchesCall(options, request.route))) return unauthorizedAttempt();
		const apiCall = loop && options.provider !== subscription && !options.signal?.aborted;
		// Report the actual stream handoff, never the proposed fallback, a
		// direct API choice, compaction, or an ACP retry.
		const fallback = apiCall && request?.retry?.proof;
		if (fallback) {
			// Adapter preparation may have yielded since the last authorization.
			if (options.sessionId !== fallback.event.agent.session.id || verify(fallback) !== fallback.channel)
				return unauthorizedAttempt();
			gateway.siwcHealth?.fallback(options.model, fallback.channel);
		}
		let stream = options.provider === subscription ? protectedStream(options, next, request?.ticket) : next();
		const report = apiCall && request?.report;
		if (report && options.sessionId === report.id) {
			request.report = undefined;
			if (report.chat) recordBrain('api', report.reason, gateway, report.channel, options, report.tier);
			if (report.source) stream = observeStream(gateway.db, report.source, options, stream, report.tier, report.cause);
		}
		if (apiCall && request?.route) {
			stream = trackedApiStream(request, stream);
		}
		if (loop && request?.inspectDraw) stream = request.inspectDraw(stream);
		return trace && loop ? timedStream(trace, stream) : stream;
	}, { global: true });

	ctx.on('agent/request-finish', async (event, next) => {
		const { signal, config, reason } = event;
		const request = requests.get(signal);
		if (!request?.route) return next();
		const current = request.event;
		if (current.agent !== event.agent || current.turn !== event.turn || current.step !== event.step ||
			request.finished || !matchesCall(config, request.route)) return;
		const step = request.ticket;
		const tier1 = request.tier1;
		request.finished = true;
		request.ticket = undefined;
		request.tier1 = undefined;
		if (signal.aborted || reason.kind === 'aborted') return;
		// In 0.4 the host also offers to retry a max-tokens *answer*.
		// Once any output reached the caller it cannot safely be replayed.
		const output = request.output || step?.output;
		if (reason.kind !== 'error') return output && reason.kind === 'max-tokens' ? undefined : next();
		const { failure } = reason;
		if (config.provider !== subscription) {
			if (output || failure.code === 'SIWC_DENIED') return;
			if (!tier1) return next();
			const retry = request.retry;
			if (tier1.hasTier2 && event.step === 1 &&
				failure?.code !== CONTEXT_WINDOW_EXCEEDED_CODE &&
				retry?.stage === 1 && (!retry.proof || verify(retry.proof) === retry.proof.channel)) {
				request.retry = { ...retry, stage: 2 };
				return { kind: 'retry' };
			}
			return next();
		}
		if (!step || (!step.consumed && !request.failedPreparation)) return;
		// Native DSH owns the retry budget and requires a durable replacement.
		// Re-evaluate the claim on retry. The consumed ticket never authorizes a summary.
		if (failure.code === CONTEXT_WINDOW_EXCEEDED_CODE) {
			if (step.output || verify(step) !== step.channel) return;
			request.recovery = step;
			try {
				const decision = await next();
				return requests.get(signal) === request && verify(step) === step.channel ? decision : undefined;
			} finally {
				request.recovery = undefined;
			}
		}
		if (failure.code !== 'SIWC_GATE_CLOSED' && failure.code !== 'SIWC_DENIED') gate.noteSiwcFailure(failure);
		// The DSH loop retries an uncommitted response using its already
		// admitted input. Never replay a partial answer or a follow-up step.
		if (event.step === 1 && !step.output && mayFallback(failure) && !request.retry && verify(step) === step.channel) {
			request.retry = { stage: 1, proof: step, sessionApi: step.sessionApi };
			return { kind: 'retry' };
		}
	}, { prepend: true });
}
