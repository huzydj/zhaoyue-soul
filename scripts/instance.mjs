import { SEARCH_ROUTE_ID } from '@zhaoyue-soul/shared/web-search';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, parseEnv } from 'node:util';
import { parse, stringify } from 'yaml';
import { configureProviders } from './model-providers.mjs';
import { checkLoop } from './dsh/loop.mjs';
import { localVideoPolicy, videoPolicy } from '@zhaoyue-soul/shared/video-policy';
import { configuredFfmpeg } from '@zhaoyue-soul/shared/ffmpeg';
import { validateBackground, rerankPort, validTimeZone, commandAliasError } from '@zhaoyue-soul/core/cli';
import { deepMerge, instanceLayers, instancePanel, readObject, relativePath } from '@zhaoyue-soul/shared/instance';

export const root = fileURLToPath(new URL('../', import.meta.url));
export const templates = join(root, 'templates');
const paths = {
	'machine-senses': 'addons/machine-senses/index.js',
	'character-draw': 'addons/character-draw/index.mjs',
	'cli-bridge': 'addons/cli-bridge/index.mjs',
	'deep-video': 'addons/deep-video/index.js',
	'sensor-provider-example': 'addons/sensor-provider-example/index.mjs',
	'web-search-routing': 'packages/web-search-routing/index.mjs',
};

// The extensionless npm shim is a shell script on Windows. Run the installed
// JS entry with the current Node binary, keeping all arguments out of a shell.
export function dshCommand(appDir, override, platform = process.platform) {
	if (override) return { bin: override, binArgs: [] };
	if (platform !== 'win32') return { bin: join(appDir, 'node_modules', '.bin', 'dsh'), binArgs: [] };
	const pkg = join(appDir, 'node_modules', '@deepseek-ai', 'dsh');
	const { bin } = readObject(join(pkg, 'package.json'));
	const entry = typeof bin === 'string' ? bin : bin?.dsh;
	if (!entry) throw new Error('DSH entry missing. Run npm ci or check DSH_APP_DIR.');
	return { bin: process.execPath, binArgs: [resolve(pkg, entry)] };
}

