// Explicit opt-in. Loads the real 2B CPU worker and sends synthetic strings only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir, stat } from 'node:fs/promises';
import { dirname } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { LocalShadowModel } from '../lib/qq-shadow-local.js';

async function until(check, ms) {
	const end = performance.now() + ms;
	while (!(await check())) {
		if (performance.now() > end) assert.fail('worker lifecycle timeout');
		await sleep(50);
	}
}

test('synthetic local CPU probe, private socket, busy skip, abort, restart and shutdown', {
	skip: !process.argv.includes('--probe'), timeout: 45_000
}, async t => {
	const model = new LocalShadowModel();
	t.after(() => model.stop());
	const classify = (text, ms = 900) => model.classify(text, AbortSignal.timeout(ms));
	const warm = async () => {
		const t0 = performance.now();
		assert.equal(await classify('冷启动不携带这条合成消息'), 'cold');
		await until(() => model.worker?.ready, 13_000);
		const dir = dirname(model.worker.path);
		const pid = model.worker.child.pid;
		assert.equal((await stat(dir)).mode & 0o777, 0o700);
		assert.equal((await stat(model.worker.path)).isSocket(), true);
		assert.deepEqual(await readdir(dir), ['router.sock']);
		assert.equal((await readFile('/proc/' + pid + '/limits', 'utf8')).match(/^Max core file size\s+(\d+)/m)?.[1], '0');
		assert.ok((await readFile('/proc/' + pid + '/cmdline', 'utf8')).includes('--offline'));
		t.diagnostic('cold and warmup ms ' + Math.round(performance.now() - t0));
		return async () => {
			const gone = async path => stat(path).then(() => false, e => e.code === 'ENOENT');
			await until(async () => !model.worker && await gone(dir) && await gone('/proc/' + pid), 4000);
		};
	};
	const firstGone = await warm();
	const times = [];
	for (const text of ['今天的晚饭吃什么好', '先说说我的三个要求', '我今天遇到了特别好玩的事情', '有关周末出门的安排'.repeat(7)]) {
		const start = performance.now();
		assert.match(await classify(text), /^[AB]$/);
		times.push(Math.ceil(performance.now() - start));
	}
	t.diagnostic('hot ms ' + times.join(', '));
	const aborted = assert.rejects(classify('明天要去野餐的计划'.repeat(7), 60), { name: 'AbortError' });
	await until(() => model.busy, 1000);
	assert.equal(await classify('这条应该跳过'), 'busy');
	await aborted;
	await firstGone();
	const secondGone = await warm();
	model.stop();
	await secondGone();
});
