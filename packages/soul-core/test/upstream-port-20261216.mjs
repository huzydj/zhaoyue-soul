import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { openDatabase } from '../lib/db.js';
import { getKv } from '../lib/storage/kv.js';
import { VirtualClock } from '../lib/clock.js';
import { insertMemory, isRecentlyRejectedSync, hasPolarityConflict, ChatDigester, ChatJournal, setMood, getMood } from '../lib/soul-memory.js';
import { canFlipToday, MOOD_FLIPS_PER_DAY, MOOD_STATE_GUARD } from '../lib/mood-guard.js';
import { LifeEngine } from '../lib/life.js';
import { WeeklyCompressor } from '../lib/weekly.js';
import { DouyinInbox } from '../../../addons/douyin/inbox.js';
import { BiliBrowser } from '../lib/browse.js';
import { BiliPlayback, playbackBrowserArgs, resolveLaunchCommand, readDevToolsRecord, recordMatchesEndpoint } from '../lib/bili-playback.js';
import { collapseInnerRepeat, dedupeParagraphs, findRepeatedParagraphs, behaviorLines, makeMoodJudge } from '../lib/behavior.js';
import { ChatGateway } from '../lib/gateway.js';
import { registerRoutes } from '../lib/routes.js';

function makeEnv(prefix) {
	const dir = mkdtempSync(join(tmpdir(), `fish-soul-${prefix}-`));
	const prevHome = process.env.DSH_HOME;
	process.env.DSH_HOME = dir;
	const db = openDatabase();
	const clock = new VirtualClock(db, () => 1);
	return {
		dir, db, clock,
		cleanup() {
			try { db.close(); } catch {}
			if (prevHome === undefined) delete process.env.DSH_HOME;
			else process.env.DSH_HOME = prevHome;
			rmSync(dir, { recursive: true, force: true });
		}
	};
}

function makeGateway(env, extra = {}) {
	return new ChatGateway({
		ctx: { provide: () => {}, effect: () => {}, on: () => () => {}, get: () => null },
		db: env.db,
		clock: env.clock,
		soul: {
			resolvePerson: () => ({ canonical_id: 'master', display_name: '主人' }),
			memorizeUnanswered: () => {},
			personaName: () => '昭玥'
		},
		channel: { selfId: '99999', isFriend: () => true },
		getConfig: () => ({ qq: { enabled: true, autoReply: false } }),
		log: () => {},
		...extra
	});
}

test('抖音转达按实时核验的 uid 归档，重名、换绑或暂停时不发错会话', async t => {
	const env = makeEnv('relay-identity');
	t.after(() => env.cleanup());
	const delivered = [], logged = [];
	const config = { enabled:true, masterUid:'douyin:200', masterName:'同名' };
	const gw = makeGateway(env, {
		douyin: { connected:true, selfUids:()=>['100'], send:async (name,parts,target)=>{
			delivered.push({name,target});
			return { ok:true, delivered:true, parts };
		} },
	});
	gw.douyinConfig = () => ({ ...config });
	gw.masterDouyinConvId = async () => '0:1:200:100';
	gw.soul.journalOut = (channel, text) => logged.push([channel,text]);
	gw.note = () => {};
	assert.ok((await gw.relayTo('douyin','合成内容')).delivered);
	assert.deepEqual(delivered,[{name:'同名',target:'0:1:200:100'}]);
	assert.deepEqual(logged,[['douyin:200','合成内容']]);
	gw.masterDouyinConvId = async () => '0:1:100:300';
	assert.equal((await gw.relayTo('douyin','同名')).ok,false);
	gw.masterDouyinConvId = async () => {config.masterUid='douyin:300';return '0:1:100:200'};
	assert.equal((await gw.relayTo('douyin','换绑')).ok,false);
	gw.masterDouyinConvId = async () => '0:1:300:100';
	gw.isPaused = channel => channel === 'douyin:300';
	assert.equal((await gw.relayTo('douyin','暂停')).ok,false);
	gw.isPaused = () => false;
	assert.equal((await gw.relayTo('douyin','撤销',()=>false)).ok,false);
	assert.equal(delivered.length,1);
	assert.equal(logged.length,1);
});

// ── P0 回归：真实 QQ 入站 onEvent 不再因未定义 lastUserText 中断 ──
test('P0 QQ onEvent processes private and group messages end-to-end without throwing', async () => {
	const env = makeEnv('qq-inbound');
	try {
		const decided = [];
		const gw = makeGateway(env, {
			getConfig: () => ({ qq: { enabled: true, autoReply: false, groupAllowList: ['888'] } })
		});
		gw.soul.resolvePerson = m => { decided.push(m.channelId); return null; };
		gw.enqueue = () => {};
		await gw.onEvent({
			post_type: 'message', message_type: 'private', sub_type: 'friend',
			user_id: '10001', message_id: 'msg-p1', time: Math.floor(Date.now() / 1000),
			sender: { user_id: '10001', nickname: '主人' },
			message: [{ type: 'text', data: { text: '晚安啦' } }]
		});
		await gw.onEvent({
			post_type: 'message', message_type: 'group', group_id: '888',
			user_id: '10001', message_id: 'msg-g1', time: Math.floor(Date.now() / 1000),
			sender: { user_id: '10001', nickname: '主人' },
			message: [{ type: 'text', data: { text: '群里打个招呼' } }]
		});
		assert.deepEqual(decided, ['private:10001', 'group:888']);
		assert.equal(gw.history.lastText('private:10001'), '晚安啦');
	} finally {
		env.cleanup();
	}
});

