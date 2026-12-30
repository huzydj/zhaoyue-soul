// Calendar boundaries only. Elapsed durations and absolute timestamps remain milliseconds.
import { Temporal } from '@js-temporal/polyfill';

export function validTimeZone(value) {
	if (typeof value !== 'string' || !/^(?:UTC|GMT|[A-Za-z_]+(?:\/[A-Za-z0-9_+.-]+)+)$/.test(value)) return false;
	try { new Intl.DateTimeFormat('en', { timeZone: value }); return true; }
	catch { return false; }
}

const checked = new Set();
function configured(name, fallback) {
	const zone = process.env[name] ?? fallback;
	if (!checked.has(zone)) {
		if (!validTimeZone(zone)) throw new RangeError(name + ' 需填写有效的 IANA 时区或 UTC');
		checked.add(zone);
	}
	return zone;
}

export const localTimeZone = () => configured('ZHAOYUE_TIME_ZONE', 'Asia/Shanghai');
export const roleTimeZone = () => configured('ZHAOYUE_ROLE_TIME_ZONE', localTimeZone());
export const localTimeLabel = (defaultLabel = '北京时间') => localTimeZone() === 'Asia/Shanghai' ? defaultLabel : localTimeZone() + ' 当地时间';

export const zonedTime = (ms, zone = localTimeZone()) =>
	Temporal.Instant.fromEpochMilliseconds(Math.trunc(ms)).toZonedDateTimeISO(zone);
export const civilDate = (ms, zone = localTimeZone()) => zonedTime(ms, zone).toPlainDate().toString();
export const civilStamp = (ms, zone = localTimeZone()) => zonedTime(ms, zone).toPlainDateTime().toString({ fractionalSecondDigits: 3 });
export const shiftDate = (date, days) => Temporal.PlainDate.from(date).add({ days }).toString();
export const roleDayNumber = ms => Date.parse(civilDate(ms, roleTimeZone()) + 'T00:00:00Z') / 86_400_000;

// Older local receipts recorded a wall clock with no offset. New ones include Z.
export function localInstant(value) {
	if (typeof value !== 'string') return null;
	const plain = /^(\d{4}-\d\d-\d\d)T(\d\d:\d\d:\d\d(?:\.\d{1,3})?)$/.exec(value);
	if (plain) return wallTimeMs(plain[1], plain[2]);
	const ms = /(?:Z|[+-]\d\d:\d\d)$/.test(value) ? Date.parse(value) : NaN;
	return Number.isFinite(ms) ? ms : null;
}

// A date can start after midnight. Two consecutive starts need not be 24 hours apart.
export const dayStart = (date, zone = localTimeZone()) =>
	Temporal.PlainDate.from(date).toZonedDateTime(zone).epochMilliseconds;

// Reject ambiguous/nonexistent wall times on one-shot reminders. A recurring
// routine can explicitly choose 'compatible' (earlier overlap, forward over a gap).
export function wallTimeMs(date, time, zone = localTimeZone(), disambiguation = 'reject') {
	try {
		return Temporal.PlainDateTime.from(date + 'T' + time)
			.toZonedDateTime(zone, { disambiguation }).epochMilliseconds;
	} catch { return null; }
}
