import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveOrCreateBiliPerson } from '../lib/storage/people.js';
import { openDatabase } from '../lib/db.js';
import { insertChatSession, findChatSessionBySessionId, findChatSession } from '../lib/storage/sessions.js';
import { ChatDigester, ChatJournal, insertMemory } from '../lib/soul-memory.js';
import { DiaryWriter, makeMoodJudge } from '../lib/behavior.js';
import { SlangLearner, slangConfig } from '../lib/slang.js';
import { LifeEngine } from '../lib/life.js';
import { WeeklyCompressor } from '../lib/weekly.js';
import { createMemoryServices } from '../lib/memory-runtime.js';
import { ownerSources, ownerMemory } from '../lib/background-ownership.js';
import { ownerDigestPrompt, recordTogether, togetherState, togetherLines, editTogether } from '../lib/together.js';
import { sendDmReply } from '../lib/dm-reply.js';

const day = 86400_000;
const master = 'user:master';
const dm = 'private:10101';
const web = 'owner:master';
const at = Date.parse('2026-05-05T20:00:00+08:00');
const utterance = { who: '同名', ownerId: master, text: '蓝色测试灯' };
const reply = { self: true, text: '测试灯在左边' };

function fixture(t) {
	const old = process.env.DSH_HOME;
	const root = mkdtempSync(join(tmpdir(), 'background-test-'));
	process.env.DSH_HOME = root;
	const db = openDatabase();
	const cleanup = [];
	t.after(() => {
		for (const fn of cleanup.reverse()) fn();
		db.close();
		if (old == null) delete process.env.DSH_HOME;
		else process.env.DSH_HOME = old;
		rmSync(root, { recursive: true, force: true });
	});
	const cfg = { masterQqUin: '10101', bili: { masterUid: '30303' }, behavior: { turnMood: { enabled: true } } };
	const calls = [];
	const context = { at, answer: '{}', cfg };
	const deps = {
		db, clock: { now: () => context.at }, getConfig: () => cfg, getOwner: () => ownerSources(cfg),
		personaName: () => '测试角色', masterChannelId: () => 'private:' + cfg.masterQqUin,
		callLlm: async (prompt, opts) => { calls.push({ prompt, opts }); return context.answer; }
	};
	function write(content, patch = {}, when = at) {
		return insertMemory(db, null, { ownerId: master, channel: 'qq-private', channelId: dm,
			kind: 'fact', sourceSession: 'chat', content, ...patch }, when);
	}
	function expect(task, owner, feature = task) {
		assert.ok(calls.length, 'missing ' + task);
		const { prompt, opts } = calls.shift();
		assert.equal(opts.task, task);
		assert.equal(opts.feature, feature);
		assert.equal(opts.ownerScope, owner ? 'owner' : undefined);
		if (!owner) assert.equal(opts.isOwnerCurrent, undefined);
		if (feature !== 'import') {
			assert.ok(opts.systemPrompt && opts.userPrompt);
			assert.equal(prompt, opts.systemPrompt + '\n' + opts.userPrompt);
			assert.doesNotMatch(opts.systemPrompt, /同名|测试灯|测试角色|2026-05|客户甲|private:10101/);
		}
		return opts;
	}
	function runtime() {
		const gateway = {
			db, isOurSession: () => true, isMasterChannel: id => id === web, note() {}, titleOf: () => '同名',
			ownerAnchorSession: () => findChatSession(db, 'hub', web),
			chatForSession: id => findChatSessionBySessionId(db, id)
		};
		return createMemoryServices({
			...deps, gateway, resources: { defer: fn => cleanup.push(fn) }, persona: { name: '测试角色' },
			channels: {
				channel: {}, browser: { runAutonomous: () => 'auto', run: () => 'panel' },
				douyinBrowser: { run: () => 'legacy' }
			},
			log() {}, testHooks: {}, worker: { enqueueRealtime() {} },
			llmRouter: { providers: () => [{ id: 'aliyun' }], bound: () => deps.callLlm, call: deps.callLlm }
		});
	}
	return { ...deps, cfg, context, calls, write, expect, runtime };
}

