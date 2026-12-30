import { zonedTime } from './civil-time.js';
import { CHARACTER_ID } from './storage/instance.js';
import { getKv, setKv } from './storage/kv.js';
import { routinePushBlocksShare } from './routine-engine.js';

export const SHARE_LIFETIME = 4 * 3600_000;
const DAY = 24 * 3600_000;
const PAUSE = 'owner.social.topic-pause';
const ACTIVITY = 'proactive.idleStreak';

export function recentConfirmedShare(db, channelId, now = Date.now()) {
	return db.prepare(`
		SELECT p.receipt_real_at, p.reason, p.share_url
		FROM pending AS p
		WHERE p.character_id = '${CHARACTER_ID}' AND p.channel_id = ?
		  AND p.origin = 'share' AND p.status = 'done'
		  AND p.share_url IS NOT NULL AND TRIM(p.share_url) <> ''
		  AND p.receipt_real_at BETWEEN ? AND ?
		  AND NOT EXISTS (
			SELECT 1 FROM outbox AS o
			WHERE o.status <> 'sent'
			  AND json_extract(o.meta_json, '$.kind') = 'life'
			  AND json_extract(o.meta_json, '$.pendingId') = p.id
		  )
		ORDER BY p.receipt_real_at DESC, p.id DESC LIMIT 1
	`).get(channelId, now - DAY, now);
}

export function ownerActivity(db) {
	return Number(getKv(db, ACTIVITY, {})?.lastReplyAt ?? 0);
}

