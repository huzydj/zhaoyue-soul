#!/usr/bin/env node
/**
 * addons/character-draw/draw-engine.mjs —— Generic multi-engine character illustration engine.
 *
 * Supports:
 *  - Reference-locked image editing (OpenAI `/images/edits` or Seedream multi-ref) when `refImage` is configured;
 *  - Pure text-to-image generation (`/images/generations`) when no reference image is set (`requireRefImage: false`);
 *  - Configurable presets (`chat`, `morning`, `wallpaper`), engines (`sunburst`, `flare`, `seedream`, or any custom OpenAI-compatible model),
 *    and hot-reloaded `$DSH_HOME/character-draw.json` (legacy `zhaoyue-draw.json` in the same directory);
 *  - History-based repetition avoidance (`buildBrief`) with optional environmental readings.
 */
import { creativeDirection, scenes, scenePrompt } from './scenes.mjs';
import { authHeaders, downloadImage, previewProvider, readJson, requestProvider } from './providers.mjs';
import {
	builtinIds, isObject, postDefaults, processImage, providerKey, providerSpec, providerVariables, RecipeError,
	renderPrompt, sameEndpoint, samplingDefaults, validateRecipe,
} from './recipe.mjs';
import { creativeFeedback, recordAlbumEvent } from './album-store.mjs';
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
	appendFileSync, chmodSync, closeSync, constants, existsSync, fstatSync, linkSync, mkdirSync, openSync, readFileSync,
	readSync, realpathSync, statSync, writeFileSync, readdirSync, renameSync, unlinkSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { dshHome as defaultHome } from '@zhaoyue-soul/shared/instance';
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hostAnchorUrl, resolveDshPackagePath } from '@zhaoyue-soul/shared/hostdeps';

const __filename = fileURLToPath(import.meta.url);
const ADDON_DIR = dirname(__filename);
export const ROOT_DIR = resolve(ADDON_DIR, '..', '..');

let yamlParse = null;
try {
	yamlParse = createRequire(hostAnchorUrl())('yaml').parse;
} catch {
	yamlParse = null;
}

export const DEFAULT_IDENTITY_WRAPPER =
	'保持参考图中角色的身份特征与身形比例，忽略参考图的纯色背景与原始构图，' +
	'完全按下面描述的场景重绘服装、动作、构图与光影。画面为高水准插画，无文字与水印。\n\n' +
	'本次画面：';

export const DEFAULT_MULTI_REF_WRAPPER =
	'参考图 1 用来锁定角色的身份特征与身形比例，忽略参考图 1 的背景与原始服装。' +
	'其余参考图提供指定的服装、配饰、动作或场景参考，请自然融合到角色身上，按下面描述完成画面。' +
	'画面为高水准插画，无文字与水印。\n\n' +
	'本次画面：';

export const DEFAULT_TEXT_ONLY_WRAPPER =
	'画面为高水准插画，无文字与水印。\n\n本次画面：';

export const OPENAI_SIZES_BY_RES = {
	'1k': { page: '1024x1280', portrait: '1024x1536', landscape: '1536x1024', square: '1024x1024' },
	'2k': { portrait: '1360x2048', landscape: '2048x1360', square: '2048x2048' },
	'4k': { portrait: '2160x3840', landscape: '3840x2160', square: '2880x2880' },
};
export const OPENAI_SIZES = OPENAI_SIZES_BY_RES['1k'];

export const SEEDREAM_SIZES_BY_RES = {
	'1k': { portrait: '1664x2496', landscape: '2496x1664', square: '2048x2048' },
	'2k': { portrait: '1664x2496', landscape: '2496x1664', square: '2048x2048' },
	'4k': { portrait: '2160x3840', landscape: '3840x2160', square: '2880x2880' },
};
export const SEEDREAM_SIZES = SEEDREAM_SIZES_BY_RES['2k'];

const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp']);
const MAX_MORNING_BYTES = 10 * 1024 * 1024;
const VALID_ASPECTS = new Set(['portrait', 'landscape', 'square', 'page']);
const VALID_ENGINES = new Set(builtinIds);
const VALID_MODES = new Set(['morning', 'chat', 'wallpaper']);
const VALID_QUALITIES = new Set(['auto', 'low', 'medium', 'high', 'xhigh', 'max']);
const VALID_COMPLEXITIES = new Set(['low', 'medium', 'high']);
const VALID_MODERATIONS = new Set(['auto', 'low']);
const MAX_EXTRA_REFS = 6;

export const DEFAULT_CONFIG = {
	autoRedraw: true,
	characterName: 'Companion',
	refImage: '',
	fallbackRefImage: '',
	requireRefImage: false,
	identityPrompt: DEFAULT_IDENTITY_WRAPPER,
	multiRefIdentityPrompt: DEFAULT_MULTI_REF_WRAPPER,
	textOnlyPrompt: DEFAULT_TEXT_ONLY_WRAPPER,
	outputPrefix: 'character',
	openaiBaseUrl: 'https://api.openai.com/v1',
	moderation: 'low',
	promptMode: 'classic',
	enginePolicy: 'auto',
	creativeGuide: { aesthetic: '', outfit: '', composition: '', avoid: '' },
	morning: { engine: 'sunburst', quality: 'medium', complexity: 'high', resolution: '1k', fallback: 'seedream' },
	chat: { engine: 'flare', quality: 'medium', complexity: 'medium', resolution: '1k', fallback: 'seedream' },
	wallpaper: { engine: 'sunburst', quality: 'max', complexity: 'high', resolution: '4k', fallback: 'seedream' },
	engines: {
		sunburst: 'gpt-image-1.5',
		flare: 'gpt-image-1-mini',
		seedream: 'doubao-seedream-3-0-t2i',
	},
	timeoutMs: 300_000,
};

export function resolvePaths(overrides = {}) {
	const dshHome = overrides.dshHome ? resolve(overrides.dshHome) : defaultHome();
	const workspace = overrides.workspace ? resolve(overrides.workspace) : join(dshHome, 'fish-soul', 'workspace');
	const generatedDir = overrides.generatedDir ? resolve(overrides.generatedDir) : join(workspace, '_generated');
	const attachmentsDir = overrides.attachmentsDir ? resolve(overrides.attachmentsDir) : join(dshHome, 'attachments');
	const primaryConfig = join(dshHome, 'character-draw.json');
	const legacyConfig = join(dshHome, 'zhaoyue-draw.json');
	const configPath = overrides.configPath
		? resolve(overrides.configPath)
		: existsSync(primaryConfig) || !existsSync(legacyConfig)
			? primaryConfig
			: legacyConfig;
	const credPath = overrides.credPath ? resolve(overrides.credPath) : join(dshHome, '.credentials.yaml');
	const seedreamPath = overrides.seedreamPath ? resolve(overrides.seedreamPath) : join(dshHome, 'seedream.json');
	const historyPath = overrides.historyPath ? resolve(overrides.historyPath) : join(dshHome, 'fish-soul', 'draw-history.jsonl');
	const qqSendPath = overrides.qqSendPath ? resolve(overrides.qqSendPath) : undefined;
	return { dshHome, workspace, generatedDir, attachmentsDir, configPath, credPath, seedreamPath, historyPath, qqSendPath };
}

export function readDrawingFile(file) {
	try {
		const raw = JSON.parse(readFileSync(file, 'utf8'));
		if (isObject(raw)) return raw;
	} catch (error) {
		if (error.code === 'ENOENT') return {};
	}
	throw new RecipeError('绘图配置无法读取，已停止绘图。请检查私有 JSON 文件。');
}