test('extract checks every speaker and attached memory regardless of shared display names', async t => {
	const f = fixture(t);
	let known = [];
	const digester = new ChatDigester({ ...f, related: id => id === master ? known : [] });
	const run = async (id, ok, lines = [utterance, reply]) => {
		await digester.run(id, lines);
		return f.expect('extract', ok);
	};
	const first = await run(dm, true);
	assert.match(first.userPrompt, /蓝色测试灯/);
	const second = await run(dm, true, [{ ...utterance, who: '客户甲' }, reply]);
	assert.equal(first.systemPrompt, second.systemPrompt);
	await run('bili:30303', true);
	for (const id of ['private:20202', 'bili:40404', 'group:10101', 'douyin-group:10101', 'desktop-pet:master', 'unknown']) await run(id, false);
	for (const bad of [{ ownerId: 'user:other' }, { ownerId: null }, { kind: 'history-import' }, { sourceId: 'import:1' }]) {
		await run(dm, false, [{ ...utterance, ...bad }, utterance, reply]);
	}
	for (const patch of [{ ownerId: 'user:other' }, { sourceSession: 'history-import' }, { about: 'user:other' },
		{ sourceSession: '' }, { channel: 'qq-group', channelId: 'group:10101' }]) {
		const id = f.write('不属于本次私聊的附带材料', patch);
		known = [f.db.prepare('SELECT * FROM memory WHERE id=?').get(id)];
		assert.match((await run(dm, false)).userPrompt, /附带材料/);
	}
	f.cfg.masterQqUin = '20202';
	assert.equal(first.isOwnerCurrent(), false);
});

test('verified room and Web journal provenance survives restart, binding change revokes the prior batch', async t => {
	const f = fixture(t);
	const bind = sessionId => insertChatSession(f.db, {
		channel: 'hub', channelId: web, sessionId, workspacePath: '/fixture', nowMs: at
	});
	const a = bind('web-a');
	const journal = new ChatJournal({ db: f.db });
	for (const [id, source] of [[web, `web-v2:${a.id}:web-a:msg1`], ['room:master', 'room:request1']]) {
		journal.add(id, { ...utterance, sourceId: source + ':u' });
		journal.add(id, { ...reply, ownerId: master, sourceId: source + ':a' });
	}
	const { digester } = f.runtime();
	f.context.answer = '{"summary":"本人合成小结"}';
	await digester.digest(web);
	const old = f.expect('extract', true);
	assert.equal(old.isOwnerCurrent(), true);
	await digester.digest('room:master');
	f.expect('extract', true);
	f.context.answer = '{}';
	await digester.run('room:master', [utterance]);
	f.expect('extract', false);
	await digester.run(web, [{ ...utterance, sourceId: 'web:web-b:msg2:u' }]);
	f.expect('extract', false);
	const b = bind('web-b');
	assert.equal(old.isOwnerCurrent(), false);
	await digester.run(web, [{ ...utterance, sourceId: `web-v2:${a.id}:web-a:msg3:u` }]);
	f.expect('extract', false);
	await digester.run(web, [{ ...utterance, sourceId: 'web:web-b:legacy:u' }]);
	f.expect('extract', false);
	await digester.run(web, [{ ...utterance, sourceId: `web-v2:${b.id}:web-b:msg4:u` }]);
	f.expect('extract', true);
	const prior = f.db.prepare("SELECT * FROM memory WHERE channel_id=? AND kind='episode'").get(web);
	assert.match(prior.source_session, /^chat:web:/);
	digester.related = id => id === master ? [prior] : [];
	await digester.run(web, [{ ...utterance, sourceId: `web-v2:${b.id}:web-b:msg5:u` }]);
	assert.match(f.expect('extract', false).userPrompt, /本人合成小结/);
	digester.related = () => [];
	// Reactivating Web A increments the binding id even though the session is the same.
	f.db.prepare("UPDATE chat_session SET status='retired' WHERE id=?").run(b.id);
	f.db.prepare("UPDATE chat_session SET status='active', id=? WHERE id=?").run(b.id + 1, a.id);
	assert.equal(old.isOwnerCurrent(), false);
	await digester.run(web, [{ ...utterance, sourceId: `web-v2:${a.id}:web-a:msg1:u` }]);
	f.expect('extract', false);
	await digester.run(web, [{ ...utterance, sourceId: `web-v2:${b.id + 1}:web-a:msg6:u` }]);
	f.expect('extract', true);
});

