// One instance owns one notification history. Health detectors decide what
// failed and what proves recovery. This service only owns events and delivery.
import { createHash, randomUUID } from 'node:crypto';
import { getKv, setKv } from './storage/kv.js';
import { civilStamp } from './civil-time.js';
import { classifySendError, confirmedMessageId } from './outbox.js';

const storeKey = 'owner.notices';
const retryDelays = [2_000, 10_000, 30_000];
const retention = 90 * 86_400_000;
const maxClosed = 120;
const fingerprint = id => id ? createHash('sha256').update(String(id)).digest('hex') : null;
const stamp = at => civilStamp(at).slice(0, 19).replace('T', ' ');
const open = row => !row.recoveredAt && !row.closedAt && !row.event;
const latest = row => row?.deliveries.at(-1);

export function createOwnerNotices(gateway) {
	const { db, getConfig } = gateway;
	const book = getKv(db, storeKey) ?? { rows: [], lastLogin: getKv(db, 'siwc.health')?.lastLogin };
	const timers = new Map();
	let closed = false;
	const active = () => !closed && !gateway.stopped;
	const target = () => {
		const id = gateway.masterQq();
		return gateway.qqConfig().enabled && /^[1-9]\d*$/.test(id) && Number.isSafeInteger(Number(id)) ? id : '';
	};
	const guards = new Map([
		['bili', () => getConfig().bili?.enabled === true],
		['douyin', () => getConfig().douyin?.enabled === true],
		['group', () => getConfig().qq?.enabled === true && getConfig().qq?.groupAdmin?.enabled === true]
	]);
	const enabled = source => guards.get(source)?.() !== false;
	const scope = source => {
		if (source === 'bili') return fingerprint(gateway.bili?.client?.uid);
		if (source === 'group') return fingerprint(getConfig().qq?.groupAdmin?.groupId);
		return null;
	};
	function prune() {
		let kept = 0;
		const cutoff = Date.now() - retention;
		book.rows.sort((a, b) => b.lastAt - a.lastAt);
		book.rows = book.rows.filter(row => open(row) ||
			(row.lastAt >= cutoff && (latest(row)?.notice === 'pending' || ++kept <= maxClosed)));
	}
	function save() {
		try { setKv(db, storeKey, book); return true; }
		catch { gateway.log?.('warn', '系统通知状态保存失败'); return false; }
	}
	// The old channel marker was written before sending. Import it as
	// unconfirmed history only. Random group keys carried no useful event data.
	const markers = getKv(db, 'notice.sent');
	if (markers) {
		for (const [key, at] of Object.entries(markers)) {
			if (!/^(bili|douyin)\.[a-z]+$/.test(key) || !Number.isSafeInteger(at) || book.rows.some(r => r.legacy === key)) continue;
			const reason = '旧版提醒记录，缺少发送回执';
			book.rows.push({ id: randomUUID(), legacy: key, key, source: key.split('.')[0], event: true,
				reason, firstAt: at, lastAt: at, deliveries: [{ at, kind: 'event', reason, notice: 'unknown' }] });
		}
	}
	// A previous process disappeared without recording a receipt.
	let interrupted = false;
	for (const row of book.rows) for (const d of row.deliveries) {
		if (d.notice !== 'sending') continue;
		d.notice = 'unknown';
		interrupted = true;
	}
	const count = book.rows.length;
	prune();
	if ((count !== book.rows.length || interrupted || markers) && save() && markers)
		db.prepare('DELETE FROM kv WHERE key = ?').run('notice.sent');

	function disarm(row) {
		clearTimeout(timers.get(row.id));
		timers.delete(row.id);
	}
	function retire(row) {
		disarm(row);
		if (open(row)) row.closedAt = row.lastAt = Date.now();
		if (latest(row)?.notice === 'pending') latest(row).notice = 'cancelled';
	}
	function cancel(source) {
		if (!active()) return;
		for (const row of book.rows) if (row.source === source) retire(row);
		prune();
		save();
	}
	function check(row) {
		const account = scope(row.source);
		if (!enabled(row.source) || (account && row.scope && account !== row.scope)) {
			retire(row);
			return false;
		}
		const d = latest(row);
		if (d?.notice === 'pending' && (!target() || fingerprint(target()) !== row.recipient ||
			(row.sender && gateway.channel?.selfId && row.sender !== fingerprint(gateway.channel.selfId)))) {
			disarm(row);
			d.notice = 'cancelled';
			return false;
		}
		return true;
	}
	function reconcile() {
		if (!active()) return;
		for (const row of book.rows) if (open(row) || latest(row)?.notice === 'pending') check(row);
		prune();
		save();
	}
	function arm(row, delay) {
		disarm(row);
		const timer = setTimeout(() => void dispatch(row), delay);
		timer.unref();
		timers.set(row.id, timer);
	}
	async function dispatch(row, reconnect = false) {
		const d = latest(row);
		if (!active() || d?.notice !== 'pending') return;
		disarm(row);
		if (!check(row)) return void save();
		const { channel } = gateway;
		if (!channel?.connected || !channel.selfId) return;
		const wait = d.retryAt - Date.now();
		if (!reconnect && wait > 0) return arm(row, wait);
		// A crash after submission, or a successful response with no valid
		// OneBot ID, must never cause automatic replay.
		row.sender ??= fingerprint(channel.selfId);
		d.attemptAt = Date.now();
		d.notice = 'sending';
		delete d.retryAt;
		if (!save()) { d.notice = 'pending'; return; }
		let result;
		try {
			const receipt = await channel.send('private:' + target(), [{ type: 'text', data: { text: '【系统通知】' + d.text } }]);
			result = confirmedMessageId(receipt) ? 'sent' : 'unknown';
		} catch (error) {
			result = classifySendError(error) === 'retry' ? 'failed' : 'unknown';
		}
		if (!active()) return;
		d.notice = result;
		if (result === 'sent') d.sentAt = Date.now();
		const retries = d.retries ?? 0;
		if (result === 'failed' && retries < retryDelays.length && latest(row) === d && !row.closedAt) {
			d.notice = 'pending';
			d.retryAt = Date.now() + retryDelays[retries];
			d.retries = retries + 1;
			if (check(row)) arm(row, retryDelays[retries]);
		}
		save();
	}
	function flush(reconnect = false) {
		if (!active()) return;
		// SnowLuma clears selfId when disconnected. Preserve the last verified
		// login so offline events cannot move to a different QQ sender.
		const { channel } = gateway;
		if (channel?.connected && channel.selfId) book.lastLogin = fingerprint(channel.selfId);
		reconcile();
		return Promise.all(book.rows.map(row => dispatch(row, reconnect)));
	}

	// text=null closes an open incident. eventId denotes a one-off event,
	// e.g. one group request and its eventual decision. Producers must pass
	// display-safe descriptions rather than raw exceptions or credentials.
	function report(key, text, options = {}) {
		if (!active() || typeof key !== 'string' || !key) return false;
		const source = key.split('.')[0];
		if (!enabled(source) && !options.legacy) return false;
		const now = Date.now();
		const event = fingerprint(options.eventId);
		let row = book.rows.find(r => r.key === key && (event ? r.event === event : open(r)));
		if (row && !check(row)) {
			save();
			if (row.closedAt) row = undefined;
		}
		const recovery = text == null;
		if (!row && recovery && !options.legacy) return false;
		const reason = String(text ?? row?.reason ?? options.reason ?? '').trim().slice(0, 800);
		if (!reason) return false;
		const current = latest(row);
		const kind = event ? 'event' : recovery ? 'recovery' : row ? 'update' : 'failure';
		if (row && !recovery && row.reason === reason && options.fallbackAt === row.fallbackAt) {
			if (!event && row.lastAt !== now) { row.lastAt = now; save(); }
			return false;
		}
		const legacy = options.legacy;
		if (!row) {
			const owner = target();
			const firstAt = options.failureAt ?? now;
			row = { id: randomUUID(), key, source, event, deliveries: [], firstAt, scope: scope(source),
				lastSuccessAt: options.lastSuccessAt, recipient: legacy ? legacy.recipient : fingerprint(owner),
				sender: legacy?.sender ?? fingerprint(gateway.channel?.selfId) ?? book.lastLogin };
			book.rows.unshift(row);
		}
		disarm(row);
		if (current?.notice === 'pending') current.notice = 'superseded';
		row.lastAt = legacy ? legacy.recoveredAt ?? legacy.fallbackAt ?? row.firstAt : now;
		row.reason = reason;
		if (options.fallbackAt) row.fallbackAt = options.fallbackAt;
		if (recovery) row.recoveredAt = row.lastAt;
		const body = options.body ?? (event ? reason : recovery
			? (options.label ?? key) + '已于 ' + stamp(row.lastAt) + ' 恢复。上次异常始于 ' + stamp(row.firstAt) + '。'
			: reason + ' 首次发现于 ' + stamp(row.firstAt) + '。');
		// SIWC imports its legacy handoff after the ledger's startup sweep.
		const notice = legacy?.notice === 'sending' ? 'unknown' : legacy?.notice ??
			(current?.notice === 'cancelled' ? 'cancelled' : row.recipient ? 'pending' : 'muted');
		row.deliveries.push({ at: row.lastAt, kind, reason, text: body.slice(0, 1200), notice,
			retryAt: legacy?.retryAt, retries: legacy?.retries });
		prune();
		if (!save()) return false;
		if (!legacy) void dispatch(row);
		return true;
	}

	function history() {
		return book.rows.map(({ id, source, key, reason, firstAt, lastAt, lastSuccessAt, fallbackAt, recoveredAt, closedAt, event, deliveries }) =>
			({ id, source, key, reason, firstAt, lastAt, lastSuccessAt, fallbackAt, recoveredAt, closedAt, event: !!event,
				notice: deliveries.at(-1).notice, deliveries: deliveries.map(({ text, ...entry }) => entry) }));
	}
	return {
		report, flush, reconcile, cancel, history,
		guard: (source, check) => guards.set(source, check),
		latest(key, firstAt) {
			const row = book.rows.find(row => row.key === key && row.firstAt === firstAt);
			if (row) return { notice: latest(row).notice, closedAt: row.closedAt };
		},
		countOpen: () => book.rows.filter(open).length,
		configured: () => !!target(),
		close() {
			closed = true;
			for (const timer of timers.values()) clearTimeout(timer);
			timers.clear();
		}
	};
}
