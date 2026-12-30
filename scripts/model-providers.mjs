// 只把提供方描述和环境变量名写入 DSH 配置，凭据留在启动环境中。
import { ordinaryProvider, modelIdentifier as identifier } from '@zhaoyue-soul/core/cli';

const protocols = new Set(['openai-completions', 'openai-responses', 'anthropic-messages']);
export const nativeProviders = new Set(['deepseek-official', 'deepseek-account']);
const levels = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
const isMap = v => v && typeof v === 'object' && !Array.isArray(v);
const label = v => typeof v === 'string' && v.trim() && !/[\r\n]/.test(v);
const positive = v => Number.isSafeInteger(v) && v > 0;
const allowed = (obj, keys) => isMap(obj) && Object.keys(obj).every(k => keys.includes(k));

function checkProvider(id, provider) {
	if (!ordinaryProvider(id) || !/^[a-z][a-z0-9-]*$/.test(id) || id === 'constructor') throw new Error('Invalid model.provider');
	if (nativeProviders.has(id)) throw new Error(id + ' is built into DSH. Select it directly without declaring a second provider.');
	if (provider.displayName !== undefined && !label(provider.displayName)) throw new Error('Invalid provider displayName');
	if (!protocols.has(provider.api)) throw new Error('Invalid model.api');
	if (typeof provider.apiKeyEnv !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(provider.apiKeyEnv))
		throw new Error('model.apiKeyEnv must name an environment variable');
	const url = URL.parse(provider.baseURL);
	if (!url || url.username || url.password || url.search || url.hash || !['http:', 'https:'].includes(url.protocol))
		throw new Error('Use a model.baseURL without credentials or query parameters');
	if (!Array.isArray(provider.models) || !provider.models.length) throw new Error(id + ' requires a models list');
	const models = new Set();
	for (const m of provider.models) {
		if (!allowed(m, ['id', 'name', 'contextWindow', 'maxTokens', 'input', 'reasoningEfforts']) ||
			!identifier(m.id) || models.has(m.id) || (m.name !== undefined && !label(m.name)) ||
			(m.input !== undefined && (!Array.isArray(m.input) || !m.input.includes('text') || m.input.some(i => !['text', 'image'].includes(i)))) ||
			['maxTokens', 'contextWindow'].some(k => m[k] !== undefined && !positive(m[k])))
			throw new Error('Invalid or duplicate model in ' + id);
		const efforts = m.reasoningEfforts;
		if (efforts !== undefined && efforts !== false && (!isMap(efforts) || !Object.keys(efforts).some(k => k !== 'off') ||
			Object.entries(efforts).some(([k, v]) => !levels.has(k) || !(identifier(v) || (k === 'off' && v === null)))))
			throw new Error('Invalid model.reasoningEfforts in ' + id);
		models.add(m.id);
	}
}

export function configureProviders(template, config, env) {
	const m = config.model ?? {};
	const id = m.provider || 'primary';
	const provider = template.primary;
	const model = provider.models[0];
	provider.baseURL = env.ZHAOYUE_API_BASE_URL || m.baseURL || provider.baseURL;
	provider.apiKeyEnv = m.apiKeyEnv || provider.apiKeyEnv;
	provider.api = m.api || provider.api;
	if (m.displayName) provider.displayName = m.displayName;
	model.id = env.ZHAOYUE_PRIMARY_MODEL || m.id || model.id;
	model.name = m.name || model.id;
	for (const k of ['input', 'contextWindow', 'maxTokens', 'reasoningEfforts']) if (m[k] != null) model[k] = m[k];
	// null 可以取消模板在供应商层指定的每请求上限，主聊压缩和子任务仍有各自的额度。
	if (m.maxTokens === null) delete model.maxTokens;
	if (m.extraModels !== undefined) {
		if (!Array.isArray(m.extraModels)) throw new Error('Expected model.extraModels to be a list');
		provider.models.push(...m.extraModels);
	}
	checkProvider(id, provider);
	const providers = { [id]: provider };
	if (config.providers !== undefined && !isMap(config.providers)) throw new Error('Expected providers to be an object');
	for (const [key, extra] of Object.entries(config.providers ?? {})) {
		if (key === id) throw new Error('providers must not replace model.provider');
		if (!allowed(extra, ['displayName', 'api', 'apiKeyEnv', 'baseURL', 'models']))
			throw new Error('Invalid provider fields. Put API keys in the environment and use apiKeyEnv.');
		const entry = { api: 'openai-completions', ...extra };
		checkProvider(key, entry);
		providers[key] = entry;
	}
	return { id, model, provider, providers };
}
