// The panel can edit recipes, never local paths, environment references, tool
// names, account bindings or the morning task that grants delivery rights.
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { loadConfig, readDrawingFile, resolveRefImage, selectEnginePlan } from './draw-engine.mjs';
import { scenes } from './scenes.mjs';
import {
	builtinIds, isObject, keyFile, postDefaults, providerKey, providerSpec, RecipeError,
	requireValue, sameEndpoint, samplingDefaults, validateRecipe,
} from './recipe.mjs';

const modes = ['chat', 'morning', 'wallpaper'];
const textFields = ['characterName', 'characterFeatures', 'identityPrompt', 'multiRefIdentityPrompt', 'textOnlyPrompt',
	'defaultScene', 'promptTemplate', 'negativePrompt'];
const routeFields = ['engine', 'fallback', 'quality', 'complexity', 'resolution', 'moderation'];
const sceneFields = [...routeFields, 'aspect', 'style', 'enginePolicy'];
const guideFields = ['aesthetic', 'outfit', 'composition', 'avoid'];
const policies = ['panel', 'auto'];
const rootFields = [...textFields, 'autoRedraw', 'timeoutMs', 'moderation', 'enginePolicy', 'promptMode'];
const editable = [...rootFields, ...modes, 'creativeGuide', 'scenes', 'engines', 'providers', 'sampling', 'postprocess'];
const providerFields = ['type', 'url', 'auth', 'model', 'useReferences', 'downloadAuth', 'body', 'resultType', 'resultPath',
	'workflow', 'bindings', 'outputNode', 'pollMs'];
const pick = (source, keys) => Object.fromEntries(keys.filter(k => Object.hasOwn(source ?? {}, k)).map(k => [k, source[k]]));
const map = (obj, fn) => Object.fromEntries(Object.entries(obj).map(([k, value]) => [k, fn(value, k)]));
const only = (data, fields) => requireValue(isObject(data) && Object.keys(data).every(k => fields.includes(k)), '配置含不支持的字段。');
const text = (s, max = 8192) => requireValue(typeof s === 'string' && s.length <= max, '绘图设置文字类型或长度无效。');
const oneOf = (s, values) => requireValue(values.includes(s), '请检查绘图模式、画质与画幅。');

function checkJson(obj, depth = 0) {
	requireValue(depth <= 48, '绘图配置层级过深。');
	if (obj && typeof obj === 'object') for (const [field, value] of Object.entries(obj)) {
		requireValue(!['__proto__', 'prototype', 'constructor'].includes(field) &&
			!/^(?:api[_-]?key|x-api-key|authorization|password|secret|access[_-]?token|token|cookie|keyId)$/i.test(field),
		'请删除保留字段，密钥只能用专用输入框填写。');
		checkJson(value, depth + 1);
	}
}

function validateService(provider, id) {
	only(provider, providerFields);
	text(provider.url, 2048);
	if (provider.type === 'comfyui') requireValue(Buffer.byteLength(JSON.stringify(provider.workflow ?? {})) <= 1024 * 1024, '工作流超过 1 MiB。');
	providerSpec(id, provider);
	return provider;
}

function publicConfig(cfg) {
	const out = { ...pick(cfg, rootFields), defaultScene: cfg.defaultScene ?? '', engines: pick(cfg.engines, builtinIds),
		creativeGuide: pick(cfg.creativeGuide, guideFields),
		sampling: pick(cfg.sampling, Object.keys(samplingDefaults)), postprocess: pick(cfg.postprocess, Object.keys(postDefaults)),
		scenes: map(pick(cfg.scenes, Object.keys(scenes)), spec => pick(spec, sceneFields)),
		providers: map(cfg.providers, (value, id) => validateService(pick(value, providerFields), id)) };
	for (const mode of modes) out[mode] = pick(cfg[mode], routeFields);
	checkJson(out);
	return out;
}

function lockedFields(inline, view) {
	const locks = [];
	for (const key of Object.keys(inline)) {
		if (!editable.includes(key)) continue;
		if (key === 'scenes') {
			for (const [id, item] of Object.entries(inline.scenes)) {
				for (const field of Object.keys(pick(item, sceneFields))) locks.push('scenes.' + id + '.' + field);
			}
		} else if (key !== 'providers' && isObject(view[key])) {
			for (const field of Object.keys(view[key])) if (Object.hasOwn(inline[key], field)) locks.push(key + '.' + field);
		} else locks.push(key);
	}
	return locks;
}

