import { civilDate, roleTimeZone } from './civil-time.js';
/**
 * mood-guard.js —— 情绪状态机防横跳闸门 + 状态提示词护栏。
 *
 * - 每日情绪标签翻转次数上限：一天最多换 4 次标签（挡「开心→委屈→开心→委屈」横跳），
 *   不拦同标签的余温叠加（强度加深），也不拦首次从无情绪建立情绪。
 * - 状态提示词护栏：明确情绪只是角色自身状态，不作为推断对方情绪的证据，
 *   也不允许在对方脆弱/难受时拿自己心情当借口敷衍。
 */
export const MOOD_FLIPS_PER_DAY = 4;

/** 角色时区的日期串（与日记 / 周记同一时区约定）。 */
export function moodDayOf(ms) {
	return civilDate(ms, roleTimeZone());
}

/**
 * 判今天是否还能切换情绪标签。
 * @param {{day?: string, flips?: number}|null} today 当天的翻转记录
 * @param {number} now 当前虚拟时间
 * @returns {{ok:true, day:string, flips:number}|{ok:false, day:string, flips:number, reason:string}}
 */
export function canFlipToday(today, now) {
	const day = moodDayOf(now);
	const flips = today?.day === day ? Number(today.flips ?? 0) : 0;
	if (flips >= MOOD_FLIPS_PER_DAY) {
		return { ok: false, day, flips, reason: `今天已经翻过 ${flips} 次了，上限 ${MOOD_FLIPS_PER_DAY}` };
	}
	return { ok: true, day, flips };
}

export const MOOD_STATE_GUARD = '（这些只是你自己的状态，不是对方情绪的证据，别据此推断对方；对方在说难受、委屈、撑不住这类脆弱的话时，不许敷衍，也不许拿你自己的心情当理由）';
