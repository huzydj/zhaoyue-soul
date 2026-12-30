// Host session lifecycle. The rest of the gateway uses these named operations.
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { boundSession } from './session-binding.js';
import { modelFor } from './session-models.js';
import { findChatSession, insertChatSession } from './storage/sessions.js';
import { getKv } from './storage/kv.js';
import { platformOf, splitChannelId, service } from './gateway-util.js';
import { CompanionSetupError, OWNER_WEB_CHANNEL_ID } from './gateway-constants.js';
import { chatForSession, chatTitle, sessionOwnerChat } from './session-identity.js';
import { checkPrivateBinding, syncPrivateBindings } from './private-bindings.js';
import { workspacePath, ensureWorkspace, workspaceDirectory, workspaceRegistry } from './session-workspace.js';
import {
	agentsService, applySessionPermissionPreset, isMasterChannel, isSlimOwner, sessionRuntimeFor
} from './session-owner.js';

export { isPaused, setPaused, pausedMap, titleOf, note } from './session-activity.js';
export {
	sessionOwnerChat,
	ownerChannelOf, replyTarget, replyChannelFor, isOurSession, chatForSession
} from './session-identity.js';
export {
	workspacePath, listWorkspaces, ensureWorkspace, listStickers, stickerManifest, listImages,
	resolveMissingStickers, embeddingModel
} from './session-workspace.js';
export {
	sessionRuntimeFor, agentsService, applyOwnerPermissionNow, desktopPetBinding, ownerAnchorSession,
	ownerSessionIds, ownerBindingTarget, ownerAnchorChannelId, isOwnerAnchor, isMasterChannel,
	bindOwnerSession, syncOwnerSchedules, ownerBindingSummary, sessionOpenFor, isSlimOwner
} from './session-owner.js';
export {
	claimReminderAuthority, reminderAuthority, reminderAllowed, scheduleToolDenial, executeReminder, roomReminderReply
} from './session-reminders.js';

function currentRow(db, channelId) {
	return findChatSession(db, platformOf(channelId), channelId);
}

function stillBound(gateway, channelId, row) {
	if (gateway.stopped) return false;
	if (currentRow(gateway.db, channelId)?.id === row?.id) return true;
	// A newer activation may reuse the same DSH id. Only discard the old generation.
	if (row && boundSession(gateway, row.session_id)?.id === row.id) gateway.unbindSession(row.session_id);
	return false;
}

function child(session) {
	const header = session?.header;
	return header?.origin === 'subagent' || header?.parentSession || header?.delegationDepth > 0 || header?.isSeeded;
}

// DSH may restore a session from the Web interface before its IM channel does.
export async function restoreBoundAgent(gateway, agent) {
	if (gateway.stopped || !agent?.ctx || agent.session?.id !== agent.id || child(agent.session)) return;
	const row = chatForSession(gateway, agent.id);
	if (row?.status !== 'active') return;
	const current = () => stillBound(gateway, row.channel_id, row);
	if (!current()) return;
	if (isSlimOwner(gateway, row.channel_id)) {
		await gateway.agentSetup.setup(agent.ctx, row.channel_id, agent);
	} else {
		gateway.agentSections?.(agent.ctx);
		await gateway.agentSetup.mountTools(agent.ctx, row.channel_id, agent);
	}
	if (current()) await gateway.applyChatModelFor(agent, row.channel_id);
}

// Never replace a locked session. A retry without an unsupported effort can
// itself run into a lock acquired by the Web controller in the meantime.
async function resume(agents, options, check, log, owner) {
	let attempt = options;
	for (;;) {
		try {
			return await agents.resume(attempt);
		} catch (error) {
			check();
			if (error instanceof CompanionSetupError ||
				/AlreadyOwned|already owned|locked/i.test([error?.name, error?.code, error?.message ?? error].join(' '))) throw error;
			if (attempt.agentOptions?.reasoningEffort === undefined) {
				if (owner) throw new Error('无法恢复主人主会话，请在 DSH 中检查原会话或明确换绑', { cause: error });
				log('warn', `[fish-soul] 恢复会话失败，改为新建：${error?.message ?? error}`);
				return null;
			}
			const { reasoningEffort, ...fallback } = attempt.agentOptions;
			log('warn', `[fish-soul] 恢复会话失败，去掉 reasoningEffort（${reasoningEffort}）重试`);
			attempt = { ...options, agentOptions: fallback };
		}
	}
}