export function instance(command) {
	const str = { type: 'string' };
	const flag = { type: 'boolean' };
	const { values: opts } = parseArgs({ options: {
		config: str, 'dsh-home': str, profile: str, help: { ...flag, short: 'h' },
		...(command === 'doctor' ? { models: flag, sources: flag } : {}),
		...(command === 'init' ? { 'with-bridge': flag, force: flag, 'relocate-from': str } : {}),
		...(command === 'room:voice' ? { 'no-barge-in': flag } : {}),
		...(command === 'start' || command.startsWith('room:') ? { 'print-cmd': flag, 'no-open': flag } : {}),
		...(command === 'start' ? { host: str, port: str,
			'public-url': str, 'trusted-host': { ...str, multiple: true }, 'tls-cert': str, 'tls-key': str } : {}),
	} });
	if (opts.help) {
		console.log(`npm run ${command} -- [--config file.json] [--dsh-home dir] [--profile web]` +
			(command === 'doctor' ? ' [--models] [--sources]' : command === 'init' ? ' [--with-bridge] [--force] [--relocate-from previous.json]' : command === 'start' ? ' [--host ip] [--port port] [--print-cmd]' : ''));
		process.exit(0);
	}
	const file = opts.config || process.env.ZHAOYUE_CONFIG;
	const base = file ? dirname(resolve(file)) : root;
	const fromBase = p => relativePath(base, p);
	const config = file ? readObject(resolve(file)) : {};
	const envFile = join(base, '.env');
	const env = { ...(existsSync(envFile) ? parseEnv(readFileSync(envFile, 'utf8')) : {}), ...process.env };
	for (const [field, name] of [['timeZone', 'ZHAOYUE_TIME_ZONE'], ['roleTimeZone', 'ZHAOYUE_ROLE_TIME_ZONE']]) {
		if (config[field] !== undefined) env[name] ??= config[field];
		if (env[name] !== undefined && !validTimeZone(env[name])) throw new Error('Invalid IANA time zone for ' + field);
	}
	const aliasError = commandAliasError(config.core?.commandAliases);
	if (aliasError) throw new Error(aliasError);
	const localVideo = localVideoPolicy(config.localVideo, env);
	env.ZHAOYUE_LOCAL_VIDEO_MIB = String(localVideo.maxMiB);
	env.ZHAOYUE_LOCAL_VIDEO_SECONDS = String(localVideo.maxSeconds);
	if (file) env.ZHAOYUE_CONFIG = resolve(file);
	else delete env.ZHAOYUE_CONFIG;
	const home = resolve(opts['dsh-home'] || env.DSH_HOME?.trim() || fromBase(config.stateDir || 'state'));
	const offline = existsSync(join(home, '.zhaoyue-offline')) || (file && existsSync(join(base, '.zhaoyue-offline')));
	if (offline && (command === 'start' || command.startsWith('room:')) && !opts['print-cmd'])
		throw new Error('Offline restore. Review the instance, credentials and queues before removing .zhaoyue-offline.');
	instancePanel(config, env.ZHAOYUE_CONFIG, home);
	const profile = opts.profile || env.DSH_PROFILE || config.profile || 'web';
	if (!/^[\w-]+$/.test(profile)) throw new Error('Invalid profile name');
	const dir = join(home, 'profiles', profile);
	const appDir = resolve(env.DSH_APP_DIR || root);
	const { bin, binArgs } = dshCommand(appDir, env.DSH_BIN);
	const customApp = !!env.DSH_BIN || appDir !== resolve(root);
	if (['init', 'start', 'doctor'].includes(command)) {
		const loop = checkLoop({ appDir, env });
		if (command === 'doctor') console.log('[OK]', loop);
	}
	Object.assign(env, { DSH_HOME: home, DSH_APP_DIR: appDir });
	const host = opts.host || env.ZHAOYUE_WEB_HOST || config.web?.host || '127.0.0.1';
	const port = Number(opts.port ?? env.ZHAOYUE_WEB_PORT ?? config.web?.port ?? 3080);
	if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid web.port');
	const web = webOptions(config.web, opts, fromBase);
	const rerank = config.retrieval?.rerankPort;
	if (rerank !== undefined && (!Number.isInteger(rerank) || !rerankPort(rerank)))
		throw new Error('Expected retrieval.rerankPort to be an integer in 1024..65535.');
	if (rerank !== undefined) env.ZHAOYUE_RERANK_PORT ??= String(rerank);
	if (env.ZHAOYUE_RERANK_PORT !== undefined && !rerankPort(env.ZHAOYUE_RERANK_PORT))
		throw new Error('Invalid ZHAOYUE_RERANK_PORT. Use a local port in 1024..65535.');
	const marker = join(home, '.zhaoyue-instance');
	const saved = existsSync(marker) ? readObject(marker) : {};
	const matchesInstance = saved.config === (env.ZHAOYUE_CONFIG || '');
	if (opts['with-bridge'] && config.bridge?.enabled === false)
		throw new Error('--with-bridge conflicts with bridge.enabled=false. Set bridge.enabled to true in the instance file.');
	const bridge = {
		enabled: (config.bridge?.enabled ?? (opts['with-bridge'] || saved.withBridge === true)) === true,
		host: env.ZHAOYUE_BRIDGE_HOST || config.bridge?.host || '127.0.0.1',
		port: Number(env.ZHAOYUE_BRIDGE_PORT || (config.bridge?.port ?? 17743)),
	};
	if (!['localhost', '127.0.0.1'].includes(bridge.host) || !Number.isInteger(bridge.port) || bridge.port < 1 || bridge.port > 65535)
		throw new Error('bridge requires a loopback host and a port in 1..65535');
	if (config.room?.voice?.ffmpegPath) env.ZHAOYUE_FFMPEG_BIN ||= fromBase(config.room.voice.ffmpegPath);
	if (config.room?.voice?.embeddingSocket) env.FISH_BGE_SOCKET ||= fromBase(config.room.voice.embeddingSocket);
	if (config.room?.voice?.brain2b?.socketPath) env.FISH_BRAIN2B_SOCKET ||= fromBase(config.room.voice.brain2b.socketPath);
	const layers = command.startsWith('room:') ? [] : instanceLayers(env, config);
	if (!command.startsWith('room:')) {
		validateBackground(config.core);
		const local = join(home, 'fish-soul-config.json');
		if (command !== 'init' && matchesInstance && existsSync(local))
			validateBackground([...layers, readObject(local)].reduce(deepMerge, {}));
	}
	return { opts, env, envFile, file, marker, saved, matchesInstance, fromBase, home, profile, dir, patchFile: join(dir, 'cordis.patch.yml'),
		appDir, customApp, bin, binArgs, config, layers, host, port, web, bridge, offline: !!offline };
}

