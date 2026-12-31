import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as tick } from 'node:timers/promises';
import test from 'node:test';
import { imageDecoder, resolvePaths } from './draw-engine.mjs';
import { DrawQueue } from './jobs.mjs';
import { prepareDrawResults } from './results.mjs';

const binding = { sessionId: 'room', bindingId: 7, source: 'private:12345', target: 'private:12345', account: '67890' };
const wait = (t, check) => t.waitFor(check, { interval: 10, timeout: 4500 });

function setup(t, overrides = {}) {
	const dir = mkdtempSync(join(tmpdir(), 'draw-jobs-'));
	const file = join(dir, 'jobs.json');
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const options = { file, allowed: () => true, deliver: (b, signal, commit) => commit() && 'sent', ...overrides };
	const open = () => {
		const q = new DrawQueue(options);
		t.after(() => q.close());
		return q;
	};
	const q = open();
	const session = { private: 'not-in-ledger' };
	const submit = (turn, callId, run, extra) => q.submit({
		session, turn, binding, inputIds: [String(turn)], callId, valid: () => true, ...extra,
	}, run);
	const finish = (turn, kind = 'completed') => q.finishTurn(session, { turn, reason: { kind } });
	return { q, submit, finish, session, options, open, file, dir, rows: () => JSON.parse(readFileSync(file, 'utf8')) };
}

test('只在原轮完成后两路开画，异序完成及单张失败仍按请求顺序验图一次', async t => {
	const seen = [], starts = [];
	const gates = Array.from({ length: 4 }, () => Promise.withResolvers());
	const f = setup(t, { async deliver(batch, signal, commit) {
		assert.equal(commit(), true);
		seen.push(batch.items.map(i => i.result?.id || 'failed'));
		return 'sent';
	} });
	for (const [i, gate] of gates.entries()) {
		assert.match(f.submit(3, 'not-in-ledger-' + i, () => {
			starts.push(i);
			return gate.promise;
		}), /已受理后台绘图/);
	}
	assert.match(f.submit(3, 'not-in-ledger-0'), /已经受理过/);
	f.q.finishTurn({}, { turn: 3, reason: { kind: 'completed' } });
	f.finish(4);
	await tick();
	assert.deepEqual(starts, []);
	f.finish(3);
	await wait(t, () => assert.deepEqual(starts, [0, 1]));
	gates[1].resolve({ id: 'B' });
	await wait(t, () => assert.deepEqual(starts, [0, 1, 2]));
	gates[2].reject(new Error('not-in-ledger'));
	await wait(t, () => assert.deepEqual(starts, [0, 1, 2, 3]));
	gates[3].resolve({ id: 'D' });
	await tick();
	assert.deepEqual(seen, []);
	gates[0].resolve({ id: 'A' });
	await wait(t, () => assert.match(f.q.query(binding), /QQ 回传已确认，已生成 3\/4/));
	assert.deepEqual(seen, [['A', 'B', 'failed', 'D']]);
	assert.doesNotMatch(readFileSync(f.file, 'utf8'), /not-in-ledger/);
	if (process.platform !== 'win32') assert.equal(statSync(f.file).mode & 0o777, 0o600);
	assert.match(f.q.query({ ...binding, account: 'other' }), /没有匹配/);
});

test('并发上限跨批次生效，撤回、主动取消和换绑均阻止旧结果返回', async t => {
	const starts = [], receipts = [];
	let active = true;
	const f = setup(t, { allowed: () => active, deliver: b => { receipts.push(b.id); return 'failed'; } });
	const gates = Array.from({ length: 4 }, () => Promise.withResolvers());
	for (let i = 0; i < gates.length; i++) {
		const turn = i === 0 ? 1 : 2;
		f.submit(turn, 'call-' + i, signal => { starts.push(signal); return gates[i].promise; });
	}
	f.finish(1);
	f.finish(2);
	await wait(t, () => assert.equal(starts.length, 2));
	assert.match(f.q.query(binding, '', true), /有多批/);
	f.q.revoke('private:99999', '1');
	f.q.revoke(binding.source, '0');
	assert.equal(starts[0].aborted, false);
	f.q.revoke(binding.source, '1');
	assert.equal(starts[0].aborted, true);
	gates[0].resolve({ id: 'late' });
	await wait(t, () => assert.equal(starts.length, 3));
	assert.match(f.q.query(binding, f.rows()[1].id, true), /已停止/);
	assert.ok(starts.every(x => x.aborted));
	for (const g of gates) g.resolve({ id: 'late' });
	await tick();
	assert.equal(starts.length, 3);
	const final = Promise.withResolvers();
	f.submit(3, 'next', () => { starts.push(true); return final.promise; });
	f.finish(3);
	await wait(t, () => assert.equal(starts.length, 4));
	active = false;
	final.resolve({ id: 'rebound' });
	await wait(t, () => assert.ok(f.rows().every(b => b.status === 'cancelled')));
	assert.deepEqual(receipts, []);
});