test('reflection has its own task with two verified dates and a live owner check', async t => {
	const f = fixture(t);
	const digester = new ChatDigester({ ...f, journal: new ChatJournal({ db: f.db }), growth: () => ({ enabled: true }) });
	f.write('我和朋友商量分工时先听了她的意见', { ownerId: 'self' }, at - day);
	f.write('我在意见不一致时让大家轮流说出想法', { ownerId: 'self' });
	f.write('这句不能参加反思练习', { ownerId: 'self', sourceSession: 'history-import' });
	await digester.check();
	const call = f.expect('reflection', true, 'extract');
	assert.doesNotMatch(call.userPrompt, /不能参加/);
	f.cfg.masterQqUin = '';
	assert.equal(call.isOwnerCurrent(), false);
});

test('mixed references do not erase QQ side notes or grant derived summaries a personal scope', async t => {
	const f = fixture(t);
	const journal = new ChatJournal({ db: f.db });
	const foreign = f.write('来自其他渠道', { ownerId: 'self', channelId: 'group:9', channel: 'qq-group' });
	const digester = new ChatDigester({
		...f, journal, growth: () => ({ enabled: true }), ownerDigestPrompt,
		related: id => id === 'self' ? [f.db.prepare('SELECT * FROM memory WHERE id=?').get(foreign)] : [],
		onOwnerDigest: batch => recordTogether(f.db, batch)
	});
	const event = '我们一起修好了蓝色测试灯';
	const reflection = '我很喜欢这盏灯的颜色';
	f.context.answer = JSON.stringify({ summary: '今天修了灯', together: { event, reflection },
		self: [{ content: '我和别人一起动手时会先听对方的想法' }] });
	await digester.run(dm, [{ ...utterance, text: event }, { ...reply, text: reflection }]);
	f.expect('extract', false);
	assert.equal(togetherState(f.db, dm, at).experiences[0].text, event);
	f.write('我在讨论时习惯写下大家的意见', { ownerId: 'self' }, at - day);
	await digester.check();
	f.expect('reflection', false, 'extract');
	await new LifeEngine(f).runDream(master);
	f.expect('dream', false);
});

test('extract checks the growth observations actually included in the next prompt', async t => {
	const f = fixture(t);
	const digester = new ChatDigester({ ...f, growth: () => ({ enabled: true }), related: () => [] });
	f.context.answer = '{"growth":[{"target":"character","text":"放松时先说一件开心的小事"}]}';
	await digester.run(dm, [utterance, reply]);
	f.expect('extract', true);
	f.context.answer = '{}';
	await digester.run(dm, [utterance, reply]);
	assert.match(f.expect('extract', true).userPrompt, /开心的小事/);
	f.context.answer = '{"growth":[{"target":"perspective","text":"群聊遇到争论时会主动听取双方观点"}]}';
	await digester.run('group:1', [utterance, reply]);
	f.expect('extract', false);
	f.context.answer = '{}';
	await digester.run(dm, [utterance, reply]);
	assert.match(f.expect('extract', false).userPrompt, /群聊遇到争论/);
});

