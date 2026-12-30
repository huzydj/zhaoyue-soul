/**
 * life.js —— 自走层：15m tick、每日日程、主动投递、3h Dream 整理（设计方案 §10，审查 #02/#03/#08）。
 *
 * 时钟绑定（§10.5）：
 *  - day/pending 时间戳、due_at 比对 → 虚拟钟；空闲私聊以真实消息时间算；
 *  - 主动消息 >=15s 风控冷却、Dream 最小间隔 30s（加速模式）、tick 定时器换算 → 物理钟。
 *
 * 投递安全（审查 #01）：只发 config.proactive.targets 白名单内的
 * 主人私聊（masterPrivateChannelId，缺省由 masterQqUin 推出）/ selfGroupChannelIds，严禁凭 owner_id 盲发。
 * B站私信默认不主动；设置页打开 bili.proactive 后，主人的 B站私信（bili:<masterUid>）才进白名单。
 * 15 秒冷却按平台分开算。主人私聊无空闲问候，分享的有效期、时段和配额按物理钟判断。
 *
 * 刷 B站（v0.4）：空闲时段、每天 ≤ perDay 次、两次至少隔 90 虚拟分钟且 ≥ 20 真实分钟，后台跑，不卡 tick。
 *
 * 到点提醒（#80）：tick 是 15 分钟一轮，光靠它到点的提醒平均晚 7.5 分钟。所以另挂一个闹钟
 * （armPendingAlarm），按最近一条 due_at 精确醒来，只跑到点投递那一段，不重跑日程 / Dream。
 */
import { DEFAULT_IDLE_MAX_PER_STREAK } from './config-schema.js';
import { civilDate, civilStamp, roleTimeZone, zonedTime } from './civil-time.js';
import { SHARE_LIFETIME, shareHours, finishPending, observedVideo, ownerActivity, shareBlockReason, sharesTopic, mutedTopic } from './owner-social.js';
import { buildCasualPrompt, casualStatusSnapshot, evaluateCasualDue, noteOwnerCasualInteraction, recoverCasualSend, settleCasualAttempt } from './casual-proactive.js';
import { routineReview } from './routine-engine.js';
import { VirtualClock } from './clock.js';
import { CHARACTER_ID, fishSoulDir } from './storage/instance.js';
import { getKv, setKv } from './storage/kv.js';
import { getProfile, setProfile } from './storage/people.js';
import { PROFILE_FIELDS, mergeProfileFields, settleAffinity, ensureBirthdayPending, stageBase } from './soul-memory.js';
import { weekStart } from './weekly.js';
import { pad2 } from './time-util.js';
import { ownerFingerprint, ownerMemory, ownerScope, ownerSources, webJournalPrefix } from './background-ownership.js';

/** channel_id → 平台（和 gateway.platformOf 一致；这里不 import gateway，免得循环依赖）。 */
const platformOf = (channelId) => (String(channelId ?? '').startsWith('bili:') ? 'bili' : 'qq');

const TICK_VIRTUAL_MS = 15 * 60_000;
const DREAM_IDLE_VIRTUAL_MS = 3 * 3600_000;
const DREAM_MIN_REAL_GAP_MS = 30_000;
const PROACTIVE_REAL_COOLDOWN_MS = 15_000;
const IDLE_STATE_KEY = 'proactive.idleStreak';
/** 两轮刷视频之间的最短虚拟间隔。perDay 是上限，真正卡轮数的是这个间隔 ÷ idle 窗口长度。 */
const BROWSE_MIN_GAP_VIRTUAL_MS = 30 * 60_000;
const BROWSE_MIN_GAP_REAL_MS = 20 * 60_000;
/**
 * 待办投不出去时的重试阶梯（虚拟分钟）。#80 之前是固定 10 分钟、3 次判死——
 * 也就是断线半小时，一句「明天考试」的提醒就永远没了。现在退避拉长到 6 次，总窗口约 1 小时 48 分。
 */
const PENDING_RETRY_STEPS_VIRTUAL_MS = [1, 2, 5, 10, 30, 60].map((m) => m * 60_000);
const PENDING_MAX_ATTEMPTS = PENDING_RETRY_STEPS_VIRTUAL_MS.length;
/** 待办被「顺口提起」过、但对方没接着聊：过这么久退回 pending 重来（#80）。 */
const SURFACED_RECYCLE_VIRTUAL_MS = 6 * 3600_000;
const RESTORE_INTERACTION_WINDOW_MS = 7 * 86_400_000;
/** 她自己起意的事件待办，和空闲寒暄独立。 */
const BOT_ORIGINS = new Set(['dream', 'share']);

/**
 * @param {object} deps
 * @param {import('node:sqlite').DatabaseSync} deps.db
 * @param {VirtualClock} deps.clock
 * @param {() => object} deps.getConfig 读取完整配置（含 proactive 白名单）
 * @param {(prompt: string) => Promise<string|null>} deps.callLlm 日程/Dream 归纳用的 LLM 调用（fail-open 返回 null）
 * @param {(channelId: string, reason: string, meta: {origin: string}) => Promise<boolean>} deps.deliver
 *        主动开口：把理由递进目标聊天的会话，由会话里的模型带着上下文写，真正发到 QQ 后才返回 true
 * @param {(level: string, msg: string) => void} [deps.log]
 * @param {(opts: {count?: number}) => Promise<unknown>} [deps.browse] 刷一轮 B站
 * @param {number} [deps.browseRealGapMs] 两轮刷视频之间的最短真实间隔（测试用）
 * @param {(opts: {count?: number}) => Promise<unknown>} [deps.douyinBrowse] 刷一轮抖音
 * @param {() => boolean} [deps.douyinReady] 抖音浏览器在跑、已登录（不然这轮让给 B站）
 */
/**
 * 排日程的提示词：带上人格（是谁、平时的作息）和星期几，别每个人格都过成同一个大学生。
 * #75：日程写成"她这会儿**打算**做什么"的大方向，别写成已经发生过的事——
 * 过去式的虚构日程（"煮了碗面""点了外卖"）会被她当成自己的经历说出去，
 * 再被聊天整理记成长期记忆，越滚越假（人格卡本来就写着"别现编具体的"）。
 */
function dayPlanInput(dateStr, p = {}) {
	const [y, m, d] = String(dateStr).split('-').map(Number);
	const wd = Number.isFinite(y) ? '日一二三四五六'[new Date(y, m - 1, d).getDay()] : '';
	const name = String(p?.name ?? '').trim() || '伙伴';
	return `为人格 ${name} 生成 ${dateStr}${wd ? `（周${wd}）` : ''} 的一天作息。` +
		(p?.brief ? `\n人物设定：${String(p.brief).slice(0, 300)}` : '') +
		(p?.routine ? `\n平时的作息：${String(p.routine).slice(0, 300)}` : '');
}

const dayPlanRules = '照这个人真实的一天来排：工作日和周末不一样，偶尔有点意外。' +
		'每段 activity 只写她**这会儿打算做什么的大方向**（20 字以内，如"在忙点正事""有点闲，想找人说说话""准备睡了"），' +
		'不要写成已经发生过的事，也不要写具体到吃了什么、去了哪、买了什么——具体的事留到聊天里随口说。' +
		'只输出 JSON：';

export function dayPlanPrompt(dateStr, p = {}) {
	return dayPlanInput(dateStr, p) + '\n' + dayPlanRules;
}

export class LifeEngine {
	constructor(opts) {
		const { db, clock, getConfig, callLlm, deliver, log, browse, browseRealGapMs = BROWSE_MIN_GAP_REAL_MS, douyinBrowse, douyinReady, persona, note, social, douyinShareTarget } = opts;
		// transcripts：可选的只读取样子（chat-archive 的 sample）—— 让 Dream 能拿原始对话核对记忆。
		// 不传就退化成原来的行为（只看记忆）。见 memory.transcriptReview。
		this.transcripts = opts.transcripts ?? null;
		this.routineObservation = opts.routineObservation ?? null;
		this.note = note ?? (() => {});
		this.douyinShareTarget = douyinShareTarget ?? (() => ''); // 抖音刷到的分享发到抖音私信（主人）；'' = 发不了，走 QQ
		this.social = social ?? null; // 自己发动态（social.js / addons/douyin/social.js）：每 tick 问一次要不要发
		this.persona = persona ?? (() => ({}));
		this.db = db;
		this.clock = clock;
		this.getConfig = getConfig;
		this.getOwner = opts.getOwner ?? (() => ownerSources(getConfig()));
		this.callLlm = callLlm;
		this.deliver = deliver;
		this.checkRoutineDue = opts.checkRoutineDue;
		this.casualBlocked = opts.casualBlocked ?? (() => false);
		this.casualHomeDir = opts.casualHomeDir ?? (() => fishSoulDir());
		this.log = log ?? (() => {});
		this.isTickRunning = false;
		this.isFlushingDue = false;
		this.isDreamRunning = false;
		/** @type {Map<string, AbortController>} owner_id → 进行中的 Dream（审查 #08） */
		this.dreamControllers = new Map();
		/** 平台（qq / bili）→ 上次主动投递的真实时间 */
		this.lastProactiveReal = new Map();
		this.proactiveInFlight = new Set();
		this.browse = browse ?? null;
		this.douyinBrowse = douyinBrowse ?? null;
		this.douyinReady = douyinReady ?? (() => true);
		this.browseRealGapMs = browseRealGapMs;
		this.isBrowsing = false;
		this.lastBrowseRealMs = 0;
		this.lastDreamRealMs = 0;
		this.lastInteractionVirtualMs = new Map(); // owner_id → 虚拟时间
		this.idleStreak = getKv(db, IDLE_STATE_KEY, null);
		this.timer = null;
		/** 到点提醒的闹钟（#80）。和 15 分钟 tick 并存，不是替换。 */
		this.alarm = null;
	}