export function loadConfig(paths = resolvePaths(), inlineOverrides = {}, raw = readDrawingFile(paths.configPath)) {
	const merged = { ...raw, ...(inlineOverrides && typeof inlineOverrides === 'object' ? inlineOverrides : {}) };
	const layered = key => ({ ...DEFAULT_CONFIG[key], ...raw?.[key], ...inlineOverrides?.[key] });
	const scenePresets = { ...raw?.scenes };
	for (const [id, override] of Object.entries(inlineOverrides?.scenes ?? {})) {
		if (Object.hasOwn(scenes, id)) scenePresets[id] = { ...scenePresets[id], ...override };
	}
	const guide = layered('creativeGuide');
	const creativeGuide = Object.fromEntries(Object.keys(DEFAULT_CONFIG.creativeGuide).map(key =>
		[key, typeof guide[key] === 'string' ? guide[key].trim().slice(0, 512) : '']));
	const safePrefix = String(merged.outputPrefix || DEFAULT_CONFIG.outputPrefix).replace(/[^a-zA-Z0-9_-]/g, '') || 'character';
	return {
		creativeGuide,
		autoRedraw: merged.autoRedraw === undefined ? DEFAULT_CONFIG.autoRedraw : merged.autoRedraw === true,
		promptMode: merged.promptMode ?? DEFAULT_CONFIG.promptMode,
		enginePolicy: merged.enginePolicy ?? DEFAULT_CONFIG.enginePolicy,
		characterFeatures: String(merged.characterFeatures || '').trim(),
		scenes: scenePresets,
		defaultScene: merged.defaultScene,
		characterName: String(merged.characterName || DEFAULT_CONFIG.characterName),
		refImage: String(merged.refImage ?? DEFAULT_CONFIG.refImage).trim(),
		fallbackRefImage: String(merged.fallbackRefImage ?? DEFAULT_CONFIG.fallbackRefImage).trim(),
		requireRefImage: merged.requireRefImage === true,
		identityPrompt: typeof merged.identityPrompt === 'string' && merged.identityPrompt.trim()
			? merged.identityPrompt : DEFAULT_CONFIG.identityPrompt,
		multiRefIdentityPrompt: typeof merged.multiRefIdentityPrompt === 'string' && merged.multiRefIdentityPrompt.trim()
			? merged.multiRefIdentityPrompt : DEFAULT_CONFIG.multiRefIdentityPrompt,
		textOnlyPrompt: typeof merged.textOnlyPrompt === 'string' && merged.textOnlyPrompt.trim()
			? merged.textOnlyPrompt : DEFAULT_CONFIG.textOnlyPrompt,
		outputPrefix: safePrefix,
		openaiBaseUrl: String(process.env.OPENAI_IMAGE_BASE_URL?.trim() || merged.openaiBaseUrl || DEFAULT_CONFIG.openaiBaseUrl).replace(/\/+$/, ''),
		moderation: VALID_MODERATIONS.has(merged.moderation) ? merged.moderation : DEFAULT_CONFIG.moderation,
		morning: layered('morning'),
		chat: layered('chat'),
		wallpaper: layered('wallpaper'),
		engines: layered('engines'),
		providers: merged.providers ?? {},
		promptTemplate: String(merged.promptTemplate || ''),
		negativePrompt: String(merged.negativePrompt || '').trim(),
		sampling: { ...samplingDefaults, ...raw.sampling, ...inlineOverrides.sampling },
		postprocess: { ...postDefaults, ...raw.postprocess, ...inlineOverrides.postprocess },
		timeoutMs: Number.isFinite(Number(merged.timeoutMs)) ? Math.max(15_000, Number(merged.timeoutMs)) : DEFAULT_CONFIG.timeoutMs,
	};
}

export function shanghaiParts(nowMs = Date.now(), timeZone = process.env.ZHAOYUE_TIME_ZONE || 'Asia/Shanghai') {
	const d = new Date(nowMs);
	const fmt = new Intl.DateTimeFormat('en-CA', {
		timeZone,
		year: 'numeric', month: '2-digit', day: '2-digit',
		hour: '2-digit', minute: '2-digit', second: '2-digit',
		weekday: 'short', hour12: false,
	});
	const map = Object.fromEntries(fmt.formatToParts(d).map((p) => [p.type, p.value]));
	const wdMap = { Sun: '周日', Mon: '周一', Tue: '周二', Wed: '周三', Thu: '周四', Fri: '周五', Sat: '周六' };
	const hour = map.hour === '24' ? '00' : map.hour;
	return {
		date: `${map.year}-${map.month}-${map.day}`,
		compactDate: `${map.year}${map.month}${map.day}`,
		compactTime: `${hour}${map.minute}${map.second}`,
		time: `${hour}:${map.minute}`,
		weekday: wdMap[map.weekday] || map.weekday,
		isWeekend: map.weekday === 'Sat' || map.weekday === 'Sun',
		iso: `${map.year}-${map.month}-${map.day}T${hour}:${map.minute}:${map.second}`,
	};
}

const TAG_KEYS = ['category', 'pose', 'camera', 'gaze', 'lighting', 'mood', 'outfit_style'];
const TAG_MAX_LENGTH = 40;

const hasLabel = value => Boolean(value && value !== '未记录' && value !== '未分类');

// Keep missing fields absent so a later receipt can amend just one tag.
function drawingTags(...layers) {
	const tags = {};
	for (const layer of layers) {
		for (const key of TAG_KEYS) {
			const value = String(layer?.[key] ?? '').replace(/\s+/g, ' ').trim().slice(0, TAG_MAX_LENGTH);
			if (hasLabel(value)) tags[key] = value;
		}
	}
	return tags;
}

// Project only short, single-line labels into the brief. Older history also
// contains free-form prompts, captions and paths that are not design tags.
function historyLabel(value) {
	if (typeof value !== 'string' || value.length > TAG_MAX_LENGTH || /[\\/<>{}|\p{C}\p{Zl}\p{Zp}]/u.test(value)) return '';
	const label = value.trim().replace(/\s+/g, ' ');
	return hasLabel(label) && !/\.(png|jpe?g|webp|gif)$/i.test(label) ? label : '';
}

function historyTags(entry, prior) {
	const edits = {};
	for (const key of TAG_KEYS) {
		const label = historyLabel(entry.tags?.[key]);
		if (label) edits[key] = label;
	}
	// Legacy senders filled unprovided categories and used 【category】pose
	// or the start of the prompt as a fallback when no outfit was supplied.
	const legacy = historyLabel(entry.outfit);
	if (prior && edits.category === '精致日常' && legacy.startsWith('【精致日常】')) delete edits.category;
	if (!edits.outfit_style && legacy && !legacy.startsWith('【') &&
		!(typeof entry.prompt === 'string' && entry.prompt.startsWith(entry.outfit)) && legacy !== entry.caption) {
		edits.outfit_style = legacy;
	}
	if (edits.outfit_style === '日常服装' || edits.outfit_style === (edits.pose || prior?.tags.pose)) delete edits.outfit_style;
	return {
		category: '未分类', pose: '未记录', camera: '未记录', gaze: '', lighting: '未记录', mood: '', outfit_style: '',
		...prior?.tags, ...edits,
	};
}

function recentOutfits(recent) {
	const labels = new Map();
	for (const { tags } of recent.toReversed()) {
		if (!tags.outfit_style) continue;
		const key = tags.outfit_style.normalize('NFKC').toLowerCase();
		if (!labels.has(key)) labels.set(key, tags.outfit_style);
	}
	return [...labels.values()];
}

