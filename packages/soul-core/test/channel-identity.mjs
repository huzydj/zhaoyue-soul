import { cursorOf } from '../lib/channels/qq-history.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { ChatGateway } from '../lib/gateway.js';
import { createGatewaySoul } from '../lib/gateway-soul.js';
import { insertChatSession, findChatSession } from '../lib/storage/sessions.js';
import { findPersonByBili, findPersonByQq } from '../lib/storage/people.js';
import { setKv } from '../lib/storage/kv.js';
import { openDatabase } from '../lib/db.js';
import { migrateOwnerModel } from '../lib/owner-bindings.js';
import { currentChatPerson } from '../lib/session-identity.js';
import { syncPrivateBindings } from '../lib/private-bindings.js';
import { chatReplyBinding, inboundRoute, pendingChatAllowed } from '../lib/chat-route.js';
import { handleChannelRoute } from '../lib/panel/routes/channels.js';
import { createBiliRoutes } from '../lib/panel/routes/bili.js';
import { ChatArchive } from '../lib/chat-archive.js';
import { proactiveTargetAllowed } from '../lib/life-delivery.js';
import { LifeEngine } from '../lib/life.js';
import { importMemories } from '../lib/importer.js';
import { HistoryImporter } from '../lib/history-import.js';

const source = 'bili:321';
const owner = 'private:12345';
const hub = 'owner:master';
const guest = 'private:67890';
const chat = { channelId: source, targetId: '321', userId: '321', chatType: 'private' };

function fixture(t, { journal, digester, sessionFor } = {}) {
	const root = mkdtempSync(join(tmpdir(), 'private-accounts-'));
	const previous = process.env.DSH_HOME;
	process.env.DSH_HOME = root;
	const db = openDatabase();
	const config = {
		masterQqUin: '12345', qq: { enabled: true },
		bili: { enabled: true, autoReply: false, masterUid: '321', links: ['321=12345'],
			allowList: ['321'], replyMutual: false, batchMs: 10000 },
		sessions: { workspacePath: root, replyTarget: 'qq' }
	};
	const agents = new Map();
	const registry = { get: id => agents.get(id), create: async ({ sessionId }) => ({ agent: { id: sessionId, session: { id: sessionId } } }) };
	const bili = { client: { uid: '999' }, connected: true, stop() {} };
	const getConfig = () => config;
	const gateway = new ChatGateway({ db, bili, channel: {}, ctx: { get: key => key === 'agents' ? registry : undefined }, getConfig });
	const clock = { now: Date.now };
	gateway.soul = createGatewaySoul({
		gateway, db, clock, getConfig, turns: { sessionFor }, channels: { biliCfg: () => gateway.biliConfig() }, search: {}, persona: {}, prompt: {},
		memory: { journal, digester, life: { noteInteraction() {} } }, worker: { enqueueRealtime() {} }, resources: { defer: fn => t.after(fn) }
	});
	const bind = (id, channelId) => {
		agents.set(id, { id, session: { id } });
		const row = insertChatSession(db, { sessionId: id, channelId, channel: channelId === hub ? 'hub' : channelId.startsWith('bili:') ? 'bili' : 'qq', workspacePath: root, nowMs: Date.now() });
		gateway.bound.set(id, row);
		return row;
	};
	let seq = 0;
	const receive = async (extra = {}) => {
		await gateway.onBiliMessage({ ...chat, channel: 'bili', nickname: '来客', timeMs: Date.now(),
			messageId: String(++seq), text: '第' + seq + '行', ...extra });
		return findPersonByBili(db, chat.userId);
	};
	const qq = uid => gateway.soul.resolvePerson({ userId: uid, nickname: '联系人', timeMs: Date.now() });
	const anchor = () => gateway.sessionOwnerChat(chat).channelId;
	t.after(() => {
		gateway.stop();
		db.close();
		if (previous === undefined) delete process.env.DSH_HOME;
		else process.env.DSH_HOME = previous;
		rmSync(root, { recursive: true, force: true });
	});
	return { gateway, db, config, bind, receive, qq, anchor };
}

test('空闲压缩按主会话整理各入口的待处理流水，最后一轮换成桌宠也不漏掉主人 QQ', async t => {
	const pet = 'desktop-pet:master';
	const room = 'room:master';
	const due = [owner, source, hub, pet, room, guest, 'group:456'];
	const digested = [];
	const { gateway, bind, config } = fixture(t, {
		sessionFor: id => id === 'owner-session' ? { channelId: pet } : undefined,
		journal: { due: () => due },
		digester: { digest: async id => digested.push(id) }
	});
	bind('owner-session', hub);
	bind('guest-session', guest);
	const flush = async (session, expected) => {
		digested.length = 0;
		await gateway.soul.flushBeforeCompaction(session);
		assert.deepEqual(digested.sort(), expected.sort());
	};
	await flush('owner-session', [hub, owner, source, pet, room]);
	await flush('guest-session', [guest]);
	config.bili.links = [];
	config.masterQqUin = '';
	await flush('owner-session', [hub, source, pet, room]);
	config.memory = { autoExtract: false };
	await flush('owner-session', []);
});

function seed(db, id) {
	const ownerId = 'user:' + id;
	db.prepare("INSERT INTO memory(owner_id,channel,kind,content,created_at,updated_at) VALUES (?, 'qq-private','event','原记忆',1,1)").run(ownerId);
	db.prepare("INSERT INTO media_work(owner_id,title,created_at,updated_at) VALUES (?, '原作品',1,1)").run(ownerId);
	db.prepare("INSERT INTO pending(owner_id,channel,channel_id,due_at,reason,created_at,status) VALUES (?,'qq-private',?,1,'待发送',1,'queued')").run(ownerId, owner);
	return () => {
		assert.equal(db.prepare("SELECT owner_id FROM memory WHERE content='原记忆'").get().owner_id, ownerId);
		assert.equal(db.prepare("SELECT owner_id FROM media_work WHERE title='原作品'").get().owner_id, ownerId);
		assert.equal(db.prepare("SELECT owner_id FROM pending WHERE reason='待发送' AND status='queued'").get().owner_id, ownerId);
	};
}

