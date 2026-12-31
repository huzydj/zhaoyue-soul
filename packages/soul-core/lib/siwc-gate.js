import { cleanFallbackApi } from './model-catalog.js';
import { matchesOwnerQq } from './session-binding.js';
import { companionStep } from './companion-metric.js';
import { channelEffort, readOwnerBrain } from './owner-brain.js';
import { readBackgroundReply, selectBackgroundModel, supportsBackgroundModel } from './siwc-background.js';

// Authorization is separate from a DSH model selection. The adapter consumes a
// single ticket for one already verified step, even when DSH projects messages.
let current;
const tickets = new WeakMap();
// Only an object minted for this call can carry a frame. A copied reference
// or an attachment ID from another channel cannot resolve any pixels.
const frames = new WeakMap();
const liveFrames = new WeakMap();
export function companionImage(ref) {
	if (!liveFrames.has(ref)) return frames.get(ref);
	const frame = liveFrames.get(ref);
	return frame?.valid() ? frame.data : undefined;
}

// The owner draw callback uses the same request-only image reader, with
// its own identity and lifetime. It never grants a desktop capability.
export function bindDrawPreviews(model, pixels, valid, read) {
	const entry = current?.catalog?.find(item => item.id === model);
	if ((entry?.imageInput ?? entry?.inputModalities?.includes('image')) !== true || !valid()) return;
	for (const [ref, jpeg] of pixels)
		liveFrames.set(ref, { data: 'data:image/jpeg;base64,' + jpeg.toString('base64'), valid, read });
	return () => {
		for (const ref of pixels.keys()) liveFrames.set(ref, null);
	};
}

export function includesLiveFrame(messages) {
	return messages.some(m => m.source?.kind === 'runtime-context' &&
		m.content.some(b => b.type === 'image' && !b.offloaded && liveFrames.get(b.attachment)?.desktop));
}

// A closed share must never turn into a lookup in the permanent attachment
// store, even if an ordinary attachment happens to have the same digest.
export function resolveCompanionImage(ref, reading = false) {
	const data = companionImage(ref);
	if (!data && liveFrames.has(ref)) throw new Error('Shared frame expired');
	if (reading && data) liveFrames.get(ref)?.read?.(ref);
	return data;
}

// DSH clones message inputs. Bind the detached references, never a digest.
// The caller owns this lease until the answer finishes, including tool steps.
export async function openCompanionFrame(input, valid, createMessage, subscriptionValid = valid) {
	const { companionContent } = await import('./companion-frames.js');
	const { content, images } = await companionContent(input, valid);
	if (!valid()) throw new Error('Shared frame expired');
	const message = createMessage({ source: { kind: 'runtime-context' }, content });
	const pixels = new Map();
	for (const [index, block] of content.entries()) {
		if (block.type !== 'image') continue;
		const ref = message.content[index].attachment;
		const data = 'data:image/jpeg;base64,' + images.get(block.attachment).toString('base64');
		liveFrames.set(ref, { data, valid: subscriptionValid, desktop: true });
		pixels.set(ref, images.get(block.attachment));
	}
	return {
		message, pixels,
		close() {
			for (const ref of pixels.keys()) liveFrames.set(ref, null);
			pixels.clear();
		}
	};
}
const weeklyPercent = 20;
const unavailable = { available: false, connected: false, enabled: false, pending: false, modelReady: false, weeklyPercent };

export function registerSiwc(service) {
	if (current) throw new Error('当前实例已加载订阅提供方。');
	current = service;
	return () => { if (current === service) current = undefined; };
}

export function siwcStatus() {
	return current?.status?.() ?? unavailable;
}

// The provider may have initialized before the gateway opened its health history.
export function restoreSiwcStatus(lastSuccessAt) {
	current?.reconcileQuota?.(lastSuccessAt);
	return siwcStatus();
}

// A local snapshot for settings. No login, refresh, or account information.
export function backgroundSiwcCatalog() {
	return (current?.catalog ?? []).map(({ id, reasoningEfforts }) => ({
		id, reasoningEfforts: [...(reasoningEfforts ?? [])]
	}));
}

// A preview must never try to refresh an expired catalog or issue a ticket.
export function backgroundSiwcPreview({ model, reasoningEffort }, images = false) {
	if (!current) return;
	if (model === 'preferred' && !current.preference?.model) return { missingPreference: true };
	if (!siwcSummaryAvailable() || !current.modelReady || current.catalogUntil <= Date.now()) return;
	const effort = reasoningEffort === 'default' ? undefined : reasoningEffort;
	return selectBackgroundModel(current, model, effort, images) ?? { unsupported: true };
}

