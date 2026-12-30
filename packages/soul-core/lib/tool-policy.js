import { INBOX_DOC_TOOL } from '@zhaoyue-soul/shared/qq-document';
import { createChannelTools } from './channel-tools.js';
import { qqReplyOrigin, sameQqReplyOrigin } from './qq-reply-origin.js';
import { OWNER_WEB_CHANNEL_ID } from './gateway-constants.js';
import { isDesktopTerminalTool } from './device-policy.js';
import { hostDefinition, ownerHostTool } from './owner-host-tools.js';
import {
	CHAT_TOOLS,
	BROWSE_HISTORY_TOOL, LONGTERM_SETTING_TOOL, WORK_MEMORY_TOOL, RELAY_TOOL,
	WEB_TOOLS, OWN_WEB_TOOL, SCHEDULE_TOOLS, legacyOwnerRole
} from './tool-catalog.js';
import { claimOwnerAudience } from './owner-relationship.js';
import { sessionChannelOf, platformOf } from './gateway-util.js';
import { claimedRecallSession } from './automatic-recall.js';

const UNKNOWN_OWNER = 'user:unknown';
const CHAT_SEARCH_DENIED = '只能在主人私聊里查旧对话原文。';
const BROWSE_HISTORY_DENIED = '只能在主人私聊或已识别的主人会话里查询浏览记录。';