function historyRow(obj, prior) {
	const ts = String(obj.ts || '');
	return {
		status: obj.status || 'sent',
		scene: prior?.scene || obj.scene,
		date: typeof obj.date === 'string' && /^(?:\d{4}-)?\d{2}-\d{2}$/.test(obj.date)
			? obj.date : /^\d{4}-\d{2}-\d{2}/.test(ts) ? ts.slice(5, 10) : '??-??',
		aspect: prior?.aspect || (VALID_ASPECTS.has(obj.aspect) ? obj.aspect : 'portrait'),
		caption: String(obj.caption || ''),
		engine: prior?.engine || String(obj.engine || ''),
		tags: historyTags(obj, prior),
	};
}

export function readHistory(historyPath, limit = 10) {
	if (!existsSync(historyPath)) return [];
	const rows = [];
	const unmatched = new Map();
	for (const line of readFileSync(historyPath, 'utf8').split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		try {
			const obj = JSON.parse(trimmed);
			if (!obj || typeof obj !== 'object' || Array.isArray(obj)) continue;
			const status = obj.status || 'sent';
			if (status !== 'generated' && status !== 'sent') continue;
			// A sheet can be sent while the drawing job is still cropping it.
			// Keep the receipt's position and merge the preview in either order.
			let prior;
			if (obj.relPath) {
				const other = unmatched.get(obj.relPath);
				if (other && other.status !== status) {
					unmatched.delete(obj.relPath);
					if (status === 'generated') {
						rows[other.index] = historyRow(other.receipt, historyRow(obj));
						continue;
					}
					prior = rows[other.index];
					rows[other.index] = null;
				} else {
					unmatched.set(obj.relPath, { status, index: rows.length, receipt: status === 'sent' ? obj : undefined });
				}
			}
			rows.push(historyRow(obj, prior));
		} catch { /* ignore malformed lines */ }
	}
	const history = rows.filter(Boolean);
	return limit > 0 ? history.slice(-limit) : history;
}

export async function buildBrief({ paths = resolvePaths(), nowMs = Date.now(), readClimate = null,
	settings = loadConfig(paths), mode, scene } = {}) {
	const chosen = scene || (mode === 'morning' || mode === 'wallpaper' ? mode : settings.defaultScene || 'daily');
	if (!Object.hasOwn(scenes, chosen)) throw new Error('未知绘图场景');
	const t = shanghaiParts(nowMs);
	let recent;
	try { recent = readHistory(paths.historyPath, 7); }
	catch { /* A temporary history failure must not prevent a new design. */ }

	let climateStr = '';
	if (typeof readClimate === 'function') {
		try {
			const cl = await readClimate();
			const parts = [];
			const isRecent = sample => sample?.status === 'recent' && Number.isFinite(sample.value);
			if (isRecent(cl?.temperature)) parts.push(`${cl.temperature.value}°C`);
			if (isRecent(cl?.humidity)) parts.push(`湿度 ${cl.humidity.value}%`);
			if (isRecent(cl?.illuminance)) parts.push(`光照 ${cl.illuminance.value} lx`);
			if (parts.length) climateStr = `；室内参考 ${parts.join('，')}（不能据此推断室外天气）`;
		} catch { /* optional */ }
	}

	const lines = [
		`当前时间：${t.date} ${t.weekday} ${t.time}（${t.isWeekend ? '周末' : '工作日'}）${climateStr}`,
		'主人指定的穿搭、服装参考和原衣复刻要求优先，连续剧情保持衣着一致。',
		'其余按场景、已知天气和此刻心情自由设计，参考近作避免重复。新服设填 outfit，tags.outfit_style 留短标签。',
		...creativeDirection(settings, chosen),
	];
	try {
		const feedback = await creativeFeedback(paths, chosen);
		if (feedback) lines.push('相册偏好（仅作创作参考，当前要求优先）：' + feedback);
	} catch { /* Album access is optional. */ }

	if (!recent?.length) {
		lines.push(recent ? '近 7 次画史：暂无记录。' : '近 7 次画史：暂不可用。');
		return lines.join('\n');
	}

	lines.push('近 7 次画史（标签仅供参考，绘图时只描述本次设计）：');
	for (const r of recent) {
		const g = r.tags;
		const labels = { 题材: g.category, 画幅: r.aspect, 景别: g.camera, 动作: g.pose, 光影: g.lighting, 服装: g.outfit_style };
		if (settings.promptMode === 'concise') Object.assign(labels, { 视线: g.gaze, 情绪: g.mood });
		const parts = ['- ' + r.date, r.status === 'generated' ? '已生成' : '早安已发送'];
		for (const [key, value] of Object.entries(labels)) {
			if (hasLabel(value)) parts.push(key + ':' + value);
		}
		lines.push(parts.join(' | '));
	}

	if (settings.promptMode === 'concise') return lines.join('\n');
	const uniq = (arr) => [...new Set(arr.filter(hasLabel))];
	const outfits = recentOutfits(recent);
	const last3Poses = uniq(recent.slice(-3).map((r) => r.tags.pose));
	const last5Views = uniq(recent.slice(-5).map((r) => r.tags.camera === '未记录' ? r.aspect : `${r.aspect}/${r.tags.camera}`));
	const last3Cats = uniq(recent.slice(-3).map((r) => r.tags.category));
	const last3Lights = uniq(recent.slice(-3).map((r) => r.tags.lighting));
	const last2Gazes = uniq(recent.slice(-2).map((r) => r.tags.gaze));
	const last2Moods = uniq(recent.slice(-2).map((r) => r.tags.mood));

	lines.push('【避重提示】');
	if (outfits.length) lines.push(`- 近期服装（从近到远）：${outfits.join('、')}`);
	if (last3Poses.length) lines.push(`- 近3次主动作（请避开）：${last3Poses.join('、')}`);
	if (last5Views.length) lines.push(`- 近5次画幅/景别（请换新组合）：${last5Views.join('、')}`);
	if (last3Cats.length || last3Lights.length) {
		lines.push(`- 近3次题材/光影（建议错开）：题材[${last3Cats.join('、')}]，光影[${last3Lights.join('、')}]`);
	}
	if (last2Gazes.length || last2Moods.length) {
		lines.push(`- 近2次视线/情绪（可换新感觉）：视线[${last2Gazes.join('、')}]，情绪[${last2Moods.join('、')}]`);
	}
	return lines.join('\n');
}

export function loadOpenAiKey(credPath) {
	if (process.env.OPENAI_IMAGE_API_KEY?.trim()) return process.env.OPENAI_IMAGE_API_KEY.trim();
	if (process.env.OPENAI_API_KEY?.trim()) return process.env.OPENAI_API_KEY.trim();
	if (!existsSync(credPath)) return '';
	const text = readFileSync(credPath, 'utf8');
	if (yamlParse) {
		try {
			const parsed = yamlParse(text);
			const key = parsed?.refs?.OPENAI_API_KEY;
			if (typeof key === 'string' && key.trim()) return key.trim();
		} catch { /* fallback below */ }
	}
	const m = text.match(/^\s*OPENAI_API_KEY\s*:\s*["']?([^\s"']+)["']?\s*$/m);
	return m ? m[1].trim() : '';
}