// A cheap idle-time hint only. Dispatch always requires a fresh grant.
export function siwcSummaryAvailable() {
	return !!current && current.enabled !== false && current.connected !== false &&
		!(current.cooldownUntil > Date.now());
}

export async function manageSiwc(action, body) {
	if (!current) return { ok: false, error: '订阅提供方未加载。' };
	try {
		return await current.manage(action, body);
	} catch {
		return { ok: false, error: '操作未完成。请检查订阅连接，或稍后重试。' };
	}
}

export function noteSiwcFailure(error) {
	current?.failure(error);
}

export function noteSiwcSuccess(model, channel) {
	current?.success?.(model, channel);
}

function supportsCatalogEffort(model, effort) {
	if (!effort) return false;
	const entry = current?.catalog?.find?.(item => item.id === model);
	if (!entry) return true;
	return Array.isArray(entry.reasoningEfforts) && entry.reasoningEfforts.includes(effort);
}

// A subscription-only preference may pair with an ordinary non-OpenAI
// fallback. Never infer a subscription model from another provider's name.
export function subscriptionApi(session, fallback) {
	const saved = cleanFallbackApi(session);
	const backup = cleanFallbackApi(fallback);
	if (saved?.provider === 'openai') return saved;
	if (backup?.provider === 'openai') return backup;
	return saved ?? backup;
}

export function subscriptionBase(session, fallback) {
	const api = subscriptionApi(session, fallback);
	return api?.provider === 'openai' || current?.preference?.model ? api : undefined;
}

export function siwcChoice(base, channel, cfg) {
	const selected = current?.preference ?? base;
	const choice = { model: selected.model };
	if (selected.reasoningEffort !== undefined) choice.reasoningEffort = selected.reasoningEffort;
	const override = channelEffort(cfg, channel);
	if (override && supportsCatalogEffort(choice.model, override)) {
		choice.reasoningEffort = override;
	} else if (!override && channel === 'desktop-pet' && process.env.FISH_DESKTOP_LOW === '1' &&
		choice.reasoningEffort === 'medium' && supportsCatalogEffort(choice.model, 'low')) {
		// Preserve a deliberately enabled legacy override.
		choice.reasoningEffort = 'low';
	}
	return choice;
}

// Only warm the connection and catalog. Never mint a request or step ticket.
export function warmOwnerCatalog(gateway, channelId) {
	if (!current?.warmCatalog || process.env.FISH_QQ_CATALOG_WARM === '0') return;
	try {
		const brain = readOwnerBrain(gateway.getConfig?.());
		if (brain.route !== 'siwc') return;
		const binding = (gateway.ownerAnchorSession ?? gateway.desktopPetBinding).call(gateway, { remember: false });
		if (binding?.status !== 'active' || !matchesOwnerQq(binding, channelId, gateway.masterQq()) ||
			gateway.chatForSession(binding.session_id)?.channel_id !== binding.channel_id) return;
		const selected = gateway.chatModelFor(binding.channel_id, { hostDefault: true });
		if (subscriptionBase(selected, brain.fallbackApi))
			current.warmCatalog();
	} catch { /* Optional. The verified route still runs in full. */ }
}

export async function canUseSiwc(options) {
	if (!current || !options.model ||
		!['qq', 'bili', 'web', 'desktop-pet', 'room', 'qq-casual', 'qq-video', 'qq-draw'].includes(options.channel) || options.signal?.aborted) return false;
	return current.ready(options.signal, options.trace, options);
}

function issue({ signal, sessionId, model, reasoningEffort, purpose }, validate) {
	const ticket = { sessionId, model, reasoningEffort, purpose, validate, service: current,
		generation: current.generation, preference: current.preference };
	tickets.set(signal, ticket);
	return () => { if (tickets.get(signal) === ticket) tickets.delete(signal); };
}

export function markSiwcStep(options, validate) {
	const { signal, sessionId, provider, model, purpose } = options;
	if (!current || !signal || signal.aborted || !sessionId || provider !== 'chatgpt-siwc' ||
		!model || purpose !== undefined) return () => {};
	return issue(options, validate);
}

