// Adapt DSH session setup and permissions to the serialized owner binding policy.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fishSoulDir } from './storage/instance.js';
import { OwnerBindings } from './owner-bindings.js';
import { sessionAllowMode } from './tool-catalog.js';
import { SessionRuntime } from './session-runtime.js';
import { workspaceDirectory, workspacePath, workspaceRegistry } from './session-workspace.js';
import { platformOf, service } from './gateway-util.js';
import { boundSession, activeOwnerBinding } from './session-binding.js';
import { syncPrivateBindings } from './private-bindings.js';
import {
	OWNER_WEB_CHANNEL_ID, VALID_PERMISSION_PRESETS, SESSION_ID_PATTERN
} from './gateway-constants.js';

export function agentsService(gateway) {
	return service(gateway.ctx, 'agents');
}

// Bindings have one writer per gateway. Host lookups stay here so the
// binding policy never needs a DSH context, agent registry, or channel client.
export function sessionRuntimeFor(gateway) {
	if (gateway.sessionRuntime && gateway.sessionRuntime.bindings.db === gateway.db) return gateway.sessionRuntime;
	const owner = new OwnerBindings({
		db: gateway.db,
		accounts: {
			get qq() { return gateway.masterQq(); },
			get qqEnabled() { return gateway.qqConfig().enabled; },
			get bili() { return gateway.biliConfig().masterUid; }
		},
		getSchedule: () => service(gateway.ctx, 'schedule'),
		stopped: () => gateway.stopped,
		log: (...args) => gateway.log?.(...args),
		prepareSession: (id, channel, path) => prepareOwnerSession(gateway, id, channel, path),
		publish: row => {
			gateway.inbound.cancelTypingWait(row.channel_id);
			if (row.channel_id === OWNER_WEB_CHANNEL_ID && gateway.masterQq()) gateway.inbound.cancelTypingWait('private:' + gateway.masterQq());
			runtime.activate(row);
			syncPrivateBindings(gateway, row.session_id);
		}
	});
	const runtime = new SessionRuntime(owner, {
		bound: gateway.bound, onForget: (id, row) => gateway.releaseSession(id, row)
	});
	gateway.sessionRuntime = runtime;
	return runtime;
}

function bindings(gateway) { return sessionRuntimeFor(gateway).bindings; }

async function prepareOwnerSession(gateway, sessionId, channelId, previousPath) {
	const live = agentsService(gateway)?.get?.(sessionId);
	let session = live?.session ?? service(gateway.ctx, 'sessions')?.get?.(sessionId);
	if (!session) {
		// Never resume a cold worker or trust a directory name as proof.
		const query = service(gateway.ctx, 'sessionQuery');
		if (!query?.observeSession) return { error: '请先在 DSH 中打开独立会话，再从会话顶部绑定' };
		try {
			const observation = await query.observeSession(sessionId, { projectionMode: 'none' });
			try {
				session = { id: observation.header.id, header: observation.header, events: [...observation.events] };
			} finally {
				observation[Symbol.dispose]();
			}
		} catch {
			return { error: '无法核对这个 DSH 会话，请打开后重试' };
		}
	}
	if (!independentSession(session, sessionId)) {
		return { error: '仅可绑定主人独立会话，不能绑定分支、子代理或含其他用户输入的会话' };
	}
	let path = previousPath;
	if (!path) {
		const registry = workspaceRegistry(gateway.ctx);
		const workspace = registry?.resolveBySession?.(sessionId) ?? registry?.list?.()?.find(w => w.sessionIds?.includes(sessionId));
		path = workspaceDirectory(registry, workspace) ?? session.header.cwd ?? workspacePath(gateway);
	}
	if (live?.ctx) {
		const prepare = () => isSlimOwner(gateway, channelId)
			? gateway.agentSetup.setup(live.ctx, channelId, live)
			: gateway.agentSetup.mountTools(live.ctx, channelId, live);
		if (live.runMaintenance) await live.runMaintenance(prepare);
		else await prepare();
		if (agentsService(gateway)?.get?.(sessionId) !== live || !independentSession(live.session, sessionId))
			return { error: '会话在绑定期间发生变化，请重新确认' };
	}
	return {
		workspacePath: path,
		apply: async () => {
			if (!live || agentsService(gateway)?.get?.(sessionId) !== live) return;
			const id = boundSession(gateway, sessionId)?.id;
			if (!activeOwnerBinding(gateway, sessionId, id)) return;
			await applySessionPermissionPreset(gateway, live.session, channelId);
			if (channelId === OWNER_WEB_CHANNEL_ID && activeOwnerBinding(gateway, sessionId, id))
				await gateway.applyChatModelFor(live, channelId);
		}
	};
}

