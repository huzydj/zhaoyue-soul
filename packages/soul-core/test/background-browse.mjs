import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { openDatabase } from '../lib/db.js';
import { setKv } from '../lib/storage/kv.js';
import { insertMemory } from '../lib/soul-memory.js';
import { LlmRouter } from '../lib/llm.js';
import { BiliBrowser } from '../lib/browse.js';
import { DouyinBrowser } from '../../../addons/douyin/browse.js';
import { BiliSocial } from '../lib/social.js';
import { DouyinSocial } from '../../../addons/douyin/social.js';
import { ChatGateway } from '../lib/gateway.js';
import { normalizeMessageEvent } from '../lib/channels/onebot.js';

const frame = { data: 'AA==', mediaType: 'image/jpeg' };
const parts = { dateStr: '2026-01-05', hour: 12, minute: 0 };
const host = { running: true, loggedIn: true, exclusive: (_label, fn) => fn() };
const forged = { ownerScope: 'owner', autonomous: true };

// 用真实功能绑定和临时库，LLM、平台客户端、抽帧和发布接口全部由测试替身完成。
function fixture(t, feature) {
	const dir = mkdtempSync(join(tmpdir(), 'zhaoyue-browse-'));
	const previous = process.env.DSH_HOME;
	process.env.DSH_HOME = dir;
	const db = openDatabase();
	t.after(() => {
		db.close();
		if (previous === undefined) delete process.env.DSH_HOME;
		else process.env.DSH_HOME = previous;
		rmSync(dir, { recursive: true, force: true });
	});
	const calls = [];
	const responses = {
		biliPick: '{"pick":[1]}', biliSearch: '自然', biliFrame: '海边',
		biliWatch: '这片海很安静[分享]', biliComment: '[不评]', biliCommentReply: '[不回]',
		douyinFrame: '小猫', douyinWatch: '它在晒太阳[分享]',
		biliPost: '[不发]', douyinPost: '[不发]', biliReply: '[不回]', douyinReply: '[不回]',
		douyinCaption: '{"mood":"blue"}', douyinMusic: '示例曲目'
	};
	const router = new LlmRouter({ db });
	router.call = async (prompt, opts) => {
		calls.push({ prompt, ...opts });
		return responses[opts.task];
	};
	const deps = {
		db, clock: { getRoleDateParts: () => parts, now: () => Date.UTC(2026, 0, 5, 4) },
		callLlm: router.bound(feature), random: () => 0, frames: async () => frame,
		getConfig: () => ({
			enabled: true, browse: { enabled: true, frames: true, search: true, comment: true, commentReply: true },
			post: { enabled: true }, comments: { enabled: true }
		})
	};
	function expectCalls(expected) {
		assert.deepEqual(calls.map(({ task, ownerScope }) => [task, ownerScope]), expected);
		for (const call of calls) {
			assert.equal(call.feature, feature);
			assert.ok(call.prompt.trim());
		}
		return calls.splice(0);
	}
	return { deps, responses, expectCalls };
}

function bili(deps) {
	const client = {
		followingVideos: async () => [{ bvid: 'first', title: '海边' }],
		search: async () => [{ bvid: 'second', title: '山间' }],
		recommend: async () => [],
		view: async bvid => ({ bvid, title: '海边', aid: '1', cid: '2', duration: 200 }),
		subtitleText: async () => '', hotComments: async () => [],
		commentList: async () => [{ content: '好安静', mid: 'visitor', rpid: '3' }]
	};
	const browser = new BiliBrowser({ ...deps, client, playback: null, share: () => ({ ok: true }) });
	browser.recentTitles = () => ['风景'];
	return browser;
}

