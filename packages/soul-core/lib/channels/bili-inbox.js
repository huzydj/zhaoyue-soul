// Account-scoped private messages, read receipts and serial delivery.
import { biliChatInScope } from '../channel-settings.js';
import { getKv, setKv } from '../storage/kv.js';
import { sleepAbortable } from '../time-util.js';

/** 真人发的私信来源（iOS / Android / H5 / PC / Web / 未知）；推送、自动回复、系统提示一律不当消息。 */
const HUMAN_SOURCES = new Set([0, 1, 2, 3, 4, 7]);
const RELATION_TTL_MS = 10 * 60_000;
const SEND_GAP_MS = 1200;
const PAGE_SIZE = 20;
const MAX_PAGES_PER_TALKER = 5;
const healthLabels = {
	disabled: '未启用', not_logged_in: '未登录', invalid: '授权失效', unverified: '待验证',
	stopped: '未连接', network: '临时网络异常', renew_failed: '续期失败', online: '正常在线'
};
const healthKey = 'bili.health';

/** 一条 B站私信 → 入站消息（与 QQ 的 normalizeMessageEvent 同形）。非真人消息返回 null。 */
export function normalizeBiliMessage(msg, { talkerId, nickname = '' } = {}) {
	if (!msg || String(msg.sender_uid) !== String(talkerId)) return null;
	if (Number(msg.msg_status ?? 0) !== 0) return null;
	if (msg.msg_source !== undefined && !HUMAN_SOURCES.has(Number(msg.msg_source))) return null;
	let content = {};
	try { content = typeof msg.content === 'string' ? JSON.parse(msg.content) : (msg.content ?? {}); } catch { content = { content: String(msg.content ?? '') }; }
	const type = Number(msg.msg_type);
	let text = '';
	const images = [];
	const links = [];
	if (type === 1) text = String(content.content ?? '').replace(/【/g, '〔').replace(/】/g, '〕');
	else if (type === 2) { images.push({ url: content.url }); text = '【图片】'; }
	else if (type === 6) {
		// 标成表情：收藏时优先存表情、面板上也能认出来。以前没有这个标记，
		// B站的表情在一堆图里认不出来，永远排不上「收藏表情」那条路。
		if (content.url) images.push({ url: content.url, sticker: true });
		text = '【表情】';
	}
	else if (type === 7) {
		const title = String(content.title || content.headline || '').slice(0, 60);
		text = `【分享${title ? `：${title}` : ''}】`;
		if (content.bvid) links.push(String(content.bvid));
		else if (content.url) links.push(String(content.url));
	} else return null;
	const mid = String(talkerId);
	return {
		channel: 'bili',
		chatType: 'private',
		channelId: `bili:${mid}`,
		targetId: mid,
		groupId: null,
		userId: mid,
		nickname,
		subType: '',
		messageId: String(msg.msg_seqno ?? ''),
		mentioned: true,
		replyId: null,
		text,
		images,
		links,
		timeMs: Number(msg.timestamp) > 0 ? Number(msg.timestamp) * 1000 : Date.now()
	};
}

/**
 * 私信轮询渠道。onMessage(m) 收到的是归一化后的入站消息，回不回由网关决定。
 */
export class BiliChannel {
	constructor({ client, db, getConfig, log, onMessage, notify }) {
		this.client = client;
		this.initialUid = String(client.uid || '');
		/** notify(key, text | null)：给主人发一次提醒（text 为 null 表示这件事好了，下次可以再提醒）。 */
		this.notify = notify ?? (() => {});
		this.db = db;
		this.getConfig = getConfig;
		this.log = log ?? (() => {});
		this.onMessage = onMessage;
		this.timer = null;
		this.running = false;
		this.gen = 0;
		this.polling = false;
		this.lastPollAt = 0;
		this.lastSuccessAt = 0;
		this.networkSince = 0;
		this.renewFailed = false;
		this.lastError = '';
		this.relations = new Map();
		this.sendChain = Promise.resolve();
		this.lastSendAt = 0;
	}

	cfg() {
		const b = this.getConfig() ?? {};
		const poll = Number(b.pollSeconds);
		return { enabled: b.enabled === true, pollSeconds: Number.isFinite(poll) ? Math.min(300, Math.max(10, poll)) : 20 };
	}

	get connected() {
		return this.status().connected;
	}

