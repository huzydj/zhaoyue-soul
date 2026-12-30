/**
 * qq-group-admin.js —— 群管理。
 *  - 入群申请：OneBot 11 的 request 事件（request_type=group）→ set_group_add_request 同意/拒绝；
 *    事件没推过来的用 get_group_system_msg(only_pending) 兜底轮询。
 *    自动同意（默认）/ 交给主人拍板（autoApprove=false → 私聊通知主人）。
 */
import { getKv, setKv } from './storage/kv.js';
import { groupDecisionHint } from './command-aliases.js';

const MAX_MEMBERS = 500;

/** 待主人拍板的申请、最近入群的人、处理过的申请（防重复）。 */
export const KV_PENDING = 'qq.groupAdmin.pending';
export const KV_MEMBERS = 'qq.groupAdmin.members';
export const KV_HANDLED = 'qq.groupAdmin.handled';

function clampInt(value, min, max, fallback) {
	const n = Math.floor(Number(value));
	if (!Number.isFinite(n)) return fallback;
	return Math.min(max, Math.max(min, n));
}

/** 配置归一：字段少、默认值稳，外部传什么都先过这一层。 */
export function normalizeConfig(raw) {
	const c = raw ?? {};
	return {
		enabled: c.enabled === true,
		groupId: String(c.groupId ?? '').replace(/^group:/, '').trim(),
		autoApprove: c.autoApprove !== false, // 入群申请自动同意
		approveReason: String(c.approveReason ?? '').slice(0, 200),
		rejectReason: String(c.rejectReason ?? '').slice(0, 200),
		requestPollSeconds: clampInt(c.requestPollSeconds, 15, 3600, 60)
	};
}

/** 主人看到的入群申请描述。 */
export function describeRequest(info) {
	const who = info.nick ? `${info.nick}（${info.userId}）` : String(info.userId ?? '?');
	const comment = String(info.comment ?? '').trim();
	return comment === '' ? who : `${who}：${comment}`;
}

export class GroupAdmin {
	/**
	 * @param {object} deps
	 * @param {import('node:sqlite').DatabaseSync} deps.db
	 * @param {() => object} deps.getConfig qq.groupAdmin
	 * @param {() => string[]} [deps.getCommandAliases]
	 * @param {(level: string, msg: string) => void} [deps.log]
	 * @param {(action: string, params?: object) => Promise<any>} deps.call OneBot 调用
	 * @param {(text: string, id: string) => void} [deps.notifyMaster] 私聊主人（提醒）
	 * @param {() => number} [deps.now]
	 */
	constructor({ db, getConfig, getCommandAliases, log, call, notifyMaster, now }) {
		this.db = db;
		this.getConfig = getConfig ?? (() => ({}));
		this.getCommandAliases = getCommandAliases;
		this.log = log ?? (() => {});
		this.call = call ?? (async () => { throw new Error('没给 OneBot 调用'); });
		this.notifyMaster = notifyMaster ?? (() => {});
		this.now = now ?? (() => Date.now());
		this.requestTimer = null;
		this.stopped = true;
	}

	config() {
		return normalizeConfig(this.getConfig());
	}

	/** 要管事：开关打开 + 群号填了。 */
	active() {
		const c = this.config();
		return c.enabled && c.groupId !== '';
	}

	start() {
		this.stop();
		this.stopped = false;
		this.armRequests();
	}

	stop() {
		this.stopped = true;
		if (this.requestTimer !== null) clearTimeout(this.requestTimer);
		this.requestTimer = null;
	}

	armRequests() {
		if (this.stopped) return;
		const seconds = this.config().requestPollSeconds;
		this.requestTimer = setTimeout(() => {
			void this.pollRequests().catch((e) => this.log('warn', `[fish-soul] 群管理：查入群申请出错：${e instanceof Error ? e.message : e}`))
				.finally(() => this.armRequests());
		}, seconds * 1000);
		this.requestTimer.unref?.();
	}

	/** OneBot 推来的群请求事件。 */
	async handleRequestEvent(ev) {
		const c = this.config();
		if (!c.enabled || c.groupId === '') return null;
		if (ev?.post_type !== 'request' || ev.request_type !== 'group') return null;
		const groupId = String(ev.group_id ?? '');
		if (groupId === '' || groupId !== c.groupId) return null;
		const flag = String(ev.flag ?? '');
		if (flag === '') return null;
		const info = {
			flag,
			subType: ev.sub_type === 'invite' ? 'invite' : 'add',
			userId: String(ev.user_id ?? ''),
			nick: String(ev.nickname ?? ev.requester_nick ?? ''),
			comment: String(ev.comment ?? ev.message ?? ''),
			groupId,
			at: this.now()
		};
		return await this.processRequest(info);
	}

