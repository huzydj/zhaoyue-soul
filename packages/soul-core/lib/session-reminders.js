// A turn can carry the same-channel tool result and still lose permission to
// manage reminders. Delivery and tool authorization deliberately have separate tests.
import { reminderClaim, ownerChatMatches } from './turn-authority.js';
import { QqTiming } from './qq-timing.js';
import { previewQqSteer } from './qq-reply-drafts.js';
import { service } from './gateway-util.js';
import { chatForSession } from './session-identity.js';
import { isMasterChannel, sessionOpenFor, sessionRuntimeFor } from './session-owner.js';
import { isPaused } from './session-activity.js';
import { boundSession, activeOwnerBinding } from './session-binding.js';
import { createQqReminder, pinnedReminderTarget, qqReminderAddress, qqReminderPrompt, qqReminderReady, scheduleSession } from './reminder-targets.js';
import {
	OWNER_WEB_CHANNEL_ID, SOURCE_QQ, SOURCE_DESKTOP_PET, SOURCE_CODEX_RESULT, OUR_SOURCES,
	SUBAGENT_CALLBACK_SOURCES, QQ_REMINDER_PREFIX
} from './gateway-constants.js';
import { importDshPackage } from './hostdeps.mjs';
import { SCHEDULE_TOOLS } from './tool-catalog.js';

function sameRoute(gateway, key, message, target) {
	const { kind, channelId } = message.source;
	if (OUR_SOURCES.has(kind)) return !channelId || !target || String(channelId) === target ||
		(target === OWNER_WEB_CHANNEL_ID && ownerChatMatches(gateway, target, channelId));
	if (SUBAGENT_CALLBACK_SOURCES.has(kind)) {
		const hit = gateway.matchSubagentCallback(key, message);
		return Boolean(hit && (!hit.route.channelId || !target || hit.route.channelId === target));
	}
	return kind === SOURCE_CODEX_RESULT && !!channelId && isMasterChannel(gateway, channelId) &&
		(!target || channelId === target);
}

export function claimReminderAuthority(gateway, sessionId, turn, message) {
	const key = String(sessionId);
	const st = gateway.replies.open(key);
	const prev = st.reminderClaim;
	const master = gateway.masterQq();
	const claim = reminderClaim(prev, turn, message, master,
		(id, auth, text) => gateway.roomVoiceVerified?.(key, id, auth, text));
	// Delivery only. A change of QQ during generation cannot redirect this request.
	if (claim.verified || message?.source?.kind === 'user' || message?.source?.kind === SOURCE_DESKTOP_PET) {
		claim.reminderChannelId = prev?.turn === turn ? prev.reminderChannelId : qqReminderAddress(gateway);
	}
	const row = boundSession(gateway, key);
	claim.bindingId = prev?.turn === turn ? prev.bindingId : row?.id;
	st.reminderClaim = claim;
	if (message?.source?.kind === SOURCE_QQ) {
		previewQqSteer(gateway, st, prev, claim, message);
		QqTiming.claim(message.id, st);
	}
	if (message?.source?.kind && message.role === 'user') {
		const previous = prev?.turn === turn ? prev.origin : '';
		if (sameRoute(gateway, key, message, st.channelId || (row?.channel === 'hub' ? '' : row?.channel_id))) {
			st.hadOurClaim = true;
			if (st.hadForeignClaim || previous === 'room') st.foreignMixed = true;
		} else {
			st.hadForeignClaim = true;
			if (st.hadOurClaim || st.fromUs || previous === 'qq') st.foreignMixed = true;
		}
	}
	if (claim.origin === 'room') {
		claim.proof = message.source.voiceAuth;
		const receivedAt = claim.verified && gateway.roomVoiceReceivedAt?.(claim.requestId);
		if (Number.isSafeInteger(receivedAt)) claim.receivedAt = receivedAt;
		sessionRuntimeFor(gateway).rememberRoom(key, claim.requestId, reminderAllowed(gateway, key, 'schedule_create'));
	} else if (prev?.turn === turn && prev.origin === 'room') {
		sessionRuntimeFor(gateway).takeRoom(key, prev.requestId);
	}
	return claim;
}

export function reminderAuthority(gateway, sessionId) {
	return gateway.replies.get(String(sessionId))?.reminderClaim;
}

