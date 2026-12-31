import { readObject, instanceLayers, instancePanel, deepMerge, environmentSettings } from '@zhaoyue-soul/shared/instance';
import { readFileSync, writeFileSync, existsSync, renameSync, rmSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { configPath } from './storage/instance.js';
import { dshHome } from '@zhaoyue-soul/shared/instance';
import { ownerRecallSettings } from './recall-limits.js';
import { validateBackground } from './background-policy.js';
import { readOwnerBrain } from './owner-brain.js';
import { readShareConfig } from './desktop-share.js';
import { isDeepStrictEqual } from 'node:util';

// Subscription consent has its own workflow and is never cleared by this UI.
const inheritable = ['route', 'effort', 'acpModel', 'fallbackApi', 'desktopEffort', 'roomEffort'];

/**
 * 读 fish-soul-config.json。去掉 BOM（Windows 记事本 / PowerShell 存的 UTF-8 常带），
 * 读不懂时返回 { ok: false }——以前当成 {} 处理，设置页一保存就只剩这次改的那几项，别的（accessToken、key…）全丢（#26）。
 */
export function readConfigFile(path = configPath()) {
	if (!existsSync(path)) return { ok: true, value: {} };
	let text;
	try { text = readFileSync(path, 'utf8'); } catch (error) { return { ok: false, error: String(error instanceof Error ? error.message : error) }; }
	text = text.replace(/^\uFEFF/, '');
	if (text.trim() === '') return { ok: true, value: {} };
	try {
		const value = JSON.parse(text);
		if (value === null || typeof value !== 'object' || Array.isArray(value)) return { ok: false, error: '最外层不是 { }' };
		return { ok: true, value };
	} catch (error) {
		return { ok: false, error: String(error instanceof Error ? error.message : error) };
	}
}

/** 合并写回。文件读不懂就拒绝写（抛错，设置页会提示），免得把整份设置覆盖成只剩这次的改动；写入先写临时文件再改名。 */
export function saveConfigFile(patch, path = configPath()) {
	return editConfigFile(local => deepMerge(local, patch), path);
}

function editConfigFile(update, path = configPath()) {
	const cur = readConfigFile(path);
	if (!cur.ok) throw new Error(`fish-soul-config.json 格式不对，没保存（${cur.error}）。先把文件改对（或删掉重新设置），再保存`);
	const next = update(cur.value);
	const tmp = `${path}.${randomUUID()}.tmp`;
	try {
		writeFileSync(tmp, JSON.stringify(next, null, 2), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
		renameSync(tmp, path);
	} finally {
		rmSync(tmp, { force:true });
	}
	return next;
}

export function createCoreSettings(config, log) {
	// 配置来源：宿主 Config（schema 默认值）为底，设置页写的文件覆盖其上——
	// 旧实现 {...file, ...host} 浅合并会让 schema 的空默认值把文件里的 Key/BaseURL 清空。
	const file = process.env.ZHAOYUE_CONFIG;
	const instance = file ? readObject(file) : undefined;
	const hostPanel = instancePanel(instance, file, dshHome());
	const hostConfig = instanceLayers(process.env, instance).reduce(deepMerge, config ?? {});
	const fileCfg = readConfigFile();
	if (!fileCfg.ok) log('warn', `[fish-soul] ${configPath()} 读不懂（${fileCfg.error}），这次先按默认设置跑；设置页保存会被拒绝，免得覆盖掉原文件，改好后重启`);
	const envSettings = environmentSettings();
	const effectiveConfig = local => deepMerge(deepMerge(hostConfig, local), envSettings);
	let localConfig = fileCfg.ok ? fileCfg.value : {};
	let currentConfig = effectiveConfig(localConfig);
	validateBackground(currentConfig);
	const getConfig = () => currentConfig;
	const ownerPreferences = (local = localConfig) => {
		const base = readOwnerBrain(hostConfig);
		const overrides = inheritable.filter(k => Object.hasOwn(local.ownerBrain ?? {}, k));
		const revision = createHash('sha256').update(JSON.stringify([base, local.ownerBrain])).digest('hex');
		return { base, overrides, revision };
	};
	const saveConfig = (patch, inherit) => {
		localConfig = editConfigFile(local => {
			if (inherit) {
				const { overrides, revision } = ownerPreferences(local);
				if (revision !== inherit.revision || !overrides.includes(inherit.field))
					throw new Error('主脑设置已变动，请刷新后重试');
				delete local.ownerBrain[inherit.field];
				if (!Object.keys(local.ownerBrain).length) delete local.ownerBrain;
			}
			// The panel's confirmation was made against the running settings.
			// Never overwrite a grant revoked on disk by another writer.
			if (patch.desktopPet?.share && !isDeepStrictEqual(readShareConfig(effectiveConfig(local)), readShareConfig(currentConfig)))
				throw new Error('共享授权已变动，请重新加载配置后重试');
			if (patch.ownerBrain) {
				// Legacy clients always echo both selectors when editing any other field.
				const current = readOwnerBrain(currentConfig);
				const brain = { ...patch.ownerBrain };
				for (const key of ['route', 'effort']) if (brain[key] === current[key]) delete brain[key];
				patch = { ...patch, ownerBrain: brain };
			}
			// Retire a previous panel key when that account is explicitly
			// changed or cleared. Leave inherited instance credentials alone.
			for (const [id, entry] of Object.entries(patch.tools?.web?.engines ?? {})) {
				if (entry.apiKey !== undefined && local.tools?.web?.apiKeys)
					delete local.tools.web.apiKeys[id === 'tavily-api' ? 'tavily' : id];
			}
			const next = deepMerge(local, patch);
			if (patch.backgroundModels !== undefined || patch.ownerBrain || inherit) validateBackground(effectiveConfig(next));
			return next;
		});
		currentConfig = effectiveConfig(localConfig);
	};
	const embeddingCfg = () => ({
		enabled: currentConfig.embedding?.enabled !== false,
		baseURL: currentConfig.embedding?.baseURL ?? '',
		apiKey: currentConfig.embedding?.apiKey ?? '',
		model: currentConfig.embedding?.model ?? '',
		timeoutMs: currentConfig.embedding?.timeoutMs ?? 800,
		writeTimeoutMs: currentConfig.embedding?.writeTimeoutMs ?? 10_000
	});
	const retrievalCfg = () => ({
		fusionMethod: currentConfig.retrieval?.fusionMethod ?? 'rrf',
		rerank: currentConfig.retrieval?.rerank,
		topK: currentConfig.retrieval?.topK ?? 5,
		tokenBudget: currentConfig.retrieval?.tokenBudget ?? 1200,
		...ownerRecallSettings(currentConfig.retrieval),
		tierWeights: currentConfig.retrieval?.tierWeights
	});

	return { getConfig, saveConfig, ownerPreferences, retrievalCfg, embeddingCfg, hostPanel };
}