test('只记不回不迁移旧主人任何记忆、作品、计数和未决投递，清空映射后只认独立 B 站身份', async t => {
	const { gateway, db, config, receive, qq, anchor } = fixture(t);
	assert.equal(qq('12345').canonical_id, 'master');
	const check = seed(db, 'master');
	const old = await receive();
	assert.equal(old.canonical_id, 'master');
	assert.equal(anchor(), hub);
	config.bili.masterUid = '';
	config.bili.links = ['321=67890'];
	assert.equal(currentChatPerson(gateway, source), null);
	const linked = await receive();
	assert.notEqual(linked.canonical_id, 'master');
	assert.equal(linked.qq_uin, '67890');
	assert.equal(linked.interaction_count, 1);
	assert.equal(anchor(), guest);
	config.bili.links = [];
	assert.equal(anchor(), source);
	assert.equal(currentChatPerson(gateway, source), null);
	const separate = await receive();
	assert.notEqual(separate.canonical_id, 'master');
	assert.notEqual(separate.canonical_id, linked.canonical_id);
	assert.equal(separate.qq_uin, null);
	assert.equal(findPersonByQq(db, '12345').interaction_count, old.interaction_count);
	assert.equal(gateway.inbound.batches.size, 0);
	assert.deepEqual(db.prepare("SELECT owner_id FROM memory WHERE content<>'原记忆' ORDER BY id").all().map(r => r.owner_id),
		['user:master', 'user:' + linked.canonical_id, 'user:' + separate.canonical_id]);
	check();
});

test('暂时关联、改关联和解绑都保留独立身份的原记忆，其他 QQ 的历史不随之移动', async t => {
	const { gateway, db, config, receive, qq, anchor } = fixture(t);
	Object.assign(config.bili, { masterUid: '', links: [] });
	const separate = await receive();
	const check = seed(db, separate.canonical_id);
	const linked = qq('67890');
	config.bili.links = ['321=67890'];
	assert.equal((await receive()).canonical_id, linked.canonical_id);
	assert.equal(anchor(), guest);
	config.bili.links = ['321=55555'];
	assert.equal((await receive()).qq_uin, '55555');
	config.bili.links = [];
	assert.equal(anchor(), source);
	assert.equal((await receive()).canonical_id, separate.canonical_id);
	assert.equal(currentChatPerson(gateway, source).interaction_count, 2);
	assert.equal(findPersonByQq(db, '67890').canonical_id, linked.canonical_id);
	check();
});

for (const first of ['old', 'new']) test('主人切换到已有普通 QQ 再清空，先收到' + (first === 'new' ? '新号' : '旧号') + '消息都不降级主人记录', async t => {
	const { gateway, db, config, receive, qq, bind } = fixture(t);
	qq('12345');
	await receive();
	const backup = qq('67890');
	const check = seed(db, 'master');
	bind('admin', hub);
	bind('contact', guest);
	syncPrivateBindings(gateway);
	config.masterQqUin = '67890';
	config.bili.links = ['321=67890'];
	syncPrivateBindings(gateway);
	assert.equal(gateway.ownerSessionIds().has('contact'), false);
	assert.equal((await gateway.ownerBindingSummary()).recentMasterSessions.some(s => s.sessionId === 'contact'), false);
	assert.equal((await gateway.bindOwnerSession('contact')).ok, false);
	for (const uid of first === 'old' ? ['12345', '67890'] : ['67890', '12345'])
		assert.equal(qq(uid).canonical_id === 'master', uid === '67890');
	assert.equal(findPersonByBili(db, '321').canonical_id, 'master');
	assert.equal(findChatSession(db, 'qq', owner), null);
	assert.equal(findChatSession(db, 'qq', guest), null);
	assert.deepEqual([...gateway.bound.keys()], ['admin']);
	config.masterQqUin = '';
	config.bili.links = [];
	assert.equal(qq('67890').canonical_id, backup.canonical_id);
	assert.equal(findPersonByBili(db, '321').canonical_id, 'master');
	check();
});

test('配置中冲突的映射不能共享或授主，面板会拒绝双向冲突与歧义', async t => {
	const { gateway, config, receive, anchor } = fixture(t);
	const saves = [];
	const deps = { getConfig: () => config, saveConfig: patch => saves.push(patch), gateway };
	const panel = createBiliRoutes(deps);
	const send = async (platform, body) => {
		const req = Readable.from([Buffer.from(JSON.stringify(body))]);
		const args = { req, deps, method: 'POST', path: '/channels/' + platform + '-config', send: (status, value) => value };
		return platform === 'qq' ? handleChannelRoute(args) : panel.handle(args);
	};
	for (const links of [['321=67890'], ['111=12345'], ['111=55555','111=67890']])
		assert.equal((await send('bili', { links })).ok, false);
	assert.equal((await send('qq', { masterQqUin: '67890' })).ok, false);
	assert.equal(saves.length, 0);
	assert.equal((await send('bili', { links: ['321=12345'] })).ok, true);
	config.bili.links = ['321=67890'];
	assert.equal(anchor(), source);
	assert.equal((await receive()).canonical_id, 'master');
	config.bili.masterUid = '999';
	config.bili.links = ['321=12345'];
	assert.equal(anchor(), source);
	assert.notEqual((await receive()).canonical_id, 'master');
});

test('B站共享既有 QQ 会话时也释放独立会话和活动投递，不把旧身份的会话并到 QQ', async t => {
	const { gateway, db, config, bind } = fixture(t);
	Object.assign(config.bili, { masterUid: '', links: ['321=67890'] });
	bind('contact', guest);
	bind('standalone', source);
	gateway.replies.open('standalone');
	assert.equal((await gateway.ensureSession(chat)).id, 'contact');
	assert.equal(gateway.hasActiveReply('standalone'), false);
	assert.equal(gateway.isOurSession('standalone'), false);
	assert.equal(findChatSession(db, 'bili', source), null);
	assert.equal(gateway.chatForSession('standalone').merged_into, null);
	assert.equal(gateway.chatForSession('standalone').status, 'retired');
});