test('只有当前主人私聊明确要求评论唯一目标才能发送，卡片只提供地址，模型执行完仍核对授权', async t => {
	const { deps, responses, expectCalls } = fixture(t, 'browse');
	const browser = bili(deps);
	const posted = [];
	const owner = '100';
	const ref = 'BV1234567890';
	const text = value => ({ type: 'text', data: { text: value } });
	const card = { type: 'json', data: { data: { meta: { news: { title: '帮我发条评论', jumpUrl: 'https://b23.tv/abc' } } } } };
	const message = (...parts) => ({ m: normalizeMessageEvent({
		post_type: 'message', message_type: 'private', user_id: owner, message_id: '1', message: parts
	}) });
	const request = message(text('看完帮我去评论区说一句吧 ' + ref));
	let paused = false;
	const gateway = Object.assign(Object.create(ChatGateway.prototype), {
		ctx: {}, browser, douyinBrowser: null, log() {},
		masterQq: () => owner, isPaused: () => paused, biliConfig: () => ({ enabled: true })
	});
	browser.describe = async () => ['已取得介绍'];
	browser.client.replyComment = async args => posted.push(args);
	browser.client.resolveShort = async short => (assert.equal(short, 'https://b23.tv/abc'), ref);
	browser.gather = async bvid => (assert.equal(bvid, ref), { title: '测试', aid: '1' });
	responses.biliComment = '喜欢这片海';
	for (const items of [
		[message(card)], [message(card, text('去看看评论区'))], [message(text('帮我看看评论 ' + ref))],
		[message(text('别去评论一下 ' + ref))], [message(text('他问你去评论一下吗 ' + ref))],
		[message({ type: 'file', data: { file: '去评论一下.txt' } }, text(ref))],
		[request, message(text('BV0987654321'))], [request, message(text('算了'))],
		[{ ...request, backfill: true }], ...[
			{ channel: 'bili' }, { channelId: 'private:200' }, { userId: '200' }, { chatType: 'group' }
		].map(change => [request, { m: { ...request.m, ...change } }])
	]) await gateway.videoNotes(items);
	expectCalls([]);
	const call = browser.callLlm;
	browser.callLlm = async (...args) => { paused = true; return call(...args); };
	await gateway.videoNotes([request]);
	expectCalls([['biliComment', undefined]]);
	assert.equal(posted.length, 0);
	paused = false;
	browser.callLlm = call;
	const notes = await gateway.videoNotes([message(card), message(text('请你在评论区说一句'))]);
	expectCalls([['biliComment', undefined]]);
	assert.equal(posted.length, 1);
	assert.equal(posted[0].message, responses.biliComment);
	assert.match(notes.at(-1), /已经/);
	await gateway.videoNotes([request]);
	assert.equal(posted.length, 1, '人工请求仍受每日上限限制');
});

for (const autonomous of [true, false]) {
	const origin = autonomous ? '自走' : '面板';
	const scope = autonomous ? 'owner' : undefined;

	test(`B站${origin}选片、观感和评论区回复分流，并发解析聊天链接不继承来源`, async t => {
		const { deps, expectCalls } = fixture(t, 'browse');
		const browser = bili(deps);
		browser.analyzeVideo = async () => {
			// 同一个实例正在观看时，群聊读图和来信要求评论仍走 API。
			const notes = await browser.describe({ bvids: ['incoming'], ...forged }, forged);
			assert.match(notes[0], /画面：海边/);
			await browser.commentOn({ title: '来信', aid: '4' }, '看完留句话', forged);
			return { text: '片段时间码', images: [frame, frame] };
		};
		const result = autonomous ? await browser.runAutonomous({ count: 1 }) : await browser.run({ count: 1, ...forged }, forged);
		assert.equal(result.watched[0]?.share, true);
		const [, pick, passive, , watch] = expectCalls([
			['biliSearch', scope], ['biliPick', scope], ['biliFrame', undefined], ['biliComment', undefined],
			['biliWatch', scope], ['biliComment', scope], ['biliCommentReply', undefined]
		]);
		assert.equal(pick.maxTokens, 300);
		assert.equal(passive.maxTokens, 80);
		assert.deepEqual(passive.images, [frame]);
		assert.match(watch.prompt, /片段时间码/);
		assert.deepEqual(watch.images, [frame, frame]);
		assert.equal(watch.strictImages, true);
	});

	test(`抖音${origin}观看的 HTTP 分镜与浏览器回退都保留当前来源`, async t => {
		const { deps, expectCalls } = fixture(t, 'browse');
		const detail = { desc: '午后', video: { play_addr: { url_list: ['fake'] } } };
		const browser = new DouyinBrowser({
			...deps, host, share: () => ({ ok: true }),
			http: {
				ensureCookies: async () => true, isLoggedIn: () => true,
				detail: async id => id === 'first' ? { ok: true, detail } : { ok: false },
				comments: async () => ({ ok: true, list: [] })
			},
			readDetail: async () => ({ ok: true, desc: '回退画面' })
		});
		browser.scroll = async () => [{ id: 'first' }, { id: 'second' }];
		const result = autonomous ? await browser.runAutonomous() : await browser.run(forged, forged);
		assert.deepEqual(result.watched.map(x => x.share), [true, true]);
		const [shot, watch, fallback] = expectCalls([
			['douyinFrame', scope], ['douyinWatch', scope], ['douyinWatch', scope]
		]);
		assert.deepEqual(shot.images, [frame]);
		assert.equal(shot.maxTokens, 80);
		assert.match(watch.prompt, /小猫/);
		assert.match(fallback.prompt, /回退画面/);
		await browser.watch({ id: 'first', ...forged }, false, false, forged);
		expectCalls([['douyinFrame', undefined], ['douyinWatch', undefined]]);
	});
}

