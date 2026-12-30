// Private draw recipes. No executable expressions or substitutions inside URLs/headers.
import { randomInt } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { providerUrl, validateProvider } from './providers.mjs';

export const samplingDefaults = { steps: 20, cfg: 7, seed: -1, width: 0, height: 0 };
export const postDefaults = { maxEdge: 0, format: 'original', quality: 90, stripMetadata: false, saveStickers: true };
export const builtinIds = ['flare', 'sunburst', 'sunburst25', 'seedream'];
export const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
export class RecipeError extends Error {}
export function requireValue(ok, message) {
	if (!ok) throw new RecipeError(message);
}
const tokens = new Set(['prompt', 'composed', 'character', 'features', 'text', 'outfit', 'scene', 'style']);
const variable = /\{\{([^{}]*)\}\}/g;

export function renderPrompt(pattern, values) {
	if (!pattern?.trim()) return values.composed;
	requireValue(/\{\{(?:prompt|composed)\}\}/.test(pattern), '提示词模板请包含 {{prompt}} 或 {{composed}}。');
	requireValue(!/[{}]{2}/.test(pattern.replace(variable, '')), '提示词占位符括号不匹配。');
	// One pass. A caption or user prompt is always data, never another template.
	return pattern.replace(variable, (_, name) => {
		requireValue(tokens.has(name), '提示词模板中有未支持的变量。');
		return String(values[name] ?? '');
	});
}

const whole = (n, low, high) => Number.isSafeInteger(n) && n >= low && n <= high;
export function validateRecipe(cfg) {
	requireValue(['classic', 'concise'].includes(cfg.promptMode), '提示词模式无效。');
	requireValue(['panel', 'auto'].includes(cfg.enginePolicy), '绘图引擎策略无效。');
	const { steps, cfg: guidance, seed, width, height } = cfg.sampling;
	requireValue(whole(steps, 1, 150) && Number.isFinite(guidance) && guidance >= 0 && guidance <= 50,
		'采样步数应为 1–150，CFG 应为 0–50。');
	requireValue(whole(seed, -1, Number.MAX_SAFE_INTEGER), '种子应为非负安全整数，或用 -1 随机。');
	requireValue((width === 0 && height === 0) || (whole(width, 64, 8192) && whole(height, 64, 8192) && width * height <= 20_000_000),
		'自定宽高请同时填 64–8192，总像素不超过两千万。均填 0 时跟随画幅。');
	const { maxEdge, format, quality, stripMetadata, saveStickers } = cfg.postprocess;
	requireValue(maxEdge === 0 || whole(maxEdge, 64, 8192), '最长边请填 64–8192，或填 0 保留尺寸。');
	requireValue(['original', 'jpeg', 'png', 'webp'].includes(format) && whole(quality, 1, 100) &&
		typeof stripMetadata === 'boolean' && typeof saveStickers === 'boolean', '请检查输出格式、质量和后处理选项。');
	renderPrompt(cfg.promptTemplate, { composed: '' });
}

export function providerSpec(id, provider) {
	requireValue(/^[a-z][a-z0-9_-]{0,31}$/.test(id) &&
		![...builtinIds, 'auto', 'none', 'constructor', 'prototype'].includes(id), '自定义服务 ID 无效或与保留名称重复。');
	requireValue(isObject(provider) && ['http', 'comfyui', 'openai'].includes(provider.type), '请选择支持的生图服务类型。');
	requireValue(['none', 'bearer', 'x-api-key'].includes(provider.auth ?? 'none'), '请检查认证方式。');
	requireValue(provider.useReferences == null || typeof provider.useReferences === 'boolean', '参考图开关无效。');
	requireValue(provider.downloadAuth === undefined || typeof provider.downloadAuth === 'boolean', '成图下载认证开关无效。');
	if (provider.downloadAuth) requireValue(['bearer', 'x-api-key'].includes(provider.auth) &&
		(provider.type === 'openai' || (provider.type === 'http' && provider.resultType === 'url')),
		'同源下载密钥仅用于需要认证且返回图片地址的服务。');
	requireValue(provider.model == null || (typeof provider.model === 'string' && provider.model.length <= 256), '服务模型名无效。');
	if (provider.type === 'openai') requireValue(provider.model?.trim(), 'OpenAI 兼容服务需要填写模型名。');
	try {
		providerUrl(provider.url);
		if (provider.type !== 'openai') validateProvider(provider);
	} catch (error) {
		throw new RecipeError(error.message);
	}
	return provider;
}

export function keyFile(paths, keyId) {
	requireValue(typeof keyId === 'string' && /^[0-9a-f]{32}$/.test(keyId), '绘图密钥引用无效。');
	return join(paths.dshHome, 'fish-soul', 'draw-keys', keyId + '.key');
}

export function sameEndpoint(a, b) {
	return a?.type === b.type && a.url === b.url && a.auth === b.auth;
}

export function providerKey(paths, id, provider) {
	if (!provider.auth || provider.auth === 'none') return '';
	try {
		const saved = JSON.parse(readFileSync(keyFile(paths, provider.keyId), 'utf8'));
		if (saved.id === id && sameEndpoint(saved, provider) && saved.key) return saved.key;
	} catch { /* keep file names and contents out of the tool response */ }
	throw new RecipeError('请为绘图服务 ' + id + ' 重新填写密钥。');
}

export function providerVariables({ cfg, plan, prompt, model, size, scene, aspect }) {
	const { width, height, steps, cfg: guidance, seed } = cfg.sampling;
	const actual = width && height ? width + 'x' + height : size;
	const [w, h] = actual.split('x').map(Number);
	return { prompt, negative: cfg.negativePrompt, model, width: w, height: h, size: actual,
		steps, cfg: guidance, seed: seed === -1 ? randomInt(0, 2 ** 32) : seed,
		quality: plan.quality, mode: plan.mode, scene: scene || '', aspect };
}

// The source has already passed a full pixel decode. No-op preserves exact bytes.
// Processing never starts a fallback request or changes a completed payment.
export async function processImage(sharp, bytes, options) {
	const { maxEdge, format, quality, stripMetadata } = options;
	if (!maxEdge && format === 'original' && !stripMetadata) return bytes;
	const image = sharp(bytes, { failOn: 'warning', limitInputPixels: 20_000_000 });
	if (format === 'original' && !stripMetadata) {
		const { width, height } = await image.metadata();
		if (Math.max(width, height) <= maxEdge) return bytes;
	}
	image.autoOrient();
	if (!stripMetadata) image.keepMetadata();
	if (maxEdge) image.resize(maxEdge, maxEdge, { fit: 'inside', withoutEnlargement: true });
	if (format !== 'original') {
		if (format === 'jpeg') image.flatten({ background: 'white' });
		image.toFormat(format, format === 'png' ? {} : { quality });
	}
	return image.toBuffer();
}