	/** 兜底轮询：有些实现不推 request 事件，直接问"还有哪些没处理的入群申请"。 */
	async pollRequests() {
		const c = this.config();
		if (!c.enabled || c.groupId === '') return [];
		let rows = [];
		try {
			const data = await this.call('get_group_system_msg', { group_id: Number(c.groupId), only_pending: true, count: 50 });
			rows = Array.isArray(data) ? data : [];
		} catch (e) {
			this.log('warn', `[fish-soul] 群管理：拉入群申请失败：${e instanceof Error ? e.message : e}`);
			return [];
		}
		const done = new Set([...this.pending().map((p) => p.flag), ...this.handled()]);
		const handled = [];
		for (const row of rows) {
			const flag = String(row?.flag ?? '');
			if (flag === '' || done.has(flag)) continue;
			const info = {
				flag,
				// 记录里有邀请人 = 别人邀请 bot 进群（invite），否则是主动申请（add）
				subType: Number(row?.inviter_uin ?? 0) > 0 ? 'invite' : 'add',
				userId: String(row?.requester_uin ?? ''),
				nick: String(row?.requester_nick ?? ''),
				comment: String(row?.message ?? ''),
				groupId: c.groupId,
				at: this.now()
			};
			handled.push(await this.processRequest(info));
		}
		return handled.filter(Boolean);
	}

	/** 一个申请：自动同意（默认）或记下来等主人拍板。 */
	async processRequest(info) {
		const c = this.config();
		// 轮询可能跨过关停或改群，旧结果不自动批准，也不加入待办。
		if (!c.enabled || !c.groupId || c.groupId !== info.groupId || this.handled().includes(info.flag)) return null;
		if (c.autoApprove) {
			await this.applyDecision(info, true);
			return { ...info, approved: true };
		}
		const list = this.pending();
		if (list.some((p) => p.flag === info.flag)) return { ...info, approved: false };
		list.unshift(info);
		setKv(this.db, KV_PENDING, list.slice(0, 50));
		this.notifyMaster(`群 ${info.groupId}：${describeRequest(info)} 想入群，${groupDecisionHint(this.getCommandAliases?.())}。`, `${info.groupId}:${info.flag}`);
		return { ...info, approved: false };
	}

	/** 真正调 OneBot 处理（同意/拒绝），并记一笔。 */
	async applyDecision(info, approve) {
		const c = this.config();
		const reason = approve ? c.approveReason : c.rejectReason;
		await this.call('set_group_add_request', {
			flag: info.flag,
			sub_type: info.subType,
			approve,
			reason
		});
		const list = this.pending().filter((p) => p.flag !== info.flag);
		setKv(this.db, KV_PENDING, list);
		const handled = this.handled().filter((f) => f !== info.flag);
		handled.unshift(info.flag);
		setKv(this.db, KV_HANDLED, handled.slice(0, 200));
		if (approve) {
			const members = this.members();
			members.unshift({ userId: info.userId, nick: info.nick, comment: info.comment, at: info.at });
			setKv(this.db, KV_MEMBERS, members.slice(0, MAX_MEMBERS));
		}
		this.notifyMaster(`群 ${info.groupId}：${describeRequest(info)} 已${approve ? '同意' : '拒绝'}入群。`, `${info.groupId}:${info.flag}`);
		return true;
	}

	pending() {
		const list = getKv(this.db, KV_PENDING, []);
		return Array.isArray(list) ? list : [];
	}

	members() {
		const list = getKv(this.db, KV_MEMBERS, []);
		return Array.isArray(list) ? list : [];
	}

	/** 处理过的申请 flag（同一个不重复处理）。 */
	handled() {
		const list = getKv(this.db, KV_HANDLED, []);
		return Array.isArray(list) ? list.map((f) => String(f)) : [];
	}

	/**
	 * 主人拍板：同意/拒绝最近一条待处理的申请。
	 * @returns {Promise<string>} 回给主人的话
	 */
	async decide(approve) {
		const c = this.config();
		if (!c.enabled || !c.groupId) return '群管理未开启，请在 QQ 客户端处理申请';
		const info = this.pending()[0];
		if (info?.groupId !== c.groupId) return '现在没有待处理的入群申请';
		try {
			await this.applyDecision(info, approve);
		} catch (e) {
			const msg = e instanceof Error ? e.message : String(e);
			this.log('warn', `[fish-soul] 群管理：处理入群申请失败：${msg}`);
			return `处理失败：${msg}`;
		}
		return `已${approve ? '同意' : '拒绝'} ${describeRequest(info)} 的入群申请`;
	}
}
