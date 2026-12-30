import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDatabase } from '../lib/db.js';
import { getKv, setKv } from '../lib/storage/kv.js';
import { insertChatSession } from '../lib/storage/sessions.js';
import { ChatGateway } from '../lib/gateway.js';
import { chatReplyBinding } from '../lib/chat-route.js';
import { registerCoreTools } from '../lib/tools-core.js';
import { ChatDigester, ChatJournal, insertMemory, nearDuplicateSync } from '../lib/soul-memory.js';
import { createMemoryServices } from '../lib/memory-runtime.js';
import { MediaIngestor } from '../lib/media-ingest.js';

const dm = 'private:10101';
const user = { who: '甲', ownerId: 'user:master' };
const day = 86400_000;
const answer = '{"summary":"本批合成摘要"}';
const chunk = '{"chunks":[{"topic":"序章","content":"主角从花园出发。"}]}';

function fixture(t) {
	const old = process.env.DSH_HOME;
	const home = mkdtempSync(join(tmpdir(), 'memory-queue-'));
	process.env.DSH_HOME = home;
	const cleanup = [];
	const cfg = { masterQqUin: '10101', qq: { enabled: true }, memory: { autoExtract: true }, growth: { enabled: false } };
	const f = { cfg, db: openDatabase(), calls: [], sent: [], embeddings: [], model: () => answer, stt: false };
	const clock = { now: Date.now };
	async function call(prompt, opts) {
		f.calls.push(opts);
		return f.model(prompt, opts);
	}
	const worker = { enqueueRealtime: id => f.embeddings.push(id) };
	const getConfig = () => cfg;
	t.after(() => {
		for (const fn of cleanup.reverse()) fn();
		f.db.close();
		if (old === undefined) delete process.env.DSH_HOME;
		else process.env.DSH_HOME = old;
		rmSync(home, { recursive: true, force: true });
	});
	f.restart = () => {
		f.db.close();
		f.db = openDatabase();
		f.journal = new ChatJournal({ db: f.db, autoExtract: () => cfg.memory.autoExtract });
		f.digester = new ChatDigester({
			db: f.db, clock, worker, callLlm: call, journal: f.journal, related: () => [],
			getConfig: () => ({ enabled: cfg.memory.autoExtract })
		});
	};
	f.restart();
	f.runtime = () => {
		insertChatSession(f.db, { channel: 'qq', channelId: dm, sessionId: 'session', workspacePath: home, nowMs: Date.now() });
		setKv(f.db, 'owner.anchorSession', 'session');
		const channel = {
			connected: true, selfId: '999',
			async send(id, segs) {
				f.sent.push({ id, message: segs[0].data.text });
				return 'msg-' + f.sent.length;
			}
		};
		const gateway = f.gateway = new ChatGateway({ db: f.db, ctx: {}, getConfig, clock, channel, soul: {} });
		gateway.note = () => {};
		gateway.start();
		cleanup.push(() => gateway.stop());
		return createMemoryServices({
			db: f.db, clock, worker, getConfig, gateway, log() {}, testHooks: {}, persona: { name: '角色' },
			resources: { defer: fn => cleanup.push(fn) },
			llmRouter: { bound: () => call, call },
			channels: {
				voice: { readyFor: () => f.stt, transcribe: (data, opts) => ({ data, opts }) },
				channel
			}
		});
	};
	f.tools = (session, mediaIngestor) => {
		const tools = new Map();
		const ctx = { effect: fn => fn(), on() {}, tools: { register: t => tools.set(t.name, t), include(source) { this.register(source.getAll()[0]); } } };
		registerCoreTools({
			ctx, defineTool: t => t, db: f.db, clock, worker, getConfig, gateway: f.gateway, mediaIngestor,
			turns: {}, access: { sessionForTool: () => session, canEditLongtermSetting: () => true }
		});
		return tools;
	};
	f.add = (text, extra = {}) => f.journal.add(dm, { ...user, text, ...extra });
	f.seen = () => f.calls.map(c => c.userPrompt.split('\n聊天：\n').at(-1));
	f.states = () => f.db.prepare('SELECT digested FROM owner_stream ORDER BY seq').all().map(r => r.digested);
	return f;
}