test('mood and slang use actual private identities, never names, groups or imported examples', async t => {
	const f = fixture(t);
	let recent = [utterance, reply];
	const judge = makeMoodJudge({ ...f, recentEntries: () => recent });
	const learner = new SlangLearner({ ...f, getConfig: () => slangConfig(), titleOf: () => '同名' });
	for (const [id, owner] of [[dm, true], ['private:20202', false], ['group:10101', false]]) {
		await judge(master, '同名', '测试灯', id);
		f.expect('mood', owner);
		for (let n = 0; n < 5; n++) learner.observe(id, '同名', '测试灯' + n);
		assert.equal((await learner.learn(id)).ok, true);
		f.expect('slang', owner);
	}
	await judge('user:friend', '同名', '测试灯', dm);
	f.expect('mood', false);
	recent = [{ ...utterance, ownerId: 'user:friend' }];
	await judge(master, '同名', '测试灯', dm);
	f.expect('mood', false);
	learner.importEntries(dm, { terms: [{ term: '导入测试', meaning: '批量资料' }] });
	await learner.learn(dm);
	assert.match(f.expect('slang', false).userPrompt, /批量资料/);
});

test('schedule, dream and import adapters split tasks, imported or unprovable material stays API only', async t => {
	const f = fixture(t);
	f.write('测试灯能变色');
	const { life, historyImporter, mediaIngestor } = f.runtime();
	assert.equal(life.browse({}), 'auto');
	assert.equal(life.douyinBrowse({}), 'legacy');
	await life.generateDayPlan('2026-05-01');
	const first = f.expect('schedule', true);
	await life.generateDayPlan('2026-05-02');
	assert.equal(f.expect('schedule', true).systemPrompt, first.systemPrompt);
	await life.runDream(master);
	f.expect('dream', true);
	await historyImporter.life.runDream(master);
	f.expect('importDream', false, 'dream');
	await historyImporter.callLlm('导入');
	f.expect('importHistory', false, 'import');
	await mediaIngestor.callTextLlm('导入');
	f.expect('importText', false, 'import');
	await mediaIngestor.callVisionLlm('导入');
	const vision = f.expect('importVision', false, 'import');
	assert.equal(vision.defaultApi, undefined);
	assert.equal(vision.strictImages, true);
	assert.equal(vision._target, undefined);
	f.write('非本人', { ownerId: 'user:friend' });
	await life.runDream('user:friend');
	f.expect('dream', false);
	const extra = new LifeEngine(f);
	extra.transcriptSample = () => '没有逐条身份的档案';
	await extra.runDream(master);
	assert.match(f.expect('dream', false).userPrompt, /逐条身份/);
	f.write('导入的测试灯', { sourceSession: 'history-import' });
	await life.runDream(master);
	f.expect('dream', false);
});

test('Dream reuses personal profiles but never reclassifies an imported update', async t => {
	const f = fixture(t);
	const life = new LifeEngine(f);
	f.write('测试灯能变色');
	f.context.answer = '{"profile":"本人写作素材"}';
	await life.runDream(master);
	f.expect('dream', true);
	await life.runDream(master);
	assert.match(f.expect('dream', true).userPrompt, /本人写作素材/);
	f.context.answer = '{"profile":"批量导入的印象"}';
	await life.runDream(master, { imported: true });
	f.expect('importDream', false, 'dream');
	await life.runDream(master);
	assert.match(f.expect('dream', false).userPrompt, /批量导入的印象/);
});

