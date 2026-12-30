import { civilDate, localTimeLabel, localTimeZone } from './civil-time.js';
import { createHash } from 'node:crypto';
import { namedRoomTime, roomRuleTime } from './room-reminder-time.js';
import { pinnedReminderTarget, scheduleSession } from './reminder-targets.js';
import { localMessageBody } from '@zhaoyue-soul/shared/channel-hints';
import { qqDocument } from '@zhaoyue-soul/shared/qq-document';
import { ownerAnchor } from './session-binding.js';
import { matchesOwnerAudience } from './owner-relationship.js';
import { SOURCE_QQ, SOURCE_BILI, SOURCE_DESKTOP_PET, SOURCE_ROOM_VOICE } from './gateway-constants.js';
export { ownerAnchor, independentOwnerAgent } from './session-binding.js';

const sources = new Map([
	['user', 'dsh'], [SOURCE_QQ, 'qq-private'], [SOURCE_BILI, 'bili-private'],
	[SOURCE_DESKTOP_PET, 'desktop-pet'], [SOURCE_ROOM_VOICE, 'room']
]);

export const toolOriginFor = kind => sources.get(kind) ?? 'blocked';

export function ownerChatMatches(gateway, anchor, channelId) {
	if (!anchor || !gateway.isMasterChannel(channelId) || !/^(?:private|bili):\d+$/.test(channelId)) return false;
	const targetId = channelId.split(':')[1];
	const chat = { channelId, chatType: 'private', targetId, userId: targetId };
	const mapped = gateway.sessionOwnerChat ? gateway.sessionOwnerChat(chat)?.channelId : channelId;
	return mapped === anchor && (ownerAnchor(gateway, anchor) || (anchor === channelId && anchor.startsWith('bili:')));
}

// Check the admitted message and speaker. The caller separately verifies the
// physical destination, which can differ from the model's owner anchor.
// A matching inbox receipt only proves input provenance. The tool policy
// separately denies Bilibili calls, including follow-ups on this session.
export function matchesOwnerInbox(gateway, row, claim, session, recall) {
	if (!row || !claim?.human || claim.room || claim.replyOnly || claim.otherQq || claim.mixedLocal ||
		claim.bindingId !== row.id || !session?.recallInboundId || session.proactive ||
		recall?.session !== session || recall.turn !== claim.turn || !matchesOwnerAudience(claim.audience, session) ||
		gateway.isPaused(claim.audience)) return false;
	const speaker = session.speakers[0];
	if (session.channel === 'bili-private') {
		const cfg = gateway.biliConfig();
		const receipt = claim.biliReceipt;
		return Boolean(claim.sourceKind === SOURCE_BILI && cfg.enabled && cfg.autoReply && cfg.masterUid &&
			claim.audience === 'bili:' + cfg.masterUid && speaker.userId === cfg.masterUid &&
			speaker.person?.bili_uid === cfg.masterUid && session.recallPayloadId &&
			receipt?.turn === claim.turn && receipt.bindingId === row.id && receipt.id === session.recallPayloadId);
	}
	if (session.channel !== 'qq-private' || (claim.sourceKind && claim.sourceKind !== SOURCE_QQ)) return false;
	const master = gateway.masterQq();
	return Boolean(master && gateway.qqConfig().enabled && claim.audience === 'private:' + master &&
		(!speaker.userId || speaker.userId === master) && (!speaker.person?.qq_uin || speaker.person.qq_uin === master));
}

const ttl = 15 * 60_000;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const marker = '【QQ提醒】';
// Only a single, affirmative command addressing the previous voice task
// can authorize deletion. The ledger separately checks task ID and age.
const deleteCommand = (verb, target) => new RegExp('^(?:请你?|麻烦你?)?(?:帮我)?(?:' +
	verb + target + '|(?:把|将)?' + target + verb + ')(?:吧)?[。.!]?$');
const directDelete = deleteCommand('(?:取消(?:掉)?|撤[回掉销]|删[除掉]?)',
	'(?:(?:刚才|刚刚)(?:(?:设(?:置)?|建|定)(?:好)?)?的?(?:那(?:一|1)?条|那个)?|上(?:一|1)?条)(?:语音)?(?:提醒|闹钟|日程)');