	/** 重启恢复：从 person.last_seen_at 重建"最近互动"表（否则重启后 Dream/空闲兜底全部失忆）。 */
	restoreInteractions() {
		const owner = this.getConfig().proactive?.targets?.masterCanonicalId ?? 'user:master';
		const since = this.clock.now() - RESTORE_INTERACTION_WINDOW_MS;
		try {
			for (const p of this.db.prepare('SELECT canonical_id, last_seen_at FROM person WHERE last_seen_at >= ?').all(since)) {
				const ownerId = `user:${p.canonical_id}`;
				if (!this.lastInteractionVirtualMs.has(ownerId)) this.lastInteractionVirtualMs.set(ownerId, p.last_seen_at);
			}
		} catch { /* 空库 */ }
		// Web and local turns update the owner clock without refreshing a
		// platform account. Preserve their idle window across a restart.
		const at = this.idleStreak?.lastVirtualAt;
		if (Number.isFinite(at) && at >= since && at > (this.lastInteractionVirtualMs.get(owner) ?? 0))
			this.lastInteractionVirtualMs.set(owner, at);
		if (this.idleStreak === null) {
			const now = Date.now();
			const known = this.lastInteractionVirtualMs.get(owner) ?? 0;
			this.idleStreak = { count: 0, lastReplyAt: Math.min(known, now), lastAttemptAt: 0 };
			setKv(this.db, IDLE_STATE_KEY, this.idleStreak);
		}
	}

	start() {
		if (this.timer !== null) return;
		this.restoreInteractions();
		recoverCasualSend(this.db);
		// An interrupted draft may already have started its remote send. Never replay it blindly.
		this.db.prepare("UPDATE pending SET status='unknown', receipt_real_at=? WHERE status='drafting'").run(Date.now());
		this.db.prepare("UPDATE pending SET status='expired' WHERE origin='share' AND share_url IS NULL AND status='pending'").run();
		const master = this.getConfig().proactive?.targets?.masterCanonicalId ?? 'user:master';
		const birthdays = this.db.prepare(`SELECT id, due_at FROM pending WHERE owner_id=? AND origin='user'
			AND status IN ('pending','surfaced') AND reason LIKE '今天是%的生日，祝 ta 生日快乐'`).all(master);
		for (const { id, due_at } of birthdays) {
			if (!Number.isFinite(due_at)) continue;
			const { year } = zonedTime(due_at, roleTimeZone());
			this.db.prepare(`UPDATE pending SET status='cancelled' WHERE id=? AND EXISTS (SELECT 1 FROM kv WHERE key=?)`)
				.run(id, `birthday.${master}.${year}`);
		}
		this.stopped = false;
		const realDelay = this.clock.toRealIntervalMs(TICK_VIRTUAL_MS, 1000);
		this.timer = setInterval(() => { void this.tick(); }, realDelay);
		this.timer.unref?.();
		// 重启后第一轮别等满 15 分钟（#80）：先把到点的待办补一遍再挂闹钟。
		// 不直接跑整轮 tick——那里面串着生成日程和 Dream 的 LLM 调用，开机时正忙。
		if (this.kick !== null && this.kick !== undefined) clearTimeout(this.kick);
		this.kick = setTimeout(() => {
			this.kick = null;
			if (this.stopped) return;
			void this.flushDue(this.getConfig().proactive ?? {})
				.catch((error) => { this.log('error', `[fish-soul] 开机补投待办出错：${String(error instanceof Error ? error.message : error)}`); })
				.finally(() => { if (!this.stopped) this.armPendingAlarm(); });
		}, 0);
		this.kick.unref?.();
	}

	stop() {
		this.stopped = true;
		if (this.kick !== null && this.kick !== undefined) clearTimeout(this.kick);
		this.kick = null;
		if (this.timer !== null) clearInterval(this.timer);
		this.timer = null;
		if (this.alarm !== null) clearTimeout(this.alarm);
		this.alarm = null;
		for (const c of this.dreamControllers.values()) c.abort();
		this.dreamControllers.clear();
	}

	/** 实时消息到达（pre-step 调用）：更新互动时间，并中断该用户的 Dream（审查 #08）。 */
	noteInteraction(ownerId, messageTimeMs = Date.now()) {
		const nowVirtual = this.clock.now();
		this.lastInteractionVirtualMs.set(ownerId, nowVirtual);
		const owner = this.getConfig().proactive?.targets?.masterCanonicalId ?? 'user:master';
		// 用入站消息真实时间，重连补到的更早消息不会重开一轮。
		const replyAt = Math.min(Number(messageTimeMs), Date.now());
		if (ownerId === owner && replyAt > (this.idleStreak?.lastReplyAt ?? 0)) {
			this.idleStreak = { count: 0, lastReplyAt: replyAt, lastVirtualAt: nowVirtual, lastAttemptAt: 0 };
			setKv(this.db, IDLE_STATE_KEY, this.idleStreak);
			noteOwnerCasualInteraction(this.db, replyAt);
		}
		const controller = this.dreamControllers.get(ownerId);
		if (controller !== undefined) {
			controller.abort();
			this.dreamControllers.delete(ownerId);
			this.log('info', `[fish-soul] ${ownerId} 来消息，已 abort 进行中的 Dream 整理`);
		}
	}

	/** 15 分钟 tick（互斥锁：上轮未返回直接跳过，审查 #03）。 */
	async tick() {
		if (this.isTickRunning) return;
		this.isTickRunning = true;
		try {
			const parts = this.clock.getRoleDateParts();
			// 虚拟钟快照：重启后从此处续走，不倒退
			setKv(this.db, 'clock.virtualMs', this.clock.now());

			// 1. 每日日程：当天无记录则调 LLM 生成一次（#75：开关关掉就不生成，也不注入）
			let day = this.db.prepare(
				'SELECT * FROM day WHERE character_id = ? AND date = ?'
			).get(CHARACTER_ID, parts.dateStr);
			if (day === undefined) {
				const plan = this.scheduleEnabled()
					? await this.generateDayPlan(parts.dateStr)
					: { date: parts.dateStr, dailyMoodTone: '平静', schedule: [] };
				this.db.prepare(`
					INSERT INTO day (date, character_id, plan_json, proactive_count, last_proactive_at, generated_at)
					VALUES (?, ?, ?, (SELECT count(*) FROM pending WHERE character_id=? AND origin IN ('share','dream')
						AND status='done' AND receipt_date=?), NULL, ?)
				`).run(parts.dateStr, CHARACTER_ID, JSON.stringify(plan), CHARACTER_ID, parts.dateStr, this.clock.now());
				day = this.db.prepare('SELECT * FROM day WHERE character_id = ? AND date = ?').get(CHARACTER_ID, parts.dateStr);
			}

			// 2. 主动开口：事件驱动优先，空闲兜底
			await this.checkRoutineDue?.();
			await this.maybeProactive(day, parts);

			// 3. Dream 空闲整理：距上次互动 >=3h（虚拟钟）的用户
			await this.maybeDream();

			// 4. 空闲时自己刷会儿 B站（后台跑）
			this.maybeBrowse(day, parts);

			// 5. 想发动态就发一条（后台跑）
			if (this.social !== null) {
				let mood = '';
				try { mood = JSON.parse(day.plan_json)?.dailyMoodTone ?? ''; } catch { /* 无 */ }
				try { this.social({ parts, slot: this.currentSlot(day, parts), mood, activeHours: this.getConfig().proactive?.activeHours ?? [8, 24] }); } catch (error) {
					this.log('warn', `[fish-soul] 发动态检查出错：${String(error instanceof Error ? error.message : error)}`);
				}
			}
		} catch (error) {
			this.log('error', `[fish-soul] tick 异常：${String(error instanceof Error ? error.message : error)}`);
		} finally {
			this.isTickRunning = false;
		}
	}

	/** 自走日程开关（#75）：关掉 = 不生成日程、不注入时段、不用忙/闲卡住主动与刷视频。 */
	scheduleEnabled() {
		return this.getConfig().proactive?.scheduleEnabled !== false;
	}