test('diary retains mixed inputs on API, excludes unverified historical excerpts on personal days', async t => {
	const f = fixture(t);
	const diary = new DiaryWriter(f);
	f.context.answer = '{"diary":"混合日的记录","topics":[]}';
	f.write('测试灯', { kind: 'episode' });
	f.write('群聊小结', { kind: 'episode', channel: 'qq-group', ownerId: 'group:1', channelId: 'group:1' });
	await diary.tick({ force: true });
	assert.match(f.expect('diary', false).userPrompt, /群聊小结/);
	f.write('旧日记无从核实', { ownerId: 'self', kind: 'diary', channel: 'self', channelId: '', sourceSession: '' });
	f.context.at += day;
	f.write('今天一起修了测试灯', { kind: 'episode' }, f.context.at);
	f.context.answer = '{"diary":"本人独有的记录","topics":[]}';
	await diary.tick({ force: true });
	const first = f.expect('diary', true);
	assert.match(first.userPrompt, /今天一起/);
	assert.doesNotMatch(first.userPrompt, /混合日|无从核实/);
	f.context.at += day;
	await diary.tick({ force: true });
	const next = f.expect('diary', true);
	assert.equal(first.systemPrompt, next.systemPrompt);
	assert.match(next.userPrompt, /本人独有/);
	f.write('好友聊过的', { ownerId: 'self', channelId: 'private:20202' }, f.context.at);
	await diary.tick({ force: true });
	assert.match(f.expect('diary', false).userPrompt, /好友聊过的/);
	f.cfg.masterQqUin = '';
	assert.equal(first.isOwnerCurrent(), false);
});

test('weekly checks every source including imported, same-account mixed and self rows', async t => {
	const f = fixture(t);
	const weekly = new WeeklyCompressor(f);
	f.context.at += 14 * day;
	f.context.answer = '合成周记';
	for (const [patch, owner] of [[{}, true], [{ ownerId: 'self' }, true],
		[{ ownerId: 'user:friend' }, false], [{ channel: 'qq-group', channelId: 'group:1' }, false],
		[{ sourceSession: 'history-import' }, false], [{ channel: 'self', channelId: '', ownerId: 'self', sourceSession: '', kind: 'diary' }, false]]) {
		f.write('客户甲', patch);
		if (patch.sourceSession === 'history-import') f.write('同账号正常记录');
		const result = await weekly.runOne();
		assert.equal(result.ok, true, result.error);
		f.expect('weekly', owner, 'diary');
	}
});

const movie = '月球探险记';
const event = '我们一起看完了' + movie;
const reflection = '我很喜欢片尾的花海';
const thought = '我还想知道片尾的花是什么';
const extract = JSON.stringify({
	summary: '一起看完一部合成电影',
	works: [{ title: movie, kind: 'movie', status: 'completed' }, { title: '仅在画面里的影片', kind: 'movie' }],
	together: { event, reflection }, thought
});
function receipt(prefix) {
	return [
		{ ...utterance, text: event, ...(prefix && { sourceId: prefix + ':u' }) },
		{ ...reply, text: reflection + '。' + thought, ownerId: master, ...(prefix && { sourceId: prefix + ':a' }) }
	];
}
function ownerRuntime(t) {
	const f = fixture(t);
	f.cfg.masterQqUin = '';
	f.cfg.qq = { enabled: false };
	f.cfg.bili = { masterUid: '30303', enabled: true, autoReply: true };
	const bind = sessionId => insertChatSession(f.db, {
		channel: 'hub', channelId: web, sessionId, workspacePath: '/fixture', nowMs: at
	});
	const hub = bind('owner-1');
	f.context.answer = extract;
	const webReceipt = 'web-v2:' + hub.id + ':owner-1:msg';
	return { ...f, ...f.runtime(), bind, hub, webReceipt };
}