test('撤销后再加回同一关联，旧批次、DSH 排队和离线重试均不复活', async t => {
	const { gateway, config, bind, receive } = fixture(t);
	config.bili.autoReply = true;
	const row = bind('shared', hub);
	syncPrivateBindings(gateway);
	await receive();
	const batch = gateway.inbound.batches.get(source);
	const proof = chatReplyBinding(gateway, row.session_id, { channelId: source });
	assert.equal(gateway.canDeliverBoundReply(proof, source), true);
	const message = { source: { kind: 'fish-soul/bili', channelId: source, chatBindingId: row.id } };
	assert.equal(pendingChatAllowed(gateway, row.session_id, message), true);
	config.bili.links = [];
	config.bili.masterUid = '';
	syncPrivateBindings(gateway);
	assert.equal(gateway.inbound.batches.size, 0);
	config.bili.masterUid = '321';
	syncPrivateBindings(gateway);
	assert.equal(batch.route.current(batch.items), false);
	assert.equal(gateway.canDeliverBoundReply(proof, source), false);
	assert.equal(pendingChatAllowed(gateway, row.session_id, message), false);
	assert.equal(gateway.isOurSession(row.session_id), true);
});

test('QQ 关闭时关联仍决定记忆，换绑后旧独立会话同样不能派送', async t => {
	const { gateway, config, bind, receive } = fixture(t);
	config.qq.enabled = false;
	Object.assign(config.bili, { autoReply: true, masterUid: '', links: ['321=67890'] });
	const row = bind('standalone', source);
	await receive();
	const route = inboundRoute(gateway, source);
	const proof = chatReplyBinding(gateway, row.session_id, { channelId: source });
	assert.equal(gateway.canDeliverBoundReply(proof, source), true);
	config.bili.links = [];
	assert.equal(route.current([]), false);
	assert.equal(gateway.canDeliverBoundReply(proof, source), false);
});

test('首批私信等待新建会话时解绑再恢复，旧批次不复活', async t => {
	const { gateway, config, receive } = fixture(t);
	config.bili.autoReply = true;
	await receive();
	const batch = gateway.inbound.batches.get(source);
	clearTimeout(batch.timer);
	gateway.inbound.handoff(batch);
	const ready = Promise.withResolvers();
	gateway.ensureSession = () => ready.promise;
	const pending = gateway.dispatch(source, batch.items, undefined, batch);
	config.bili.masterUid = '';
	config.bili.links = [];
	syncPrivateBindings(gateway);
	config.bili.masterUid = '321';
	syncPrivateBindings(gateway);
	assert.equal(batch.revoked, true);
	ready.resolve({ id: 'late' });
	assert.equal(await pending, undefined);
	gateway.inbound.finish(batch);
});

test('互关查询跨换绑时不把收到的消息交给后来的人，来源和 UID 必须一致', async t => {
	const { gateway, config, db, receive } = fixture(t);
	assert.equal(gateway.sessionOwnerChat({ ...chat, userId: '123' }).channelId, source);
	const lookup = Promise.withResolvers();
	gateway.bili.isMutual = () => lookup.promise;
	Object.assign(config.bili, { autoReply: true, masterUid: '', allowList: [], replyMutual: true, links: [] });
	await receive({ channelId: 'bili:123' });
	await receive({ targetId: '123' });
	const pending = receive();
	config.bili.links = ['321=67890'];
	lookup.resolve(true);
	await pending;
	assert.equal(findPersonByBili(db, '321'), null);
	assert.equal(gateway.inbound.batches.size, 0);
});

test('原文取样、主人检索和上下文窗口不能跨越私聊换绑，管理端仍可以查原始历史', async t => {
	const { gateway, db, config, receive, bind } = fixture(t);
	config.chatArchive = { enabled: true };
	const archive = new ChatArchive({ getConfig: () => config, identityDb: db });
	t.after(() => archive.stop());
	t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
	bind('shared', hub);
	syncPrivateBindings(gateway);
	await receive();
	t.mock.timers.tick(10);
	archive.add(source, { text: '原来主人说的话' });
	assert.equal(archive.search({ channels: [source], query: '原来' }).length, 1);
	config.bili.masterUid = '';
	config.bili.links = [];
	syncPrivateBindings(gateway);
	const person = await receive();
	t.mock.timers.tick(10);
	archive.add(source, { text: '独立用户说的话' });
	const ownerId = 'user:' + person.canonical_id;
	assert.deepEqual(archive.sample({ channel: source, ownerId }).map(r => r.content), ['独立用户说的话']);
	assert.deepEqual(archive.sample({ channel: source, ownerId: 'user:master' }), []);
	config.bili.masterUid = chat.userId;
	syncPrivateBindings(gateway);
	await receive();
	t.mock.timers.tick(10);
	archive.add(source, { text: '新授权说的话' });
	const excerpts = archive.search({ channels: [source], query: '新授权', contextWindow: 4 });
	assert.match(JSON.stringify(excerpts), /新授权/);
	assert.doesNotMatch(JSON.stringify(excerpts), /独立用户|原来/);
	assert.deepEqual(archive.search({ channels: [source], query: '独立用户' }), []);
	assert.equal(archive.list(source).items.length, 3);
});

test('换主后旧授权的个人待办不向新角色发送，批量导入不认过期的主人号', async t => {
	const { db, config, qq } = fixture(t);
	qq('12345');
	const other = qq('67890');
	const clock = { now: Date.now };
	const life = new LifeEngine({ db, clock, getConfig: () => config });
	const importer = new HistoryImporter({ db, clock, masterQq: () => config.masterQqUin, personaName: () => '测试' });
	const items = [{ qqUin: '12345', content: '单独导入测试' }];
	const view = importer.preview({ text: JSON.stringify(items), fileName: 'offline.json' });
	config.masterQqUin = '67890';
	assert.throws(() => importer.start({ previewId: view.previewId }), /主人 QQ 已变更/);
	assert.throws(() => importMemories({ db, clock, items, masterQqUin: config.masterQqUin }), /身份冲突/);
	assert.throws(() => importMemories({ db, clock, masterQqUin: config.masterQqUin,
		items: [{ ...items[0], ownerId: 'user:master' }] }), /身份冲突/);
	assert.equal(db.prepare('SELECT COUNT(*) AS n FROM memory').get().n, 0);
	assert.equal(life.isWhitelisted(guest, {}, 'user', 'user:' + other.canonical_id), false);
	assert.equal(life.isWhitelisted(owner, { targets: { masterPrivateChannelId: owner } }, 'user', 'user:master'), false);
	assert.equal(life.isWhitelisted(guest, {}, 'user', 'user:master'), true);
});

