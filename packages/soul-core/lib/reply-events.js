import { assistantProse, deliveryReceipt } from '@zhaoyue-soul/shared/delivery-receipt';
import { boundSession } from './session-binding.js';
import { clearSlowToolAcks } from './reply-turns.js';
import { deliveryFor } from './delivery-state.js';
import { clearOwnerTyping, typingBindingActive } from './qq-input-status.js';
import { SCHEDULE_TOOLS } from './tool-catalog.js';
import { admitReplyInput } from './reply-input.js';
import { acceptAssistantReply } from './reply-assistant.js';
import { hasVisibleTool, startSlowToolAck } from './reply-progress.js';
import { measureReply, noteReplyMetric } from './reply-metrics.js';

function finishTurn(gateway, sessionId, st, d, session) {
	if (st.foreignMixed || st.mixedInputs || st.recalled || st.shortInput?.recalled) st.fromUs = false;
	if (st.typingHeld && !typingBindingActive(gateway, st.typingHeld)) st.fromUs = false;
	if (st.liveOwnerQq) clearOwnerTyping(gateway, st.channelId);
	gateway.replies.finish(sessionId);
	const completed = d.reason?.kind === 'completed';
	const settleDelivery = deliveryFor(gateway).captureSettlement(st, completed);
	const inbox = gateway.douyin?.inbox;
	const settle = ok => {
		// A failed diagnostic or local inbox write must not strand the waiter.
		settleDelivery(ok);
		try {
			st.qqTiming?.close(ok);
			if (st.inboxIds?.length) inbox?.settle(st.inboxIds, ok, '这一轮或发送结果不确定，请先核实');
		} catch (error) {
			gateway.log('warn', '[fish-soul] 回执记录失败：' + String(error));
		}
	};
	if (!completed || !st.fromUs || st.desktopPet) {
		if (st.fromUs && !st.desktopPet) gateway.note('failed', { channelId: st.channelId ?? boundSession(gateway, sessionId)?.channel_id ?? '', reason: `这一轮没正常结束（${d.reason?.kind ?? '未知'}）` });
		settle(false);
		return;
	}
	if (st.qqDraft?.events.length) st.qqDraft.session = session;
	void gateway.sendReply(sessionId, st).then(settle, (error) => {
		gateway.log('error', `[fish-soul] 回复发出去失败：${String(error instanceof Error ? error.message : error)}`);
		settle(false);
	});
}

export function onSessionEvent(gateway, session, event) {
	const sessionId = String(session?.id ?? '');
	if (gateway.stopped || !boundSession(gateway, sessionId) || !event || deliveryReceipt(session, event)) return;
	// Idle compaction and inbox bookkeeping also emit session events. Only
	// turn events may establish state that blocks a background followup.
	const st = gateway.replies.get(sessionId) ??
		(event.type === 'turn/start' || event.type === 'user/message' ? gateway.replies.open(sessionId) : undefined);
	if (!st) return;
	const d = event.data ?? {};
	st.qqTiming?.event(event.type, d);
	noteReplyMetric(st, event, sessionId);
	if (event.type === 'tool/call') {
		if (d.name === 'subagent' && d.callId && st.fromUs && !st.foreignMixed) {
			(st.subagentCalls ??= new Set()).add(d.callId);
		}
		const claim = st.reminderClaim;
		if (claim?.origin === 'room' && claim.verified && SCHEDULE_TOOLS.includes(d.name)) {
			gateway.roomReminderLedger.noteAttempt(sessionId, claim.requestId, d.name);
		}
		startSlowToolAck(gateway, sessionId, st, d);
	} else if (event.type === 'tool/result') {
		gateway.replies.trackSubagent(sessionId, st, d, boundSession(gateway, sessionId));
		const callId = d.message?.toolCallId;
		if (callId === undefined) clearSlowToolAcks(st);
		else {
			clearTimeout(st.slowAckTimers?.get(callId));
			st.slowAckTimers?.delete(callId);
		}
	} else if (event.type === 'user/message') {
		admitReplyInput(gateway, sessionId, st, d.message ?? d);
	} else if (event.type === 'assistant/message') {
		clearSlowToolAcks(st);
		const calls = toolCallsOf(d.message);
		if (st.biliAdmitted && assistantProse(event)) st.biliDraft = { session, turn: d.turn, seq: event.seq, message: d.message };
		measureReply(session, st, event, calls.length);
		const progress = acceptAssistantReply(st, event, calls, hasVisibleTool(gateway.extensions, calls));
		if (progress) void gateway.sendProgressMessage(sessionId, st, progress);
	} else if (event.type === 'turn/end') {
		finishTurn(gateway, sessionId, st, d, session);
	}
}

function toolCallsOf(message) {
	return Array.isArray(message?.content) ? message.content.filter((block) => block?.type === 'tool-call') : [];
}