test('无 QQ 时 Dream 只核对当前主人私信和本次 Web 绑定已归档的原话', async t => {
	t.mock.timers.enable({ apis: ['Date'], now: at });
	const { db, life, chatArchive, journal, cfg, bind, webReceipt, hub, write, expect } = ownerRuntime(t);
	delete cfg.qq;
	delete cfg.masterQqUin;
	cfg.chatArchive = { enabled: true };
	cfg.memory = { transcriptReview: true };
	resolveOrCreateBiliPerson(db, { biliUid: '30303', masterBiliUid: '30303', nickname: '主人', nowMs: at });
	t.mock.timers.tick(10);
	const review = () => life.transcriptSample(master, [{ created_at: at }], { qq_uin: '10101', bili_uid: '40404' });
	const line = text => ({ text, ownerId: master, who: '主人' });
	journal.add('bili:30303', line('当前主人私信'));
	journal.add(web, { ...line('第一次主会话'), sourceId: webReceipt + ':u' });
	chatArchive.add(web, line('没有本轮凭据'));
	chatArchive.add(dm, line('历史账号私信'));
	assert.match(review(), /当前主人私信/);
	assert.match(review(), /第一次主会话/);
	assert.doesNotMatch(review(), /没有本轮凭据|历史账号私信/);
	write('一条有依据的记忆', { channel: 'dsh', channelId: web, sourceSession: 'chat:web:' + hub.id });
	await life.runDream(master);
	assert.match(expect('dream', false).userPrompt, /第一次主会话/);
	const next = bind('owner-2');
	cfg.bili.masterUid = '';
	const prefix = 'web-v2:' + next.id + ':owner-2:';
	journal.add(web, { ...line('第二次主会话'), sourceId: prefix + 'kept:u' });
	cfg.chatArchive.enabled = false;
	journal.add(web, { ...line('未存档的内容'), sourceId: prefix + 'hidden:u' });
	assert.match(review(), /第二次主会话/);
	assert.doesNotMatch(review(), /未存档|第一次|当前主人私信|历史账号|没有本轮凭据/);
	cfg.memory.transcriptReview = false;
	assert.equal(review(), '');
});

for (const [channel, prefix, source] of [
	[web, null, 'chat:web:'], ['bili:30303', '', 'chat'], ['room:master', 'room:voice', 'chat:room'],
	['desktop-pet:master', 'pet:voice', 'chat:desktop-pet'], ['desktop-pet:master', 'pet:share:question', 'chat:desktop-pet']
]) test('无 QQ 主会话同次提取作品、共同经历和念头，保留原订阅范围 ' + (prefix || channel), async t => {
	const { db, digester, journal, expect, calls, webReceipt, hub } = ownerRuntime(t);
	for (const line of receipt(prefix ?? webReceipt)) journal.add(channel, line);
	await digester.digest(channel);
	const subscribed = channel !== 'desktop-pet:master';
	const request = expect('extract', subscribed);
	assert.match(request.systemPrompt, /"works"/);
	assert.ok(request.systemPrompt.includes(ownerDigestPrompt));
	assert.equal(calls.length, 0);
	const owner = digester.getOwner();
	assert.equal(owner.qq, '');
	const episode = db.prepare("SELECT * FROM memory WHERE kind='episode'").get();
	assert.equal(episode.source_session, channel === web ? source + hub.id : source);
	assert.equal(ownerMemory(episode, owner), subscribed);
	const works = db.prepare('SELECT title, owner_id FROM media_work WHERE scope=?').all('owner');
	assert.deepEqual(works.map(w => [w.title, w.owner_id]), [[movie, master]]);
	const state = togetherState(db, owner, at);
	assert.deepEqual(state.experiences.map(i => i.text), [event]);
	assert.deepEqual(state.thoughts.map(i => i.text), [thought]);
	assert.ok(togetherLines(db, owner, '有什么心事', at).join('').includes(thought));
	editTogether(db, owner, { action: 'done', id: state.thoughts[0].id }, at);
	assert.deepEqual(togetherLines(db, owner, '有什么心事', at), []);
	db.prepare("UPDATE memory SET content='修改了来源' WHERE id=?").run(episode.id);
	assert.deepEqual(togetherState(db, owner, at).experiences, []);
});