// ── #1 QQ 引用消息带图进模型 + 严格会话归属校验 ──
test('#1 quoteOf enforces chat ownership, validates own message time, and admitImages attaches quoted images', async () => {
	const env = makeEnv('quote-img');
	try {
		const tinyPngB64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
		const imgUrl = `base64://${tinyPngB64}`;
		const admitted = [];
		const gw = makeGateway(env, {
			ctx: {
				provide: () => {}, effect: () => {}, on: () => () => {},
				get: (k) => k === 'attachments' ? {
					admitPromptContent: async (parts) => { admitted.push(parts); return parts; }
				} : null
			},
			channel: {
				selfId: '99999',
				getMessage: async (id) => {
					if (String(id) === 'm-priv') {
						return {
							message_id: 'm-priv', message_type: 'private',
							sender: { user_id: '10001', nickname: '主人' },
							message: [{ type: 'text', data: { text: '看这张图' } }, { type: 'image', data: { url: imgUrl } }]
						};
					}
					if (String(id) === 'm-other-group') {
						return {
							message_id: 'm-other-group', message_type: 'group', group_id: '777',
							sender: { user_id: '10001', nickname: '主人' },
							message: [{ type: 'image', data: { url: imgUrl } }]
						};
					}
					if (String(id) === 'm-own') {
						return {
							message_id: 'm-own', message_type: 'private', target_id: '10001',
							time: Math.floor(Date.now() / 1000),
							sender: { user_id: '99999', nickname: '昭玥' },
							message: [{ type: 'image', data: { url: imgUrl } }]
						};
					}
					if (String(id) === 'm-own-notime') {
						return {
							message_id: 'm-own-notime', message_type: 'private',
							sender: { user_id: '99999', nickname: '昭玥' },
							message: [{ type: 'image', data: { url: imgUrl } }]
						};
					}
					return null;
				}
			}
		});

		const privChat = { chatType: 'private', targetId: '10001', channelId: 'private:10001' };
		const group888 = { chatType: 'group', targetId: '888', channelId: 'group:888' };

		// Same private chat passes
		const q1 = await gw.quoteOf('m-priv', privChat);
		assert.match(q1.line, /【引用 主人：看这张图/);
		assert.equal(q1.images.length, 1);

		// Cross-group quote must NOT leak group 777's image into group 888 or private chat
		const qCrossGroup = await gw.quoteOf('m-other-group', group888);
		assert.equal(qCrossGroup.images.length, 0);
		assert.match(qCrossGroup.line, /原文没取到/);
		const qCrossPriv = await gw.quoteOf('m-other-group', privChat);
		assert.equal(qCrossPriv.images.length, 0);

		// Own message with matching chat & timestamp passes; missing timestamp rejects image
		gw.history.rememberOwn('m-own', '刚发的图', 'private:10001');
		const qOwn = await gw.quoteOf('m-own', privChat);
		assert.equal(qOwn.line, '【引用 我自己：刚发的图】');
		assert.equal(qOwn.images.length, 1);

		// Cross-session ownMessages cached text must NOT leak into another group/private chat
		const qOwnCross = await gw.quoteOf('m-own', group888);
		assert.equal(qOwnCross.images.length, 0);
		assert.match(qOwnCross.line, /原文没取到/);

		// Private self-sent image WITHOUT target_id passes only when ownChannel matches
		gw.history.rememberOwn('m-own-notime', '缺时间的图', 'private:10001');
		const qNoTime = await gw.quoteOf('m-own-notime', privChat);
		assert.equal(qNoTime.images.length, 0);

		const gwOwnNoTarget = makeGateway(env, {
			channel: {
				selfId: '99999',
				getMessage: async (id) => String(id) === 'm-own-notarget' ? {
					message_id: 'm-own-notarget', message_type: 'private',
					time: Math.floor(Date.now() / 1000),
					sender: { user_id: '99999', nickname: '昭玥' },
					message: [{ type: 'image', data: { url: imgUrl } }]
				} : null
			}
		});
		gwOwnNoTarget.history.rememberOwn('m-own-notarget', '私聊发的图', 'private:10001');
		const qOwnMatch = await gwOwnNoTarget.quoteOf('m-own-notarget', privChat);
		assert.equal(qOwnMatch.images.length, 1);
		const qOwnOtherPriv = await gwOwnNoTarget.quoteOf('m-own-notarget', { chatType: 'private', targetId: '20002', channelId: 'private:20002' });
		assert.equal(qOwnOtherPriv.images.length, 0);
		assert.match(qOwnOtherPriv.line, /原文没取到/);

		// P1-1 Round 4: Cached private ID fetched as self-sent with NO target_id and 1h-older timestamp must reject BOTH text & image
		const gwStaleSelf = makeGateway(env, {
			channel: {
				selfId: '99999',
				getMessage: async () => ({
					message_id: 'm-stale-self', message_type: 'private',
					time: Math.floor(Date.now() / 1000) - 3600,
					sender: { user_id: '99999', nickname: '昭玥' },
					message: [{ type: 'text', data: { text: '一小时前发给别人的私聊' } }, { type: 'image', data: { url: imgUrl } }]
				})
			}
		});
		gwStaleSelf.history.rememberOwn('m-stale-self', '刚发给主人的消息', 'private:10001');
		const qStaleSelf = await gwStaleSelf.quoteOf('m-stale-self', privChat);
		assert.match(qStaleSelf.line, /原文没取到/);
		assert.equal(qStaleSelf.images.length, 0);

		// Uncached self-sent message without valid time must reject image
		const gwUncachedOwn = makeGateway(env, {
			channel: {
				selfId: '99999',
				getMessage: async () => ({
					message_id: 'm-uncached', message_type: 'private', target_id: '10001',
					sender: { user_id: '99999', nickname: '昭玥' },
					message: [{ type: 'image', data: { url: imgUrl } }]
				})
			}
		});
		const qUncached = await gwUncachedOwn.quoteOf('m-uncached', privChat);
		assert.equal(qUncached.images.length, 0);

		// P1-1: Private cached ownMessage ID must NOT set mentioned=true in a group, and reused group msg ID must NOT leak private cached text
		const gwReuse = makeGateway(env, {
			getConfig: () => ({ qq: { enabled: true, autoReply: false, groupAllowList: ['888'] } }),
			channel: {
				selfId: '99999',
				isFriend: () => true,
				getMessage: async (id) => String(id) === 'm-reused' ? {
					message_id: 'm-reused', message_type: 'group', group_id: '888',
					time: Math.floor(Date.now() / 1000) - 3600,
					sender: { user_id: '20002', nickname: '群友乙' },
					message: [{ type: 'text', data: { text: '群里别人的消息' } }]
				} : null
			}
		});
		gwReuse.history.rememberOwn('m-reused', 'PRIVATE CACHE', 'private:10001');
		const qReused = await gwReuse.quoteOf('m-reused', group888);
		assert.equal(qReused.line, '【引用 群友乙：群里别人的消息】');
		assert.equal(qReused.images.length, 0);

		const reuseMentions = [];
		gwReuse.soul.resolvePerson = m => { reuseMentions.push(m.mentioned); return null; };
		gwReuse.enqueue = () => {};
		await gwReuse.onEvent({
			post_type: 'message', message_type: 'group', group_id: '888',
			user_id: '10001', message_id: 'msg-g-reuse', time: Math.floor(Date.now() / 1000),
			sender: { user_id: '10001', nickname: '主人' },
			message: [{ type: 'reply', data: { id: 'm-reused' } }, { type: 'text', data: { text: '群里回复' } }]
		});
		assert.deepEqual(reuseMentions, [false]);

		// Group onEvent reply-to-self mention must require matching group_id
		const mentionedFlags = [];
		const gwGroupMention = makeGateway(env, {
			getConfig: () => ({ qq: { enabled: true, autoReply: false, groupAllowList: ['888'] } }),
			channel: {
				selfId: '99999',
				isFriend: () => true,
				getMessage: async (id) => String(id) === 'm-self-other-grp' ? {
					message_id: 'm-self-other-grp', message_type: 'group', group_id: '777',
					sender: { user_id: '99999', nickname: '昭玥' },
					message: [{ type: 'text', data: { text: '在777群说的话' } }]
				} : null
			}
		});
		gwGroupMention.soul.resolvePerson = m => { mentionedFlags.push(m.mentioned); return null; };
		gwGroupMention.enqueue = () => {};
		await gwGroupMention.onEvent({
			post_type: 'message', message_type: 'group', group_id: '888',
			user_id: '10001', message_id: 'msg-g-cross-reply', time: Math.floor(Date.now() / 1000),
			sender: { user_id: '10001', nickname: '主人' },
			message: [{ type: 'reply', data: { id: 'm-self-other-grp' } }, { type: 'text', data: { text: '回复测试' } }]
		});
		assert.deepEqual(mentionedFlags, [false]);

		const m = { messageId: 'cur-1', userId: '10001', nickname: '主人', images: [] };
		const res = await gw.admitImages('【引用 主人：看这张图】帮我看看', [{ m }], 'sess-1', {
			quotedImages: [{ img: q1.images[0], m, quoteId: 'm-priv', quoted: true }]
		});
		assert.equal(res.shortAnimation, false);
		assert.equal(admitted.length, 1);
		assert.ok(res.content.some((p) => p.type === 'text' && p.text.includes('被引用的那条消息里的图')));
		assert.ok(res.content.some((p) => p.type === 'image' && p.name.startsWith('qq-m-priv-')));
	} finally {
		env.cleanup();
	}
});

// ── #2 B站楼中楼回复 parent=pick.rpid 且不污染动态 social_post ──
test('#2 Bilibili commentReplyOn uses parent=rpid, stores returned rpid, and does not pollute social_post', async () => {
	const env = makeEnv('bili-reply');
	try {
		const calls = [];
		const client = {
			uid: '888',
			commentList: async () => [{ rpid: '555666', mid: '123', name: '路人甲', content: '太强了吧' }],
			// Matches real BiliClient.replyComment() which returns a string rpid
			replyComment: async (p) => { calls.push(p); return '999888'; }
		};
		const browser = new BiliBrowser({
			db: env.db, clock: env.clock, client,
			getConfig: () => ({ enabled: true, browse: { comment: true, commentReply: true } }),
			callLlm: async (prompt) => prompt.includes('序号|回复内容') ? '1|确实很厉害' : '真不错呀',
			persona: () => ({ name: '昭玥', brief: '' }),
			playback: null
		});
		const v = { bvid: 'BV1xx411c7mD', aid: '42', title: '测试视频' };
		const r1 = await browser.commentReplyOn(v);
		assert.equal(r1, '确实很厉害');
		assert.equal(calls.length, 1);
		assert.equal(calls[0].root, '555666');
		assert.equal(calls[0].parent, '555666');
		assert.equal(getKv(env.db, 'bili.reply.last', null)?.rpid, '999888');

		const r2 = await browser.commentOn(v, '画面很好看');
		assert.equal(r2, '真不错呀');
		const posts = env.db.prepare("SELECT * FROM social_post WHERE platform = 'bili'").all();
		assert.equal(posts.length, 0);
	} finally {
		env.cleanup();
	}
});

