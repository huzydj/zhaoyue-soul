import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, resolve } from 'node:path';

// Launchers export an absolute instance directory. Plugins loaded directly by
// DSH share the host's default, independent of their source or working directory.
export function dshHome(env = process.env) {
	const path = env.DSH_HOME?.trim();
	return path ? resolve(path) : resolve(homedir(), '.dsh');
}

export function readObject(file) {
	let data;
	try { data = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); }
	catch (e) { throw new Error(`Cannot read JSON object from ${file} (${e.code || 'invalid JSON'})`); }
	if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error(`Expected object in ${file}`);
	return data;
}

export function relativePath(base, path) {
	return path.startsWith('~/') ? resolve(homedir(), path.slice(2)) : resolve(base, path);
}

// Host service names come only from the operator's instance file. Never
// let a panel save, a cloned DSH_HOME or a shell wildcard select a unit.
const panelServices = new Set(['gateway', 'room', 'speaker', 'brain', 'asr', 'backupJob', 'healthJob']);
const panelTimers = new Set(['backup', 'health', 'cache']);
export function instancePanel(config, file, home) {
	const backup = config?.panel?.backupDir;
	const units = config?.panel?.units ?? {};
	if (!file || (config?.panel?.units == null && backup == null)) return;
	if (backup != null && (typeof backup !== 'string' || !backup.trim())) throw new Error('Invalid panel.backupDir');
	if (typeof units !== 'object' || Array.isArray(units)) throw new Error('Expected panel.units to be an object');
	for (const [key, unit] of Object.entries(units)) {
		const suffix = panelServices.has(key) ? '.service' : panelTimers.has(key) ? '.timer' : null;
		if (!suffix || typeof unit !== 'string' || !unit.endsWith(suffix) || !/^[A-Za-z0-9_][A-Za-z0-9_@.-]{1,254}$/.test(unit))
			throw new Error('Invalid service or timer in panel.units');
	}
	const state = relativePath(dirname(file), config.stateDir || 'state');
	if (state === home && (Object.keys(units).length || backup))
		return { state, units, ...(backup ? { backupDir: relativePath(dirname(file), backup) } : {}) };
}

// Read only selected settings. Never write through to the source, import an
// account or start an old transport as a side effect of adopting a persona.
export function instanceLayers(env = process.env, loaded) {
	const layers = [];
	if (env.ZHAOYUE_CONFIG) {
		const config = loaded ?? readObject(env.ZHAOYUE_CONFIG);
		layers.push(readObject(new URL('../../templates/config.example.json', import.meta.url)));
		const source = config.settingsSource;
		if (source) {
			const allowed = ['voice', 'embedding', 'behavior', 'conversation', 'retrieval', 'slang', 'growth'];
			const old = readObject(relativePath(dirname(env.ZHAOYUE_CONFIG), source.path));
			const selected = {};
			for (const key of source.sections) {
				if (!allowed.includes(key) || !Object.hasOwn(old, key)) throw new Error(`Unsupported or missing settingsSource section: ${key}`);
				selected[key] = old[key];
			}
			layers.push(selected);
		}
		if (config.core) {
			const { sessions } = config.core;
			layers.push(sessions?.workspacePath?.trim() ? { ...config.core, sessions: {
				...sessions, workspacePath: relativePath(dirname(env.ZHAOYUE_CONFIG), sessions.workspacePath.trim())
			} } : config.core);
		}
	}
	return layers;
}

// Explicit process settings survive a settings-panel save without serializing secrets.
export function environmentSettings(env = process.env) {
	const result = {};
	if (env.ZHAOYUE_STT_API_KEY || env.ZHAOYUE_TTS_API_KEY) {
		result.voice = {};
		if (env.ZHAOYUE_STT_API_KEY) result.voice.sttApiKey = env.ZHAOYUE_STT_API_KEY;
		if (env.ZHAOYUE_TTS_API_KEY) result.voice.ttsApiKey = env.ZHAOYUE_TTS_API_KEY;
	}
	if (env.ZHAOYUE_EMBEDDING_BASE_URL) {
		result.embedding = {
			enabled: true, baseURL: env.ZHAOYUE_EMBEDDING_BASE_URL,
			model: env.ZHAOYUE_EMBEDDING_MODEL || 'bge-m3',
			apiKey: env.ZHAOYUE_EMBEDDING_API_KEY || '',
		};
	}
	return result;
}

/** 深合并：over 中的普通对象递归合并，其余值（含数组）整体覆盖；undefined 不覆盖。 */
export function deepMerge(base, over) {
	const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
	if (!isObj(base)) return isObj(over) ? { ...over } : (over === undefined ? base : over);
	const out = { ...base };
	if (!isObj(over)) return out;
	for (const [k, v] of Object.entries(over)) {
		if (v === undefined) continue;
		// 更换后台普通 API 是完整的模型选择，不能从下层配置继承另一家的思考档位。
		if (k === 'api' && isObj(v) && v.provider && v.model) { out[k] = { ...v }; continue; }
		out[k] = isObj(v) && isObj(out[k]) ? deepMerge(out[k], v) : v;
	}
	return out;
}
