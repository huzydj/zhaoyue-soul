// DSH merges global, preset and agent-local tools into the same view. A name or
// even a currently visible definition does not identify its registering plugin.
import { createRequire } from 'node:module';
import { resolveDshPackagePath } from '@zhaoyue-soul/shared/hostdeps';
import { DESKTOP_TERMINAL_TOOLS } from './device-policy.js';
import { globalExtensions } from './extensions.js';
import { defaultHostDenied, interactiveExtension, ROOM_TOOLS, SCHEDULE_TOOLS, JOB_TOOLS, TERMINAL_TOOLS, SESSION_QUERY_TOOLS, reservedTransport, sessionAllowMode } from './tool-catalog.js';

// Only the installed host's actual Cordis callbacks can supply these tools.
// In particular, an addon that registers a raw DSH tool gets no implicit grant.
const providers = new Map();
function source(pkg, names) {
	const provider = { pkg, names };
	for (const name of names) providers.set(name, provider);
}
source('mcp-client', DESKTOP_TERMINAL_TOOLS);
source('fs', ['read', 'write', 'edit', 'read_image']);
source('fs-search', ['glob', 'grep']);
source('web', ['web_search', 'web_fetch']);
source('schedule', SCHEDULE_TOOLS);
source('subagent', ['subagent', 'subagent_fork', 'list_subagent_models']);
source('subagent-control', ['send_message', 'interrupt_agent', 'list_agents']);
source('bash', ['bash']);
source('pwsh', ['pwsh']);
source('jobs', JOB_TOOLS);
source('skill', ['skill']);
source('terminal', TERMINAL_TOOLS);
source('session-query', SESSION_QUERY_TOOLS);
source('str-replace-editor', ['str_replace_editor']);
source('goal', ['get_goal', 'create_goal', 'update_goal']);
source('ask-user', ['ask_user_question']);
source('present', ['present']);
source('todo', ['todo_write']);
source('cordis', ['cordis_inspect']);
source('workspace-dependencies', ['load_workspace_dependencies']);

// Cordis publishes FiberState as a TypeScript const enum.
const ACTIVE = 2;
const require = createRequire(import.meta.url);
const modules = new Map();
// Cordis guards are synchronous. Resolve only modules for names actually in
// the active preset. Node 24 shares these ESM objects with the host loader.
function hostModule(id) {
	if (!modules.has(id)) {
		const path = resolveDshPackagePath(id);
		modules.set(id, path && require(path));
	}
	return modules.get(id);
}

function liveRegistrations(fiber) {
	// Registration and guidance can share one effect, and 0.4 MCP
	// generations and subagent tools add an outer lifetime effect.
	const count = effects => effects.reduce((sum, effect) =>
		sum + (effect.label === 'tools.register()' ? 1 : count(effect.children)), 0);
	return count(fiber.getEffects());
}

// DSH mounts schedule and image tools in optional injected child plugins.
// The outer module can be active even when a child failed or was disposed.
function supplies(fiber, { pkg, names }, name, installed) {
	const config = fiber.effectiveConfig;
	switch (pkg) {
		case 'schedule': return installed(fiber, 'schedule', SCHEDULE_TOOLS.length);
		case 'fs':
			if (name === 'read_image') return config.readImage && installed(fiber, 'attachments', 1);
			return config[name] && liveRegistrations(fiber) === ['read', 'write', 'edit'].filter(key => config[key]).length + Number(config.applyPatch ?? config.edit);
		case 'web': return (name === 'web_search' ? config.search : config.fetch) &&
			fiber.getEffects().some(effect => effect.label === 'tool-web.' + name) &&
			fiber.getEffects().filter(effect => effect.label === 'tools.include()').length ===
				Number(config.search) + Number(config.fetch);
		case 'subagent-control':
			// The same 0.4 plugin registers list, send, wait and optional
			// interrupt. Counting wait does not grant that new capability.
			return (name !== 'interrupt_agent' || config.interrupt) && liveRegistrations(fiber) === 3 + Number(config.interrupt);
		case 'subagent': {
			const models = config.modelDiscovery === true;
			const provider = !!fiber.ctx.get('subagents')?.getProvider(config.provider);
			if (name === 'list_subagent_models' ? !models : !provider || (config.toolName ?? 'subagent') !== name) return false;
			return liveRegistrations(fiber) === Number(models) + Number(provider);
		}
		// Static tool sets register on their own fiber. Bash and PowerShell
		// also do this inside their optional jobs injection. A failed injection
		// can leave the outer plugin active without a single registration.
		default: return liveRegistrations(fiber) === names.length;
	}
}

export function visibleDefinitions(agent) {
	const ctx = agent?.ctx;
	try {
		const tools = ctx?.get?.('tools') ?? ctx?.tools;
		const result = new Map();
		for (const entry of tools.getAll(agent)) {
			// The execution host and compact prompts can project a registration.
			// Never take an arbitrary plugin's origin as proof of registration.
			const original = tools.getRegistration(entry.name, agent);
			if (original && (entry === original || (entry.execute === original.execute &&
				(entry.origin === original || entry.origin?.origin === original)))) result.set(entry.name, original);
		}
		return result;
	} catch { return new Map(); }
}