	/** 每日日程 LLM 生成（按人格卡的设定和作息）；失败时给保底默认（fail-open，不阻塞 tick）。 */
	async generateDayPlan(dateStr) {
		const fallback = {
			date: dateStr,
			dailyMoodTone: '平静',
			schedule: [
				{ range: '08:30 - 12:00', activity: '上课 / 处理正事', availability: 'busy' },
				{ range: '14:00 - 17:00', activity: '自由摸鱼，在线回消息', availability: 'idle' },
				{ range: '19:30 - 23:30', activity: '打游戏 / 水群', availability: 'idle' },
				{ range: '23:30 - 08:30', activity: '睡了勿扰', availability: 'sleeping' }
			]
		};
		try {
			const systemPrompt = dayPlanRules +
				`{"dailyMoodTone":"元气|慵懒|平静","schedule":[{"range":"HH:MM - HH:MM","activity":"...","availability":"busy|idle|sleeping"},...4 段]}`;
			const userPrompt = dayPlanInput(dateStr, this.persona());
			const text = await this.callLlm(`${systemPrompt}\n${userPrompt}`, {
				feature: 'schedule', task: 'schedule', ownerScope: 'owner', systemPrompt, userPrompt
			});
			if (text === null) return fallback;
			const match = text.match(/\{[\s\S]*\}/);
			if (match === null) return fallback;
			const parsed = JSON.parse(match[0]);
			if (!Array.isArray(parsed.schedule)) return fallback;
			return { date: dateStr, dailyMoodTone: parsed.dailyMoodTone ?? '平静', schedule: parsed.schedule };
		} catch {
			return fallback;
		}
	}

	/** 当前虚拟时刻落在 plan_json 的哪个时段。日程开关关掉 = 没有时段（#75）。 */
	currentSlot(day, parts) {
		if (!this.scheduleEnabled()) return null;
		try {
			const plan = JSON.parse(day.plan_json);
			const minutes = parts.hour * 60 + parts.minute;
			for (const slot of plan.schedule ?? []) {
				const [start, end] = String(slot.range).split('-').map((s) => {
					const [h, m] = s.trim().split(':').map(Number);
					return h * 60 + m;
				});
				const inSlot = start <= end
					? minutes >= start && minutes < end
					: minutes >= start || minutes < end; // 跨午夜段
				if (inSlot) return slot;
			}
		} catch { /* plan_json 损坏视为无日程 */ }
		return null;
	}

	/** 一段连续未收到主人消息的时间里，最多发几次空闲寒暄。 */
	idleMax() {
		const n = Number(this.getConfig().proactive?.idleMaxPerStreak ?? DEFAULT_IDLE_MAX_PER_STREAK);
		return Number.isFinite(n) ? Math.max(0, Math.floor(n)) : DEFAULT_IDLE_MAX_PER_STREAK;
	}

	/** Empty queues check daytime casual drop-in; explicit appointments retain their role-clock window. */
	async maybeProactive() {
		const handled = await this.flushDue(this.getConfig().proactive ?? {});
		if (!handled) await this.maybeCasualProactive();
	}

	/** 白天随性冒泡（主人 QQ 私聊，当地真实时钟，含随机空闲抖动与未回退让）。 */
	async maybeCasualProactive(now = Date.now(), random = Math.random) {
		const config = this.getConfig();
		const p = config.proactive ?? {};
		const target = config.qq?.enabled === true ? this.masterChannel(p) : '';
		const homeDir = typeof this.casualHomeDir === 'function' ? this.casualHomeDir() : String(this.casualHomeDir || '');
		const check = evaluateCasualDue({
			db: this.db,
			proactiveCfg: p,
			channelId: target,
			now,
			homeDir,
			blocked: target && (!this.cooledFor(target) || this.casualBlocked?.(target)),
			random
		});
		if (!check.due || typeof this.deliver !== 'function') return false;
		const ownerId = p.targets?.masterCanonicalId ?? 'user:master';
		const built = buildCasualPrompt({
			db: this.db,
			now,
			virtualNow: this.clock.now(),
			ownerId,
			idleMinutes: check.idleMinutes,
			unanswered: check.state.unanswered,
			recentAngles: check.state.recentAngles
		});
		const meta = {
			origin: 'casual',
			ownerAt: check.ownerAt,
			angleKeys: built.angleKeys,
			promptText: built.prompt,
			reasonSummary: built.reasonSummary
		};
		const ok = await this.sendProactive(target, built.prompt, meta);
		const receipt = meta.receipt ?? (ok ? 'sent' : meta.timedOut ? 'unknown' : 'failed');
		if (this.db.isOpen !== false) {
			settleCasualAttempt(this.db, receipt, { now: Date.now(), angleKeys: built.angleKeys, random,
				ownerAt: check.ownerAt, sendId: meta.sendId });
		}
		return receipt === 'sent';
	}

	/** 现在（虚拟钟）允许主动开口吗：总开关 + 活跃时段。tick 和到点闹钟走同一道门。 */
	proactiveAllowedNow() {
		const p = this.getConfig().proactive ?? {};
		if (p.enabled === false) return false;
		const [activeStart, activeEnd] = p.activeHours ?? [8, 24];
		const hour = this.clock.getRoleDateParts().hour;
		return hour >= activeStart && hour < activeEnd;
	}

	/** 15 秒物理冷却，按平台分开算（QQ 和 B站互不占用）。 */
	cooledFor(channelId) {
		const platform = platformOf(channelId);
		return !this.proactiveInFlight.has(platform) &&
			Date.now() - (this.lastProactiveReal.get(platform) ?? 0) >= PROACTIVE_REAL_COOLDOWN_MS;
	}

	async sendProactive(channelId, reason, meta) {
		const platform = platformOf(channelId);
		this.proactiveInFlight.add(platform);
		this.lastProactiveReal.set(platform, Date.now());
		try {
			return (await this.deliver(channelId, reason, meta)) === true;
		} catch (error) {
			this.log('error', `[fish-soul] 主动开口失败（${channelId}）：${String(error instanceof Error ? error.message : error)}`);
			return false;
		} finally {
			this.lastProactiveReal.set(platform, Date.now());
			this.proactiveInFlight.delete(platform);
		}
	}

	/**
	 * 把到点的待办发掉。
	 *
	 * #80：以前一轮只取一条，而 tick 是 15 分钟一轮——三条同时到点就要分别等 15/30/45 分钟。
	 * 用户交代的提醒优先；她自己起意的事件（dream / share）仍然一轮一条。
	 * @returns {Promise<boolean>} 这一轮有没有尝试投递（有就不再走空闲兜底）
	 */
	async flushDue(p) {
		if (p.enabled === false || (!this.proactiveAllowedNow() && !shareHours(p))) return false;
		if (this.isFlushingDue) return true;
		this.isFlushingDue = true;
		try {
			return await this.deliverDue(p);
		} finally {
			this.isFlushingDue = false;
		}
	}

	async deliverDue(p) {
		const nowVirtual = this.clock.now();
		// 分享过了时效就不发了（下午刷到的视频晚上再发像翻旧账）
		this.db.prepare(`UPDATE pending SET status = 'expired' WHERE character_id = '${CHARACTER_ID}' AND status = 'pending' AND origin = 'share' AND (share_seen_real IS NULL OR share_seen_real <= ?)`).run(Date.now() - SHARE_LIFETIME);
		// 顺口提起过、对方没接着聊：过一阵退回 pending 重来，别让提醒就这么没了（#80）
		this.db.prepare(`
			UPDATE pending SET status = 'pending', due_at = ?, surfaced_at = NULL
			WHERE character_id = '${CHARACTER_ID}' AND status = 'surfaced' AND surfaced_at IS NOT NULL AND surfaced_at < ? AND NOT (origin='dream' AND owner_id=?)
		`).run(nowVirtual, nowVirtual - SURFACED_RECYCLE_VIRTUAL_MS, p.targets?.masterCanonicalId ?? 'user:master');
		// 只在白名单目标里挑：非白名单待办（陌生人/他人私聊）保持 pending，
		// 等对方下次开口时由瞬态块"顺口提起"（surfacePendingFor）。
		const pending = this.db.prepare(`
			SELECT * FROM pending
			WHERE character_id = '${CHARACTER_ID}' AND status = 'pending' AND due_at <= ?
			  AND NOT (origin='dream' AND owner_id=?)
			ORDER BY CASE WHEN origin IN ('share','dream') THEN 1 ELSE 0 END, due_at ASC
		`).iterate(nowVirtual, p.targets?.masterCanonicalId ?? 'user:master');
		const share = shareHours(p), other = this.proactiveAllowedNow();
		const rows = [];
		for (const d of pending) {
			if (!(d.origin === 'share' ? share : other) || !this.isWhitelisted(d.channel_id, p, d.origin, d.owner_id) ||
				!this.cooledFor(d.channel_id)) continue;
			rows.push(d);
			// Old, disabled destinations must not consume another channel's batch.
			if (rows.length === 50) break;
		}
		if (rows.length === 0) return false;

		let attempted = false;
		for (const d of rows) {
			if (BOT_ORIGINS.has(d.origin ?? 'user')) continue;
			attempted = true;
			await this.deliverOne(d, nowVirtual);
		}
		if (attempted) return true;

		// 具体事件有自己的到期时间和重试规则，与空闲寒暄无关。
		const bot = rows.find((d) => BOT_ORIGINS.has(d.origin));
		if (bot === undefined) return false;
		await this.deliverOne(bot, nowVirtual);
		return true;
	}