export function reminderAllowed(gateway, sessionId, name) {
	const claim = reminderAuthority(gateway, sessionId);
	if (gateway.stopped || !claim || (!claim.verified && !claim.localOwner?.())) return false;
	const anchor = activeOwnerBinding(gateway, sessionId, claim.bindingId)?.channel_id;
	if (!anchor || !sessionOpenFor(gateway, anchor) || isPaused(gateway, anchor)) return false;
	if (claim.localOwner) return true;
	const target = qqReminderAddress(gateway);
	if (!qqReminderReady(gateway, claim, target) || !ownerChatMatches(gateway, anchor, target)) return false;
	if (claim.origin === 'qq') return true;
	return claim.origin === 'room' && (name === 'schedule_create' || name === 'schedule_edit') &&
		gateway.getConfig().routines?.allowVoiceScheduleWrite === true &&
		Boolean(gateway.roomVoiceVerified?.(sessionId, claim.requestId, claim.proof));
}

const unavailable = '本轮 QQ 提醒不可用。请核对主人 QQ 和接入状态，或在 Web、桌宠明确要求本地日程。';
const fixedDestination = '修改提醒不能变更投递方式。请保留原正文的 QQ 标记或本地格式，改用其他方式需先确认旧单再另建。';

export function scheduleToolDenial(gateway, exec) {
	const id = exec.agent?.id;
	const claim = reminderAuthority(gateway, id);
	if (!claim && !chatForSession(gateway, id) && (!exec.agent?.ctx ||
		service(gateway.ctx, 'agentPresets')?.composedPreset?.(exec.agent.ctx) !== 'companion')) return;
	if (!reminderAllowed(gateway, id, exec.name)) {
		return claim?.origin === 'room' && !qqReminderAddress(gateway) ? unavailable : '这个入口本轮无权管理该提醒，请在 Web 主会话中核对。';
	}
	const args = exec.arguments ?? {};
	if (exec.agent.session?.id !== id || exec.signal?.aborted) return '本轮日程授权已失效。';
	if (exec.name === 'schedule_create') {
		if (args.target !== 'this_session') return '日程只能投递到当前主会话，请用 target="this_session"。';
	} else if (args.target !== undefined) return fixedDestination;
	if (exec.name === 'schedule_edit' && !['update', 'delete'].includes(args.action)) return '请选择 update 或 delete。';
	if (claim.origin === 'room') {
		const denial = gateway.roomReminderLedger.reason(id, claim, exec.name, args, gateway.getConfig().routines?.namedTimes);
		if (denial) return denial;
	}
	if (exec.name !== 'schedule_create' && !(exec.name === 'schedule_edit' && args.action === 'update')) return;
	const marked = qqReminderPrompt(args.prompt);
	if (marked && !args.prompt.trim().slice(QQ_REMINDER_PREFIX.length).trim()) return 'QQ 提醒需要有正文。';
	if (exec.name === 'schedule_edit') {
		const pinned = pinnedReminderTarget(gateway.db, args.id);
		if (args.prompt !== undefined && marked !== (pinned !== null)) return fixedDestination;
		if (pinned !== null && (!pinned || !qqReminderReady(gateway, claim))) return unavailable;
		return;
	}
	const local = /(?:本地|DSH).{0,5}(?:任务|日程|提醒)/i.test(claim.text);
	if (marked && local) return claim.origin === 'room' ? '语音只可创建单次 QQ 提醒。本地日程请在 Web 或桌宠设置。' :
		'主人要求本地日程，请去掉【QQ提醒】标记。';
	if (marked) return qqReminderReady(gateway, claim) ? undefined : unavailable;
	if (local) return;
	if (qqReminderReady(gateway, claim)) return '默认送达主人 QQ，请在正文开头加【QQ提醒】。';
	if (claim.reminderChannelId || /(?:发到?|通过|用|在)\s*QQ|QQ\s*(?:提醒|私聊)/i.test(claim.text)) return unavailable;
}

function denied(reason) {
	return { isError: true, error: { message: reason }, content: [{ type: 'text', text: reason }] };
}

function scheduleResult(value) {
	return { isError: false, value, content: [{ type: 'text', text: JSON.stringify(value) }] };
}

