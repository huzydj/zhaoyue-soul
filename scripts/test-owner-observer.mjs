import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readOwnerSession } from '@zhaoyue-soul/core/observer';

function fixture(t, kv = true) {
	const db = new DatabaseSync(':memory:');
	t.after(() => db.close());
	db.exec('CREATE TABLE chat_session(channel, channel_id, session_id, status, merged_into)');
	if (kv) db.exec('CREATE TABLE kv(key TEXT PRIMARY KEY, value TEXT NOT NULL)');
	const add = (channel, id, session, status = 'active', merged = null) =>
		db.prepare('INSERT INTO chat_session VALUES (?,?,?,?,?)').run(channel, id, session, status, merged);
	const set = (key, value) => db.prepare('INSERT OR REPLACE INTO kv VALUES (?,?)').run(key, JSON.stringify(value));
	return { db, add, set };
}
const legacy = { legacyQqChannel: 'private:12345' };
test('reports use the independent hub and have no write or migration side effects', t => {
	const { db, add, set } = fixture(t);
	assert.deepEqual(readOwnerSession(db), { status: 'unbound' });
	add('hub', 'owner:master', 'main');
	add('qq', legacy.legacyQqChannel, 'another');
	set('owner.anchorSession', 'main');
	db.exec('PRAGMA query_only = ON');
	const expected = { status: 'bound', sessionId: 'main', source: 'hub' };
	assert.deepEqual(readOwnerSession(db), expected);
	assert.deepEqual(readOwnerSession(db, legacy), expected);
});
test('retired, merged, inconsistent and unresolved hub bindings never fall back to QQ', t => {
	const { db, add, set } = fixture(t);
	add('qq', legacy.legacyQqChannel, 'prior');
	add('hub', 'owner:master', 'main', 'retired');
	set('owner.anchorSession', 'prior');
	const unresolved = () => assert.deepEqual(readOwnerSession(db, legacy), { status: 'needs-selection' });
	unresolved();
	add('hub', 'owner:master', 'now');
	unresolved();
	set('owner.anchorSession', 'now');
	set('owner.needsSelection', true);
	unresolved();
	set('owner.needsSelection', false);
	db.exec("UPDATE chat_session SET merged_into='other' WHERE session_id='now'");
	unresolved();
	db.exec('UPDATE chat_session SET merged_into=NULL');
	add('hub', 'owner:master', 'duplicate');
	unresolved();
});
test('legacy archives need an explicit QQ channel and a matching pointer when KV exists', t => {
	for (const kv of [true, false]) {
		const { db, add, set } = fixture(t, kv);
		add('qq', legacy.legacyQqChannel, 'historical');
		assert.deepEqual(readOwnerSession(db), { status: 'unbound' });
		if (kv) {
			assert.deepEqual(readOwnerSession(db, legacy), { status: 'needs-selection' });
			set('owner.anchorSession', 'historical');
		}
		assert.deepEqual(readOwnerSession(db, legacy), { status: 'bound', sessionId: 'historical', source: 'legacy-qq' });
	}
});