// ── #3 记忆墓碑防回填 + 极性冲突不误拦 ──
test('#3 tombstone blocks archived/corrected repeats, skips superseded, and never blocks opposite polarity', async () => {
	const env = makeEnv('tombstone');
	try {
		const now = env.clock.now();
		const idArch = insertMemory(env.db, null, { ownerId: 'user:master', channel: 'qq-private', kind: 'fact', content: '主人最讨厌吃香菜和折耳根', importance: 2 }, now);
		env.db.prepare("UPDATE memory SET status = 'archived', updated_at = ? WHERE id = ?").run(now, idArch);

		const idCorr = insertMemory(env.db, null, { ownerId: 'user:master', channel: 'qq-private', kind: 'fact', content: '主人家里养了三只蓝猫很黏人', importance: 2 }, now);
		env.db.prepare("UPDATE memory SET status = 'outdated', invalid_kind = 'corrected', valid_to = ?, updated_at = ? WHERE id = ?").run(now, now, idCorr);

		const idSup = insertMemory(env.db, null, { ownerId: 'user:master', channel: 'qq-private', kind: 'fact', content: '主人之前住在海淀区五道口', importance: 2 }, now);
		env.db.prepare("UPDATE memory SET status = 'outdated', invalid_kind = 'superseded', valid_to = ?, updated_at = ? WHERE id = ?").run(now, now, idSup);

		assert.ok(isRecentlyRejectedSync(env.db, 'user:master', '主人最讨厌吃香菜和折耳根', now));
		assert.ok(isRecentlyRejectedSync(env.db, 'user:master', '主人家里养了三只蓝猫很黏人', now));
		// Opposite polarity ("没养") must NOT be blocked by tombstone of "养了"
		assert.equal(hasPolarityConflict('主人家里没养三只蓝猫很黏人', '主人家里养了三只蓝猫很黏人'), true);
		assert.equal(isRecentlyRejectedSync(env.db, 'user:master', '主人家里没养三只蓝猫很黏人', now), null);
		// Multi-negation polarity difference (1 vs 3 negations, same parity) must still detect conflict
		assert.equal(hasPolarityConflict('不允许在宿舍养猫、养狗', '不允许在宿舍没养猫、没养狗'), true);
		const idMultiNeg = insertMemory(env.db, null, { ownerId: 'user:master', channel: 'qq-private', kind: 'fact', content: '宿舍不允许养猫、养狗', importance: 2 }, now);
		env.db.prepare("UPDATE memory SET status = 'archived', updated_at = ? WHERE id = ?").run(now, idMultiNeg);
		assert.equal(isRecentlyRejectedSync(env.db, 'user:master', '宿舍不允许没养猫、没养狗', now), null);

		// P1-3: Equal negation count with swapped polarity placement must detect conflict across tombstone, collapse, dedupe, and active digester replacement
		const swapA = '主人在北京海淀区五道口新租的家里面养猫，没养狗。';
		const swapB = '主人在北京海淀区五道口新租的家里面没养猫，养狗。';
		assert.equal(hasPolarityConflict(swapA, swapB), true);
		const idSwap = insertMemory(env.db, null, { ownerId: 'user:master', channel: 'qq-private', kind: 'fact', content: swapA, importance: 2 }, now);
		env.db.prepare("UPDATE memory SET status = 'outdated', invalid_kind = 'corrected', valid_to = ?, updated_at = ? WHERE id = ?").run(now, now, idSwap);
		assert.equal(isRecentlyRejectedSync(env.db, 'user:master', swapB, now), null);
		assert.equal(collapseInnerRepeat(`${swapA}${swapB}`), `${swapA}${swapB}`);
		assert.equal(dedupeParagraphs(`${swapA}\n\n${swapB}`).folded, 0);
		assert.equal(dedupeParagraphs(`${swapA}\n\n${swapB}`).dropped, 0);

		// P1-3 Round 4: Equal-count polarity reversal sharing >2-char prefix ("喝冰美式" vs "喝冰拿铁")
		const coffeeA = '主人每天早上在北京海淀区五道口附近的咖啡店里喜欢喝冰美式，不喜欢喝冰拿铁。';
		const coffeeB = '主人每天早上在北京海淀区五道口附近的咖啡店里喜欢喝冰拿铁，不喜欢喝冰美式。';
		assert.equal(hasPolarityConflict(coffeeA, coffeeB), true);
		const idCoffee = insertMemory(env.db, null, { ownerId: 'user:master', channel: 'qq-private', kind: 'fact', content: coffeeA, importance: 2 }, now);
		env.db.prepare("UPDATE memory SET status = 'outdated', invalid_kind = 'corrected', valid_to = ?, updated_at = ? WHERE id = ?").run(now, now, idCoffee);
		assert.equal(isRecentlyRejectedSync(env.db, 'user:master', coffeeB, now), null);
		assert.equal(collapseInnerRepeat(`${coffeeA}${coffeeB}`), `${coffeeA}${coffeeB}`);
		assert.equal(dedupeParagraphs(`${coffeeA}\n\n${coffeeB}`).dropped, 0);
		assert.deepEqual(findRepeatedParagraphs([{ at: now - 5_000, norm: coffeeA, raw: coffeeA, stale: false }], [coffeeB], { now }), []);

		// Active positive memory replaced by explicit negative fact in ChatDigester must add + replace, NOT refresh
		const idPos = insertMemory(env.db, null, { ownerId: 'user:master', channel: 'qq-private', kind: 'fact', content: '主人周末打算去公司加班写方案', importance: 2 }, now);
		const journalSwap = new ChatJournal();
		const digesterSwap = new ChatDigester({
			db: env.db, clock: env.clock, journal: journalSwap, worker: null,
			getConfig: () => ({ enabled: true }),
			related: () => [{ id: idPos, owner_id: 'user:master', content: '主人周末打算去公司加班写方案', importance: 2 }],
			callLlm: async () => JSON.stringify({
				memories: [
					{ who: '主人', kind: 'fact', content: '主人周末不打算去公司加班写方案', importance: 2, replaces: idPos }
				],
				outdated: [], self: [], summary: '', people: []
			})
		});
		const rSwap = await digesterSwap.run('private:10001', [
			{ self: false, ownerId: 'user:master', who: '主人', text: '我周末不打算去公司加班写方案了' }
		]);
		assert.equal(rSwap.added, 1);
		assert.equal(rSwap.refreshed, 0);
		assert.equal(rSwap.replaced, 1);

		// P2-6: /storage/search must project invalidKind so corrected memories stay distinguished
		let searchHandler = null;
		registerRoutes(
			{ get: () => null, effect: () => {} },
			{ gate: { ready: (h) => { searchHandler = h; } }, db: env.db, clock: env.clock, memory: { life: {} }, getConfig: () => ({}), saveConfig: () => {}, log: () => {} }
		);
		const sReq = new EventEmitter();
		sReq.method = 'GET';
		sReq.url = '/api/plugins/fish-soul/storage/search?q=' + encodeURIComponent('蓝猫');
		sReq.headers = { host: '127.0.0.1:18789' };
		let sBody = '';
		await searchHandler(sReq, { writeHead: () => {}, end: (c) => { sBody = String(c ?? ''); } });
		const sParsed = JSON.parse(sBody);
		const corrItem = sParsed.items.find((x) => x.id === idCorr);
		assert.equal(corrItem?.invalidKind, 'corrected');
		// Superseded (outdated history) must NOT block
		assert.equal(isRecentlyRejectedSync(env.db, 'user:master', '主人之前住在海淀区五道口', now), null);

		const journal = new ChatJournal();
		const digester = new ChatDigester({
			db: env.db, clock: env.clock, journal, worker: null,
			getConfig: () => ({ enabled: true }),
			related: () => [],
			callLlm: async () => JSON.stringify({
				memories: [
					{ who: '主人', kind: 'fact', content: '主人最讨厌吃香菜和折耳根', importance: 2 },
					{ who: '主人', kind: 'fact', content: '主人家里养了三只蓝猫很黏人', importance: 2 },
					{ who: '主人', kind: 'fact', content: '主人家里没养三只蓝猫很黏人', importance: 2 }
				],
				outdated: [], self: [], summary: '', people: []
			})
		});
		const r = await digester.run('private:10001', [
			{ self: false, ownerId: 'user:master', who: '主人', text: '我家里没养三只蓝猫' }
		]);
		assert.equal(r.added, 1);
		assert.equal(r.rejectedSkipped, 2);
	} finally {
		env.cleanup();
	}
});

