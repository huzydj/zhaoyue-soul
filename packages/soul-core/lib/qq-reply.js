import { canRecordQqReceipt } from './chat-route.js';
import { boundSession } from './session-binding.js';
import { queueLifeDelivery } from './life-delivery.js';
import { canDeliverCasual } from './casual-delivery.js';
import { typingDelayMs } from './gateway-util.js';
import { classifySendError } from './outbox.js';
import { QqDelivery } from './qq-reply-delivery.js';
import { recordCasualSend } from './casual-proactive.js';
import { deliveryFor } from './delivery-state.js';
import { groupInboxFor } from './qq-group-inbox.js';
import { prepareQqParts, composeQqMessages } from './qq-reply-parts.js';

async function queueLifeReply(gateway, { st, row, signal, binding, canSend }, profile, { items, images }) {
	// Queue one physical message so one channel acknowledgement settles one pending item.
	const text = items.map((item) => item.text).filter(Boolean).join('\n\n');
	const segments = [...(text ? [{ type: 'text', data: { text } }] : []), ...images];
	if (!segments.length) return true;
	if (!await gateway.sleepAbortable(gateway.firstDelay(profile), signal) || !canSend()) {
		st.lifeReceipt = 'interrupted';
		return false;
	}
	st.lifeReceipt = queueLifeDelivery(gateway, st.lifePendingId, row.channel_id, segments, text || '[图片]', row.title, binding);
	return st.lifeReceipt === 'queued';
}

function recordHeld(st, part, visibleAgain) {
	if (!st.heldReceipt || !part.held?.length) return;
	for (const text of part.held) {
		if (!visibleAgain(text)) st.heldReceipt.parts.push({ text, voice: part.voiced });
	}
}

function recordCasual(gateway, st, receipt) {
	const meta = deliveryFor(gateway).receiptMeta(st.casualRequestId);
	if (!meta) return;
	recordCasualSend(gateway.db, st.casualRequestId, meta, receipt);
	st.casualReceipt = receipt;
}

async function transmit(gateway, turn, reply, messages) {
	const { sessionId, st, row, binding, signal, canSend, isCasual } = turn;
	const convId = String(st.convId ?? '');
	const sentParagraphs = [];
	const delivery = st.qqDelivery ?? new QqDelivery();
	let allOk = true, interrupted = false;
	let confirmedCasual = false, uncertainCasual = false;
	const firstCasualSend = receipt => {
		if (isCasual && !confirmedCasual) recordCasual(gateway, st, receipt);
	};
	for (const [i, part] of messages.entries()) {
		if (!delivery.queued && i > 0) {
			const delay = Math.min(6000, typingDelayMs(part.text ?? '', gateway.random) * reply.profile.delay);
			if (!await gateway.sleepAbortable(delay, signal)) { interrupted = true; break; }
		}
		if (!canSend()) { interrupted = true; break; }
		// Another turn can have queued a message while we were composing.
		const queued = delivery.queued > 0 || gateway.outbox.hasQueued(row.channel_id);
		if (isCasual && (queued || !canDeliverCasual(gateway, sessionId, st.casualRequestId, row.channel_id))) {
			interrupted = true;
			break;
		}
		const text = part.voiced ? '[语音] ' + part.text : part.text ?? '[图片]';
		delivery.attempt();
		const enqueue = error => {
			gateway.outbox.enqueue({ channelId: row.channel_id, title: row.title, segs: part.segs, text, error, convId, meta: binding });
			delivery.queued++;
		};
		if (queued || !gateway.channel) {
			enqueue(queued ? undefined : 'QQ 未连接');
			continue;
		}
		firstCasualSend('unknown');
		st.qqTiming?.mark('send');
		let id;
		try {
			if (st.draw) st.draw.attempted = true;
			id = await gateway.channel.send(row.channel_id, part.segs, convId);
		} catch (error) {
			const msg = String(error instanceof Error ? error.message : error);
			if (classifySendError(error) === 'retry') {
				firstCasualSend(signal.aborted ? 'interrupted' : 'failed');
				if (!canSend()) { interrupted = true; break; }
				if (isCasual) {
					allOk = false;
					gateway.log('warn', '[fish-soul] 白天随性冒泡未发出，稍后重评估');
					break;
				}
				enqueue(msg);
				gateway.log('warn', '[fish-soul] 发到 ' + (row.title || row.channel_id) + ' 没成功（' + msg + '），排队重发');
			} else {
				delivery.unknown++;
				allOk = false;
				gateway.log('error', '[fish-soul] 发送结果未知，不重发：' + msg);
				if (isCasual) { uncertainCasual = true; break; }
			}
			continue;
		}
		// Only a transport rejection is retryable. A receipt or journal error
		// after the actual send must never enqueue the same message again.
		if (!delivery.confirm(id)) {
			// Missing and duplicate IDs are neither confirmed nor retryable.
			allOk = false;
			if (isCasual) { uncertainCasual = true; break; }
			continue;
		}
		recordHeld(st, part, reply.visibleAgain);
		st.qqTiming?.mark('first');
		if (isCasual) {
			if (gateway.stopped) {
				uncertainCasual = true;
				allOk = false;
				break;
			}
			firstCasualSend('sent');
			confirmedCasual = true;
		}
		if (part.text !== undefined) sentParagraphs.push(part.text);
		if (turn.current()) {
			rememberQqSend(gateway, id, text, row.channel_id);
			gateway.quirks?.delivered?.(sessionId, part.text, st);
		}
	}
	if (isCasual) {
		st.casualReceipt = confirmedCasual ? 'sent' : uncertainCasual ? 'unknown' : interrupted ? 'interrupted' : 'failed';
	}
	return { delivery, interrupted, allOk, sentParagraphs };
}