// Keep "取消刚才那条", but "撤回上一条" on its own could mean a chat message.
const shortDelete = deleteCommand('取消(?:掉)?', '(?:(?:刚才|刚刚)那(?:一|1)?条|上(?:一|1)条)');
const removeCue = /取消|撤[回掉销]|删[除掉]?|作废|去掉|清掉|移除/;
const removalReceipt = new RegExp('(?:' + removeCue.source + ')(?:[了好完过啦掉]|成功|.?(?:[。,.!]|$))');
const reminderRef = /提醒|闹钟|日程|定时|任务|刚才|刚刚|[上前](?:一|1)?[条个]|[这那](?:一|1)?[条个]|之前的/;
const stopCue = /(?:请勿|不要|不用|不想|不再|不必|不需要|无需|别|甭|勿)(?:再|继续|给我|帮我|来|一直|老是|去|定时|设置?|发送?)*(?:催|提醒|叫我|喊我|闹钟|日程)|(?:提醒|闹钟|日程|刚才那[个条]|上一条)(?:就)?(?:算了|不用了|不要了|别动|别改)/;
const reported = /[「『“”」』]|(?:我妈|我爸|同事|朋友|别人|老师|客户|他说|她说|他们).{0,12}(?:说|让|叫|提醒)|(?:比如|举例|假设|如果|要是|万一|转述|以前|昨天|刚才我说过)(?:.{0,10})(?:设|定|叫我|提醒)/;
const explicitNegation = /(?:不(?:要|想|用|再|必|需要)|无需|(?<!特)别|甭|勿)(?!忘)[^。！？!?]*(?:设|定|提醒|提个醒|闹钟|日程)/;
const reminderCue = /提醒|提个醒|闹钟|日程|定时|叫我|喊我|改到|改成|改一下|往后|往前/;
const exactTime = /\d{1,2}[:：]\d{2}|[\d零〇一二三四五六七八九十两]+\s*[点时](?!候)|[\d一二三四五六七八九十两半]+\s*(?:个?小时|分钟?|秒)(?:钟)?(?:后|以后|之后)/;
const digest = value => createHash('sha256').update(String(value ?? '').normalize('NFKC').trim()).digest('hex');

export function reminderClaim(previous, turn, message, master, verifyRoom) {
	const src = message?.source ?? {};
	const id = String(message?.id ?? '');
	const text = qqDocument(src)?.directText ??
		(message?.content ?? []).filter(b => b?.type === 'text').map(b => b.text).join('\n');
	let origin = 'other', verified = false;
	if (message?.role === 'user' && Number.isSafeInteger(turn)) {
		if (src.kind === SOURCE_QQ && master && src.chatType === 'private' &&
			src.channelId === 'private:' + master && String(src.userId) === master &&
			Array.isArray(src.speakers) && src.speakers.length > 0 && src.speakers.every(s => String(s?.userId) === master)) {
			origin = 'qq';
			verified = true;
		} else if (src.kind === SOURCE_ROOM_VOICE && uuid.test(id) && id === src.rpcId) {
			origin = 'room';
			const a = src.voiceAuth;
			verified = Boolean(message.content?.length === 1 && message.content[0]?.type === 'text' &&
				typeof message.content[0].text === 'string' && a?.verified === true && a.after === undefined &&
				Number.isFinite(a.score) && a.score >= 0.60 && a.score <= 1 &&
				verifyRoom?.(id, a, text));
		}
	}
	if (previous?.turn === turn && (previous.origin !== origin || previous.verified !== verified ||
		(origin === 'room' && previous.requestId !== id))) return { origin: 'mixed', verified: false, turn };
	const spoken = localMessageBody(src.kind, text);
	return { origin, verified, requestId: id, turn, text: spoken, ...(origin === 'room' ? {receivedAt:Date.now()} : {}) };
}

