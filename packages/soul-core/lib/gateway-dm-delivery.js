/** Private delivery to Bilibili and Douyin. Keep actions separate from confirmed receipts. */
import { biliChatInScope } from './channel-settings.js';
import { stripVoiceControls } from '@zhaoyue-soul/shared/voice-text';
import { MAX_PARAGRAPHS } from './gateway-constants.js';
import { conversationIdentity, parseSingleConversation } from '@zhaoyue-soul/shared/douyin';

function paragraphs(text) {
	return String(text ?? '').split(/\n{2,}/).map(x => x.trim()).filter(Boolean);
}

function biliParagraphs(text) {
	const parts = paragraphs(text).map(p => p.slice(0, 500));
	if (parts.length > MAX_PARAGRAPHS) {
		const tail = parts.splice(MAX_PARAGRAPHS - 1);
		parts.push(tail.join('\n').slice(0, 500));
	}
	return parts;
}

function douyinParts(text, images) {
	const parts = paragraphs(text).map(line => {
		const emoji = /^\[([^\]\n]{1,12})\]$/.exec(line);
		return emoji ? { type: 'emoji', name: emoji[1] } : { type: 'text', text: line };
	});
	for (const img of images.slice(0, 2)) {
		const path = String(img?.data?.file ?? img?.path ?? '');
		if (path) parts.push({ type: 'image', path });
	}
	return parts;
}

export async function sendBili(outbox, row, text, images = [], { onParagraphSent, signal, canSend, progress } = {}) {
	const bili = outbox.client();
	if (!bili) return false;
	const mid = row.channel_id.slice('bili:'.length);
	const active = () => {
		const cfg = outbox.settings();
		return !signal?.aborted && outbox.client() === bili && cfg.enabled && biliChatInScope(cfg, mid) &&
			!outbox.isPaused(row.channel_id) && (!canSend || canSend());
	};
	// Bilibili also invokes this after queueing, signing and uploading.
	const checkDelivery = () => {
		signal?.throwIfAborted();
		if (!active()) throw new Error('原会话已暂停或绑定已变更');
	};
	let allOk = true;
	const fail = error => {
		allOk = false;
		if (!signal?.aborted) outbox.log('error', `[fish-soul] 发到 ${row.title || row.channel_id} 失败：${String(error?.message ?? error)}`);
	};
	const parts = biliParagraphs(text);
	if (progress) progress.texts = parts;
	for (const [index, part] of parts.entries()) {
		if (!active()) return false;
		// Treat an opaque sender as in flight. Only the adapter knows when a
		// paragraph is still cancellable inside the local rate-limit queue.
		const onWaiting = progress && (waiting => { progress.attempted = waiting ? index : index + 1; });
		if (progress) progress.attempted = index + 1;
		try { await bili.send(mid, part, signal, checkDelivery, onWaiting); }
		catch (error) { fail(error); continue; }
		if (progress) progress.confirmed++;
		// A successful part is already visible even if a later part is cancelled.
		try { onParagraphSent?.(part); }
		catch (error) { outbox.log('warn', '[fish-soul] B站私信已发，记录失败：' + String(error?.message ?? error)); }
	}
	for (const image of images) {
		if (!active()) return false;
		try { await bili.sendImage(mid, image, signal, checkDelivery); }
		catch (error) { fail(error); }
	}
	return allOk;
}

const failed = error => ({ ok: false, delivered: false, parts: [], error });

