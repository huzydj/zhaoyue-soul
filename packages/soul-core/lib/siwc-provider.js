// Fish Soul's private adapter. Every inference requires a one-use gate ticket.
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { aborted } from 'node:util';
import { importDshPackage } from './hostdeps.mjs';
import { timingFor } from './qq-timing.js';
import { registerSiwc, consumeSiwcStep, resolveCompanionImage } from './siwc-gate.js';
import { siwcCacheHints } from './siwc-cache.js';
import { limitSiwcImages, siwcImageExcess } from './siwc-images.js';
import { forwardMainCallback, mainForwardTarget } from './siwc-forward.js';
import { SiwcAuth, ConnectionStore, ChatGPTSiwcAdapter, confirmedResponses, connectionId } from './siwc-runtime.js';

const { credentialKey } = await importDshPackage('dsh-credentials');
const { CONTEXT_WINDOW_EXCEEDED_CODE, LlmError, resolveImageAttachmentAccess } = await importDshPackage('dsh-llm');
const policyKey = credentialKey('chatgpt-siwc', 'fish-soul-confirmation');
const weeklyPercent = 20;
const scope = 'chatgpt.tokens.use.direct';
const granted = state => state.credential?.grantedScopes.includes(scope) === true;
const denied = () => new LlmError('本轮未启用个人订阅。', 'SIWC_GATE_CLOSED');
const failure = error => ({ ok: false, error });
const limitMessage = 'ChatGPT 返回用量上限，请在 ChatGPT 核对应用和账户额度。若启用 API 回退，可能产生额外费用。';
const validTime = value => Number.isSafeInteger(value) && value > 0 && value <= 8640000000000000;
const noticeResults = new Set(['sent', 'muted', 'failed']);
const hour = 3600_000;

function pressureTrace(signal) {
	const trace = timingFor(signal);
	if (trace?.values.pressure != null && trace.values.pressureEnd == null) return trace;
}

// Dispatch quota limit alerts via the generic extension notice hook.
// No prompt, account identifier, provider error or response body crosses this boundary.
function notifyOwner(ctx, at) {
	return ctx.get('fishSoulGateway')?.extensions.emitNotice('siwc-limit', { limitAt: at, message: limitMessage });
}

const modelId = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(value);
const effortId = value => typeof value === 'string' && /^[a-z][a-z0-9_-]{0,23}$/.test(value);

// The choice belongs to the instance. Availability still depends on the
// current catalog. Keep a missing model visible instead of inheriting an API.
function savedChoice(choice) {
	if (!modelId(choice?.model)) return null;
	if (choice.reasoningEffort === undefined) return { model: choice.model };
	if (!effortId(choice.reasoningEffort)) return null;
	return { model: choice.model, reasoningEffort: choice.reasoningEffort };
}

// Keep only model capabilities from the adapter's visibility=list entries.
function modelChoices(models) {
	const catalog = [];
	const seen = new Set();
	for (const { id, reasoning, imageInput } of models) {
		if (!modelId(id) || seen.has(id)) continue;
		seen.add(id);
		const efforts = reasoning?.efforts ?? [];
		const reasoningEfforts = efforts.map(e => e.id).filter(effortId);
		if (efforts.length && !reasoningEfforts.length) continue;
		catalog.push({ id, reasoningEfforts, ...(imageInput !== undefined ? { imageInput } : {}) });
	}
	return catalog;
}

export const name = 'fish-siwc';
export const inject = ['credentials', 'llm', 'profileContext', 'attachments', 'sessions'];

// Reuse the authenticated catalog and ticket check. Keep the background HTTP
// transport out of the owner's socket pool, durable replay and capability state.
class BackgroundAdapter extends ChatGPTSiwcAdapter {
	constructor(host, valid) {
		const deps = host.dependencies;
		let sent = false;
		super({
			...deps, websocket: false, confirmedResponses: undefined, imageAccess: undefined,
			connection(signal, rejected) {
				if (rejected || !valid()) throw denied();
				return deps.connection(signal);
			},
			image(block, signal) {
				if (!valid()) throw denied();
				return deps.image(block, signal);
			},
			fetch(url, init) {
				// This is after credential lookup, attachment reads and request projection.
				if (sent || init.signal?.aborted || !valid()) throw denied();
				sent = true;
				return host.fetcher(url, init);
			}
		});
		this.host = host;
	}