// ── #4 Dream 合并重复（含跨周保护与快照变更校验）+ corrected 仅在有原文时生效 ──
test('#4 Dream guards corrected by transcript, skips cross-week merge and stale snapshots, repoints safe weekly_source', async () => {
	const env = makeEnv('dream-merge');
	try {
		const t0 = env.clock.now();
		const idOld = insertMemory(env.db, null, { ownerId: 'user:master', channel: 'qq-private', kind: 'fact', content: '主人不学吉他了', importance: 2 }, t0 - 5000);
		const idNew = insertMemory(env.db, null, { ownerId: 'user:master', channel: 'qq-private', kind: 'fact', content: '主人的吉他课已经停了', importance: 2 }, t0 - 1000);
		const idWrong = insertMemory(env.db, null, { ownerId: 'user:master', channel: 'qq-private', kind: 'fact', content: '主人养了三只蓝猫', importance: 2 }, t0 - 2000);
		const idCrossA = insertMemory(env.db, null, { ownerId: 'user:master', channel: 'qq-private', kind: 'fact', content: '主人喜欢喝手冲咖啡', importance: 2 }, t0 - 6000);
		const idCrossB = insertMemory(env.db, null, { ownerId: 'user:master', channel: 'qq-private', kind: 'fact', content: '主人平时爱喝手冲咖啡', importance: 2 }, t0 - 3000);
		const idMutatedOld = insertMemory(env.db, null, { ownerId: 'user:master', channel: 'qq-private', kind: 'fact', content: '主人明天去上海出差', importance: 2 }, t0 - 7000);
		const idMutatedKeep = insertMemory(env.db, null, { ownerId: 'user:master', channel: 'qq-private', kind: 'fact', content: '主人明天飞上海出差', importance: 2 }, t0 - 1500);
		const idOwnerChangedOld = insertMemory(env.db, null, { ownerId: 'user:master', channel: 'qq-private', kind: 'fact', content: '主人下周去成都开会', importance: 2 }, t0 - 8000);
		const idOwnerChangedKeep = insertMemory(env.db, null, { ownerId: 'user:master', channel: 'qq-private', kind: 'fact', content: '主人下周飞成都开会', importance: 2 }, t0 - 1400);
		// P2-7 fix: insertMemory expects `private: true` (not `visibility: 'private'`)
		const idVisOld = insertMemory(env.db, null, { ownerId: 'user:master', channel: 'qq-private', kind: 'fact', content: '主人的小秘密记录', private: true, importance: 2 }, t0 - 8500);
		const idVisKeep = insertMemory(env.db, null, { ownerId: 'user:master', channel: 'qq-private', kind: 'fact', content: '主人的小秘密补充', private: false, importance: 2 }, t0 - 1300);
		const idChOld = insertMemory(env.db, null, { ownerId: 'user:master', channel: 'qq-private', kind: 'fact', content: '主人喜欢去海边散步', importance: 2 }, t0 - 9000);
		const idChKeep = insertMemory(env.db, null, { ownerId: 'user:master', channel: 'qq-group', channelId: 'group:888', kind: 'fact', content: '主人很爱去海边散步', importance: 2 }, t0 - 1200);
		assert.equal(env.db.prepare('SELECT visibility FROM memory WHERE id = ?').get(idVisOld).visibility, 'private');

		const idWeekly1 = insertMemory(env.db, null, { ownerId: 'user:master', channel: 'qq-private', kind: 'weekly', content: '第一周周记', importance: 3, sourceSession: 'weekly' }, t0 - 500);
		const idWeekly2 = insertMemory(env.db, null, { ownerId: 'user:master', channel: 'qq-private', kind: 'weekly', content: '第二周周记', importance: 3, sourceSession: 'weekly' }, t0 - 400);
		// Safe single-weekly repoint (idNew has no weekly_source yet, same calendar week)
		env.db.prepare('INSERT INTO weekly_source (summary_id, source_id) VALUES (?, ?)').run(idWeekly1, idOld);
		// Cross-week conflict: idCrossA in weekly1, idCrossB in weekly2 -> must NOT merge
		env.db.prepare('INSERT INTO weekly_source (summary_id, source_id) VALUES (?, ?)').run(idWeekly1, idCrossA);
		env.db.prepare('INSERT INTO weekly_source (summary_id, source_id) VALUES (?, ?)').run(idWeekly2, idCrossB);
		// Cross-channel weekly link: idChOld (qq-private) in weekly1, idChKeep (qq-group) -> must NOT merge
		env.db.prepare('INSERT INTO weekly_source (summary_id, source_id) VALUES (?, ?)').run(idWeekly1, idChOld);

		// Batch 1 (≤3 groups so Dream actually evaluates every single group!): safe repoint, cross-summary, mutated content
		const lifeNoTr = new LifeEngine({
			db: env.db, clock: env.clock,
			callLlm: async () => {
				env.db.prepare('UPDATE memory SET content = ? WHERE id = ?').run('主人取消了去上海出差', idMutatedKeep);
				return JSON.stringify({
					missedPending: [], suggestedRelationStage: null,
					duplicates: [
						[idOld, idNew],
						[idCrossA, idCrossB],
						[idMutatedOld, idMutatedKeep]
					],
					outdated: [],
					corrected: [{ id: idWrong, reason: '无原文妄断' }]
				});
			},
			getConfig: () => ({ proactive: {}, memory: {} }),
			log: () => {}
		});
		await lifeNoTr.runDream('user:master');

		// Safe duplicate merged & weekly_source repointed cleanly
		assert.equal(env.db.prepare('SELECT status FROM memory WHERE id = ?').get(idOld).status, 'outdated');
		assert.equal(env.db.prepare('SELECT status FROM memory WHERE id = ?').get(idWeekly1).status, 'active');
		assert.ok(env.db.prepare('SELECT 1 FROM weekly_source WHERE summary_id = ? AND source_id = ?').get(idWeekly1, idNew));

		// Cross-week pair NOT merged, both weekly_source links intact
		assert.equal(env.db.prepare('SELECT status FROM memory WHERE id = ?').get(idCrossA).status, 'active');
		assert.ok(env.db.prepare('SELECT 1 FROM weekly_source WHERE summary_id = ? AND source_id = ?').get(idWeekly1, idCrossA));
		assert.ok(env.db.prepare('SELECT 1 FROM weekly_source WHERE summary_id = ? AND source_id = ?').get(idWeekly2, idCrossB));
		assert.equal(env.db.prepare('SELECT status FROM memory WHERE id = ?').get(idMutatedOld).status, 'active');
		assert.equal(env.db.prepare('SELECT status FROM memory WHERE id = ?').get(idWrong).status, 'active');

		// Batch 2 (≤3 groups): owner_id mutation, private vs normal visibility mismatch, cross-channel weekly link
		const lifeGuards = new LifeEngine({
			db: env.db, clock: env.clock,
			callLlm: async () => {
				env.db.prepare('UPDATE memory SET owner_id = ? WHERE id = ?').run('user:other', idOwnerChangedKeep);
				return JSON.stringify({
					missedPending: [], suggestedRelationStage: null,
					duplicates: [
						[idOwnerChangedOld, idOwnerChangedKeep],
						[idVisOld, idVisKeep],
						[idChOld, idChKeep]
					],
					outdated: [],
					corrected: []
				});
			},
			getConfig: () => ({ proactive: {}, memory: {} }),
			log: () => {}
		});
		await lifeGuards.runDream('user:master');
		assert.equal(env.db.prepare('SELECT status FROM memory WHERE id = ?').get(idOwnerChangedOld).status, 'active');
		assert.equal(env.db.prepare('SELECT status FROM memory WHERE id = ?').get(idVisOld).status, 'active');
		assert.equal(env.db.prepare('SELECT status FROM memory WHERE id = ?').get(idChOld).status, 'active');

		// P1-4: Cross-calendar-week guard using real WeeklyCompressor
		const DAY = 86_400_000;
		const prevWeekTs = t0 - 10 * DAY;
		const idPrevWeekFact = insertMemory(env.db, null, { ownerId: 'user:master', channel: 'qq-private', kind: 'fact', content: '主人上周买了台咖啡机', importance: 2 }, prevWeekTs);
		const wc = new WeeklyCompressor({
			db: env.db, clock: env.clock, worker: null,
			callLlm: async () => '上周买了台咖啡机，挺开心的。',
			getConfig: () => ({ weeklyAuto: true })
		});
		const wRes1 = await wc.runOne();
		assert.equal(wRes1.ok, true);
		const idCurWeekFact = insertMemory(env.db, null, { ownerId: 'user:master', channel: 'qq-private', kind: 'fact', content: '主人买了一台新咖啡机', importance: 2 }, t0 - 100);
		const lifeCrossWeek = new LifeEngine({
			db: env.db, clock: env.clock,
			callLlm: async () => JSON.stringify({
				missedPending: [], suggestedRelationStage: null,
				duplicates: [[idPrevWeekFact, idCurWeekFact]],
				outdated: [], corrected: []
			}),
			getConfig: () => ({ proactive: {}, memory: {} }),
			log: () => {}
		});
		await lifeCrossWeek.runDream('user:master');
		// Previous-week weekly-linked fact must NOT repoint to current-week fact
		assert.equal(env.db.prepare('SELECT status FROM memory WHERE id = ?').get(idPrevWeekFact).status, 'active');
		assert.equal(env.db.prepare('SELECT 1 FROM weekly_source WHERE source_id = ?').get(idCurWeekFact), undefined);

		// P2-8: LifeEngine start -> stop -> db.close must not throw unhandled database-closed error
		const envTear = makeEnv('life-teardown');
		try {
			const le = new LifeEngine({
				db: envTear.db, clock: envTear.clock, callLlm: async () => '{}',
				getConfig: () => ({ proactive: { enabled: true } }), log: () => {}
			});
			le.start();
			le.stop();
			envTear.db.close();
			await new Promise((r) => setTimeout(r, 20));
		} finally {
			envTear.cleanup();
		}

		// Second run WITH transcriptLines -> corrected now accepted
		const lifeWithTr = new LifeEngine({
			db: env.db, clock: env.clock,
			callLlm: async () => JSON.stringify({
				missedPending: [], suggestedRelationStage: null,
				duplicates: [], outdated: [],
				corrected: [{ id: idWrong, reason: '原文说的是没养猫' }]
			}),
			getConfig: () => ({ proactive: {}, memory: { transcriptReview: true } }),
			log: () => {}
		});
		lifeWithTr.transcriptSample = () => '主人：我家里根本没养猫';
		await lifeWithTr.runDream('user:master');
		const wrongRow = env.db.prepare('SELECT status, invalid_kind FROM memory WHERE id = ?').get(idWrong);
		assert.equal(wrongRow.status, 'outdated');
		assert.equal(wrongRow.invalid_kind, 'corrected');
	} finally {
		env.cleanup();
	}
});