	/**
	 * 投递一条待办。
	 *
	 * 失败不再「3 次判死」（#80）：间隔按阶梯退避，6 次都发不出去才置 failed（总窗口约 1 小时 48 分）。
	 * 模型 5 分钟没写完算超时，日志单独记一笔——那多半是慢，不是断线；但同样要退避，
	 * 否则模型卡住时每分钟重叫一次，白烧额度。
	 * @returns {Promise<boolean>} 真的发出去了
	 */
	async deliverOne(d, nowVirtual) {
		if (!this.isWhitelisted(d.channel_id, this.getConfig().proactive ?? {}, d.origin, d.owner_id)) return false;
		const meta = { origin: d.origin ?? 'user', pendingId: Number(d.id) };
		if (d.origin === 'share' && shareBlockReason(this.db, d, this.getConfig())) {
			this.db.prepare("UPDATE pending SET status='cancelled' WHERE id=? AND status='pending'").run(d.id);
			return false;
		}
		if (!this.db.prepare("UPDATE pending SET status='drafting' WHERE id=? AND status='pending'").run(d.id).changes) return false;
		const ok = await this.sendProactive(d.channel_id, d.reason, meta);
		const result = meta.receipt ?? (ok ? 'sent' : meta.timedOut ? 'unknown' : 'failed');
		if (result !== 'failed') {
			if (result !== 'queued') {
				this.db.exec('BEGIN IMMEDIATE');
				try {
					finishPending(this.db, Number(d.id), result, this.clock.getRoleDateParts().dateStr, this.clock.now(), Date.now());
					this.db.exec('COMMIT');
				} catch (err) { this.db.exec('ROLLBACK'); throw err; }
			}
			return result === 'sent';
		}
		const attempt = Number(d.attempts ?? 0);
		const step = PENDING_RETRY_STEPS_VIRTUAL_MS[Math.min(attempt, PENDING_RETRY_STEPS_VIRTUAL_MS.length - 1)];
		this.db.prepare(`
			UPDATE pending SET attempts = attempts + 1, due_at = MAX(due_at, ?) + ?,
			  status = CASE WHEN attempts + 1 >= ? THEN 'failed' ELSE 'pending' END
			WHERE id = ? AND status='drafting'
		`).run(nowVirtual, step, PENDING_MAX_ATTEMPTS, d.id);
		if (attempt + 1 >= PENDING_MAX_ATTEMPTS) {
			this.log('warn', `[fish-soul] 待办 #${d.id} 重试 ${PENDING_MAX_ATTEMPTS} 次都没发出去，放弃：${d.reason}`);
		} else {
			this.log('warn', `[fish-soul] ${meta.timedOut === true ? '主动开口超时' : '主动开口失败'}（${d.channel_id}），${Math.round(step / 60_000)} 分钟后重试`);
		}
		return false;
	}

	/** 空闲兜底：好久没人说话，主动找主人聊一句。 */
	async idleProactive(day, parts, p) {
		// Idle time has no independent social intent. Keep the method for older callers.
		return false;
	}

	/**
	 * 下一条「能主动投递」的待办离现在还有多久（虚拟 ms），没有就 null。
	 * 非白名单的待办本来就不会被主动投递（等对方开口时顺口提），拿它定闹钟只会白醒一轮。
	 */
	nextPendingVirtualDelay() {
		const p = this.getConfig().proactive ?? {};
		const nowVirtual = this.clock.now();
		const rows = this.db.prepare(`
			SELECT due_at, channel_id, origin, owner_id FROM pending
			WHERE character_id = '${CHARACTER_ID}' AND status = 'pending' AND NOT (origin='dream' AND owner_id=?)
			ORDER BY due_at ASC
		`).iterate(p.targets?.masterCanonicalId ?? 'user:master');
		const share = shareHours(p), other = this.proactiveAllowedNow();
		for (const r of rows) {
			if (!(r.origin === 'share' ? share : other) || !this.isWhitelisted(r.channel_id, p, r.origin, r.owner_id)) continue;
			return Math.max(0, r.due_at - nowVirtual);
		}
		return null;
	}

	/**
	 * 给最近一条到点待办单独挂个闹钟（#80）。
	 *
	 * tick 是 15 分钟一轮，到点提醒只能跟着这个粒度走——平均晚 7.5 分钟、最坏 15 分钟。
	 * 这里按 due_at 精确醒来，只跑到点投递那一段。封顶 15 分钟：新登记 / 改配置这些信号
	 * 没接进来的时候，最坏也就退回 tick 的老精度，不会更差。
	 */
	armPendingAlarm() {
		if (this.alarm !== null) { clearTimeout(this.alarm); this.alarm = null; }
		if (this.stopped) return;
		if (this.getConfig().proactive?.enabled === false) return;
		const delay = this.nextPendingVirtualDelay();
		if (delay === null) return;
		// 已经到点的（delay 0）多半是卡在 15s 风控上：等冷却过再来，别 1 秒一次空转
		const real = delay === 0
			? PROACTIVE_REAL_COOLDOWN_MS
			: this.clock.toRealIntervalMs(Math.min(delay, TICK_VIRTUAL_MS), 1000);
		this.alarm = setTimeout(() => {
			this.alarm = null;
			void this.flushDue(this.getConfig().proactive ?? {})
				.catch((error) => { this.log('error', `[fish-soul] 到点提醒投递出错：${String(error instanceof Error ? error.message : error)}`); })
				.finally(() => { this.armPendingAlarm(); });
		}, real);
		this.alarm.unref?.();
	}

	/** 主人 QQ 投递地址。配置可限制本人的目标，不能另行指定收件人或 DSH 会话。 */
	masterChannel(proactiveCfg) {
		const explicit = proactiveCfg?.targets?.masterPrivateChannelId;
		const { qq } = ownerSources(this.getConfig());
		return explicit && explicit !== qq ? '' : qq;
	}

	/**
	 * 取出某人已到期、但无法主动投递的待办，标记为 surfaced 后返回（注入瞬态块，让她在对方开口时自然提起）。
	 * @returns {string[]} reason 列表
	 */
	surfacePendingFor(ownerId, limit = 2, context = {}) {
		if (!ownerId || ownerId === 'user:unknown' || context.proactive) return [];
		const master = this.getConfig().proactive?.targets?.masterCanonicalId ?? 'user:master';
		const now = this.clock.now();
		const reasons = [];
		if (ownerId === master && context.verifiedOwnerQq === true && context.channelId === this.masterChannel(this.getConfig().proactive ?? {}) &&
			context.channelId === 'private:' + String(this.getConfig().masterQqUin ?? '') && context.query) {
			const dreams = this.db.prepare(`
				SELECT p.id, m.content FROM pending p JOIN memory m ON m.id=p.source_memory
				WHERE p.character_id='${CHARACTER_ID}' AND p.owner_id=? AND p.channel_id=? AND p.origin='dream'
				  AND p.status='pending' AND p.due_at BETWEEN ? AND ? AND m.status='active' AND m.valid_to IS NULL
				  AND m.owner_id=p.owner_id AND m.channel_id=p.channel_id AND m.channel='qq-private'
				ORDER BY p.due_at DESC LIMIT 20
			`).all(ownerId, context.channelId, now - 36 * 3600_000, now);
			for (const dream of dreams) {
				if (!sharesTopic(context.query, dream.content) || mutedTopic(this.db, dream.content)) continue;
				if (this.db.prepare("UPDATE pending SET status='mentioned', surfaced_at=? WHERE id=? AND status='pending'").run(now, dream.id).changes) {
					if (context.dreamHints) context.dreamHints.push(dream.content);
					else reasons.push(dream.content);
					break;
				}
			}
		}
		const rows = this.db.prepare(`
			SELECT id, reason FROM pending WHERE character_id='${CHARACTER_ID}' AND owner_id=? AND status='pending' AND due_at<=?
			  AND origin <> 'share' AND NOT (origin='dream' AND owner_id=?)
			  AND (?='' OR channel_id=?)
			ORDER BY due_at ASC LIMIT ?
		`).all(ownerId, now, master, context.channelId ?? '', context.channelId ?? '', Math.max(0, limit-reasons.length));
		const mark = this.db.prepare("UPDATE pending SET status='surfaced', surfaced_at=? WHERE id=? AND status='pending'");
		for (const r of rows) if (mark.run(now, r.id).changes) reasons.push(r.reason);
		return reasons;
	}