test('remember 和自动提炼共用去重规则，重要性锁定仍允许收紧私密性', async t => {
	const f = fixture(t);
	const session = { ownerId: user.ownerId, channel: 'qq-private', channelId: dm };
	const remember = f.tools(session).get('remember').execute;
	const content = '下周二去看望外婆';
	const row = () => f.db.prepare('SELECT * FROM memory').get();
	await remember({ content, importance: 2 }, {});
	f.db.exec('UPDATE memory SET importance_locked=1');
	await remember({ content: content + '。', importance: 5, private: true }, {});
	assert.equal(row().importance, 2);
	assert.equal(row().visibility, 'private');
	f.model = () => JSON.stringify({ memories: [{ who: user.who, content, importance: 20 }] });
	await f.digester.run(dm, [{ ...user, text: '下周二出发' }]);
	assert.equal(row().importance, 2);
	assert.equal(row().visibility, 'private');
	f.db.exec('UPDATE memory SET importance_locked=0');
	await f.digester.run(dm, [{ ...user, text: '下周二出发' }]);
	assert.equal(row().importance, 5);
	assert.equal(f.db.prepare('SELECT count(*) AS n FROM memory').get().n, 1);
	assert.deepEqual(f.embeddings, [row().id]);
	Object.assign(session, { channel: 'qq-group', channelId: 'group:42' });
	const before = row();
	assert.doesNotMatch(await remember({ content, dueInMinutes: 2 }, {}), /#/);
	assert.match(await f.tools(session).get('forget').execute({ id: before.id }, {}), /没有找到/);
	assert.equal(f.db.prepare('SELECT count(*) AS n FROM pending').get().n, 0);
	f.digester.related = id => id === user.ownerId ? [row()] : [];
	const result = await f.digester.run(session.channelId, [{ ...user, text: '下周二出发' }]);
	assert.ok(!f.calls.at(-1).userPrompt.includes(content));
	assert.equal(result.refreshed, 0);
	assert.deepEqual(row(), before);
});

test('同一批自动记忆重复出现时也能收紧私密性，后续重复不会重新公开', async t => {
	const f = fixture(t);
	const fact = { who: user.who, content: '每周三去复查' };
	f.model = () => JSON.stringify({ memories: [fact, { ...fact, private: true, importance: 3 }] });
	await f.digester.run(dm, [{ ...user, text: fact.content }]);
	const remember = f.tools({ ownerId: user.ownerId, channel: 'qq-private', channelId: dm }).get('remember').execute;
	await remember({ content: fact.content, importance: 1 }, {});
	assert.deepEqual(f.db.prepare('SELECT visibility, importance FROM memory').all().map(r => ({ ...r })),
		[{ visibility: 'private', importance: 3 }]);
});

test('自动替换继承原记忆的私密性，角色的同频道重复记忆也可以收紧', async t => {
	const f = fixture(t);
	const line = [{ ...user, text: '预约有变' }];
	const self = { content: '我会陪着你' };
	f.model = () => JSON.stringify({ memories: [{ who: user.who, content: '周三复查', private: true }], self: [self] });
	await f.digester.run(dm, line);
	f.digester.related = id => f.db.prepare('SELECT * FROM memory WHERE owner_id = ?').all(id);
	const old = f.digester.related(user.ownerId)[0];
	f.model = () => JSON.stringify({
		memories: [{ who: user.who, content: '预约改到下个月', replaces: old.id }], self: [{ ...self, private: true }]
	});
	await f.digester.run(dm, line);
	const active = f.db.prepare("SELECT * FROM memory WHERE status='active'").all();
	assert.equal(active.length, 2);
	assert.ok(active.every(r => r.visibility === 'private' && r.id !== old.id));
});

function correction(t) {
	const f = fixture(t);
	const before = '主人下周三上午九点准时前往医院复查';
	const after = '主人下周三上午九点准时前往市医院复查';
	const seed = content => insertMemory(f.db, null, {
		ownerId: user.ownerId, channel: 'qq-private', channelId: dm, kind: 'fact', content, importance: 2,
		private: content === before
	}, Date.now());
	const id = seed(before);
	f.db.prepare("INSERT INTO vec VALUES(?, 'test', 1, 1, zeroblob(4))").run(id);
	assert.equal(nearDuplicateSync(f.db, user.ownerId, after)?.id, id);
	f.digester.related = owner => f.db.prepare("SELECT * FROM memory WHERE owner_id=? AND status='active'").all(owner);
	const run = (content, extra = {}, outdated = []) => {
		f.model = () => JSON.stringify({ memories: [{ who: user.who, content, ...extra }], outdated });
		return f.digester.run(dm, [{ ...user, text: '去的是市医院' }]);
	};
	return { ...f, id, seed, before, after, run };
}

test('自动提炼显式替换优先于近重复，保留新增细节、继承私密性并只更新对应的向量', async t => {
	const { db, id, before, after, run, embeddings } = correction(t);
	assert.equal((await run(after)).refreshed, 1);
	assert.equal((await run(before, { replaces: id })).refreshed, 1);
	const result = await run(after, { replaces: id });
	assert.equal(result.replaced, 1);
	assert.equal(result.added, 1);
	assert.equal(result.refreshed, 0);
	const [old, active] = db.prepare('SELECT * FROM memory ORDER BY id').all();
	assert.equal(old.status, 'superseded');
	assert.equal(old.superseded_by, active.id);
	assert.equal(active.status, 'active');
	assert.equal(active.visibility, 'private');
	assert.equal(active.content, after);
	assert.deepEqual(embeddings, [active.id]);
	assert.equal(db.prepare('SELECT count(*) n FROM vec').get().n, 0);
});

test('显式替换指向已存在的新说法时，合并到同一条有效记忆而不保留错误旧说法', async t => {
	const { db, id, seed, after, run, embeddings } = correction(t);
	const target = seed(after);
	const result = await run(after, { replaces: id });
	assert.equal(result.replaced, 1);
	assert.equal(result.added, 0);
	assert.equal(db.prepare('SELECT superseded_by FROM memory WHERE id=?').get(id).superseded_by, target);
	assert.equal(db.prepare("SELECT id FROM memory WHERE status='active' AND visibility='private'").get().id, target);
	assert.deepEqual(embeddings, []);
});

for (const change of ["status='archived'", "content='主人改成周四出发'", 'created_at=created_at+1', 'importance=5', 'importance_locked=1']) {
	test('提炼等待期间旧记忆发生变化，旧快照不能替换、作废或回填（' + change + '）', async t => {
		const { db, id, run, embeddings } = correction(t);
		const pending = run('预约改在下个月', { replaces: id }, [{ id }]);
		db.exec('UPDATE memory SET ' + change);
		const expected = db.prepare('SELECT * FROM memory').all();
		const result = await pending;
		assert.equal(result.replaced, 0);
		assert.equal(result.outdated, 0);
		assert.deepEqual(db.prepare('SELECT * FROM memory').all(), expected);
		assert.deepEqual(embeddings, []);
		assert.equal(db.prepare('SELECT memory_id FROM vec').get()?.memory_id, id);
	});
}

test('ordered bounded extraction commits exactly the complete rows shown, even across restart and a concurrent arrival', async t => {
	const f = fixture(t);
	const messages = Array.from({ length: 40 }, (_, i) => '[' + i + ']' + '测'.repeat(300));
	for (const text of messages) f.add(text);
	f.model = () => {
		f.add('新一轮');
		return answer;
	};
	await f.digester.digest(dm);
	const first = f.seen()[0].split('\n').length;
	assert.ok(first < 40 && first > 0);
	assert.deepEqual(f.states(), [...Array(first).fill(1), ...Array(41 - first).fill(0)]);
	f.restart();
	assert.equal(f.journal.pendingCount(), 41 - first);
	f.model = () => answer;
	for (let i = 0; i < 5 && f.journal.pendingCount(); i++) await f.digester.digest(dm);
	assert.equal(f.journal.pendingCount(), 0);
	assert.ok(f.seen().every(text => text.length <= 6000));
	assert.deepEqual(f.seen().flatMap(text => text.split('\n')), [...messages, '新一轮'].map(s => '甲：' + s));
	f.restart();
	assert.equal(await f.digester.digest(dm), null);
	assert.equal(f.db.prepare('SELECT count(*) AS n FROM memory').get().n, f.calls.length);
});

test('oversized message resumes only after its committed fragment, preserving Unicode and source IDs', async t => {
	const f = fixture(t);
	const text = '甲'.repeat(5997) + '🌙' + '乙'.repeat(6100) + '终点';
	f.add(text, { sourceId: 'example' });
	await f.digester.digest(dm);
	assert.deepEqual(f.states(), [0]);
	assert.equal(f.journal.recentEntries(dm)[0].text.length, 500);
	assert.equal(f.db.prepare('SELECT text FROM owner_stream').get().text, text);
	f.restart();
	f.add('重发', { sourceId: 'example' });
	assert.equal(f.journal.pendingCount(), 1);
	f.model = () => null;
	assert.equal(await f.digester.digest(dm), null);
	f.restart();
	f.model = () => answer;
	await f.digester.digest(dm);
	await f.digester.digest(dm);
	const [first, failed, second, third] = f.seen();
	assert.equal(second, failed);
	assert.ok(f.seen().every(s => s.length <= 6000 && s.isWellFormed()));
	assert.equal([first, second, third].map(x => x.slice(2)).join(''), text);
	assert.deepEqual(f.states(), [1]);
	assert.equal(f.db.prepare('SELECT text FROM owner_stream').get().text, text.slice(0, 500));
	assert.equal(getKv(f.db, 'digest.offset.1'), null);
});

test('durable backlog is never hydrated or truncated on failure, and ACK failure rolls back memory and indexing', async t => {
	const f = fixture(t);
	for (let i = 0; i < 130; i++) f.add('编号' + i, { at: Date.now() - 30 * day });
	f.restart();
	assert.equal(f.journal.pendingCount(), 130);
	assert.equal(f.journal.chats.get(dm).pending.length, 0);
	assert.equal(f.journal.recentEntries(dm).length, 0);
	for (const out of [null, 'invalid', '{}']) {
		f.model = () => out;
		assert.equal(await f.digester.digest(dm), null);
	}
	f.model = () => answer;
	f.db.exec("CREATE TRIGGER fail_ack BEFORE UPDATE OF digested ON owner_stream BEGIN SELECT RAISE(ABORT, 'failed'); END");
	assert.equal(await f.digester.digest(dm), null);
	assert.equal(f.db.prepare('SELECT count(*) AS n FROM memory').get().n, 0);
	assert.deepEqual(f.embeddings, []);
	assert.equal(getKv(f.db, 'digest.last'), null);
	assert.equal(f.journal.pendingCount(), 130);
	f.restart();
	f.db.exec('DROP TRIGGER fail_ack');
	f.digester.note = () => { throw Error('panel'); };
	await f.digester.digest(dm);
	assert.equal(new Set(f.seen()).size, 1);
	assert.equal(f.journal.pendingCount(), 50);
	assert.equal(f.embeddings.length, 1);
	assert.equal(f.db.prepare('SELECT count(*) AS n FROM memory').get().n, 1);
});

test('private owner changes cut recent context and separate extraction batches even with identical names', async t => {
	const f = fixture(t);
	f.add('旧消息');
	f.add('旧回答', { self: true, ownerId: null });
	f.add('另一人', { ownerId: 'user:guest' });
	f.add('新回答', { self: true, ownerId: null });
	f.restart();
	assert.deepEqual(f.journal.recent(dm, 20, user.ownerId), []);
	assert.deepEqual(f.journal.recent(dm, 20, 'user:guest'), ['甲：另一人', '我：新回答']);
	assert.deepEqual(f.journal.recentAcrossChannels(user.ownerId), []);
	assert.deepEqual(f.journal.recentAcrossChannels('user:guest')[0].lines, ['甲：另一人', '我：新回答']);
	f.cfg.behavior = { turnMood: { enabled: true } };
	await f.runtime().judgeMood('user:guest', '甲', '今天过得好吗', dm);
	assert.doesNotMatch(f.calls.shift().userPrompt, /旧消息|旧回答/);
	await f.digester.digest(dm);
	await f.digester.digest(dm);
	assert.deepEqual(f.seen(), ['甲：旧消息\n我：旧回答', '甲：另一人\n我：新回答']);
});

test('an oversized final assistant response remains eligible without replaying the user or attributing claims to them', async t => {
	const f = fixture(t);
	f.add('请讲一个故事');
	const body = '故事'.repeat(4500);
	f.add(body, { self: true, ownerId: null });
	await f.digester.digest(dm);
	f.restart();
	f.model = () => '{"summary":"故事续篇","memories":[{"who":"对方","content":"不应归到对方名下"}]}';
	for (let i = 0; i < 2; i++) {
		assert.deepEqual(f.journal.due(Date.now(), 0, Infinity), [dm]);
		await f.digester.digest(dm);
	}
	assert.deepEqual(f.states(), [1, 1]);
	assert.equal(f.seen().slice(1).map(text => text.slice(2)).join(''), body);
	assert.equal(getKv(f.db, 'digest.reply.2'), null);
	assert.equal(f.db.prepare("SELECT count(*) AS n FROM memory WHERE kind='fact'").get().n, 0);
});

test('a previous account’s unmatched proactive line stays unacknowledged and does not block a new owner', async t => {
	const f = fixture(t);
	for (let i = 0; i < 100; i++) f.add('不应转送', { ownerId: 'user:previous', self: true, proactive: true });
	f.add('当前账号');
	await f.digester.digest(dm);
	assert.deepEqual(f.seen(), ['甲：当前账号']);
	assert.deepEqual(f.states(), [...Array(100).fill(0), 1]);
});

test('manual-only rows expire after seven days and never block snapshot or become automatic on re-enable', async t => {
	const f = fixture(t);
	f.add('原待办', { at: Date.now() - 20 * day });
	f.cfg.memory.autoExtract = false;
	f.add('过期短期', { at: Date.now() - 8 * day });
	f.add('手动整理');
	f.restart();
	assert.deepEqual(f.states(), [0, 2]);
	const { storage, digester, journal } = f.runtime();
	await digester.check();
	assert.equal(f.calls.length, 0);
	digester.running = true;
	assert.equal(storage.check(), undefined);
	digester.running = false;
	assert.equal((await storage.check()).ok, true);
	assert.equal(storage.check(), undefined);
	f.cfg.memory.autoExtract = true;
	await digester.check();
	assert.deepEqual(f.states(), [1, 2]);
	assert.doesNotMatch(f.seen()[0], /手动整理/);
	assert.deepEqual(journal.due(Date.now(), 0, 1), []);
	f.cfg.memory.autoExtract = false;
	await digester.digest(dm, { manual: true });
	assert.deepEqual(f.states(), [1, 1]);
	assert.equal(f.seen()[1], '甲：手动整理');
	journal.add(dm, { ...user, text: '只留七天' });
	journal.prune(Date.now() + 8 * day);
	assert.deepEqual(f.states(), []);
});

async function submit(f, ingestor, spec = {}) {
	const complete = ingestor.onComplete;
	const done = Promise.withResolvers();
	ingestor.onComplete = async (j, binding) => { await complete?.(j, binding); done.resolve(j); };
	ingestor.submit({ title: '测试', kind: 'book', rawText: '花园里有一盏灯。',
		notifyBinding: chatReplyBinding(f.gateway, 'session', { channelId: dm }), ...spec });
	const job = await done.promise;
	ingestor.onComplete = complete;
	await f.gateway.outbox.flush({ force: true });
	return job;
}

test('只有主人 QQ 当前轮次可以申请作品入库通知，复用会话的其他渠道不会代发', async t => {
	const f = fixture(t);
	f.runtime();
	const submitted = [];
	const tool = f.tools({}, { submit(spec) { submitted.push(spec); return { id: 'job', title: '测试' }; } }).get('work_memory');
	const bindingId = f.gateway.bound.get('session').id;
	const turn = f.gateway.replies.open('session');
	turn.qqInput = true;
	turn.chatBinding = chatReplyBinding(f.gateway, 'session', { channelId: dm });
	for (const channelId of [dm, 'owner:master', '', 'bili:123']) {
		f.gateway.currentTurnRoute = () => ({ sessionId: 'session', bindingId, channelId });
		await tool.execute({ action: 'ingest', source: '测试' }, {});
	}
	f.gateway.channel.selfId = '998';
	f.gateway.currentTurnRoute = () => ({ sessionId: 'session', bindingId, channelId: dm });
	await tool.execute({ action: 'ingest', source: '测试' }, {});
	assert.equal(submitted.length, 5);
	assert.equal(submitted[0].notifyBinding.account, '999');
	assert.deepEqual(submitted.map(s => s.notifyBinding?.target ?? ''), [dm, '', '', '', '']);
});

test('分段阅读和最终观后感都使用当前配置的角色名', async t => {
	const f = fixture(t);
	const { mediaIngestor } = f.runtime();
	mediaIngestor.personaName = () => '小风';
	const prompts = [];
	f.model = prompt => {
		prompts.push(prompt);
		return prompts.length === 1 ? chunk : '{"summary":"阅读完毕"}';
	};
	assert.equal((await submit(f, mediaIngestor)).status, 'done');
	assert.equal(prompts.length, 2);
	assert.match(prompts[0], /帮「小风」/);
	assert.match(prompts[1], /你是「小风」/);
	assert.match(prompts[1], /用你平时/);
});

test('作品完成时原会话已解绑或任务只有旧频道名时不会改投', async t => {
	const f = fixture(t);
	const { mediaIngestor } = f.runtime();
	f.model = () => chunk;
	await submit(f, mediaIngestor, { notifyChannel: dm, notifyBinding: null });
	f.model = () => { f.gateway.unbindSession('session'); return chunk; };
	await submit(f, mediaIngestor);
	assert.deepEqual(f.sent, []);
	assert.equal(f.gateway.outbox.size(), 0);
});

test('作品入库通知在 QQ 离线期间保留，重连账号变化后取消发送', async t => {
	const f = fixture(t);
	const { mediaIngestor } = f.runtime();
	f.model = () => {
		Object.assign(f.gateway.channel, { connected: false, selfId: '' });
		return chunk;
	};
	await submit(f, mediaIngestor);
	assert.equal(f.gateway.outbox.size(), 1);
	Object.assign(f.gateway.channel, { connected: true, selfId: '998' });
	await f.gateway.outbox.flush({ force: true });
	assert.deepEqual(f.sent, []);
	assert.equal(f.db.prepare('SELECT status FROM outbox').get().status, 'cancelled');
});

test('disabled, unavailable and empty import output do not create a completed work or send a success receipt', async t => {
	const f = fixture(t);
	const { mediaIngestor } = f.runtime();
	f.cfg.backgroundModels = { tasks: { importText: { route: 'off' } } };
	const disabled = await submit(f, mediaIngestor);
	assert.match(disabled.error, /已停用/);
	assert.equal(disabled.status, 'failed');
	assert.equal(f.calls.length, 0);
	f.cfg.backgroundModels = {};
	for (const out of [null, '', '{"chunks":[],"runningSummary":"没有可用细节也不能拿整个 JSON 当作剧情块"}', '{"chunks":[{"content":" "}]}' ]) {
		f.model = () => out;
		const job = await submit(f, mediaIngestor);
		assert.equal(job.status, 'failed');
		assert.equal(job.chunks_added, 0);
		assert.equal(job.done_units, 0);
	}
	assert.equal(f.sent.length, 5);
	assert.ok(f.sent.every(r => r.id === dm));
	for (const r of f.sent) assert.doesNotMatch(r.message, /看完记进/);
	assert.equal(f.db.prepare('SELECT count(*) AS n FROM media_work').get().n, 0);
});

test('partial work persists with actual progress, summary failure keeps old work metadata, and STT is resolved per queued job', async t => {
	const f = fixture(t);
	const { mediaIngestor } = f.runtime();
	const transcribe = [];
	const get = mediaIngestor.getTranscribe;
	mediaIngestor.getTranscribe = () => { const fn = get(); transcribe.push(fn); return fn; };
	f.model = () => f.calls.length === 1 ? chunk : null;
	const partial = await submit(f, mediaIngestor, { rawText: '花'.repeat(8000) });
	assert.equal(partial.status, 'partial');
	assert.equal(partial.chunks_added, 1);
	assert.equal(partial.total_units, 2);
	assert.equal(partial.done_units, 1);
	assert.match(f.sent[0].message, /只整理了一部分/);
	const work = () => f.db.prepare('SELECT * FROM media_work WHERE id=?').get(partial.work_id);
	assert.equal(work().status, 'in_progress');
	f.stt = true;
	f.model = prompt => prompt.includes('本次读完的要点') ? '{"summary":"新版摘要"}' : chunk;
	const full = await submit(f, mediaIngestor, { aliases: '别名', impression: '之前的感想' });
	assert.equal(full.status, 'done');
	assert.match(f.sent[1].message, /看完记进/);
	assert.equal(work().status, 'completed');
	f.stt = false;
	f.model = prompt => prompt.includes('本次读完的要点') ? '' : chunk;
	const interrupted = await submit(f, mediaIngestor, { status: 'in_progress', impression: '不应覆盖' });
	assert.equal(interrupted.status, 'partial');
	assert.equal(work().summary, '新版摘要');
	assert.equal(work().aliases, '别名');
	assert.equal(work().impression, '之前的感想');
	assert.equal(work().status, 'completed');
	assert.equal(transcribe[0], null);
	assert.deepEqual(transcribe[1]('sample'), { data: 'sample', opts: { allowEmpty: true } });
	assert.equal(transcribe[2], null);
	f.db.prepare("UPDATE media_ingest_job SET status='running' WHERE id=?").run(interrupted.id);
	const restarted = new MediaIngestor({ db: f.db });
	assert.equal(restarted.get(interrupted.id).status, 'partial');
});

function repeatThenReplace(t) {
	const f = fixture(t);
	const before = '主人下周三上午九点准时前往医院复查';
	const after = '主人下周三上午九点准时前往市医院复查';
	const id = insertMemory(f.db, null, { ownerId: user.ownerId, channel: 'qq-private', channelId: dm,
		kind: 'fact', content: before, importance: 2 }, Date.now() - day);
	f.digester.related = owner => f.db.prepare("SELECT * FROM memory WHERE owner_id=? AND status='active'").all(owner);
	f.model = () => JSON.stringify({ memories: [
		{ who: user.who, content: before, private: true },
		{ who: user.who, content: after, replaces: id },
		{ who: user.who, content: '主人改到周六去学校取书', replaces: id }
	], outdated: [{ id }] });
	const pending = f.digester.run(dm, [{ ...user, text: '复查时间是下周三上午九点，去的是市医院' }]);
	return { f, after, id, pending };
}

test('同批重复刷新不吞掉显式修正，隐私升级随更正保留，同一旧编号只替换一次', async t => {
	const { f, after, pending } = repeatThenReplace(t);
	const result = await pending;
	assert.equal(result.replaced, 1);
	assert.equal(result.outdated, 0);
	const rows = f.db.prepare('SELECT * FROM memory ORDER BY id').all();
	assert.equal(rows.length, 2);
	assert.equal(rows[0].superseded_by, rows[1].id);
	assert.equal(rows[1].content, after);
	assert.equal(rows[1].visibility, 'private');
	assert.deepEqual(f.embeddings, [rows[1].id]);
});

test('同批更正前若已被手动改写，随附的旧说法也不得重新写回', async t => {
	const { f, id, pending } = repeatThenReplace(t);
	f.db.prepare("UPDATE memory SET content=?, keywords=? WHERE id=?").run('主人已经取消所有预约', '取消 预约', id);
	const expected = f.db.prepare('SELECT * FROM memory').all();
	await pending;
	assert.deepEqual(f.db.prepare('SELECT * FROM memory').all(), expected);
	assert.deepEqual(f.embeddings, []);
});