// Only a fresh marker observed in this runtime authorizes a summary. A stale
// marker restored from disk, a copied session ID or a purpose is insufficient.
export function installSiwcSummaryGate(ctx) {
	const compactions = new WeakMap();
	ctx.on('session/event', (session, event) => {
		const start = event.type === 'compaction/start' && event.data?.compactionId;
		if (!start && event.type !== 'compaction/end' && event.type !== 'compaction/summary' &&
			event.type !== 'turn/end' && event.type !== 'session/end-seed') return;
		const previous = compactions.get(session);
		if (start) compactions.set(session, { used: false });
		else compactions.delete(session);
		// Also interrupt projection or transport after the ticket was consumed.
		previous?.controller?.abort();
	});
	return async (session, options, validate, controller) => {
		const marker = compactions.get(session);
		if (!marker || marker.used || session.id !== options.sessionId) return;
		marker.used = true;
		marker.controller = controller;
		const grant = await authorizeSiwcSummary(options, () => compactions.get(session) === marker && validate() === true);
		if (!grant?.revoke) return grant;
		return { valid: grant.valid, revoke() { marker.controller = undefined; grant.revoke(); } };
	};
}

// An explicit summary grant is independent of the original step. Pin the
// connection before asynchronous credential/catalog refresh, then check the
// owner proof again when the adapter consumes its one-use ticket.
async function authorizeSiwcSummary(options, validate) {
	const { signal, sessionId, provider, model, purpose } = options;
	if (!signal || signal.aborted || !sessionId || provider !== 'chatgpt-siwc' || !model ||
		purpose !== 'compaction' || tickets.has(signal) || !validate()) return;
	if (!current) return { unavailable: true };
	const service = current;
	const { generation, preference, connection, enabled } = service;
	const valid = () => current === service && service.generation === generation &&
		service.preference === preference && service.connection === connection &&
		service.enabled === enabled && !signal.aborted && validate();
	let ready;
	try {
		ready = await service.ready(signal, undefined, { model, reasoningEffort: options.reasoningEffort, channel: 'summary' });
	} catch (error) {
		if (valid()) service.failure(error);
	}
	if (!valid() || tickets.has(signal)) return;
	if (ready !== true) return { unavailable: true };
	return { valid, revoke: issue(options, valid) };
}

export function consumeSiwcStep(service, options) {
	const ticket = tickets.get(options.signal);
	tickets.delete(options.signal);
	return !!ticket && !options.signal.aborted && current === service &&
		ticket.service === service && ticket.generation === service.generation && ticket.preference === service.preference &&
		ticket.sessionId === options.sessionId && options.provider === 'chatgpt-siwc' &&
		options.model === ticket.model && options.reasoningEffort === ticket.reasoningEffort &&
		options.purpose === ticket.purpose && (!ticket.validate || ticket.validate());
}


// Keep the same consent across attachment admission, subscription and API retries.
// Initial unavailability, catalog refreshes and cooldown are not revocations.
export function captureBackgroundGrant() {
	const service = current;
	if (!service) return () => !current;
	const { generation, connection, enabled, connected, preference } = service;
	return () => current === service && service.generation === generation && service.connection === connection &&
		service.enabled === enabled && service.connected === connected && service.preference === preference;
}

// Policy and owner binding belong to the calling task. Each invocation gets
// its own signal and a single-use ticket, independent of a foreground turn.
export async function backgroundSiwcCall({ feature, task, model, reasoningEffort, cache = true,
	systemPrompt, content, signal, timeoutMs = 120_000, authorized, source, onSend } = {}) {
	const service = current;
	if (!service || typeof authorized !== 'function' || signal?.aborted ||
		![feature, task, model].every(x => typeof x === 'string' && x.trim()) ||
		!Array.isArray(content) || !content.length || !Number.isSafeInteger(timeoutMs) ||
		timeoutMs <= 0 || timeoutMs > 2_147_483_647) return null;
	if (!content.every(b => b?.type === 'text' ? typeof b.text === 'string' :
		b?.type === 'image' && !b.offloaded && b.attachment?.attachmentId)) return null;
	const unchanged = captureBackgroundGrant();
	const deadline = AbortSignal.timeout(timeoutMs);
	const stop = signal ? AbortSignal.any([signal, deadline]) : deadline;
	const allowed = () => !stop.aborted && unchanged() && service.enabled === true && service.connected === true &&
		!(service.cooldownUntil > Date.now()) && authorized() === true;

	let revoke;
	async function dispatch() {
		if (!allowed() || await service.ready(stop) !== true || !allowed()) return null;
		const images = content.some(b => b.type === 'image');
		const selected = selectBackgroundModel(service, model, reasoningEffort, images);
		const valid = () => allowed() && supportsBackgroundModel(service, selected, images);
		if (!selected || !valid()) return null;
		const messages = [];
		if (typeof systemPrompt === 'string' && systemPrompt.trim()) {
			messages.push({ role: 'system', content: [{ type: 'text', text: systemPrompt }] });
		}
		messages.push({ role: 'user', content });
		const options = {
			provider: 'chatgpt-siwc', purpose: 'fish-bg', ...selected, signal: stop, messages,
			...(cache === true ? { sessionId: 'fish-bg:' + JSON.stringify([feature, task, selected.model, selected.reasoningEffort]) } : {})
		};
		let consumed = false;
		revoke = issue(options, () => (consumed = valid()));
		onSend?.(selected);
		const reply = await readBackgroundReply(service.adapter.stream(options, valid), () => consumed && valid());
		if (!reply || !valid()) return null;
		service.success?.(selected.model, 'background', source);
		return { ...reply, model: selected.model };
	}

	// A shared catalog refresh may outlive this caller's shorter deadline.
	const cancelled = Promise.withResolvers();
	const cancel = () => cancelled.resolve(null);
	stop.addEventListener('abort', cancel, { once: true });
	try {
		return await Promise.race([dispatch(), cancelled.promise]);
	} catch {
		return null;
	} finally {
		stop.removeEventListener('abort', cancel);
		revoke?.();
	}
}