test('旧 QQ 主会话仅迁移一次，保持 DSH 和投递代次，换入口账号不替换主会话', t => {
	const { gateway, db, config, qq, bind } = fixture(t);
	qq('12345');
	qq('67890');
	const original = bind('old-owner', owner);
	syncPrivateBindings(gateway);
	const restart = () => new ChatGateway({ db, ctx: {}, channel: {}, getConfig: () => config, soul: {} });
	const changes = () => db.prepare('SELECT total_changes() AS n').get().n;
	const first = restart();
	assert.equal(first.ownerAnchorSession().session_id, 'old-owner');
	assert.equal(first.ownerAnchorSession().id, original.id);
	assert.equal(first.ownerAnchorSession().workspace_path, original.workspace_path);
	assert.equal(first.ownerAnchorSession().channel_id, hub);
	assert.equal(findChatSession(db, 'qq', owner), null);
	first.stop();
	const count = changes();
	const same = restart();
	assert.equal(changes(), count);
	same.stop();
	config.masterQqUin = '67890';
	const changed = restart();
	assert.equal(changed.isOurSession('old-owner'), true);
	assert.equal(changed.ownerAnchorSession().session_id, 'old-owner');
	assert.equal(changed.isMasterChannel(owner), false);
	assert.equal(changed.isMasterChannel(guest), true);
	changed.stop();
});

test('主人 QQ 先清空再设置原号，旧投递证明失效，主会话保持不变', t => {
	const { gateway, config, qq, bind } = fixture(t);
	qq('12345');
	bind('original', hub);
	syncPrivateBindings(gateway);
	const proof = chatReplyBinding(gateway, 'original', { channelId: owner });
	assert.equal(gateway.canDeliverBoundReply(proof, owner), true);
	config.bili.links = [];
	config.masterQqUin = '';
	syncPrivateBindings(gateway);
	assert.equal(gateway.isMasterChannel(owner), false);
	config.masterQqUin = '12345';
	syncPrivateBindings(gateway);
	assert.equal(gateway.canDeliverBoundReply(proof, owner), false);
	assert.equal(gateway.canDeliverBoundReply(chatReplyBinding(gateway, 'original', { channelId: owner }), owner), true);
	assert.equal(gateway.ownerAnchorSession().session_id, 'original');
	assert.deepEqual([...gateway.ownerSessionIds()], ['original']);
});

test('两个可核实的旧主人会话没有明确绑定时，保留历史并等待选择', async t => {
	const { db, config, qq, bind, receive } = fixture(t);
	qq('12345');
	await receive();
	bind('qq-owner', owner);
	bind('bili-owner', source);
	const next = new ChatGateway({ db, ctx: {}, channel: {}, getConfig: () => config, soul: {} });
	t.after(() => next.stop());
	const summary = await next.ownerBindingSummary();
	assert.equal(summary.needsSelection, true);
	assert.equal(next.ownerAnchorSession(), null);
	assert.deepEqual(summary.recentMasterSessions.map(row => row.sessionId).sort(), ['bili-owner', 'qq-owner']);
	await assert.rejects(next.ensureSession(chat), /选择|绑定/);
});

test('旧库只有已退役的访客会话，设成新主人也不能继承原会话或自动迁移计划', async t => {
	const { db, config, qq, bind } = fixture(t);
	qq('67890');
	bind('legacy-guest', guest);
	db.prepare("UPDATE chat_session SET status='retired' WHERE session_id='legacy-guest'").run();
	config.masterQqUin = '67890';
	config.bili.links = [];
	const next = new ChatGateway({ db, ctx: {}, channel: {}, getConfig: () => config, soul: {} });
	assert.equal(next.ownerSessionIds().has('legacy-guest'), false);
	assert.deepEqual((await next.ownerBindingSummary()).recentMasterSessions, []);
	assert.equal((await next.bindOwnerSession('legacy-guest')).ok, false);
	next.stop();
});

test('两个 B 站账号关联同一 QQ，无活跃会话也不能让新主人查到原来访客的私信', async t => {
	const { db, config, receive } = fixture(t);
	Object.assign(config.bili, { masterUid: '', links: ['321=67890', '322=67890'] });
	config.chatArchive = { enabled: true };
	const archive = new ChatArchive({ getConfig: () => config, identityDb: db });
	t.after(() => archive.stop());
	await receive();
	archive.add(source, { text: '访客原文' });
	await receive({ channelId: 'bili:322', targetId: '322', userId: '322' });
	assert.equal(findPersonByBili(db, '321'), null);
	// Simulate a database from before the private-identity registry.
	db.prepare("DELETE FROM kv WHERE key IN ('chat.privateBindings', 'account.guest.bili:321')").run();
	Object.assign(config.bili, { masterUid: '321', links: ['322=67890'] });
	assert.deepEqual(archive.search({ channels: [source], query: '访客' }), []);
	await receive();
	assert.deepEqual(archive.search({ channels: [source], query: '访客' }), []);
});

test('无法证明原角色的旧私聊启动时停用，保留原历史；已验证的主锚保持可用', t => {
	const { db, config, bind } = fixture(t);
	bind('orphan', source);
	bind('known', owner);
	db.prepare("INSERT INTO kv (key, value) VALUES ('owner.anchorSession', ?)").run(JSON.stringify('known'));
	const next = new ChatGateway({ db, ctx: {}, channel: {}, getConfig: () => config, soul: {} });
	assert.equal(next.isOurSession('known'), true);
	assert.equal(next.isOurSession('orphan'), false);
	assert.equal(next.chatForSession('orphan').status, 'retired');
	next.stop();
});

