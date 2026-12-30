import { civilDate as local, civilStamp, shiftDate, zonedTime, wallTimeMs, localTimeZone, localTimeLabel } from './civil-time.js';
// A spoken time is authoritative. Only resolve one unambiguous expression.
// Calendar words use local civil dates. Durations count elapsed seconds.
const digits = '零一二三四五六七八九';
const num = '[0-9零〇一二三四五六七八九十两]{1,8}';
const duration = new RegExp(`(半个?|${num}个半|${num}个?)(小时|分钟?|秒钟?)(?:以|之)?后`, 'g');
const date = new RegExp(`今天|明天|后天|(?:下|本|这)?(?:周|星期)[一二三四五六日天]|[0-9]{4}-[0-9]{2}-[0-9]{2}|(?:${num}年)?${num}月${num}[日号]`, 'g');
const clock = new RegExp(`([0-9]{1,2}):([0-9]{2})(?::([0-9]{2}))?|(${num})[点时](?!候)(?:钟|半|一刻|三刻|(?:${num})分?)?`, 'g');
const periods = /凌晨|早上|上午|中午|下午|晚上/g;
const setting = { 早上:'morning', 上午:'morning', 中午:'noon', 下午:'afternoon', 晚上:'evening' };
const unclear = { error:'请先与本人确认日期和具体几点或多久以后，再设定提醒。' };
const pad = n => String(n).padStart(2, '0');

function number(value) {
	if (/^[0-9]+$/.test(value)) return Number(value);
	const s = value.replaceAll('两','二').replaceAll('〇','零');
	if (/^[一二三四五六七八九]?十[一二三四五六七八九]?$/.test(s)) {
		const [tens, units] = s.split('十');
		return digits.indexOf(tens || '一') * 10 + digits.indexOf(units || '零');
	}
	return /^[零一二三四五六七八九]+$/.test(s) ? Number([...s].map(d => digits.indexOf(d)).join('')) : NaN;
}

function civilDate(word, start) {
	const today = local(start);
	const relative = ['今天','明天','后天'].indexOf(word);
	if (relative >= 0) return shiftDate(today, relative);
	if (/周|星期/.test(word)) {
		const wanted = '一二三四五六日'.indexOf(word.at(-1).replace('天','日'));
		const current = zonedTime(start).dayOfWeek - 1;
		let delta = wanted - current;
		if (word.startsWith('下') || (delta < 0 && !/^[本这]/.test(word))) delta += 7;
		return shiftDate(today, delta);
	}
	let value = word;
	if (word.includes('月')) {
		const [d,m,y] = word.slice(0,-1).split(/[年月]/).reverse().map(number);
		value = `${y ?? today.slice(0,4)}-${pad(m)}-${pad(d)}`;
	}
	const ms = Date.parse(value + 'T00:00:00Z');
	return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === value ? value : null;
}

function normalizedSpeech(text) {
	return text.normalize('NFKC').replace(/\s+/g, '').replace(/,不是(?:今天|明天|后天|(?:周|星期)[一二三四五六日天])。?$/, '')
		.replace(/([今明后])([早晚])/g, (_, d, p) => d + '天' + (p === '早' ? '早上' : '晚上'));
}

