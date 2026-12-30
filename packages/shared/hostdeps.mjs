/**
 * @zhaoyue-soul/shared/hostdeps —— Unified resolver for host `@deepseek-ai/*` packages.
 *
 * Resolves packages from the active DSH host tree first (ensuring shared WeakSets /
 * singletons such as `isAgentLoopRequest` match the running DSH instance), then falls
 * back to workspace/local `node_modules` or bare imports.
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join, resolve } from 'node:path';
import { dshHome } from './instance.mjs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..', '..');

/** Candidate roots that may hold `@deepseek-ai/*` packages (ordered by host affinity). */
export function candidateRoots(extraRoots = []) {
	const out = [];
	const push = (p) => {
		if (!p) return;
		const resolved = resolve(p);
		if (!out.includes(resolved)) out.push(resolved);
	};

	for (const r of extraRoots) push(r);
	if (process.env.DSH_HOST_MODULES) push(process.env.DSH_HOST_MODULES);

	// Explicit DSH_APP_DIR or local repo ./app or ./node_modules
	const appDirs = [
		process.env.DSH_APP_DIR,
		join(REPO_ROOT, 'app'),
		REPO_ROOT,
		process.cwd(),
	].filter(Boolean);

	for (const base of appDirs) {
		push(join(base, 'node_modules', '@deepseek-ai', 'dsh', 'node_modules', '@deepseek-ai'));
		push(join(base, 'node_modules', '@deepseek-ai'));
	}

	// Windows global npm / desktop installs
	const appdata = process.env.APPDATA;
	if (appdata) {
		const npm = join(appdata, 'npm', 'node_modules');
		push(join(npm, '@deepseek-ai', 'dsh', 'node_modules', '@deepseek-ai'));
		push(join(npm, '@deepseek-ai'));
		try {
			for (const n of readdirSync(join(npm, '@deepseek-ai'))) {
				push(join(npm, '@deepseek-ai', n, 'node_modules', '@deepseek-ai'));
			}
		} catch { /* ignore */ }
	}

	// Standard Linux global prefixes
	push('/usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai');
	push('/usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai');
	push('/usr/local/lib/node_modules/@deepseek-ai');
	push('/usr/lib/node_modules/@deepseek-ai');

	// DSH profile trees
	try {
		const profiles = join(dshHome(), 'profiles');
		for (const p of readdirSync(profiles)) {
			push(join(profiles, p, 'node_modules', '@deepseek-ai'));
		}
	} catch { /* ignore */ }

	return out;
}