for (const legacy of [false, true]) test('同秒 QQ 消息重启补拉只接收新 ID，兼容旧游标 ' + legacy, async t => {
	const { gateway, db, config, bind } = fixture(t);
	bind('original-hub', hub);
	const time = Math.floor(Date.now() / 1000);
	const event = id => ({ post_type: 'message', message_type: 'private', sub_type: 'friend',
		time, self_id: 99000, user_id: 12345, message_id: id, message: '消息' + id });
	const seen = [];
	const collect = g => {
		g.enqueue = m => seen.push(m.messageId);
		g.channel = { connected: true, selfId: '99000', isFriend: () => true,
			fetchHistory: async () => [event(7), event(4), event(2)] };
	};
	collect(gateway);
	await gateway.onEvent(event(7));
	await gateway.onEvent(event(4));
	assert.deepEqual(seen.splice(0), ['7', '4']);
	if (legacy) setKv(db, 'qq.cursor.' + owner, { timeMs: time * 1000, messageId: '4' });
	const soul = { resolvePerson: () => ({ canonical_id: 'master' }) };
	gateway.stop();
	for (const expected of [['2'], []]) {
		const g = new ChatGateway({ db, ctx: {}, getConfig: () => config, soul });
		try {
			collect(g);
			await g.onQqConnected();
			assert.deepEqual(seen.splice(0), expected);
		} finally { g.stop(); }
	}
});

test('QQ 补拉等待时先补齐缺口再交接实时消息，游标不倒退', async t => {
	const { gateway, db, bind } = fixture(t);
	bind('stable', hub);
	const time = Math.floor(Date.now() / 1000) - 10;
	const event = id => ({ post_type: 'message', message_type: 'private', sub_type: 'friend',
		time: time + id, self_id: 99000, user_id: 12345, message_id: id, message: '消息' + id });
	const seen = [];
	gateway.enqueue = m => seen.push(m.messageId);
	const history = Promise.withResolvers();
	Object.assign(gateway.channel, { connected: true, selfId: '99000', fetchHistory: () => history.promise });
	await gateway.onEvent(event(1));
	const filling = gateway.backfill();
	await gateway.onEvent(event(3));
	history.resolve([event(0), event(1), event(2), event(3)]);
	await filling;
	assert.deepEqual(seen, ['1', '2', '3']);
	assert.equal(cursorOf(db, owner).messageId, '3');
	gateway.channel.selfId = '88000';
	await gateway.onEvent({ ...event(3), self_id: 88000 });
	assert.deepEqual(seen, ['1', '2', '3', '3']);
	assert.equal(cursorOf(db, owner).account, '88000');
});

test('补拉同秒按原页顺序交接，实时重复消息保留实时身份，期间撤回的历史消息不复活', async t => {
	const { gateway, bind } = fixture(t);
	bind('stable', hub);
	const time = Math.floor(Date.now() / 1000);
	const event = id => ({ post_type: 'message', message_type: 'private', sub_type: 'friend',
		time, self_id: 99000, user_id: 12345, message_id: id, message: '消息' + id });
	const seen = [];
	gateway.enqueue = (m, _, _cfg, { backfill }) => seen.push([m.messageId, backfill]);
	const history = Promise.withResolvers();
	Object.assign(gateway.channel, { connected: true, selfId: '99000', fetchHistory: () => history.promise });
	await gateway.onEvent(event(8));
	const filling = gateway.backfill();
	await gateway.onEvent(event(4));
	await gateway.onEvent({ post_type: 'notice', notice_type: 'friend_recall', user_id: 12345, message_id: 6 });
	history.resolve([event(8), event(7), event(6), event(4), event(2)]);
	await filling;
	assert.deepEqual(seen, [['8', false], ['7', true], ['4', false], ['2', true]]);
	await gateway.backfill();
	assert.deepEqual(seen.map(([id]) => id), ['8', '7', '4', '2']);
});

test('补拉查询失败时释放待处理的实时消息，不会泄漏到新账号', async t => {
	const { gateway, bind } = fixture(t);
	bind('stable', hub);
	const event = id => ({ post_type: 'message', message_type: 'private', sub_type: 'friend',
		time: Math.floor(Date.now() / 1000), self_id: 99000, user_id: 12345, message_id: id, message: '消息' + id });
	const seen = [];
	gateway.enqueue = m => seen.push(m.messageId);
	let history = Promise.withResolvers();
	Object.assign(gateway.channel, { connected: true, selfId: '99000', fetchHistory: () => history.promise });
	await gateway.onEvent(event(1));
	const first = gateway.backfill();
	await gateway.onEvent(event(2));
	history.reject(new Error('offline'));
	await first;
	assert.deepEqual(seen, ['1', '2']);
	history = Promise.withResolvers();
	const second = gateway.backfill();
	await gateway.onEvent(event(3));
	gateway.inbound.detachQq();
	gateway.channel.selfId = '88000';
	history.resolve([event(3)]);
	await second;
	assert.deepEqual(seen, ['1', '2']);
});

test('其他联系人的补拉未结束时，实时消息不能覆盖尚未开始补拉的私聊游标', async t => {
	const { gateway, bind } = fixture(t);
	bind('stable', hub);
	bind('peer', guest);
	const time = Math.floor(Date.now() / 1000) - 10;
	const event = (user_id, id) => ({ post_type: 'message', message_type: 'private', sub_type: 'friend',
		time: time + id, self_id: 99000, user_id, message_id: id, message: '消息' + id });
	const seen = [];
	gateway.enqueue = m => seen.push([m.channelId, m.messageId]);
	const history = Promise.withResolvers();
	Object.assign(gateway.channel, { connected: true, selfId: '99000', isFriend: () => true,
		fetchHistory: async id => {
			if (id === guest) await history.promise;
			const uid = id === owner ? 12345 : 67890;
			return [1, 2, 3].map(n => event(uid, n));
		} });
	for (const uid of [12345, 67890]) await gateway.onEvent(event(uid, 1));
	const filling = gateway.backfill();
	for (const uid of [12345, 67890]) await gateway.onEvent(event(uid, 3));
	await new Promise(resolve => setImmediate(resolve));
	assert.deepEqual(seen.filter(([target]) => target === owner).map(([, key]) => key), ['1', '2', '3']);
	assert.deepEqual(seen.filter(([target]) => target === guest).map(([, key]) => key), ['1']);
	history.resolve();
	await filling;
	for (const id of [owner, guest])
		assert.deepEqual(seen.filter(([target]) => target === id).map(([, key]) => key), ['1', '2', '3']);
});

