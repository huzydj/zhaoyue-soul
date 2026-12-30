// 后台模型入口。权限、预算和供应商分别在自己的边界内处理。
import { isDeepStrictEqual } from 'node:util';
import { ApiBudgets, inferApi } from './api-inference.js';
import { apiSelection, apiModels, apiProviders, ordinaryProvider, validateApiSelection } from './model-catalog.js';
import { backgroundRule, videoWatcherEnabled } from './background-policy.js';
import { backgroundSiwcCall, captureBackgroundGrant } from './siwc-gate.js';
import { estimateTokens, ModelUsage } from './model-usage.js';
import { backgroundSource, beginModelCall } from './model-history.js';
export { FEATURES } from './background-policy.js';
export { estimateTokens } from './model-usage.js';

/**
 * 把提示词和图片拼成 DSH 的 ContentBlock[]。
 * 图片块形状沿用插件收图时的写法：{ type: 'image', data(base64), mediaType, name }。
 */
export function buildContent(prompt, images = []) {
	const content = [{ type: 'text', text: prompt }];
	for (const img of images) {
		if (!img?.data) continue;
		content.push({ type: 'image', data: img.data, mediaType: img.mediaType ?? 'image/jpeg', ...(img.name ? { name: img.name } : {}) });
	}
	return content;
}

export class LlmRouter {
	/**
	 * @param {object} deps
	 * @param {object} deps.ctx 插件上下文（取 llm / agentDefaultModel 服务）
	 * @param {import('node:sqlite').DatabaseSync} deps.db
	 * @param {() => object} deps.getConfig
	 * @param {(level: string, msg: string) => void} [deps.log]
	 */
	constructor({ ctx = {}, db, getConfig = () => ({}), log, backgroundCall = backgroundSiwcCall }) {
		Object.assign(this, { ctx, db, getConfig });
		this.log = log ?? (() => {});
		this.modelCache = new Map(); // provider → { at, models }
		this.lastError = '';
		this.budgets = new ApiBudgets(db);
		this.stats = new ModelUsage({ db, getConfig, log: this.log });
		this.backgroundCall = backgroundCall;
		this.stop = new AbortController();
	}

	close() { this.stop.abort(); }
	usage(days) { return this.stats.usage(days); }

	llm() {
		const l = this.ctx.get?.('llm') ?? this.ctx.llm;
		return l && typeof l.stream === 'function' ? l : null;
	}

	providers() { return apiProviders(this.llm()) ?? []; }

	async models(provider) {
		if (!ordinaryProvider(provider)) return [];
		const hit = this.modelCache.get(provider);
		if (hit && Date.now() - hit.at < 10 * 60_000) return hit.models;
		try {
			const models = await apiModels(this.llm(), provider);
			this.modelCache.set(provider, { at: Date.now(), models });
			return models;
		} catch { return []; }
	}

	validateSelection(sel) { return validateApiSelection(this.llm(), sel); }

	hostDefault(includeEffort = false) {
		try { return apiSelection(this.ctx.get?.('agentDefaultModel')?.currentSelection?.(), includeEffort); }
		catch { return null; }
	}

	async resolve(feature, rule = backgroundRule(this.getConfig(), feature)) {
		const providers = apiProviders(this.llm());
		const known = p => providers === null || providers.some(x => x.id === p);
		const pick = rule.api;
		if (pick && ordinaryProvider(pick.provider) && pick.model && known(pick.provider)) {
			return {
				provider: pick.provider, model: pick.model, from: 'feature',
				...(pick.reasoningEffort ? { reasoningEffort: pick.reasoningEffort } : {})
			};
		}
		if (pick && !rule.hostFallback) return null;
		const host = this.hostDefault();
		if (host && known(host.provider)) return { ...host, from: 'host' };
		if (!rule.hostFallback) return null;
		// 兼容仅提供 stream 的旧宿主。不能把已声明的订阅插件当成隐式默认模型。
		if (!pick && !this.llm()?.listProviders && !this.ctx.get?.('agentDefaultModel')) return { model: '(宿主默认)', from: 'none' };
		return null;
	}

	/** 只入库一次。订阅的分段提示和普通 API 的完整提示共用同一批已接收的图片。 */
	async promptParts(prompt, images = [], feature = 'other', strictImages = false) {
		const content = buildContent(prompt, images);
		if (!images.length) return content;
		try {
			const att = this.ctx.get?.('attachments') ?? this.ctx.attachments;
			const admitted = await att.admitPromptContent(content);
			if (admitted.filter(b => b.type === 'image').length !== images.length) throw new Error();
			return admitted;
		} catch {
			if (strictImages) throw new Error('分镜图片未完整进入附件库，不能声称已看画面');
			this.log('warn', '[fish-soul] ' + feature + ' 图片未被附件库接收，这次只看文字');
			return [content[0]];
		}
	}