export function drawingState(paths, inline = {}) {
	const raw = readDrawingFile(paths.configPath);
	const cfg = loadConfig(paths, inline, raw);
	const revision = createHash('sha256').update(JSON.stringify([raw, inline])).digest('hex');
	const config = publicConfig(cfg);
	const keyed = Object.keys(cfg.providers).filter(id => {
		try { return Boolean(providerKey(paths, id, cfg.providers[id])); } catch { return false; }
	});
	const locked = lockedFields(inline, config);
	const state = {
		ok: true, mounted: true, revision, config, keyed, locked,
		scenes: map(scenes, spec => pick(spec, ['label', 'direction', 'aspect'])),
		reference: { configured: !!(cfg.refImage || cfg.fallbackRefImage), required: cfg.requireRefImage,
			available: !!resolveRefImage({ ...cfg, requireRefImage: false }, paths) },
		overrides: locked.length ? ['实例 drawConfig 中的设置优先，已锁定对应项。'] : [],
	};
	return { raw, state };
}

function applyRoute(value, isScene) {
	only(value, isScene ? sceneFields : routeFields);
	for (const [k, v] of Object.entries(value)) {
		if (k === 'complexity' && v === null) continue;
		text(v, k === 'style' ? 4096 : 64);
	}
	if (Object.hasOwn(value, 'enginePolicy')) oneOf(value.enginePolicy, policies);
	if (value.aspect != null) oneOf(value.aspect, ['portrait', 'landscape', 'square', 'page']);
	if (value.quality != null) oneOf(value.quality, ['auto', 'low', 'medium', 'high', 'xhigh', 'max']);
	if (value.complexity != null) oneOf(value.complexity, ['low', 'medium', 'high']);
	if (value.resolution != null) oneOf(value.resolution, ['1k', '2k', '4k']);
	if (value.moderation != null) oneOf(value.moderation, ['low', 'auto']);
}

function changes({ raw, state }, input) {
	only(input, editable);
	checkJson(input);
	const out = structuredClone(raw);
	const before = state.config;
	const update = (obj, path, original, next, allowDelete = false) => {
		for (const k of new Set([...Object.keys(next), ...(allowDelete ? Object.keys(original) : [])])) {
			if (isDeepStrictEqual(original[k], next[k])) continue;
			requireValue(!state.locked.includes(path + k), '此项由实例配置控制，请刷新面板。');
			if (Object.hasOwn(next, k)) obj[k] = next[k];
			else delete obj[k];
		}
	};
	for (const key of textFields) if (Object.hasOwn(input, key)) text(input[key], key === 'characterName' ? 128 : 8192);
	if (input.defaultScene) requireValue(Object.hasOwn(scenes, input.defaultScene), '未知默认场景。');
	if (Object.hasOwn(input, 'autoRedraw')) requireValue(typeof input.autoRedraw === 'boolean', '自动返工开关无效。');
	if (Object.hasOwn(input, 'timeoutMs')) requireValue(Number.isInteger(input.timeoutMs) && input.timeoutMs >= 15000 &&
		input.timeoutMs <= 1800000, '超时范围为 15–1800 秒。');
	if (Object.hasOwn(input, 'moderation')) oneOf(input.moderation, ['low', 'auto']);
	if (Object.hasOwn(input, 'enginePolicy')) oneOf(input.enginePolicy, policies);
	if (Object.hasOwn(input, 'promptMode')) oneOf(input.promptMode, ['concise', 'classic']);
	update(out, '', before, pick(input, rootFields));
	for (const name of [...modes, 'creativeGuide', 'engines', 'sampling', 'postprocess']) {
		if (!Object.hasOwn(input, name)) continue;
		if (modes.includes(name)) applyRoute(input[name], false);
		else if (name === 'creativeGuide') {
			only(input.creativeGuide, guideFields);
			for (const v of Object.values(input.creativeGuide)) text(v, 512);
		} else if (name === 'engines') {
			only(input.engines, builtinIds);
			for (const v of Object.values(input.engines)) text(v, 256);
		} else only(input[name], Object.keys(before[name]));
		const section = { ...out[name] };
		update(section, name + '.', before[name], input[name]);
		if (Object.keys(section).length) out[name] = section;
	}
	if (Object.hasOwn(input, 'scenes')) {
		only(input.scenes, Object.keys(scenes));
		for (const [id, spec] of Object.entries(input.scenes)) {
			applyRoute(spec, true);
			const scene = { ...out.scenes?.[id] };
			update(scene, 'scenes.' + id + '.', before.scenes[id] ?? {}, spec, true);
			if (Object.keys(scene).length) (out.scenes ??= {})[id] = scene;
			else if (out.scenes) delete out.scenes[id];
		}
	}
	if (Object.hasOwn(input, 'providers') && !isDeepStrictEqual(before.providers, input.providers)) {
		requireValue(!state.locked.includes('providers'), '服务由实例配置控制。');
		requireValue(isObject(input.providers) && Object.keys(input.providers).length <= 24, '最多配置 24 个绘图服务。');
		out.providers = map(input.providers, (p, id) => {
			validateService(p, id);
			const old = raw.providers?.[id];
			return old?.keyId && sameEndpoint(old, p) ? { ...p, keyId: old.keyId } : p;
		});
	}
	return out;
}