	/** 只有显式允许的物理渠道可以投递。主会话本身不能收主动推送。 */
	isWhitelisted(channelId, proactiveCfg, origin = '', ownerId) {
		if (!channelId || proactiveCfg.enabled === false) return false;
		const config = this.getConfig();
		const t = proactiveCfg.targets ?? {};
		if (/^(private|bili):/.test(channelId) && ownerId && ownerId !== (t.masterCanonicalId ?? 'user:master')) return false;
		if (channelId.startsWith('douyin:')) return origin === 'share' && channelId === this.douyinShareTarget();
		if (channelId.startsWith('bili:')) return origin !== 'share' && origin !== 'casual' &&
			config.bili?.enabled === true && config.bili.proactive === true && channelId === ownerSources(config).bili;
		if (config.qq?.enabled !== true) return false;
		if (channelId.startsWith('private:')) return channelId === this.masterChannel(proactiveCfg);
		return channelId.startsWith('group:') && config.qq.ownerOnly !== true &&
			Array.isArray(t.selfGroupChannelIds) && t.selfGroupChannelIds.includes(channelId);
	}

	/** 今天刷了几轮（虚拟日）。key：'bili' | 'douyin'。 */
	browseState(dateStr, key = 'bili') {
		const st = getKv(this.db, `${key}.browse.day`, null);
		return st !== null && st.date === dateStr ? st : { date: dateStr, count: 0, lastVirtual: 0 };
	}

	/** 今天还能刷的来源（B站 / 抖音），按今天刷得少的排在前面。 */
	browseSources(dateStr) {
		const cfg = this.getConfig();
		const out = [];
		const perDayOf = (br) => Math.min(12, Math.max(0, Math.floor(Number(br?.perDay ?? 3)) || 0));
		const b = cfg.bili ?? {};
		if (this.browse !== null && b.enabled === true && b.browse?.enabled !== false) {
			out.push({ key: 'bili', label: 'B站', run: this.browse, perDay: perDayOf(b.browse) });
		}
		const d = cfg.douyin ?? {};
		if (this.douyinBrowse !== null && d.enabled === true && d.browse?.enabled === true && this.douyinReady()) {
			out.push({ key: 'douyin', label: '抖音', run: this.douyinBrowse, perDay: perDayOf(d.browse) });
		}
		// 今天刷得少的先；一样多就换着来（以前一样多时总是 B站 先，抖音老轮不上）
		const last = getKv(this.db, 'browse.lastKey', '');
		return out
			.map((src) => ({ ...src, st: this.browseState(dateStr, src.key) }))
			.filter((src) => src.st.count < src.perDay)
			.sort((x, y) => x.st.count - y.st.count || (x.key === last ? 1 : 0) - (y.key === last ? 1 : 0));
	}

	/** 抖音开了刷视频、但浏览器没开 / 没登录：这轮只能刷 B站，在动态里说一声（一天一次）。 */
	noteDouyinWaiting(dateStr, sources) {
		const d = this.getConfig().douyin ?? {};
		if (this.douyinBrowse === null || d.enabled !== true || d.browse?.enabled !== true || this.douyinReady()) return;
		if (sources.some((s) => s.key === 'douyin')) return;
		if (getKv(this.db, 'douyin.browse.waitNoted', '') === dateStr) return;
		setKv(this.db, 'douyin.browse.waitNoted', dateStr);
		this.note('browse', { title: '抖音', reason: '想刷抖音，但抖音浏览器没开或没登录，这次先刷 B站' });
	}

	/**
	 * 刷到特别想分享的视频：排一条给主人的主动消息（带链接 + 感受）。
	 * 只送已实际浏览的原片。按物理钟计量，滚动 24 小时内最多一条。
	 * @returns {{ok: boolean, error?: string, id?: number}}
	 */
	queueShare({ url }) {
		const cfg = this.getConfig();
		const p = cfg.proactive ?? {};
		const target = this.masterChannel(p);
		const video = observedVideo(this.db, url);
		if (!video) return { ok: false, error: '缺少可信的已浏览原片和感想' };
		const row = { channel_id: target, share_url: video.url, share_seen_real: video.seen_real_at, share_owner_at: ownerActivity(this.db) };
		const blocked = shareBlockReason(this.db, row, cfg);
		if (blocked) return { ok: false, error: blocked };
		const now = this.clock.now();
		const result = this.db.prepare(`
			INSERT OR IGNORE INTO pending (character_id, owner_id, channel, channel_id, due_at, reason, status, created_at, origin,
				share_url, share_seen_real, share_owner_at)
			VALUES ('${CHARACTER_ID}', ?, 'qq-private', ?, ?, ?, 'pending', ?, 'share', ?, ?, ?)
		`).run(p.targets?.masterCanonicalId ?? 'user:master', target, now, video.body, now, video.url, video.seen_real_at, row.share_owner_at);
		if (!result.changes) return { ok: false, error: '同一原片已经考虑过' };
		this.armPendingAlarm();
		return { ok: true, id: Number(result.lastInsertRowid) };
	}

	/** 空闲时段自己刷 B站 / 抖音（一次只刷一个）：后台跑，不阻塞 tick；失败只记日志。 */
	maybeBrowse(day, parts) {
		if ((this.browse === null && this.douyinBrowse === null) || this.isBrowsing) return;
		const [activeStart, activeEnd] = this.getConfig().proactive?.activeHours ?? [8, 24];
		if (parts.hour < activeStart || parts.hour >= activeEnd) return;
		// 没有日程（开关关掉）= 没有"忙"的时段，按随时可刷处理
		const slot = this.currentSlot(day, parts);
		if (slot !== null && slot.availability !== 'idle') return;
		const sources = this.browseSources(parts.dateStr);
		if (sources.length === 0) return;
		const nowVirtual = this.clock.now();
		const lastVirtual = Math.max(this.browseState(parts.dateStr, 'bili').lastVirtual, this.browseState(parts.dateStr, 'douyin').lastVirtual);
		if (lastVirtual > 0 && nowVirtual - lastVirtual < BROWSE_MIN_GAP_VIRTUAL_MS) return;
		if (Date.now() - this.lastBrowseRealMs < this.browseRealGapMs) return;
		this.noteDouyinWaiting(parts.dateStr, sources);
		const src = sources[0];
		this.lastBrowseRealMs = Date.now();
		setKv(this.db, `${src.key}.browse.day`, { date: parts.dateStr, count: src.st.count + 1, lastVirtual: nowVirtual });
		setKv(this.db, 'browse.lastKey', src.key);
		this.isBrowsing = true;
		// 没刷成（浏览器没开 / 没登录 / 正在刷）就把这次还回去，别白占当天的次数
		const refund = (why) => {
			const st = this.browseState(parts.dateStr, src.key);
			// 次数和间隔一起还：否则这一次白占一个间隔，下一轮得干等
			if (st.count > 0) setKv(this.db, `${src.key}.browse.day`, { ...st, count: st.count - 1, lastVirtual: 0 });
			this.note('browse', { title: src.label, reason: `刷${src.label}没刷成：${why}` });
		};
		void Promise.resolve()
			.then(() => src.run({}))
			.then((r) => { if (r && r.ok === false) refund(String(r.error ?? '没刷成')); })
			.catch((error) => {
				this.log('warn', `[fish-soul] 刷${src.label}失败：${String(error instanceof Error ? error.message : error)}`);
				refund(String(error instanceof Error ? error.message : error).slice(0, 60));
			})
			.finally(() => { this.isBrowsing = false; });
	}

	/** Dream 触发扫描：找空闲 >=3h（虚拟钟）的 owner。 */
	async maybeDream() {
		if (this.isDreamRunning) return;
		// 加速模式下两次 Dream 至少间隔真实物理 30s（审查 #03）
		if (Date.now() - this.lastDreamRealMs < DREAM_MIN_REAL_GAP_MS) return;
		const nowVirtual = this.clock.now();
		for (const [ownerId, lastSeen] of this.lastInteractionVirtualMs) {
			if (ownerId === 'self') continue;
			if (nowVirtual - lastSeen < DREAM_IDLE_VIRTUAL_MS) continue;
			if (this.dreamControllers.has(ownerId)) continue;
			// 水位：自上次整理以来没有新记忆就跳过（旧实现每空闲 3h 重复整理同一批，重复补写提醒）
			const watermark = Number(getKv(this.db, `dream.watermark.${ownerId}`, 0)) || 0;
			const newest = this.db.prepare(
				`SELECT MAX(id) AS m FROM memory WHERE character_id = '${CHARACTER_ID}' AND owner_id = ? AND status = 'active'`
			).get(ownerId)?.m ?? 0;
			if (newest <= watermark) continue;
			await this.runDream(ownerId);
			break; // 串行：每 tick 最多整理一个用户
		}
	}