// One policy per gateway. Both host guards and addon callbacks consult the
// current claim and binding. Dispatch checks its single-use ticket again.
export function createToolPolicy({ gateway, getConfig, turns, search }) {
	const { promptSessionFor } = turns;
	const { webConfig, markHostWebSeen, hostSearchRouted, reserveWebUse, noteWebUse } = search;
	const channelTools = createChannelTools(gateway, turns);
	/** 单个说话人视图（工具用）。多人合批时按 speaker（署名）挑，挑不到就取最后开口的人。 */
	function speakerView(session, speakerName) {
		const list = session?.speakers ?? [];
		let sp = list[list.length - 1];
		const want = String(speakerName ?? '').trim();
		if (want !== '' && list.length > 0) {
			sp = list.find((x) => x.displayName === want || x.userId === want) ??
				list.find((x) => x.displayName.includes(want) || want.includes(x.displayName)) ?? sp;
		}
		const ch = session?.channel ?? 'dsh';
		const ownerId = sp?.ownerId ?? UNKNOWN_OWNER;
		const person = sp?.person ?? null;
		return {
			ownerId,
			person,
			query: sp?.query ?? '',
			displayName: person?.display_name ?? sp?.displayName ?? '对方',
			channel: ch,
			channelId: session?.channelId ?? ''
		};
	}

	/** 工具调用：按调用所在会话（toolCtx.agent.id）认人；认不出就是 unknown（不读写任何人的记忆）。 */
	function sessionForTool(toolCtx, speakerName, live) {
		const id = toolCtx?.agent?.id ?? toolCtx?.sessionId;
		const activeChannel = gateway.replies.channel(String(id));
		if (activeChannel && platformOf(activeChannel) === 'douyin') {
			return speakerView({ channel: sessionChannelOf(activeChannel), channelId: activeChannel, speakers: [] }, speakerName);
		}
		const session = promptSessionFor(id);
		const view = speakerView(session, speakerName);
		if (view.ownerId === 'user:master' && !canEditLongtermSetting(toolCtx, live)) return speakerView();
		return view;
	}

	function masterArchiveChannels() {
		const qq = String(getConfig().masterQqUin ?? '').trim();
		const bili = String(getConfig().bili?.masterUid ?? '').trim();
		const channels = [OWNER_WEB_CHANNEL_ID, 'desktop-pet:master', 'room:master'];
		if (qq) channels.push('private:' + qq);
		if (bili) channels.push('bili:' + bili);
		return channels;
	}

	function canSearchChat(session, channels, sessionId) {
		if (session.ownerId !== 'user:master' || session.channel === 'qq-group' ||
			session.channel === 'douyin-group' || platformOf(session.channelId) === 'douyin' ||
			!channels.includes(session.channelId)) return false;
		const activeChannel = gateway.replies.channel(String(sessionId));
		const boundChannel = gateway.chatForSession(String(sessionId))?.channel_id;
		return (!activeChannel || channels.includes(activeChannel)) && (!boundChannel || channels.includes(boundChannel));
	}

	function canBrowseHistory(toolCtx, live) {
		const id = toolCtx?.agent?.id ?? toolCtx?.sessionId;
		return canSearchChat(sessionForTool(toolCtx, undefined, live), masterArchiveChannels(), id);
	}

	const LONGTERM_SETTING_DENIED = '这个工具只能在已验证的主人轮次里使用。';

	function canEditLongtermSetting(exec, verified) {
		const live = verified ?? channelTools.authority(exec);
		return Boolean(live?.claim.human && live.channel !== 'morning');
	}

	function drawTool(exec) {
		if (!exec?.callId) return;
		const registration = gateway.extensions.ownerTool(exec.name);
		if (registration && (registration.role || legacyOwnerRole(exec.name)) === 'draw') return registration;
	}

	function canUseZhaoyueDraw(toolCtx, action = '', verified) {
		const tool = drawTool(toolCtx);
		if (!tool) return false;
		// Guard supplies the verified claim. Plugin callbacks need a dispatched call.
		const live = verified ?? channelTools.authority(toolCtx);
		if (!live) return false;
		if (live.channel === 'morning') return live.claim.morning?.drawTool === tool;
		const act = String(action || toolCtx?.arguments?.action || toolCtx?.args?.action || toolCtx?.input?.action || '');
		return act !== 'send_morning' || (live.channel === 'qq-private' && gateway.sessionOpenFor(live.anchor));
	}

	function drawReferenceScope(toolCtx, message, turn) {
		// At pre-step DSH reuses the turn signal after closing the previous
		// tool step. Verify the new claim here and the tool ticket at execution.
		if (message && (!toolCtx?.signal || toolCtx.signal.aborted || toolCtx.parent || toolCtx.callId !== undefined ||
			(toolCtx.turn !== undefined && toolCtx.turn !== turn) ||
			(toolCtx.sessionId != null && toolCtx.sessionId !== toolCtx.agent?.id))) return;
		if (!message && !drawTool(toolCtx)) return;
		const live = message ? channelTools.verify(toolCtx.agent) : channelTools.authority(toolCtx);
		if (!live?.claim.human || !['dsh', 'qq-private'].includes(live.channel)) return;
		const { claim, session, binding, anchor } = live;
		if (message) {
			if (message.role !== 'user' || message.source?.kind !== claim.sourceKind || claim.turn !== turn) return;
			if (claimOwnerAudience(null, turn, message, anchor, ch => gateway.isMasterChannel(ch)).audience !== claim.audience) return;
			if (live.channel === 'qq-private' && claimedRecallSession(session, message) !== session) return;
			if (live.channel === 'dsh' && !claim.web.inputs.some(input => input.id === message.id)) return;
		}
		return JSON.stringify([String(toolCtx.agent.id), binding, anchor, claim.audience, claim.turn]);
	}

	// Visibility hook for existing addons. Execution always requires authority().
	function isMasterPrivateToolSession(sessionId) {
		if (sessionId == null) return false;
		const row = gateway.chatForSession(String(sessionId));
		return Boolean(row?.status === 'active' && gateway.isMasterChannel(row.channel_id));
	}

	function isOwnerToolAuthorized(exec, name) {
		if (exec?.name !== name || !exec?.callId || !gateway.extensions.hasOwnerTool(name)) return false;
		// authority() checks the dispatched call, current implementation,
		// extension capability and device conditions together.
		return Boolean(channelTools.authority(exec));
	}

	function currentTurnRoute(toolCtx) {
		const live = channelTools.authority(toolCtx);
		if (!live?.claim.human || live.channel === 'morning') return;
		const channelId = live.channel === 'qq-private' ? live.claim.audience :
			live.anchor === OWNER_WEB_CHANNEL_ID ? OWNER_WEB_CHANNEL_ID : '';
		const sessionId = String(toolCtx.agent.id);
		const qqOrigin = live.channel === 'qq-private' && qqReplyOrigin(gateway, channelId, gateway.replies?.get?.(sessionId)?.chatBinding);
		if (qqOrigin && !sameQqReplyOrigin(gateway, channelId, qqOrigin)) return;
		return { sessionId, channelId, bindingId: live.binding, ...(qqOrigin && { qqOrigin }) };
	}

	// This one read-only capability is also available in the memory-only preset.
	// The binding, QQ source, human claim and agent must still agree at execution.
	function inboxScope(exec, verified) {
		const live = verified ?? channelTools.authority(exec);
		if (live?.channel !== 'qq-private' || !live.session.recallPayloadId) return;
		const sessionId = String(exec.agent.id);
		if (turns.verifiedOwnerChannel(sessionId, live.session) !== live.claim.audience) return;
		return { sessionId, channelId: live.claim.audience, bindingId: live.binding, turn: live.claim.turn };
	}

	const allowed = new Set(CHAT_TOOLS);
	const sessionOpen = (id) => {
		const row = gateway.chatForSession(id);
		return row !== null && row !== undefined && gateway.sessionOpenFor(row.channel_id) === true;
	};
	function webDenial(exec, w) {
		if (!WEB_TOOLS.includes(exec.name) && exec.name !== OWN_WEB_TOOL) return;
		w ??= webConfig();
		if (!w.enabled) return `聊天会话里现在不能上网（设置页「模型」里打开「聊天时可以上网查」）`;
		if (exec.name === OWN_WEB_TOOL && w.provider === 'host') return `现在用的是 DSH 自带的搜索，请用 web_search`;
		if (exec.name !== OWN_WEB_TOOL && w.provider !== 'host') return `现在用的是自己配的搜索服务，请用 ${OWN_WEB_TOOL}`;
	}

	function guardTool(exec, _anchor, live) {
		const id = exec?.agent?.id ?? exec?.sessionId;
		const extension = gateway.extensions.ownerTool(exec.name);
		const legacy = legacyOwnerRole(exec.name);
		if ((legacy && !extension) || (extension && !live)) return '这个扩展工具不允许当前来源使用。';
		if (!live && gateway.isOurSession(id) && (isDesktopTerminalTool(exec.name) || exec.name === RELAY_TOOL))
			return LONGTERM_SETTING_DENIED;
		if (exec?.name === INBOX_DOC_TOOL) return inboxScope(exec, live) ? undefined : LONGTERM_SETTING_DENIED;
		if (exec?.name === 'chat_search') {
			const canSearch = canSearchChat(sessionForTool(exec, undefined, live), masterArchiveChannels(), id ?? exec?.sessionId);
			return canSearch ? undefined : CHAT_SEARCH_DENIED;
		}
		if (exec?.name === BROWSE_HISTORY_TOOL) return canBrowseHistory(exec, live) ? undefined : BROWSE_HISTORY_DENIED;
		if (exec?.name === LONGTERM_SETTING_TOOL) return canEditLongtermSetting(exec, live) ? undefined : LONGTERM_SETTING_DENIED;
		if (exec?.name === WORK_MEMORY_TOOL) return canEditLongtermSetting(exec, live) ? undefined : 'work_memory 仅限已验证的主人轮次使用。';
		if (legacy === 'cli' || extension?.role === 'cli') {
			return canEditLongtermSetting(exec, live) ? undefined : `${exec.name} 只能在已验证的主人私聊里使用。`;
		}
		if (legacy === 'draw' || extension?.role === 'draw') {
			const act = String(exec?.arguments?.action ?? exec?.args?.action ?? exec?.input?.action ?? '');
			return canUseZhaoyueDraw(exec, act, live) ? undefined : (act === 'send_morning'
				? 'send_morning 仅限主人早安定时任务或主人 QQ 私聊使用。'
				: `${exec.name} 只能在已验证的主人私聊或主人早安定时任务里使用。`);
		}
		const activeChannel = gateway.replies.channel(String(id));
		const boundChannel = gateway.chatForSession(String(id))?.channel_id;
		if ((activeChannel && platformOf(activeChannel) === 'douyin') || (boundChannel && platformOf(boundChannel) === 'douyin')) return '抖音身份尚未验证，暂不开放聊天工具';
		const ours = id !== undefined && id !== null && gateway.isOurSession(id) === true;
		if (SCHEDULE_TOOLS.includes(exec?.name)) return gateway.scheduleToolDenial(exec);
		if (!ours && WEB_TOOLS.includes(exec?.name)) markHostWebSeen();
		if (!ours) return exec?.name === OWN_WEB_TOOL ? `${OWN_WEB_TOOL} 只给伙伴的聊天会话用（DSH 自己的会话请用 web_search）` : undefined;
		if (exec?.name === 'mcp__parallel__web_search' || exec?.name === 'mcp__tavily__tavily_search') {
			return '私聊请用 web_search。证据不足时可以用新的检索词继续查证。';
		}
		if (WEB_TOOLS.includes(exec.name) || exec.name === OWN_WEB_TOOL) {
			// Guests retain their own search settings. A local namesake must
			// neither borrow the service nor consume its quota.
			if (!live && ((exec.name === OWN_WEB_TOOL && !channelTools.isCoreTool(exec)) ||
				(['web_search', 'web_fetch'].includes(exec.name) && !hostDefinition(exec.name, exec.agent))))
				return '当前会话没有已验证的搜索工具。';
			const w = webConfig();
			const reason = webDenial(exec, w);
			if (reason) return reason;
			const routed = hostSearchRouted();
			// Search fallback consumes quota at the point where its provider is called.
			const needsQuota = exec.name !== 'web_fetch' && exec.name !== 'web_search_more' && !(routed && exec.name === 'web_search');
			if (needsQuota && !reserveWebUse()) return `今天上网查的次数用完了（每天 ${w.perDay} 次）`;
			if (WEB_TOOLS.includes(exec.name)) markHostWebSeen();
			noteWebUse(id, exec.name);
			return undefined;
		}
		if (exec.name === 'run_code') return `聊天会话里不能运行代码（放开工具也不放 run_code：它能跑任意程序）`;
		// Verified calls have already passed the owner catalog and device checks.
		// An open guest session must not inherit an unregistered addon.
		if (live || (allowed.has(exec.name) && channelTools.isCoreTool(exec)) ||
			(sessionOpen(id) && ownerHostTool(exec.name, exec.agent, getConfig()))) return;
		return `聊天会话（QQ / B站 / 抖音）里不能用 ${exec.name}（只开放记忆工具、跨平台转达和上网查；设置页「模型」里可以放开）`;
	}

	function install(ctx) {
		if (typeof ctx.tools.guard !== 'function') throw new Error('DSH tools.guard unavailable');
		ctx.on('tools/execute', (exec, next) => {
			const reason = channelTools.dispatch(exec, () => webDenial(exec));
			if (reason) return { isError:true, error:{message:reason}, content:[{type:'text',text:reason}] };
			return gateway.executeReminder(exec, next);
		});
		ctx.effect(() => ctx.tools.guard(exec => channelTools.guard(exec, guardTool)), 'dsh-fish-soul: qq tool guard');
		channelTools.ready(ctx);
	}

	return {
		install, channelTools, inboxScope, sessionForTool, masterArchiveChannels, canSearchChat, canBrowseHistory,
		LONGTERM_SETTING_DENIED, canEditLongtermSetting, canUseZhaoyueDraw, drawReferenceScope,
		isOwnerToolAuthorized, isMasterPrivateToolSession, currentTurnRoute
	};
}