// A fresh key is private and unreferenced until the single config rename.
// Replacing an endpoint cannot attach the old endpoint's credential to it.
function commitSettings(paths, original, next, keys) {
	const file = paths.configPath;
	requireValue(!existsSync(file) || lstatSync(file).isFile(), '面板只能保存到普通绘图配置文件。');
	mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
	const staged = [];
	const tmp = file + '.' + randomBytes(12).toString('hex') + '.tmp';
	try {
		for (const [id, key] of Object.entries(keys)) {
			const p = next.providers[id];
			const keyId = randomBytes(16).toString('hex');
			const location = keyFile(paths, keyId);
			mkdirSync(dirname(location), { recursive: true, mode: 0o700 });
			writeFileSync(location, JSON.stringify({ id, url: p.url, type: p.type, auth: p.auth, key }),
				{ flag: 'wx', mode: 0o600, flush: true });
			staged.push(location);
			p.keyId = keyId;
		}
		writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', { flag: 'wx', mode: 0o600, flush: true });
		renameSync(tmp, file);
	} catch (error) {
		for (const item of [tmp, ...staged]) try { unlinkSync(item); } catch { /* best effort */ }
		throw error;
	}
	for (const [id, prior] of Object.entries(original.providers ?? {})) {
		if (!prior.keyId || prior.keyId === next.providers?.[id]?.keyId) continue;
		try {
			if (providerKey(paths, id, prior)) unlinkSync(keyFile(paths, prior.keyId));
		} catch { /* A stale or manually moved key is never needed by the new destination. */ }
	}
}

export function prepareSettings(paths, inline, body, save) {
	const current = drawingState(paths, inline);
	const { raw, state } = current;
	if (body.revision !== state.revision) throw Object.assign(new RecipeError('绘图配置已被修改，请刷新再试。'), { status: 409 });
	const next = changes(current, body.config);
	const cfg = loadConfig(paths, inline, next);
	validateRecipe(cfg);
	for (const [group, name] of [...modes.map(m => [m, undefined]), ...Object.keys(cfg.scenes).filter(s => Object.hasOwn(scenes, s)).map(s => ['chat', s])]) {
		const plan = selectEnginePlan(cfg, { mode: group, scene: name });
		requireValue(!plan.skippedFallback, '备用绘图服务未配置，请选择其他服务或关闭回退。');
	}
	if (!save) return cfg;
	const keys = body.keys ?? {};
	only(keys, state.locked.includes('providers') ? [] : Object.keys(next.providers ?? {}));
	for (const [id, key] of Object.entries(keys)) {
		text(key, 4096);
		requireValue(/^[!-~]+$/.test(key) && ['bearer', 'x-api-key'].includes(next.providers[id]?.auth), '密钥或服务认证方式无效。');
	}
	for (const [id, provider] of Object.entries(cfg.providers)) {
		if (!Object.hasOwn(keys, id)) providerKey(paths, id, provider);
	}
	commitSettings(paths, raw, next, keys);
	return drawingState(paths, inline).state;
}