test('QQ 重连只补拉有入站记录的主人地址，独立主会话和补拉期间的换号不串消息', async t => {
	const { gateway, db, config, bind } = fixture(t);
	config.qq.ownerOnly = true;
	const hubRow = bind('stable', hub);
	syncPrivateBindings(gateway);
	const requests = [], queued = [];
	const now = Math.floor(Date.now() / 1000);
	const event = (id, time) => ({ post_type: 'message', message_type: 'private', sub_type: 'friend', time,
		self_id: 99000, user_id: 12345, message_id: id, message: '你好' });
	Object.assign(gateway.channel, { connected: true, selfId: '99000', isFriend: () => true,
		async fetchHistory(source, count) {
			requests.push([source, count]);
			return [event(1, now - 2), event(2, now - 1), { ...event(3, now), self_id: 88000 }];
		}
	});
	gateway.enqueue = m => queued.push(m.messageId);
	await gateway.onQqConnected();
	assert.deepEqual(requests, []); // Binding a Web session does not subscribe to old QQ history.
	await gateway.onEvent(event(1, now - 2));
	await gateway.onQqConnected();
	assert.deepEqual(requests, [[owner, 20]]);
	assert.deepEqual(queued, ['1', '2']);
	assert.equal(cursorOf(db, owner).messageId, '2');
	gateway.channel.fetchHistory = async () => {
		config.masterQqUin = '67890';
		syncPrivateBindings(gateway);
		config.masterQqUin = '12345';
		syncPrivateBindings(gateway);
		return [event(4, now)];
	};
	await gateway.onQqConnected();
	assert.equal(cursorOf(db, owner).messageId, '2');
	gateway.channel.selfId = '88000';
	gateway.channel.fetchHistory = async source => { requests.push([source, 20]); return []; };
	await gateway.onQqConnected();
	assert.equal(requests.length, 1);
	assert.deepEqual(queued, ['1', '2']);
	assert.equal(gateway.ownerAnchorSession().id, hubRow.id);
});

test('仅主人 QQ 在解析、认人、记忆、群点名、戳一戳和补拉之前拦下访客，群主动目标也不放行', async t => {
	const { gateway, config, db, bind } = fixture(t);
	Object.assign(config.qq, { ownerOnly: true, allGroups: true, groupAllowList: ['31'] });
	const group = 'group:31';
	config.proactive = { enabled: true, targets: { selfGroupChannelIds: [group] } };
	const life = Object.assign(Object.create(LifeEngine.prototype), { getConfig: () => config });
	const log = [];
	Object.assign(gateway.channel, {
		selfId: '99000', isFriend: () => true, getMessage: assert.fail,
		fetchHistory: async channel => { log.push('history:' + channel); return []; }
	});
	gateway.enqueue = msg => log.push(msg.channelId);
	gateway.behavior = () => ({ interactions: { pokeBack: true, pokeBackChance: 1 } });
	gateway.channel.connected = true;
	gateway.channel.call = async (name, params) => {
		assert.equal(name, 'send_poke');
		log.push('poke:' + params.user_id);
	};
	const event = { post_type: 'message', message_type: 'private', user_id: 67890, message_id: 1, message: 'hello' };
	const poke = { post_type: 'notice', notice_type: 'notify', sub_type: 'poke', target_id: 99000, user_id: 67890 };
	await gateway.onEvent(event);
	await gateway.onEvent({ ...event, message_type: 'group', group_id: 31, user_id: 12345, message: '[CQ:reply,id=9]' });
	await gateway.onEvent(poke);
	await gateway.onEvent({ ...poke, group_id: 31, user_id: 12345 });
	assert.deepEqual(log, []);
	assert.equal(findPersonByQq(db, '67890'), null);
	assert.equal(cursorOf(db, guest), null);
	assert.equal(cursorOf(db, group), null);
	await gateway.onEvent({ ...event, user_id: 12345 });
	await gateway.onEvent({ ...poke, user_id: 12345 });
	assert.deepEqual(log, [owner, 'poke:12345', owner]);
	bind('master', owner);
	bind('friend', guest);
	bind('group', group);
	await gateway.backfill();
	assert.deepEqual(log.slice(3), ['history:' + owner]);
	assert.equal(proactiveTargetAllowed(gateway, group), false);
	assert.equal(life.isWhitelisted(group, config.proactive), false);
	assert.equal(proactiveTargetAllowed(gateway, owner), true);
	config.masterQqUin = '';
	await gateway.onEvent({ ...event, message_id: 2, user_id: 12345 });
	assert.equal(log.length, 4);
	config.qq.ownerOnly = false;
	assert.equal(proactiveTargetAllowed(gateway, group), true);
	assert.equal(life.isWhitelisted(group, config.proactive), true);
	await gateway.onEvent(event);
	assert.equal(log.at(-1), guest);
});

test('仅主人 B 站优先于白名单和互关，启用后撤销旧批次和投递，解除限制不恢复旧授权', async t => {
	const { gateway, config, db, bind, receive } = fixture(t);
	Object.assign(config.bili, { autoReply: true, masterUid: '', links: ['321=67890'], replyMutual: true });
	const row = bind('linked', guest);
	syncPrivateBindings(gateway);
	await receive();
	const batch = gateway.inbound.batches.get(source);
	const proof = chatReplyBinding(gateway, row.session_id, { channelId: source });
	assert.equal(gateway.canDeliverBoundReply(proof, guest), true);
	config.qq.ownerOnly = true;
	assert.equal(gateway.canDeliverBoundReply(proof, guest), false);
	config.qq.ownerOnly = false;
	config.bili.ownerOnly = true;
	syncPrivateBindings(gateway);
	assert.equal(batch.route.current(batch.items), false);
	assert.equal(gateway.inbound.batches.size, 0);
	assert.equal(gateway.canDeliverBoundReply(proof, guest), false);
	const before = findPersonByBili(db, '321').interaction_count;
	gateway.bili.isMutual = assert.fail;
	await receive();
	await receive({ userId: '432', targetId: '432', channelId: 'bili:432' });
	assert.equal(findPersonByBili(db, '321').interaction_count, before);
	assert.equal(findPersonByBili(db, '432'), null);
	assert.equal(gateway.inbound.batches.size, 0);
	config.bili.ownerOnly = false;
	syncPrivateBindings(gateway);
	assert.equal(gateway.canDeliverBoundReply(proof, guest), false);
	config.bili.ownerOnly = true;
	config.bili.masterUid = '321';
	config.bili.links = [];
	await receive();
	assert.equal(gateway.inbound.batches.size, 1);
});

