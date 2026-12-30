import { admitQqSupplement, settleQqInput } from './qq-reply-drafts.js';
import { chatReplyBinding } from './chat-route.js';
import {
	SOURCE_QQ, SOURCE_PROACTIVE, SOURCE_BILI, SOURCE_DOUYIN, SOURCE_DESKTOP_PET, SOURCE_ROOM_VOICE,
	SOURCE_CODEX_RESULT, OUR_SOURCES, SUBAGENT_CALLBACK_SOURCES, SILENT_RE
} from './gateway-constants.js';

function resetDraft(st, preserve = false) {
	const visible = (st.text !== '' && !SILENT_RE.test(String(st.text ?? '').trim())) || st.images.length > 0;
	if (visible && preserve) st.priorReplies.push({ text: st.text, images: st.images });
	st.text = '';
	st.images = [];
	return visible;
}

function claimForeign(st) {
	st.hadForeignClaim = true;
	if (st.fromUs || st.hadOurClaim) st.foreignMixed = true;
	st.fromUs = false;
}

function claimChannel(st, channel) {
	if (st.hadForeignClaim || (st.channelId && channel && st.channelId !== channel)) st.foreignMixed = true;
	st.hadOurClaim = true;
	st.fromUs = true;
	if (channel) st.channelId = channel;
}

function noteProactive(st, msg, kind) {
	st.lifePendingId = kind === SOURCE_PROACTIVE ? msg.source.pendingId : undefined;
	st.lifeRequestId = st.lifePendingId ? String(msg.id) : undefined;
	st.lifeReceipt = undefined;
	if (kind === SOURCE_PROACTIVE && msg.source?.origin === 'casual' && msg.id !== undefined) {
		st.casualRequestId = String(msg.id);
		st.casualReceipt = undefined;
		st.casualSuperseded = false;
	} else if (st.casualRequestId) {
		st.casualSuperseded = true;
	}
	st.proactive = kind === SOURCE_PROACTIVE;
}

function admitChat(gateway, sessionId, st, msg, kind, held) {
	const ch = String(msg.source.channelId ?? '');
	claimChannel(st, ch);
	const ownerMetric = (kind === SOURCE_QQ && ch === 'private:' + gateway.masterQq()) ? 'qq'
		: (kind === SOURCE_BILI && gateway.isMasterChannel(ch)) ? 'bili' : null;
	if (ownerMetric) st.metricChannel = st.metricChannel && st.metricChannel !== ownerMetric ? null : ownerMetric;
	else st.metricChannel = null;
	st.qqInput = kind === SOURCE_QQ;
	st.liveOwnerQq = st.qqInput && gateway.inbound?.claimOwner(sessionId, msg.id) === true;
	const window = gateway.inbound?.quick;
	st.shortInput = st.qqInput && window?.channelId === ch && window.payloadId && window.payloadId === msg.id
		? window : undefined;
	const imageNotice = msg.source.qqImageNotice;
	if (st.qqInput && msg.source.chatType === 'private' && ch === 'private:' + msg.source.userId &&
		[imageNotice?.failed, imageNotice?.retained].every(value => Number.isSafeInteger(value) && value >= 0)) {
		const total = st.qqImageNotice ??= { failed: 0, retained: 0 };
		total.failed += imageNotice.failed;
		total.retained += imageNotice.retained;
	}
	if (st.lastStepSource === 'subagent') {
		// 上一步是子代理汇报，保留汇报并提示本步只回应用户新消息
		if (resetDraft(st, true)) st.stepNotice = 'subagent-queued';
	} else {
		// Only a validated answer can be held. Always reset the working draft.
		const discarded = resetDraft(st);
		if (held) st.stepNotice = 'qq-answer-held';
		else if (discarded || st.stepNotice === 'qq-answer-held') st.stepNotice = 'draft-replaced';
	}
	st.lastStepSource = 'chat';
	if (msg.id !== undefined) st.messageIds.push(String(msg.id));
	st.replyTo = msg.source.replyTo ?? null;
	st.voiceIn = msg.source.voiceIn === true;
	st.askedVoice = msg.source.askedVoice === true;
	if (kind === SOURCE_DOUYIN) {
		const { inboxIds, convId, peerName } = msg.source;
		if (Array.isArray(inboxIds)) st.inboxIds = [...new Set([...(st.inboxIds ?? []), ...inboxIds])];
		if (convId) st.convId = String(convId);
		if (peerName) st.peerName = String(peerName);
	}
}