for (const [channel, prefix] of [['room:master', 'room:done'], ['desktop-pet:master', 'pet:done']]) {
	test('已经完成的本地问答在主会话暂时不可用时仍能整理，重新绑定后可查 ' + channel, async t => {
		const { db, digester, journal, cfg, bind, hub, expect } = ownerRuntime(t);
		cfg.bili = { enabled: false };
		for (const line of receipt(prefix)) journal.add(channel, line);
		db.prepare("UPDATE chat_session SET status='retired' WHERE id=?").run(hub.id);
		assert.equal(digester.getOwner().web, null);
		await digester.digest(channel);
		const request = expect('extract', channel === 'room:master');
		assert.match(request.systemPrompt, /"works"/);
		assert.deepEqual(togetherState(db, digester.getOwner(), at), { bound:false, thoughts:[], experiences:[] });
		bind('owner-2');
		const state = togetherState(db, digester.getOwner(), at);
		assert.deepEqual(state.experiences.map(i => i.text), [event]);
		assert.deepEqual(state.thoughts.map(i => i.text), [thought]);
		assert.equal(db.prepare("SELECT title FROM media_work WHERE scope='owner'").get().title, movie);
	});
}

test('桌宠已完结问答在整理期间切换 Web 主会话也不会丢失，不增加订阅范围', async t => {
	const { db, digester, bind, expect } = ownerRuntime(t);
	const batch = digester.run('desktop-pet:master', receipt('pet:complete'));
	bind('owner-2');
	await batch;
	expect('extract', false);
	const state = togetherState(db, digester.getOwner(), at);
	assert.deepEqual(state.experiences.map(i => i.text), [event]);
	assert.equal(db.prepare("SELECT title FROM media_work WHERE scope='owner'").get().title, movie);
});

test('桌宠小结、无配对凭据、旧宿主、群聊和其他私信都不能作为主人附加整理来源', async t => {
	const { db, digester, calls, webReceipt } = ownerRuntime(t);
	const pet = receipt('pet:id');
	const room = receipt('room:id');
	const pair = receipt('');
	for (const [id, lines] of [
		[web, receipt('web:owner-1:legacy')], [web, receipt('web-v2:0:owner-1:old')], [web, pair],
		[web, [receipt(webReceipt)[0], receipt(webReceipt + '2')[1]]],
		['room:master', [room[0], receipt('room:other')[1]]], ['room:master', pair],
		['desktop-pet:master', pair], ['desktop-pet:master', room],
		['desktop-pet:master', [pet[0], { ...pet[1], kind: 'companion_summary' }]],
		['desktop-pet:master', [pet[0], { ...pet[1], ownerId: 'user:guest' }]],
		['desktop-pet:master', [pet[0], receipt('pet:other')[1]]],
		['companion:master', receipt('companion:id')], ['group:30303', pair],
		['bili:99999', pair], ['bili:30303', [pair[0], { ...pair[1], proactive: true }]],
		['bili:30303', [pair[0], { ...pair[0], ownerId: 'user:guest' }, pair[1]]],
		['bili:30303', [{ ...pair[0], kind: 'history-import' }, pair[1]]]
	]) {
		await digester.run(id, lines);
		assert.doesNotMatch(calls.shift().opts.systemPrompt, /"works"|"together"|"thought"/, id);
	}
	assert.equal(db.prepare("SELECT COUNT(*) AS n FROM media_work WHERE scope='owner'").get().n, 0);
	assert.deepEqual(togetherState(db, digester.getOwner(), at), { bound: true, thoughts: [], experiences: [] });
});