	catalog(...args) { return this.host.catalog(...args); }
}

class FishAdapter extends ChatGPTSiwcAdapter {
	// Do not expose an independently selectable route to titles, workers, etc.
	async listModels() { return []; }

	// DSH prices the last routed model before the next request is admitted.
	// Let a startup/QQ refresh populate the adapter before using a cold or
	// expired catalog, since the routed window can change on refresh.
	// A cancelled lookup must not cancel the shared fetch or cross a login.
	async catalog(connection, refresh = false, signal) {
		const pending = !refresh && this.dependencies.pendingCatalog();
		if (refresh || (!pending && this.catalogs.has(connection.id))) return super.catalog(connection, refresh, signal);
		const trace = pressureTrace(signal);
		trace?.mark('pressureCatalog');
		try {
			if (pending) {
				const stop = signal ? AbortSignal.any([connection.signal, signal]) : connection.signal;
				await Promise.race([pending, aborted(stop, pending)]);
				stop.throwIfAborted();
			}
			// Retry a failed prefetch under this caller's own signal.
			return await super.catalog(connection, false, signal);
		} finally { trace?.mark('pressureCatalogEnd'); }
	}

	async *background(options, valid) {
		if (typeof valid !== 'function' || !valid() ||
			siwcImageExcess(options.messages)) throw denied();
		const adapter = new BackgroundAdapter(this, valid);
		try { yield* adapter.stream(options); }
		finally { adapter.dispose(); }
	}

	stream(options, valid) {
		if (options.purpose === 'fish-bg') return this.background(options, valid);
		const messages = limitSiwcImages(options.messages);
		return super.stream(messages === options.messages ? options : { ...options, messages });
	}
}

export class FishSubscription {
	generation = 0;
	lifetime = new AbortController();
	pending = null;
	confirmationId = '';
	enabled = false;
	preference = null;
	observation = null;
	connected = false;
	modelReady = false;
	catalog = [];
	catalogUntil = 0;
	cooldownUntil = 0;
	error = '';
	operations = Promise.resolve();

	constructor(ctx, { auth = new SiwcAuth(), fetch, websocket, forward = forwardMainCallback, notifyLimit } = {}) {
		const dir = ctx.profileContext.dir;
		if (ctx.credentials.spec?.filename !== join(dir, 'chatgpt-siwc-local', '.credentials.yaml'))
			throw new Error('SIWC 必须使用独立本机凭据目录。');
		this.credentials = ctx.credentials;
		this.notifyLimit = notifyLimit;
		this.ctx = ctx;
		this.auth = auth;
		this.forward = forward;
		this.store = new ConnectionStore(ctx.credentials, dir, auth);
		this.adapter = new FishAdapter({
			sessionScope: dir, fetch, websocket,
			pendingCatalog: () => this.refreshing ?? (!this.warming?.done && this.warming?.result),
			connection: async (signal, rejected) => {
				if (!this.connected) throw denied();
				const lifetime = this.lifetime.signal;
				const combined = signal ? AbortSignal.any([signal, lifetime]) : lifetime;
				const trace = pressureTrace(signal);
				trace?.mark('pressureConnection');
				try {
					const info = await this.connectionFor(combined, rejected);
					if (info.id !== this.connection || combined.aborted) throw denied();
					return { ...info, signal: lifetime };
				} finally { trace?.mark('pressureConnectionEnd'); }
			},
			enhancements: siwcCacheHints,
			authorize: async (options, identity) => {
				if (!consumeSiwcStep(this, options) || identity.id !== this.connection ||
					!this.enabled || !this.supports(options) || this.cooldownUntil > Date.now()) throw denied();
			},
			confirmedResponses: (options, context, observe) => options.purpose === 'desktop-companion'
				? undefined : confirmedResponses(ctx.sessions, options, context, observe),
			image: async (block, signal) => {
				const inline = resolveCompanionImage(block.attachment, true);
				if (inline) return inline;
				const image = await ctx.attachments.readImage(block.attachment, signal);
				return 'data:' + image.ref.mediaType + ';base64,' + Buffer.from(image.data).toString('base64');
			},
			imageAccess: ref => resolveCompanionImage(ref) ? undefined : resolveImageAttachmentAccess(ctx.attachments,
				path => ctx.get('fs')?.processPathFromHostPath(path), ref),
			onError: (error, connection) => {
				if (connection?.id === this.connection) this.failure(error);
			}
		});
	}

