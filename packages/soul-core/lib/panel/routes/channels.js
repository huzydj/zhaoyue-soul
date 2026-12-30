import { ownerAvailability, ownerTarget } from '../owner.js';
import { listChatSessions } from '../../storage/sessions.js';
import { qqConfig } from '../../channel-settings.js';
import { biliLinkError } from '../../account-identity.js';
import { oneBotEndpoint, oneBotChanges } from '../../channels/onebot-endpoint.js';
import { douyinState } from './douyin.js';
import { stickerConfig } from '../../stickers.js';
import { slangConfig } from '../../slang.js';
import { dedicatedWorkspacePath } from '../../session-workspace.js';
import { interjectConfig } from '../../gateway-util.js';
import { DESKTOP_TERMINAL_TOOLS, desktopTerminalHosts } from '../../device-policy.js';
import { VALID_PERMISSION_PRESETS } from '../../gateway-constants.js';
import { normalizeConfig } from '../../qq-group-admin.js';
import { groupDecisionHint } from '../../command-aliases.js';
import { readBody, sameOrigin, maskKey, submittedSettings } from './http.js';

async function sessionState({ gateway, getConfig, db }) {
	const current = gateway?.workspacePath?.() ?? dedicatedWorkspacePath();
	const summary = await gateway?.ownerBindingSummary?.();
	const { row: anchor, issue, missing } = await ownerAvailability(gateway);
	const ownerBinding = {
		...summary, needsSelection: summary?.needsSelection === true || !!missing,
		...(issue ? { issue } : {}),
		anchorSessionId: anchor?.session_id ?? '',
		anchorTitle: anchor?.title || (anchor && summary?.anchorSessionId === anchor.session_id ? summary.anchorTitle : '')
	};
	return {
		ownerBinding, targetChannel: ownerTarget(gateway),
		workspacePath: current,
		dedicatedPath: dedicatedWorkspacePath(),
		isDedicated: current === dedicatedWorkspacePath(),
		replyTarget: String(getConfig().sessions?.replyTarget ?? 'source') === 'qq' ? 'qq' : 'source',
		workspaces: gateway?.listWorkspaces?.() ?? [],
		chats: [...listChatSessions(db, 'qq'), ...listChatSessions(db, 'bili'), ...listChatSessions(db, 'douyin')].map((r) => ({
			channelId: r.channel_id, title: r.title, sessionId: r.session_id,
			workspacePath: r.workspace_path, lastInboundAt: r.last_inbound_at, createdAt: r.created_at,
			paused: gateway?.isPaused?.(r.channel_id, { cleanup: false }) === true
		}))
	};
}

