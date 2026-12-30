/** Video previews for incoming messages. Public comments need a separate, current owner request. */
import { findVideoRefs } from './browse.js';
import { findDouyinRefs } from '@zhaoyue-soul/shared/douyin';
import { service } from './gateway-util.js';
import { withTimeout } from './time-util.js';

// 只把主人自己写的明确动作当成留评请求。卡片可提供跳转地址，标题、转发和附件名没有授权能力。
function requestedComment(items) {
	const text = items.map(({ m }) => m.directText ?? '').join('\n');
	const words = text.replace(/https?:\/\/[^\s，。！？]+|BV[0-9A-Za-z]{10}/g, ' ').trim();
	if (/(?:不|别|禁止|无需|取消|算了|不要|是否|吗|[?？])/.test(words)) return;
	if (!/(?:^|[\s，。！,])(?:看完(?:后|之后)?|请)?(?:帮我|替我|请你|麻烦你|你去|去|在评论区|评论区)(?:去|到|在)?(?:视频下(?:面)?|评论区)?(?:发(?:个|一?条)?评论|评论一下|留(?:言|一句)|说一句|冒个泡|回一句)(?:吧|啊|哦|呀)?(?:$|[，。！,!\s])/.test(words)) return;
	const refs = findVideoRefs([text, ...items.flatMap(({ m }) => m.links ?? [])].join(' '));
	return refs.bvids.length + refs.shorts.length === 1 ? refs : undefined;
}

function commentRequest(gateway, items, sessionId, current) {
	const owner = gateway.masterQq?.();
	const channel = 'private:' + owner;
	if (!owner || !items.every(({ m }) => m.channel === 'qq' && m.chatType === 'private' &&
		m.channelId === channel && m.userId === owner)) return;
	const target = requestedComment(items);
	if (!target) return;
	const binding = sessionId && gateway.videoBinding(sessionId, channel);
	if (sessionId && !binding) return;
	const browser = gateway.browser;
	const account = browser.client?.uid;
	const authorized = () => current() && !gateway.stopped && browser.client?.uid === account && gateway.browser === browser && gateway.biliConfig().enabled &&
		owner === gateway.masterQq() && !gateway.isPaused(channel) &&
		(!sessionId || gateway.videoBinding(sessionId, channel)?.bindingId === binding.bindingId);
	if (authorized()) return { target, authorized };
}

async function commentOnRequest(browser, { target, authorized }, log) {
	if (!browser.gather || !authorized()) return [];
	const available = () => Number(browser.commentedToday?.() ?? 0) < Number(browser.cfg?.()?.commentPerDay ?? 1);
	if (!available()) return ['【你让她去评论区说一句，但今天留评的额度已经用完了】'];
	const deadline = AbortSignal.timeout(20_000);
	const canPost = () => !deadline.aborted && authorized() && available();
	try {
		let bvid = target.bvids[0];
		if (!bvid) {
			try { bvid = await browser.client?.resolveShort?.(target.shorts[0]); } catch { return []; }
		}
		if (!bvid || !canPost()) return [];
		const video = await browser.gather(bvid);
		if (!canPost()) return [];
		if (!video?.aid) return ['【你让她去评论区说一句，但没拿到这条视频的评论入口】'];
		// The browser checks this same grant after composing, immediately before posting.
		const said = await browser.commentOn(video, '主人让我看完之后，在这条视频下面说一句。', undefined, canPost);
		if (!said) return ['【你让她去评论区说一句，她没发成】'];
		const title = String(video.title ?? '').slice(0, 30);
		return ['【你让她去评论区说一句，她已经在《' + title + '》下面发了：' + said + '】'];
	} catch (error) {
		log('warn', '[fish-soul] 按主人要求发评论失败：' + String(error instanceof Error ? error.message : error));
		return ['【想去评论区说一句，但没成功】'];
	}
}

export async function videoNotes(gateway, items, admission, current = () => true) {
	if (gateway.stopped) return [];
	const historical = items.some(item => item.backfill);
	// A historical batch retains its destination but never inherits a new payload's grant.
	const deep = service(gateway.ctx, 'fishVideoDeep');
	const deepNotes = deep?.handle(gateway, items, historical ? { sessionId: admission?.sessionId } : admission);
	if (deepNotes) return deepNotes;
	const { browser, douyinBrowser } = gateway;
	const text = items.map(({ m }) => [m.text, ...(m.links ?? [])].join(' ')).join(' ');
	const jobs = [];
	let request;
	if (browser && gateway.biliConfig().enabled) {
		const refs = findVideoRefs(text);
		if (refs.bvids.length || refs.shorts.length) {
			if (!historical) request = commentRequest(gateway, items, admission?.sessionId, current);
			jobs.push(withTimeout(browser.describe(refs), 8000));
		}
	}
	if (douyinBrowser && gateway.douyinConfig().enabled) {
		const refs = findDouyinRefs(text);
		if (refs.ids.length || refs.shorts.length) jobs.push(withTimeout(douyinBrowser.describe(refs), 30_000));
	}
	const notes = (await Promise.all(jobs)).flat();
	if (request) notes.push(...await withTimeout(commentOnRequest(browser, request, gateway.log), 20_000));
	return notes;
}