// The native list is host-wide. Apply the session boundary before paging and
// never forward the original rendered content or host-wide counts.
async function sessionPage(schedule, session, active, page) {
	const { limit, offset } = page;
	const belongs = task => scheduleSession(task) === session;
	let rows = page.items.filter(belongs);
	let items = rows;
	if (page.total !== page.shown) {
		const { formatScheduleLocalTime } = await importDshPackage('dsh-schedule');
		rows = (await schedule.catalog()).filter(task => belongs(task) &&
			(active === undefined || (task.status === 'active') === active));
		// Match dsh-tool-schedule's modelTask projection, omitting host bookkeeping.
		items = rows.slice(offset, offset + limit).map(task => {
			const { involvedSessionIds, createdAt, executionActive, deliveryFloorEndsAt, lastDelivery, ...record } = task;
			if (lastDelivery) {
				const { scheduledAt, deliveredAt, targetSessionId } = lastDelivery;
				record.lastDelivery = { scheduledAt, deliveredAt, targetSessionId };
			}
			return { ...record, scheduledAtLocal: formatScheduleLocalTime(task, task.scheduledAt) };
		});
	}
	return scheduleResult({ items, shown: items.length, total: rows.length, limit, offset });
}

export async function executeReminder(gateway, exec, next) {
	const { name, arguments: args } = exec;
	if (!SCHEDULE_TOOLS.includes(name)) return next();
	const session = exec.agent?.id;
	const reason = scheduleToolDenial(gateway, exec);
	if (reason) return denied(reason);
	const claim = reminderAuthority(gateway, session);
	if (!claim) return next(); // Unrelated DSH presets retain their native tools.
	const current = () => !exec.signal?.aborted && exec.agent?.session?.id === session &&
		reminderAuthority(gateway, session) === claim && reminderAllowed(gateway, session, name);
	const changed = '本轮授权已变化，未执行日程操作。';
	const missing = '无法核对本会话的日程，请先在主会话查看任务。';
	const schedule = service(gateway.ctx, 'schedule');
	if (name === 'schedule_list' || name === 'schedule_view') {
		const result = await next();
		if (!current()) return denied(changed);
		if (result.isError) return result;
		if (name === 'schedule_view') {
			return result.value?.id === args.id && scheduleSession(result.value) === session ? result : denied(missing);
		}
		if (result.value?.code) return result;
		const page = await sessionPage(schedule, session, args.active, result.value);
		return current() ? page : denied(changed);
	}
	if (name === 'schedule_edit') {
		const id = args.id;
		let task;
		try { task = await schedule.view({ id }); }
		catch { return denied(missing); }
		if (!current() || exec.arguments !== args || args.id !== id) return denied(changed);
		if (task?.id !== id || scheduleSession(task) !== session || typeof task.prompt !== 'string') return denied(missing);
		const pinned = pinnedReminderTarget(gateway.db, id);
		if (claim.origin === 'room' && (task.status !== 'active' || pinned !== claim.reminderChannelId)) return denied(unavailable);
		if (args.action === 'update') {
			if (qqReminderPrompt(task.prompt) !== (pinned !== null)) return denied(fixedDestination);
			if (pinned !== null && (!pinned || !qqReminderReady(gateway, claim))) return denied(unavailable);
		}
		// Guard the checked destination against a concurrent host edit in the FIFO.
		if (args.expectedUpdatedAt !== undefined && args.expectedUpdatedAt !== task.updatedAt) {
			return scheduleResult({ id, code: 'schedule_conflict' });
		}
		if (args.expectedUpdatedAt === undefined && task.updatedAt !== undefined) {
			exec.arguments = Object.freeze({ ...args, expectedUpdatedAt: task.updatedAt });
		}
	}
	// Capture before the host's async write. Edits keep the original task id
	// and must never acquire the account that happens to be configured now.
	const prompt = exec.arguments?.prompt;
	const sendQq = exec.name === 'schedule_create' && qqReminderPrompt(prompt);
	if (sendQq && !qqReminderReady(gateway, claim)) return denied(unavailable);
	const dispatch = sendQq ? () => createQqReminder(gateway, exec, claim.reminderChannelId, next) : next;
	if (claim.origin !== 'room') return dispatch();
	return gateway.roomReminderLedger.execute(session, claim, exec, dispatch, gateway.getConfig().routines?.namedTimes);
}

export function roomReminderReply(gateway, session, request, text, answer) {
	if (gateway.stopped) return;
	const permitted = sessionRuntimeFor(gateway).takeRoom(session, request);
	return gateway.roomReminderLedger.reply(session, request, text, answer, gateway.getConfig().routines?.namedTimes, permitted, qqReminderAddress(gateway));
}