// ── #5 mood-guard 每日 4 次上限、跨午夜防覆写、judge 不记假日志 ──
test('#5 mood-guard caps flips, rejects stale pre-midnight overwrites, and makeMoodJudge respects rejection', async () => {
	const env = makeEnv('mood-guard');
	try {
		const day1 = Date.UTC(2026, 11, 16, 4, 0, 0); // 12:00 UTC+8
		assert.ok(setMood(env.db, 'user:master', { label: '开心', intensity: 1 }, day1));
		assert.ok(setMood(env.db, 'user:master', { label: '开心', intensity: 1 }, day1 + 1000));
		assert.equal(getMood(env.db, 'user:master', day1 + 1000).level, 2);

		const seq = ['委屈', '开心', '生气', '失落'];
		for (let i = 0; i < MOOD_FLIPS_PER_DAY; i++) {
			assert.ok(setMood(env.db, 'user:master', { label: seq[i] }, day1 + 2000 + i * 1000));
		}
		// 5th flip blocked
		assert.equal(setMood(env.db, 'user:master', { label: '开心' }, day1 + 9000), null);

		// makeMoodJudge must return changed=false and emit no mood note when blocked
		const notes = [];
		const fakeClock = { now: () => day1 + 10000 };
		const judge = makeMoodJudge({
			db: env.db, clock: fakeClock,
			callLlm: async () => JSON.stringify({ mood: '开心', intensity: 2, confidence: 0.95, reason: '很开心' }),
			getConfig: () => ({ behavior: { turnMood: { enabled: true, minConfidence: 0.7 } } }),
			personaName: () => '昭玥',
			note: (k, x) => notes.push({ k, x })
		});
		const jr = await judge('user:master', '主人', '今天太好了', 'private:10001');
		assert.equal(jr.changed, false);
		assert.equal(notes.length, 0);

		// Next day allows flip; concurrent flip to same target only commits once
		const day2 = day1 + 86_400_000;
		assert.ok(canFlipToday(getKv(env.db, 'mood.flips.user:master', null), day2).ok);
		const concNotes = [];
		let releaseLlm;
		const llmGate = new Promise((resolve) => { releaseLlm = resolve; });
		const concJudge = makeMoodJudge({
			db: env.db, clock: { now: () => day2 },
			callLlm: async () => {
				await llmGate;
				return JSON.stringify({ mood: '开心', intensity: 1, confidence: 0.95, reason: '并发展示' });
			},
			getConfig: () => ({ behavior: { turnMood: { enabled: true, minConfidence: 0.7 } } }),
			personaName: () => '昭玥',
			note: (k, x) => concNotes.push({ k, x })
		});
		const p1 = concJudge('user:master', '主人', '今天真开心1', 'private:10001');
		const p2 = concJudge('user:master', '主人', '今天真开心2', 'private:10001');
		releaseLlm();
		const [c1, c2] = await Promise.all([p1, p2]);
		assert.equal([c1.changed, c2.changed].filter(Boolean).length, 1);
		assert.equal(concNotes.length, 1);

		// Late pre-midnight call must NOT overwrite today's mood (neither different label nor same-label rewind, even without flip counter)
		assert.equal(setMood(env.db, 'user:master', { label: '委屈' }, day1 + 50000), null);
		assert.equal(setMood(env.db, 'user:master', { label: '开心', reason: '旧原因' }, day1 + 50000), null);
		assert.equal(getKv(env.db, 'mood.flips.user:master', null).day, '2026-12-17');
		// P2-5: Fresh user with first post-midnight mood (no flip counter yet) must reject delayed pre-midnight write
		assert.ok(setMood(env.db, 'user:fresh', { label: '开心', reason: '今日新情绪' }, day2));
		assert.equal(setMood(env.db, 'user:fresh', { label: '委屈', reason: '昨晚延迟' }, day1 + 50000), null);
		assert.equal(setMood(env.db, 'user:fresh', { label: '开心', reason: '昨晚同标签延迟' }, day1 + 50000), null);
		assert.equal(getMood(env.db, 'user:fresh', day2).reason, '今日新情绪');

		// P2-5 Round 4: Pre-midnight ChatDigester completing AFTER post-midnight mood update must NOT overwrite newer mood
		let curVirtualNow = day1 + 50000;
		const advClock = { now: () => curVirtualNow, getRoleDateParts: () => ({ dateStr: '2026-12-16' }) };
		const lateDigester = new ChatDigester({
			db: env.db, clock: advClock, journal: new ChatJournal(), worker: null,
			getConfig: () => ({ enabled: true }),
			related: () => [],
			callLlm: async () => {
				// Simulate midnight passing and a newer post-midnight mood landing while digester LLM is in-flight
				curVirtualNow = day2 + 60_000;
				setMood(env.db, 'user:late', { label: '开心', reason: '午夜后新情绪' }, day2 + 30_000);
				return JSON.stringify({
					memories: [], outdated: [], self: [], summary: '',
					people: [{ who: '主人', mood: '委屈', moodReason: '昨晚过期提取' }]
				});
			}
		});
		await lateDigester.run('private:10001', [{ self: false, ownerId: 'user:late', who: '主人', text: '昨晚有点累' }]);
		assert.equal(getMood(env.db, 'user:late', day2 + 60_000).label, '开心');
		assert.equal(getMood(env.db, 'user:late', day2 + 60_000).reason, '午夜后新情绪');

		// behaviorLines injects guard when daily tone activates moodStyle without an active mood
		const lines = behaviorLines({
			db: env.db, getConfig: () => ({ behavior: { moodAffects: true, outFilter: { enabled: false } } }),
			session: { channel: 'qq-private', channelId: 'private:1' },
			known: [], tone: '慵懒', now: day2, moods: { 犯懒: '简短回两句' }, includeStyleRule: false
		});
		assert.ok(lines.some((l) => l.includes(MOOD_STATE_GUARD)));
	} finally {
		env.cleanup();
	}
});

// ── #7 复读守卫（敷衍语含「嗯嗯嗯」不标 stale、极性反转不折叠、5分钟窗） ──
test('#7 repeat guard keeps polarity pairs intact, ignores multi-char acks like 嗯嗯嗯, and enforces 5-min window', () => {
	const env = makeEnv('repeat-guard');
	try {
		assert.equal(collapseInnerRepeat('来吧，往里挪了地方睡吧。来吧，往里挪了地方睡吧。'), '来吧，往里挪了地方睡吧。');
		// Polarity flip must NOT be collapsed (neither intra-paragraph nor cross-paragraph)!
		assert.equal(collapseInnerRepeat('现在可以直接发报告。现在不可以直接发报告。'), '现在可以直接发报告。现在不可以直接发报告。');
		const crossPol = dedupeParagraphs('现在可以直接发报告。\n\n现在不可以直接发报告。');
		assert.equal(crossPol.folded, 0);
		assert.equal(crossPol.text, '现在可以直接发报告。\n\n现在不可以直接发报告。');
		assert.equal(collapseInnerRepeat('好好'), '好好');
		const dd = dedupeParagraphs('今天晚饭记得早点吃哦。今天晚饭记得早点吃哦。');
		assert.equal(dd.folded, 1);
		assert.equal(dd.text, '今天晚饭记得早点吃哦。');

		const gw = makeGateway(env);
		const row = { channel_id: 'private:10001', title: 'QQ·主人' };
		gw.history.noteSent(row, ['你今天晚上记得早点把那份报告提交上去呀']);

		assert.equal(gw.history.noteInput('private:10001', '嗯'), false);
		assert.equal(gw.history.noteInput('private:10001', '嗯嗯嗯'), false);
		assert.equal(gw.history.noteInput('private:10001', '哈哈哈'), false);
		assert.equal(gw.history.noteInput('private:10001', '知道了'), false);
		assert.equal(gw.history.noteInput('private:10001', '明白'), false);
		assert.equal(gw.history.noteInput('private:10001', '【表情】'), false);
		assert.equal(gw.history.recent('private:10001')[0].stale, undefined);

		assert.equal(gw.history.dropRepeats(row, ['你今天晚上记得早点把那份报告提交上去吧']).length, 0);

		assert.equal(gw.history.noteInput('private:10001', '对了明天早上几点开会来着'), true);
		assert.equal(gw.history.recent('private:10001')[0].stale, true);
		assert.equal(gw.history.dropRepeats(row, ['你今天晚上记得早点把那份报告提交上去呀']).length, 0);

		gw.history.noteInput('private:10001', '刚才说啥来着再说一遍');
		assert.equal(gw.history.dropRepeats(row, ['你今天晚上记得早点把那份报告提交上去呀']).length, 1);

		const now = Date.now();
		const hist = [{ at: now - 240_000, norm: '你今天晚上记得早点把那份报告提交上去呀', stale: false }];
		assert.deepEqual(findRepeatedParagraphs(hist, ['你今天晚上记得早点把那份报告提交上去呀'], { now }), [0]);
		const expiredHist = [{ at: now - 301_000, norm: '你今天晚上记得早点把那份报告提交上去呀', stale: false }];
		assert.deepEqual(findRepeatedParagraphs(expiredHist, ['你今天晚上记得早点把那份报告提交上去呀'], { now }), []);
		// P1-3: Cross-turn factual correction with polarity flip must NOT be suppressed even against stale history
		const polHist = [{ at: now - 5_000, norm: '现在可以直接把那份测试报告发给客户了', raw: '现在可以直接把那份测试报告发给客户了', stale: true }];
		assert.deepEqual(findRepeatedParagraphs(polHist, ['现在不可以直接把那份测试报告发给客户了'], { now }), []);
	} finally {
		env.cleanup();
	}
});