	get health() { return this.ctx?.get?.('fishSoulGateway')?.siwcHealth; }

	// Renewal may fail while a cached catalog is still fresh. Report the
	// credential error at the source, before a transport wraps it as AUTH.
	async connectionFor(signal, rejected) {
		try { return await this.store.connection(signal, rejected); }
		catch (error) {
			if (!signal.aborted && (error?.code === 'invalid_grant' || error?.code === 'access_denied')) {
				this.health?.fail('auth');
				this.connected = this.enabled = false;
				this.error = 'ChatGPT 授权已失效，请重新登录。';
			}
			throw error;
		}
	}

	async init() {
		const state = await this.store.read();
		this.connected = granted(state);
		this.connection = connectionId(state);
		this.epoch = state.grantEpoch;
		const saved = (await this.credentials.readRecord(policyKey))?.payload;
		this.confirmedBefore = saved?.percent === weeklyPercent;
		this.enabled = this.connected && this.confirmedBefore &&
			saved.connection === this.connection && saved.epoch === state.grantEpoch;
		this.preference = savedChoice(saved?.preference);
		const obs = this.enabled && saved.observation;
		if (validTime(obs?.since)) {
			this.observation = { since: obs.since };
			if (validTime(obs.firstLimitAt) && obs.firstLimitAt >= obs.since) {
				const lastLimitAt = validTime(obs.lastLimitAt) && obs.lastLimitAt >= obs.firstLimitAt
					? obs.lastLimitAt : obs.firstLimitAt;
				Object.assign(this.observation, { firstLimitAt: obs.firstLimitAt, lastLimitAt });
			}
			if (validTime(obs.blockedAt)) {
				this.observation.blockedAt = obs.blockedAt;
				if (obs.blockedAt + hour > Date.now()) {
					this.cooldownUntil = obs.blockedAt + hour;
					this.error = limitMessage;
				}
			}
			if (obs.notice) this.observation.notice = noticeResults.has(obs.notice) ? obs.notice : 'unknown';
			this.reconcileQuota(this.health?.status().lastSuccessAt);
		}
		if (this.connected) this.confirmationId = randomUUID();
		if (state.credential && !this.connected) this.error = '登录时未授权使用 ChatGPT 计划，请重新连接。';
	}

	// A later inference proves the saved quota latch has already cleared.
	// Preserve historical usage and any unrelated cooldown or error.
	reconcileQuota(lastSuccessAt) {
		const blockedAt = this.observation?.blockedAt;
		if (!blockedAt || !validTime(lastSuccessAt) || blockedAt >= lastSuccessAt) return;
		delete this.observation.blockedAt;
		if (this.cooldownUntil === blockedAt + hour) this.cooldownUntil = 0;
		if (this.error === limitMessage) this.error = '';
	}

	get mainForwardConfigured() {
		return this.forward !== forwardMainCallback || !!mainForwardTarget();
	}

	status() {
		return { available: true, mainForwardConfigured: this.mainForwardConfigured, connected: this.connected, pending: !!this.pending, enabled: this.enabled,
			weeklyPercent, confirmedBefore: this.confirmedBefore, confirmationId: this.confirmationId, modelReady: this.modelReady, catalog: structuredClone(this.catalog),
			preference: this.preference && { ...this.preference }, observation: this.observation && { ...this.observation },
			limitNoticeEnabled: !!this.health?.status().qqConfigured, cooldownUntil: this.cooldownUntil, error: this.error };
	}