	/**
	 * 给 Dream 取一段「原文」当参照（默认关，见 memory.transcriptReview）。
	 *
	 * 只读、有上限、任何失败都返回空串（退回只看记忆）—— 复核是锦上添花，
	 * 不能因为它把 Dream 卡住或者让整理失败。
	 *
	 * 时间窗取「这批记忆里最早那条到现在」，太长没意义，所以夹到 14 天。
	 * 只看可核实的来源，不跨账号或 Web 绑定代次取样。
	 *
	 * @param {string} ownerId 这轮整理谁的记忆
	 * @param {Array<{created_at:number}>} recent 这批记忆（用来定时间窗）
	 * @param {object|null} person 这个人（用来判断会话名）
	 * @returns {string} 拼好的原文行；没开 / 拿不到 = ''
	 */
	transcriptSample(ownerId, recent, person) {
		if (this.transcripts === null || typeof this.transcripts.sample !== 'function') return '';
		try {
			const cfg = this.getConfig()?.memory ?? {};
			if (cfg.transcriptReview !== true) return '';
			const until = Date.now();
			const earliest = Math.min(...recent.map((m) => Number(m.created_at) || until));
			// ⚠️ 往前多留一点：记忆是**整理出来的**，原文一定比它早。
			//    只从「最早那条记忆的时间」开始取，会把当时对话的原文整段漏掉
			//    （实测：记忆 created_at 和原文 at 是同一毫秒时，at >= since 直接不成立 → 一条都取不到）。
			//    留 1 小时缓冲，够覆盖「一轮聊完才整理」的间隔。
			const since = Math.max(earliest - 3600_000, until - 14 * 86_400_000);
			const limit = Math.min(200, Math.max(1, Math.floor(Number(cfg.transcriptMaxLines) || 40)));
			const owner = ownerId === 'user:master' ? this.getOwner() : null;
			const channels = owner ? [owner.qq, owner.bili, 'desktop-pet:master', 'room:master'] : [
				person?.qq_uin && `private:${person.qq_uin}`,
				person?.bili_uid && `bili:${person.bili_uid}`
			];
			const sample = channel => this.transcripts.sample({ channel, since, until, limit, ownerId });
			const collected = channels.filter(Boolean).flatMap(sample);
			if (owner?.web?.id && owner.web.session_id) {
				// The text archive has no activation ID. Only accept archived
				// words still attested by this exact Web binding's journal.
				const prefix = webJournalPrefix(owner.web.id, owner.web.session_id);
				const lines = this.db.prepare(`SELECT self, text, at FROM owner_stream
					WHERE owner_id = ? AND channel_id = 'owner:master' AND kind = 'chat' AND proactive = 0
					AND at BETWEEN ? AND ? AND substr(source_id,1,length(?)) = ?
					AND substr(source_id,-2) = CASE WHEN self THEN ':a' ELSE ':u' END
					ORDER BY at DESC, seq DESC LIMIT ?`).all(ownerId, since, until, prefix, prefix, limit);
				const archived = new Set(sample('owner:master').map(r => Number(r.self) + ':' + r.content));
				for (const { self, text, at } of lines) {
					if (archived.has(self + ':' + text)) collected.push({ self, content: text, at });
				}
			}
			const rows = collected
				.sort((a, b) => Number(b.at) - Number(a.at))
				.slice(0, limit);
			if (rows.length === 0) return '';
			// 时间正序（取样是倒序的），太长就截断单条
			return rows
				.slice()
				.reverse()
				.map((r) => `[${civilStamp(r.at).slice(5, 16).replace('T', ' ')}] ${r.self ? '我' : (person?.display_name ?? '对方')}：${String(r.content).slice(0, 200)}`)
				.join('\n');
		} catch { return ''; }
	}

