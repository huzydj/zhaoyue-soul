import { replyNames } from './gateway-behavior.js';
import { clearSlowToolAcks } from './reply-turns.js';
import { boundSession, matchesOwnerQq } from './session-binding.js';
import { normSentText, stripVoiceControls, stripSelfName, stripModelTags } from './behavior.js';
import { SLOW_TOOLS, QUIET_PROGRESS_TOOLS } from './tool-catalog.js';
import { MAX_PROGRESS_PER_TURN, SILENT_RE } from './gateway-constants.js';

export function hasVisibleTool(extensions, calls) {
	return calls.some(({ name }) => !QUIET_PROGRESS_TOOLS.has(name) && !extensions?.toolProgress(name)?.quietProgress);
}

function progressTarget(gateway, sessionId, st) {
	if (!st.fromUs || gateway.stopped || gateway.replies.get(sessionId) !== st || st.desktopPet || st.foreignMixed || st.mixedInputs || st.recalled || st.lifePendingId ||
		st.replyBinding || st.proactive || st.shortInput?.recalled) return;
	const bound = boundSession(gateway, sessionId);
	const channel = st.channelId;
	if (!gateway.channel || !matchesOwnerQq(bound, channel, gateway.masterQq()) || !gateway.isMasterChannel(channel) ||
		!gateway.qqConfig().enabled || gateway.isPaused(channel, { cleanup: false })) return;
	if (bound.channel_id !== channel && (!st.qqInput || bound.status !== 'active' ||
		bound.session_id !== sessionId || !Number.isSafeInteger(bound.id))) return;
	if (st.chatBinding && !gateway.canDeliverBoundReply(st.chatBinding, channel)) return;
	return { id: bound.id, anchor: bound.channel_id, channelId: channel, title: bound.title };
}

export async function sendProgressMessage(gateway, sessionId, st, text) {
	if (st.shortInput && Date.now() < st.shortInput.until) return;
	if ((st.progressCount ?? 0) >= MAX_PROGRESS_PER_TURN || !text || SILENT_RE.test(text)) return;
	const bound = progressTarget(gateway, sessionId, st);
	if (!bound || !gateway.behavior().toolProgress) return;
	const { channelId } = bound;

	try {
		const tagged = stripModelTags(text).text;
		const plain = stripVoiceControls(stripSelfName(tagged, replyNames(gateway, channelId)));
		if (plain.length < 2 || SILENT_RE.test(plain) || isCodeOnly(plain)) return;
		const cleaned = plain.split(/\s*\n\s*/).filter(Boolean).slice(0, 2).join('\n')
			.slice(0, 180).replace(/[\uD800-\uDBFF]$/, '').trim();
		if (cleaned.length < 2) return;

		st.progressCount = (st.progressCount ?? 0) + 1;
		st.slowAckSent = true;
		clearSlowToolAcks(st);
		const send = Promise.resolve(gateway.channel.send(channelId, [{ type: 'text', data: { text: cleaned } }]));
		(st.progressSends ??= []).push({ channelId, norm: normSentText(cleaned), send });
		const id = await send;
		st.qqTiming?.mark('progress');
		gateway.history.rememberOwn(id, cleaned, channelId);
		gateway.note('progress', { channelId, title: bound.title, text: cleaned, reason: '执行工具前的过程说明' });
		gateway.history.noteSent({ channel_id: channelId }, [cleaned]);
	} catch (error) {
		gateway.log('warn', `[fish-soul] 过程说明发送失败：${String(error instanceof Error ? error.message : error)}`);
	}
}

export function startSlowToolAck(gateway, sessionId, st, { name, callId }) {
	if (st.slowAckSent || st.slowAckTimers?.has(callId)) return;
	const hint = gateway.extensions?.toolProgress(name);
	if (hint?.quietProgress || QUIET_PROGRESS_TOOLS.has(name) || !(hint?.slow || SLOW_TOOLS.has(name))) return;
	try {
		const bound = progressTarget(gateway, sessionId, st);
		if (!bound) return;
		const { channelId } = bound;
		const behavior = gateway.behavior();
		if (!behavior.slowToolAck) return;
		const timers = (st.slowAckTimers ??= new Map());
		const timer = setTimeout(async () => {
			timers.delete(callId);
			if (st.slowAckSent ||
				(st.shortInput && Date.now() < st.shortInput.until)) return;
			try {
				const live = progressTarget(gateway, sessionId, st);
				if (!live || live.id !== bound.id || live.anchor !== bound.anchor || live.channelId !== channelId ||
					gateway.extensions?.toolProgress(name) !== hint) return;
				const current = gateway.behavior();
				if (!current.slowToolAck) return;
				st.slowAckSent = true;
				clearSlowToolAcks(st);
				const text = current.slowToolAckText;
				const id = await gateway.channel.send(channelId, [{ type: 'text', data: { text } }]);
				st.qqTiming?.mark('progress');
				gateway.history.rememberOwn(id, text, channelId);
			} catch (error) {
				gateway.log('warn', `[fish-soul] 等候提示发送失败：${String(error instanceof Error ? error.message : error)}`);
			}
		}, behavior.slowToolAckMs);
		timers.set(callId, timer);
		timer.unref?.();
	} catch (error) {
		gateway.log('warn', `[fish-soul] 等候提示设置失败：${String(error instanceof Error ? error.message : error)}`);
	}
}

function isCodeOnly(text) {
	const prose = text.replace(/^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?^ {0,3}\1[ \t]*$/gm, '')
		.replace(/^`+[^`\n]+`+$/gm, '').trim();
	if (prose === '') return true;
	if (prose[0] === '{' || prose[0] === '[') {
		try { JSON.parse(prose); return true; } catch { /* 普通正文也可能以括号开头。 */ }
	}
	return false;
}