// Only the day/period is carried between turns. Never persist the transcript here.
export function spokenRoomTime(text, receivedAt, namedTimes, prior = {}) {
	const s = normalizedSpeech(text);
	const unzoned = localTimeZone() === 'Asia/Shanghai' ? s.replace(/(?:北京|上海|中国)时间/g, '') : s;
	if (/时区|UTC|GMT|美东|美西|时间/i.test(unzoned.replace(/当地时间/g, ''))) return unclear;
	if (/不是|大约|大概|左右|差不多|或|每天|每周|每隔|下下周|下下星期|大后天|往后|往前|(?:至|~)\d{1,2}[:点]/.test(s)) return unclear;
	const spans = [...s.matchAll(duration)];
	const dates = [...s.matchAll(date)];
	// Remove the weekday digit before reading the hour in 周五十点.
	const body = s.replace(date, ' ');
	const words = body.match(periods) ?? [];
	const times = [...body.matchAll(clock)];
	if (spans.length) {
		if (spans.length !== 1 || dates.length || times.length || words.length) return unclear;
		const [, count, unit] = spans[0];
		const prefix = s.slice(0,spans[0].index), suffix = s.slice(spans[0].index + spans[0][0].length);
		if (/小时|分钟|[\d零〇一二三四五六七八九十两]分|秒|天后|周后|[百千万]/.test(prefix + ' ' + suffix) ||
			/[.\d零〇一二三四五六七八九十两]$/.test(prefix)) return unclear;
		const n = count.startsWith('半') ? .5 : number(count.replace(/个半?$/, '')) + (count.endsWith('半') ? .5 : 0);
		const seconds = n * (unit === '小时' ? 3600 : unit.startsWith('分') ? 60 : 1);
		const target = receivedAt + seconds * 1000;
		if (!Number.isSafeInteger(seconds) || seconds <= 0 || !(target < Date.UTC(10000,0,1))) return unclear;
		return { target, seconds };
	}
	if (dates.length > 1 || times.length > 1 || words.length > 1 ||
		/年|月|周|星期|礼拜|[昨前后明今]天|[\d一二三四五六七八九十]+[号日天分]|[百千万]|小时|分钟|秒|点|刻|:/.test(body.replace(clock, ' '))) return unclear;
	if (times.length && (/\d$/.test(body.slice(0, times[0].index)) || /^\d/.test(body.slice(times[0].index + times[0][0].length)))) return unclear;
	const chosenDate = dates.length ? civilDate(dates[0][0], receivedAt) : prior.date;
	if (chosenDate === null) return unclear;
	const period = words[0] ?? (dates.length ? undefined : prior.period);
	const context = { date:chosenDate, period };
	let h, m, sec = 0;
	if (!times.length) {
		const named = words.length ? namedTimes?.[setting[period]] : undefined;
		if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(named)) return { ...unclear, context };
		[h,m] = named.split(':').map(Number);
	} else if (times[0][1]) {
		h = Number(times[0][1]); m = Number(times[0][2]); sec = Number(times[0][3] || 0);
	} else {
		const hour = times[0][4];
		h = number(hour);
		const suffix = times[0][0].slice(hour.length+1).replace(/[钟分]$/, '');
		m = ({'':0, '半':30, '一刻':15, '三刻':45})[suffix] ?? number(suffix);
	}
	if (['下午','晚上'].includes(period) && h >= 1 && h <= 11) h += 12;
	if (period === '中午' && (h === 1 || h === 2)) h += 12;
	if (period === '凌晨' && h === 12) h = 0;
	if (!Number.isInteger(h) || !Number.isInteger(m) || h > 23 || m > 59 || sec > 59 ||
		(['早上','上午','凌晨'].includes(period) && h >= 12) || (period === '中午' && (h < 11 || h > 14)) ||
		(period === '下午' && h < 12) || (period === '晚上' && h < 18)) return unclear;
	const target = wallTimeMs(chosenDate ?? local(receivedAt), `${pad(h)}:${pad(m)}:${pad(sec)}`);
	return target === null ? unclear : { target, context };
}

// Look for a time next to the scheduling verb, without interpreting the
// reminder body as another instruction ("明早提醒我准备晚上八点的会议").
const namedCue = /提醒|提个醒|闹钟|日程|定时|叫醒?我|喊我|改到|改成|改一下|推迟到|提前到/;
const startsWithPeriod = new RegExp(`^(?:(?:${date.source}))?(?:${periods.source})`);
const onlyPeriod = new RegExp(startsWithPeriod.source + '(?:吧|就好|就行)?[。!！]?$');