test('#7 P1-2/P2-4 Douyin normal sendReply + inbox settlement & Bilibili partial delivery repeat history', async () => {
	const env = makeEnv('douyin-bili-e2e');
	try {
		const inbox = new DouyinInbox(env.db);
		const sentCalls = [];
		const gw = makeGateway(env, {
			douyin: {
				connected: true,
				inbox,
				send: async (name, parts, convId) => {
					sentCalls.push({ name, parts, convId });
					return {
						ok: true,
						delivered: true,
						parts: parts.map((p, idx) => ({ type: p.type, ok: true, delivered: idx === 0, error: '' }))
					};
				}
			},
			bili: {
				connected: true,
				send: async (_mid, text) => {
					if (text.includes('第二段失败')) throw new Error('bili rate limit');
				}
			},
			getConfig: () => ({
				qq: { enabled: true },
				bili: { enabled: true },
				douyin: { enabled: true, autoReply: true, masterUid: 'douyin:200', replyWindowMinutes: 10 },
				behavior: { outFilter: { enabled: false } }
			})
		});

		// P1-2: onDouyinMessage isolates verified DMs by verified identity (not display name), returns { queued: true }, and supports manual retry without markSeen suppression
		const m1 = { channelId: 'douyin:同名', userId: 'douyin:200', nickname: '同名', peerName: '同名', chatType: 'private', messageId: 'dy-1', text: '用户200的私密消息', convId: '0:1:100:200', timeMs: Date.now() };
		const m2 = { channelId: 'douyin:同名', userId: 'douyin:300', nickname: '同名', peerName: '同名', chatType: 'private', messageId: 'dy-2', text: '用户300的私密消息', convId: '0:1:100:300', timeMs: Date.now() + 100 };
		const gwIso = makeGateway(env, {
			douyin: { connected: true, inbox, send: async () => ({ ok: true, delivered: true, parts: [] }) },
			getConfig: () => ({ qq: { enabled: true }, douyin: { enabled: true, autoReply: true, replyAll: true, batchMs: 5000, replyWindowMinutes: 10 }, behavior: { outFilter: { enabled: false } } })
		});
		const rIso1 = await gwIso.onDouyinMessage(m1);
		const rIso2 = await gwIso.onDouyinMessage(m2);
		assert.equal(rIso1.queued, true);
		assert.equal(rIso2.queued, true);
		// Same display name ("同名") MUST split into 2 separate identity-keyed batches (douyin:200 vs douyin:300)
		assert.equal(gwIso.inbound.batches.size, 2);
		assert.ok(gwIso.inbound.batches.has('douyin:200'));
		assert.ok(gwIso.inbound.batches.has('douyin:300'));
		for (const b of gwIso.inbound.batches.values()) clearTimeout(b.timer);

		// Group message via onDouyinMessage delegates to onDouyinGroupMessage
		const rGrp = await gwIso.onDouyinMessage({ chatType: 'group', channelId: 'douyin-group:测试群', userId: '匿名昵称', text: '群消息', timeMs: Date.now() });
		assert.match(String(rGrp.review), /群成员身份未确认/);

		// Inbox durable retry: failed -> unknown -> resolve('retry') -> onDouyinMessage with inboxId MUST NOT be dropped by markSeen
		inbox.record('cur:dy', 'c1', [{ ...m1, channelId: 'douyin:200' }]);
		gw.enqueue = () => {};
		const row1 = inbox.next();
		assert.equal(inbox.start(row1.id), true);
		const p1Payload = { ...JSON.parse(row1.payload), inboxId: row1.id };
		const res1 = await gw.onDouyinMessage(p1Payload);
		assert.equal(res1.queued, true);
		inbox.settle([row1.id], false, '模拟首轮发送失败');
		assert.equal(env.db.prepare('SELECT status FROM douyin_inbox WHERE id = ?').get(row1.id).status, 'unknown');
		assert.equal(inbox.resolve(row1.id, 'retry'), true);
		const rowRetry = inbox.next();
		assert.equal(rowRetry.id, row1.id);
		assert.equal(inbox.start(rowRetry.id), true);
		const resRetry = await gw.onDouyinMessage({ ...JSON.parse(rowRetry.payload), inboxId: rowRetry.id });
		assert.equal(resRetry.queued, true);

		// Dedicated verified Douyin session goes through sendReply() with peerName and settles inbox
		gw.bound.set('sess-dy-real', { session_id: 'sess-dy-real', channel_id: 'douyin:200', title: '抖音·同名', workspace_path: env.dir });
		const okReal = await gw.sendReply('sess-dy-real', {
			channelId: 'douyin:200',
			peerName: '同名',
			convId: '0:1:100:200',
			text: '第一段发出去确认收到的提醒消息呀\n\n第二段被抖音风控吞掉没送达的消息呀',
			images: [], memories: [], recall: null
		});
		assert.equal(okReal, true);
		assert.equal(sentCalls.length, 1);
		assert.equal(sentCalls[0].name, '同名');
		assert.equal(sentCalls[0].convId, '0:1:100:200');
		inbox.settle([rowRetry.id], okReal, '');
		assert.equal(env.db.prepare('SELECT status FROM douyin_inbox WHERE id = ?').get(rowRetry.id).status, 'done');
		const hist = gw.history.recent('douyin:200') ?? [];
		assert.equal(hist.length, 1);
		assert.ok(hist[0].norm.includes('第一段发出去确认收到的提醒消息'));

		// Old shared QQ session replaying a Douyin turn MUST STILL BE BLOCKED from leaking onto QQ
		gw.bound.set('sess-qq-shared', { session_id: 'sess-qq-shared', channel_id: 'private:10001', title: 'QQ·主人', workspace_path: env.dir });
		const okLeak = await gw.sendReply('sess-qq-shared', {
			channelId: 'douyin:200',
			convId: '0:1:100:200',
			text: '绝不能发到QQ',
			images: [], memories: [], recall: null
		});
		assert.equal(okLeak, false);

		// P2-4 Round 4: Bilibili overlapping reply sees paragraph 1 in recentSent IMMEDIATELY before paragraph 2 finishes/fails
		let releaseSecondPara;
		const secondParaGate = new Promise((r) => { releaseSecondPara = r; });
		let biliSentCount = 0;
		const gwBiliOverlap = makeGateway(env, {
			bili: {
				connected: true,
				send: async (_mid, text) => {
					biliSentCount++;
					if (text.includes('第二段卡住')) {
						await secondParaGate;
						throw new Error('bili rate limit');
					}
				}
			},
			getConfig: () => ({ qq: { enabled: true }, bili: { enabled: true }, behavior: { outFilter: { enabled: false } } })
		});
		const biliRow = { channel_id: 'bili:777', title: 'B站·777', workspace_path: env.dir };
		const pFirst = gwBiliOverlap.sendTurnReply('sess-bili-1', {
			text: '第一段B站私信已经发出去的消息内容呀\n\n第二段卡住最终没发出去的消息内容呀',
			images: [], memories: [], recall: null
		}, biliRow);
		await new Promise((r) => setTimeout(r, 10));
		// While paragraph 2 is still in flight, an overlapping reply with the same paragraph 1 must NOT resend paragraph 1!
		assert.equal(gwBiliOverlap.history.dropRepeats(biliRow, ['第一段B站私信已经发出去的消息内容呀']).length, 0);
		releaseSecondPara();
		assert.equal(await pFirst, false);
		assert.equal(biliSentCount, 2);
	} finally {
		env.cleanup();
	}
});