test('中止、混入其他来源、销毁未结束轮次和超额提交均不计入付费工作', async t => {
	let calls = 0, valid = true;
	const run = () => { calls++; };
	const f = setup(t);
	f.submit(1, 'a', run);
	f.finish(1, 'interrupted');
	f.submit(2, 'b', run, { valid: () => valid });
	valid = false;
	f.finish(2);
	for (let i = 0; i < 8; i++) assert.match(f.submit(3, 'm' + i, run), /已受理/);
	assert.match(f.submit(3, 'over', run), /已满/);
	f.q.discardTurn(f.session);
	f.finish(3);
	await tick();
	assert.equal(calls, 0);
	assert.ok(f.rows().every(b => b.status === 'cancelled'));
});

test('重启可续交完成的原图，标明中断项，不重放计费请求或已交接的回传', async t => {
	const waits = Promise.withResolvers();
	let called = 0, handoffs = 0, received;
	const f = setup(t);
	f.submit(9, 'uncommitted', () => { called++; });
	f.submit(10, 'ok', () => { called++; return { id: 'done' }; });
	f.submit(10, 'in-flight', () => { called++; return waits.promise; });
	f.finish(10);
	await wait(t, () => assert.equal(f.rows()[1].items[0].result.id, 'done'));
	f.q.close();
	waits.resolve({ id: 'late' });
	f.options.deliver = (batch, signal, commit) => {
		handoffs++;
		received = batch;
		assert.equal(commit(), true);
		return new Promise(resolve => signal.addEventListener('abort', () => resolve('failed')));
	};
	const restored = f.open();
	assert.equal(f.rows()[0].status, 'cancelled');
	await wait(t, () => assert.equal(f.rows()[1].status, 'returning'));
	assert.equal(received.items[0].result.id, 'done');
	assert.equal(received.items[1].interrupted, true);
	restored.close();
	const third = f.open();
	assert.match(third.query(binding), /回传结果待核对/);
	assert.equal(called, 2);
	assert.equal(handoffs, 1);
});

test('回传遇忙让位，过期或记录损坏不继续交接', async t => {
	let now = 0, calls = 0;
	const f = setup(t, { now: () => now, deliver: () => { calls++; return 'busy'; } });
	f.submit(1, 'first', () => ({ id: 'A' }));
	f.finish(1);
	await wait(t, () => assert.equal(calls, 1));
	assert.equal(f.rows()[0].status, 'ready');
	now += 91 * 60_000;
	f.submit(2, 'second', () => undefined);
	f.finish(2);
	await wait(t, () => assert.equal(f.rows()[0].status, 'expired'));
	f.q.close();
	writeFileSync(f.file, '{');
	assert.throws(() => f.open(), SyntaxError);
});

test('已交接的验图不被排队期限覆盖，以实际回执结案', async t => {
	let now = 0;
	const receipt = Promise.withResolvers();
	const f = setup(t, { now: () => now, deliver: (batch, signal, commit) => {
		assert.ok(commit());
		return receipt.promise;
	} });
	f.submit(1, 'first', () => ({ id: 'A' }));
	f.finish(1);
	await wait(t, () => assert.equal(f.rows()[0].status, 'returning'));
	now += 91 * 60_000;
	f.submit(2, 'second', () => undefined);
	f.finish(2);
	await wait(t, () => assert.equal(f.rows()[1].status, 'ready'));
	assert.equal(f.rows()[0].status, 'returning');
	receipt.resolve('sent');
	await wait(t, () => assert.equal(f.rows()[0].status, 'sent'));
});

