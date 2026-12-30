import { mkdirSync, readdirSync, readFileSync, writeFileSync, renameSync, unlinkSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { OWNER_WEB_CHANNEL_ID } from './gateway-constants.js';

const week = 7 * 86400_000;
const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
const hash = value => createHash('sha256').update(value).digest('hex');

// Private temporary directory, outside DSH state, backups, retrieval and the chat journal.
// Only ended sessions reach this store. No frames, prompts, source titles or model history.
export function pendingShares({ home, binding, master, save, saved = () => false, now = Date.now,
	dir = join(homedir(), '.cache', 'fish-soul', 'pending-shares', hash(home).slice(0, 16)) }) {
	// New recaps belong to one DSH binding, independently of the QQ account.
	// Read legacy QQ-format files only with the same original QQ address.
	function owner(identity) {
		const qq = master?.();
		const legacy = qq ? hash('private:' + qq) : null;
		if (!binding) { // Existing SDK callers with only a QQ identity.
			if (identity && (!qq || identity.channelId !== 'private:' + qq)) return {};
			return { key: legacy };
		}
		const row = binding();
		if (row?.status !== 'active' || row.channel_id !== OWNER_WEB_CHANNEL_ID ||
			!row.session_id || !Number.isSafeInteger(row.id)) return { legacy };
		if (identity && (identity.channelId !== row.channel_id || identity.sessionId !== row.session_id ||
			identity.bindingId !== row.id)) return {};
		return { key: hash(JSON.stringify([row.channel_id, row.session_id, row.id])), legacy };
	}
	const path = id => join(dir, id + '.json');
	function sweep() {
		let names;
		try { names = readdirSync(dir); } catch (e) { if (e.code === 'ENOENT') return []; throw e; }
		if (!names.length) return [];
		const { key, legacy } = owner();
		const items = [];
		const time = now();
		for (const name of names) {
			const id = name.split('.')[0];
			if (!uuid.test(id) || ![id + '.json', id + '.tmp'].includes(name)) continue;
			const file = join(dir, name);
			let data;
			try { data = JSON.parse(readFileSync(file, 'utf8')); } catch { /* interrupted write */ }
			if (name.endsWith('.tmp') || data?.id !== id || !Number.isFinite(data?.endedAt)) {
				if (statSync(file).mtimeMs + week <= time) unlinkSync(file);
				continue;
			}
			const expiresAt = data.endedAt + week;
			if (expiresAt <= time || saved(id)) { unlinkSync(file); continue; }
			if ((key && data.owner === key) || (legacy && data.owner === legacy)) {
				const { summary, reason, startedAt, endedAt } = data;
				items.push({ id, summary, reason, startedAt, endedAt, expiresAt });
			}
		}
		return items.sort((a,b) => b.endedAt - a.endedAt);
	}
	function prune() {
		try { sweep(); } catch { console.warn('[fish-soul] 待确认共享清理失败'); }
	}
	prune();
	const timer = setInterval(prune, 60_000);
	timer.unref();
	return {
		close: () => clearInterval(timer),
		list: sweep,
		stage(identity, id, summary, { reason, startedAt }) {
			const { key } = owner(identity);
			if (!key || identity?.ownerId !== 'user:master' ||
				!uuid.test(id) || !summary) throw Error('共享身份已变化');
			mkdirSync(dir, { recursive: true, mode: 0o700 });
			const item = { id, owner: key, startedAt, endedAt: now(), summary, reason };
			const temp = join(dir, id + '.tmp');
			writeFileSync(temp, JSON.stringify(item), { mode: 0o600, flag: 'wx' });
			renameSync(temp, path(id));
		},
		// The existing saveCompanionSummary is synchronous and idempotent by source session.
		// Only use server-held text. A failed save leaves the entry available for retry.
		decide(id, action) {
			if (!['accept', 'discard'].includes(action)) return false;
			const item = sweep().find(row => row.id === id);
			if (!item || now() >= item.expiresAt) return false;
			if (action === 'accept') save({ ownerId: 'user:master' }, id, item.summary, item);
			unlinkSync(path(id));
			return true;
		}
	};
}
