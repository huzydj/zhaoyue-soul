import { deliveryFor } from './delivery-state.js';
import { checkRoutineDue, settleRoutinePush, validateRoutinePush } from './routine-engine.js';
import { ownerActivity, shareHours } from './owner-social.js';

const BUFFER = 15 * 60_000;
const DAY = 24 * 3600_000;

function localBlock(gw, channelId, now) {
	const cfg = gw.getConfig(), p = cfg.proactive ?? {};
	if (!gw.masterQq() || channelId !== 'private:' + gw.masterQq() || gw.stopped ||
		!gw.qqConfig().enabled || !gw.channel?.connected || gw.isPaused(channelId) || p.enabled === false ||
		!shareHours(p, now) || (p.targets?.masterPrivateChannelId && p.targets.masterPrivateChannelId !== channelId)) return true;
	if (now - ownerActivity(gw.db) < BUFFER || gw.inbound?.busy(channelId) || deliveryFor(gw).isSending(channelId) ||
		gw.replies.busy(channelId)) return true;
	const recentReminder = gw.db.prepare(`SELECT 1 FROM outbox WHERE channel_id=? AND json_extract(meta_json,'$.kind')='qq-reminder'
		AND (status IN ('queued','sending') OR created_at > ?) LIMIT 1`).get(channelId, now - BUFFER);
	const recentShare = gw.db.prepare(`SELECT 1 FROM pending WHERE origin='share' AND owner_id=? AND
		(status IN ('drafting','queued') OR (status IN ('done','unknown') AND receipt_real_at > ?)) LIMIT 1`)
		.get(p.targets?.masterCanonicalId ?? 'user:master', now - DAY);
	return Boolean(recentReminder || recentShare);
}

async function clearOfSchedules(gw, schedule, sessionId) {
	if (!sessionId || !schedule?.list) return false;
	try {
		const tasks = await schedule.list({ sessionId }), now = Date.now();
		return Array.isArray(tasks) && !tasks.some(task => task.prompt?.startsWith('【QQ提醒】') &&
			(!Number.isFinite(Date.parse(task.scheduledAt)) || Date.parse(task.scheduledAt) <= now + BUFFER)) &&
			gw.ownerAnchorSession({ remember: false })?.session_id === sessionId;
	} catch { return false; }
}

export async function pollRoutineDelivery(gw, schedule) {
	const cfg = gw.getConfig().routines;
	if (!cfg || cfg.mode === 'off' || !cfg.workdayWakeup?.allowIndependentPush || !cfg.workdayWakeup.pushAt) return;
	const channelId = 'private:' + gw.masterQq(), sessionId = gw.ownerAnchorSession({ remember: false })?.session_id;
	if (localBlock(gw, channelId, Date.now()) || !await clearOfSchedules(gw, schedule, sessionId)) return;
	gw.db.exec('BEGIN IMMEDIATE');
	try {
		const now = Date.now();
		const pick = checkRoutineDue(gw.db, gw.getConfig().routines, { now, deliveryAllowed: !localBlock(gw, channelId, now) });
		if (pick) {
			const text = '早。你约我这会儿叫你一声，起来了咱们再聊。';
			gw.outbox.enqueue({ channelId, text, title: '工作日起床', segs: [{ type: 'text', data: { text } }],
				meta: { kind: 'routine', sessionId, occKey: pick.occKey, claimId: pick.claimId } });
		}
		gw.db.exec('COMMIT');
	} catch (error) { gw.db.exec('ROLLBACK'); throw error; }
}

export async function validateRoutineDelivery(gw, item, schedule) {
	const { sessionId, occKey, claimId } = item.meta;
	if (!await clearOfSchedules(gw, schedule, sessionId)) return '已约好的日程优先或绑定有变';
	const now = Date.now();
	if (localBlock(gw, item.channel_id, now) || !validateRoutinePush(gw.db, gw.getConfig().routines, occKey, claimId, now))
		return '日常窗口、聊天或投递状态已变';
	return '';
}

export function recordRoutineReceipt(db, meta, status) {
	const outcome = status === 'sent' ? 'sent' : status === 'unknown' ? 'unknown' : 'cancelled';
	settleRoutinePush(db, meta.occKey, meta.claimId, outcome, Date.now());
}