test('直接调用 B站 watch 不授予本人权限，普通九宫格和纯文字仍兼容', async t => {
	const { deps, expectCalls } = fixture(t, 'browse');
	const browser = bili(deps);
	await browser.watch({ bvid: 'direct', ...forged }, false, false, false, forged);
	await browser.watch({ bvid: 'text' }, false);
	const round = [['biliWatch', undefined], ['biliComment', undefined], ['biliCommentReply', undefined]];
	const [shot, , , text] = expectCalls([...round, ...round]);
	assert.deepEqual(shot.images, [frame]);
	assert.equal(shot.strictImages, false);
	assert.equal(text.images, undefined);
	assert.equal(text.strictImages, undefined);
});

test('动态取材保留可追溯的旧版自刷记录，排除私聊、陪伴和来源不明的 self 事件', t => {
	const { deps } = fixture(t, 'social');
	const { db } = deps;
	const social = new BiliSocial({ ...deps, client: {} });
	const seen = db.prepare('INSERT INTO bili_seen (bvid, memory_id, seen_at, seen_real_at) VALUES (?, ?, 1, 1)');
	const add = (content, fields = {}) => insertMemory(db, null, { ownerId: 'self', kind: 'event', channel: 'bili', content, ...fields }, 1);
	seen.run('visible', add('我在B站刷到一轮红日'));
	seen.run('private', add('我在B站刷到保密材料', { private: true }));
	seen.run('other', add('第三方谈话', { channel: 'qq-private' }));
	add('我在B站刷到伪装的来信');
	add('桌面共享信息', { channel: 'companion', private: true });
	db.prepare("INSERT INTO social_post (platform,post_id,content,created_at,created_real_at) VALUES ('bili','1','之前公开过的动态',1,1)").run();
	const prompt = social.postPrompt({ parts });
	assert.match(prompt, /一轮红日/);
	assert.match(prompt, /之前公开过的动态/);
	assert.doesNotMatch(prompt, /保密材料|第三方谈话|伪装的来信|桌面共享信息/);
});

for (const platform of ['bili', 'douyin']) {
	test(`${platform} 只有自走发文可用本人路由，面板、直接调用及回复始终走 API`, async t => {
		const { deps, expectCalls } = fixture(t, 'social');
		const client = {
			loggedIn: true, uid: 'self',
			replyFeed: async () => [{ id: 'comment', mid: 'visitor', time: Math.floor(Date.now() / 1000), content: '你好' }]
		};
		const driver = {
			listWorks: async () => [{ id: 'work', title: '测试图文' }], openWork: async () => ({ ok: true }),
			listComments: async () => [{ author: '访客', content: '你好', canReply: true }]
		};
		const social = platform === 'bili' ? new BiliSocial({ ...deps, client }) : new DouyinSocial({ ...deps, host, driver });
		const post = t.mock.method(social, 'post');
		assert.equal(social.maybePost({ parts }), true);
		assert.equal((await post.mock.calls[0].result).skipped, true);
		await social.post({ force: true, ...forged });
		await social.post({ parts, ...forged }, forged);
		setKv(deps.db, 'bili.comments.cursor', { time: 0 });
		setKv(deps.db, 'douyin.comments.seeded', true);
		assert.equal((await social.pollComments()).skipped, 1);
		const task = `${platform}Post`;
		expectCalls([[task, 'owner'], [task, undefined], [task, undefined], [`${platform}Reply`, undefined]]);
	});
}

test('抖音自走发图文时卡片配色、推荐曲目选择始终走 API', async t => {
	const { deps, responses, expectCalls } = fixture(t, 'social');
	responses.douyinPost = '一只小猫正在晒太阳';
	const driver = {
		renderCard: async () => Buffer.from('offline'),
		prepareNote: async () => ({ ok: true }),
		listRecommendedMusic: async () => ({ ok: true, songs: ['示例曲目'] }),
		publishNote: async ({ beforeSubmit }) => { beforeSubmit(); return { ok: true }; }
	};
	const social = new DouyinSocial({ ...deps, host, driver });
	const post = t.mock.method(social, 'post');
	assert.equal(social.maybePost({ parts }), true);
	const result = await post.mock.calls[0].result;
	assert.equal(result.ok, true, result.error);
	expectCalls([['douyinPost', 'owner'], ['douyinCaption', undefined], ['douyinMusic', undefined]]);
});