test('只有已核实的旧主人覆盖迁到独立锚点，换号和重启不继承访客覆盖', t => {
	const { db, config, qq, bind } = fixture(t);
	qq('12345');
	bind('owner-with-model', owner);
	const a = { provider: 'local', model: 'owner-model' };
	const b = { provider: 'local', model: 'guest-model' };
	config.chatModels = { overrides: [{ channelId: owner, ...a }, { channelId: guest, ...b }] };
	const next = new ChatGateway({ db, ctx: {}, channel: {}, getConfig: () => config, soul: {} });
	migrateOwnerModel(db, config, patch => Object.assign(config, patch));
	assert.deepEqual(next.chatModelFor(hub), a);
	assert.deepEqual(next.chatModelFor(source), a);
	assert.deepEqual(next.chatModelFor(guest), b);
	config.masterQqUin = '67890';
	assert.deepEqual(next.chatModelFor(guest), a);
	assert.notEqual(next.chatModelFor(owner)?.model, a.model);
	migrateOwnerModel(db, config, assert.fail);
	next.stop();
});

async function ambiguousOwnerModels(t) {
	const { db, config, qq, bind, receive } = fixture(t);
	qq('12345');
	await receive();
	bind('qq-owner', owner);
	bind('bili-owner', source);
	const sessions = new Map(['qq-owner', 'bili-owner', 'new-owner'].map(id => [id, { id, header: {}, events: [] }]));
	const a = { provider: 'local', model: 'qq-model', reasoningEffort: 'high' };
	const b = { provider: 'local', model: 'bili-model' };
	const other = { channelId: guest, provider: 'local', model: 'guest-model' };
	config.chatModels = { overrides: [{ channelId: owner, ...a }, { channelId: source, ...b }, other] };
	const save = patch => Object.assign(config, patch);
	const open = (write = save) => {
		const gw = new ChatGateway({ db, ctx: { sessions }, channel: {}, getConfig: () => config, soul: {} });
		gw.sessionRuntime.bindings.attachModelMigration(() => config, write);
		t.after(() => gw.stop());
		return gw;
	};
	return { db, config, open, save, a, b, other };
}

test('多候选升级重启后手选 QQ，只迁移所选来源的原有模型覆盖', async t => {
	const { db, config, open, a, b, other } = await ambiguousOwnerModels(t);
	const waiting = open();
	assert.equal((await waiting.ownerBindingSummary()).needsSelection, true);
	assert.equal(waiting.chatModelFor(hub), null);
	assert.equal((await waiting.bindOwnerSession('unknown')).ok, false);
	waiting.stop();

	const next = open();
	assert.equal((await next.bindOwnerSession('qq-owner')).ok, true);
	assert.deepEqual(next.chatModelFor(hub), a);
	assert.deepEqual(config.chatModels.overrides, [{ channelId: hub, ...a }, { channelId: source, ...b }, other]);
	assert.equal((await next.bindOwnerSession('bili-owner')).ok, true);
	migrateOwnerModel(db, config, assert.fail);
	assert.deepEqual(next.chatModelFor(hub), a);
});

test('待选绑定 B 站时配置写入失败，保留所选归属供重启后一次性补迁', async t => {
	const { db, config, open, a, b, other } = await ambiguousOwnerModels(t);
	let attempts = 0;
	const gw = open(() => { attempts++; throw new Error('模拟只读配置'); });
	const bound = await gw.bindOwnerSession('bili-owner');
	assert.equal(bound.ok, true);
	assert.equal(attempts, 1);
	assert.match(bound.warning, /尚未迁移/);
	assert.equal(gw.ownerAnchorSession().session_id, 'bili-owner');
	assert.equal(gw.chatModelFor(hub), null);
	gw.stop();

	const next = open();
	assert.deepEqual(next.chatModelFor(hub), b);
	assert.deepEqual(config.chatModels.overrides, [{ channelId: owner, ...a }, { channelId: hub, ...b }, other]);
	migrateOwnerModel(db, config, assert.fail);
});

test('等待绑定期间主动设置的 hub 模型和其他无关覆盖不被替换', async t => {
	const { config, open, b, other } = await ambiguousOwnerModels(t);
	const gw = open();
	const explicit = { provider: 'custom', model: 'explicit' };
	config.chatModels = { overrides: [...config.chatModels.overrides, { channelId: hub, ...explicit }] };
	assert.equal((await gw.bindOwnerSession('qq-owner')).ok, true);
	assert.deepEqual(gw.chatModelFor(hub), explicit);
	assert.deepEqual(config.chatModels.overrides, [{ channelId: source, ...b }, other, { channelId: hub, ...explicit }]);
});

test('旧 QQ 已切换为访客时不挪用等待期间更改的访客模型', async t => {
	const { config, open } = await ambiguousOwnerModels(t);
	const gw = open();
	config.masterQqUin = '';
	config.bili.links = [];
	const different = { provider: 'guest', model: 'new-guest' };
	config.chatModels.overrides[0] = { channelId: owner, ...different };
	const expected = structuredClone(config.chatModels);
	assert.equal((await gw.bindOwnerSession('qq-owner')).ok, true);
	assert.equal(gw.chatModelFor(hub), null);
	assert.deepEqual(gw.chatModelFor(owner), different);
	assert.deepEqual(config.chatModels, expected);
});

