import { handleCommand } from '../lib/gateway-inbound.js';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { importDshPackage } from '../../shared/hostdeps.mjs';
import { fishSoulConfigSchema } from '../lib/config-schema.js';
import { commandAliasError, parseCommand } from '../lib/command-aliases.js';
import { ChatGateway } from '../lib/gateway.js';
import { openDatabase } from '../lib/db.js';
import { GroupAdmin } from '../lib/qq-group-admin.js';
import { handleChannelRoute } from '../lib/panel/routes/channels.js';
import { handleDouyinRoute } from '../lib/panel/routes/douyin.js';
import { ordinaryChatAllowed } from '../lib/chat-route.js';

const owner = 'private:12345';

function fixture(t) {
	const home = mkdtempSync(join(tmpdir(), 'channel-commands-'));
	const previous = process.env.DSH_HOME;
	process.env.DSH_HOME = home;
	const db = openDatabase();
	const config = {
		masterQqUin: '12345',
		qq: { enabled: true, groupAllowList: ['34567'], groupAdmin: { enabled: true, groupId: '34567', autoApprove: false } }
	};
	const notices = [], calls = [], replies = [];
	const getConfig = () => config;
	const groupAdmin = new GroupAdmin({
		db, getConfig: () => config.qq.groupAdmin, getCommandAliases: () => config.commandAliases,
		notifyMaster: text => notices.push(text), call: (action, params) => calls.push({ action, ...params })
	});
	const channel = { send: (to, [part]) => replies.push([to, part.data.text]) };
	const gateway = new ChatGateway({ db, ctx: {}, getConfig, channel, groupAdmin, douyin: {} });
	t.after(() => {
		gateway.stop();
		db.close();
		if (previous === undefined) delete process.env.DSH_HOME;
		else process.env.DSH_HOME = previous;
		rmSync(home, { recursive: true, force: true });
	});
	const command = (text, channelId = owner, userId = '12345') => handleCommand(gateway, { text, userId, channelId });
	const request = flag => groupAdmin.handleRequestEvent({
		post_type: 'request', request_type: 'group', group_id: 34567, user_id: 56789, flag
	});
	const state = () => handleChannelRoute({
		method: 'GET', path: '/channels/state', send: (_, payload) => payload, deps: { db, getConfig }
	}, () => ({}));
	return { config, gateway, replies, command, request, notices, calls, state };
}

test('宿主配置保留兼容别名，空数组明确关闭，命令按整条消息匹配', async () => {
	const schema = await importDshPackage('schemastery');
	const parse = fishSoulConfigSchema(schema.default ?? schema);
	assert.deepEqual(parse({}).commandAliases, ['soul', '鱼']);
	for (const aliases of [[], ['昭玥', 'ZY_a-1']]) {
		assert.deepEqual(parse({ commandAliases: aliases }).commandAliases, aliases);
		assert.equal(commandAliasError(aliases), '');
	}
	for (const raw of [null, '鱼', ['鱼', ''], [1], ['昭 玥'], ['/鱼'], ['a|b'], ['.*'], ['鱼\n']]) {
		assert.match(commandAliasError(raw), /commandAliases/);
		assert.equal(parseCommand('/鱼 暂停', raw), null);
	}
	for (const text of ['我说 /鱼 暂停', '/鱼缸暂停', '/souls 暂停', '/鱼 继续！', '/鱼暂停 12345分', '/鱼 暂停\n/鱼 继续']) {
		assert.equal(parseCommand(text), null, text);
	}
	assert.equal(parseCommand(' ／SoUL闭嘴 02H  ').hours, true);
	assert.equal(parseCommand('/鱼 安静30分钟').duration, '30');
	assert.equal(parseCommand('/zy_A-1继续', ['zy', 'ZY_a-1']).verb, '继续');
});

test('QQ 自定义取代默认，暂停提示使用实际别名，停用和改主人立即生效', async t => {
	const { gateway, config, replies, command } = fixture(t);
	assert.ok(await command('/鱼暂停'));
	assert.ok(gateway.isPaused(owner));
	assert.ok(await command(' ／SOUL 说话 '));
	assert.equal(gateway.isPaused(owner), false);
	config.commandAliases = ['昭玥', 'zy'];
	for (const text of ['/鱼暂停', '/soul 暂停']) assert.equal(await command(text), false);
	assert.equal(await command('/昭玥暂停', 'private:67890', '67890'), false);
	assert.equal(await command('/昭玥暂停', 'group:45678'), false);
	assert.equal(replies.length, 2);
	assert.ok(await command('/昭玥暂停', 'group:34567'));
	assert.match(replies.at(-1)[1], /\/昭玥 继续/);
	assert.equal(gateway.isPaused(owner), false);
	assert.ok(await command('/ZY 恢复', 'group:34567'));
	assert.ok(await command('/zy 安静 2小时'));
	assert.match(replies.at(-1)[1], /2 小时/);
	config.commandAliases = [];
	for (const text of ['/zy 继续', '/鱼 继续']) assert.equal(await command(text), false);
	config.commandAliases = ['zy'];
	config.masterQqUin = '67890';
	assert.equal(await command('/zy 继续'), false);
	assert.ok(gateway.isPaused(owner));
});

