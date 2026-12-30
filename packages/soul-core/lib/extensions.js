/**
 * extensions.js —— Lightweight, explicit extension registry for @zhaoyue-soul/core.
 *
 * Replaces cross-plugin monkey-patching and hardcoded optional tool names with
 * simple registration hooks:
 *   1. registerOwnerTool(...)      — optional plugins declare capabilities and device constraints
 *   2. registerChannelBridge(...)  — local bridges (desktop-companion, room-station) register verifiers
 *   3. registerSensorProvider(...) — external sensors / IoT / digital-twin read-only providers
 *   4. registerNoticeHook(...)     — outbound operational notifications (e.g. SIWC quota limit)
 *   5. registerToolProgress(...)   — presentation for ordinary tools, no permission changes
 */

import { matchesOwnerAudience } from './owner-relationship.js';
import { ownerToolCapabilities, reservedTransport } from './tool-catalog.js';

function cleanId(raw) {
	const s = String(raw ?? '').trim();
	return /^[a-z0-9][a-z0-9._:-]{0,63}$/i.test(s) ? s : '';
}

export function createExtensionRegistry() {
	const ownerTools = new Map();
	const ownerToolListeners = new Set();
	const progress = new Map();
	const channelBridges = new Map();
	const sensorProviders = new Map();
	const noticeHooks = new Map();
	let closed = false;

	function ownerToolsChanged() {
		for (const fn of ownerToolListeners) {
			try { fn(); } catch { /* A disposing agent must not strand another plugin's registration. */ }
		}
	}

	function register(map, key, entry) {
		if (closed) throw new Error('Extension registry is closed');
		map.set(key, entry);
		return () => {
			if (map.get(key) === entry) map.delete(key);
		};
	}

	function registerToolProgress(spec) {
		const name = cleanId(spec?.name);
		if (!name) throw new Error('registerToolProgress requires a valid tool name');
		return register(progress, name, { slow: spec.slow === true, quietProgress: spec.quietProgress === true });
	}

	function registerOwnerTool(spec) {
		const name = cleanId(spec?.name);
		if (!name || reservedTransport(name)) throw new Error('registerOwnerTool requires a valid tool name');
		const entry = {
			name,
			role: cleanId(spec.role),
			...ownerToolCapabilities({ ...spec, name }),
			...(spec.role === 'draw' && typeof spec.morningScheduleId === 'function'
				? { morningScheduleId: spec.morningScheduleId } : {}),
			...(spec.role === 'draw' ? {
				drawPanel: spec.drawPanel,
				onDrawDelivered: spec.onDrawDelivered,
			} : {}),
			slow: spec.slow === true,
			quietProgress: spec.quietProgress === true,
			compactPrompt: typeof spec.compactPrompt === 'string' && spec.compactPrompt.trim()
				? { revision: null, text: spec.compactPrompt.trim() }
				: spec.compactPrompt && typeof spec.compactPrompt.text === 'string'
					? { revision: typeof spec.compactPrompt.revision === 'string' ? spec.compactPrompt.revision : null, text: spec.compactPrompt.text }
					: null,
		};
		const off = register(ownerTools, name, Object.freeze(entry));
		ownerToolsChanged();
		return () => {
			if (ownerTools.get(name) !== entry) return;
			off();
			ownerToolsChanged();
		};
	}

	function registerChannelBridge(name, adapter) {
		const id = cleanId(name);
		if (!id || !adapter || typeof adapter !== 'object') {
			throw new Error('registerChannelBridge requires (name, adapter)');
		}
		return register(channelBridges, id, adapter);
	}

	function registerSensorProvider(spec) {
		const id = cleanId(spec?.id);
		if (!id || typeof spec.read !== 'function') {
			throw new Error('registerSensorProvider requires { id, read }');
		}
		// Only legacy providers can reuse their panel reader for climate. Mixed
		// providers opt in with a separate, purpose-specific reader.
		const legacy = spec.readEnvironment === undefined && !spec.readOwnerState && !spec.readScene && !spec.decideContact;
		const entry = {
			id,
			title: String(spec.title ?? id).trim().slice(0, 80),
			toolName: spec.toolName ? cleanId(spec.toolName) : '',
			read: spec.read,
			readEnvironment: legacy ? spec.read : spec.readEnvironment,
			readOwnerState: spec.readOwnerState,
			readScene: spec.readScene,
			decideContact: spec.decideContact,
			contextLine: typeof spec.contextLine === 'function' ? spec.contextLine : null,
		};
		return register(sensorProviders, id, entry);
	}

	function registerNoticeHook(name, fn) {
		const id = cleanId(name);
		if (!id || typeof fn !== 'function') {
			throw new Error('registerNoticeHook requires (name, fn)');
		}
		return register(noticeHooks, id, fn);
	}

	async function readSensors(signal) {
		const out = [];
		for (const p of sensorProviders.values()) {
			try {
				const data = await p.read(signal);
				out.push({ id: p.id, title: p.title, toolName: p.toolName || undefined, ok: true, data });
			} catch (error) {
				out.push({
					id: p.id,
					title: p.title,
					toolName: p.toolName || undefined,
					ok: false,
					error: String(error instanceof Error ? error.message : error).slice(0, 200),
				});
			}
		}
		return out;
	}

	async function* sensorViews(method, signal, ...args) {
		signal?.throwIfAborted();
		for (const p of sensorProviders.values()) {
			if (typeof p[method] !== 'function') continue;
			let data;
			try { data = await p[method](...args, signal); }
			catch { /* Optional context. The panel reports reader errors separately. */ }
			signal?.throwIfAborted();
			if (data && sensorProviders.get(p.id) === p) yield data;
		}
	}

	async function readEnvironment(signal) {
		for await (const data of sensorViews('readEnvironment', signal)) {
			if (data.status != null && data.status !== 'ok') continue;
			const out = {};
			for (const key of ['temperature', 'humidity', 'illuminance']) {
				const sample = data[key];
				if (sample?.status !== 'recent' || !Number.isFinite(sample.value)) continue;
				out[key] = { status: 'recent', value: sample.value };
				const ts = typeof sample.updatedAt === 'string' ? Date.parse(sample.updatedAt) : NaN;
				if (Number.isFinite(ts)) out[key].updatedAt = new Date(ts).toISOString();
			}
			// Keep one provider's room together. Never forward raw labels or summaries.
			if (Object.keys(out).length) return out;
		}
		return null;
	}

	// The caller supplies the verified turn audience, never a tool argument.
	async function ownerContext(method, { audience, session } = {}, signal) {
		if (session?.proactive || !matchesOwnerAudience(audience, session)) return [];
		const channel = audience === 'web-owner' ? audience : session.channel;
		if (method === 'readOwnerState' && channel !== 'web-owner' && channel !== 'qq-private') return [];
		const out = [];
		for await (const { summary, until } of sensorViews(method, signal, { channel })) {
			if (typeof summary === 'string' && summary.trim() && Number.isSafeInteger(until)) {
				out.push({ summary: summary.trim(), until });
			}
		}
		return out.filter(item => item.until > Date.now());
	}

	// Advisory only. A future proactive task must re-evaluate at "until".
	async function decideContact({ origin } = {}, signal) {
		let until = 0;
		if (['casual', 'share', 'companion'].includes(origin)) {
			for await (const decision of sensorViews('decideContact', signal, { origin })) {
				if (decision.kind === 'defer' && Number.isSafeInteger(decision.until)) {
					until = Math.max(until, decision.until);
				}
			}
		}
		return until > Date.now() ? { kind: 'defer', until } : { kind: 'allow' };
	}

	async function emitNotice(kind, payload) {
		if (noticeHooks.size === 0) return 'muted';
		let sent = false;
		let muted = false;
		for (const fn of noticeHooks.values()) {
			try {
				const r = await fn(kind, payload);
				if (r === 'sent' || r === true) sent = true;
				else if (r === 'muted') muted = true;
			} catch { /* isolate hook errors */ }
		}
		return sent ? 'sent' : muted ? 'muted' : 'failed';
	}

	return {
		close() {
			closed = true;
			ownerToolListeners.clear();
			for (const map of [ownerTools, progress, channelBridges, sensorProviders, noticeHooks]) map.clear();
		},
		registerOwnerTool,
		onOwnerToolsChanged(fn) {
			if (closed) throw new Error('Extension registry is closed');
			ownerToolListeners.add(fn);
			return () => ownerToolListeners.delete(fn);
		},
		registerToolProgress,
		toolProgress: name => ownerTools.get(name) ?? progress.get(name),
		registerChannelBridge,
		registerSensorProvider,
		registerNoticeHook,
		toolForRole: role => [...ownerTools.values()].find(entry => entry.role === role),
		ownerTools: () => [...ownerTools.values()],
		hasOwnerTool: (name) => ownerTools.has(name),
		ownerTool: (name) => ownerTools.get(name) ?? null,
		ownerToolNames: () => [...ownerTools.keys()],
		compactToolPrompts: () => {
			const map = {};
			for (const entry of ownerTools.values()) {
				if (entry.compactPrompt) map[entry.name] = entry.compactPrompt;
			}
			return map;
		},
		bridge: (name) => channelBridges.get(name) ?? null,
		bridges: () => [...channelBridges.entries()],
		sensorProviders: () => [...sensorProviders.values()],
		readSensors,
		readEnvironment,
		readOwnerState: (turn, signal) => ownerContext('readOwnerState', turn, signal),
		readScene: (turn, signal) => ownerContext('readScene', turn, signal),
		decideContact,
		emitNotice,
	};
}

/** Compatibility default for standalone SDK helpers. A live gateway owns its registry. */
export const globalExtensions = createExtensionRegistry();