export function loadSeedreamConfig(seedreamPath) {
	const envKey = process.env.SEEDREAM_API_KEY?.trim();
	let raw = {};
	if (existsSync(seedreamPath)) {
		try { raw = JSON.parse(readFileSync(seedreamPath, 'utf8')); } catch { raw = {}; }
	}
	const apiKey = envKey || String(raw.api_key || '').trim();
	if (!apiKey) return null;
	return {
		apiKey,
		baseUrl: process.env.SEEDREAM_BASE_URL?.trim() || raw.base_url || 'https://ark.cn-beijing.volces.com/api/v3/images/generations',
		model: process.env.SEEDREAM_MODEL?.trim() || raw.model || DEFAULT_CONFIG.engines.seedream,
	};
}

function mimeFor(filePath) {
	const ext = extname(filePath).toLowerCase();
	if (ext === '.png') return 'image/png';
	if (ext === '.webp') return 'image/webp';
	return 'image/jpeg';
}

function imageFormat(buf) {
	if (buf.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return '.png';
	if (buf[0] === 255 && buf[1] === 216 && buf[2] === 255) return '.jpg';
	if (buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return '.webp';
}

// Resolve sharp from the DSH attachment provider before paying for an image.
// A brief or dry run does not need a native decoder.
let decoder;
export function imageDecoder() {
	try {
		decoder ??= createRequire(resolveDshPackagePath('dsh-attachment-local') || hostAnchorUrl())('sharp');
		return decoder;
	} catch (cause) {
		throw new Error('无法加载 sharp，未发起生图请求。', { cause });
	}
}

function reference(buffer, name, mime) {
	const suffix = imageFormat(buffer);
	const filename = suffix ? basename(name, extname(name)) + suffix : basename(name);
	return { buffer, mime: suffix ? mimeFor(filename) : mime || mimeFor(filename), filename };
}

function fileReference(file) {
	return reference(readFileSync(file), file);
}

export function resolveRefImage(cfg, paths = resolvePaths()) {
	const candidates = [cfg.refImage, cfg.fallbackRefImage]
		.filter(Boolean)
		.map((p) => (isAbsolute(p) ? p : resolve(paths.workspace, p)));
	for (const c of candidates) {
		if (existsSync(c)) return c;
	}
	if (cfg.requireRefImage) {
		throw new Error('找不到可用的人设参考图（请检查角色绘图配置中的 refImage）。');
	}
	return null;
}

function isInsideDir(rootDir, targetFile) {
	if (!existsSync(rootDir)) return false;
	const realRoot = realpathSync(rootDir);
	const rel = relative(realRoot, targetFile);
	return Boolean(rel) && !rel.startsWith('..') && !isAbsolute(rel);
}

export function resolveSafeRefPath(rawPath, paths = resolvePaths()) {
	const raw = String(rawPath ?? '').trim();
	if (!raw) throw new Error('参考图路径不能为空。');
	const candidate = isAbsolute(raw) ? resolve(raw) : resolve(paths.workspace, raw);
	if (!existsSync(candidate)) throw new Error(`参考图不存在：${raw}`);
	const realFile = realpathSync(candidate);
	if (!isInsideDir(paths.workspace, realFile) && !isInsideDir(paths.attachmentsDir, realFile)) {
		throw new Error('额外参考图仅允许读取工作区或附件目录内的图片。');
	}
	if (!IMAGE_EXT.has(extname(realFile).toLowerCase())) throw new Error(`不支持的参考图格式：${raw}`);
	if (!statSync(realFile).isFile()) throw new Error(`参考图不是普通文件：${raw}`);
	return realFile;
}

export function normalizeExtraRefs(extraRefs, paths) {
	if (!Array.isArray(extraRefs) || extraRefs.length === 0) return [];
	const out = [];
	for (const item of extraRefs.slice(0, MAX_EXTRA_REFS)) {
		if (!item) continue;
		if (typeof item === 'string') {
			const real = resolveSafeRefPath(item, paths);
			out.push(fileReference(real));
		} else if (item && item.buffer && (Buffer.isBuffer(item.buffer) || item.buffer instanceof Uint8Array)) {
			const buf = Buffer.from(item.buffer);
			out.push(reference(buf, String(item.filename || `user-ref-${out.length + 1}.png`), item.mime));
		}
	}
	return out;
}

function resolveSizeFor(engine, resolution, aspect) {
	const resKey = String(resolution || '1k').toLowerCase();
	if (engine === 'seedream') {
		const table = SEEDREAM_SIZES_BY_RES[resKey] || SEEDREAM_SIZES_BY_RES['2k'];
		return table[aspect] || table.portrait;
	}
	const table = OPENAI_SIZES_BY_RES[resKey] || OPENAI_SIZES_BY_RES['1k'];
	return table[aspect] || table.portrait;
}

async function callOpenAiImage({
	fetchImpl, baseUrl, apiKey, model, prompt, size, quality, complexity, moderation, refList, timeoutMs, provider,
}) {
	const headers = authHeaders(provider ?? { auth: 'bearer' }, apiKey);
	const redirect = provider ? 'error' : 'follow';
	const ctrl = new AbortController();
	const timer = setTimeout(() => ctrl.abort(), timeoutMs);
	const t0 = Date.now();
	try {
		let resp;
		if (refList.length > 0) {
			const form = new FormData();
			form.append('model', model);
			form.append('prompt', prompt);
			form.append('size', size);
			if (quality && VALID_QUALITIES.has(quality)) form.append('quality', quality);
			if (complexity && VALID_COMPLEXITIES.has(complexity)) form.append('complexity', complexity);
			if (moderation && VALID_MODERATIONS.has(moderation)) form.append('moderation', moderation);
			for (const ref of refList) {
				form.append('image[]', new Blob([ref.buffer], { type: ref.mime }), ref.filename);
			}
			resp = await fetchImpl(`${baseUrl}/images/edits`, {
				method: 'POST',
				headers, redirect,
				body: form,
				signal: ctrl.signal,
			});
		} else {
			const body = { model, prompt, size };
			if (VALID_COMPLEXITIES.has(complexity)) body.complexity = complexity;
			if (quality && VALID_QUALITIES.has(quality)) body.quality = quality;
			if (moderation && VALID_MODERATIONS.has(moderation)) body.moderation = moderation;
			resp = await fetchImpl(`${baseUrl}/images/generations`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json', ...headers }, redirect,
				body: JSON.stringify(body),
				signal: ctrl.signal,
			});
		}
		if (!resp.ok) throw Object.assign(new Error(`OpenAI Images HTTP ${resp.status}`), { status: resp.status });
		const payload = provider ? await readJson(resp, ctrl.signal, 28 * 1024 * 1024) : await resp.json();
		const item = payload?.data?.[0];
		let raw;
		if (item?.b64_json) {
			raw = Buffer.from(item.b64_json, 'base64');
		} else if (item?.url && provider) {
			raw = await downloadImage(item.url, {
				baseUrl, fetchImpl, signal: ctrl.signal, headers: provider.downloadAuth === true ? headers : undefined,
			});
		} else if (item?.url) {
			const imgResp = await fetchImpl(item.url, { signal: ctrl.signal });
			if (!imgResp.ok) throw new Error(`下载 OpenAI 成图失败 HTTP ${imgResp.status}`);
			raw = Buffer.from(await imgResp.arrayBuffer());
		} else {
			throw new Error('OpenAI Images 响应中缺少图片数据。');
		}
		return {
			buffer: raw,
			seconds: Math.round((Date.now() - t0) / 100) / 10,
			usage: payload.usage ?? null,
		};
	} catch (error) {
		if (!provider) throw error;
		if ([400, 401, 403, 404, 405, 413, 415, 422, 429].includes(error.status)) throw error;
		throw Object.assign(new Error('OpenAI 兼容服务未返回可确认的成图，未重复提交。'), { noFallback: true });
	} finally {
		clearTimeout(timer);
	}
}

async function callSeedream({ fetchImpl, conf, model, prompt, size, refList, timeoutMs }) {
	const images = refList.map((ref) => `data:${ref.mime};base64,${ref.buffer.toString('base64')}`);
	const body = {
		model: model || conf.model,
		prompt,
		...(images.length > 0 ? { image: images } : {}),
		size,
		response_format: 'url',
		watermark: false,
	};
	const ctrl = new AbortController();
	const timer = setTimeout(() => ctrl.abort(), timeoutMs);
	const t0 = Date.now();
	try {
		const resp = await fetchImpl(conf.baseUrl, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				Authorization: `Bearer ${conf.apiKey}`,
			},
			body: JSON.stringify(body),
			signal: ctrl.signal,
		});
		if (!resp.ok) throw new Error(`Seedream HTTP ${resp.status}`);
		const payload = await resp.json();
		const item = payload?.data?.[0];
		let raw;
		if (item?.b64_json) {
			raw = Buffer.from(item.b64_json, 'base64');
		} else if (item?.url) {
			const imgResp = await fetchImpl(item.url, { signal: ctrl.signal });
			if (!imgResp.ok) throw new Error(`下载 Seedream 成图失败 HTTP ${imgResp.status}`);
			raw = Buffer.from(await imgResp.arrayBuffer());
		} else {
			throw new Error('Seedream 响应中缺少图片数据。');
		}
		return {
			buffer: raw,
			seconds: Math.round((Date.now() - t0) / 100) / 10,
			usage: payload.usage ?? null,
		};
	} finally {
		clearTimeout(timer);
	}
}