export function rememberDrawCaption(gateway, binding, text) {
	if (!binding?.drawRequestId || !binding.drawImages?.length || !text) return;
	try { gateway.extensions?.toolForRole('draw')?.onDrawDelivered?.(binding.drawImages, text); }
	catch { gateway.log('warn', '[character-draw] QQ 已送达，未能记录相册配文。'); }
}

export function rememberQqSend(gateway, id, text, channelId) {
	try { gateway.history.rememberOwn(id, text, channelId); }
	catch { gateway.log('warn', '[fish-soul] QQ 消息已送达，更新引用缓存失败'); }
}

export function recordQqReply(gateway, row, paragraphs, proactive, drawRequestId) {
	gateway.soul.journalOut?.(row.channel_id, paragraphs.join('\n'), {
		proactive, ...(drawRequestId && { sourceId: drawRequestId })
	});
	gateway.slang?.observe(row.channel_id, '', paragraphs.join(' '), { self: true });
	gateway.history.noteSent(row, paragraphs);
}

function finish(gateway, turn, reply, messages, result) {
	const { sessionId, row, st, signal, current } = turn;
	const { interject, closing, memories, recallNote } = reply;
	const { delivery, interrupted, allOk, sentParagraphs } = result;
	const { receipts, confirmed: confirmedParts, queued: queuedCount, unknown: unknownCount } = delivery;
	const isGroup = row.channel_id.startsWith('group:');
	if (gateway.stopped) return false;
	if (isGroup && (!interrupted || sentParagraphs.length > 0)) {
		groupInboxFor(gateway).recordReply(row.channel_id, { interrupted, interject, closing }, gateway.qqConfig());
	}
	if (st.qqTiming) Object.assign(st.qqTiming.values, { confirmedParts, queuedParts: queuedCount, unknownParts: unknownCount });
	if (queuedCount) st.qqTiming?.mark('queuedOut');
	if (interrupted) st.qqTiming?.mark('interrupted');
	if (sentParagraphs.length > 0 && (current() || (st.qqDelivery && canRecordQqReceipt(gateway, turn.binding, row.channel_id))))
		recordQqReply(gateway, row, sentParagraphs, st.proactive === true, turn.binding?.drawRequestId);
	if (interrupted) {
		const active = current();
		// row is the transport target and may be projected from a hub binding.
		const bound = boundSession(gateway, sessionId);
		// No incoming ID still allows an explicit “继续”. A recall (null) never does.
		if (delivery.incomingId === undefined && active && signal.aborted && allOk && !queuedCount && reply.plainText &&
			bound?.id === row.id && row.channel_id === st.channelId) {
			gateway.inbound?.continuation?.record({
				sessionId, owner: gateway.masterQq(), row: bound, st, messages: messages.map(m => m.segs), receipts, interrupted
			});
		}
		const reason = active ? '对方插话，已确认 ' + confirmedParts + ' 条，停发剩余 ' +
			(messages.length - receipts.length) + ' 条' +
			(unknownCount ? '，另有 ' + unknownCount + ' 条结果未知' : '') : '原会话已暂停或绑定已变更';
		gateway.note('interrupted', { channelId: row.channel_id, title: row.title, text: sentParagraphs.join(' / ') || '[未发出]', reason });
		return active && allOk;
	}
	const reason = unknownCount ? `${unknownCount} 条投递结果未知，请先核实，不再重发` :
		!allOk ? '有消息没发出去' : queuedCount > 0 ? `${queuedCount} 条暂时没发出去，排队重发中` : interject ? '插了一句' : '';
	const text = messages.filter(part => part.text).map(part => (part.voiced ? '🔊' : '') + part.text).join(' / ');
	gateway.note(unknownCount ? 'unconfirmed' : allOk && queuedCount === 0 ? 'sent' : 'failed', {
		channelId: row.channel_id, title: row.title, text: text || '[图片]', reason, memories, ...recallNote
	});
	return allOk;
}