export function companionModel(cfg, ownerModel) {
	// Borrow only a saved model name and effort. The destination remains
	// SIWC. Never pick the first catalog entry or a fixed model family.
	const base = ownerModel?.provider === 'openai' ? ownerModel : readOwnerBrain(cfg).fallbackApi;
	const selected = siwcChoice(base?.provider === 'openai' ? base : {}, 'companion', cfg);
	const provider = 'chatgpt-siwc';
	if (!selected.model) return { provider };
	const levels = current?.catalog?.find(item => item.id === selected.model)?.reasoningEfforts;
	const effort = selected.reasoningEffort ?? (levels?.includes('medium') ? 'medium' : levels?.[0]);
	return { provider, model: selected.model, ...(effort ? { reasoningEffort: effort } : {}) };
}

// Health is a local snapshot. The start gate can refresh the catalog, but
// never transmits a frame or a chat prompt. Keep the same connection per share.
export function companionSiwcStatus(config, ownerModel) {
	const selected = companionModel(config, ownerModel);
	const entry = current?.catalog?.find(item => item.id === selected.model);
	const code = !current ? 'siwc_not_loaded'
		: !current.connected ? 'siwc_disconnected'
		: !current.enabled ? 'siwc_not_enabled'
		: current.cooldownUntil > Date.now() ? 'siwc_cooldown'
		: !selected.model ? 'siwc_choice_required'
		: !current.modelReady && current.catalogUntil === 0 ? 'siwc_catalog_pending'
		: !entry ? 'siwc_model_unavailable'
		: entry.imageInput !== true ? 'vision_unsupported'
		: selected.reasoningEffort && !supportsCatalogEffort(selected.model, selected.reasoningEffort) ? 'siwc_effort_unavailable'
		: undefined;
	return { ...selected, available: !code, code };
}

export async function prepareCompanionSiwc(config, signal, ownerModel) {
	const service = current;
	const initial = companionSiwcStatus(config, ownerModel);
	if (!siwcSummaryAvailable() || !initial.model) return initial;
	const { generation, connection, preference } = service;
	const same = () => service === current && generation === service.generation &&
		connection === service.connection && preference === service.preference;
	let ready;
	try { ready = await service.ready(signal); }
	catch { ready = false; }
	if (signal.aborted || !same()) return { available: false, code: 'share_route_changed' };
	const status = companionSiwcStatus(config, ownerModel);
	if (!status.available) return status;
	if (!ready || !service.supports?.(status)) return { ...status, available: false, code: 'siwc_unavailable' };
	return { ...status, valid: () => same() && service.connected && service.enabled };
}