function independentSession(session, sessionId) {
	const header = session?.header;
	if (!header || session.id !== sessionId || header.origin === 'subagent' ||
		header.parentSession || header.isSeeded || header.delegationDepth > 0) return false;
	// The DSH session controller omits principal only for owner prompts.
	const events = session.snapshotEvents?.() ?? session.events;
	return Array.isArray(events) && !events.some(event =>
		event.type === 'user/message' && event.data?.source?.principal !== undefined);
}

// Public bridge compatibility. The desktop shares the same owner session as every other endpoint.
export const desktopPetBinding = ownerAnchorSession;
export function ownerAnchorSession(gateway, options) { return bindings(gateway).anchorSession(options); }
export function ownerSessionIds(gateway, channel) { return bindings(gateway).sessionIds(channel); }
export function ownerBindingTarget(gateway) { return bindings(gateway).targetChannel; }
export function ownerAnchorChannelId(gateway) { return bindings(gateway).anchorChannel; }
export function isOwnerAnchor(gateway, channelId) { return !!channelId && channelId === ownerAnchorChannelId(gateway); }
export function isMasterChannel(gateway, channelId) { return bindings(gateway).isMasterChannel(channelId); }
export function bindOwnerSession(gateway, id, options) { return bindings(gateway).bind(id, options); }
export function syncOwnerSchedules(gateway, id, options) { return bindings(gateway).syncSchedules(id, options); }

// Which chats can use the configured host tool catalog. Execution is checked separately.
export function sessionOpenFor(gateway, channelId) {
	if (platformOf(channelId) === 'douyin') return false;
	const mode = sessionAllowMode(gateway.getConfig());
	return mode === 'all' || (mode === 'master' && isMasterChannel(gateway, channelId));
}

export function isSlimOwner(gateway, channelId) {
	return Boolean(channelId && gateway.getConfig().tools?.companionSlim !== false &&
		isMasterChannel(gateway, channelId) && sessionOpenFor(gateway, channelId));
}

function defaultPermissionPreset(gateway) {
	const preset = gateway.getConfig().sessions?.defaultPermissionPreset?.trim?.();
	return VALID_PERMISSION_PRESETS.has(preset) ? preset : 'auto';
}

export async function applySessionPermissionPreset(gateway, session, channelId, { force = false, preset } = {}) {
	if (!session || gateway.stopped || !isMasterChannel(gateway, channelId)) return { applied: false, reason: 'not-master' };
	const target = preset !== undefined ? String(preset).trim() : defaultPermissionPreset(gateway);
	if (!target) return { applied: false, reason: 'host-default' };
	const pp = service(gateway.ctx, 'permissionPresets');
	if (typeof pp?.set !== 'function') return { applied: false, reason: 'no-service' };
	try {
		const names = pp.names;
		if (Array.isArray(names) && !names.includes(target)) {
			sessionRuntimeFor(gateway).warnPresetOnce(target, gateway.log);
			return { applied: false, reason: 'unavailable', target };
		}
		let cur = null;
		try { cur = pp.current?.(session) ?? null; } catch { /* 仍可尝试设置 */ }
		if (cur === target) return { applied: false, current: cur, target };
		if (!force && cur && cur !== 'workspace-write' && cur !== 'custom') {
			return { applied: false, current: cur, target, reason: 'manual-override' };
		}
		await pp.set(session, target);
		if (gateway.stopped || !isMasterChannel(gateway, channelId)) return { applied: false, reason: 'not-master' };
		await service(gateway.ctx, 'sessions')?.flush?.(session);
		gateway.log('info', `[fish-soul] 已将主会话 ${session.id || ''} 权限模式设为 ${target}`);
		return { applied: true, previous: cur, current: target };
	} catch (error) {
		gateway.log('warn', `[fish-soul] 应用主会话权限模式失败：${error instanceof Error ? error.message : String(error)}`);
		return { applied: false, reason: 'apply-failed', target };
	}
}