export async function handleChannelRoute({ method, path, req, res, send, deps }, biliState) {
	const { gateway, getConfig, saveConfig, channel } = deps;
	if (method === 'GET' && path === '/sessions/state') {
		res.setHeader('cache-control', 'private, no-store');
		return send(200, { ok: true, sessions: await sessionState(deps) });
	}

	// ── 契约 10：QQ 接入与会话状态 ──
	if (method === 'GET' && path === '/channels/state') {
		const cfg = getConfig();
		const q = cfg.qq ?? {};
		const endpoint = oneBotEndpoint(q.wsUrl);
		const token = q.accessToken || endpoint?.inline || '';
		const sessions = await sessionState(deps);
		const anchor = sessions.ownerBinding;
		const desktop = gateway?.desktopPetStatus?.();
		return send(200, {
			ok: true,
			masterQqUin: cfg.masterQqUin ?? '',
			qq: {
				...qqConfig(cfg),
				wsUrl: endpoint?.address ?? '',
				hasToken: Boolean(token),
				tokenMasked: maskKey(token),
				groupAdmin: normalizeConfig(q.groupAdmin),
				groupDecisionHint: groupDecisionHint(cfg.commandAliases),
				stickers: stickerConfig(cfg.stickers),
				slang: slangConfig(cfg.slang),
				...(channel?.status() ?? { connected: false })
			},
			bili: biliState(),
			douyin: douyinState(deps),
			desktopPet: {
				enabled: cfg.desktopPet?.enabled !== false,
				bound: Boolean(anchor.anchorSessionId),
				anchorSessionId: anchor.anchorSessionId,
				anchorTitle: anchor.anchorTitle,
				bridgeInstalled: Boolean(desktop),
				...(desktop ?? { listening: false, lastActivityAt: null, targetHost: null }),
				trustedHosts: desktopTerminalHosts(cfg),
				openTerminalTools: DESKTOP_TERMINAL_TOOLS.length
			},
			sessions
		});
	}

	// ── 契约 11：保存桌宠接入与可信 Open Terminal 主机配置 ──
	if (method === 'POST' && path === '/channels/desktop-pet-config') {
		if (!sameOrigin(req)) return send(403, { ok: false, error: 'forbidden' });
		const body = JSON.parse(await readBody(req) || '{}');
		const patch = {};
		if (body?.enabled !== undefined) {
			if (typeof body.enabled !== 'boolean') return send(400, { ok: false, error: '桌宠启用状态必须是布尔值' });
			patch.enabled = body.enabled;
		}
		if (body?.trustedHosts !== undefined) {
			const rawList = Array.isArray(body.trustedHosts)
				? body.trustedHosts
				: typeof body.trustedHosts === 'string'
					? body.trustedHosts.split(/[\n,，]+/)
					: null;
			if (!rawList) return send(400, { ok: false, error: '可信主机列表格式无效' });
			const cleaned = [];
			for (const item of rawList) {
				const s = String(item ?? '').trim();
				if (!s) continue;
				if (!/^[a-z0-9._-]{1,32}$/i.test(s)) {
					return send(200, { ok: false, error: `主机编号「${s}」格式无效（仅支持字母、数字、._-）` });
				}
				if (!cleaned.includes(s)) cleaned.push(s);
			}
			if (cleaned.length > 16) return send(200, { ok: false, error: '可信主机最多填 16 个' });
			patch.trustedHosts = cleaned;
		}
		if (Object.keys(patch).length === 0) return send(400, { ok: false, error: '缺少可保存的桌宠配置' });
		saveConfig({ desktopPet: patch });
		return send(200, { ok: true, trustedHosts: desktopTerminalHosts(getConfig()) });
	}

	// ── 通用扩展传感器状态（由 gateway.registerSensorProvider 接入）──
	if (method === 'GET' && path === '/sensors/state') {
		const providers = await gateway.extensions.readSensors();
		return send(200, { ok: true, providers });
	}

	if (method === 'POST' && path === '/channels/qq-config') {
		if (!sameOrigin(req)) return send(403, { ok: false, error: 'forbidden' });
		const body = JSON.parse(await readBody(req) || '{}');
		if (body.ownerOnly !== undefined && typeof body.ownerOnly !== 'boolean')
			return send(400, { ok: false, error: '仅主人私聊必须是布尔值' });
		const cur = getConfig().qq ?? {};
		let connection;
		try { connection = oneBotChanges(cur, body); }
		catch (error) { return send(200, { ok: false, error: error.message }); }
		const groups = Array.isArray(body.groupAllowList) ? body.groupAllowList.map((g) => String(g).replace(/^group:/, '').trim()) : (cur.groupAllowList ?? []);
		if (!groups.every((g) => /^\d{4,12}$/.test(g))) return send(200, { ok: false, error: '群号只能是数字' });
		const master = body.masterQqUin === undefined ? undefined : String(body.masterQqUin).trim();
		if (master !== undefined && master !== '' && !/^\d{5,12}$/.test(master)) return send(200, { ok: false, error: '主人 QQ 号只能是数字' });
		if (master !== undefined && master !== getConfig().masterQqUin) {
			const conflict = biliLinkError(getConfig().bili, master);
			if (conflict) return send(200, { ok: false, error: conflict });
		}
		// 入群申请：设置页没带这一段就沿用现在的，别被保存冲掉
		const groupAdmin = normalizeConfig(body.groupAdmin === undefined
			? cur.groupAdmin
			: { ...(cur.groupAdmin ?? {}), ...body.groupAdmin });
		if (groupAdmin.groupId !== '' && !/^\d{4,12}$/.test(groupAdmin.groupId)) return send(200, { ok: false, error: '群号只能是数字' });
		const next = {
			enabled: body.enabled === undefined ? cur.enabled === true : body.enabled === true,
			ownerOnly: body.ownerOnly === undefined ? cur.ownerOnly === true : body.ownerOnly === true,
			groupAllowList: groups,
			allGroups: body.allGroups === undefined ? cur.allGroups === true : body.allGroups === true,
			followUpCount: Math.min(20, Math.max(0, Math.floor(Number(body.followUpCount ?? cur.followUpCount ?? 3)) || 0)),
			followUpSeconds: Math.min(1800, Math.max(0, Math.floor(Number(body.followUpSeconds ?? cur.followUpSeconds ?? 120)) || 0)),
			followUpSmart: body.followUpSmart === undefined ? cur.followUpSmart === true : body.followUpSmart === true,
			batchMs: Math.min(15000, Math.max(0, Math.floor(Number(body.batchMs ?? cur.batchMs ?? 3000)) || 0)),
			callNames: Array.isArray(body.callNames) ? body.callNames.map((x) => String(x).trim()).filter(Boolean).slice(0, 10) : (cur.callNames ?? []),
			interject: interjectConfig(body.interject === undefined ? cur.interject : { ...(cur.interject ?? {}), ...body.interject }),
			groupAdmin
		};
		const connectionChanged = next.enabled !== (cur.enabled === true) ||
			Object.entries(connection).some(([key, value]) => cur[key] !== value);
		const qq = { ...submittedSettings(body, next), ...connection };
		saveConfig({ qq, ...(master !== undefined ? { masterQqUin: master } : {}) });
		if (deps.syncQq) deps.syncQq({ reconnect: connectionChanged });
		else if (connectionChanged) channel?.restart();
		return send(200, { ok: true, reconnecting: connectionChanged, tokenCleared: connection.accessToken === '' });
	}

	if (method === 'POST' && path === '/sessions/permission-preset') {
		if (!sameOrigin(req)) return send(403, { ok: false, error: 'forbidden' });
		const body = JSON.parse(await readBody(req) || '{}');
		const preset = body?.preset;
		if (!VALID_PERMISSION_PRESETS.has(preset)) return send(200, { ok: false, error: '无效的权限模式' });
		saveConfig({ sessions: { defaultPermissionPreset: preset } });
		const appliedResult = body.applyNow === true && gateway?.applyOwnerPermissionNow
			? await gateway.applyOwnerPermissionNow(preset) : undefined;
		return send(200, { ok: true, preset, ...(appliedResult ? { appliedResult } : {}) });
	}

	if (method === 'GET' && path === '/sessions/owner-anchor') {
		if (!gateway) return send(503, { ok: false, error: '网关未启动' });
		res.setHeader('cache-control', 'private, no-store');
		const { row: current, issue } = await ownerAvailability(gateway);
		return send(200, {
			ok: true, ...(issue ? { issue } : {}), sessionId: current?.session_id, channelId: current?.channel_id,
			targetChannel: ownerTarget(gateway)
		});
	}

	if (method === 'POST' && path === '/sessions/bind-owner') {
		if (!sameOrigin(req)) return send(403, { ok: false, error: 'forbidden' });
		if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] ?? '')) return send(415, { ok: false, error: '需要 JSON 请求' });
		if (!gateway?.bindOwnerSession) return send(200, { ok: false, error: '网关未启动' });
		const body = JSON.parse(await readBody(req) || '{}');
		const sessionId = String(body?.sessionId ?? '').trim();
		return send(200, await gateway.bindOwnerSession(sessionId, { expectedChannel: body?.targetChannel }));
	}

	if (method === 'POST' && path === '/sessions/sync-schedules') {
		if (!sameOrigin(req)) return send(403, { ok: false, error: 'forbidden' });
		if (!gateway?.syncOwnerSchedules) return send(200, { ok: false, error: '网关未启动' });
		const result = await gateway.syncOwnerSchedules('', { force: true });
		return send(200, { ok: true, ...result });
	}

	// ── 契约 12：选会话工作区（只影响之后新建的会话）──
	// body: { path } 选已有工作区；{ dedicated: true } 新建/选用专用工作区
	if (method === 'POST' && path === '/sessions/workspace') {
		if (!sameOrigin(req)) return send(403, { ok: false, error: 'forbidden' });
		const body = JSON.parse(await readBody(req) || '{}');
		let target;
		if (body.dedicated === true) {
			target = dedicatedWorkspacePath();
		} else {
			target = String(body.path ?? '').trim();
			const known = (gateway?.listWorkspaces() ?? []).some((w) => w.path === target);
			if (!known) return send(200, { ok: false, error: '只能选 DSH 里已有的工作区' });
		}
		if (gateway) await gateway.ensureWorkspace(target);
		saveConfig({ sessions: { workspacePath: target === dedicatedWorkspacePath() ? '' : target } });
		return send(200, { ok: true, workspacePath: target });
	}

	// ── #78 第 3 步：共享会话里回复发到哪（'source' 按来源 / 'qq' 一律回 QQ）──
	if (method === 'POST' && path === '/sessions/reply-target') {
		if (!sameOrigin(req)) return send(403, { ok: false, error: 'forbidden' });
		const body = JSON.parse(await readBody(req) || '{}');
		const want = String(body.replyTarget ?? '');
		if (want !== 'source' && want !== 'qq') return send(200, { ok: false, error: '只能是 source 或 qq' });
		saveConfig({ sessions: { replyTarget: want } });
		return send(200, { ok: true, replyTarget: want });
	}

	// ── 契约 13：全部迁到当前工作区（每个聊天重建一个空会话，记忆不动）──
	if (method === 'POST' && path === '/sessions/migrate') {
		if (!sameOrigin(req)) return send(403, { ok: false, error: 'forbidden' });
		if (!gateway) return send(200, { ok: false, error: '网关未启动' });
		const result = await gateway.migrateAll();
		return send(200, { ok: true, ...result });
	}
	return false;
}
