import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { importDshPackage } from '../../shared/hostdeps.mjs';
const { Context } = await importDshPackage('cordis');
import { mountDshHost } from './dsh-host.mjs';
const { renderContextSnapshot, renderPrompt } = await importDshPackage('dsh-system-prompt');
import { apply } from '../lib/index.js';
import { insertChatSession } from '../lib/storage/sessions.js';
import { resolveOrCreatePerson } from '../lib/storage/people.js';
import { insertMemory } from '../lib/soul-memory.js';
import { ownerRelationshipLine, PRIVATE_BOUNDARY_STYLE } from '../lib/owner-relationship.js';
import { savePartnerRule } from '../lib/partner-rules.js';
import { LIVED } from '../lib/persona.js';
import { styleRuleLine } from '../lib/behavior.js';

const natural = ownerRelationshipLine({ correctionTone: 'natural' });
const playful = ownerRelationshipLine({ correctionTone: 'playful' });

test('纠正语气只影响表达，两档都保留亲近、判断和拒绝权', () => {
	assert.equal(ownerRelationshipLine(), natural);
	assert.equal(ownerRelationshipLine({ correctionTone: '无效值' }), natural);
	assert.match(natural, /直接按新意思改.*撒娇/);
	assert.match(playful, /按新意思改.*气氛合适.*撒娇.*俏皮/);
	for (const line of [natural, playful]) {
		assert.ok(line.length <= 150);
		assert.match(line, /恋人.*夸具体.*还嘴.*安静.*听岔.*质疑.*依据.*不同意.*拒绝.*真事/);
		assert.doesNotMatch(line, /先服软|先撒娇|再改口|必须道歉/);
	}
});

test('亲密闲聊的婉拒保留本人语气，照顾难为情和停下的信号，不强制替代方案', () => {
	assert.ok(PRIVATE_BOUNDARY_STYLE.length <= 100);
	assert.match(PRIVATE_BOUNDARY_STYLE, /亲密闲聊.*不能或不想答.*平时的口吻.*别套客服话术/);
	assert.match(PRIVATE_BOUNDARY_STYLE, /没问办法.*别转去科普.*担心说错话.*别.*逗.*想停就停.*换了话题/);
});

test('通用原则允许情况更新和坚持意愿，不把聊过的事都当真', () => {
	const style = styleRuleLine(() => ({ behavior: { outFilter: { enabled: true } } }));
	assert.doesNotMatch(style + LIVED, /前面聊过的是发生过的事|他说的计划还没发生/);
	assert.match(LIVED, /计划.*假设.*玩笑.*最新确认.*新意思.*仍然适用的条件/);
	assert.match(LIVED, /自己的偏好.*没想好.*暂时不想聊.*拒绝后.*坚持/);
	assert.match(style, /闲聊.*第一反应.*别照搬.*闲聊可以自然停下.*少用.*先核对条件再讲清楚.*步骤或原文/);
});

