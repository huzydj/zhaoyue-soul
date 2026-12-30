// One panel instance owns its QR challenge and reads channel state on demand.
import { biliConfig } from '../../channel-settings.js';
import { biliLinkError } from '../../account-identity.js';
import { qrSvg } from '../../channels/qrcode.js';
import { readBody, sameOrigin, submittedSettings } from './http.js';

const QR_TTL_MS = 170_000;

export function createBiliRoutes({ bili, biliClient, browser, biliSocial, clock, life, gateway, getConfig, saveConfig, log: logger = () => {} }, getVideo) {
	/** 进行中的 B站扫码（密钥只留在服务端） */
	let qr = null;
	const active = request => !gateway?.stopped && qr === request;
	const loginChanged = () => {
		gateway?.ownerNotices?.reconcile();
		bili?.restart({ newLogin: true });
	};
	const biliState = () => {
		const cfg = getConfig();
		const b = cfg.bili ?? {};
		const br = b.browse ?? {};
		const deepVideo = getVideo();
		let todayCount = 0;
		try { todayCount = life.browseState(clock.getRoleDateParts().dateStr).count; } catch { /* 无 */ }
		return {
			...biliConfig(cfg),
			links: Array.isArray(b.links) ? b.links : [],
			pollSeconds: b.pollSeconds ?? 20,
			browse: {
				enabled: br.enabled !== false,
				perDay: br.perDay ?? 3,
				videosPerSession: br.videosPerSession ?? 3,
				pick: br.pick !== false,
				deepVideo: Boolean(deepVideo),
				videoPolicy: deepVideo?.viewerState?.(),
				lastPick: browser?.lastPick?.() ?? null,
				like: br.like === true,
				share: br.share !== false,
				favorite: br.favorite === true,
				favoritePerDay: br.favoritePerDay ?? 2,
				commentReply: br.commentReply === true,
				commentReplyPerDay: br.commentReplyPerDay ?? 1,
				hotComments: br.hotComments ?? 6,
				repliedToday: browser?.repliedToday?.() ?? 0,
				replyLast: browser?.recentReply?.() ?? null,
				favoritedToday: browser?.favoritedToday?.() ?? 0,
				danmaku: br.danmaku !== false,
				comment: br.comment === true,
				commentPerDay: br.commentPerDay ?? 1,
				commentedToday: browser?.commentedToday?.() ?? 0,
				frames: br.frames === true,
				framesPerDay: br.framesPerDay ?? 1,
				framedToday: browser?.framedToday?.() ?? 0,
				framesPerDayChat: Number(br.framesPerDayChat ?? 10),
				framedTodayChat: browser?.framedTodayChat?.() ?? 0,
				search: br.search === true,
				searchKeywords: Array.isArray(br.searchKeywords) ? br.searchKeywords : [],
				searchPerDay: br.searchPerDay ?? 2,
				maxLinks: br.maxLinks ?? 3,
				subtitleChars: br.subtitleChars ?? 1200,
				descChars: br.descChars ?? 300,
				hotCommentChars: br.hotCommentChars ?? 80,
				playback: {
					enabled: br.playback?.enabled === true,
					rate: Number.isFinite(Number(br.playback?.rate)) ? Number(br.playback.rate) : 2,
					maxMinutes: Number.isFinite(Number(br.playback?.maxMinutes)) ? Number(br.playback.maxMinutes) : 60,
					abortOnDislike: br.playback?.abortOnDislike !== false
				},
				searchedToday: browser?.searchedToday?.() ?? 0,
				todayCount,
				running: browser?.running === true
			},
			...(bili?.status() ?? { loggedIn: false }),
			post: { enabled: b.post?.enabled === true, perDay: b.post?.perDay ?? 1 },
			comments: { enabled: b.comments?.enabled === true, perHour: b.comments?.perHour ?? 6, atMe: b.comments?.atMe === true, atReadVideo: b.comments?.atReadVideo === true, replyChars: b.comments?.replyChars ?? 40 },
			recent: browser?.recent(8) ?? [],
			social: biliSocial?.status() ?? null
		};
	};

	async function handle({ method, path, req, send }) {
		// ── 契约 14：B站设置（私信 / 刷视频；总开关变了就重启轮询）──
		if (method === 'POST' && path === '/channels/bili-config') {
			if (!sameOrigin(req)) return send(403, { ok: false, error: 'forbidden' });
			const body = JSON.parse(await readBody(req) || '{}');
			if (body.ownerOnly !== undefined && typeof body.ownerOnly !== 'boolean')
				return send(400, { ok: false, error: '仅主人私信必须是布尔值' });
			const cur = getConfig().bili ?? {};
			const digits = (list, label) => {
				const out = (Array.isArray(list) ? list : []).map((x) => String(x).trim()).filter(Boolean);
				if (!out.every((x) => /^\d{1,20}$/.test(x))) throw new Error(`${label}只能填数字 UID`);
				return out;
			};
			const masterUid = body.masterUid === undefined ? String(cur.masterUid ?? '') : String(body.masterUid).trim();
			if (masterUid !== '' && !/^\d{1,20}$/.test(masterUid)) return send(200, { ok: false, error: '主人 B站 UID 只能是数字' });
			const links = body.links === undefined ? (cur.links ?? []) : (Array.isArray(body.links) ? body.links : [])
				.map((x) => String(x).trim()).filter(Boolean);
			if (!links.every((x) => /^\d{1,20}\s*[=:：]\s*\d{5,12}$/.test(x))) return send(200, { ok: false, error: '对应关系每行写成「B站UID=QQ号」' });
			const conflict = biliLinkError({ masterUid, links }, getConfig().masterQqUin);
			if (conflict) return send(200, { ok: false, error: conflict });
			const clamp = (v, d, lo, hi) => Math.min(hi, Math.max(lo, Math.floor(Number(v ?? d)) || 0));
			const clampFloat = (v, d, lo, hi) => {
				const n = Number(v ?? d);
				return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d;
			};
			const br = body.browse ?? {};
			const cb = cur.browse ?? {};
			const pb = br.playback ?? {};
			const cpb = cb.playback ?? {};
			let next;
			try {
				next = {
					enabled: body.enabled === undefined ? cur.enabled === true : body.enabled === true,
					ownerOnly: body.ownerOnly === undefined ? cur.ownerOnly === true : body.ownerOnly === true,
					autoReply: body.autoReply === undefined ? cur.autoReply === true : body.autoReply === true,
					masterUid,
					allowList: body.allowList === undefined ? (cur.allowList ?? []) : digits(body.allowList, '白名单'),
					replyMutual: body.replyMutual === undefined ? cur.replyMutual !== false : body.replyMutual === true,
					links,
					proactive: body.proactive === undefined ? cur.proactive === true : body.proactive === true,
					pollSeconds: clamp(body.pollSeconds, cur.pollSeconds ?? 20, 10, 300),
					browse: {
						enabled: br.enabled === undefined ? cb.enabled !== false : br.enabled === true,
						perDay: clamp(br.perDay, cb.perDay ?? 3, 0, 12),
						videosPerSession: clamp(br.videosPerSession, cb.videosPerSession ?? 3, 1, 6),
						pick: br.pick === undefined ? cb.pick !== false : br.pick === true,
						like: br.like === undefined ? cb.like === true : br.like === true,
						share: br.share === undefined ? cb.share !== false : br.share === true,
						favorite: br.favorite === undefined ? cb.favorite === true : br.favorite === true,
						favoritePerDay: clamp(br.favoritePerDay, cb.favoritePerDay ?? 2, 0, 30),
						commentReply: br.commentReply === undefined ? cb.commentReply === true : br.commentReply === true,
						commentReplyPerDay: clamp(br.commentReplyPerDay, cb.commentReplyPerDay ?? 1, 0, 20),
						hotComments: clamp(br.hotComments, cb.hotComments ?? 6, 0, 30),
						danmaku: br.danmaku === undefined ? cb.danmaku !== false : br.danmaku === true,
						comment: br.comment === undefined ? cb.comment === true : br.comment === true,
						commentPerDay: clamp(br.commentPerDay, cb.commentPerDay ?? 1, 0, 20),
						frames: br.frames === undefined ? cb.frames === true : br.frames === true,
						framesPerDay: clamp(br.framesPerDay, cb.framesPerDay ?? 1, 0, 15),
						framesPerDayChat: clamp(br.framesPerDayChat, cb.framesPerDayChat ?? 10, 0, 30),
						search: br.search === undefined ? cb.search === true : br.search === true,
						searchKeywords: (Array.isArray(br.searchKeywords) ? br.searchKeywords : (cb.searchKeywords ?? []))
							.map((w) => String(w ?? '').trim().slice(0, 30)).filter((w) => w !== '').slice(0, 20),
						searchPerDay: clamp(br.searchPerDay, cb.searchPerDay ?? 2, 0, 12),
						maxLinks: clamp(br.maxLinks, cb.maxLinks ?? 3, 1, 5),
						subtitleChars: clamp(br.subtitleChars, cb.subtitleChars ?? 1200, 0, 3000),
						descChars: clamp(br.descChars, cb.descChars ?? 300, 0, 1000),
						hotCommentChars: clamp(br.hotCommentChars, cb.hotCommentChars ?? 80, 0, 500),
						playback: {
							enabled: pb.enabled === undefined ? cpb.enabled === true : pb.enabled === true,
							rate: clampFloat(pb.rate, cpb.rate ?? 2, 0.5, 4),
							maxMinutes: clamp(pb.maxMinutes, cpb.maxMinutes ?? 60, 1, 180),
							abortOnDislike: pb.abortOnDislike === undefined ? cpb.abortOnDislike !== false : pb.abortOnDislike === true
						}
					},
					post: {
						enabled: body.post?.enabled === undefined ? cur.post?.enabled === true : body.post.enabled === true,
						perDay: clamp(body.post?.perDay, cur.post?.perDay ?? 1, 0, 5)
					},
					comments: {
						enabled: body.comments?.enabled === undefined ? cur.comments?.enabled === true : body.comments.enabled === true,
						perHour: clamp(body.comments?.perHour, cur.comments?.perHour ?? 6, 0, 30),
						atMe: body.comments?.atMe === undefined ? cur.comments?.atMe === true : body.comments.atMe === true,
						atReadVideo: body.comments?.atReadVideo === undefined ? cur.comments?.atReadVideo === true : body.comments.atReadVideo === true,
						replyChars: clamp(body.comments?.replyChars, cur.comments?.replyChars ?? 40, 10, 300)
					}
				};
			} catch (error) {
				return send(200, { ok: false, error: String(error instanceof Error ? error.message : error) });
			}
			const restart = next.enabled !== (cur.enabled === true);
			saveConfig({ bili: submittedSettings(body, next) });
			if (restart) bili?.restart();
			return send(200, {
				ok: true,
				browse: {
					perDay: next.browse.perDay,
					videosPerSession: next.browse.videosPerSession,
					favoritePerDay: next.browse.favoritePerDay,
					commentReplyPerDay: next.browse.commentReplyPerDay,
					commentPerDay: next.browse.commentPerDay,
					framesPerDay: next.browse.framesPerDay,
					framesPerDayChat: next.browse.framesPerDayChat,
					searchPerDay: next.browse.searchPerDay,
					maxLinks: next.browse.maxLinks,
					subtitleChars: next.browse.subtitleChars,
					descChars: next.browse.descChars,
					hotCommentChars: next.browse.hotCommentChars
				},
				post: { perDay: next.post.perDay },
				comments: { perHour: next.comments.perHour, replyChars: next.comments.replyChars },
				playback: { enabled: next.browse.playback.enabled, rate: next.browse.playback.rate, maxMinutes: next.browse.playback.maxMinutes }
			});
		}

		// ── 契约 15：B站扫码登录（生成二维码 / 轮询状态）──
		if (method === 'POST' && path === '/bili/qr/start') {
			if (!sameOrigin(req)) return send(403, { ok: false, error: 'forbidden' });
			if (!biliClient) return send(200, { ok: false, error: 'B站模块没加载' });
			const request = qr = {};
			const { url: qrUrl, key } = await biliClient.qrStart();
			if (!active(request)) return send(200, { ok: false, error: '扫码请求已失效' });
			if (!qrUrl || !key) return send(200, { ok: false, error: 'B站没给二维码' });
			qr = { key, at: Date.now() };
			return send(200, { ok: true, svg: qrSvg(qrUrl, { scale: 5 }), expiresInSec: Math.floor(QR_TTL_MS / 1000) });
		}
		if (method === 'POST' && path === '/bili/qr/poll') {
			if (!sameOrigin(req)) return send(403, { ok: false, error: 'forbidden' });
			const challenge = qr;
			const current = () => active(challenge) && challenge?.key && Date.now() - challenge.at <= QR_TTL_MS;
			if (!current()) return send(200, { ok: true, status: 'expired' });
			// B 站可能在首次扫码成功后立即返回过期。并发请求共享校验及登录状态变更。
			challenge.poll ??= (async () => {
				const result = await biliClient.qrPoll(challenge.key, current);
				if (!active(challenge)) return { status: 'expired' };
				if (result.status === 'expired' || result.status === 'ok') qr = null;
				if (result.status === 'ok') loginChanged();
				return result;
			})().finally(() => { challenge.poll = null; });
			return send(200, { ok: true, ...await challenge.poll });
		}

		// ── 契约 16：B站 Cookie 登录 / 退出 ──
		if (method === 'POST' && path === '/bili/cookie') {
			if (!sameOrigin(req)) return send(403, { ok: false, error: 'forbidden' });
			const request = qr = {};
			const body = JSON.parse(await readBody(req) || '{}');
			const current = () => active(request);
			if (!current()) return send(200, { ok: false, error: '登录请求已失效' });
			let r;
			try { r = await biliClient.loginWithCookie(String(body.cookie ?? ''), String(body.acTimeValue ?? ''), current); } catch (error) {
				return send(200, { ok: false, error: String(error instanceof Error ? error.message : error) });
			}
			if (!current()) return send(200, { ok: false, error: '登录请求已失效' });
			qr = null;
			loginChanged();
			return send(200, { ok: true, ...r });
		}
		if (method === 'POST' && path === '/bili/logout') {
			if (!sameOrigin(req)) return send(403, { ok: false, error: 'forbidden' });
			qr = null;
			biliClient?.logout();
			gateway?.ownerNotices?.cancel('bili');
			loginChanged();
			return send(200, { ok: true });
		}

		// ── 契约 17：现在刷一轮（后台跑，设置页刷新"最近看过"）──
		if (method === 'POST' && path === '/bili/browse-now') {
			if (!sameOrigin(req)) return send(403, { ok: false, error: 'forbidden' });
			if ((getConfig().bili ?? {}).enabled !== true) return send(200, { ok: false, error: '先打开 B站总开关' });
			if (!browser || browser.running) return send(200, { ok: false, error: '正在刷，稍等' });
			void browser.run({}).catch((error) => logger('warn', `[fish-soul] 手动刷 B站失败：${String(error instanceof Error ? error.message : error)}`));
			return send(200, { ok: true, started: true });
		}

		// ── v0.10：现在发一条动态 / 现在看一眼评论 ──
		if (method === 'POST' && (path === '/bili/post-now' || path === '/bili/comments-now')) {
			if (!sameOrigin(req)) return send(403, { ok: false, error: 'forbidden' });
			if ((getConfig().bili ?? {}).enabled !== true) return send(200, { ok: false, error: '先打开 B站总开关' });
			if (!biliSocial) return send(200, { ok: false, error: 'B站模块没加载' });
			if (path === '/bili/post-now') {
				if (!biliSocial.cfg().post.enabled) return send(200, { ok: false, error: '先打开「自己发动态」' });
				const r = await biliSocial.post({ force: true });
				return send(200, r.ok ? { ok: true, text: r.text } : { ok: false, error: r.error ?? '没发成' });
			}
			if (!biliSocial.cfg().comments.enabled) return send(200, { ok: false, error: '先打开「回评论」' });
			const r = await biliSocial.pollComments();
			return send(200, r.ok ? { ok: true, replied: r.replied, skipped: r.skipped } : { ok: false, error: r.error ?? '没看成' });
		}
		return false;
	}

	return { state: biliState, handle };
}