function cancellation(text, persona) {
	if (typeof text !== 'string') return '';
	const s = text.normalize('NFKC').replace(/[ \t]+/g, '');
	const name = String(persona ?? '').normalize('NFKC').replace(/[ \t]+/g, '');
	// Treat only the configured name as a literal vocative. A negative or
	// reported instruction must never become an affirmative delete command.
	const command = [...name].length >= 2 && s.startsWith(name) && !reported.test(s) && !explicitNegation.test(s) &&
		!stopCue.test(s) && !removeCue.test(name) ? s.slice(name.length).replace(/^,/, '') : s;
	if (directDelete.test(command) || shortDelete.test(command)) return 'delete';
	if (stopCue.test(s)) {
		// A request for space is conversational. Keep the write veto, but let
		// an ordinary response through unless a separate task is also involved.
		const hard = removeCue.test(s) || exactTime.test(s) || /改到|改成|改一下|往后|往前/.test(s) ||
			/定时|闹钟|日程|任务|[上前这那](?:一|1)?条|刚才那个|之前的提醒/.test(s);
		return hard ? 'hold' : 'soft';
	}
	const match = removeCue.exec(s);
	if (!match) return '';
	const before = s.slice(0, match.index), after = s.slice(match.index + match[0].length);
	// "提醒我取消订阅" names the errand. It is still a normal creation,
	// provided no reminder target or second cancellation follows.
	if (/(?:提醒我|叫我|喊我)(?:记得|去)?$/.test(before) && /^[\p{L}\d]/u.test(after) &&
		!/[?吗么呢]|^(?:它|所有|全部|一下|掉|了|吧)/.test(after) &&
		!reminderRef.test(after) && !removeCue.test(after) && !/改到|改成|改一下/.test(after)) return '';
	return reminderRef.test(s) || /改到|改成|改一下/.test(s) || reminderCue.test(s) ||
		/^(?:它|所有|全部|掉|了|吧|吗|呢|一下|可以吗|行吗|好吗)*(?:[?!。.,\n]|$)/.test(after) ? 'hold' : '';
}

function claimsScheduleChange(answer, named) {
	const raw = String(answer ?? '').normalize('NFKC').trim();
	// Pure clarifying questions without completion claims should pass through intact.
	const nonQuestions = raw.split(/(?<=[。！？!?])\s*/).filter(seg => {
		const t = seg.replace(/\s+/g, '');
		if (!t) return false;
		if (!/[?？]$/.test(t)) return true;
		return /(?:已(?:经)?|设好|定好|建好|改好|取消[了完掉]|删[了掉]|会发你QQ)/i.test(t);
	}).join('');
	const s = nonQuestions.replace(/\s+/g, '');
	if (!s) return false;
	const task = /定时|提醒|闹钟|日程|任务/;
	const change = /设置?|修改|改到|改成|改为|调整|新建|建好|安排好|关[掉了]|停[掉了]|关闭|暂停|清空|没了/;
	// “取消订阅”可以是闲聊。只有涉及提醒或声称已经办妥时才代为澄清。
	return removalReceipt.test(s) || (removeCue.test(s) && reminderRef.test(s)) || (task.test(s) && change.test(s)) ||
		/(?:设(?:置)?|定|改|调整|建)(?:好|妥|完|成功)|(?:已(?:经)?|给你|替你|帮你).{0,10}(?:设|定|改|调整|建|安排|关|停|清空|办好|搞定|处理好)/.test(s) ||
		/(?:会|再)发你QQ/i.test(s) || ((named || exactTime.test(s)) && /提醒你|叫醒?你|喊你/.test(s));
}

// 各处共用同一种说法判断否定、转述和取消，原始文本仍用于验声核对。
const reminderText = text => text?.replace(/[给帮]我提个醒/g, '提醒我');

// Keep the ledger's operation names across upgrades, including prior creations
// that can still be corrected or cancelled within the voice window.
function operation(name, args) {
	if (name !== 'schedule_edit') return name;
	if (args.action === 'update') return 'schedule_update';
	if (args.action === 'delete') return 'schedule_delete';
}

function writeVeto(text, cancel) {
	const s = reminderText(text);
	if (!s) return 'hold';
	if (cancel === 'hold' || cancel === 'soft') return cancel;
	if (cancel === 'delete') return '';
	if (reported.test(s) || explicitNegation.test(s)) return 'veto';
	return '';
}