// ── #8 B站真播留痕（Xvfb、spawn 异步 error 不崩进程、划走/异常中止） ──
test('#8 BiliPlayback handles spawn EACCES safely, resolves xvfb-run, verifies CDP, and aborts on skip/error', async () => {
	const env = makeEnv('bili-pb');
	try {
		const args = playbackBrowserArgs(0, env.dir, { platform: 'linux' });
		assert.ok(args.includes('--remote-debugging-port=0'));
		assert.ok(args.includes('--disable-dev-shm-usage'));
		assert.ok(!args.includes('--enable-automation'));

		const xvfbLaunch = resolveLaunchCommand('/usr/bin/chromium', args, { platform: 'linux', env: {}, xvfbPath: '/usr/bin/xvfb-run' });
		assert.equal(xvfbLaunch.mode, 'xvfb');
		assert.equal(xvfbLaunch.command, '/usr/bin/xvfb-run');

		const headlessLaunch = resolveLaunchCommand('/usr/bin/chromium', args, { platform: 'linux', env: {}, xvfbPath: '' });
		assert.equal(headlessLaunch.mode, 'headless');
		assert.ok(headlessLaunch.args.includes('--headless=new'));

		writeFileSync(join(env.dir, 'DevToolsActivePort'), '41234\n/devtools/browser/abc-123\n');
		const rec = readDevToolsRecord(env.dir);
		assert.equal(recordMatchesEndpoint(rec, { webSocketDebuggerUrl: 'ws://127.0.0.1:41234/devtools/browser/abc-123' }), true);
		assert.equal(recordMatchesEndpoint(rec, { webSocketDebuggerUrl: 'ws://127.0.0.1:41234/devtools/browser/other' }), false);

		// Async spawn error (EACCES) must be caught cleanly without crashing process
		const pbErr = new BiliPlayback({
			getConfig: () => ({ browse: { playback: { enabled: true, customPath: '/usr/bin/chromium' } } }),
			client: { cookieHeader: () => '' },
			homedirOverride: env.dir,
			platform: 'linux',
			env: { DISPLAY: ':0' },
			spawnImpl: () => {
				const fake = new EventEmitter();
				fake.unref = () => {};
				queueMicrotask(() => fake.emit('error', Object.assign(new Error('spawn EACCES'), { code: 'EACCES' })));
				return fake;
			}
		});
		pbErr.resolveBrowser = async () => '/usr/bin/chromium';
		pbErr.cdpReadyTimeoutMs = 1000;
		const resErr = await pbErr.start('BV1xx411c7mD', { duration: 60 }).done;
		assert.equal(resErr.ok, false);
		assert.match(String(resErr.error), /EACCES/);

		let abortedCount = 0;
		let startedCalls = [];
		const fakePlayback = {
			start: (bvid, opts) => {
				startedCalls.push({ bvid, opts });
				return {
					bvid, seconds: 60, rate: opts.rate ?? 2,
					abort: () => { abortedCount++; },
					done: Promise.resolve({ ok: true, bvid, played: 5, seconds: 60, rate: 2, aborted: true })
				};
			}
		};
		const fakeClient = {
			view: async (bvid) => ({ bvid, aid: '1', cid: '2', title: '测试', desc: '', owner: 'UP', tname: '生活', duration: 120 }),
			subtitle: async () => '', hotComments: async () => [], danmaku: async () => []
		};
		const br = new BiliBrowser({
			db: env.db, clock: env.clock, client: fakeClient,
			getConfig: () => ({ enabled: true, browse: { playback: { enabled: true, rate: 1.5, abortOnDislike: true } } }),
			callLlm: async () => '[划走] 不感兴趣',
			persona: () => ({ name: '昭玥', brief: '' }),
			playback: fakePlayback
		});
		await br.watch({ bvid: 'BV1xx411c7mD' }, false, false, false);
		assert.equal(startedCalls.length, 1);
		assert.equal(startedCalls[0].opts.rate, 1.5);
		assert.equal(abortedCount, 1);

		const brErr = new BiliBrowser({
			db: env.db, clock: env.clock, client: fakeClient,
			getConfig: () => ({ enabled: true, browse: { playback: { enabled: true } } }),
			callLlm: async () => 'ok',
			analyze: async () => { throw new Error('deep video boom'); },
			persona: () => ({ name: '昭玥', brief: '' }),
			playback: fakePlayback
		});
		await assert.rejects(() => brErr.watch({ bvid: 'BV1xx411c7mD' }, false, false, false), /deep video boom/);
		assert.equal(abortedCount, 2);

		// Stalled playback starting at a resumed position (t=20) must return ok=false
		const pbStall = new BiliPlayback({
			getConfig: () => ({ browse: { playback: { enabled: true, rate: 2, maxMinutes: 60 } } }),
			client: { cookieHeader: () => '' },
			homedirOverride: env.dir
		});
		pbStall.readyPollMs = 5;
		pbStall.pollMs = 10;
		pbStall.stallTimeoutMs = 35;
		pbStall.ensureBrowser = async () => 'ws://127.0.0.1:41234/devtools/browser/fake';
		pbStall.openCdp = async () => ({
			send: async (method, params) => {
				if (method === 'Target.createTarget') return { targetId: 't-1' };
				if (method === 'Target.attachToTarget') return { sessionId: 's-1' };
				if (method === 'Target.getTargets') return { targetInfos: [] };
				if (method === 'Runtime.evaluate') {
					const expr = String(params?.expression ?? '');
					if (expr.includes('v.playbackRate')) return { result: { value: true } };
					// Stuck at resumed position t=20 out of d=120
					return { result: { value: { t: 20, p: false, d: 120, err: null } } };
				}
				return {};
			},
			close: () => {}
		});
		const resStall = await pbStall.start('BV1xx411c7mD', { duration: 120, rate: 2 }).done;
		assert.equal(resStall.ok, false);
		assert.match(String(resStall.error), /停滞/);

		// Early abort before CDP: if temp CDP shutdown fails, release() falls back to lastChild.kill()
		let killed = 0;
		let resolveEnsure;
		const pbKill = new BiliPlayback({
			getConfig: () => ({ browse: { playback: { enabled: true } } }),
			client: { cookieHeader: () => '' },
			homedirOverride: env.dir
		});
		pbKill.lastChild = { kill: () => { killed++; } };
		pbKill.ensureBrowser = () => new Promise((resolve) => { resolveEnsure = resolve; });
		pbKill.openCdp = async () => { throw new Error('cdp unreachable'); };
		const hKill = pbKill.start('BV1xx411c7mD', { duration: 60 });
		hKill.abort();
		resolveEnsure('ws://127.0.0.1:41234/devtools/browser/fake');
		const resKill = await hKill.done;
		assert.equal(resKill.ok, false);
		assert.equal(resKill.aborted, true);
		assert.equal(killed, 1);

		// P2-2: Frozen at 119.6/120 with pause+error -> fail; unknown duration frozen at 65s -> fail; steady 0.49s/poll -> succeed
		const runCdpPlayback = async ({ duration, evalFn }) => {
			const pb = new BiliPlayback({
				getConfig: () => ({ browse: { playback: { enabled: true, rate: 2, maxMinutes: 60 } } }),
				client: { cookieHeader: () => '' },
				homedirOverride: env.dir
			});
			pb.readyPollMs = 2;
			pb.pollMs = 5;
			pb.stallTimeoutMs = 30;
			pb.ensureBrowser = async () => 'ws://127.0.0.1:41234/devtools/browser/fake';
			pb.openCdp = async () => ({
				send: async (method, params) => {
					if (method === 'Target.createTarget') return { targetId: 't-1' };
					if (method === 'Target.attachToTarget') return { sessionId: 's-1' };
					if (method === 'Target.getTargets') return { targetInfos: [] };
					if (method === 'Runtime.evaluate') {
						const expr = String(params?.expression ?? '');
						if (expr.includes('v.playbackRate')) return { result: { value: true } };
						return { result: { value: evalFn() } };
					}
					return {};
				},
				close: () => {}
			});
			return pb.start('BV1xx411c7mD', { duration, rate: 2 }).done;
		};
		const resEndErr = await runCdpPlayback({ duration: 120, evalFn: () => ({ t: 119.6, p: true, d: 120, err: 'NotAllowedError' }) });
		assert.equal(resEndErr.ok, false);
		// P2-2 Round 4: Jumping 0 -> 119.6 while paused + NotAllowedError must still fail
		let jumpCalls = 0;
		const resJumpErr = await runCdpPlayback({
			duration: 120,
			evalFn: () => ({ t: jumpCalls++ === 0 ? 0 : 119.6, p: true, d: 120, err: 'NotAllowedError' })
		});
		assert.equal(resJumpErr.ok, false);
		const resUnkFrozen = await runCdpPlayback({ duration: 0, evalFn: () => ({ t: 65, p: false, d: Number.NaN, err: null }) });
		assert.equal(resUnkFrozen.ok, false);
		let slowT = 0;
		const resSlow = await runCdpPlayback({ duration: 10, evalFn: () => { slowT += 0.49; return { t: slowT, p: false, d: 10, err: null }; } });
		assert.equal(resSlow.ok, true);

		// P2-3: CDP shutdown error falls back to child.kill(), and late browse.watch() error aborts playback
		let killedOnShutdownErr = 0;
		const pbShutErr = new BiliPlayback({
			getConfig: () => ({ browse: { playback: { enabled: true } } }),
			client: { cookieHeader: () => '' },
			homedirOverride: env.dir
		});
		pbShutErr.lastChild = { kill: () => { killedOnShutdownErr++; } };
		pbShutErr.ensureBrowser = async () => 'ws://127.0.0.1:41234/devtools/browser/fake';
		pbShutErr.openCdp = async () => ({
			send: async () => { throw new Error('Target.getTargets failed'); },
			close: () => {}
		});
		const hShut = pbShutErr.start('BV1xx411c7mD', { duration: 60 });
		hShut.abort();
		await hShut.done;
		assert.equal(killedOnShutdownErr, 1);

		const brLateErr = new BiliBrowser({
			db: env.db, clock: env.clock, client: fakeClient,
			getConfig: () => ({ enabled: true, browse: { playback: { enabled: true } } }),
			callLlm: async () => '挺好看的视频',
			persona: () => ({ name: '昭玥', brief: '' }),
			playback: fakePlayback
		});
		brLateErr.writeMemory = () => { throw new Error('disk full'); };
		await assert.rejects(() => brLateErr.watch({ bvid: 'BV1xx411c7mD' }, false, false, false), /disk full/);
		assert.equal(abortedCount, 3);
	} finally {
		env.cleanup();
	}
});