// The official MCP client owns one tools.register() effect per name and
// swaps a whole server generation at once. Its fiber can stay active while a
// server is offline or has registered zero tools. In the declaring layer the
// namespace must consist entirely of this client's live registrations.
function terminalGeneration(fiber, layer) {
	if (fiber.effectiveConfig.serverName !== 'openterminal') return;
	const count = liveRegistrations(fiber);
	if (!count || !layer) return;
	// Count direct registrations, including server methods the owner
	// catalog hides. Included tools never belong to this MCP client.
	const methods = new Map();
	for (const tool of layer.tools.values()) {
		if (tool.name.startsWith('mcp__openterminal__')) methods.set(tool.name, tool);
	}
	if (methods.size === count) return methods;
}

// Reuse the DSH layer views only within one synchronous catalog or guard.
// A later approval, reload or device operation must see a fresh registry.
export function hostLookup(agent, definitions = visibleDefinitions(agent)) {
	const ctx = agent?.ctx;
	const layers = new Map([[agent, definitions]]);
	let children, terminal;
	function installed(parent, service, count) {
		if (!children) {
			children = [];
			for (const runtime of ctx.registry.values()) for (const child of runtime.fibers) {
				if (child.state === ACTIVE && ('schedule' in child.inject || 'attachments' in child.inject || 'subagents' in child.inject))
					children.push(child);
			}
		}
		return children.some(child => child.parent.fiber === parent && service in child.inject && liveRegistrations(child) === count);
	}

	function layer(scope) {
		if (!layers.has(scope)) {
			const registrations = new Map();
			const tools = ctx.get('tools');
			for (const name of definitions.keys()) {
				const tool = tools.getRegistration(name, scope);
				if (tool) registrations.set(name, tool);
			}
			layers.set(scope, registrations);
		}
		return layers.get(scope);
	}
	return name => {
		const provider = providers.get(name);
		const definition = definitions?.get(name);
		if (!provider || !definition || !ctx?.registry) return;
		const { pkg } = provider;
		try {
			const { scopeOf, scopeChainOf, scopeParentOf } = hostModule('dsh-scope');
			const { Context } = hostModule('cordis');
			if (scopeOf(ctx) !== agent) return;
			// Scoped DSH tools shadow globals and inherited preset definitions.
			const chain = scopeChainOf(agent);
			// Web inclusions evaluate the viewing Agent even in a preset,
			// and MCP registrations can include methods hidden from the
			// model. The public parent lookup cannot prove their origin.
			// Use 0.4's read-only layers here and fail closed on API drift.
			const special = pkg === 'web' || pkg === 'mcp-client';
			const source = key => key === undefined ? ctx.get('tools').layers.global : ctx.get('tools').layers.peek(key);
			const scope = special
				? chain.find(key => source(key)?.candidate(name, agent) === definition)
				: chain.find(key => layer(scopeParentOf(key)).get(name) !== definition);
			if (special && scope === undefined && source(undefined)?.candidate(name, agent) !== definition) return;
			// Official Web tools are present in the unscoped registry even
			// when this agent is offline. A scoped substitute cannot inherit them.
			if (pkg === 'web' && source(scope)?.candidate(name, undefined) !== definition) return;
			const modules = pkg === 'bash' || pkg === 'pwsh' ? [pkg, pkg + '-persistent'] : [pkg];
			for (const module of modules) {
				const plugin = module === 'mcp-client' ? 'dsh-mcp-client' : 'dsh-tool-' + module;
				const runtime = ctx.registry.get(hostModule(plugin));
				for (const fiber of runtime?.fibers ?? []) {
					if (fiber.state !== ACTIVE || fiber.ctx[Context.isolate].tools !== ctx[Context.isolate].tools) continue;
					const owner = scopeOf(fiber.ctx);
					if (scope !== owner) continue;
					if (pkg === 'mcp-client') {
						terminal ??= new Map();
						if (!terminal.has(fiber)) terminal.set(fiber, terminalGeneration(fiber, source(scope)));
						if (terminal.get(fiber)?.get(name) === definition) return definition;
					} else if (supplies(fiber, provider, name, installed)) return definition;
				}
			}
		} catch { /* No proof from the installed host. */ }
	};
}

export const isHostTool = name => providers.has(name);
export const hostDefinition = (name, agent) => hostLookup(agent)(name);

// Diagnostics only. DSH's per-agent readiness lives below the owner's mask.
export function readyHostTool(name, agent) {
	try {
		const tool = agent?.ctx?.get('tools')?.getRegistration(name, agent);
		return !!tool && hostLookup(agent, new Map([[name, tool]]))(name) === tool;
	} catch { return false; }
}

export function ownerHostTool(name, agent, config, lookup) {
	const tools = config?.tools;
	if (tools?.companionSlim !== false || sessionAllowMode(config) === 'memory' ||
		(tools.masterDenyTools !== false && defaultHostDenied(name))) return;
	return (lookup ?? hostLookup(agent))(name);
}

export function roomToolAllowed(name, extensions = globalExtensions, host) {
	if (name === 'schedule_list' || name === 'schedule_view' || reservedTransport(name)) return false;
	const extension = extensions.ownerTool(name);
	if (name === 'web_fetch') return !extension && !!hostDefinition(name, host?.agent);
	if (extension) return interactiveExtension(extension);
	return ROOM_TOOLS.has(name) || Boolean(host && ownerHostTool(name, host.agent, host.config));
}