export function selectEnginePlan(cfg, { mode = 'chat', engine = 'auto', scene, fromTool = false } = {}) {
	// A scene with its own mode wins. A morning job can still request any other scene.
	const safeMode = scene === 'morning' || scene === 'wallpaper' ? scene : VALID_MODES.has(mode) ? mode : 'chat';
	const base = cfg[safeMode] || cfg.chat;
	const preset = { ...base, ...cfg.scenes?.[scene] };
	// Old tool declarations know only the bundled engine names. They must
	// not switch away from a user-configured destination or opt in to one.
	if (fromTool && engine !== 'auto' && !VALID_ENGINES.has(engine)) throw new RecipeError('请使用面板配置的自动路由。');
	const policy = cfg.scenes?.[scene]?.enginePolicy ?? cfg.enginePolicy ?? 'auto';
	if (!['auto', 'panel'].includes(policy)) throw new RecipeError('绘图引擎策略无效。');
	if (fromTool && (policy === 'panel' || !VALID_ENGINES.has(preset.engine))) engine = 'auto';
	const chosen = engine === 'auto' ? preset.engine : engine;
	const configured = name => VALID_ENGINES.has(name)
		? typeof cfg.engines[name] === 'string' && cfg.engines[name].trim()
		: Object.hasOwn(cfg.providers ?? {}, name) && providerSpec(name, cfg.providers[name]);
	if (!configured(chosen)) throw new Error('未配置绘图引擎：' + chosen);
	const quality = VALID_QUALITIES.has(preset.quality) ? preset.quality : 'medium';
	const complexity = VALID_COMPLEXITIES.has(preset.complexity) ? preset.complexity : undefined;
	const moderation = VALID_MODERATIONS.has(preset.moderation) ? preset.moderation : cfg.moderation;
	const resolution = String(preset.resolution || (safeMode === 'wallpaper' ? '4k' : '1k')).toLowerCase();
	const attempts = [chosen];
	let skippedFallback;
	if (engine === 'auto' && preset.fallback && preset.fallback !== 'none' && preset.fallback !== chosen) {
		if (configured(preset.fallback)) attempts.push(preset.fallback);
		else skippedFallback = preset.fallback;
	}
	return { mode: safeMode, quality, complexity, moderation, resolution, attempts, skippedFallback };
}

function requestComplexity(engine, model, plan, withReference) {
	if (engine === 'seedream' || engine === 'sunburst25' || model.startsWith('gpt-image-2.5-')) return;
	if (withReference || model.startsWith('gpt-image-2.6-')) return plan.complexity;
}

// Measure the engine only. Never pass provider responses or exceptions to observers.
async function reportTiming(onTiming, attempt, result, { start, sent, headers, download }) {
	const end = performance.now();
	const timing = { attempt, result, elapsedMs: Math.round(end - start) };
	if (headers !== undefined) {
		timing.headersMs = Math.round(headers - sent);
		timing.bodyMs = Math.round((download ?? end) - headers);
	}
	if (download !== undefined) timing.downloadMs = Math.round(end - download);
	try { await onTiming(timing); } catch { /* diagnostics must not trigger a retry */ }
}

// Never preserve a request body, template literals, headers, or a provider's error text.
function creationParameters(result, { prompt, outfit, referenceCount, attempts, vars }) {
	const { engine, seconds, used, model, size, quality, complexity } = result;
	const record = { engine, seconds, prompt, outfit, referenceCount, attempts };
	if (used) {
		// A workflow can hard-code some inputs and ignore others. Only attest to
		// substitutions we actually made, including the resolved random seed.
		for (const key of ['negative', 'model', 'quality', 'steps', 'cfg', 'seed']) {
			if (used.has(key)) record[key] = vars[key];
		}
		if (used.has('size') || (used.has('width') && used.has('height'))) record.size = size;
	} else {
		record.model = model;
		record.size = size;
		if (engine !== 'seedream') record.quality = quality;
		if (complexity) record.complexity = complexity;
	}
	return record;
}

function failureReason(error, times) {
	if (Number.isInteger(times.status) && times.status >= 400 && times.status <= 599) return 'http_' + times.status;
	if (error?.name === 'AbortError' || error?.name === 'TimeoutError') return 'timeout';
	if (times.sent === undefined) return 'configuration';
	return times.headers === undefined ? 'network' : 'response';
}

function publishImage(absPath, bytes) {
	// Publish the complete file in one operation without replacing a previous image.
	const tmp = absPath + '.tmp';
	const fd = openSync(tmp, 'wx', 0o600);
	try {
		try { writeFileSync(fd, bytes, { flush: true }); }
		finally { closeSync(fd); }
		try { chmodSync(tmp, 0o644); } catch { /* keep the more restrictive mode */ }
		linkSync(tmp, absPath);
	} finally {
		try { unlinkSync(tmp); } catch { /* best effort after publishing */ }
	}
}

