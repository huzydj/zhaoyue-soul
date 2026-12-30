import { civilDate, civilStamp, shiftDate, dayStart, localTimeLabel } from './civil-time.js';
// Keep the legacy export for existing tool integrations.
export function shanghaiDayStart(date, now) {
	const daysAgo = ['今天', '昨天', '前天'].indexOf(date);
	if (daysAgo !== -1) date = shiftDate(civilDate(now), -daysAgo);
	if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
	try {
		const start = dayStart(date);
		return civilDate(start) === date ? start : null;
	} catch { return null; }
}

const HISTORY_SQL = {
	bili: `SELECT 'bili' AS platform, bvid AS video_id, title, owner_name AS author,
		impression, skipped, liked, favorited, seen_real_at FROM bili_seen`,
	douyin: `SELECT 'douyin' AS platform, aweme_id AS video_id, title, author,
		impression, skipped, liked, NULL AS favorited, seen_real_at FROM douyin_seen`
};

export function browseHistory(db, args = {}, now = Date.now()) {
	const date = String(args?.date ?? '').trim() || '今天';
	const start = shanghaiDayStart(date, now);
	if (start === null) return '日期格式不正确，请用 YYYY-MM-DD、今天、昨天或前天。';
	const platform = args.platform ?? 'all';
	if (!['all', 'bili', 'douyin'].includes(platform)) return '平台不正确，请用 all、bili 或 douyin。';
	const includeSkipped = args.include_skipped === true;
	const requestedLimit = Number(args.limit ?? 8);
	const limit = Number.isFinite(requestedLimit) ? Math.min(15, Math.max(1, Math.trunc(requestedLimit))) : 8;
	const terms = String(args.query ?? '').toLowerCase().match(/\S+/g) ?? [];
	try {
		const day = civilDate(start);
		const end = dayStart(shiftDate(day, 1));
		const platforms = platform === 'all' ? ['bili', 'douyin'] : [platform];
		const rows = platforms.flatMap(name => db.prepare(`${HISTORY_SQL[name]}
			WHERE seen_real_at >= ? AND seen_real_at < ? AND (? OR skipped <> 1)
		`).all(start, end, Number(includeSkipped)));
		const matches = rows.filter(row => {
			const fields = [row.title, row.author, row.impression].map(value => value.toLowerCase());
			return terms.every(term => fields.some(field => field.includes(term)));
		}).sort((a, b) => b.seen_real_at - a.seen_real_at);
		const summary = `${day}（${localTimeLabel('上海时间')}）符合条件的浏览记录共 ${matches.length} 条${includeSkipped ? '' : '（默认不含划走项）'}。`;
		if (matches.length === 0) return summary;
		const entries = matches.slice(0, limit).map(row => {
			const bili = row.platform === 'bili';
			const url = `https://www.${bili ? 'bilibili' : 'douyin'}.com/video/${row.video_id}`;
			return `- ${civilStamp(row.seen_real_at).slice(11, 16)} ${bili ? 'B站' : '抖音'}《${row.title || '无标题'}》｜${bili ? 'UP主' : '作者'}：${row.author || '无记录'}｜感想：${row.impression || '无记录'}｜${url}`;
		});
		return [summary, ...entries].join('\n');
	} catch (error) {
		return '查询浏览记录失败：' + (error instanceof Error ? error.message : String(error));
	}
}
