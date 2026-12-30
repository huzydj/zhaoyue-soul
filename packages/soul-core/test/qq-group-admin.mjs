import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { GroupAdmin, normalizeConfig } from '../lib/qq-group-admin.js';
import { fishSoulConfigSchema } from '../lib/config-schema.js';
import { importDshPackage } from '../../shared/hostdeps.mjs';

const legacy = { enabled: true, groupId: '12345', announce: true, releasePollMinutes: 1, requestPollSeconds: 60 };

test('宿主兼容旧配置，默认值和群管理接口均无旧开关', async () => {
	const schema = await importDshPackage('schemastery');
	const config = fishSoulConfigSchema(schema.default ?? schema);
	const migrated = config({ update: { autoCheck: true }, qq: { groupAdmin: { ...legacy } } });
	assert.equal(migrated.qq.groupAdmin.enabled, true);
	assert.equal(config({}).update, undefined);
	for (const group of [config({}).qq.groupAdmin, normalizeConfig(migrated.qq.groupAdmin)]) {
		assert.ok(!('announce' in group) && !('releasePollMinutes' in group));
	}
});

test('旧公告设置无法发起检查或群发，OneBot 轮询、自动同意和主人拒绝仍生效', async t => {
	const db = new DatabaseSync(':memory:');
	t.after(() => db.close());
	db.exec('CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT)');
	const fetch = t.mock.method(globalThis, 'fetch', () => assert.fail('禁止访问上游'));
	const calls = [], notices = [];
	const settings = { ...legacy };
	const admin = new GroupAdmin({
		db, getConfig: () => settings, notifyMaster: text => notices.push(text),
		call: async (action, params) => {
			calls.push({ action, params });
			if (action === 'get_group_system_msg') return [{ flag: 'pending', requester_uin: 67890 }];
		}
	});
	t.mock.timers.enable({ apis: ['setTimeout'] });
	admin.start();
	t.mock.timers.tick(60_000);
	await new Promise(resolve => setImmediate(resolve));
	assert.deepEqual(calls.map(c => c.action), ['get_group_system_msg', 'set_group_add_request']);
	assert.equal(calls[1].params.approve, true);
	assert.equal(admin.members().length, 1);
	settings.autoApprove = false;
	await admin.handleRequestEvent({ post_type: 'request', request_type: 'group', group_id: 12345, user_id: 45678, flag: 'new' });
	assert.equal(admin.pending().length, 1);
	assert.match(notices.at(-1), /回「\/soul 同意」或「\/soul 拒绝」/);
	assert.doesNotMatch(notices.at(-1), /\/鱼/);
	await admin.decide(false);
	assert.equal(calls[2].action, 'set_group_add_request');
	assert.equal(calls[2].params.approve, false);
	assert.equal(admin.pending().length, 0);
	admin.stop();
	t.mock.timers.tick(3600_000);
	assert.equal(calls.length, 3);
	assert.equal(fetch.mock.callCount(), 0);
});