test('模型处理中换绑或关停提取后不应用附加字段，关闭成长仍保留作品', async t => {
	const { db, cfg, digester, bind, webReceipt, calls } = ownerRuntime(t);
	const extractBatch = digester.run(web, receipt(webReceipt));
	bind('owner-2');
	await extractBatch;
	const bili = digester.run('bili:30303', receipt(''));
	cfg.bili.masterUid = '40404';
	await bili;
	cfg.bili.masterUid = '30303';
	const pet = digester.run('desktop-pet:master', receipt('pet:cancel'));
	cfg.memory = { autoExtract: false };
	await pet;
	assert.equal(db.prepare('SELECT COUNT(*) AS n FROM media_work').get().n, 0);
	cfg.memory.autoExtract = true;
	cfg.growth = { enabled: false };
	await digester.run('room:master', receipt('room:current'));
	assert.match(calls.at(-1).opts.systemPrompt, /"works"/);
	assert.doesNotMatch(calls.at(-1).opts.systemPrompt, /"thought"|"together"/);
	assert.equal(db.prepare('SELECT COUNT(*) AS n FROM media_work').get().n, 1);
	assert.deepEqual(togetherState(db, digester.getOwner(), at), { bound: true, thoughts: [], experiences: [] });
});

test('B 站已送达的主动续答带来源标记，不作为主人的对话证据', async t => {
	const { db, journal, digester, calls } = ownerRuntime(t);
	const id = 'bili:30303';
	const [user, reply] = receipt('');
	journal.add(id, user);
	await sendDmReply({
		soul: { journalOut: (channel, text, meta) => journal.add(channel, { ...reply, text, ...meta }) },
		dmImages: () => [], relayDmVoice: () => reply.text,
		history: { dropRepeats: (_, lines) => lines, noteSent() {} }, note() {},
		sendBili: (_, text, __, cb) => { cb.onParagraphSent(text); return true; }
	}, { st: { proactive: true }, row: { channel_id: id }, canSend: () => true },
	{ items: [{ text: reply.text }] }, 'bili');
	assert.equal(db.prepare('SELECT proactive FROM owner_stream WHERE self=1').get().proactive, 1);
	await digester.digest(id);
	assert.doesNotMatch(calls[0].opts.systemPrompt, /"works"|"together"/);
	assert.equal(db.prepare('SELECT COUNT(*) AS n FROM media_work').get().n, 0);
});


test('QQ 旧旁注与多端来源并存，混合参考的小结不能升级后台权限，账户变化只影响对应来源', async t => {
	const { db, cfg, digester, webReceipt, write, context, expect } = ownerRuntime(t);
	cfg.masterQqUin = '10101';
	await digester.run(dm, receipt(''));
	expect('extract', true);
	const old = togetherState(db, dm, at);
	const other = write('其他来源的合成材料', { channel:'qq-group', channelId:'group:5', sourceSession:'history-import' });
	digester.related = id => id === master ? [db.prepare('SELECT * FROM memory WHERE id=?').get(other)] : [];
	for (const [id, prefix, suffix] of [[web, webReceipt, '前篇'], ['bili:30303', '', '后篇']]) {
		context.at++;
		const lines = receipt(prefix);
		lines[0].text += suffix;
		context.answer = JSON.stringify({ ...JSON.parse(extract), together: {event:event+suffix, reflection} });
		await digester.run(id, lines);
		expect('extract', false);
		const episode = db.prepare("SELECT * FROM memory WHERE channel_id=? AND kind='episode'").get(id);
		assert.equal(ownerMemory(episode, digester.getOwner()), false);
	}
	const past = () => togetherState(db, digester.getOwner(), context.at).experiences.map(i => i.text);
	assert.deepEqual(past(), [event+'后篇',event+'前篇',event]);
	assert.deepEqual(togetherState(db, dm, at), old);
	cfg.bili.masterUid = '40404';
	assert.deepEqual(past(), [event+'前篇',event]);
	cfg.masterQqUin = '';
	assert.deepEqual(past(), [event+'前篇']);
});


test('桌宠同一批两次问答不能把前一次的经历和后一次的回答拼成共同经历', async t => {
	const { db, digester } = ownerRuntime(t);
	const first = receipt('pet:share:one'), second = receipt('pet:two');
	first[1].text = '我们都看完啦';
	second[0].text = '你刚才喜欢那幅画吗';
	await digester.run('desktop-pet:master', [...first, ...second]);
	assert.deepEqual(togetherState(db, digester.getOwner(), at).experiences, []);
});
