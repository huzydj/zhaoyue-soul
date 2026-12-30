/** Relay eligible owner voice paragraphs to QQ while keeping all text on its original DM. */
import { voiceScript } from './voice.js';
import { splitVoiceBlocks, stripVoiceControls, capParagraphs } from './behavior.js';
import { MAX_PARAGRAPHS } from './gateway-constants.js';
import { splitChannelId } from './gateway-util.js';
import { classifySendError, confirmedMessageId } from './outbox.js';

export function voiceRelayTarget(gateway, channelId) {
	const [kind, id] = splitChannelId(channelId);
	if (kind !== 'bili' || !id || id !== gateway.biliConfig().masterUid || gateway.isPaused(channelId)) return '';
	const qq = gateway.masterQq();
	if (!qq || !gateway.voice?.readyFor('tts') || gateway.voice.getConfig().speak === 'never' ||
		!gateway.qqConfig().enabled || !gateway.channel?.connected) return '';
	const target = 'private:' + qq;
	return gateway.isPaused(target) ? '' : target;
}

export function voiceFailReason(gateway, text) {
	const voice = gateway.voice;
	if (!voice) return '没开语音';
	if (!voice.readyFor('tts')) return '「说」那组没配好';
	const { maxChars } = voice.getConfig();
	if ([...String(text ?? '')].length > maxChars) return `超过 ${maxChars} 字`;
	return voice.lastError || '合成失败';
}

function voiceItems(input) {
	const items = Array.isArray(input) ? input : splitVoiceBlocks(String(input ?? '')).flatMap(block => {
		if (block.kind === 'voice') {
			const script = block.raw.replace(/^\s*\[语音\]\s*/, '').trim();
			const text = stripVoiceControls(voiceScript(script).text);
			return text ? [{ kind: 'voice', script, text }] : [];
		}
		return block.raw.split(/\n{2,}/).map(s => s.trim()).filter(Boolean).map(text => ({ kind: 'text', text }));
	});
	// Keep merged items on single newlines so paragraph splitting cannot undo the cap.
	return capParagraphs(items, MAX_PARAGRAPHS, {
		degradeVoice: item => item.text ?? stripVoiceControls(item.script ?? ''), joiner: '\n'
	});
}

function recordVoice(gateway, id, target, said, where) {
	// A journal failure must never cause a second delivery as plain text.
	try {
		gateway.history.rememberOwn(id, '[语音] ' + said, target);
		gateway.note('sent', { channelId: target, title: 'QQ·主人', text: '🔊' + said, reason: where + '里要的语音，发到 QQ 私聊' });
		gateway.soul.journalOut?.(target, '[语音] ' + said);
	} catch (error) {
		gateway.log('warn', '[fish-soul] QQ 语音已发，记录失败：' + String(error?.message ?? error));
	}
}

export async function relayDmVoice(gateway, row, input, { voiceIn = false, askedVoice = false, signal, canSend, origin, onVoiceSent, onUnconfirmed } = {}) {
	const active = () => !signal?.aborted && !gateway.stopped && !gateway.isPaused?.(row.channel_id) && (!canSend || canSend());
	if (!active()) return '';
	const items = voiceItems(input);
	const single = item => String(item.text ?? '').replace(/\n{2,}/g, '\n');
	if (!items.some(item => item.kind === 'voice')) return items.map(single).filter(Boolean).join('\n\n');
	const channelId = row.channel_id;
	const where = channelId.startsWith('bili:') ? 'B站' : '抖音';
	const { voice, channel } = gateway;
	const target = gateway.voiceRelayTarget(channelId);
	const policyOk = () => {
		const mode = voice?.getConfig?.()?.speak ?? 'mirror';
		return mode === 'sometimes' || (mode === 'mirror' && (voiceIn === true || askedVoice === true));
	};
	const current = () => active() && channel === gateway.channel &&
		voice === gateway.voice && target === gateway.voiceRelayTarget(channelId) && policyOk();
	const keep = [];
	const fallback = (text, reason) => {
		gateway.note('filtered', { channelId, title: row.title, text, reason });
		keep.push(text);
	};
	for (const item of items) {
		if (!active()) return '';
		if (item.kind !== 'voice') {
			const text = single(item).trim();
			if (text) keep.push(text);
			continue;
		}
		const script = item.script ?? '';
		const said = item.text || stripVoiceControls(voiceScript(script).text);
		if (!said) continue;
		if (!target || !policyOk()) {
			fallback(said, !target ? where + '私信发不了语音，改成打字' : '语音没发成（本轮未触发语音回应条件），改成打字');
			continue;
		}
		if (!current()) {
			fallback(said, 'QQ 语音目标已变更，改成打字');
			continue;
		}
		const bytes = await voice.synthesize(script, { expressive: true, signal });
		if (!active()) return '';
		if (!policyOk()) continue;
		if (!current()) {
			fallback(said, 'QQ 语音目标已变更，改成打字');
			continue;
		}
		if (!bytes) {
			fallback(said, `语音没发成（${voiceFailReason(gateway, said)}），改成打字`);
			continue;
		}
		let id;
		try {
			id = await channel.send(target, [{ type: 'record', data: { file: 'base64://' + bytes.toString('base64') } }]);
		} catch (error) {
			gateway.log('error', '[fish-soul] 语音发到 QQ 失败：' + String(error?.message ?? error));
			if (!active()) return '';
			if (classifySendError(error) === 'retry') {
				fallback(said, '语音发到 QQ 失败，改成打字');
				continue;
			}
		}
		if (!confirmedMessageId(id)) {
			onUnconfirmed?.();
			gateway.note('unconfirmed', { channelId: target, title: 'QQ·主人', reason: '语音投递结果未知，请先核对' });
			continue;
		}
		onVoiceSent?.(said);
		if (active()) gateway.quirks?.delivered?.(row.session_id, said, origin);
		recordVoice(gateway, id, target, said, where);
	}
	return active() ? keep.join('\n\n') : '';
}