	// Online and eligible to poll are deliberately distinct. A poll can
	// re-establish connectivity, but it cannot override an explicit refusal.
	status() {
		const c = this.client;
		const enabled = this.cfg().enabled;
		const hasCredentials = c.hasCredentials ?? c.loggedIn;
		const loggedIn = c.loggedIn === true && !c.authInvalid;
		const renewal = c.renewStatus?.() ?? {};
		const renewFailed = !!renewal.renewError || this.renewFailed;
		const health = !enabled ? 'disabled' : !hasCredentials ? 'not_logged_in' : c.authInvalid ? 'invalid'
			: !this.running ? 'stopped' : c.verifyFailed || this.lastError ? 'network'
				: !loggedIn ? 'unverified' : renewFailed ? 'renew_failed' : 'online';
		return {
			running: this.running, hasCredentials, loggedIn, authInvalid: c.authInvalid === true,
			health, healthLabel: healthLabels[health], connected: health === 'online' || health === 'renew_failed',
			canPoll: enabled && hasCredentials && !c.authInvalid,
			uid: c.uid, uname: c.auth?.uname, verifiedAt: c.verifiedAt ?? 0,
			lastSuccessAt: this.lastSuccessAt, lastPollAt: this.lastPollAt, lastError: this.lastError,
			...renewal, renewError: renewFailed ? '最近一次自动续期失败' : ''
		};
	}

	observe() {
		if (!this.running || !this.cfg().enabled) return;
		const state = this.status();
		const before = this.lastSuccessAt;
		const issue = (key, reason) => this.notify(key, reason, { lastSuccessAt: before || undefined });
		if (state.health === 'invalid') issue('bili.auth', 'B 站授权已失效，请在设置页重新扫码登录。');
		else if (state.health === 'not_logged_in' && before) issue('bili.auth', 'B 站登录凭据丢失，请重新登录。');
		else if (state.loggedIn && state.connected) {
			this.lastSuccessAt = Math.max(state.verifiedAt, this.lastPollAt, before);
			this.notify('bili.auth', null, { label: 'B 站登录' });
		}
		if (state.health === 'network') {
			this.networkSince ||= Date.now();
			if (Date.now() - this.networkSince >= 30_000)
				this.notify('bili.network', 'B 站连接连续失败，暂时无法确认私信状态。请检查网络。',
					{ failureAt: this.networkSince, lastSuccessAt: before || undefined });
		} else if (state.connected) {
			this.networkSince = 0;
			this.notify('bili.network', null, { label: 'B 站连接' });
		}
		if (before !== this.lastSuccessAt) this.saveHealth();
	}

	saveHealth() {
		if (this.db) setKv(this.db, healthKey, { uid: this.client.uid, lastSuccessAt: this.lastSuccessAt, renewFailed: this.renewFailed });
	}

	/** 每天看一次要不要续期；登录失效时（有 refresh_token）半小时最多抢救一次。 */
	async renewTick() {
		const c = this.client;
		if (!this.cfg().enabled || !c.canRenew) return;
		const gen = this.gen;
		const due = c.authInvalid && Date.now() - c.renew.checkedAt > 30 * 60_000;
		try {
			const result = await c.maybeRenew({ due });
			if (this.gen !== gen || !this.cfg().enabled || result === 'skipped') return;
			this.renewFailed = false;
			this.saveHealth();
			this.notify('bili.renew', null, { label: 'B 站自动续期' });
			// A "fresh" cookie does not prove that a rejected account works.
			if (result === 'fresh' && c.authInvalid) await c.verify();
		} catch {
			if (this.gen !== gen || !this.cfg().enabled) return;
			this.renewFailed = true;
			this.saveHealth();
			this.log('warn', '[fish-soul] B 站自动续期失败');
			if (!c.authInvalid) this.notify('bili.renew', 'B 站自动续期失败，将稍后再试。', { lastSuccessAt: this.lastSuccessAt || undefined });
		}
		if (this.gen === gen) this.observe();
	}