test('隔离组装时只更新主人私聊瞬态和新共享窗口的聊天语气，既有约定和示例保留', async t => {
	const home = await mkdtemp(join(tmpdir(), 'fish-prompt-'));
	const original = process.env.DSH_HOME;
	const host = new Context();
	const stops = [], hooks = [], services = new Map(), errors = [];
	process.env.DSH_HOME = home;
	t.mock.method(globalThis, 'fetch', async () => { throw Error('offline'); });
	t.after(async () => {
		for (const stop of stops.reverse()) stop();
		await host.fiber.dispose();
		if (original === undefined) delete process.env.DSH_HOME;
		else process.env.DSH_HOME = original;
		await rm(home, { recursive: true, force: true });
	});
	await mkdir(join(home, 'fish-soul'));
	const examples = Array.from({ length: 9 }, (_, i) => '虚构示例' + (i + 1));
	await writeFile(join(home, 'fish-soul/persona.json'), JSON.stringify({
		name: '昭玥', mes_example: examples, extensions: { fish_soul: { ownerRelationship: 'longterm-partner' } }
	}));
	await mountDshHost(host);
	const userId = '12345', channelId = 'private:' + userId;
	await apply({
		get: id => services.get(id), provide: (id, svc) => services.set(id, svc),
		effect(fn) { const stop = fn(); if (typeof stop === 'function') stops.push(stop); },
		on(name, fn) { if (name === 'agent/inbox/claimed') hooks.push(fn); },
		webServer: { register() {} }, tools: host.tools,
		logger: { error: s => errors.push(s) }
	}, {
		masterQqUin: userId, qq: { enabled: false }, bili: { enabled: false }, douyin: { enabled: false },
		embedding: { enabled: false }, behavior: { outFilter: { enabled: true } }
	});
	await new Promise(resolve => setTimeout(resolve, 5));
	assert.deepEqual(errors, []);
	const gw = services.get('fishSoulGateway');
	const { agent } = await host.agents.create({ sessionId: 'test-tone', agentOptions: { provider: 'offline', model: 'fixture' } });
	const person = resolveOrCreatePerson(gw.db, { qqUin: userId, masterQqUin: userId, nickname: '测试', nowMs: Date.now() });
	gw.bound.set(agent.id, insertChatSession(gw.db, { channel: 'hub', channelId: 'owner:master', sessionId: agent.id, workspacePath: home, nowMs: Date.now() }));
	gw.agentSections(agent.ctx, new Set());
	savePartnerRule(gw.db, { text: '虚构私聊约定' });
	async function receive(turn, source = 'human') {
		if (source !== 'web') gw.soul.beginTurn(agent.id, { channel: 'qq-private', channelId, recallInboundId: String(turn),
			speakers: [{ person, userId, text: '聊聊天' }] });
		const claim = source => hooks.forEach(fn => fn({ agent, turn, message: {
			id: String(turn), role: 'user', source, content: [{ type: 'text', text: '聊聊天' }]
		} }));
		if (source === 'web') claim({ kind: 'user', rpcId: String(turn) });
		else if (source === 'share') claim({ kind: 'fish-soul/proactive', channelId, origin: 'share' });
		else claim({ kind: 'fish-soul/qq', channelId, userId, chatType: 'private', speakers: [{ userId }], messageId: turn });
		if (source === 'mixed') claim({ kind: 'schedule' });
		const input = { agent, scope: agent, modelSelection: agent.model.current(), signal: AbortSignal.timeout(2000) };
		const result = await host.systemPrompt.assemble(input);
		return { prefix: renderPrompt(result), context: renderContextSnapshot(host.systemPrompt.refreshContext(result, input)) };
	}
	const first = await receive(1);
	assert.ok(first.prefix.includes(examples.join('\n')));
	assert.doesNotMatch(first.prefix, /到点由 QQ 通道投递/);
	assert.doesNotMatch(first.context, /到点由 QQ 通道投递/);
	assert.match(host.tools.getRegistration('remember').description, /主人从 Web、桌宠、QQ 私聊或房间语音.*不填到期参数.*失败.*别用记忆代替.*其他允许主动提醒/);
	assert.doesNotMatch(first.prefix, /你和他的关系|亲密闲聊|虚构私聊约定/);
	assert.ok(first.context.includes(natural));
	assert.equal(first.context.split(PRIVATE_BOUNDARY_STYLE).length, 2);
	assert.equal(gw.soul.companionContext('').privateChatStyle, natural + '\n' + PRIVATE_BOUNDARY_STYLE);
	gw.getConfig().conversation = { correctionTone: 'playful' };
	const second = await receive(2);
	assert.equal(second.prefix, first.prefix);
	assert.ok(second.context.includes(playful));
	assert.ok(!second.context.includes(natural));
	assert.match(second.context, /你和他的关系[\s\S]*亲密闲聊[\s\S]*虚构私聊约定/);
	const nextWindow = gw.soul.companionContext('');
	assert.equal(nextWindow.privateChatStyle, playful + '\n' + PRIVATE_BOUNDARY_STYLE);
	assert.doesNotMatch(nextWindow.seed, /你和他的关系|亲密闲聊/);
	assert.doesNotMatch((await receive(3, 'mixed')).context, /你和他的关系|亲密闲聊|虚构私聊约定/);
	insertMemory(gw.db, null, { ownerId:'user:master', channel:'qq-private', channelId, kind:'episode', content:'无关小结示例' }, Date.now()-10000);
	gw.getConfig().conversation.focusedOwnerHistory = true;
	gw.getConfig().conversation.focusedModels = ['gpt-6.2-sol'];
	agent.model.select({ provider: 'openai', model: 'gpt-6.2-sol' });
	gw.soul.markCompacted(agent.id);
	const filtered = (await receive(4)).context;
	assert.ok(filtered.includes(PRIVATE_BOUNDARY_STYLE));
	assert.match(filtered, /虚构私聊约定/);
	assert.doesNotMatch(filtered, /无关小结示例|刚整理过较早对话/);
	agent.model.select({ provider: 'deepseek-official', model: 'deepseek-flash' });
	assert.match((await receive(5)).context, /无关小结示例/);
	agent.model.select({ provider: 'openai', model: 'gpt-6.2-sol' });
	gw.getConfig().conversation.focusedOwnerHistory = false;
	assert.match((await receive(6)).context, /无关小结示例/);
	const share = (await receive(7, 'share')).context;
	assert.ok(share.includes(playful));
	assert.doesNotMatch(share, /亲密闲聊/);

	// A real verified owner sees the destination only in this turn's dynamic context.
	gw.getConfig().tools = { sessionAllow: 'master' };
	gw.getConfig().qq.enabled = true;
	gw.replies.finish(agent.id);
	const qq = await receive(8);
	assert.match(qq.context, /默认发回主人 QQ 私聊.*到点由 QQ 通道投递/);
	gw.getConfig().qq.enabled = false;
	gw.replies.finish(agent.id);
	const web = await receive(9, 'web');
	assert.equal(web.prefix, qq.prefix);
	assert.doesNotMatch(web.context, /到点由 QQ 通道投递/);
	assert.match(web.context, /到点在 DSH 主会话触发/);
	assert.match(web.context, /本轮 QQ 提醒不可用/);
});