	supports({ model, reasoningEffort }) {
		const selected = this.catalog.find(item => item.id === model);
		if (!selected || !this.modelReady || Date.now() >= this.catalogUntil) return false;
		// DSH materializes a provider default during preparation. Never switch
		// the chosen effort implicitly when the two providers' defaults differ.
		return selected.reasoningEfforts.length ? selected.reasoningEfforts.includes(reasoningEffort)
			: reasoningEffort === undefined;
	}

	saveObservation(obs) {
		return this.serial(async () => {
			if (this.observation !== obs || !this.enabled) return false;
			await this.credentials.modifyRecord(policyKey, async record => {
				const saved = record?.payload;
				if (saved?.connection !== this.connection || saved.epoch !== this.epoch || saved.observation?.since !== obs.since ||
					saved.percent !== weeklyPercent) throw denied();
				return { kind: 'grant', payload: { ...saved, observation: { ...obs } } };
			});
			return true;
		}).catch(() => {
			console.warn('[fish-siwc] 未能保存触限状态，请核对本机回执。');
			return false;
		});
	}

	// Both the adapter and the retry hook can report one refusal. Record
	// the latch before sending and rearm only after successful inference.
	recordLimit(at) {
		const obs = this.observation;
		if (!this.enabled || !obs || (obs.blockedAt && at < obs.blockedAt + hour)) return;
		const notify = !obs.blockedAt && this.notifyLimit;
		obs.firstLimitAt ??= at;
		obs.blockedAt = obs.lastLimitAt = at;
		if (notify) obs.notice = 'pending';
		console.warn('[fish-siwc] subscription_sharing_usage_limit_exceeded');
		this.noticeJob = this.saveObservation(obs).then(async saved => {
			if (!notify || this.observation !== obs || !this.enabled) return;
			let result;
			try { if (saved) result = await notify(at); } catch { /* Private helper errors stay local. */ }
			obs.notice = noticeResults.has(result) ? result : 'failed';
			console.info('[fish-siwc] extension limit notice ' + obs.notice);
			if (saved) await this.saveObservation(obs);
		});
	}

	success(model, channel, source) {
		if (!this.enabled || Date.now() < this.cooldownUntil) return;
		this.health?.success(model, channel, source);
		if (!this.observation?.blockedAt) return;
		delete this.observation.blockedAt;
		void this.saveObservation(this.observation);
	}

	failure(error) {
		if (!this.enabled || error?.code === CONTEXT_WINDOW_EXCEEDED_CODE) return;
		this.warming = undefined;
		const code = error?.providerCode || error?.message;
		const unavailable = /\bsubscription_sharing_usage_unavailable\b/.test(code);
		const quota = !unavailable && (error?.code === 'QUOTA' || /\bsubscription_sharing_usage_limit_exceeded\b/.test(code));
		const now = Date.now();
		if (quota) this.recordLimit(now);
		this.health?.fail(quota ? 'quota' : error?.code === 'SIWC_MODEL_UNAVAILABLE' ? 'catalog' : 'temporary');
		const until = now + (quota ? hour : 300_000);
		if (until < this.cooldownUntil) return;
		this.cooldownUntil = until;
		this.error = quota ? limitMessage : unavailable ? '暂时无法核对订阅用量，稍后重试。' : '订阅暂不可用，稍后重试。';
		this.catalogUntil = 0;
	}