function syncSchedules(runtime, channelId, sessionId, log, force = false) {
	if (!runtime.bindings.isMasterChannel(channelId)) return;
	// This may already be running on the owner's queue. Never await a nested job.
	void runtime.bindings.syncSchedules(sessionId, { force }).catch(error =>
		log('warn', `[fish-soul] 同步主人定时任务失败：${error?.message ?? error}`));
}

async function discard(handle, log) {
	try { await handle?.dispose?.(); }
	catch (error) { log('warn', `[fish-soul] 释放过期会话失败：${error?.message ?? error}`); }
}

async function useExisting(gateway, row, request) {
	const { agents, options, check, channelId, runtime } = request;
	const live = agents.get?.(row.session_id);
	let handle;
	if (live) {
		// A Web resume can have no creation model while DSH already holds
		// the user's durable selection. Never replace that session or choice.
		if (live.options !== undefined && !live.options?.model && options.agentOptions !== undefined && !live.model?.current?.()?.model) {
			if (channelId === OWNER_WEB_CHANNEL_ID) await gateway.applyChatModelFor(live, channelId, { force: true });
			else return null;
		}
		if (live.ctx) await restoreBoundAgent(gateway, live);
	} else {
		handle = await resume(agents, { ...options, resumeSessionId: row.session_id }, check, gateway.log, channelId === OWNER_WEB_CHANNEL_ID);
		if (!handle) return null;
	}
	const agent = live ?? handle.agent;
	try {
		check();
		if (agent.id !== row.session_id || agent.session?.id !== row.session_id || child(agent.session))
			throw new Error('恢复的会话身份与绑定不一致');
		await applySessionPermissionPreset(gateway, agent.session, channelId);
		check();
		syncSchedules(runtime, channelId, row.session_id, gateway.log);
		return agent;
	} catch (error) {
		await discard(handle, gateway.log);
		throw error;
	}
}

async function createSession(gateway, chat, request, path) {
	const { agents, options, check, channelId, runtime } = request;
	const ws = await ensureWorkspace(gateway, path);
	check();
	const presetId = await gateway.agentSetup.presetFor(channelId);
	check();
	const sessionId = `fish-soul-${randomUUID()}`;
	const cwd = workspaceDirectory(workspaceRegistry(gateway.ctx), ws) ?? path;
	if (options.agentOptions === undefined) gateway.log('warn', '[fish-soul] 找不到可用的模型，新会话可能无法启动');
	const handle = await agents.create({
		...options, sessionId, meta: { cwd, ...(presetId !== undefined ? { agentPreset: presetId } : {}) }
	});
	let row;
	try {
		check();
		if (handle.agent?.id !== sessionId || handle.agent.session?.id !== sessionId || child(handle.agent.session))
			throw new Error('新建的会话身份与绑定不一致');
		const title = await chatTitle(gateway, chat);
		check();
		await applySessionPermissionPreset(gateway, handle.agent.session, channelId, { force: true });
		check();
		try { await ws.attachSession?.(sessionId); }
		catch (error) { gateway.log('warn', `[fish-soul] 会话挂到工作区失败：${error?.message ?? error}`); }
		check();
		try { service(gateway.ctx, 'sessionTitle')?.rename?.(handle.agent.session ?? handle.agent, title); }
		catch { /* A title is optional. */ }
		// Only an explicit owner handoff may replace an existing anchor.
		row = channelId === OWNER_WEB_CHANNEL_ID
			? runtime.bindings.createAnchor(sessionId, cwd, title)
			: insertChatSession(gateway.db, {
				channel: platformOf(channelId), channelId, sessionId, workspacePath: cwd, title, nowMs: Date.now()
			});
	} catch (error) {
		await discard(handle, gateway.log);
		throw error;
	}
	runtime.activate(row);
	syncSchedules(runtime, channelId, sessionId, gateway.log, true);
	gateway.log('info', `[fish-soul] 已为 ${row.title} 新建会话 ${sessionId}`);
	return handle.agent;
}