/** A display name can locate a row, only its conversation ID and peer can authorize delivery. */
export async function sendDouyin(outbox, row, text, images = [], convId = '', peerName = '', signal, canSend) {
	const douyin = outbox.client();
	if (!douyin?.send) return failed('抖音通道没接上');
	const target = String(convId ?? '').trim();
	const pair = parseSingleConversation(target);
	if (!pair) return failed('没有确认过这个抖音会话的身份（缺会话 ID），不发，以免发错人');
	const channel = row.channel_id;
	const name = String(peerName || row.peerName || channel.replace(/^douyin:/, '')).trim();
	if (!name) return failed('不知道要发给哪个会话');
	const parts = douyinParts(text, images);
	if (!parts.length) return failed('没有可发的内容');

	const active = () => !signal?.aborted && outbox.client() === douyin &&
		outbox.settings().enabled && !outbox.isPaused(channel) &&
		(douyin.selfUids ? conversationIdentity(target, douyin.selfUids()) === channel
			: channel === 'douyin:' + pair.a || channel === 'douyin:' + pair.b) &&
		(!canSend || canSend());
	if (!active()) return failed('抖音会话身份、暂停状态或本轮授权未通过复核');
	const result = await douyin.send(name, parts, target, signal, active);
	return {
		ok: result?.ok === true, delivered: result?.delivered === true, parts: result?.parts ?? [],
		error: result?.ok === true ? '' : (result?.error || '发送失败')
	};
}

function afterRelay(outbox, channelId, text, platform) {
	try {
		outbox.record(channelId, text);
		outbox.note('relay', { channelId, text, reason: '主人让去' + (platform === 'bili' ? 'B站' : '抖音') + '发的' });
	} catch (error) {
		outbox.log('warn', '[fish-soul] 已转达，记录失败：' + String(error?.message ?? error));
	}
}

// Unlike replies, cross-platform relays have no inbound receipt for the
// destination. Pin its owner and recheck the originating turn at send time.
export async function relayTo(outbox, platform, text, authorized = () => true) {
	const said = stripVoiceControls(text);
	const failure = reason => ({ ok: false, delivered: false, platform, reason });
	if (!said) return failure('内容是空的');
	try {
		if (platform === 'bili') {
			const { enabled, masterUid } = outbox.settings();
			if (!enabled) return failure('B站那边没开');
			if (!outbox.client()?.connected) return failure('B站没连上');
			if (!masterUid) return failure('没填主人的 B站 UID（设置页「平台」→ B站）');
			const channelId = 'bili:' + masterUid;
			const canSend = () => outbox.client()?.connected && outbox.settings().masterUid === masterUid && authorized();
			if (outbox.isPaused(channelId) || !canSend()) return failure('已暂停或本轮授权失效');
			const confirmed = [];
			const ok = await sendBili(outbox, { channel_id: channelId, title: 'B站·' + masterUid }, said, [], {
				canSend, onParagraphSent: part => confirmed.push(part)
			});
			if (confirmed.length) afterRelay(outbox, channelId, confirmed.join('\n\n'), platform);
			return { ok, delivered: !!confirmed.length, platform, reason: ok ? '' : confirmed.length ? '已有部分送达，请先核对' : '发送时报错了，看日志' };
		}
		if (platform === 'douyin') {
			const { enabled, masterName, masterUid } = outbox.settings();
			if (!enabled) return failure('抖音那边没开');
			const douyin = outbox.client();
			if (!douyin?.connected) return failure('抖音没连上');
			if (!masterName) return failure('没填主人抖音的会话名（设置页「平台」→ 抖音）');
			const convId = String(await outbox.ownerConversation() ?? '').trim();
			if (!convId) return failure('还认不出你抖音那个会话（先在抖音里给我发一条消息，我就能把会话身份记下来）');
			const channelId = conversationIdentity(convId, douyin.selfUids?.() ?? []);
			if (!channelId || channelId !== masterUid) return failure('抖音会话身份未通过复核');
			const canSend = () => {
				const cfg = outbox.settings();
				return outbox.client() === douyin && douyin.connected && cfg.masterUid === channelId &&
					cfg.masterName === masterName && authorized();
			};
			const row = { channel_id: channelId, title: '抖音·' + masterName };
			const result = await sendDouyin(outbox, row, said, [], convId, masterName, undefined, canSend);
			if (result.ok) afterRelay(outbox, channelId, said, platform);
			return { ok: result.ok, delivered: result.delivered, platform, reason: result.error };
		}
		return failure('只支持 douyin / bili');
	} catch (error) {
		const msg = String(error instanceof Error ? error.message : error);
		outbox.log('error', '[fish-soul] 转达消息失败：' + msg);
		return failure(msg.slice(0, 80));
	}
}