export async function generateImage({
	prompt, scene, outfit, text, tags,
	aspect,
	engine = 'auto',
	mode = 'chat',
	extraRefs = [],
	dryRun = false,
	onStickerSheet,
	deferPublication = false,
	onTiming,
	signal,
	authorized = () => true,
	paths = resolvePaths(),
	configOverrides = {},
	settings,
	fromTool = false,
	nowMs = Date.now(),
	fetchImpl = globalThis.fetch,
} = {}) {
	let cancelled = false;
	const checkTurn = () => {
		try {
			signal?.throwIfAborted();
			if (!authorized()) throw new Error('本轮绘图授权已失效。');
		} catch (err) {
			// Losing authorization, even briefly before a download, must never start a fallback.
			cancelled = true;
			throw err;
		}
	};
	checkTurn();
	const cleanPrompt = String(prompt ?? '').trim();
	if (!cleanPrompt) throw new Error('prompt 不能为空，请描述想要生成的画面。');
	const cfg = settings ?? loadConfig(paths, configOverrides);
	validateRecipe(cfg);
	if (fromTool && !VALID_MODES.has(mode)) throw new RecipeError('绘图模式无效。');
	const defaultScene = mode === 'chat' ? cfg.defaultScene || 'daily' : mode;
	const needsScene = cfg.promptMode === 'concise' || cfg.defaultScene || text || outfit || cfg.scenes?.[defaultScene];
	const selected = scene || (needsScene ? defaultScene : undefined);
	if (selected && (typeof selected !== 'string' || !Object.hasOwn(scenes, selected))) throw new Error('未知绘图场景');
	const preset = cfg.scenes?.[selected];
	const safeAspect = VALID_ASPECTS.has(aspect) ? aspect : VALID_ASPECTS.has(preset?.aspect)
		? preset.aspect : scenes[selected]?.aspect || 'portrait';
	const plan = selectEnginePlan(cfg, { mode, engine, scene: selected, fromTool });
	const refPath = resolveRefImage(cfg, paths);
	const extraList = normalizeExtraRefs(extraRefs, paths);
	const t = shanghaiParts(nowMs);

	// Each service has its own reference policy. Never send an identity sheet
	// to a new endpoint, or an attachment to a text-only workflow, by accident.
	function prepare(id) {
		const provider = VALID_ENGINES.has(id) ? undefined : cfg.providers[id];
		const useRefs = !provider || provider.useReferences === true;
		if (!useRefs && (cfg.requireRefImage || extraList.length)) {
			throw new RecipeError('此服务未授权接收参考图。请先在绘图设置核对服务和图片用途。');
		}
		const refImage = useRefs ? refPath : null;
		const wrapper = refImage ? (extraList.length ? cfg.multiRefIdentityPrompt : cfg.identityPrompt) : cfg.textOnlyPrompt;
		const composed = selected ? scenePrompt(cfg, selected, {
			hasRef: Boolean(refImage), multi: extraList.length > 0, prompt: cleanPrompt, text, outfit,
		}) : wrapper + cleanPrompt;
		const rendered = renderPrompt(cfg.promptTemplate, {
			prompt: cleanPrompt, composed, character: cfg.characterName, features: cfg.characterFeatures,
			scene: selected, style: preset?.style || scenes[selected]?.direction, text, outfit,
		});
		const customBody = provider && provider.type !== 'openai';
		const fullPrompt = cfg.negativePrompt && !customBody ? rendered + '\nAvoid: ' + cfg.negativePrompt : rendered;
		const model = provider ? String(provider.model ?? '').trim() : cfg.engines[id].trim();
		const defaultSize = resolveSizeFor(id, plan.resolution, safeAspect);
		const vars = provider && providerVariables({ cfg, plan, prompt: fullPrompt, model, size: defaultSize,
			scene: selected, aspect: safeAspect });
		return { provider, refImage, fullPrompt, model, vars, size: vars?.size ?? defaultSize };
	}

	if (dryRun) {
		const primary = plan.attempts[0];
		const { provider, refImage, fullPrompt, model, vars, size } = prepare(primary);
		const hasRef = Boolean(refImage || extraList.length);
		let request;
		if (provider) {
			request = provider.type === 'openai'
				? { method: 'POST', url: provider.url.replace(/\/+$/, '') + (hasRef ? '/images/edits' : '/images/generations'),
					body: { model, prompt: fullPrompt, size, quality: plan.quality, ...(hasRef ? { 'image[]': '[参考图]' } : {}) } }
				: previewProvider(provider, vars, hasRef);
		}
		return {
			dryRun: true, scene: selected,
			mode: plan.mode,
			aspect: safeAspect,
			engine: primary,
			model, request, attempts: plan.attempts, negative: cfg.negativePrompt,
			quality: primary === 'seedream' ? plan.resolution.toUpperCase() : plan.quality,
			complexity: provider ? undefined : requestComplexity(primary, model, plan, hasRef),
			moderation: primary === 'seedream' || provider ? undefined : plan.moderation,
			size, refImage,
			extraRefCount: extraList.length,
			fullPrompt,
		};
	}

	const sharp = imageDecoder();

	const errors = [];
	const attempts = [];
	let success = null;
	for (const [index, eng] of plan.attempts.entries()) {
		checkTurn();
		const { provider, refImage, fullPrompt, model, vars, size } = prepare(eng);
		if (settings && provider) {
			// A removed, retargeted or newly restricted provider no longer has
			// permission to receive the old job, even if it needed no API key.
			const latest = loadConfig(paths, configOverrides).providers[eng];
			if (!sameEndpoint(latest, provider) || (provider.useReferences && !latest.useReferences) ||
				(provider.downloadAuth && !latest.downloadAuth))
				throw new RecipeError('绘图服务或授权已变更，本次未提交。');
		}
		const refList = refImage ? [fileReference(refImage), ...extraList] : extraList;
		const times = { start: performance.now() };
		const checkedFetch = async (url, init) => {
			checkTurn();
			const requestSignal = signal ? AbortSignal.any([signal, init.signal]) : init.signal;
			requestSignal.throwIfAborted();
			const primary = init.method === 'POST';
			if (primary) times.sent = performance.now();
			else times.download = performance.now();
			const response = await fetchImpl(url, { ...init, signal: requestSignal });
			if (primary) times.headers = performance.now();
			if (!response.ok) {
				times.status = response.status;
				// Release failed downloads as well as failed POSTs before starting the next engine.
				try { await response.body?.cancel(); } catch { /* keep the HTTP status */ }
			}
			return response;
		};
		try {
			if (provider) {
				const apiKey = providerKey(paths, eng, provider);
				const args = { provider, refList, apiKey, fetchImpl: checkedFetch, signal, timeoutMs: cfg.timeoutMs };
				const res = provider.type === 'openai'
					? await callOpenAiImage({ ...args, baseUrl: provider.url.replace(/\/+$/, ''), model, prompt: fullPrompt, size, quality: plan.quality })
					: await requestProvider({ ...args, vars });
				success = { ...res, engine: eng, model, quality: plan.quality, size };
			} else if (eng !== 'seedream') {
				const complexity = requestComplexity(eng, model, plan, refList.length > 0);
				const apiKey = loadOpenAiKey(paths.credPath);
				if (!apiKey) throw new Error('缺少 OPENAI_API_KEY / OPENAI_IMAGE_API_KEY 凭证。');
				const res = await callOpenAiImage({
					fetchImpl: checkedFetch, baseUrl: cfg.openaiBaseUrl, apiKey, model, prompt: fullPrompt, size,
					quality: plan.quality, complexity, moderation: plan.moderation,
					refList, timeoutMs: cfg.timeoutMs,
				});
				success = { ...res, engine: eng, model, quality: plan.quality, complexity, moderation: plan.moderation, size };
			} else {
				const conf = loadSeedreamConfig(paths.seedreamPath);
				if (!conf) throw new Error('缺少 $DSH_HOME/seedream.json 配置或 SEEDREAM_API_KEY。');
				const res = await callSeedream({
					fetchImpl: checkedFetch, conf, model, prompt: fullPrompt, size,
					refList, timeoutMs: cfg.timeoutMs,
				});
				success = { ...res, engine: eng, model, quality: plan.resolution.toUpperCase(), size };
			}
			attempts.push({ engine: eng, status: 'success' });
			success.creation = creationParameters(success, {
				prompt: fullPrompt, outfit, referenceCount: refList.length, attempts, vars,
			});
			success.usedRefImage = Boolean(refImage);
			checkTurn();
			break;
		} catch (err) {
			if (cancelled || err.noFallback || err instanceof RecipeError) throw err;
			checkTurn();
			const reason = failureReason(err, times);
			attempts.push({ engine: eng, status: 'failed', reason });
			const message = { configuration: '请检查配置和密钥', network: '连接失败', timeout: '请求超时', response: '未获取有效图片' };
			errors.push(`${eng}: ${message[reason] ?? reason.replace('http_', 'HTTP ')}`);
		} finally {
			if (onTiming) void reportTiming(onTiming, index + 1, cancelled ? 'cancelled' : success ? 'ok' : 'error', times);
		}
	}

	checkTurn();
	if (!success) {
		if (plan.skippedFallback) errors.push('未配置备用绘图引擎：' + plan.skippedFallback);
		throw new Error(`生图失败（${errors.join('；')}）`);
	}

	let ext = imageFormat(success.buffer);
	if (!ext) throw new Error('生成结果缺少可识别的图片文件头。');
	// libpng can return every row even when the final IEND chunk is missing.
	if (ext === '.png' && !success.buffer.includes(Buffer.from('0000000049454e44ae426082', 'hex'))) {
		throw new Error('生成图片缺少完整的 PNG 结束块。');
	}
	try {
		// Header metadata alone can survive a truncated download. Decode all rows
		// without changing the original bytes or triggering another paid request.
		await sharp(success.buffer, { failOn: 'warning', limitInputPixels: 20_000_000 }).greyscale().raw().toBuffer();
	} catch (cause) {
		throw new Error('生成图片无法完整解码。', { cause });
	}
	checkTurn();
	try {
		success.buffer = await processImage(sharp, success.buffer, cfg.postprocess);
		ext = imageFormat(success.buffer);
		if (!ext) throw new Error();
	} catch (cause) {
		throw new Error('图片后处理失败，已停止，未重复提交绘图。', { cause });
	}
	checkTurn();
	const filename = `${cfg.outputPrefix}-${plan.mode}-${t.compactDate}-${t.compactTime}-${randomBytes(6).toString('hex')}${ext}`;
	const absPath = join(paths.generatedDir, filename);
	const sha256 = createHash('sha256').update(success.buffer).digest('hex');
	const relPath = relative(paths.workspace, absPath).replace(/\\/g, '/');
	const shortTags = drawingTags({ category: scenes[selected]?.label || '日常插画', outfit_style: outfit }, tags);
	// Deferred originals are private to the in-flight job. Even the album's
	// unindexed file scan must never discover a rejected image.
	let published = false;
	async function publish({ drawRequestId, sessionId, active = () => true } = {}) {
		checkTurn();
		if (published || !active()) throw new Error('验图已失效');
		published = true;
		function saveOriginal() {
			mkdirSync(paths.generatedDir, { recursive: true });
			publishImage(absPath, success.buffer);
		}
		// Synchronous tools keep their original recovery semantics. Deferred
		// jobs must still be live after any asynchronous sticker processing.
		if (!deferPublication) saveOriginal();
		if (selected === 'sticker' && onStickerSheet && cfg.postprocess.saveStickers) {
			await onStickerSheet(success.buffer, active);
			checkTurn();
			if (!active()) throw new Error('验图已失效');
		}
		if (deferPublication) saveOriginal();
		const archived = recordAlbumEvent(paths, { ts: t.iso, relPath, sha256, mode: plan.mode, scene: selected, aspect: safeAspect,
			engine: success.engine, model: success.model, tags: shortTags, prompt: cleanPrompt, outfit, text, creation: success.creation,
			drawRequestId, sessionId });
		if (deferPublication && !archived) {
			unlinkSync(absPath);
			throw new Error('验收图未能保存相册记录');
		}
		if (plan.mode !== 'morning') return appendHistory(paths, {
			ts: t.iso, date: t.date.slice(5), status: 'generated', relPath, sha256, scene: selected, aspect: safeAspect,
			engine: success.engine, model: success.model, quality: success.quality, tags: shortTags,
		});
	}
	return {
		absPath, sha256, scene: selected, tags: shortTags, relPath,
		...(deferPublication ? { publish, bytes: success.buffer } : { historySaved: await publish() }),
		mode: plan.mode,
		aspect: safeAspect,
		engine: success.engine,
		model: success.model,
		quality: success.quality,
		complexity: success.complexity,
		moderation: success.moderation,
		size: success.size,
		extraRefCount: extraList.length,
		usedRefImage: success.usedRefImage,
		seconds: success.seconds,
		usage: success.usage,
	};
}