	start() {
		if (this.running || !this.cfg().enabled) return;
		this.running = true;
		const previous = this.db && getKv(this.db, healthKey);
		const sameAccount = !this.client.uid || this.client.uid === previous?.uid;
		this.lastSuccessAt = sameAccount ? previous?.lastSuccessAt ?? 0 : 0;
		this.renewFailed = sameAccount && previous?.renewFailed === true;
		this.client.onAuthInvalid = () => this.observe();
		this.observe();
		// 代号：restart 时还在途的旧一轮轮询醒来后不再续定时器，避免两条轮询链并行
		const gen = ++this.gen;
		// QR and pasted-cookie logins were verified immediately before restart.
		if (!this.client.loggedIn) void this.client.verify().then(() => {
			if (this.gen === gen) this.observe();
		});
		const loop = async () => {
			if (!this.running || gen !== this.gen) return;
			await this.renewTick().catch(() => {});
			if (!this.running || gen !== this.gen) return;
			await this.pollOnce().catch(() => {});
			if (!this.running || gen !== this.gen) return;
			this.timer = setTimeout(loop, this.cfg().pollSeconds * 1000);
			this.timer.unref?.();
		};
		this.timer = setTimeout(loop, 1500);
		this.timer.unref?.();
	}

	stop({ newLogin = false } = {}) {
		this.running = false;
		this.client.onAuthInvalid = null;
		this.gen++;
		this.polling = false;
		this.lastPollAt = this.networkSince = 0;
		this.lastError = '';
		if (!newLogin) this.client.resetVerification?.();
		this.relations.clear();
		if (this.timer !== null) clearTimeout(this.timer);
		this.timer = null;
	}

	restart({ newLogin = false } = {}) {
		this.stop({ newLogin });
		if (newLogin) {
			this.lastSuccessAt = this.client.verifiedAt ?? 0;
			this.renewFailed = false;
			this.saveHealth();
			if (this.client.loggedIn) this.notify('bili.renew', null, { label: 'B 站自动续期' });
		}
		if (this.cfg().enabled) this.start();
	}

	/** 轮询一次：新会话 → 每个会话按游标取新消息 → 交给网关。 */
	async pollOnce() {
		if (this.polling || !this.status().canPoll) return;
		const gen = this.gen;
		const selfUid = this.client.uid;
		const auth = this.client.auth;
		const cfg = this.getConfig() ?? {};
		const owner = String(cfg.masterUid ?? '').trim();
		if (!biliChatInScope(cfg, owner) || (cfg.ownerOnly && owner === selfUid)) {
			// Owner-only setup may deliberately skip inbox polling. A failed
			// startup verification still needs a chance to recover.
			if (this.running && this.client.verifyFailed) {
				await this.client.verify();
				if (this.gen === gen) this.observe();
			}
			return;
		}
		const inScope = uid => biliChatInScope(this.getConfig() ?? {}, uid);
		const current = () => this.gen === gen && this.client.auth === auth && this.client.uid === selfUid && !this.client.authInvalid && this.cfg().enabled;
		this.polling = true;
		try {
			// Only the account already signed in on upgrade can inherit the old
			// unscoped cursors. New accounts always start with their own keys.
			let legacyUid = getKv(this.db, 'bili.legacyCursorUid', null);
			if (legacyUid === null) {
				legacyUid = this.initialUid;
				setKv(this.db, 'bili.legacyCursorUid', legacyUid);
			}
			const prefix = `bili.inbox.${selfUid}.`;
			const cursorFor = key => getKv(this.db, prefix + key, null) ??
				(legacyUid && legacyUid === selfUid ? getKv(this.db, 'bili.' + key, null) : null);
			const previous = Number(cursorFor('sessionTs'));
			const begin = previous || (Date.now() - 10 * 60_000) * 1000;
			const list = await this.client.newSessions(begin);
			if (!current()) return;
			// Pin the initial look-back window when the first poll has work to resume.
			if (!previous && list.length) setKv(this.db, prefix + 'sessionTs', begin);
			this.client.setAuthorization?.('verified');
			this.lastError = '';
			let maxTs = begin;
			let pending = false;
			for (const s of [...list].reverse()) {
				const ts = Number(s.session_ts ?? 0);
				if (ts > maxTs) maxTs = ts;
				if (Number(s.session_type) !== 1 || Number(s.system_msg_type ?? 0) !== 0) continue;
				const talker = String(s.talker_id ?? '');
				if (talker === '' || talker === selfUid || !inScope(talker)) continue;
				const key = `cursor.${talker}`;
				let cursor = Number(cursorFor(key) ?? s.ack_seqno ?? 0) || 0;
				const lastSeq = Number(s.last_msg?.msg_seqno ?? s.max_seqno ?? Infinity);
				if (lastSeq <= cursor) continue;
				let nickname = '';
				// Keep the session-list watermark behind any unfinished conversation.
				// Per-page progress survives a network error or the next poll's budget.
				for (let page = 1; ; page++) {
					const start = cursor;
					const msgs = await this.client.fetchMessages(talker, cursor, PAGE_SIZE);
					if (!current() || !inScope(talker)) return;
					for (const m of msgs.toSorted((a, b) => Number(a.msg_seqno) - Number(b.msg_seqno))) {
						const seq = Number(m.msg_seqno);
						if (!(seq > cursor)) continue;
						cursor = seq;
						if (String(m.sender_uid) !== talker) continue;
						if (nickname === '') nickname = await this.client.userName(talker);
						if (!current() || !inScope(talker)) return;
						const norm = normalizeBiliMessage(m, { talkerId: talker, nickname });
						if (norm === null) continue;
						try { await this.onMessage(norm); } catch (error) {
							this.log('error', `[fish-soul] B站私信处理失败：${String(error instanceof Error ? error.message : error)}`);
						}
						if (!current() || !inScope(talker)) return;
					}
					if (cursor > start) setKv(this.db, prefix + key, cursor);
					if (Number.isFinite(lastSeq) ? cursor >= lastSeq : msgs.length < PAGE_SIZE) break;
					if (cursor === start || page >= MAX_PAGES_PER_TALKER) {
						pending = true;
						break;
					}
				}
			}
			if (!pending) setKv(this.db, prefix + 'sessionTs', maxTs);
			this.lastPollAt = Date.now();
			this.lastError = '';
		} catch {
			if (current()) this.lastError = 'B 站私信连接暂时不可用';
		} finally {
			if (this.gen === gen) {
				this.polling = false;
				this.observe();
			}
		}
	}