export class RoomReminderLedger {
	constructor(db, personaName = () => undefined) {
		this.personaName = personaName;
		this.db = db;
		db.exec(`CREATE TABLE IF NOT EXISTS room_reminder_action (
			id INTEGER PRIMARY KEY, session TEXT NOT NULL, request TEXT NOT NULL, operation TEXT NOT NULL,
			status TEXT NOT NULL, task TEXT NOT NULL DEFAULT '', topic TEXT NOT NULL DEFAULT '',
			scheduled TEXT NOT NULL DEFAULT '', at INTEGER NOT NULL);
			CREATE INDEX IF NOT EXISTS room_reminder_action_recent ON room_reminder_action(session, at);`);
	}

	recent(session) {
		return this.db.prepare('SELECT * FROM room_reminder_action WHERE session=? AND at>=? ORDER BY id DESC')
			.all(session, Date.now() - ttl);
	}

	// Decides whether bridge.mjs should hold streaming TTS until turn/end so an unverified
	// or failed schedule tool cannot leak a premature spoken confirmation.
	observe(session, id, text) {
		const rows = this.recent(session);
		if (rows.some(r => r.request === id)) return true;
		const s = reminderText(text) ?? '';
		if (!s) return false;
		if (cancellation(s, this.personaName()) || reminderCue.test(s)) return true;
		return Boolean(this.lastTask(rows) && (exactTime.test(s) || /改|换|推迟|提前|不对|不是/.test(s)));
	}

	noteAttempt(session, id, name) {
		if (!this.recent(session).some(r => r.request === id)) this.write(session, id, 'request', 'attempted', '', name);
	}

	write(session, id, op, status, task = '', topic = '', scheduled = '') {
		this.db.prepare('DELETE FROM room_reminder_action WHERE at<?').run(Date.now() - 24*3600_000);
		return Number(this.db.prepare('INSERT INTO room_reminder_action(session, request, operation, status, task, topic, at, scheduled) VALUES(?,?,?,?,?,?,?,?)')
			.run(session, id, op, status, task, topic, Date.now(), scheduled).lastInsertRowid);
	}

	lastTask(rows) {
		// A newer create attempt (even if failed) starts a new boundary so "取消刚才那条" never falls back to an older reminder.
		const created = rows.find(r => r.operation === 'schedule_create' && r.status !== 'attempted');
		if (!created || created.status !== 'saved') return undefined;
		if (!rows.some(r => r.task === created.task && r.operation === 'schedule_delete' && r.status === 'saved')) return created;
	}

