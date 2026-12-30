import { qqChatInScope } from './channel-settings.js';
import { splitChannelId } from './gateway-util.js';
import { deliveryFor } from './delivery-state.js';
import { shareBlockReason } from './owner-social.js';

// Inbound group permissions and proactive targets are separate settings.
export function proactiveTargetAllowed(gateway, channelId) {
	const cfg = gateway.getConfig().proactive ?? {};
	if (gateway.stopped || cfg.enabled === false) return false;
	const [kind, id] = splitChannelId(channelId);
	if (!id) return false;
	if (kind === 'bili') {
		const bili = gateway.biliConfig();
		return bili.enabled && bili.proactive && bili.masterUid === id;
	}
	const qq = gateway.qqConfig();
	if (!qq.enabled || !qqChatInScope(qq, gateway.masterQq?.(), channelId)) return false;
	if (kind === 'private') return gateway.masterQq() === id &&
		(!cfg.targets?.masterPrivateChannelId || cfg.targets.masterPrivateChannelId === channelId);
	return kind === 'group' && cfg.targets?.selfGroupChannelIds?.includes(channelId) === true;
}

export function validateLifeDelivery(gateway, item) {
	if (item.meta?.kind !== 'life') return '';
	const row = gateway.db.prepare('SELECT * FROM pending WHERE id=?').get(item.meta.pendingId);
	if (!row || row.channel_id !== item.channel_id || row.status !== 'queued') return '待办已变';
	if (item.meta.binding && !gateway.canDeliverBoundReply(item.meta.binding, row.channel_id)) return '原会话已变更';
	return lifeBlockReason(gateway, row);
}

function lifeBlockReason(gateway, row) {
	if (gateway.stopped || !gateway.qqConfig().enabled || gateway.isPaused(row.channel_id)) return '聊天已关闭或暂停';
	const config = gateway.getConfig();
	if (/^(private|bili):/.test(row.channel_id) && row.owner_id !== (config.proactive?.targets?.masterCanonicalId ?? 'user:master'))
		return '待办归属与当前主人不符';
	if (!proactiveTargetAllowed(gateway, row.channel_id)) return '主动消息目标已关闭或变更';
	if (row.origin === 'share') {
		const busy = gateway.inbound?.busy(row.channel_id) || deliveryFor(gateway).isSending(row.channel_id) ||
			gateway.replies.busy(row.channel_id);
		if (busy) return '主人聊天仍在进行';
		const reminder = gateway.db.prepare(`SELECT 1 FROM outbox WHERE channel_id=? AND json_extract(meta_json, '$.kind')='qq-reminder'
			AND (status IN ('queued','sending') OR (status='sent' AND created_at>?)) LIMIT 1`).get(row.channel_id, Date.now() - 15 * 60_000);
		if (reminder) return '先留给约好的提醒';
		return shareBlockReason(gateway.db, row, config);
	}
	return '';
}

export function queueLifeDelivery(gateway, pendingId, channelId, segs, text, title = '', binding) {
	gateway.db.exec('BEGIN IMMEDIATE');
	try {
		const row = gateway.db.prepare("SELECT * FROM pending WHERE id=? AND status='drafting'").get(pendingId);
		if (!row || row.channel_id !== channelId || lifeBlockReason(gateway, row) ||
			(binding && !gateway.canDeliverBoundReply(binding, channelId))) {
			gateway.db.exec('COMMIT');
			return 'interrupted';
		}
		gateway.outbox.enqueue({ channelId, title, segs, text, meta: { kind: 'life', pendingId, binding } });
		gateway.db.prepare("UPDATE pending SET status='queued' WHERE id=?").run(pendingId);
		gateway.db.exec('COMMIT');
		return 'queued';
	} catch (error) {
		gateway.db.exec('ROLLBACK');
		throw error;
	}
}