// The source is the local browser receipt. Never forward a URL or body invented by a draft.
export function observedVideo(db, url) {
	const bili = /^https:\/\/www\.bilibili\.com\/video\/(BV[A-Za-z0-9]{10})\/?$/.exec(String(url));
	const douyin = /^https:\/\/www\.douyin\.com\/video\/(\d{10,23})\/?$/.exec(String(url));
	if (!bili && !douyin) return null;
	const row = bili
		? db.prepare('SELECT title, impression, seen_real_at FROM bili_seen WHERE bvid = ? AND skipped = 0').get(bili[1])
		: db.prepare('SELECT title, impression, seen_real_at FROM douyin_seen WHERE aweme_id = ? AND skipped = 0').get(douyin[1]);
	const body = row?.impression?.trim() ?? '';
	if (!body || /https?:\/\/|\[CQ:|[\u0000-\u0008]/i.test(body)) return null;
	return { ...row, url: String(url).replace(/\/$/, ''), body: body.slice(0, 180) };
}

function significantTerms(text) {
	return String(text).toLowerCase().match(/[a-z0-9_]{2,}|[\u3400-\u9fff]{2,}/g) ?? [];
}

export function sharesTopic(a, b) {
	const haystack = String(b).toLowerCase();
	return significantTerms(a).some(term => {
		if (haystack.includes(term)) return true;
		if (!/^[\u3400-\u9fff]{3,}$/.test(term)) return false;
		for (let i = 0; i + 3 <= term.length; i++) {
			if (haystack.includes(term.slice(i, i + 3))) return true;
		}
		return false;
	});
}

const BILI_MENTION = /b站|哔哩|bilibili/i;
const DOUYIN_MENTION = /抖音/;
const VIDEO_MENTION = /视频|短片/;

export function asksBrowseHistory(input) {
	const text = String(input ?? '');
	const asks = /什么|啥|哪些|哪[几个条部]|有没有|有没|吗|没[？?]|讲讲|说说|告诉我|给我看看|列一下/.test(text);
	if (asks && (VIDEO_MENTION.test(text) || BILI_MENTION.test(text) || DOUYIN_MENTION.test(text))) {
		return /刷|看(?:到|过|了|的|些|什么|啥)|有没有看|有没看/.test(text);
	}
	// 没有说「视频」时，要求是回顾刷到的内容，避免把「刷了什么题」当作浏览记录。
	return /(?:刷到|(?:你|最近|刚才|今天|昨天|前天|\d[日号]).{0,10}刷(?:到|过|了)?)(?:了|的|些|点|都)*\s*(?:什么|啥|哪些)(?:了|呀|啊|吧|呢|嘛|啦)*(?=[，。！？、,.!?\s]|$)/.test(text);
}

/** On the owner's QQ surface, expose the recent feed when they ask about it or want video suggestions. */
export function wantsBrowseHistory(qqInput, platform) {
	if (qqInput === undefined) return true; // Other surfaces retain their own feed policy.
	const text = String(qqInput);
	const bili = BILI_MENTION.test(text);
	const douyin = DOUYIN_MENTION.test(text);
	if ((bili || douyin) && !(platform === 'bili' ? bili : douyin)) return false;
	return asksBrowseHistory(text) ||
		(/推荐|安利|分享|给我看看/.test(text) && (VIDEO_MENTION.test(text) || bili || douyin));
}

export function noteTopicPreference(db, text, channelId, now = Date.now()) {
	const message = String(text ?? '').trim();
	const policy = getKv(db, PAUSE, { terms: [], until: 0 });
	if (/^(?:可以|继续|恢复)(?:给我)?(?:主动)?(?:分享|找我|冒泡|发消息|联系我)[啦了吧。！!]*$/.test(message)) {
		setKv(db, PAUSE, { terms: [], until: 0 });
		return;
	}
	if (/^(?:今天|今日|今晚|今天剩下的时间)?(?:先)?(?:别|不要|不用)(?:再)?(?:主动)?(?:找我|冒泡|发消息|敲我|联系我)(?:了|啦|吧|哦|啊)?[。！!]*$/.test(message)) {
		return;
	}
	const reopen = /^(?:继续聊|可以(?:再)?(?:提|聊)|我想(?:聊|说)(?:一下)?|回到)(.{2,36})/.exec(message);
	if (reopen) {
		policy.terms = (policy.terms ?? []).filter(t => !sharesTopic(t, reopen[1]));
		if (policy.terms.length === 0) policy.until = 0;
		setKv(db, PAUSE, policy);
		return;
	}
	const match = /(?:别|不要)(?:再|主动)?(?:问|提|聊|说|发)(?:我)?(?:关于)?([^，。！？!?\n]{0,36})|(?:等我(?:自己)?说|先不聊这个)/.exec(message);
	if (!match) return;
	let topic = String(match[1] ?? '').replace(/^(?:这个|那个|这件事|这事|它|我的|关于)|[了啦吧啊呀哦]+$/g, '').trim();
	if (!topic || /^(?:进度|这个话题|这件事|了)$/.test(topic)) {
		const last = db.prepare("SELECT text FROM owner_stream WHERE channel_id=? AND self=1 AND kind='chat' ORDER BY seq DESC LIMIT 1").get(channelId);
		topic = String(last?.text ?? '').slice(0, 100);
		// Without a grounded referent, err on the side of quiet until the owner reopens sharing.
		if (!topic) policy.until = Number.MAX_SAFE_INTEGER;
		else policy.until = now + DAY;
	}
	if (topic) policy.terms = [...new Set([topic, ...(policy.terms ?? [])])].slice(0, 32);
	setKv(db, PAUSE, policy);
}

export function shareHours(p, now = Date.now()) {
	const [start, end] = p.activeHours ?? [8, 24];
	const { hour } = zonedTime(now);
	return hour >= start && hour < end;
}

export function mutedTopic(db, content, now = Date.now()) {
	const policy = getKv(db, PAUSE, {});
	return now < (policy.until ?? 0) || (policy.terms ?? []).some(t => sharesTopic(t, content));
}

export function shareBlockReason(db, row, config, now = Date.now()) {
	const p = config.proactive ?? {};
	const target = String(config.masterQqUin ?? '');
	if (!target || row.channel_id !== 'private:' + target || p.enabled === false || p.shareVideos === false ||
		Number(p.shareMaxPerDay ?? 1) < 1 || config.qq?.enabled !== true) return '分享目标或开关已变';
	if (p.targets?.masterPrivateChannelId && p.targets.masterPrivateChannelId !== row.channel_id) return '主动目标已变';
	if (!shareHours(p, now)) return '现在是安静时段';
	const douyin = String(row.share_url).startsWith('https://www.douyin.com/');
	const platform = douyin ? config.douyin : config.bili;
	if (platform?.enabled !== true || platform.browse?.share === false ||
		(douyin ? platform.browse?.enabled !== true : platform.browse?.enabled === false)) return '来源平台已关闭浏览或分享';
	const src = observedVideo(db, row.share_url);
	if (!src || row.share_seen_real !== src.seen_real_at || now < src.seen_real_at || now - src.seen_real_at >= SHARE_LIFETIME) return '分享来源过期';
	if (ownerActivity(db) !== row.share_owner_at || now - row.share_owner_at < 15 * 60_000) return '主人刚有互动';
	if (mutedTopic(db, src.title + ' ' + src.body, now)) return '主人暂缓这个话题';
	if (routinePushBlocksShare(db, now)) return '已有日常提醒在途或仍在 24 小时冷却内';
	const casual = getKv(db, 'proactive.casual', null);
	if (Number(casual?.mutedUntil) > now) return '主人已暂停主动联系';
	if (Number(casual?.lastSentAt) > 0 && now - Number(casual.lastSentAt) < 3600_000) return '刚主动冒泡过，先隔开一会儿';
	const last = db.prepare(`SELECT 1 FROM pending WHERE character_id='${CHARACTER_ID}' AND origin='share' AND id != ?
		AND owner_id=? AND (status IN ('queued','drafting') OR (status IN ('done','unknown') AND receipt_real_at > ?)) LIMIT 1`)
		.get(row.id ?? -1, p.targets?.masterCanonicalId ?? 'user:master', now - DAY);
	return last ? '已有分享在途或仍在 24 小时冷却内' : '';
}

// Called in the same SQLite transaction as the terminal outbox receipt.
export function finishPending(db, id, outcome, roleDate, virtualNow, realNow) {
	if (!Number.isSafeInteger(id) || id <= 0) return;
	const row = db.prepare("SELECT origin FROM pending WHERE id=? AND status IN ('drafting','queued')").get(id);
	if (!row) return;
	const status = outcome === 'sent' ? 'done' : outcome;
	db.prepare('UPDATE pending SET status=?, receipt_real_at=?, receipt_date=? WHERE id=?')
		.run(status, realNow, roleDate, id);
	if (status === 'done' && ['dream','share'].includes(row.origin)) {
		db.prepare(`UPDATE day SET proactive_count=proactive_count+1,last_proactive_at=? WHERE character_id='${CHARACTER_ID}' AND date=?`)
			.run(virtualNow, roleDate);
	}
}