	/** 已读回执（自动回复打开时才发：只读阶段保留未读，方便你在 App 里看）。 */
	async ack(mid, seqno) {
		if (!biliChatInScope(this.getConfig() ?? {}, String(mid))) return;
		try { await this.client.updateAck(mid, seqno); } catch { /* 无所谓 */ }
	}

	// A relation belongs to the signed-in account that actually queried it.
	cachedMutual(mid) {
		const hit = this.relations.get(String(mid));
		if (hit && hit.account === this.client.uid && Date.now() - hit.at < RELATION_TTL_MS) return hit.mutual;
	}

	async isMutual(mid) {
		const cached = this.cachedMutual(mid);
		if (cached !== undefined) return cached;
		const account = this.client.uid;
		const gen = this.gen;
		let mutual;
		try { mutual = (await this.client.relation(mid)).mutual === true; } catch { return false; }
		if (this.gen !== gen || this.client.uid !== account) return false;
		this.relations.set(String(mid), { mutual, account, at: Date.now() });
		return mutual;
	}

	/** 串行发送，两条之间至少隔 1.2 秒。 */
	send(mid, text, signal, checkDelivery, onWaiting) {
		onWaiting?.(true);
		return this.queue(() => {
			checkDelivery?.();
			onWaiting?.(false);
			return this.client.sendText(mid, text, checkDelivery, onWaiting);
		}, signal);
	}

	/** 发图（img = imageconv.prepareImage 的结果：{bytes, type}）：传图床 → 发图片私信，同样排队。 */
	sendImage(mid, img, signal, checkDelivery) {
		return this.queue(async () => {
			checkDelivery?.();
			const up = await this.client.uploadImage(img.bytes, img.type, checkDelivery);
			signal?.throwIfAborted();
			checkDelivery?.();
			if (!up.width && img.width) { up.width = img.width; up.height = img.height; }
			return await this.client.sendImageMsg(mid, up, img.type, checkDelivery);
		}, signal);
	}

	queue(fn, signal) {
		const run = async () => {
			const wait = SEND_GAP_MS - (Date.now() - this.lastSendAt);
			if (wait > 0) await sleepAbortable(wait + Math.floor(Math.random() * 600), signal);
			signal?.throwIfAborted();
			try {
				return await fn();
			} finally {
				this.lastSendAt = Date.now();
			}
		};
		const p = this.sendChain.then(run, run);
		this.sendChain = p.catch(() => {});
		return p;
	}
}