function appendHistory(paths, entry) {
	try {
		mkdirSync(dirname(paths.historyPath), { recursive: true });
		appendFileSync(paths.historyPath, JSON.stringify(entry) + '\n', { encoding: 'utf8', mode: 0o600, flush: true });
		return true;
	} catch {
		return false;
	}
}

export function resolveSafeGeneratedImage(imagePath, paths = resolvePaths()) {
	const raw = String(imagePath ?? '').trim();
	if (!raw) throw new Error('image 路径不能为空。');
	const candidate = isAbsolute(raw) ? resolve(raw) : resolve(paths.workspace, raw);
	if (!existsSync(candidate)) throw new Error(`图片文件不存在：${raw}`);
	const realFile = realpathSync(candidate);
	const realGenDir = existsSync(paths.generatedDir) ? realpathSync(paths.generatedDir) : resolve(paths.generatedDir);
	const rel = relative(realGenDir, realFile);
	if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
		throw new Error('仅允许发送 _generated/ 目录内刚生成的图片。');
	}
	if (!IMAGE_EXT.has(extname(realFile).toLowerCase())) {
		throw new Error('不支持的图片文件格式。');
	}
	if (!statSync(realFile).isFile()) throw new Error('目标路径不是普通文件。');
	return realFile;
}

// Pass a path confined by resolveSafeGeneratedImage. Delivery and digest checks
// must see the same bounded snapshot even if the file changes during a send.
export function readGeneratedImage(absPath, maxBytes, label = '生成图片') {
	if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) throw new RangeError('图片大小上限须为正整数字节。');
	const fd = openSync(absPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const stat = fstatSync(fd);
		if (!stat.isFile() || !stat.size || stat.size > maxBytes) {
			throw new Error(`${label}必须是非空普通文件且不能超过 ${maxBytes / 1024 / 1024} MiB。`);
		}
		const bytes = Buffer.alloc(stat.size);
		if (readSync(fd, bytes) !== stat.size) throw new Error(`无法完整读取${label}。`);
		const ext = extname(absPath).toLowerCase();
		if (bytes.length <= 12 || imageFormat(bytes) !== (ext === '.jpeg' ? '.jpg' : ext)) {
			throw new Error(`${label}文件头与格式不符，仅支持 PNG、JPEG 和 WebP。`);
		}
		return bytes;
	} finally { closeSync(fd); }
}

export function readMorningImage(absPath) {
	return readGeneratedImage(absPath, MAX_MORNING_BYTES, '早安图片');
}