// A manual question can receive a request-scoped desktop capability. Observation
// and summaries always stay tool-free, including on an incorrectly wired caller.
export async function companionSiwc({ sessionId, kind, system, text, jpeg, historyJpeg, signal, validate, computer, config, ownerModel, onSend }) {
	const service = current;
	const denied = () => new Error('Screen companion subscription unavailable');
	if (!service?.enabled || !service.connected || !signal || signal.aborted || !sessionId ||
		typeof validate !== 'function' || !validate() || !text || !system) throw denied();
	const { generation, preference, connection } = service;
	const valid = () => service === current && service.enabled && service.connected &&
		service.generation === generation && service.preference === preference && service.connection === connection &&
		!signal.aborted && !(service.cooldownUntil > Date.now()) && validate() === true;
	const selected = companionModel(config, ownerModel);
	if (!selected.model || !valid() || !await service.ready(signal, undefined, { ...selected, channel: 'companion' }) || !valid()) throw denied();
	const desktop = kind === 'CHAT' || kind === 'DETAIL' ? computer : undefined;
	const canRun = !!jpeg && desktop?.enabled === true;
	const maxCalls = 5;
	// A change of turn permissions must not rewrite the system or tools prefix.
	const { companionContent } = await import('./companion-frames.js');
	const { content, images } = await companionContent({ kind, jpeg, historyJpeg,
		text: desktop && !canRun ? '本轮只聊天，不调用电脑工具。\n' + text : text }, valid);
	const fullSystem = desktop ? system + '\n' + desktop.instruction : system;
	// Match DSH main sessions: send static rules as leading system/developer message
	// instead of body.instructions so SIWC prompt caching can hit the stable prefix.
	const messages = [
		{ role: 'system', content: [{ type: 'text', text: fullSystem }] },
		{ role: 'user', content },
	];
	const calls = new Set();
	let phase = 'request';
	let step = 0, metric;
	try {
		for (const [ref, bytes] of images) frames.set(ref, 'data:image/jpeg;base64,' + bytes.toString('base64'));
		for (;;) {
			if (!valid()) throw denied();
			const options = { ...selected, sessionId: 'desktop-companion:' + sessionId,
				purpose: 'desktop-companion', signal: AbortSignal.any([signal]),
				messages: [...messages],
				...(desktop ? { tools: desktop.catalog } : {}) };
			const revoke = issue(options, valid);
			const blocks = [];
			let finish;
			phase = calls.size ? 'followup' : 'request';
			metric = companionStep(kind, ++step, options.tools?.length ?? 0);
			try {
				const stream = service.adapter.stream(options);
				onSend?.(selected.model);
				for await (const chunk of stream) {
					metric.chunk(chunk);
					signal.throwIfAborted();
					if (chunk.type === 'block-end') blocks[chunk.index] = chunk.block;
					if (chunk.type === 'finish') finish = chunk;
				}
			} finally { revoke(); metric.streamClosed(); }
			if (!valid()) throw denied();
			const pending = blocks.filter(block => block?.type === 'tool-call');
			if (canRun && finish?.reason?.kind === 'tool-calls' && pending.length) {
				if (calls.size + pending.length > maxCalls) throw denied();
				// Keep the complete assistant turn in memory so SIWC can match
				// native tool calls and reasoning to the provider's replay slots.
				messages.push({ role: 'assistant', content: blocks.filter(Boolean),
					source: { provider: selected.provider, model: selected.model, replayState: finish.replayState } });
				for (const call of pending) {
					if (!call.id || calls.has(call.id) || !valid()) throw denied();
					calls.add(call.id);
					phase = 'dispatch';
					let failed = false;
					const output = await desktop.run(call, signal, valid, () => { failed = true; });
					if (failed) metric.toolFailed();
					if (calls.size === maxCalls) output.push({ type: 'text', text: '本轮操作次数已用完，请根据已取得的结果直接回答，不再调用工具。' });
					messages.push({ role: 'tool', toolCallId: call.id, content: output });
				}
				metric.end('ok');
				metric = undefined;
				if (!valid() || !await service.ready(signal, undefined, { ...selected, channel: 'companion' })) throw denied();
				continue;
			}
			if (finish?.reason?.kind !== 'stop' || pending.length) throw denied();
			// Do not display intermediate commentary or reasoning as a pet reply.
			const answer = blocks.map((block, i) => block?.type === 'text' &&
				finish.replayState?.blocks?.[i]?.item?.phase !== 'commentary' ? block.text : '').filter(Boolean).join('\n').trim();
			if (!answer) throw denied();
			service.success?.(selected.model, 'companion');
			metric.end('ok');
			return answer;
		}
	} catch (error) {
		metric?.end(signal.aborted ? 'aborted' : 'failed');
		// Error messages may include user input or command arguments. Keep only
		// a short failure code and source location to diagnose broken transports.
		if (desktop && !signal.aborted) {
			const code = String(error?.code || error?.name || '');
			const location = String(error?.stack || '').split('\n').slice(1, 4)
				.map(line => line.match(/([\w.-]+\.[cm]?js:\d+:\d+)/)?.[1]).filter(Boolean);
			console.warn('[desktop-pet] terminal failed', phase, calls.size,
				/^[a-z0-9_]{1,40}$/i.test(code) ? code : 'error', location.join(' '));
		}
		throw error;
	} finally {
		for (const ref of images.keys()) frames.delete(ref);
	}
}
