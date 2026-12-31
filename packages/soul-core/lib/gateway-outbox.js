import { Outbox } from './outbox.js';
import { recordQqReply, rememberDrawCaption, rememberQqSend } from './qq-reply.js';
import { validateScheduledQqDelivery } from './scheduled-delivery.js';
import { validateLifeDelivery } from './life-delivery.js';
import { recordRoutineReceipt, validateRoutineDelivery } from './routine-delivery.js';
import { finishPending } from './owner-social.js';
import { service } from './gateway-util.js';

function validateDelivery(gateway, item) {
	switch (item.meta?.kind) {
		case 'chat-reply':
		case 'video-reply':
		case 'cli-reply':
			return gateway.canDeliverBoundReply(item.meta, item.channel_id) ? '' : '原会话已暂停或绑定已变更';
		case 'routine':
			return validateRoutineDelivery(gateway, item, service(gateway.ctx, 'schedule'));
		case 'life':
			return validateLifeDelivery(gateway, item);
		case 'qq-reminder':
		case undefined: // A legacy reminder may be linked by its original outbox receipt.
			return validateScheduledQqDelivery(gateway, item);
		default:
			return '无法确认发送来源，请核实后重新发送';
	}
}

// Keep transport retry policy in Outbox. Only this adapter knows about
// gateway receipts, the live session and the different delivery sources.
export function createGatewayOutbox(gateway) {
	const { db } = gateway;
	return new Outbox({
		db, getChannel: () => gateway.channel, log: gateway.log,
		windowMs: () => (Number(gateway.qqConfig().replyWindowMinutes) || 10) * 60_000,
		validate: item => validateDelivery(gateway, item),
		onReceipt: (meta, status) => {
			if (meta?.kind === 'routine') recordRoutineReceipt(db, meta, status);
			if (meta?.kind === 'life') finishPending(db, meta.pendingId, status === 'gave_up' ? 'failed' : status,
				gateway.clock.getRoleDateParts().dateStr, gateway.clock.now(), Date.now());
		},
		onSent: (id, item) => {
			const kind = item.meta?.kind;
			const reply = ['chat-reply', 'video-reply', 'cli-reply'].includes(kind);
			// The platform may finish an old send after a session handoff.
			// Keep the transport receipt, never project it onto a new owner.
			if (gateway.stopped || (reply && !gateway.canDeliverBoundReply(item.meta, item.channel_id))) return;
			rememberQqSend(gateway, id, item.text, item.channel_id);
			if (reply) {
				rememberDrawCaption(gateway, item.meta, item.text);
				const voice = item.segs.some(s => s.type === 'record');
				const text = voice ? item.text.replace(/^\[语音\] /, '') : item.text;
				if (text && (text !== '[图片]' || item.segs.some(s => s.type === 'text'))) {
					gateway.quirks?.delivered?.(item.meta.sessionId, text);
					recordQqReply(gateway, item, [text], kind === 'video-reply' || item.meta.proactive === true, item.meta.drawRequestId);
				}
			} else {
				if (['life', 'routine'].includes(kind)) gateway.soul.journalOut?.(item.channel_id, item.text, { proactive: true });
				if (item.text && item.text !== '[图片]') gateway.history.noteSent(item, [item.text]);
			}
			gateway.note('sent', { channelId: item.channel_id, title: item.title, text: item.text || '[图片]', reason: `重发成功（第 ${item.attempts + 1} 次）` });
		},
		onGiveUp: (item, reason, status) => {
			gateway.note(status === 'unknown' ? 'unconfirmed' : 'failed', {
				channelId: item.channel_id, title: item.title, text: item.text || '[图片]', reason
			});
			gateway.log('warn', `[fish-soul] 放弃重发到 ${item.title || item.channel_id}：${reason}`);
		}
	});
}