	// Stage only a result, never a grant or a ready flag. A speculative
	// failure must not trip cooldown or change the fallback route.
	warmCatalog() {
		const now = Date.now();
		if (!this.connected || !this.enabled || this.pending || this.refreshing ||
			this.cooldownUntil > now || this.warming?.until > now) return;
		const signal = AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(8000)]);
		// A fresh directory can outlast the current access token. Give the
		// store a chance to rotate it during batching. Never cache a grant or
		// skip the independent checks at pressure, admission and dispatch.
		if (this.catalogUntil > now) {
			if (this.modelReady) void this.connectionFor(signal).catch(() => {});
			return;
		}
		const job = { until: now + 35000, done: false };
		this.warming = job;
		job.result = Promise.resolve().then(() => {
			signal.throwIfAborted();
			return this.adapter.refreshModels(signal);
		}).then(models => {
			job.done = true;
			job.fetchedAt = Date.now();
			return models;
		}).catch(() => {
			if (this.warming === job) this.warming = undefined;
			return null;
		});
	}

	// /models does not perform inference. Check the live catalog before first
	// use after restart and before accepting any confirmation of a plan limit.
	async refresh(trace, allowWarm = false) {
		if (!this.connected) return false;
		if (this.refreshing) return this.refreshing;
		const generation = this.generation;
		this.refreshing = (async () => {
			try {
				const budget = AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(8000)]);
				const job = this.warming;
				this.warming = undefined;
				let models, fetchedAt;
				if (allowWarm && job?.until > Date.now()) {
					trace?.mark(job.done ? 'warmHit' : 'warmJoin');
					models = await job.result;
					if (models) fetchedAt = job.fetchedAt;
				}
				if (generation !== this.generation) return false;
				if (!models) models = await this.adapter.refreshModels(budget);
				if (generation !== this.generation) return false;
				this.catalog = modelChoices(models);
				this.modelReady = this.catalog.length > 0;
				this.catalogUntil = (fetchedAt ?? Date.now()) + 600_000;
				if (!this.modelReady) {
					this.error = '当前 ChatGPT 账号的模型目录为空，请核对账号并刷新模型。';
					if (this.enabled) this.health?.fail('catalog');
				} else if (Date.now() >= this.cooldownUntil) this.error = '';
				return this.modelReady;
			} catch (error) {
				if (generation === this.generation) {
					this.modelReady = false;
					this.catalog = [];
					this.failure(error);
					const state = await this.store.read();
					if (generation === this.generation && !granted(state)) {
						if (this.enabled) this.health?.fail('auth');
						this.connected = this.enabled = false;
						this.error = 'ChatGPT 连接已失效，请重新登录。';
					}
				}
				return false;
			} finally {
				if (generation === this.generation) this.refreshing = undefined;
			}
		})();
		return this.refreshing;
	}

	async ready(signal, trace, choice) {
		if (!this.connected || !this.enabled || signal?.aborted || this.cooldownUntil > Date.now()) return false;
		const generation = this.generation;
		if (Date.now() >= this.catalogUntil) {
			trace?.mark('catalog');
			await this.refresh(trace, true);
			trace?.mark('catalogEnd');
		} else if (this.modelReady) {
			// Renew before DSH commits to prepareCall. A failed preparation cannot
			// go through the normal stream retry handler.
			const lifetime = this.lifetime.signal;
			const combined = AbortSignal.any([lifetime, AbortSignal.timeout(8000), ...(signal ? [signal] : [])]);
			try {
				if ((await this.connectionFor(combined)).id !== this.connection) return false;
			} catch (error) {
				if (!signal?.aborted && !lifetime.aborted) this.failure(error);
				return false;
			}
		}
		if (generation !== this.generation || !this.enabled || !this.modelReady || signal?.aborted ||
			Date.now() < this.cooldownUntil) return false;
		if (!choice || this.supports(choice)) return true;
		this.health?.fail('catalog', choice.channel);
		return false;
	}

	async clearConfirmation() {
		// Replace the whole policy in one write. No account, confirmation,
		// quota observation or epoch may survive a pause or a new login.
		const preference = savedChoice(this.preference);
		if (!preference) return this.credentials.deleteRecord(policyKey);
		await this.credentials.modifyRecord(policyKey, async () => ({ kind: 'grant', payload: { preference } }));
	}

	reset() {
		this.generation++;
		this.warming = undefined;
		this.enabled = false;
		this.observation = null;
		this.pending?.cancel();
		this.pending = null;
		this.lifetime.abort();
		this.lifetime = new AbortController();
		this.adapter.resetConnections();
		this.adapter.clearModels();
		this.confirmationId = randomUUID();
		this.modelReady = false;
		this.catalog = [];
		this.catalogUntil = 0;
		this.error = '';
		this.refreshing = undefined;
	}

	serial(fn) {
		const result = this.operations.then(fn);
		this.operations = result.catch(() => {});
		return result;
	}

	async login(target) {
		if (target !== undefined && target !== 'main') return failure('未知登录设备。');
		if (target === 'main' && !this.mainForwardConfigured)
			return failure('未配置主力机自动转发，请在网关所在电脑登录或手动转发。');
		if (this.pending || this.connected) return failure('请先取消本次登录或断开原连接。');
		this.reset();
		const signal = this.lifetime.signal;
		const hostId = await this.store.hostId();
		const saved = await this.store.returningRegistration();
		// Never put identity hints, credentials or a user's email in the UI.
		const registration = saved && { issuer: saved.issuer, subject: saved.subject, issuedClientId: saved.issuedClientId, hostId: saved.hostId };
		const attempt = await this.auth.beginSignIn({ hostId, registration, signal });
		const url = new URL(attempt.authorizationUrl);
		if (!registration) url.searchParams.set('agent_name_hint', 'Zhaoyue Soul');
		const callback = new URL(url.searchParams.get('redirect_uri'));
		if (url.origin !== 'https://auth.openai.com' || callback.href !== `http://127.0.0.1:${callback.port}/auth/callback` ||
			!callback.port || url.searchParams.has('id_token_hint') || url.searchParams.has('login_hint')) {
			attempt.cancel();
			return failure('授权地址无效。');
		}
		const port = Number(callback.port);
		let stop, finished = false;
		const lost = () => {
			if (finished || this.pending !== attempt) return;
			this.pending = null;
			this.error = '主力机转发已断开，请重新连接或选「其他电脑」。';
			attempt.cancel();
		};
		this.pending = attempt;
		// On success, allow the browser's final HTTP response to drain over SSH.
		// A cancelled attempt must release its listener and tunnel immediately.
		const finish = () => {
			finished = true;
			if (!stop) return;
			if (this.pending !== attempt) stop();
			else setTimeout(stop, 1000).unref();
		};
		void attempt.completion.then(finish, finish);
		void attempt.completion.then(value => this.serial(async () => {
			if (this.pending !== attempt) return;
			if (!value.grantedScopes.includes(scope)) {
				this.error = '请在登录时允许当前伙伴应用使用 ChatGPT 计划。';
				this.pending = null;
				return;
			}
			await this.clearConfirmation();
			await this.store.connect(value);
			await this.store.update(state => { state.allowBackground = false; });
			await this.init();
			await this.refresh();
			this.pending = null;
		})).catch(() => {
			if (this.pending === attempt) {
				this.pending = null;
				this.error = '未完成登录或授权已超时，请重新连接。';
			}
		});
		if (target === 'main') {
			try {
				stop = await this.forward(port, signal, lost);
			} catch {
				if (this.pending === attempt) {
					this.pending = null;
					attempt.cancel();
				}
				return failure('主力机回调未接通，请检查主力机是否在线。');
			}
			if (finished || signal.aborted || this.pending !== attempt) {
				stop();
				return failure('本次登录已结束，请重试。');
			}
		}
		return { ok: true, siwc: this.status(), authorizationUrl: url.href, port, forwarded: !!stop };
	}

	manage(action, body = {}) {
		return this.serial(async () => {
			switch (action) {
				case 'login': return this.login(body.target);
				case 'cancel':
					this.pending?.cancel();
					this.pending = null;
					break;
				case 'refresh':
					await this.refresh();
					break;
				case 'select': {
					if (this.pending || !this.connected || !this.enabled || !this.confirmationId ||
						body.confirmationId !== this.confirmationId) return failure('订阅状态已改变，请刷新后再选。');
					const choice = body.selection;
					let preference = null;
					if (choice !== null) {
						if (!choice || typeof choice.model !== 'string' ||
							Object.keys(choice).some(k => k !== 'model' && k !== 'reasoningEffort'))
							return failure('请选择目录中的模型与思考强度。');
						if (Date.now() >= this.catalogUntil && !await this.refresh()) return failure(this.error || '请刷新模型目录。');
						if (!this.supports(choice)) return failure('当前订阅没有这组模型和思考强度。');
						preference = { model: choice.model };
						if (choice.reasoningEffort !== undefined) preference.reasoningEffort = choice.reasoningEffort;
					}
					const state = await this.store.read();
					if (!granted(state) || connectionId(state) !== this.connection) return failure('授权已变化，请重新检查连接。');
					const same = this.preference?.model === preference?.model &&
						this.preference?.reasoningEffort === preference?.reasoningEffort;
					const observation = same && this.observation || { since: Date.now(),
						...(this.observation?.blockedAt ? { blockedAt: this.observation.blockedAt } : {}) };
					await this.credentials.modifyRecord(policyKey, async record => {
						const saved = record?.payload;
						if (saved?.connection !== this.connection || saved.epoch !== state.grantEpoch ||
							saved.percent !== weeklyPercent) throw denied();
						return { kind: 'grant', payload: { ...saved, preference, observation } };
					});
					this.preference = preference;
					this.observation = observation;
					this.confirmationId = randomUUID();
					break;
				}
				case 'enable': {
					if (this.enabled || this.pending || !this.connected || body.confirmedPercent !== weeklyPercent ||
						!this.confirmationId || body.confirmationId !== this.confirmationId)
						return failure('请在 ChatGPT 将本次授权的每周上限设为 20% 后再确认。');
					if (!await this.refresh()) return failure(this.error || '模型尚未就绪。');
					const state = await this.store.read();
					if (!granted(state) || connectionId(state) !== this.connection) return failure('授权已变化，请重新登录。');
					const observation = { since: Date.now() };
					await this.credentials.modifyRecord(policyKey, async () => ({ kind: 'grant', payload: {
						connection: this.connection, epoch: state.grantEpoch, percent: weeklyPercent, confirmedAt: observation.since,
						preference: this.preference, observation
					} }));
					this.observation = observation;
					this.epoch = state.grantEpoch;
					this.confirmationId = randomUUID();
					this.enabled = this.confirmedBefore = true;
					this.health?.start(this.status());
					break;
				}
				case 'pause':
				case 'logout':
					this.health?.pause();
					this.confirmedBefore = false;
					this.reset();
					await this.clearConfirmation();
					if (action === 'logout') {
						this.connected = false;
						const id = await this.store.activeAccountId();
						if (id && !await this.store.removeAccount(id)) this.error = '已在本机退出，请到 ChatGPT 设置复核撤销。';
					}
					break;
				default: return failure('未知操作。');
			}
			return { ok: true, siwc: this.status() };
		});
	}

	dispose() {
		this.reset();
		this.lifetime.abort();
		this.adapter.dispose();
	}
}

export async function apply(ctx) {
	const subscription = new FishSubscription(ctx, {
		notifyLimit: at => notifyOwner(ctx, at),
	});
	await subscription.init();
	ctx.llm.registerAdapter(['chatgpt-siwc'], subscription.adapter);
	const remove = registerSiwc(subscription);
	subscription.health?.start(subscription.status());
	ctx.effect(() => () => { remove(); subscription.dispose(); }, 'Zhaoyue Soul SIWC');
	console.info('[fish-siwc] 本机独立授权已加载，等待本人会话。');
	// Restore the panel's model availability after a restart. Only query the
	// catalog for an explicitly enabled connection, never send conversation data.
	if (subscription.enabled) {
		const generation = subscription.generation;
		void subscription.refresh().catch(() => false).then(ready => {
			if (generation === subscription.generation) console.info(ready
				? '[fish-siwc] 已恢复订阅优先，目录 ' + subscription.catalog.map(m =>
					m.id + (m.reasoningEfforts.length ? ' (' + m.reasoningEfforts.join('/') + ')' : '')).join(', ')
				: '[fish-siwc] 暂无可用订阅目录，请检查登录和模型状态。');
		});
	}
}