function entryUrlFor(root, shortName) {
	try {
		const dir = join(root, shortName);
		const pkgFile = join(dir, 'package.json');
		if (!existsSync(pkgFile)) return null;
		const pkg = JSON.parse(readFileSync(pkgFile, 'utf8'));
		const dot = pkg.exports?.['.'];
		const rel = typeof dot === 'string'
			? dot
			: (dot?.import || dot?.default || pkg.module || pkg.main);
		if (!rel) return null;
		const file = join(dir, String(rel).replace(/^\.\//, ''));
		return existsSync(file) ? pathToFileURL(file).href : null;
	} catch {
		return null;
	}
}

// npm can nest one DSH version inside the CLI, leaving a different version
// hoisted for another dependency. Resolve exactly as the selected CLI does.
function hostAnchors() {
	const paths = [];
	const modules = process.env.DSH_HOST_MODULES;
	if (modules) {
		const scope = basename(resolve(modules)) === '@deepseek-ai' ? modules : join(modules, '@deepseek-ai');
		paths.push(join(scope, 'dsh', 'package.json'));
	}
	for (const base of [process.env.DSH_APP_DIR, join(REPO_ROOT, 'app'), REPO_ROOT]) {
		if (base) paths.push(join(base, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'), join(base, 'package.json'));
	}
	return [...new Set(paths.map(file => resolve(file)))].filter(file => existsSync(file));
}

export function hostAnchorUrl() {
	return pathToFileURL(hostAnchors()[0] || join(REPO_ROOT, 'package.json'));
}

/** Resolve a host package or public subpath, preserving Node's exports rules. */
export function resolveDshPackagePath(specifier, extraRoots = []) {
	const full = specifier.startsWith('@deepseek-ai/') ? specifier : `@deepseek-ai/${specifier}`;
	const shortName = full.slice('@deepseek-ai/'.length);
	for (const anchor of hostAnchors()) {
		try {
			return createRequire(anchor).resolve(full);
		} catch { /* try next */ }
	}
	for (const root of candidateRoots(extraRoots)) {
		const url = entryUrlFor(root, shortName);
		if (url) return fileURLToPath(url);
	}
	return null;
}

/**
 * Resolve and dynamically import a `@deepseek-ai/<pkg>` package from the host tree.
 * Accepts either `'@deepseek-ai/dsh-tools'` or `'dsh-tools'`.
 */
export async function importDshPackage(specifier, { optional = false, log = () => {}, extraRoots = [] } = {}) {
	const full = specifier.startsWith('@deepseek-ai/') ? specifier : `@deepseek-ai/${specifier}`;
	const shortName = full.slice('@deepseek-ai/'.length);

	const resolved = resolveDshPackagePath(full, extraRoots);
	// A broken host module must not be silently replaced with a second copy.
	try {
		const mod = await import(resolved ? pathToFileURL(resolved).href : full);
		log(resolved ? `${shortName}: resolved (${resolved})` : `${shortName}: resolved via bare import`);
		return mod;
	} catch (error) {
		if (optional) {
			log(`${shortName}: unavailable (${error?.code || error?.name || 'ERR'})`);
			return null;
		}
		throw new Error(`Unable to resolve host package "${full}". Install @deepseek-ai/dsh or set DSH_APP_DIR. (${error?.message ?? error})`);
	}
}

function localDefineTool(options, log) {
	const check = (schema, where) => {
		if (!schema || typeof schema !== 'object') return;
		if (schema.type === 'object' && schema.additionalProperties === undefined) {
			throw new Error(`defineTool(${options.name}): ${where} object schema must declare additionalProperties`);
		}
		for (const [k, v] of Object.entries(schema.properties || {})) check(v, `${where}.properties.${k}`);
	};
	check(options.parameters, 'parameters');
	check(options.output?.schema, 'output.schema');
	log?.(`dsh-tools unavailable; using local defineTool shim for ${options.name}`);
	return options;
}

export function wrapHostDefineTool(hostDefineTool, log) {
	if (typeof hostDefineTool !== 'function') return (options) => localDefineTool(options, log);
	return (options) => {
		try {
			return hostDefineTool(options);
		} catch (e) {
			if (!/value schema|unsupported JSON schema/i.test(String(e?.message ?? e))) throw e;
			return localDefineTool(options, log);
		}
	};
}

/**
 * Convenience loader matching soul-core's optional-degradation startup contract.
 */
export async function loadHostDeps(extraRoots = []) {
	const notes = [];
	const log = (m) => notes.push(m);

	const zMod = await importDshPackage('schemastery', { optional: true, log, extraRoots });
	const z = zMod?.default ?? zMod ?? null;

	const dtMod = await importDshPackage('dsh-tools', { optional: true, log, extraRoots });
	const defineTool = wrapHostDefineTool(dtMod?.defineTool, log);

	const llmMod = await importDshPackage('dsh-llm', { optional: true, log, extraRoots });
	const createUserMessage = llmMod?.createUserMessage || ((payload) => {
		const p = payload && typeof payload === 'object' ? payload : {};
		const msg = { id: randomUUID(), role: 'user', content: Array.isArray(p.content) ? p.content : [] };
		if (p.source !== undefined) msg.source = p.source;
		return msg;
	});

	return { z, defineTool, createUserMessage, notes };
}