	/**
	 * 3h Dream 空闲整理（审查 #05/#08；v0.6 加人物印象与过时记忆）：
	 *  - 补写漏登记的 pending、评估 relation_stage 晋升；
	 *  - 重写这个人的「印象」（称呼 / 身份 / 喜好 / 近况 / 雷区，≤150 字），主人手动改过就不动；
	 *  - 找出被新记忆推翻的旧记忆（搬家了、分手了、换工作了）：标成 outdated（不删，设置页能恢复），每次最多 3 条，
	 *    重要度 5 的不动；
	 *  - AbortController 绑定 owner_id，实时消息到达即 abort 并放弃未提交结果。
	 */
	async runDream(ownerId, { imported = false } = {}) {
		this.isDreamRunning = true;
		this.lastDreamRealMs = Date.now();
		const controller = new AbortController();
		this.dreamControllers.set(ownerId, controller);
		try {
			const recent = this.db.prepare(`
				SELECT id, owner_id, channel, channel_id, kind, content, emotion, importance, importance_locked, created_at, visibility, about, source_session, evidence FROM memory
				WHERE character_id = '${CHARACTER_ID}' AND owner_id = ? AND status = 'active' AND valid_to IS NULL
				ORDER BY created_at DESC LIMIT 50
			`).all(ownerId);
			if (recent.length === 0) return;


			const person = this.db.prepare(
				'SELECT * FROM person WHERE canonical_id = ?'
			).get(ownerId.replace(/^user:/, ''));
			const profile = getProfile(this.db, ownerId);
			// 原文抽样（默认关）：拿这段时间的真实对话给模型核对记忆有没有记错。
			// 只在开了 memory.transcriptReview、且确实拿到了 transcripts 时才做——
			// 取不到（没开聊天存档 / 读失败）就照旧只看记忆，不阻塞 Dream。
			const transcriptLines = this.transcriptSample(ownerId, recent, person ?? null);

			const writeProfile = profile?.locked !== true;
			const day = (ms) => civilDate(ms, roleTimeZone());
			const name = person?.display_name ?? ownerId;

			const hasTranscript = transcriptLines !== '';
			const systemPrompt = '整理这个人的近期记忆（新的在前）。只输出 JSON：' +
				`{"missedPending":[{"memoryId":对应近期记忆编号,"dueInHours":数字,"reason":"..."}],` +
				`"suggestedRelationStage":"stranger|acquaintance|friend|close|null"` +
				(writeProfile ? `,"profileFields":{${PROFILE_FIELDS.map(([k, l]) => `"${k}":"${l}（≤30 字，不知道就空）"`).join(',')}}` : '') +
				',"outdated":[{"id":旧记忆编号,"by":推翻它的新记忆编号,"reason":"..."}],' +
				(hasTranscript ? '"corrected":[{"id":记错的记忆编号,"reason":"原文说的是什么，这条记错在哪"}],' : '') +
				'"duplicates":[[编号,编号,...]]}。' +
				'outdated 只填被更新的记忆明确推翻的旧事实（比如搬家、换工作、分手），拿不准就空着；' +
				(hasTranscript ? 'corrected 只填和原文明确冲突、从来没真过的记错条目，不要填 by，拿不准就空着；' : '') +
				'duplicates 只填「说的是同一件事、只是换了说法」的记忆编号分组（每组 2~4 个编号，都在近期记忆里），补充细节或互相冲突的不要合并，拿不准就空着。';
			const userPrompt = `整理「${name}」（${ownerId}）的近期记忆（共 ${recent.length} 条，新的在前）。` +
				(profile ? `现在的印象：${profile.text}。` : '') +
				(writeProfile && profile?.lockedFields?.length ? `（${profile.lockedFields.map((k) => PROFILE_FIELDS.find(([f]) => f === k)?.[1] ?? k).join('、')}是主人写的，不用填）` : '') +
				`近期记忆：${recent.map((m) => `#${m.id}[${day(m.created_at)}] ${m.content}`).join('；')}` +
				// 原文抽样：只有开着才带（默认关）。它只用来**核对**上面的记忆，不产生新记忆。
				(hasTranscript
					? `\n\n同一时期的部分聊天原文（用来核对上面的记忆有没有记错；原文和你记的不一样，以原文为准，把错的填进 corrected）：\n${transcriptLines}`
					: '');
			// 原文档案没有逐条身份凭证；导入后的补整理也不能借主人的 owner_id 升级。
			const ownerKey = !imported && !hasTranscript && ownerId === 'user:master' ? ownerFingerprint(this.getOwner()) : '';
			const handwritten = profile?.by === 'user' && (!profile.fields ||
				Object.keys(profile.fields).every(k => profile.lockedFields?.includes(k)));
			const scope = ownerScope(() => {
				if (!ownerKey) return false;
				if (profile && !handwritten && profile.ownerKey !== ownerKey) return false;
				const owner = this.getOwner();
				return ownerFingerprint(owner) === ownerKey && recent.every(m => ownerMemory(m, owner));
			});
			const text = await this.callLlm(`${systemPrompt}\n${userPrompt}`, {
				signal: controller.signal, maxTokens: 1200, feature: 'dream', task: imported ? 'importDream' : 'dream',
				systemPrompt, userPrompt, ...scope
			});
			if (controller.signal.aborted || text === null) return;

			const match = text.match(/\{[\s\S]*\}/);
			if (match === null) return;
			const parsed = JSON.parse(match[0]);
			if (controller.signal.aborted) return;

			const nowVirtual = this.clock.now();
			const byId = new Map(recent.map((m) => [m.id, m]));
			const outdated = [];
			const corrected = [];
			const mergedDupes = [];
			this.db.exec('BEGIN');
			try {
				// 兜底补写 pending（审查 #02）
				const dupCheck = this.db.prepare(`
					SELECT 1 FROM pending WHERE character_id = '${CHARACTER_ID}' AND owner_id = ? AND reason = ?
					  AND status IN ('pending', 'done', 'surfaced') LIMIT 1
				`);
				for (const mp of (Array.isArray(parsed.missedPending) ? parsed.missedPending : []).slice(0, 3)) {
					const hours = Number(mp.dueInHours);
					if (!Number.isFinite(hours) || hours <= 0) continue;
					const reasonText = String(mp.reason ?? '').trim();
					if (reasonText === '' || dupCheck.get(ownerId, reasonText) !== undefined) continue; // 去重
					const dueAt = nowVirtual + hours * 3600_000;
					const p = this.getConfig().proactive ?? {};
					if (ownerId === (p.targets?.masterCanonicalId ?? 'user:master')) {
						const source = byId.get(Number(mp.memoryId));
						const target = this.masterChannel(p);
						if (source?.channel !== 'qq-private' || target !== 'private:' + String(this.getConfig().masterQqUin ?? '') || source.channel_id !== target) continue;
						this.db.prepare(`INSERT INTO pending (owner_id,channel,channel_id,due_at,reason,created_at,origin,source_memory)
							SELECT ?, 'qq-private', ?, ?, ?, ?, 'dream', ? WHERE NOT EXISTS
							(SELECT 1 FROM pending WHERE owner_id=? AND origin='dream' AND source_memory=?)`)
							.run(ownerId, target, dueAt, source.content, nowVirtual, source.id, ownerId, source.id);
						continue;
					}
					// 只挑可投递的聊天渠道作为待办目标（避免 companion/room/desktop-pet 记忆把提醒落到不可达端点）
					const last = this.db.prepare(`
						SELECT channel, channel_id FROM memory WHERE owner_id = ?
						  AND channel IN ('qq-private', 'bili-private', 'qq-group') AND channel_id != ''
						ORDER BY created_at DESC LIMIT 1
					`).get(ownerId) ?? (person?.qq_uin
						? { channel: 'qq-private', channel_id: `private:${person.qq_uin}` }
						: person?.bili_uid
							? { channel: 'bili-private', channel_id: `bili:${person.bili_uid}` }
							: null);
					this.db.prepare(`
						INSERT INTO pending (character_id, owner_id, channel, channel_id, due_at, reason, status, created_at, origin)
						VALUES ('${CHARACTER_ID}', ?, ?, ?, ?, ?, 'pending', ?, 'dream')
					`).run(ownerId, last?.channel ?? 'qq-private', last?.channel_id ?? '', dueAt,
						reasonText, nowVirtual);
					// 新登记的待办要重新挂闹钟，否则要等下一轮 tick 才发现它（#80）
					this.armPendingAlarm();
				}
				// 合并重复：同义不同字的近期记忆留最新那条，旧的标 outdated + invalid_kind='superseded'（不删，可恢复）。
				// 必须在 outdated / corrected 之前执行，且排除本轮 doomed 行，避免把要失效的行选作 keep。
				const doomed = new Set();
				for (const o of [
					...(Array.isArray(parsed.outdated) ? parsed.outdated : []),
					...(hasTranscript && Array.isArray(parsed.corrected) ? parsed.corrected : [])
				]) {
					const n = Number(o?.id);
					if (Number.isInteger(n)) doomed.add(n);
				}
				const mergedAway = new Set();
				const liveRowStmt = this.db.prepare("SELECT id, owner_id, status, valid_to, kind, content, visibility, channel, channel_id, about, created_at, importance, COALESCE(importance_locked, 0) AS importance_locked FROM memory WHERE id = ?");
				const snapshotUnchanged = (snap, live, { requireMutable = false } = {}) => {
					if (!live || live.status !== 'active' || live.valid_to !== null) return false;
					if (requireMutable && ((live.importance ?? 1) >= 5 || Number(live.importance_locked) === 1)) return false;
					return live.owner_id === snap.owner_id
						&& Number(live.created_at) === Number(snap.created_at)
						&& live.content === snap.content
						&& String(live.visibility ?? 'normal') === String(snap.visibility ?? 'normal')
						&& String(live.channel ?? '') === String(snap.channel ?? '')
						&& String(live.channel_id ?? '') === String(snap.channel_id ?? '')
						&& String(live.kind ?? '') === String(snap.kind ?? '')
						&& String(live.about ?? '') === String(snap.about ?? '');
				};
				// 周记来源迁移守卫：weekly_source 有 UNIQUE(source_id)。若 victim 和 keep 属于不同周记、
				// 不同自然周（防止把上周周记改指到本周记忆而吞掉本周周记素材）、或双方可见性/渠道不一致，拒绝合并该条。
				const canRepointWeekly = (victim, keep) => {
					if (String(victim.visibility ?? 'normal') !== String(keep.visibility ?? 'normal')) return { ok: false, sums: [] };
					const victimSums = this.db.prepare('SELECT summary_id FROM weekly_source WHERE source_id = ?').all(victim.id);
					if (victimSums.length === 0) return { ok: true, sums: [] };
					if (victimSums.length > 1) return { ok: false, sums: victimSums };
					if (weekStart(Number(victim.created_at)) !== weekStart(Number(keep.created_at))) {
						return { ok: false, sums: victimSums };
					}
					if (String(victim.channel ?? '') !== String(keep.channel ?? '') || String(victim.channel_id ?? '') !== String(keep.channel_id ?? '')) {
						return { ok: false, sums: victimSums };
					}
					const keepSums = this.db.prepare('SELECT summary_id FROM weekly_source WHERE source_id = ?').all(keep.id);
					if (keepSums.length > 0 && keepSums.some((s) => s.summary_id !== victimSums[0].summary_id)) {
						return { ok: false, sums: victimSums };
					}
					return { ok: true, sums: victimSums };
				};
				const repointWeekly = (victimId, keepId, sums) => {
					if (sums.length === 0) return;
					this.db.prepare('DELETE FROM weekly_source WHERE source_id = ?').run(victimId);
					const ins = this.db.prepare('INSERT OR IGNORE INTO weekly_source (summary_id, source_id) VALUES (?, ?)');
					for (const s of sums) ins.run(s.summary_id, keepId);
				};
				for (const group of (Array.isArray(parsed.duplicates) ? parsed.duplicates : []).slice(0, 3)) {
					if (!Array.isArray(group)) continue;
					const rows = [];
					for (const raw of group) {
						const row = byId.get(Number(raw));
						if (row === undefined) continue;
						if (!['fact', 'event', 'feeling'].includes(String(row.kind))) continue;
						if ((row.importance ?? 1) >= 5 || Number(row.importance_locked ?? 0) === 1) continue;
						if (doomed.has(row.id) || mergedAway.has(row.id)) continue;
						if (rows.some((x) => x.id === row.id)) continue;
						if (rows.length > 0 && String(rows[0].about ?? '') !== String(row.about ?? '')) continue;
						rows.push(row);
					}
					if (rows.length < 2 || rows.length > 4) continue;
					rows.sort((a, b) => (b.created_at - a.created_at) || (b.id - a.id));
					const keep = rows[0];
					const liveKeep = liveRowStmt.get(keep.id);
					if (!snapshotUnchanged(keep, liveKeep)) continue;
					for (const old of rows.slice(1)) {
						if (mergedDupes.length >= 6) break;
						const liveOld = liveRowStmt.get(old.id);
						if (!snapshotUnchanged(old, liveOld, { requireMutable: true })) continue;
						const wk = canRepointWeekly(liveOld, liveKeep);
						if (!wk.ok) continue;
						repointWeekly(old.id, keep.id, wk.sums);
						const r = this.db.prepare("UPDATE memory SET status = 'outdated', invalid_kind = 'superseded', valid_to = ?, superseded_by = ?, updated_at = ? WHERE id = ? AND status = 'active' AND valid_to IS NULL AND importance < 5 AND COALESCE(importance_locked, 0) = 0")
							.run(nowVirtual, keep.id, nowVirtual, old.id);
						if (r.changes === 0) continue;
						this.db.prepare('DELETE FROM vec WHERE memory_id = ?').run(old.id);
						mergedAway.add(old.id);
						mergedDupes.push({ id: old.id, by: keep.id, content: String(old.content ?? '').slice(0, 80) });
					}
				}
				// 被推翻的旧记忆：只认这批里有的编号，新的必须比旧的晚，且提交前复核快照未变
				for (const o of (Array.isArray(parsed.outdated) ? parsed.outdated : [])) {
					if (outdated.length >= 3) break;
					const old = byId.get(Number(o?.id));
					const by = byId.get(Number(o?.by));
					if (!old || !by || old.id === by.id || mergedAway.has(old.id) || mergedAway.has(by.id) || by.created_at < old.created_at || (old.importance ?? 1) >= 5 || Number(old.importance_locked ?? 0) === 1) continue;
					if (!snapshotUnchanged(old, liveRowStmt.get(old.id), { requireMutable: true })) continue;
					if (!snapshotUnchanged(by, liveRowStmt.get(by.id))) continue;
					const r = this.db.prepare("UPDATE memory SET status = 'outdated', invalid_kind = 'superseded', valid_to = ?, superseded_by = ?, updated_at = ? WHERE id = ? AND status = 'active' AND importance < 5 AND COALESCE(importance_locked, 0) = 0")
						.run(nowVirtual, by.id, nowVirtual, old.id);
					if (r.changes === 0) continue;
					this.db.prepare('DELETE FROM vec WHERE memory_id = ?').run(old.id);
					outdated.push({ id: old.id, by: by.id, reason: String(o.reason ?? '').slice(0, 80), content: old.content.slice(0, 80) });
				}
				// 记错的旧记忆（从来没真过）：仅在本轮实际提供了聊天原文复核时才接受，避免无依据触发 30 天墓碑
				if (hasTranscript) {
					for (const o of (Array.isArray(parsed.corrected) ? parsed.corrected : [])) {
						if (corrected.length >= 3) break;
						const old = byId.get(Number(o?.id));
						if (!old || mergedAway.has(old.id) || (old.importance ?? 1) >= 5 || Number(old.importance_locked ?? 0) === 1) continue;
						if (!snapshotUnchanged(old, liveRowStmt.get(old.id), { requireMutable: true })) continue;
						const r = this.db.prepare("UPDATE memory SET status = 'outdated', invalid_kind = 'corrected', valid_to = ?, updated_at = ? WHERE id = ? AND status = 'active' AND importance < 5 AND COALESCE(importance_locked, 0) = 0")
							.run(nowVirtual, nowVirtual, old.id);
						if (r.changes === 0) continue;
						this.db.prepare('DELETE FROM vec WHERE memory_id = ?').run(old.id);
						corrected.push({ id: old.id, reason: String(o.reason ?? '').slice(0, 80), content: old.content.slice(0, 80) });
					}
				}
				// relation_stage 演进（审查 #05）：Dream 建议 + 互动计数/情绪均值兜底
				if (person !== undefined) {
					const stageRank = { stranger: 0, acquaintance: 1, friend: 2, close: 3 };
					let next = parsed.suggestedRelationStage;
					if (next === null || !(next in stageRank)) {
						const avgEmotion = recent.reduce((s, m) => s + (m.emotion ?? 0), 0) / recent.length;
						const count = person.interaction_count ?? 0;
						if (count >= 50 && avgEmotion >= 0.5) next = 'friend';
						else if (count >= 10 && avgEmotion >= 0) next = 'acquaintance';
					}
					if (next !== null && next in stageRank && stageRank[next] > stageRank[person.relation_stage] && Number(person.stage_locked ?? 0) !== 1) {
						// 好感跟着抬到新阶段的起点，免得下次结算又降回去
						this.db.prepare(
							'UPDATE person SET relation_stage = ?, affinity = MAX(COALESCE(affinity, 0), ?), affinity_at = ? WHERE canonical_id = ?'
						).run(next, stageBase(next), nowVirtual, person.canonical_id);
					}
				}
				this.db.exec('COMMIT');
			} catch (error) {
				this.db.exec('ROLLBACK');
				throw error;
			}
			// 印象：新格式按栏合并（主人写的栏不动）；老格式（一段话）照旧
			let profileText = '';
			if (writeProfile && parsed.profileFields && typeof parsed.profileFields === 'object') {
				const before = getProfile(this.db, ownerId)?.text ?? '';
				const merged = mergeProfileFields(this.db, ownerId, parsed.profileFields, 'dream');
				if (merged && merged.text !== before) profileText = merged.text;
			} else if (typeof parsed.profile === 'string') {
				profileText = parsed.profile.trim();
				if (writeProfile && profileText !== '') setProfile(this.db, ownerId, { text: profileText, by: 'dream', updatedAt: Date.now() });
			}
			// 只给本次从纯本人材料新生成的印象标记。旧印象、混合更新和导入不会被追认。
			if (profileText && scope.isOwnerCurrent?.()) {
				const saved = getProfile(this.db, ownerId);
				if (saved?.by === 'dream') setKv(this.db, 'profile.' + ownerId, { ...saved, ownerKey });
			}
			// 久不联系淡下来的好感落账（可能降一级）；生日临近就登记祝福
			if (person !== undefined) {
				try { settleAffinity(this.db, person.canonical_id, 0, nowVirtual); } catch { /* 老库没有列 */ }
				try {
					if (ownerId !== (this.getConfig().proactive?.targets?.masterCanonicalId ?? 'user:master')) ensureBirthdayPending(this.db, ownerId, name, nowVirtual);
				} catch { /* 不要紧 */ }
			}
			if (outdated.length > 0 || corrected.length > 0 || mergedDupes.length > 0 || (writeProfile && profileText !== '')) {
				const logs = getKv(this.db, 'dream.log', []) ?? [];
				// transcriptLines：这次带了几行原文（0 = 没带）。
				// 没有这个数，从外面根本看不出「对照原文」到底生效了没有 ——
				// 加了开关却没观测点，是上次表情包那轮踩过的坑。
				logs.unshift({
					at: Date.now(), ownerId, name, outdated, corrected, merged: mergedDupes,
					profile: writeProfile && profileText !== '',
					transcriptLines: transcriptLines === '' ? 0 : transcriptLines.split('\n').length,
				});
				setKv(this.db, 'dream.log', logs.slice(0, 50));
			}
			// 整理完成：推进水位 + 重置空闲计时
			setKv(this.db, `dream.watermark.${ownerId}`, Math.max(...recent.map((m) => m.id)));
			this.lastInteractionVirtualMs.set(ownerId, nowVirtual);
		} catch (error) {
			this.log('error', `[fish-soul] Dream(${ownerId}) 异常：${String(error instanceof Error ? error.message : error)}`);
		} finally {
			this.dreamControllers.delete(ownerId);
			this.isDreamRunning = false;
		}
	}