function webOptions(web = {}, opts, fromBase) {
	const url = opts['public-url'] ?? web.publicUrl;
	const hosts = opts['trusted-host'] ?? web.trustedHosts ?? [];
	const args = [];
	if (url !== undefined) {
		const parsed = typeof url === 'string' && URL.parse(url);
		if (!parsed || !['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash)
			throw new Error('Expected web.publicUrl to be an HTTP(S) URL without credentials, query or fragment.');
		args.push('--public-url', url);
	}
	if (!Array.isArray(hosts) || hosts.some(h => typeof h !== 'string' || !h || /[\s/@?#]/.test(h)))
		throw new Error('Expected web.trustedHosts to be a list of hosts.');
	for (const [key, flag] of [['tlsCert', 'tls-cert'], ['tlsKey', 'tls-key']]) {
		if (web[key] !== undefined && (typeof web[key] !== 'string' || !web[key].trim()))
			throw new Error('Expected web.' + key + ' to be a file path.');
		const path = opts[flag] ?? (web[key] && fromBase(web[key]));
		if (path) args.push('--' + flag, path);
	}
	for (const host of hosts) args.push('--trusted-host', host);
	return args;
}

export function roomProcess({ config, env: source, fromBase }) {
	const env = { ...source };
	// The browser and microphone child have no use for provider credentials.
	for (const entry of Object.values(config.providers ?? {})) if (entry?.apiKeyEnv) delete env[entry.apiKeyEnv];
	delete env.ZHAOYUE_API_KEY;
	delete env.DEEPSEEK_API_KEY;
	delete env[config.model?.apiKeyEnv || 'ZHAOYUE_API_KEY'];
	delete env.ZHAOYUE_EMBEDDING_API_KEY;
	delete env.ZHAOYUE_STT_API_KEY;
	delete env.ZHAOYUE_TTS_API_KEY;
	// Forward the same binary the Node doctor checked, including the legacy override.
	const ffmpeg = configuredFfmpeg(env);
	if (ffmpeg) env.ZHAOYUE_FFMPEG_BIN = ffmpeg;
	const bin = env.ZHAOYUE_PYTHON || (config.room.python ? fromBase(config.room.python) : 'python3');
	return { bin, env };
}

export function renderProfile({ env, config, bridge, home, dir, fromBase }) {
	const patch = parse(readFileSync(join(templates, 'cordis.patch.example.yml'), 'utf8'));
	patch.push({ id: 'workspace-controller', config: { documentsDirectory: join(home, 'fish-soul/workspace') } });
	const byId = id => patch.find(item => item.id === id).config;
	const pi = byId('llm-pi-ai');
	const { id, provider, providers, model } = configureProviders(pi.providers, config, env);
	pi.providers = providers;
	Object.assign(byId('agent-default-model'), { provider: id, model: model.id });
	const plugins = patch.flatMap(item => item.insert || []);
	for (const p of plugins) p.name = p.name.replace('__REPO_ROOT__', root.slice(0, -1));
	for (const group of plugins.find(p => p.id === 'preset-companion').config.plugins.filter(p => p.group)) {
		for (const p of group.config) {
			// The agent preset imports local modules directly. A Windows drive
			// letter is not a valid ESM URL scheme.
			if (p.name.startsWith('__REPO_ROOT__/')) {
				const url = new URL(p.name.replace('__REPO_ROOT__/', '../'), import.meta.url);
				p.name = process.platform === 'win32' ? url.href : fileURLToPath(url);
			}
			if (p.id === 'compaction-basic') Object.assign(p.config, { summarizationProvider: id, summarizationModel: model.id, ...(model.maxTokens ? { maxTokens: model.maxTokens } : {}) });
			if (p.id === 'tool-subagent') Object.assign(p.config.agentOptions, { provider: id, model: model.id, ...(model.maxTokens ? { maxTokens: model.maxTokens } : {}) });
		}
	}
	const extras = [];
	if (bridge.enabled) extras.push({ id: 'desktop-companion', name: join(root, 'modules/desktop-companion/index.mjs'),
		config: { host: bridge.host, port: bridge.port } });
	if (config.siwc === true) extras.push(
		{ id: 'fish-siwc-credentials', name: '@deepseek-ai/dsh-credentials-local', isolate: { credentials: 'fish-siwc-local' },
			config: { path: join(dir, 'chatgpt-siwc-local/.credentials.yaml') } },
		{ id: 'fish-siwc', name: fileURLToPath(import.meta.resolve('@zhaoyue-soul/core/siwc-provider')), isolate: { credentials: 'fish-siwc-local' } });
	for (const [id, value] of Object.entries(config.addons || {})) {
		if (value === false) continue;
		if (!Object.hasOwn(paths, id) || (value !== true && (!value || typeof value !== 'object' || Array.isArray(value))))
			throw new Error(`Invalid addon: ${id}`);
		const options = value === true ? {} : { ...value };
		if (id === 'deep-video') videoPolicy(options);
		// Registering a provider alone does not select it. DSH prefers a
		// built-in search route when both are available and defaults to HTTP.
		if (id === 'web-search-routing') patch.push({ id: 'web', config: {
			searchProvider: SEARCH_ROUTE_ID, fetchProvider: 'fish-local-extract'
		} });
		for (const key of ['dbFile', 'defaultCwd', 'jobsDir']) if (options[key]) options[key] = fromBase(options[key]);
		if (options.allowedRoots) options.allowedRoots = options.allowedRoots.map(fromBase);
		if (id === 'character-draw' && options.paths) {
			options.paths = Object.fromEntries(Object.entries(options.paths).map(([key, value]) => [key, value ? fromBase(value) : value]));
		}
		extras.push({ id, name: join(root, paths[id]), config: options });
	}
	if (extras.length) patch.push({ insert: extras });
	return { text: stringify(patch), id, provider, providers, model };
}

export function run(main) {
	try { main(); } catch (e) {
		console.error('[zhaoyue-soul]', e.message);
		process.exitCode = 1;
	}
}
