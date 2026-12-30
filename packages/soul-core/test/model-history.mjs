import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import { getKv, setKv } from '../lib/storage/kv.js';
import { LlmRouter } from '../lib/llm.js';
import { beginModelCall, modelCalls } from '../lib/model-history.js';
import { ownerBrainStatus } from '../lib/panel/owner.js';
import { registerSiwc, consumeSiwcStep } from '../lib/siwc-gate.js';
import { createSiwcHealth } from '../lib/siwc-health.js';

const primary = { route: 'siwc', provider: 'chatgpt-siwc', model: 'gpt-6.3-astra', reasoningEffort: 'high' };
const database = (t, file = ':memory:') => {
	const db = new DatabaseSync(file);
	db.exec('CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT)');
	t.after(() => { if (db.isOpen) db.close(); });
	return db;
};

test('后台 Sol 成功只更新本任务与全局订阅健康，不会改写 Web Astra，重启后可分开查看', async t => {
	const dir = mkdtempSync(join(tmpdir(), 'model-history-'));
	t.after(() => rmSync(dir, { force: true, recursive: true }));
	const file = join(dir, 'test.sqlite');
	const db = database(t, file);
	const getConfig = () => ({ ownerBrain: { route: 'siwc', backgroundSiwc: true } });
	const gateway = {
		db, getConfig, channel: { connected: false },
		ownerNotices: { guard() {}, configured: () => false, latest: () => null }
	};
	const health = createSiwcHealth(gateway);
	beginModelCall(db, 'web', primary)('success');
	health.success(primary.model, 'web');
	const web = modelCalls(db)[0];
	assert.equal(health.status().lastScopeLabel, 'Web 主聊');
	const service = {
		enabled: true, connected: true, generation: 1, ready: async () => true, supports: () => true,
		catalog: [{ id: 'gpt-6.2-sol', reasoningEfforts: ['low'] }],
		success: health.success,
		adapter: { async *stream(options) {
			assert.ok(consumeSiwcStep(service, options));
			assert.equal(modelCalls(db).find(m => m.source === 'task.mood').status, 'requested');
			assert.deepEqual(Object.keys(getKv(db, 'models.latestCalls')), ['web']);
			yield { type: 'block-end', index: 0, block: { type: 'text', text: 'PRIVATE_RESPONSE' } };
			yield { type: 'finish', reason: { kind: 'stop' } };
		} }
	};
	t.after(registerSiwc(service));
	const router = new LlmRouter({ db, getConfig });
	t.after(() => router.close());
	assert.equal(await router.call('PRIVATE_PROMPT', { feature: 'mood', task: 'mood', ownerScope: 'owner' }), 'PRIVATE_RESPONSE');
	const calls = modelCalls(db);
	assert.deepEqual(calls.find(m => m.source === 'web'), web);
	const mood = calls.find(m => m.source === 'task.mood');
	assert.deepEqual([mood.route, mood.model, mood.reasoningEffort, mood.status], ['siwc', 'gpt-6.2-sol', 'low', 'success']);
	assert.equal(health.status().lastModel, mood.model);
	assert.equal(health.status().lastScopeLabel, '后台 · 判断心情');
	assert.doesNotMatch(JSON.stringify(getKv(db, 'models.latestCalls')), /PRIVATE/);
	health.close();
	db.close();

	const reloaded = { ...gateway, db: database(t, file) };
	const monitor = createSiwcHealth(reloaded);
	t.after(() => monitor.close());
	assert.equal(monitor.status().lastScopeLabel, '后台 · 判断心情');
	assert.deepEqual(ownerBrainStatus(reloaded, { includeCalls: true }).calls, calls);
	assert.equal(ownerBrainStatus(reloaded).calls, undefined);
});

test('只记录有限来源与固定字段，旧请求晚结束、请求取消和数据库关闭不破坏较新回执', t => {
	const db = database(t);
	const first = beginModelCall(db, 'desktop-pet', primary);
	const second = beginModelCall(db, 'desktop-pet', { route: 'api', model: 'visual', tier: 'fallback', cause: 'siwc-failed' });
	first('success');
	assert.equal(modelCalls(db)[0].status, 'requested');
	second('failed');
	first('success');
	const pet = modelCalls(db)[0];
	assert.equal(pet.status, 'failed');
	assert.equal(pet.reason, '订阅请求失败');
	assert.equal(pet.tier, 'fallback');
	assert.ok(pet.finishedAt >= pet.at);
	beginModelCall(db, 'companion', { ...primary, sessionId: 'PRIVATE', jpeg: 'PRIVATE' })('cancelled');
	assert.deepEqual(modelCalls(db).find(m => m.source === 'desktop-pet'), pet);
	assert.equal(modelCalls(db).find(m => m.source === 'companion').status, 'cancelled');
	assert.equal(beginModelCall(db, 'task.PRIVATE', primary), undefined);
	assert.equal(beginModelCall(db, 'web', { route: 'PRIVATE' }), undefined);
	beginModelCall(db, 'web', {
		route: 'api', provider: 'https://PRIVATE', model: 'sk-PRIVATE', cause: 'PRIVATE', reasoningEffort: 'PRIVATE TEXT'
	})('failed');
	assert.doesNotMatch(JSON.stringify(getKv(db, 'models.latestCalls')), /PRIVATE/);
	setKv(db, 'models.latestCalls', {
		PRIVATE: pet, web: { ...pet, reason: 'PRIVATE', messages: ['PRIVATE'], provider: 'https://PRIVATE' },
		room: { ...pet, status: 'requested' }
	});
	assert.deepEqual(modelCalls(db).map(m => m.source), ['web']);
	assert.doesNotMatch(JSON.stringify(modelCalls(db)), /PRIVATE/);
	const close = beginModelCall(db, 'room', primary);
	db.close();
	assert.doesNotThrow(() => close('success'));
	assert.deepEqual(modelCalls(db), []);
});

test('回执存储不可用时不影响模型调用', t => {
	const db = database(t);
	db.exec('DROP TABLE kv');
	assert.doesNotThrow(() => beginModelCall(db, 'web', primary)('success'));
	assert.deepEqual(modelCalls(db), []);
});
