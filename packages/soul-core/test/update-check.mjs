import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { handleUpdateRoute } from '../lib/panel/routes/update.js';
import { pluginVersion } from '../lib/update-check.js';

test('local core bundle declares @zhaoyue-soul/core and has no upstream npm dependency', () => {
	const read = file => JSON.parse(readFileSync(new URL(file, import.meta.url), 'utf8'));
	const local = read('../package.json');
	const root = read('../../../package.json');
	assert.equal(local.name, '@zhaoyue-soul/core');
	assert.equal(local.private, true);
	assert.match(local.version, /^\d+\.\d+\.\d+/);
	assert.equal(local.dsh?.bundle?.patch, './cordis.patch.yml');
	assert.equal(root.dependencies?.['dsh-fish-soul'], undefined);
});

async function request(method, path, local = true) {
	const sent = [];
	const forbidden = () => assert.fail('本机版本接口不得读写配置、调用检查器或读取旧缓存');
	const handled = await handleUpdateRoute({
		method, path, req: { local }, sameOrigin: req => req.local,
		send: (status, data) => sent.push({ status, data }),
		readBody: forbidden, deps: { saveConfig: forbidden, updater: { state: forbidden, check: forbidden } }
	});
	assert.equal(sent.length, handled ? 1 : 0);
	return sent[0];
}

test('只读取本机版本，旧检查缓存和检查器均不生效', async t => {
	const fetch = t.mock.method(globalThis, 'fetch', () => assert.fail('禁止访问上游'));
	const ver = pluginVersion();
	assert.match(ver, /^\d+\.\d+\.\d+/);
	assert.deepEqual(await request('GET', '/update/state'), {
		status: 200, data: {
			ok: true, current: ver, locked: true,
			autoCheck: false, checking: false, checkedAt: null, latest: null, hasUpdate: false
		}
	});
	assert.equal((await request('GET', '/update/state', false)).status, 403);
	assert.equal(fetch.mock.callCount(), 0);
});

test('旧写入口返回 410，保留跨源保护和其他路由', async () => {
	for (const path of ['/update/check', '/update/config', '/update/install']) {
		const r = await request('POST', path);
		assert.equal(r.status, 410);
		assert.equal(r.data.ok, false);
		assert.equal((await request('POST', path, false)).status, 403);
	}
	assert.equal(await request('POST', '/channels/qq-config'), undefined);
	assert.equal(await request('GET', '/update/check'), undefined);
});

test('插件启动、设置页、群管理不再提供检查、公告和升级入口', () => {
	const source = file => readFileSync(new URL('../lib/' + file, import.meta.url), 'utf8');
	const client = source('client.js');
	assert.deepEqual(client.match(/\/update\/\w+/g), ['/update/state']);
	assert.doesNotMatch(client, /fs-update-dot|检查更新|更新命令|有新版本|发版公告|\bannounce\b/);
	assert.doesNotMatch(source('index.js'), /UpdateChecker|\bupdater\b/);
	for (const file of ['update-check.js', 'qq-group-admin.js', 'panel/routes/update.js']) {
		assert.doesNotMatch(source(file), /registry\.npmjs\.org|github\.com|githubusercontent\.com|\bfetch\b|update\.last/);
	}
});