	async call(prompt, opts = {}) {
		const { feature = 'other', task, images = [], strictImages = false, maxTokens = 1500,
			ownerScope, isOwnerCurrent, systemPrompt, userPrompt, thinkFallback } = opts;
		const signal = opts.signal ? AbortSignal.any([this.stop.signal, opts.signal]) : this.stop.signal;
		const cfg = this.getConfig();
		const rule = structuredClone(backgroundRule(cfg, feature, task));
		const fail = error => {
			this.lastError = error;
			if (strictImages) throw new Error(error);
			return null;
		};
		if (signal.aborted) return null;
		if (rule.route === 'off') return fail('此任务已停用模型');
		const personal = rule.eligible && ownerScope === 'owner';
		const enabled = cfg.ownerBrain?.backgroundSiwc === true;
		const grantCurrent = personal && enabled && rule.route === 'siwc' ? captureBackgroundGrant() : null;
		const current = () => {
			if (signal.aborted || (grantCurrent && !grantCurrent())) return false;
			if (personal && isOwnerCurrent && isOwnerCurrent() !== true) return false;
			const now = this.getConfig();
			return (!personal || rule.route !== 'siwc' || (now.ownerBrain?.backgroundSiwc === true) === enabled)
				&& isDeepStrictEqual(rule, backgroundRule(now, feature, task));
		};
		const record = (route, model, { usage, text, raw }) => {
			this.stats.record(rule.feature, rule.task, route, model, {
				inputTokens: usage ? Number(usage.inputTokens) || 0 : estimateTokens(prompt),
				outputTokens: usage ? Number(usage.outputTokens) || 0 : estimateTokens(raw ?? text),
				estimated: !usage, failed: !text
			});
		};
		if (!current()) return null;
		const content = opts.admittedImages ? [{ type: 'text', text: prompt }, ...opts.admittedImages]
			: await this.promptParts(prompt, images, rule.feature, strictImages);
		if (!current()) return null;

		const source = backgroundSource(rule);
		let fallbackCause = rule.route === 'siwc' ? 'siwc-ineligible' : undefined;
		if (grantCurrent) {
			const split = typeof systemPrompt === 'string' && systemPrompt.trim() && typeof userPrompt === 'string' && userPrompt.trim();
			let result, finish;
			try {
				result = await this.backgroundCall({
					source,
					onSend: choice => {
						finish = beginModelCall(this.db, source, { ...choice, route: 'siwc', provider: 'chatgpt-siwc' });
					},
					feature: rule.feature, task: rule.task ?? rule.feature, model: rule.model,
					reasoningEffort: rule.reasoningEffort === 'default' ? undefined : rule.reasoningEffort,
					cache: rule.cache, timeoutMs: rule.timeoutMs, signal, authorized: current,
					systemPrompt: split ? systemPrompt : undefined,
					content: split ? [{ type: 'text', text: userPrompt }, ...content.filter(b => b.type === 'image')] : content
				});
			} catch { /* 服务不可用，走本任务的回退策略 */ }
			if (!current()) { finish?.('cancelled'); return null; }
			finish?.(result?.text ? 'success' : 'failed');
			fallbackCause = finish ? 'siwc-failed' : 'siwc-unavailable';
			if (result?.text) {
				record('siwc', 'siwc/' + result.model, result);
				this.lastError = '';
				return result.text;
			}
			if (rule.fallback === 'none') return fail('本次个人订阅不可用，已禁用 API 回退');
		}

		const llm = this.llm();
		if (!llm) return fail('普通 API 模型未就绪');
		// 显式看图不换供应商，避免把同一张图再交给另一个付费 API。
		const apiRule = strictImages ? { ...rule, hostFallback: false } : rule;
		const target = await this.resolve(rule.feature, apiRule);
		if (!target) return fail('没有可用的普通 API 模型');
		const host = apiRule.hostFallback ? this.hostDefault() : null;
		const targets = [target];
		if (host && (host.provider !== target.provider || host.model !== target.model)) targets.push(host);
		const errors = [];
		for (const candidate of targets) {
			const hostRetry = candidate !== target || (candidate.from === 'host' && rule.api);
			let finish;
			const result = await inferApi({
				llm, target: candidate, rule, content, signal, current, budgets: this.budgets,
				onSend: () => {
					finish ??= beginModelCall(this.db, source, {
						...candidate, route: 'api', tier: hostRetry ? 'host' : grantCurrent ? 'fallback' : 'primary',
						cause: hostRetry ? 'host' : fallbackCause
					});
				},
				record: (model, reply) => record('api', model, reply), maxTokens, strictImages, thinkFallback
			});
			if (result.cancelled || !current()) { finish?.('cancelled'); return null; }
			finish?.(result.text ? 'success' : 'failed');
			if (result.text) { this.lastError = ''; return result.text; }
			errors.push(result.error);
		}
		return fail(errors.join('，'));
	}

	bound(feature) {
		return (prompt, opts = {}) => this.call(prompt, { ...opts, feature: opts.feature ?? feature });
	}

	/** 仅由已确认的主人分享调用。引用由视频桥入库，不能再当作裸 base64 上传。 */
	async watchVideo({ systemPrompt, content, signal, authorized }) {
		if (signal?.aborted || typeof authorized !== 'function' || authorized() !== true) return null;
		const [input, ...images] = content;
		if (input?.type !== 'text' || !input.text || images.some(b => b.type !== 'image' || !b.attachment?.attachmentId || b.offloaded)) return null;
		// 强制直看也可以只取抽样材料，未经配置不把成组分镜另发给付费模型。
		if (!videoWatcherEnabled(this.getConfig())) return null;
		try {
			return await this.call(systemPrompt + '\n' + input.text, {
				feature: 'videoWatch', task: 'videoWatch', ownerScope: 'owner', isOwnerCurrent: authorized,
				systemPrompt, userPrompt: input.text, admittedImages: images, strictImages: images.length > 0, signal
			});
		} catch { return null; }
	}
}
