// 聊天和后台共用 DSH 的普通 API 目录。只向调用方提供可公开的选择字段和能力信息。
export const modelIdentifier = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:/@+-]{0,191}$/.test(value);
export const ordinaryProvider = value => modelIdentifier(value) && value.toLowerCase() !== 'chatgpt-siwc';

export function apiSelection(value, includeEffort = true) {
	if (!ordinaryProvider(value?.provider) || !modelIdentifier(value.model)) return null;
	return {
		provider: value.provider, model: value.model,
		...(includeEffort && value.reasoningEffort ? { reasoningEffort: String(value.reasoningEffort) } : {})
	};
}

const chatEfforts = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
export const astraModel = /(?:^|[^a-z0-9])astra(?:$|[^a-z0-9])/i;

export function cleanChatApi(raw) {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
	const effort = String(raw.reasoningEffort ?? '').trim().toLowerCase();
	return apiSelection({
		provider: String(raw.provider ?? '').trim(), model: String(raw.model ?? '').trim(),
		reasoningEffort: chatEfforts.has(effort) ? effort : undefined
	});
}

export function cleanFallbackApi(raw) {
	const sel = cleanChatApi(raw);
	return sel && !astraModel.test(sel.model) ? sel : undefined;
}

// null 表示旧宿主没有目录能力。已声明目录为空或只列出订阅时，不猜测可调用的供应商。
export function apiProviders(llm) {
	if (typeof llm?.listProviders !== 'function') return null;
	try {
		return llm.listProviders().filter(p => ordinaryProvider(p.id ?? p.name))
			.map(p => ({ id: p.id ?? p.name, name: String(p.name ?? p.id) }));
	} catch { return []; }
}

export async function apiModels(llm, provider) {
	const list = await llm?.listModels?.(provider);
	if (!Array.isArray(list)) return [];
	return Promise.all(list.map(async m => {
		const item = { id: String(m.id), name: String(m.name ?? m.id), reasoningEfforts: null };
		try {
			const info = await llm.resolveModelInfo?.(provider, item.id);
			if (Number.isSafeInteger(info?.context?.contextWindow)) item.contextWindow = info.context.contextWindow;
			if (Array.isArray(info?.inputModalities)) item.image = info.inputModalities.includes('image');
			if (Array.isArray(info?.reasoning?.efforts)) {
				item.reasoningEfforts = info.reasoning.efforts.map(e => String(e.id ?? e));
				if (info.reasoning.defaultEffort) item.defaultReasoningEffort = String(info.reasoning.defaultEffort);
			}
		} catch { /* 适配器查不到详情时不阻塞列表 */ }
		return item;
	}));
}

/** 跟随 DSH 的实时目录和思考档位约束。校验不使用面板的展示缓存。 */
export async function validateApiSelection(llm, raw) {
	const requested = apiSelection(raw);
	if (!requested) return { ok: false, code: 'INVALID_SELECTION', error: '请选择普通 API 的提供方和模型。' };
	const { provider, model, reasoningEffort } = requested;
	const providers = apiProviders(llm);
	if (providers && !providers.some(p => p.id === provider))
		return { ok: false, code: 'NO_ADAPTER', error: '找不到模型提供方「' + provider + '」' };
	try {
		const list = await llm?.listModels?.(provider);
		if (Array.isArray(list) && list.length > 0 && !list.some(m => String(m.id) === model))
			return { ok: false, code: 'UNKNOWN_MODEL', error: '提供方「' + provider + '」里没有模型「' + model + '」' };
	} catch { return { ok: false, code: 'LIST_MODELS_FAILED', error: '读取模型目录失败' }; }
	if (typeof llm?.resolveCallConfig !== 'function') return { ok: true, selection: requested };
	try {
		const selection = apiSelection(await llm.resolveCallConfig(requested));
		if (selection) return { ok: true, selection };
	} catch (error) {
		if (error?.code === 'UNSUPPORTED_REASONING_EFFORT') return {
			ok: false, code: error.code, error: '模型「' + model + '」不支持思考档位「' + reasoningEffort + '」'
		};
	}
	// 供应商错误可能包含请求、凭据或完整地址。
	return { ok: false, code: 'INVALID_MODEL_CONFIG', error: '模型或思考档位当前不可用' };
}