function admitCallback(gateway, sessionId, st, msg, kind) {
	const hit = gateway.matchSubagentCallback(sessionId, msg);
	if (!hit) return claimForeign(st);
	claimChannel(st, hit.route.channelId);
	if (hit.route.convId) st.convId = hit.route.convId;
	if (kind === 'subagent-settled') st.settledSubagent = hit;
	if (kind === 'agent-message' && st.lastStepSource === 'chat') {
		if (resetDraft(st)) st.stepNotice = 'draft-replaced';
	} else if (resetDraft(st, true)) {
		st.stepNotice = kind === 'subagent-settled' && st.lastStepSource === 'subagent'
			? 'subagent-settled-after-relay' : 'subagent-queued';
	}
	st.lastStepSource = 'subagent';
}

function admitCli(gateway, st, msg) {
	const channel = String(msg.source.channelId ?? '');
	if (!/^(private|bili):/.test(channel) || !gateway.isMasterChannel(channel)) return claimForeign(st);
	claimChannel(st, channel);
	if (st.lastStepSource === 'chat' && resetDraft(st)) st.stepNotice = 'draft-replaced';
	else if (st.lastStepSource === 'subagent' && resetDraft(st, true)) st.stepNotice = 'subagent-queued';
	st.lastStepSource = 'subagent';
}

export function admitReplyInput(gateway, sessionId, st, msg) {
	const binding = gateway.replies.admit(sessionId, msg);
	const kind = String(msg?.source?.kind ?? '');
	const video = kind === SOURCE_PROACTIVE && msg.source?.origin === 'video-analysis';
	const draw = kind === SOURCE_PROACTIVE && msg.source?.origin === 'character-draw';
	const cli = kind === SOURCE_CODEX_RESULT && Boolean(msg.source.channelId);
	if (binding || video || draw || cli) {
		st.replyBinding = binding;
		if (!(video && binding?.kind === 'video-reply' && msg.source.videoRequestId === msg.id) &&
			!(draw && binding?.kind === 'chat-reply' && binding.drawRequestId === msg.id && msg.source.drawRequestId === msg.id && st.draw) &&
			!(cli && binding?.kind === 'cli-reply' && msg.id === 'codex-' + msg.source.jobId)) st.foreignMixed = true;
	}
	// DSH also emits runtime-context and model-selection after a real message.
	// Those hints do not claim the reply or invalidate an existing draft.
	const local = kind === SOURCE_DESKTOP_PET || kind === SOURCE_ROOM_VOICE;
	const foreign = local || kind === 'user' || kind === 'schedule';
	const chat = OUR_SOURCES.has(kind);
	const callback = SUBAGENT_CALLBACK_SOURCES.has(kind);
	if (!chat && !callback && !foreign && kind !== SOURCE_CODEX_RESULT) return;
	const held = admitQqSupplement(gateway, sessionId, st, msg, kind);
	if (chat || foreign) noteProactive(st, msg, kind);
	if (foreign) {
		claimForeign(st);
		if (kind === 'schedule') gateway.queueScheduledQqReminder(sessionId, msg);
		if (local) {
			st.desktopPet = true;
			const metric = kind === SOURCE_ROOM_VOICE ? 'room' : 'desktop';
			st.metricChannel = st.metricChannel && st.metricChannel !== metric ? null : metric;
		}
		return;
	}
	const queued = st.priorReplies.length;
	if (chat) admitChat(gateway, sessionId, st, msg, kind, held);
	else if (callback) admitCallback(gateway, sessionId, st, msg, kind);
	else admitCli(gateway, st, msg);
	settleQqInput(st, msg.id, queued);
	if (st.fromUs && !st.foreignMixed && !st.replyBinding) {
		st.chatBinding ??= chatReplyBinding(gateway, sessionId, st);
		if (st.chatBinding) st.chatBinding.proactive = st.proactive === true;
	}
}