export async function applyOwnerPermissionNow(gateway, preset) {
	if (gateway.stopped) return { ok: false, error: '网关已停止' };
	const anchor = ownerAnchorSession(gateway);
	if (!anchor) return { ok: false, error: '还没有可应用权限的主会话' };
	const channelId = anchor.channel_id;
	try {
		let agent = agentsService(gateway)?.get?.(anchor.session_id);
		if (!agent) {
			agent = await gateway.ensureSession({ channelId, chatType: 'private', targetId: 'master', title: anchor.title });
		}
		if (!agent?.session || (agent.id ?? agent.session.id) !== anchor.session_id) {
			return { ok: false, error: '无法恢复选中的主会话，请刷新后重试' };
		}
		// Restoration can wait behind a queued handoff. Enter the owner queue
		// only after restoration, then verify the exact original binding.
		return await bindings(gateway).openSession(anchor.channel_id, async () => {
			const current = () => activeOwnerBinding(gateway, anchor.session_id, anchor.id);
			const changed = { ok: false, error: '主会话已变更，请刷新后重试' };
			if (!current()) return changed;
			const result = await applySessionPermissionPreset(gateway, agent.session, anchor.channel_id, { force: true, preset });
			return current() ? { ok: true, sessionId: anchor.session_id, ...result } : changed;
		});
	} catch (error) {
		gateway.log('warn', `[fish-soul] 恢复主会话以应用权限模式失败：${error instanceof Error ? error.message : String(error)}`);
		return { ok: false, error: '无法恢复主会话' };
	}
}

export async function ownerBindingSummary(gateway) {
	const summary = await bindings(gateway).summary();
	const { anchorSessionId } = summary;
	const pp = service(gateway.ctx, 'permissionPresets');
	const names = pp?.names;
	const availablePermissionPresets = Array.isArray(names) && names.length > 0
		? [...names] : ['read-only', 'workspace-write', 'danger-full-access', 'auto'];
	let currentPermissionPreset = null;
	let liveToolScope = null;
	if (anchorSessionId) {
		try {
			const live = agentsService(gateway)?.get?.(anchorSessionId);
			if (live?.session) currentPermissionPreset = pp?.current?.(live.session) ?? null;
			const tools = service(live?.ctx, 'tools');
			if (typeof tools?.getAll === 'function') {
				liveToolScope = {
					preset: service(gateway.ctx, 'agentPresets')?.composedPreset?.(live.ctx) ?? null,
					tools: tools.getAll(live).map(tool => tool.name).sort()
				};
			}
		} catch { /* 读取磁盘上的投影 */ }
		if (currentPermissionPreset === null && SESSION_ID_PATTERN.test(anchorSessionId)) {
			try {
				const query = service(gateway.ctx, 'sessionQuery');
				if (query?.observeSession) {
					using snapshot = await query.observeSession(anchorSessionId);
					const value = snapshot.projections?.values?.permissions?.currentValue;
					if (typeof value === 'string') currentPermissionPreset = value;
				} else {
					const path = join(fishSoulDir(), '..', 'storages', 'session_projcache', 'sessions', `${anchorSessionId}.json`);
					const cached = JSON.parse(await readFile(path, 'utf8'));
					const permissions = (cached.record ?? cached).rows?.permissions?.val ?? cached.permissions;
					const value = permissions?.preset ?? permissions?.sandbox;
					if (typeof value === 'string') currentPermissionPreset = value;
				}
			} catch { /* 投影可能还没落盘 */ }
		}
	}
	return {
		...summary, liveToolScope,
		defaultPermissionPreset: defaultPermissionPreset(gateway), currentPermissionPreset, availablePermissionPresets
	};
}