	reason(session, claim, name, args, namedTimes, plan) {
		name = operation(name, args);
		const rows = this.recent(session);
		const op = rows.find(r => r.request === claim.requestId && r.operation !== 'request');
		if (op && ['pending','unknown','saved'].includes(op.status)) return '这一句话已有操作或回执待核实，请勿重复操作。';
		if (!['schedule_create', 'schedule_update', 'schedule_delete'].includes(name)) return '房间内不能查看提醒清单。';
		if (rows.some(r => r.status === 'pending' || r.status === 'unknown')) return '上一次语音操作的结果待核实，请在 Web 主会话核对后再操作。';
		const prior = rows.filter(r => r.request !== claim.requestId);
		const latest = this.lastTask(prior);
		const normalized = reminderText(claim.text);
		const cancel = cancellation(normalized, this.personaName());
		const veto = writeVeto(claim.text, cancel);
		if (veto === 'hold' || veto === 'soft') return '本句未明确要求取消上一条语音提醒，不得新增、修改或删除定时提醒。';
		if (veto === 'veto') return '本句明确否定或转述了提醒，不执行提醒写入。';
		if (cancel === 'delete' && name !== 'schedule_delete') return '本人要取消提醒。';
		if (name === 'schedule_delete' && cancel !== 'delete') return '本人没有明确要求取消刚才那条语音提醒。';
		if ((name === 'schedule_create' || args.prompt !== undefined) && !String(args.prompt ?? '').startsWith(marker)) {
			return '提醒正文请以【QQ提醒】开头，再调用工具。';
		}
		if (['cron','every_seconds','weekly','daily','at','after_seconds','active'].some(key => args[key] !== undefined)) {
			return '房间语音只能设置单次 QQ 提醒，重复提醒请在 Web 主会话设置。';
		}
		if (name === 'schedule_create' || name === 'schedule_update') {
			const now = Date.now();
			const receivedAt = claim.receivedAt ?? now;
			// A period-only edit retains the date of the latest confirmed write.
			const last = name === 'schedule_update' && latest?.task === args.id
				? prior.find(r => r.task === args.id && r.status === 'saved' && r.scheduled) : null;
			const previous = Date.parse(last?.scheduled);
			const named = namedRoomTime(claim.text, receivedAt, namedTimes, Number.isFinite(previous) ? civilDate(previous) : undefined);
			if (named) {
				if (!named.time) return '本人只说了' + named.word + '，但该时段的提醒时间尚未配置，请先追问具体几点，不要创建或修改提醒。';
				if (named.error || !Number.isFinite(named.target)) return named.error ?? '请先与本人确认日期和具体几点，再设定提醒。';
				if (named.target <= now) return '提醒时刻已过，请向本人确认新时间。';
			}
			const time = roomRuleTime(args.rrule, claim.text, receivedAt, now);
			if (time.error) return named
				? '本人只说了' + named.word + '，按本人设定该时段为 ' + named.time + '（' + localTimeLabel() + '）。' + time.error
				: time.error;
			if (named && time.target !== named.target) {
				return '本人只说了' + named.word + '，按本人设定该时段为 ' + named.time + '（' + localTimeLabel() +
					'）。工具时间与设定不符，请按设定时间重新设置（本次未' + (name === 'schedule_create' ? '创建' : '修改') + '提醒）。';
			}
			if (plan) Object.assign(plan, time);
		}
		if (name === 'schedule_create') {
			const sameTopic = rows.some(r => r.operation === 'schedule_create' && r.topic === digest(args.title) && r.status === 'saved' &&
				!rows.some(later => later.task === r.task && later.operation === 'schedule_delete' && later.status === 'saved'));
			if (sameTopic) return '刚建的提醒仍在，请用 schedule_edit 的 update 更正原任务。';
		} else if (!latest || latest.task !== args.id) {
			return '语音只能修改或取消最近 15 分钟内刚用语音创建的那条提醒。其他提醒请在 Web 主会话管理。';
		}
		return undefined;
	}

	async execute(session, claim, exec, next, namedTimes) {
		let id;
		const op = operation(exec.name, exec.arguments);
		const plan = {};
		this.db.exec('BEGIN IMMEDIATE');
		try {
			const denial = this.reason(session, claim, exec.name, exec.arguments, namedTimes, plan);
			if (denial) {
				this.db.exec('ROLLBACK');
				return { isError: true, content: [{ type: 'text', text: denial }], error: { message: denial } };
			}
			if (plan.rrule) exec.arguments = Object.freeze({ ...exec.arguments, rrule: plan.rrule });
			id = this.write(session, claim.requestId, op, 'pending', String(exec.arguments.id ?? ''), digest(exec.arguments.title));
			this.db.exec('COMMIT');
		} catch (error) {
			this.db.exec('ROLLBACK');
			throw error;
		}
		// A process crash between these stores leaves a pending receipt. Never replay an uncertain write.
		let status = 'unknown', task = String(exec.arguments.id ?? ''), at = '';
		try {
			const result = await next();
			const value = result?.value;
			const confirmed = op === 'schedule_delete' ? value?.deleted === true :
				value?.kind === 'rrule' && value.status === 'active' && scheduleSession(value) === session &&
				value.rrule === exec.arguments.rrule.trim().replace('\r\n', '\n') &&
				Date.parse(value.scheduledAt) === plan.target;
			if (value?.id && (op === 'schedule_create' || task === value.id) && confirmed && !value.code && !result.isError) {
				status = 'saved'; task = value.id; at = value.scheduledAt ?? '';
			} else if (value?.code && value.code !== 'internal_error') status = 'failed';
			return result;
		} finally {
			this.db.prepare('UPDATE room_reminder_action SET status=?,task=?,scheduled=? WHERE id=?').run(status,task,at,id);
		}
	}