test('预览缩放与 QQ 原件分离，略过替换、缺失、路径越界及中断项', async t => {
	const { dir } = setup(t);
	const paths = resolvePaths({ dshHome: dir });
	mkdirSync(paths.generatedDir, { recursive: true });
	const sharp = imageDecoder();
	const data = await sharp({ create: { width: 1500, height: 5, channels: 3, background: 'white' } }).png().toBuffer();
	const sha256 = createHash('sha256').update(data).digest('hex');
	const good = { relPath: '_generated/test.png', sha256, scene: 'test', seconds: 7 };
	writeFileSync(join(paths.generatedDir, 'test.png'), data);
	writeFileSync(join(paths.workspace, 'external.png'), data);
	const items = [{ result: good }, { result: { ...good, sha256: 'changed' } },
		{ result: { ...good, relPath: 'external.png' } }, { interrupted: true }, { failed: true },
		{ result: { ...good, relPath: '_generated/missing.png' } }];
	const { content, images, albumImages, review } = await prepareDrawResults({ items, binding }, paths, new AbortController().signal);
	assert.deepEqual(images, []);
	assert.deepEqual(albumImages, []);
	const { previews } = review;
	assert.equal(previews.filter(p => p.data).length, 1);
	assert.equal((await sharp(previews[0].data).metadata()).width, 1280);
	assert.equal(content.length, 1);
	assert.match(previews[3].text, /第 4 张因服务重启中断/);
	assert.match(previews[4].text, /第 5 张生成失败/);
	assert.doesNotMatch(JSON.stringify(content), /\.png|changed/);
	const decision = review.decide('{"decisions":[{"n":1,"action":"save"}],"caption":"看这张"}');
	assert.deepEqual(await review.release(decision, 'draw-123456789abc', () => true), {
		images: [data], albumImages: [{ relPath: good.relPath, sha256 }],
	});
	await assert.rejects(prepareDrawResults({ items }, paths, AbortSignal.abort()), { name: 'AbortError' });
});

test('删除按文件与内容匹配，拒绝在途文件，重启不恢复，保留同批的其他图', async t => {
	const receipt = Promise.withResolvers();
	const f = setup(t, { deliver: (_batch, _signal, commit) => { commit(); return receipt.promise; } });
	const a = { relPath: '_generated/a.png', sha256: 'a'.repeat(64) };
	const b = { relPath: '_generated/b.png', sha256: 'b'.repeat(64) };
	f.submit(1, 'one', () => a);
	f.submit(1, 'two', () => b);
	f.finish(1);
	await wait(t, () => assert.equal(f.rows()[0].status, 'returning'));
	assert.throws(() => f.q.forgetPhoto(a.relPath, a.sha256), { status:409 });
	receipt.resolve('sent');
	await wait(t, () => assert.equal(f.rows()[0].status, 'sent'));
	assert.deepEqual(f.q.forgetPhoto(a.relPath, b.sha256), []);
	const match = [{ id:f.rows()[0].id, sessionId: binding.sessionId, index: 0, count:2 }];
	assert.deepEqual(f.q.forgetPhoto(a.relPath, a.sha256, {checkOnly:true}), match);
	assert.deepEqual(f.rows()[0].items[0].result, a);
	assert.deepEqual(f.q.forgetPhoto(a.relPath, a.sha256), match);
	f.q.close();
	assert.deepEqual(f.open().forgetPhoto(a.relPath,a.sha256), []);
	assert.deepEqual(f.rows()[0].items.map(i => i.result), [undefined, b]);
});

test('待审成图与生成指令不写队列，重启只报告中断，不重画或复活废稿', async t => {
	let purchases = 0;
	const f = setup(t, { deliver: () => 'busy' });
	f.submit(1, 'secret-call', () => {
		purchases++;
		return { bytes: Buffer.from('sensitive'), brief: 'private prompt', publish: assert.fail, canRedo:true };
	});
	f.finish(1);
	await wait(t, () => assert.equal(f.rows()[0].status, 'ready'));
	assert.deepEqual(f.rows()[0].items[0].result, { awaitingReview: true });
	assert.doesNotMatch(readFileSync(f.file,'utf8'), /secret-call|private prompt|sensitive|Buffer/);
	f.q.close();
	let restored;
	f.options.deliver = (b, signal, commit, candidates) => {
		restored = { item:b.items[0], drafts:candidates };
		return commit() && 'sent';
	};
	f.open();
	await wait(t, () => assert.equal(f.rows()[0].status, 'sent'));
	assert.ok(restored.item.interrupted);
	assert.equal(restored.item.result, undefined);
	assert.equal(restored.drafts, undefined);
	assert.equal(purchases, 1);
});