async function openSession(gateway, chat, row, verify, { migrateTo } = {}) {
	const { channelId } = chat;
	const runtime = sessionRuntimeFor(gateway);
	const check = () => {
		verify();
		if (!stillBound(gateway, channelId, row))
			throw new Error('会话绑定已变更');
	};
	check();
	if (!row && channelId === OWNER_WEB_CHANNEL_ID && runtime.bindings.needsSelection)
		throw new Error('无法确认唯一主人主会话，请在 DSH 中选择并绑定原会话');
	const agents = agentsService(gateway);
	if (!agents) throw new Error('宿主没有 agents 服务');
	const freshAfter = Number(getKv(gateway.db, 'persona.freshAfter', 0)) || 0;
	const refresh = channelId !== OWNER_WEB_CHANNEL_ID && row && freshAfter > 0 && Number(row.created_at) < freshAfter;
	// A live agent with its own selection needs no creation-time discovery.
	const reuse = row && !migrateTo && !refresh;
	const live = reuse && agents.get?.(row.session_id);
	const agentOptions = live?.model?.current?.()?.model ? undefined : await modelFor(gateway, channelId);
	check();
	const options = {
		signal: runtime.signal,
		...(agentOptions !== undefined ? { agentOptions } : {}),
		async setup(ctx, agent) {
			check();
			if (child(agent.session)) throw new CompanionSetupError('不能将分支或子代理恢复为聊天会话');
			await gateway.agentSetup.setup(ctx, channelId, agent);
			// DSH executes this hook immediately before publishing the agent.
			return { commit: check };
		}
	};
	const request = { agents, options, check, channelId, runtime };
	if (reuse) {
		runtime.activate(row);
		const existing = await useExisting(gateway, row, request);
		if (existing) return existing;
		check();
	}
	if (channelId === OWNER_WEB_CHANNEL_ID && row)
		throw new Error('无法确认唯一主人主会话，请在 DSH 中选择并绑定原会话');
	const path = migrateTo || (refresh && row.workspace_path) || workspacePath(gateway);
	return createSession(gateway, chat, request, path);
}

function sourceCheck(gateway, channelId, chat, previous) {
	const owner = isMasterChannel(gateway, channelId);
	return () => {
		if (gateway.stopped) return '网关已停止';
		if (owner !== isMasterChannel(gateway, channelId) || (chat && sessionOwnerChat(gateway, chat).channelId !== channelId))
			return '聊天归属已变更';
		if (chat && chat.channelId !== channelId && !stillBound(gateway, chat.channelId, previous))
			return '来源会话绑定已变更';
	};
}

export async function ensureSession(gateway, chat) {
	if (gateway.stopped) throw new Error('网关已停止');
	checkPrivateBinding(gateway, chat.channelId);
	const owner = sessionOwnerChat(gateway, chat);
	const key = owner.channelId;
	const source = key !== chat.channelId ? chat.channelId : '';
	const previous = source && currentRow(gateway.db, source);
	const issue = sourceCheck(gateway, key, chat, previous);
	const agent = await sessionRuntimeFor(gateway).open(key, issue, verify => {
		verify();
		return openSession(gateway, owner, currentRow(gateway.db, key), verify);
	});
	// A simultaneous Bili and QQ request can share the same promise, but each
	// caller must still have a valid route when the agent becomes available.
	const reason = issue();
	if (reason) throw new Error(reason);
	// The shared agent may already exist, or another caller may have created
	// it. Withdraw the obsolete source in either case, only after success.
	if (previous) {
		const sameOwner = isMasterChannel(gateway, source) && isMasterChannel(gateway, key);
		gateway.db.prepare("UPDATE chat_session SET status='retired', merged_into=? WHERE id=? AND status='active'")
			.run(sameOwner ? agent.id : null, previous.id);
		gateway.unbindSession(previous.session_id);
	}
	if (/^(private|bili):/.test(chat.channelId) && (!gateway.privateBindings?.[chat.channelId] ||
		(key !== OWNER_WEB_CHANNEL_ID && !gateway.privateBindings?.[key])))
		syncPrivateBindings(gateway, agent.id);
	return agent;
}

export async function migrateAll(gateway) {
	const target = workspacePath(gateway);
	// A Web anchor is chosen explicitly in DSH.
	const rows = gateway.allSessions().filter(r => r.channel !== 'hub' && resolve(r.workspace_path) !== resolve(target));
	let migrated = 0;
	const failed = [];
	for (const row of rows) {
		const channelId = row.channel_id;
		const [kind, targetId] = splitChannelId(channelId);
		const chatType = kind === 'group' || kind === 'douyin-group' ? 'group' : 'private';
		try {
			const issue = sourceCheck(gateway, channelId);
			const verify = () => {
				const reason = issue();
				if (reason) throw new Error(reason);
			};
			await sessionRuntimeFor(gateway).bindings.openSession(channelId, async () => {
				verify();
				if (currentRow(gateway.db, channelId)?.id !== row.id) return;
				await openSession(gateway, { channelId, chatType, targetId }, row, verify, { migrateTo: target });
				migrated++;
			});
		} catch (error) {
			failed.push({ channelId, error: String(error?.message ?? error) });
			if (gateway.stopped) break;
		}
	}
	return { migrated, failed, workspacePath: target };
}