function defaultRunQqSend(qqSendPath, caption, absPath, { dshHome, owner, sessionId, signal }) {
	return new Promise((resolvePromise, rejectPromise) => {
		if (!qqSendPath || !existsSync(qqSendPath)) {
			rejectPromise(Object.assign(new Error('请在已授权的网关会话中发送，或显式指定可用的 QQ 发送脚本。'), { unsent: true }));
			return;
		}
		const env = { DSH_HOME: dshHome, NODE_NO_WARNINGS: '1' };
		if (owner !== undefined) env.QQ_TARGET = String(owner ?? '');
		if (sessionId !== undefined) env.FISH_QQ_EXPECTED_SESSION = String(sessionId ?? '');
		execFile(process.execPath, [qqSendPath, caption, absPath], { timeout: 30_000, maxBuffer: 65536, env, signal }, (err, stdout, stderr) => {
			if (err) {
				const reason = String(stderr ?? '').trim();
				const refused = err.code === 1 && reason === 'QQ 已拒收';
				const unsent = err.code === 2 && reason === 'QQ 未发送';
				const detail = unsent ? 'QQ 未发送，请核对主人绑定、暂停状态、连接和附件后再试。'
					: refused ? 'QQ 已拒收，未写入历史。' : '未确认 QQ 发送结果，请先核对回执，勿重复发送。';
				rejectPromise(Object.assign(new Error(detail), { refused, unsent }));
				return;
			}
			resolvePromise(String(stdout || '').trim());
		});
	});
}

function reserveMorning(paths, bytes, t, at) {
	const dir = join(paths.dshHome, 'fish-soul', 'morning-receipts');
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const floor = new Date(Date.parse(t.date + 'T00:00:00Z') - 7 * 86400_000).toISOString().slice(0, 10).replaceAll('-', '');
	for (const file of readdirSync(dir)) {
		if (/^\d{8}-[a-f0-9]{64}\.json$/.test(file) && file.slice(0, 8) < floor) {
			try { unlinkSync(join(dir, file)); } catch { /* old receipts */ }
		}
	}
	const digest = createHash('sha256').update(bytes).digest('hex');
	const file = join(dir, t.compactDate + '-' + digest + '.json');
	try {
		writeFileSync(file, JSON.stringify({ status: 'pending', at }), { flag: 'wx', mode: 0o600, flush: true });
	} catch (error) {
		if (error.code === 'EEXIST') throw new Error('本日此图已有发送记录或待核对回执，禁止重复推送。');
		throw new Error('无法预留发送回执，未发送。');
	}
	return file;
}

function confirmMorning(receipt, at, messageId) {
	const tmp = receipt + '.' + randomBytes(12).toString('hex') + '.tmp';
	try {
		writeFileSync(tmp, JSON.stringify({ status: 'sent', at, messageId }), { flag: 'wx', mode: 0o600, flush: true });
		renameSync(tmp, receipt);
		return true;
	} catch (error) {
		if (error.code !== 'EEXIST') {
			try { unlinkSync(tmp); } catch { /* ignore */ }
		}
		return false;
	}
}

export async function sendMorning({
	image,
	caption,
	tags = null,
	generatedTags,
	aspect = 'portrait',
	engine = '',
	model = '',
	quality = 'medium',
	prompt = '',
	paths = resolvePaths(),
	nowMs = Date.now(),
	owner, sessionId, signal,
	runQqSend = defaultRunQqSend,
} = {}) {
	const cleanCaption = String(caption ?? '').trim();
	if (!cleanCaption) throw new Error('caption 不能为空，请写一句发给主人的早安配文。');
	const absPath = resolveSafeGeneratedImage(image, paths);
	const t = shanghaiParts(nowMs);
	const relPath = relative(paths.workspace, absPath).replace(/\\/g, '/');

	const cleanTags = drawingTags(generatedTags, tags);
	const hasTags = Object.keys(cleanTags).length > 0;

	const entry = {
		ts: t.iso,
		date: t.date.slice(5),
		outfit: cleanTags.outfit_style || '',
		caption: cleanCaption,
		image: absPath,
		relPath,
		aspect: VALID_ASPECTS.has(aspect) ? aspect : 'portrait',
		engine: String(engine || ''),
		...(model ? { model } : {}),
		...(quality ? { quality } : {}),
		...(hasTags ? { tags: cleanTags } : {}),
		...(prompt ? { prompt: String(prompt).slice(0, 400) } : {}),
	};
	signal?.throwIfAborted();
	const bytes = readMorningImage(absPath);
	const at = new Date(nowMs).toISOString();
	const receipt = reserveMorning(paths, bytes, t, at);
	let sendOut;
	try {
		sendOut = await runQqSend(paths.qqSendPath, cleanCaption, absPath, { dshHome: paths.dshHome, owner, sessionId, signal, bytes });
	} catch (error) {
		if (error?.refused === true || error?.unsent === true) {
			try { unlinkSync(receipt); }
			catch { throw new Error('QQ 未发送或已拒收，登记清理失败，请核对本机回执。', { cause: error }); }
		}
		throw error;
	}
	const match = typeof sendOut === 'string' && /^已发送 message_id=(-?[1-9]\d{0,19})$/.exec(sendOut.trim());
	if (!match) throw new Error('缺少有效的 QQ 成功回执，未写入历史。请核对后再操作，勿重复推送。');
	entry.messageId = match[1];
	const receiptSaved = confirmMorning(receipt, at, entry.messageId);
	const historySaved = appendHistory(paths, { ...entry, status: 'sent' });
	recordAlbumEvent(paths, { relPath, sha256: createHash('sha256').update(bytes).digest('hex'), caption: cleanCaption });
	return { ok: true, receiptSaved, historySaved, sendOut, absPath, relPath, entry };
}

function parseCliArgs(argv) {
	const out = { _: [], ref: [] };
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a === '--ref' && argv[i + 1]) {
			out.ref.push(argv[++i]);
		} else if (a.startsWith('--')) {
			const key = a.slice(2);
			const next = argv[i + 1];
			if (!next || next.startsWith('--')) out[key] = true;
			else { out[key] = next; i += 1; }
		} else {
			out._.push(a);
		}
	}
	return out;
}

async function runCli() {
	const args = parseCliArgs(process.argv.slice(2));
	const cmd = args._[0] || 'brief';
	if (cmd === 'brief') {
		console.log(await buildBrief({ scene: args.scene, mode: args.mode }));
		return;
	}
	if (cmd === 'draw') {
		const res = await generateImage({
			prompt: args.prompt, scene: args.scene, outfit: args.outfit, text: args.text,
			tags: args.tags ? JSON.parse(args.tags) : undefined, aspect: args.aspect,
			engine: args.engine || 'auto',
			mode: args.mode || 'chat',
			extraRefs: args.ref,
			dryRun: Boolean(args['dry-run']),
		});
		console.log(JSON.stringify(res, null, 2));
		return;
	}
	if (cmd === 'send_morning') {
		if (typeof args['qq-send'] !== 'string' || !/^[1-9]\d{4,14}$/.test(args.owner) || typeof args['session-id'] !== 'string') {
			throw new Error('独立命令没有网关会话。请使用插件，或显式提供 --qq-send、--owner 和 --session-id。');
		}
		const tags = args.tags ? JSON.parse(args.tags) : null;
		const res = await sendMorning({
			paths: resolvePaths({ qqSendPath: args['qq-send'] }),
			owner: args.owner,
			sessionId: args['session-id'],
			image: args.image,
			caption: args.caption,
			tags,
			aspect: args.aspect || 'portrait',
			engine: args.engine || '',
			model: args.model || '',
			quality: args.quality || 'medium',
			prompt: args.prompt || '',
		});
		console.log(JSON.stringify(res, null, 2));
		return;
	}
	console.error(`未知命令：${cmd}（支持 brief | draw | send_morning）`);
	process.exit(2);
}

if (process.argv[1] && resolve(process.argv[1]) === __filename) {
	runCli().catch((err) => {
		console.error(err instanceof Error ? err.message : String(err));
		process.exit(1);
	});
}