export function namedRoomTime(text, receivedAt, namedTimes, priorDate) {
	if (typeof text !== 'string') return null;
	const s = normalizedSpeech(text);
	const cue = namedCue.exec(s);
	if (!cue && !onlyPeriod.test(s)) return null;
	let when = cue ? s.slice(0, cue.index) : s;
	// Never replace a stated clock or elapsed time with a configured default.
	const explicit = part => part.match(clock) || part.match(duration);
	if (explicit(when)) return null;
	if (!when.match(periods) && cue) {
		const tail = s.slice(cue.index + cue[0].length).replace(/^(?:一下|我|在|改到|改成|定在|,)+/, '');
		if (!startsWithPeriod.test(tail) || explicit(tail)) return null;
		when += tail;
	}
	const words = when.match(periods);
	if (words?.length !== 1) return null;
	const word = words[0];
	const value = namedTimes?.[setting[word]];
	const time = /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value) ? value : null;
	return { word, time, ...spokenRoomTime(when, receivedAt, namedTimes, { date: priorDate }) };
}

const isoWithZone = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:\d{2})$/;
const objectDate = /^(\d{4})-(\d{2})-(\d{2})$/;
const objectTime = /^(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?$/;

// Only the host's simple one-shot form is suitable for voice. Even COUNT=1
// with BY parts can move the occurrence away from the verified DTSTART.
const once = /^DTSTART(?:;TZID=([^:;\s]+))?:(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)(Z?)\r?\nRRULE:FREQ=DAILY;COUNT=1$/;
const startsWithDuration = new RegExp('^' + duration.source);

export function roomRuleTime(rrule, text, receivedAt, now) {
	const match = typeof rrule === 'string' && once.exec(rrule.trim());
	if (!match) return { error: '房间语音只能设置单次 QQ 提醒，请用 DTSTART 和 RRULE:FREQ=DAILY;COUNT=1。' };
	const [, zone, y, m, d, h, min, sec, z] = match;
	if (Boolean(zone) === Boolean(z)) return { error: '请用当地 TZID 或 UTC 的 Z 指定时区。' };
	const at = { date: y + '-' + m + '-' + d, time: h + ':' + min + ':' + sec, time_zone: zone ?? 'UTC' };
	const resolved = structuredTime(at);
	if (resolved.error) return resolved;

	// A duration belongs to the request, not the tool dispatch or the errand
	// being described ("十分钟后提醒我看明早的天气").
	const speech = normalizedSpeech(text);
	const cue = namedCue.exec(speech);
	const before = cue ? speech.slice(0, cue.index) : speech;
	const after = cue ? speech.slice(cue.index + cue[0].length).replace(/^(?:一下|我|在|,)+/, '') : '';
	const when = before.match(duration) ? before : after.match(startsWithDuration)?.[0];
	// A syntactically valid model timestamp can already be stale when
	// the user supplied a duration. Only the effective target must be future.
	if (!when || before.match(clock) || before.match(periods)) return requireFuture(resolved, now);
	const spoken = spokenRoomTime(when, receivedAt);
	if (!spoken.seconds) return unclear;
	if (spoken.target <= now) return { error: '提醒时刻已过，请向本人确认新时间。' };
	// DSH DTSTART has second precision. Never wake the owner early.
	const target = Math.ceil(spoken.target / 1000) * 1000;
	if (target >= Date.UTC(10000, 0, 1)) return unclear;
	const stamp = new Date(target).toISOString().replace(/[-:]/g, '').replace('.000', '');
	return { target, rrule: 'DTSTART:' + stamp + '\nRRULE:FREQ=DAILY;COUNT=1' };
}

function validCalendarParts(y, m, d, h, min, sec) {
	if (m < 1 || m > 12 || d < 1 || d > 31 || h > 23 || min > 59 || sec > 59) return false;
	const check = new Date(Date.UTC(y, m - 1, d));
	return check.getUTCFullYear() === y && check.getUTCMonth() === m - 1 && check.getUTCDate() === d;
}

function structuredTime(at) {
	const dm = objectDate.exec(String(at.date ?? ''));
	const tm = objectTime.exec(String(at.time ?? ''));
	const tz = at.time_zone;
	if (!dm || !tm || (tz !== localTimeZone() && tz !== 'UTC')) {
		return { error: `结构化提醒时间须提供有效 date、time 和 time_zone（${localTimeZone()} 或 UTC）。` };
	}
	const [, ys, ms, ds] = dm;
	const [, hs, mins, secs = '00', frac] = tm;
	if (!validCalendarParts(Number(ys), Number(ms), Number(ds), Number(hs), Number(mins), Number(secs))) {
		return { error: '提醒日期或时刻无效，请向本人确认。' };
	}
	const fracPart = frac ? '.' + frac.padEnd(3, '0') : '';
	const target = wallTimeMs(`${ys}-${ms}-${ds}`, `${hs}:${mins}:${secs}${fracPart}`, tz);
	if (target === null) return { error: '当地时刻不存在或重复，请向本人确认具体时刻和偏移量。' };
	if (!Number.isFinite(target)) return { error: '提醒时刻已过，请向本人确认新时间。' };
	if (!(target < Date.UTC(10000, 0, 1))) return { error: '提醒时间超出有效范围，请向本人确认。' };
	return { target };
}

function requireFuture(time, now) {
	return time.target <= now ? { error: '提醒时刻已过，请向本人确认新时间。' } : time;
}

// Validate the model's explicit single-shot schedule arguments directly rather than
// regex-parsing the entire spoken sentence (which misreads time words inside reminder titles).
export function resolveRoomScheduleTime(args, receivedAt, now = Date.now()) {
	const { at, after_seconds: delay } = args ?? {};
	if (at !== undefined && delay !== undefined) {
		return { error: '请只提供一种提醒时间（at 或 after_seconds），不要同时传两套。' };
	}
	if (delay !== undefined) {
		if (!Number.isSafeInteger(delay) || delay <= 0) {
			return { error: '延迟秒数必须是正整数，请向本人确认具体时间。' };
		}
		const base = Number.isFinite(receivedAt) ? receivedAt : now;
		const target = base + delay * 1000;
		if (!Number.isFinite(target) || target <= now) return { error: '提醒时刻已过，请向本人确认新时间。' };
		if (!(target < Date.UTC(10000, 0, 1))) return { error: '提醒时间超出有效范围，请向本人确认。' };
		return { target, seconds: delay };
	}
	if (typeof at === 'string') {
		const m = isoWithZone.exec(at);
		if (!m) return { error: '提醒时间须包含完整日期、时刻与明确时区（如 +08:00 或 Z）。' };
		const [, ys, ms, ds, hs, mins, secs = '0', , zone] = m;
		if (!validCalendarParts(Number(ys), Number(ms), Number(ds), Number(hs), Number(mins), Number(secs))) {
			return { error: '提醒日期或时刻无效，请向本人确认。' };
		}
		if (zone !== 'Z') {
			const [zh, zm] = zone.slice(1).split(':').map(Number);
			if (zh > 23 || zm > 59) return { error: '提醒时区格式无效，请向本人确认。' };
		}
		const target = Date.parse(at);
		if (!Number.isFinite(target) || target <= now) return { error: '提醒时刻已过，请向本人确认新时间。' };
		if (!(target < Date.UTC(10000, 0, 1))) return { error: '提醒时间超出有效范围，请向本人确认。' };
		return { target };
	}
	if (at && typeof at === 'object') return requireFuture(structuredTime(at), now);
	return unclear;
}

export function roomTimeDenial(resolved, args, now) {
	if (resolved.error) return resolved.error;
	if (!Number.isFinite(resolved.target) || resolved.target <= now) return '提醒时刻已过，请向本人确认新时间。';
	const { at, after_seconds:delay } = args;
	if (delay !== undefined) {
		return at === undefined && delay === resolved.seconds ? undefined : '延迟秒数与本句不符，请核对原话。';
	}
	const localTime = civilStamp(resolved.target);
	const offset = zonedTime(resolved.target).offset;
	// Compare canonical forms, never parse a possibly normalized or zone-less date from the model.
	const equivalent = (value, expected) => value === expected || value === expected.replace('.000', '');
	if (typeof at === 'string' && (equivalent(at, localTime + offset) || equivalent(at, new Date(resolved.target).toISOString()))) return;
	if (at?.time_zone === localTimeZone() && equivalent(`${at.date}T${at.time}`, localTime) &&
		wallTimeMs(at.date, at.time) === resolved.target) return;
	return '本句时间须使用' + localTimeLabel() + ' ' + localTime + offset + '，请核实日期、时刻和时区。';
}
