import { getKv } from './storage/kv.js';
import { OWNER_WEB_CHANNEL_ID } from './gateway-constants.js';

export const anchorKey = 'owner.anchorSession';
export const chooseKey = 'owner.needsSelection';

// For offline reports, never an execution credential. The caller owns the read
// transaction if the report also needs other tables. No migration or account
// lookup: the QQ fallback is only for archives predating explicit owner hubs.
export function readOwnerSession(db, { legacyQqChannel } = {}) {
	const hasKv = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='kv'").get();
	const pointer = hasKv ? getKv(db, anchorKey, null, false) : null;
	const ambiguous = { status: 'needs-selection' };
	if (hasKv && (pointer === false || getKv(db, chooseKey, false, true))) return ambiguous;
	const hub = !!db.prepare("SELECT 1 FROM chat_session WHERE channel='hub' LIMIT 1").get();
	const unbound = pointer ? ambiguous : { status: 'unbound' };
	if (!hub && !/^private:\d{5,12}$/.test(legacyQqChannel ?? '')) return unbound;

	// SELECT * also works with pre-migration tables without merged_into.
	const rows = db.prepare("SELECT * FROM chat_session WHERE channel=? AND channel_id=? AND status='active' LIMIT 2")
		.all(hub ? 'hub' : 'qq', hub ? OWNER_WEB_CHANNEL_ID : legacyQqChannel);
	if (!rows.length) return unbound;
	const [row] = rows;
	if (rows.length !== 1 || row.merged_into || !row.session_id ||
		((hub || hasKv) && pointer !== row.session_id)) return ambiguous;
	return { status: 'bound', sessionId: row.session_id, source: hub ? 'hub' : 'legacy-qq' };
}