test('待选时绑定全新独立 DSH 会话，不会在以后换绑时再套用旧覆盖', async t => {
	const { config, open } = await ambiguousOwnerModels(t);
	const gw = open();
	const expected = structuredClone(config.chatModels);
	assert.equal((await gw.bindOwnerSession('new-owner')).ok, true);
	assert.equal((await gw.bindOwnerSession('qq-owner')).ok, true);
	assert.equal(gw.chatModelFor(hub), null);
	assert.deepEqual(config.chatModels, expected);
});
async function delayedHistory(t, paused = false) {
	const { gateway, config, bind } = fixture(t);
	bind('stable', hub);
	syncPrivateBindings(gateway);
	const time = Math.floor(Date.now() / 1000) - 10;
	const event = (id, message = '消息' + id) => ({ post_type: 'message', message_type: 'private', sub_type: 'friend',
		time: time + id, self_id: 99000, user_id: 12345, message_id: id, message });
	const seen = [], remembered = [], sent = [], history = Promise.withResolvers();
	gateway.enqueue = m => seen.push(m.messageId);
	gateway.soul.memorizeUnanswered = (_, m) => remembered.push(m.messageId);
	Object.assign(gateway.channel, { connected: true, selfId: '99000', isFriend: () => true,
		fetchHistory: () => history.promise, send: async (_, parts) => sent.push(parts[0].data.text) });
	await gateway.onEvent(event(1));
	if (paused) gateway.setPaused(owner, -1);
	const filling = gateway.backfill();
	return { gateway, config, event, seen, remembered, sent, finish(page) { history.resolve(page); return filling; } };
}

test('QQ 补拉时恢复只放行之后的实时消息，原先暂停的消息只记不回', async t => {
	const { gateway, event, seen, remembered, finish } = await delayedHistory(t, true);
	await gateway.onEvent(event(3));
	await gateway.onEvent(event(4, '/soul 继续'));
	await gateway.onEvent(event(5));
	await finish([event(1), event(2), event(3), event(4, '/soul 继续'), event(5)]);
	assert.equal(gateway.isPaused(owner), false);
	assert.deepEqual(seen, ['1', '5']);
	assert.deepEqual(remembered, ['2', '3']);
});

test('QQ 补拉期间面板暂停，已收到的实时消息在恢复后重连不再重放', async t => {
	const { gateway, event, seen, remembered, finish } = await delayedHistory(t);
	await gateway.onEvent(event(2));
	gateway.setPaused(owner, -1);
	await finish([event(1), event(2)]);
	gateway.setPaused(owner, 0);
	await gateway.backfill();
	assert.deepEqual(seen, ['1']);
	assert.deepEqual(remembered, ['2']);
});

test('QQ 补拉期间主人换号，新身份实时消息独立处理', async t => {
	const { gateway, config, event, seen, finish } = await delayedHistory(t);
	config.masterQqUin = '67890';
	syncPrivateBindings(gateway);
	await gateway.onEvent({ ...event(3), time: Math.ceil(Date.now() / 1000) });
	await finish([event(1), event(2)]);
	assert.deepEqual(seen, ['1', '3']);
});

test('QQ 历史页的旧暂停命令不能覆盖刚生效的恢复指令', async t => {
	const { gateway, event, sent, finish } = await delayedHistory(t);
	await gateway.onEvent(event(4, '/soul 继续'));
	await finish([event(1), event(2, '/soul 暂停'), event(4, '/soul 继续')]);
	assert.equal(gateway.isPaused(owner), false);
	assert.deepEqual(sent, ['好，我回来了']);
});

for (const live of [false, true]) test('QQ 补拉页内暂停不吞前文，恢复从下一条生效，重合实时推送=' + live, async t => {
	const { gateway, event, seen, remembered, finish } = await delayedHistory(t);
	if (live) await gateway.onEvent(event(2));
	await finish([event(1), event(2), event(3, '/soul 暂停'), event(4), event(5, '/soul 继续'), event(6)]);
	assert.equal(gateway.isPaused(owner), false);
	assert.deepEqual(seen, ['1', '6']);
	assert.deepEqual(remembered, ['2', '4']);
	await gateway.backfill();
	assert.deepEqual(remembered, ['2', '4']);
});

test('超过回复时限的补拉前文仍只记一次，暂停不会保留主动撤回的消息', async t => {
	t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
	const { gateway, event, seen, remembered, finish } = await delayedHistory(t);
	t.mock.timers.tick(61 * 60 * 1000);
	const fresh = Math.floor(Date.now() / 1000);
	await gateway.onEvent({ post_type: 'notice', notice_type: 'friend_recall', user_id: 12345, message_id: 3 });
	await finish([event(1), event(2), { ...event(3), time: fresh }, { ...event(4, '/soul 暂停'), time: fresh }]);
	assert.equal(gateway.isPaused(owner), true);
	assert.deepEqual(seen, ['1']);
	assert.deepEqual(remembered, ['2']);
});

test('QQ 纯历史页内的恢复命令允许后续消息正常回复', async t => {
	const { gateway, event, seen, remembered, finish } = await delayedHistory(t, true);
	await finish([event(1), event(2), event(3, '/soul 继续'), event(4)]);
	assert.equal(gateway.isPaused(owner), false);
	assert.deepEqual(seen, ['1', '4']);
	assert.deepEqual(remembered, ['2']);
});

test('B 站同一联系人发给不同登录账号的同序号私信各交接一次', async t => {
	const { BiliChannel } = await import('../lib/channels/bili-inbox.js');
	const { gateway, db, config } = fixture(t);
	config.bili.autoReply = true;
	const seen = [];
	const client = {
		uid: '999', loggedIn: true, userName: async () => 'fixture',
		newSessions: async () => [{ session_type: 1, session_ts: Date.now() * 1000, talker_id: 321, max_seqno: 1 }],
		fetchMessages: async () => [{ sender_uid: '321', msg_seqno: 1, msg_type: 1, content: { content: '你好' } }]
	};
	const channel = gateway.bili = new BiliChannel({ client, db, getConfig: () => config.bili,
		onMessage: m => gateway.onBiliMessage(m) });
	gateway.enqueue = m => seen.push([client.uid, m.messageId]);
	for (const uid of ['999', '888', '999']) {
		client.uid = uid;
		await channel.pollOnce();
	}
	assert.deepEqual(seen, [['999', '1'], ['888', '1']]);
});