export async function sendQqReply(gateway, turn, reply) {
	const { st, row, signal, isCasual, canSend } = turn;
	if (st.draw) {
		// Keep the caption and all originals in one physical QQ message.
		// Only the transport result can confirm it, never the model's text.
		if (!canSend() || !reply.caption) return false;
		if (st.draw.review) {
			const { decision, review } = st.draw;
			if (!decision || decision.redo) return false;
			const { images, albumImages } = await review.release(decision, turn.binding.drawRequestId, canSend);
			if (!canSend()) return false;
			st.draw.images = images;
			turn.binding.drawImages = albumImages;
		}
		const segs = [{ type: 'text', data: { text: reply.caption } },
			...st.draw.images.map(bytes => ({ type: 'image', data: { file: 'base64://' + bytes.toString('base64') } }))];
		const messages = [{ text: reply.caption, segs }];
		const result = await transmit(gateway, turn, reply, messages);
		const { confirmed, queued, unknown } = result.delivery;
		st.draw.receipt = confirmed ? 'sent' : queued ? 'queued' : unknown ? 'unknown' : 'failed';
		if (confirmed && turn.current()) rememberDrawCaption(gateway, turn.binding, reply.caption);
		return finish(gateway, turn, reply, messages, result);
	}
	const parts = await prepareQqParts(gateway, turn, reply);
	if (!canSend()) return false;
	st.qqDelivery?.stage(parts.items);
	if (st.lifePendingId) return queueLifeReply(gateway, turn, reply.profile, parts);
	const messages = await composeQqMessages(gateway, turn, reply.profile, parts);
	if (!canSend()) return false;
	if (!messages.length && reply.requestedOnlyStickers && row.channel_id.startsWith('private:') && !st.proactive && !isCasual) {
		// No image made it to the transport. Put the notice through the same delivery path.
		const text = '这张贴图没能发出来。';
		gateway.log('warn', '[fish-soul] QQ 私聊纯贴图没有可发送的图片，改发文字提示');
		messages.push({ segs: [{ type: 'text', data: { text } }], text, voiced: false,
			origin: st.qqDraft?.seq, substituted: true });
	}
	if (!messages.length) {
		if (isCasual) st.casualReceipt = 'silent';
		return true;
	}
	st.qqDelivery?.stage(messages);
	if (!await gateway.sleepAbortable(gateway.firstDelay(reply.profile), signal)) {
		if (isCasual) st.casualReceipt = 'interrupted';
		st.qqTiming?.mark('interrupted');
		gateway.note('interrupted', { channelId: row.channel_id, title: row.title, reason: '首条发出前已停止投递' });
		return turn.current();
	}
	const result = await transmit(gateway, turn, reply, messages);
	return finish(gateway, turn, reply, messages, result);
}