	/** 此刻的状态（gateway 判断"睡着了就别插话"用）：'sleeping' | 'busy' | 'free' | … | null。 */
	availability() {
		try { return this.stateSnapshot().today.currentSlot?.availability ?? null; } catch { return null; }
	}

	routinePilot() {
		const cfg = this.getConfig().routines;
		const window = item => item?.start && item.end ? [item.start, item.end] : [];
		return { mode: cfg?.mode ?? 'off', morning: window(cfg?.workdayWakeup), evening: window(cfg?.eveningWinddown),
			observation: cfg?.mode === 'shadow' ? this.routineObservation?.summary() : undefined,
			recent: cfg ? routineReview(this.db) : [] };
	}

	/** 路由 /life/state 的状态快照。 */
	stateSnapshot() {
		const parts = this.clock.getRoleDateParts();
		const day = this.db.prepare(
			`SELECT * FROM day WHERE character_id = '${CHARACTER_ID}' AND date = ?`
		).get(parts.dateStr);
		let plan = null;
		try { plan = day !== undefined ? JSON.parse(day.plan_json) : null; } catch { plan = null; }
		const slot = day !== undefined ? this.currentSlot(day, parts) : null;
		return {
			clock: {
				virtualNowMs: this.clock.now(),
				virtualIsoLocal: `${parts.dateStr} ${pad2(parts.hour)}:${pad2(parts.minute)}:00`,
				virtualDate: parts.dateStr,
				timeScale: this.clock.scale,
				isAccelerated: this.clock.scale > 1,
				realCooldownRemainingSec: Math.max(0, Math.ceil((PROACTIVE_REAL_COOLDOWN_MS - (Date.now() - (this.lastProactiveReal.get('qq') ?? 0))) / 1000))
			},
			today: {
				characterId: CHARACTER_ID,
				date: parts.dateStr,
				dailyMoodTone: plan?.dailyMoodTone ?? null,
				currentSlot: slot ?? null,
				scheduleSummary: plan?.schedule ?? [],
				proactiveCount: day?.proactive_count ?? 0,
				lastProactiveAt: day?.last_proactive_at ?? null,
				locks: { isTickRunning: this.isTickRunning, isDreamRunning: this.isDreamRunning }
			},
			ownerSocial: (() => {
				const stats = this.db.prepare(`SELECT count(*) FILTER (WHERE receipt_real_at > ?) AS n, max(receipt_real_at) AS last
					FROM pending WHERE character_id='${CHARACTER_ID}' AND owner_id=? AND origin='share' AND status='done'`)
					.get(Date.now() - 86400_000, this.getConfig().proactive?.targets?.masterCanonicalId ?? 'user:master');
				const pause = getKv(this.db, 'owner.social.topic-pause', {});
				const p = this.getConfig().proactive ?? {};
				const max24h = p.enabled === false || p.shareVideos === false || Number(p.shareMaxPerDay ?? 1) < 1 ? 0 : 1;
				return { confirmed24h: stats.n, max24h, lastSentRealAt: stats.last, suspendedUntil: pause.until ?? 0, mutedTopics: pause.terms?.length ?? 0, quietAfterChatMinutes: 15 };
			})(),
			idleProactive: { count: this.idleStreak?.count ?? 0, maxPerStreak: this.idleMax() },
			casualProactive: casualStatusSnapshot(this.db, this.getConfig().proactive),
			proactiveConfig: this.getConfig().proactive ?? {}
		};
	}
}