test('入群通知与面板共用当前命令提示，停用后只提示在 QQ 处理', async t => {
	const { config, request, notices, state, calls, command } = fixture(t);
	config.commandAliases = ['昭玥'];
	await request('first');
	assert.match(notices.at(-1), /\/昭玥 同意.*\/昭玥 拒绝/);
	assert.ok(notices.at(-1).includes((await state()).qq.groupDecisionHint));
	assert.equal(await command('/鱼 同意'), false);
	assert.equal(await command('/昭玥 同意', 'private:56789', '56789'), false);
	assert.ok(await command('/昭玥 不准'));
	assert.equal(calls.length, 1);
	assert.equal(calls[0].approve, false);
	config.commandAliases = [];
	await request('second');
	assert.match(notices.at(-1), /命令已停用/);
	assert.ok(notices.at(-1).includes((await state()).qq.groupDecisionHint));
	assert.equal(await command('/昭玥 同意'), false);
	assert.equal(calls.length, 1);
});

test('关闭群管理或改管其他群后，命令不能处理旧申请', async t => {
	const { config, request, command, calls, gateway } = fixture(t);
	await request('old');
	config.qq.groupAdmin.enabled = false;
	await command('/鱼 同意');
	assert.deepEqual(calls, []);
	config.qq.groupAdmin.enabled = true;
	const response = Promise.withResolvers();
	const admin = gateway.groupAdmin;
	const send = admin.call;
	admin.call = (action, params) => action === 'get_group_system_msg' ? response.promise : send(action, params);
	const poll = admin.pollRequests();
	config.qq.groupAdmin = { enabled: true, groupId: '45678' };
	response.resolve([{ flag: 'late', requester_uin: 56789 }]);
	assert.deepEqual(await poll, []);
	await command('/鱼 拒绝');
	assert.deepEqual(calls, []);
	assert.deepEqual(admin.pending().map(item => item.flag), ['old']);
});

test('旧抖音群开关无效，设置拒绝误开启，群来源不能转成私信，核验后的私聊仍可用', async t => {
	const { config, gateway, state } = fixture(t);
	config.douyin = {
		enabled: true, autoReply: true, replyAll: true, masterUid: 'douyin:12',
		groupReply: true, groups: ['群'], callNames: ['旧称呼'], browse: { share: true, shareInDm: true }
	};
	const { douyin } = await state();
	assert.equal(douyin.groupReply, false);
	assert.equal(douyin.browse.shareInDm, false);
	assert.equal(douyin.browse.share, true);
	const source = 'douyin-group:群';
	const msg = { inboxId: 1, userId: 'douyin:12', channelId: source, timeMs: Date.now() };
	assert.equal(ordinaryChatAllowed(gateway, source, [msg.userId]), false);
	const queued = [];
	gateway.enqueue = m => queued.push(m.channelId);
	for (const chatType of ['group', 'private', undefined]) {
		assert.match((await gateway.onDouyinMessage({ ...msg, chatType })).review, /群/);
	}
	assert.match((await gateway.onDouyinMessage({ ...msg, userId: '昵称', chatType: 'group' })).review, /身份未确认/);
	assert.deepEqual(queued, []);
	assert.ok((await gateway.onDouyinMessage({ ...msg, channelId: 'douyin:昵称', chatType: 'private' })).queued);
	assert.deepEqual(queued, ['douyin:12']);
	const writes = [];
	async function submit(body) {
		let result;
		await handleDouyinRoute({
			path: '/channels/douyin-config', method: 'POST', sameOrigin: () => true, readBody: () => JSON.stringify(body),
			send: (_, payload) => { result = payload; },
			deps: { getConfig: () => config, saveConfig: patch => writes.push(patch.douyin), douyin: {}, douyinHost: {} }
		});
		return result;
	}
	assert.match((await submit({ groupReply: true, replyAll: false })).error, /不支持.*群/);
	assert.match((await submit({ browse: { shareInDm: true } })).error, /不支持.*抖音私信/);
	assert.equal(writes.length, 0);
	assert.equal((await submit({ replyAll: false })).ok, true);
	assert.equal(writes[0].groupReply, false);
	assert.equal(writes[0].browse.shareInDm, false);
	assert.deepEqual(writes[0], { replyAll: false, groupReply: false, browse: { shareInDm: false } });
	const effective = { ...config.douyin, ...writes[0], browse: { ...config.douyin.browse, ...writes[0].browse } };
	assert.equal(effective.browse.share, true);
	assert.deepEqual(effective.groups, ['群']);
	assert.deepEqual(effective.callNames, ['旧称呼']);
	assert.equal(effective.masterUid, 'douyin:12');
});

test('抖音面板明确说明不支持群回复，保留会话排除框，无群回复开关', () => {
	let pane;
	const react = { useState: value => [value], useEffect() {} };
	const load = ({ factory }) => { pane = factory(() => react).DouyinPane; };
	runInNewContext(readFileSync(new URL('../lib/client.douyin.js', import.meta.url), 'utf8'),
		{ window: { __ModuleLoader__: { load } } });
	const switches = [], rows = [];
	const ui = {
		useForm: (_, initial) => [initial()], Switch: 'switch',
		h: (type, props) => { if (type === 'switch') switches.push(props.label); },
		Row: ({ title }, ...contents) => rows.push([title, ...contents]), Muted: text => text,
		Group() {}, Select() {}, Area() {}, Button() {}, IconButton() {}, Tag() {}, State() {}, Input() {}, Num() {}
	};
	pane({ data: { douyin: { enabled: true, groupReply: true, browse: { enabled: true, shareInDm: true } } }, ui });
	assert.ok(rows.some(([title, label]) => title === '群回复' && label === '暂不支持'));
	assert.ok(rows.some(([title]) => title === '这些会话是群'));
	assert.ok(switches.includes('抖音接入'));
	assert.ok(switches.includes('刷到有意思的发给你'));
	assert.equal(switches.includes('在抖音私信里分享'), false);
	assert.equal(switches.some(label => /群/.test(label)), false);
});