test('#8 P1-5/P2-1 BiliPane mounts without hook-order violation and preserves concurrent edits across serialized saves', async () => {
	const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
	let view;
	const hookLog = [];
	let activeStore = [];
	const effects = [];
	let cursor = 0;
	const recordHook = (kind) => { hookLog.push(kind); };
	const react = {
		Fragment: Symbol('Fragment'),
		Component: class {},
		createElement: (type, props, ...children) => ({ type, props: { ...(props ?? {}), children: children.flat() } }),
		useState(initial) {
			recordHook('useState');
			const store = activeStore;
			const i = cursor++;
			if (!(i in store)) store[i] = typeof initial === 'function' ? initial() : initial;
			return [store[i], (v) => { store[i] = typeof v === 'function' ? v(store[i]) : v; }];
		},
		useRef(initial) {
			recordHook('useRef');
			const store = activeStore;
			const i = cursor++;
			if (!(i in store)) store[i] = { current: initial };
			return store[i];
		},
		useEffect(fn) {
			recordHook('useEffect');
			effects.push(fn);
		},
		useLayoutEffect() { recordHook('useLayoutEffect'); },
		useCallback(fn) { recordHook('useCallback'); return fn; }
	};
	const apiCalls = [];
	const firstSent = Promise.withResolvers(), release = Promise.withResolvers();
	const stored = { enabled: true, rate: 2, maxMinutes: 60 };
	const fakeFetch = async (url, init) => {
		const body = JSON.parse(init.body);
		apiCalls.push({ url, body });
		if (apiCalls.length === 1) {
			firstSent.resolve();
			await release.promise;
		}
		Object.assign(stored, body.browse.playback);
		return { ok: true, json: async () => ({ ok: true, playback: { ...stored } }) };
	};
	const load = ({ factory }) => factory((name) => (name === 'react' ? react : null)).apply({
		effect: (fn) => fn(),
		slots: {
			inject(name, fn) { if (name === 'settings.section') fn(); },
			register(_, component) { view = component; }
		}
	});
	runInNewContext(source, { window: { __ModuleLoader__: { load } }, fetch: fakeFetch });

	// Render Settings shell, switch to channels -> bili tab to grab the real BiliPane component reference
	const shellStates = [''];
	const renderComp = (comp, props, store) => {
		activeStore = store;
		hookLog.length = 0;
		cursor = 0;
		effects.length = 0;
		const out = comp(props);
		return { out, snap: [...hookLog], updated: store, pendingEffects: [...effects] };
	};
	const walk = (node, list = []) => {
		if (!node || typeof node !== 'object') return list;
		list.push(node);
		for (const c of (node.props?.children ?? [])) walk(c, list);
		return list;
	};
	let sh = renderComp(view, {}, shellStates);
	const grouped = walk(sh.out).find((n) => n.type?.name === 'GroupedTabs');
	grouped.props.onChange('channels');
	sh = renderComp(view, {}, shellStates);
	const tabs = walk(sh.out).find((n) => n.type?.name === 'Tabs');
	tabs.props.onChange('bili');
	sh = renderComp(view, {}, shellStates);
	const biliNode = walk(sh.out).find((n) => n.type?.name === 'BiliPane');
	assert.ok(biliNode, 'BiliPane component located');
	const BiliPane = biliNode.type;

	const data = {
		bili: {
			enabled: true, loggedIn: true, uname: '测试UP', uid: '100',
			browse: { enabled: true, perDay: 3, videosPerSession: 3, playback: { enabled: true, rate: 2, maxMinutes: 60 } }
		}
	};
	const biliStore = [];
	const render = snapshot => renderComp(BiliPane, {
		data: snapshot, refresh: () => { data.bili.browse.playback = { ...stored }; },
		notify: message => assert.fail(message)
	}, biliStore);
	const pending = render(null);
	assert.equal(pending.out, null);
	for (const eff of pending.pendingEffects) eff();
	const loaded = render(data);
	assert.deepEqual(loaded.snap, pending.snap, 'Hook count and order must match identically across renders (no React #310)');
	const find = (view, attr, label) => walk(view.out).find(n => n.props?.[attr] === label);
	const toggle = view => find(view, 'label', '真播留痕');
	const rate = view => find(view, 'aria-label', '播放倍速');
	assert.ok(toggle(loaded) && rate(loaded));

	// Delay the first POST. A second edit must survive the server's first
	// snapshot, without resubmitting a stale copy of the switch or rate.
	const save1 = toggle(loaded).props.onChange(false);
	await firstSent.promise;
	rate(loaded).props.onChange({ target: { value: '3' } });
	const edited = render(data);
	assert.equal(rate(edited).props.value, '3');
	const save2 = rate(edited).props.onBlur();
	assert.equal(apiCalls.length, 1);
	release.resolve();
	await Promise.all([save1, save2]);
	assert.deepEqual(apiCalls.map(c => c.body), [
		{ browse: { playback: { enabled: false } } },
		{ browse: { playback: { rate: 3 } } }
	]);
	assert.deepEqual(stored, { enabled: false, rate: 3, maxMinutes: 60 });
	const disabled = render(data);
	assert.equal(toggle(disabled).props.checked, false);
	await toggle(disabled).props.onChange(true);
	assert.equal(rate(render(data)).props.value, 3);
});

test('#8 POST /channels/bili-config clamps playback rate/maxMinutes and echoes browse + playback', async () => {
	const env = makeEnv('bili-route');
	try {
		let handler = null;
		let cfg = { bili: { enabled: false, browse: { perDay: 3, videosPerSession: 3, playback: { enabled: false, rate: 2, maxMinutes: 60, abortOnDislike: true } } } };
		registerRoutes(
			{
				get: () => null,
				effect: () => {}
			},
			{
				gate: { ready: (h) => { handler = h; } },
				db: env.db,
				clock: env.clock,
				memory: { life: {} },
				getConfig: () => cfg,
				saveConfig: (patch) => { cfg = { ...cfg, ...patch }; },
				log: () => {}
			}
		);
		assert.ok(handler);

		const req = new EventEmitter();
		req.method = 'POST';
		req.url = '/api/plugins/fish-soul/channels/bili-config';
		req.headers = { host: '127.0.0.1:18789', origin: 'http://127.0.0.1:18789' };
		let statusCode = 0;
		let rawBody = '';
		const res = {
			writeHead: (code) => { statusCode = code; },
			end: (chunk) => { rawBody = String(chunk ?? ''); }
		};
		const done = handler(req, res);
		req.emit('data', Buffer.from(JSON.stringify({
			browse: { perDay: 99, videosPerSession: 20, favoritePerDay: 99, playback: { enabled: true, rate: 8, maxMinutes: 999, abortOnDislike: false } },
			post: { perDay: 99 },
			comments: { perHour: 99 }
		})));
		req.emit('end');
		await done;

		assert.equal(statusCode, 200);
		const body = JSON.parse(rawBody);
		assert.equal(body.ok, true);
		assert.equal(body.browse.perDay, 12);
		assert.equal(body.browse.videosPerSession, 6);
		assert.equal(body.browse.favoritePerDay, 30);
		assert.equal(body.post.perDay, 5);
		assert.equal(body.comments.perHour, 30);
		assert.deepEqual(body.playback, { enabled: true, rate: 4, maxMinutes: 180 });
		assert.equal(cfg.bili.browse.playback.abortOnDislike, false);
	} finally {
		env.cleanup();
	}
});