	hint(session, claim) {
		const normalized = reminderText(claim.text);
		const cancel = cancellation(normalized, this.personaName());
		if (cancel === 'soft') return '顺着他的话聊，不催促，不调用日程工具，也不要声称改动了定时提醒。';
		if (cancel === 'hold' || writeVeto(claim.text, cancel) === 'veto') return '本句未授权改动定时提醒。不要调用日程工具或声称已操作。';
		const rows = this.recent(session);
		const prior = rows.filter(r => r.request !== claim.requestId);
		if (!prior.length) return '';
		if (prior.some(r => ['unknown','pending'].includes(r.status))) return '上次语音操作回执待核实，请用户在 Web 主会话核实，勿重建。';
		const task = this.lastTask(prior);
		if (cancel === 'delete') return task ? '仅可取消刚建的语音提醒 ' + task.task + '，等成功回执再确认。' :
			'无可取消的近期语音提醒，不得新建或修改。';
		if (task) return '近期本人语音刚建单 ' + task.task + '。改口时用此 id 改原单，勿重建。';
		return '';
	}

	reply(session, id, text, answer, namedTimes, permitted, qqAddress) {
		const qqReady = !!qqAddress;
		const recent = this.recent(session);
		const rows = recent.filter(r => r.request === id);
		const op = rows.find(r => r.operation !== 'request');
		if (op?.status === 'saved') {
			if (op.operation !== 'schedule_delete' && (!qqReady || pinnedReminderTarget(this.db, op.task) !== qqAddress)) {
				return '提醒已保存，但原 QQ 投递暂不可用，请在 Web 主会话核对。';
			}
			if (String(answer ?? '').trim()) return;
			if (op.operation === 'schedule_delete') return '刚才那条提醒已经取消了。';
			const date = new Intl.DateTimeFormat('zh-CN',{ timeZone:localTimeZone(), month:'long',day:'numeric',hour:'2-digit',minute:'2-digit',hourCycle:'h23' }).format(new Date(op.scheduled));
			return (op.operation === 'schedule_update' ? '改好了，' : '设好了，') + date + ' 会发你 QQ。';
		}
		if (op && ['pending','unknown'].includes(op.status)) return '这次操作的结果还没确认，可以在 Web 主会话核对。';
		if (!op && rows.some(r => r.topic === 'schedule_list' || r.topic === 'schedule_view')) return '完整的提醒清单请在 Web 主会话查看。';
		// Only intervene when no write succeeded yet the model claims a schedule change.
		const named = namedRoomTime(text, Date.now(), namedTimes);
		if (!claimsScheduleChange(answer, named)) return;
		const normalized = reminderText(text);
		const cancel = cancellation(normalized, this.personaName());
		if (cancel === 'delete') return '这次没有确认取消成功，请在 Web 主会话核对。';
		if (cancel === 'hold' || cancel === 'soft' || writeVeto(text, cancel) === 'veto') return '这句话没有改动定时提醒。';
		if ((!permitted || !qqReady) && (rows.length > 0 || reminderCue.test(normalized ?? ''))) return qqReady
			? '这次语音没能设置提醒，你可以在 Web 主会话或 QQ 私聊里交代我。'
			: 'QQ 提醒暂不可用，这次没有设置。你可以在 Web 或桌宠设置本地日程，到点在主会话里查看。';
		const prior = recent.filter(r => r.request !== id);
		if (!op && prior.some(r => ['pending','unknown'].includes(r.status))) return '上次操作的结果还没确认，请先在 Web 主会话核对。';
		if (named && !named.time) {
			return named.word + '还没设默认时间，这次没有设置提醒。具体几点提醒你？';
		}
		if (named?.time) {
			return '这次还没确认设置成功。' + named.word + '默认是' + localTimeLabel() + ' ' + named.time + '，要按这个时间提醒你吗？';
		}
		if (rows.length > 0 || reminderCue.test(normalized ?? '') || this.observe(session, id, text)) {
			return '这次还没有确认设置成功，可以再告诉我准确时间和要提醒的事。';
		}
	}
}
