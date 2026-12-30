import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { BiliBrowser } from '../lib/browse.js';
import { InboundState } from '../lib/inbound-state.js';
import { recallInbound } from '../lib/inbound-batches.js';
import { dispatch } from '../lib/gateway-inbound.js';
import { ChatGateway } from '../lib/gateway.js';
import { BiliClient, BiliChannel } from '../lib/channels/bilibili.js';
import { DouyinChannel } from '../../../addons/douyin/channel.js';
import { openDatabase } from '../lib/db.js';
import { QQ_IMAGE_SLOT } from '../lib/channels/onebot.js';
import { admitQqPrivateImages } from '../lib/qq-inbound-images.js';
import { fetchQqFile } from '../lib/qq-inbound-files.js';
import {
	admitImages, attachmentSegment, dmImages, fetchQqVideo, onBiliMessage, onDouyinMessage,
	relayDmVoice, relayTo, resolveImageFile, sendBili, sendDouyin, videoNotes, voiceRelayTarget
} from '../lib/gateway-media.js';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

function tempHome(t) {
	const root = mkdtempSync(join(tmpdir(), 'gateway-media-'));
	const previous = process.env.DSH_HOME;
	process.env.DSH_HOME = root;
	t.after(() => {
		if (previous === undefined) delete process.env.DSH_HOME;
		else process.env.DSH_HOME = previous;
		rmSync(root, { recursive: true, force: true });
	});
	return root;
}

test('B站互关缓存属于当前账号，切换账号和过期后均需重新核实', async t => {
	t.mock.timers.enable({ apis: ['Date'], now: 1_000 });
	const late = Promise.withResolvers();
	let calls = 0;
	const client = { uid: '1', relation: async () => {
		calls++;
		if (calls === 1) return late.promise;
		if (calls > 2) throw Error('offline');
		return { mutual: true };
	} };
	const channel = new BiliChannel({ client });
	const first = channel.isMutual('8');
	client.uid = '2';
	late.resolve({ mutual: true });
	assert.equal(await first, false);
	assert.equal(channel.cachedMutual('8'), undefined);
	assert.equal(await channel.isMutual('8'), true);
	assert.equal(await channel.isMutual('8'), true);
	assert.equal(calls, 2);
	client.uid = '3';
	assert.equal(channel.cachedMutual('8'), undefined);
	client.uid = '2';
	t.mock.timers.tick(11 * 60_000);
	assert.equal(channel.cachedMutual('8'), undefined);
	assert.equal(await channel.isMutual('8'), false);
});

test('B站互关查询返回前暂停、关回复、断开或撤销互关许可，不按旧判定入队', async () => {
	for (const change of ['none', 'paused', 'autoReply', 'replyMutual', 'stopped', 'disabled', 'account', 'revision', 'ownerOnly']) {
		const lookup = Promise.withResolvers();
		const events = [];
		const cfg = { enabled: true, autoReply: true, replyMutual: true, allowList: [], replyWindowMinutes: 10 };
		let paused = false;
		const gateway = {
			bili: { client: { uid: '1' }, isMutual: () => lookup.promise },
			biliConfig: () => ({ ...cfg }), biliLinks: () => new Map(), isPaused: () => paused,
			history: { markSeen: () => true, noteInput: () => events.push('input') },
			soul: { resolveBiliPerson: () => ({}), memorizeUnanswered: () => events.push('saved') },
			note: kind => events.push(kind), enqueue: () => events.push('queued')
		};
		const request = onBiliMessage(gateway, { userId: '2', channelId: 'bili:2', messageId: 'in', timeMs: Date.now() });
		if (change === 'paused') paused = true;
		if (change === 'autoReply' || change === 'replyMutual') cfg[change] = false;
		if (change === 'stopped') gateway.stopped = true;
		if (change === 'disabled') cfg.enabled = false;
		if (change === 'ownerOnly') cfg.ownerOnly = true;
		if (change === 'revision') gateway.privateBindings = { 'bili:2': { epoch: 2 } };
		if (change === 'account') gateway.bili.client.uid = '3';
		lookup.resolve(true);
		await request;
		if (change === 'none') assert.deepEqual(events, ['input', 'reply', 'queued']);
		else if (['stopped', 'disabled', 'account', 'revision', 'ownerOnly'].includes(change)) assert.deepEqual(events, [], change);
		else assert.deepEqual(events, ['saved', change === 'paused' ? 'paused' : 'memorize'], change);
	}
});

test('抖音私聊按 UID 隔离，群沿用群键，持久收件箱重试不经过内存去重', async t => {
	tempHome(t);
	const db = openDatabase();
	t.after(() => db.close());
	const incoming = [];
	const gateway = {
		db, log() {}, douyin: {}, isPaused: () => false, note() {},
		douyinConfig: () => ({ enabled: true, autoReply: true, replyAll: true, groupReply: true, replyWindowMinutes: 10 }),
		history: { noteInput() {}, markSeen: () => false }, enqueue: msg => incoming.push(msg.channelId)
	};
	const input = { channelId: 'douyin:同名', userId: 'douyin:10', messageId: 'same', timeMs: Date.now() };
	assert.equal((await onDouyinMessage(gateway, input)).review, '重复消息');
	for (const id of ['10', '20']) {
		assert.ok((await onDouyinMessage(gateway, { ...input, userId: 'douyin:' + id, inboxId: id })).queued);
	}
	await onDouyinMessage(gateway, { ...input, chatType: 'group', inboxId: 3, channelId: 'douyin-group:群' });
	assert.match((await onDouyinMessage(gateway, { ...input, userId: '同名' })).review, /身份未确认/);
	assert.deepEqual(incoming, ['douyin:10', 'douyin:20', 'douyin-group:群']);
});

test('图片按原图、引用顺序提交，单图失败保留其余图片，引用图不进表情记忆', async () => {
	const seen = [];
	const gateway = {
		ctx: { attachments: { admitPromptContent: async parts => parts } }, log() {},
		stickers: { remember: (session, img) => seen.push([session, img.from]) },
		fetchQqFile: async () => { throw Error('unreadable'); }
	};
	const message = { messageId: 'm', nickname: '甲', images: [{ fromFile: true, fileId: 'missing' }, { bytes: png }] };
	const quotedImages = ['q1', 'q2', 'q3'].map(quoteId => ({ m: message, quoteId, img: { bytes: png } }));
	const { content } = await admitImages(gateway, '文字', [{ m: message }], 'session', { quotedImages });
	assert.deepEqual(content.map(x => x.name ?? x.text),
		['文字', 'qq-m-2.png', '【下面这些是被引用的那条消息里的图】', 'qq-q1-3.png', 'qq-q2-4.png']);
	assert.deepEqual(seen, [['session', '甲']]);
	gateway.ctx.attachments.admitPromptContent = async () => { throw Error('denied'); };
	assert.deepEqual(await admitImages(gateway, '仅文字', [{ m: message }]), {
		content: [{ type: 'text', text: '仅文字' }], shortAnimation: false
	});
});

test('群转发图保持原位，失败和超额不挤占后文，引用图放在最后，转发图不进表情记忆', async () => {
	const remembered = [], downloads = [];
	const gateway = {
		ctx: { attachments: { admitPromptContent: async parts => parts } }, log() {},
		stickers: { remember: (_, img) => remembered.push(img.summary) },
		fetchQqFile: async (_, { fileId }) => { downloads.push(fileId); throw Error('unreadable'); }
	};
	const direct = { bytes: png, summary: '直发' };
	const forwarded = { bytes: png, forwarded: true, sticker: true, summary: '转发' };
	const m = {
		messageId: 'm', channelId: 'group:8', chatType: 'group',
		images: [direct, { forwarded: true, fromFile: true, fileId: 'missing' }, forwarded,
			forwarded, { forwarded: true, fromFile: true, fileId: 'skipped' }]
	};
	const text = ['直', '一', '二', '三', '四', '完'].join(QQ_IMAGE_SLOT);
	const { content } = await admitImages(gateway, text, [{ m }]);
	assert.deepEqual(content.map(block => block.name ?? block.text),
		['直', 'qq-m-1.png', '一', '【本张未收到】', '二', 'qq-m-3.png', '三', 'qq-m-4.png', '四', '【本张超过本轮看图预算】', '完']);
	assert.deepEqual(remembered, ['直发']);
	assert.deepEqual(downloads, ['missing']);
	m.images = [forwarded];
	const quotedImages = [{ m, img: direct, quoteId: 'q' }];
	const caption = '前' + QQ_IMAGE_SLOT + '后';
	const quoted = await admitImages(gateway, caption, [{ m }], '', { quotedImages });
	assert.deepEqual(quoted.content.map(block => block.name ?? block.text),
		['前', 'qq-m-1.png', '后', '【下面这些是被引用的那条消息里的图】', 'qq-q-2.png']);
	assert.deepEqual(remembered, ['直发']);
	gateway.ctx.attachments.admitPromptContent = async () => { throw Error('denied'); };
	const failed = await admitImages(gateway, caption, [{ m }]);
	assert.equal(failed.content[0].text, '前【本张未收到】后');
});

test('QQ 群和访客私聊不暴露图片映射路径，无映射时正常看图，跨平台不改变', async () => {
	const attachments = {
		imageHostPath: () => '/host/path.png',
		saveImage: async ({ name, data }) => ({ name, bytes: data.length }),
		admitPromptContent: async parts => parts.map(part => part.type === 'image'
			? { type: 'image', attachment: { name: part.name } } : part)
	};
	const fs = { processPathFromHostPath: () => '/readonly/path.png' };
	const gateway = { ctx: { attachments, fs }, masterQq: () => '1', log() {}, stickers: { remember: assert.fail } };
	const m = { channelId: 'group:8', chatType: 'group', userId: '1', messageId: 'test',
		images: [{ bytes: png, forwarded: true }] };
	const group = await admitImages(gateway, '图', [{ m }]);
	assert.match(group.content.at(-1).text, /未提供画面/);
	assert.doesNotMatch(JSON.stringify(group.content), /attachment|path.png/);
	const other = await admitImages(gateway, '图', [{ m: { ...m, channelId: 'bili:5' } }]);
	assert.equal(other.content.at(-1).type, 'image');
	const privateImages = () => admitQqPrivateImages(gateway, [], [{ m }], 's',
		{ quoteLines: [''], quotedImages: [], videoNotes: [] });
	Object.assign(m, { chatType: 'private', channelId: 'private:2', text: '摘要', promptText: '文档' });
	const mismatch = await privateImages();
	assert.match(mismatch.content[0].text, /文档/);
	assert.match(mismatch.content.at(-1).text, /未提供画面/);
	m.userId = '2';
	assert.match((await privateImages()).content.at(-1).text, /未提供画面/);
	fs.processPathFromHostPath = () => undefined;
	assert.equal((await privateImages()).content.at(-1).type, 'image');
});

test('私聊转发图依序内联，超额只在主人私聊保留会话引用，访客不继续下载', async () => {
	const downloads = [];
	const gateway = {
		masterQq: () => '1', stickers: { remember: assert.fail }, log() {},
		attachmentDownload: async url => { downloads.push(url); return png; },
		ctx: { attachments: {
			imageLimits: { maxImagesPerMessage: 1 },
			saveImage: async ({ data, name }) => ({ name, bytes: data.length })
		} }
	};
	const admit = userId => {
		const m = { messageId: 'm', chatType: 'private', userId, channelId: 'private:' + userId,
			images: [1, 2].map(i => ({ url: 'https://fixture.invalid/' + i, forwarded: true, sticker: true })),
			imageText: ['甲', '乙', '尾'].join(QQ_IMAGE_SLOT) };
		return admitQqPrivateImages(gateway, [], [{ m }], 's', { quoteLines: [''], quotedImages: [], videoNotes: [] });
	};
	const guest = await admit('2');
	assert.deepEqual(downloads, ['https://fixture.invalid/1']);
	assert.deepEqual(guest.notice, { failed: 1, retained: 0 });
	assert.deepEqual(guest.content.slice(0, 5).map(block => block.attachment?.name ?? block.text),
		['甲（第1张）', 'qq-m-1.png', '乙（第2张）', '【本张超过本轮看图预算】', '尾']);
	assert.doesNotMatch(JSON.stringify(guest.content), /offloaded|已保存/);
	const owner = await admit('1');
	assert.deepEqual(owner.notice, { failed: 0, retained: 1 });
	assert.equal(owner.content[4].offloaded, true);
	assert.equal(owner.content[4].attachment.name, 'qq-m-2.png');
});

test('异步读取附件时本地图片被替换为越界链接，不把替换文件交给私信', async t => {
	const root = tempHome(t);
	const workspace = join(root, 'work');
	mkdirSync(workspace);
	const file = join(workspace, 'first.png');
	const outside = join(root, 'other.png');
	writeFileSync(file, png);
	writeFileSync(outside, png);
	const attachments = {
		readImage() {
			unlinkSync(file);
			symlinkSync(outside, file);
			return { bytes: png };
		}
	};
	const gateway = { ctx: { attachments }, log() {} };
	const images = await dmImages(gateway, { workspace_path: workspace }, [{ value: 'first.png' }], { images: [{ attachment: 'ref' }] });
	assert.equal(images.length, 1);
	assert.deepEqual(images[0].bytes, png);
	assert.equal(resolveImageFile(gateway, file, workspace), null);
	attachments.readImage = undefined;
	attachments.imageHostPath = () => outside;
	assert.equal((await attachmentSegment(gateway, { attachment: 'host' })).data.file, 'base64://' + png.toString('base64'));
});

test('领取 QQ 视频期间撤销原绑定，停止下载及 NapCat 文件回退', async () => {
	for (const phase of ['claim', 'url', 'fallback', 'bytes']) {
		let bindingId = 1;
		const actions = [];
		const req = { userId: '12', channelId: 'private:12', messageId: '3', videoIndex: 0, target: { sessionId: 's', bindingId } };
		const gateway = {
			masterQq: () => '12', isMasterChannel: () => true, isPaused: () => false,
			videoBinding: () => ({ bindingId }),
			fetchQqFile: (msg, options) => fetchQqFile(gateway, msg, options),
			channel: {
				getMessage() { actions.push('claim'); bindingId++; return {}; },
				call(action) {
					actions.push(action);
					if (phase === 'url' || phase === 'fallback') bindingId++;
					return { url: 'https://fixture.invalid/media' };
				}
			},
			attachmentDownload() { actions.push('bytes'); bindingId++; return Buffer.of(1); }
		};
		const video = phase === 'claim' ? undefined : phase === 'fallback'
			? { file: 'media', size: 1 } : { kind: 'file', fileId: 'media', size: 1 };
		assert.equal(await fetchQqVideo(gateway, req, video, 20), null, phase);
		assert.deepEqual(actions, { claim: ['claim'], url: ['get_private_file_url'], fallback: ['get_file'],
			bytes: ['get_private_file_url', 'bytes'] }[phase]);
	}
});

test('主人撤回 QQ 后，预览、生成和最终 HTTP 提交前都能取消公开留评', async t => {
	for (const phase of ['preview', 'compose', 'http', 'unrelated']) await t.test(phase, async () => {
		const userId = '12345', channelId = 'private:' + userId;
		const text = '帮我去评论区说一句吧 BV1234567890';
		const items = [{ m: { text, directText: text, channel: 'qq', channelId, userId, targetId: userId,
			chatType: 'private', messageId: 'one' } }];
		const batch = { items, channelId, route: { anchor: channelId, current: () => true } };
		const inbound = new InboundState();
		inbound.handoff(batch);
		const cancel = stage => {
			if (stage === phase || (phase === 'unrelated' && stage === 'preview'))
				recallInbound(g, channelId, phase === 'unrelated' ? 'other' : 'one', userId);
		};
		const sent = [];
		const client = Object.assign(Object.create(BiliClient.prototype), {
			auth: { cookies: {} }, hosts: { api: 'https://example.invalid' },
			ensureBuvid: async () => cancel('http'),
			raw: async url => { sent.push(url); return { text: async () => '{"code":0,"data":{"rpid":"1"}}' }; }
		});
		const browser = {
			client, describe: async () => { cancel('preview'); return ['预览']; }, gather: async () => ({ aid: '1' }),
			commentOn: BiliBrowser.prototype.commentOn, commentPrompt: () => '', commentedToday: () => 0,
			callLlm: async () => { cancel('compose'); return '测试评论'; }, commentDayKey: () => 'today',
			db: { prepare: () => ({ run() {} }) }, log() {}
		};
		const g = Object.assign(Object.create(ChatGateway.prototype), {
			ctx: {}, browser, inbound, masterQq: () => userId, isPaused: () => false, videoBinding: () => ({ bindingId: 1 }),
			bound: new Map([['s',{ id: 1, status: 'active', channel_id: channelId }]]),
			ensureSession: async () => ({ id: 's' }), biliConfig: () => ({ enabled: true }),
			applyChatModelFor() {}, typing() {}, judgeTurn() {}, quoteOf: () => ({ line: '', images: [] }),
			admitImages: () => null, log() {}
		});
		await dispatch(g, channelId, items, undefined, batch);
		assert.equal(!!batch.revoked, phase !== 'unrelated');
		assert.equal(sent.length, phase === 'unrelated' ? 1 : 0);
	});
});

test('B站视频介绍等待中同名 QQ 会话已换绑，只返回介绍且不再执行公开评论', async () => {
	const described = Promise.withResolvers();
	const calls = [];
	let bindingId = 1;
	const gateway = {
		ctx: {}, masterQq: () => '12', isPaused: () => false, videoBinding: () => ({ bindingId }),
		biliConfig: () => ({ enabled: true }), browser: {
			describe: () => described.promise,
			gather: async () => { calls.push('gather'); return { aid: '1' }; },
			commentOn: () => calls.push('comment')
		}
	};
	const text = '帮我去评论区说一句吧 BV1234567890';
	const pending = videoNotes(gateway, [{
		m: { text, directText: text, channel: 'qq', chatType: 'private', userId: '12', channelId: 'private:12' }
	}], { sessionId: 's', payloadId: 'p' });
	bindingId++;
	described.resolve(['视频简介']);
	assert.deepEqual(await pending, ['视频简介']);
	assert.deepEqual(calls, []);
});

test('B站转达在通道排队期间撤销、暂停或更换主人，不再进入发送端', async () => {
	for (const phase of ['pause', 'master', 'auth']) {
		const hold = Promise.withResolvers();
		let paused = false, allowed = true;
		const cfg = { enabled: true, masterUid: '5' };
		const sent = [];
		const bili = Object.assign(Object.create(BiliChannel.prototype), {
			running: true, lastSendAt: 0, sendChain: hold.promise,
			client: { loggedIn: true, sendText: () => sent.push('sent') }
		});
		const gateway = { bili, biliConfig: () => ({ ...cfg }), log() {}, note() {}, isPaused: () => paused, soul: {} };
		const pending = relayTo(gateway, 'bili', '只发给原会话', () => allowed);
		if (phase === 'pause') paused = true;
		if (phase === 'master') cfg.masterUid = '6';
		if (phase === 'auth') allowed = false;
		hold.resolve();
		assert.equal((await pending).ok, false);
		assert.deepEqual(sent, []);
	}
});

test('B站先确认文字再投图，记录失败不把已送达段落算作失败', async () => {
	const order = [];
	const gateway = {
		biliConfig: () => ({ enabled: true }), isPaused: () => false, log() {},
		bili: { send: (_id, part) => order.push(part), sendImage: () => order.push('image') }
	};
	const ok = await sendBili(gateway, { channel_id: 'bili:5' }, '一\n\n二\n\n三\n\n四\n\n五\n\n六', [{}], {
		onParagraphSent() { order.push('sent'); throw Error('local journal'); }
	});
	assert.ok(ok);
	assert.deepEqual(order, ['一', 'sent', '二', 'sent', '三', 'sent', '四', 'sent', '五\n六', 'sent', 'image']);
});

function douyinFixture() {
	const sent = [];
	const douyin = Object.assign(Object.create(DouyinChannel.prototype), {
		running: true, sendChain: Promise.resolve(), log() {}, typingDelay: () => 0, selfUids: () => ['1'],
		host: { running: true, loggedIn: true, exclusive: (_label, fn) => fn() },
		driver: { sendText: (_name, text) => { sent.push(text); return { ok: true, verified: true }; } }
	});
	const config = { enabled: true, masterUid: 'douyin:2', masterName: '同名' };
	const gateway = {
		douyin, douyinConfig: () => ({ ...config }), masterDouyinConvId: async () => '0:1:1:2',
		isPaused: () => false, note() {}, log() {}, soul: {}
	};
	return { gateway, douyin, config, sent };
}

test('抖音等候会话窗口时换绑、表情降级前撤权，均阻止后续转达', async () => {
	for (const stage of ['window', 'fallback']) {
		const { gateway, douyin, config, sent } = douyinFixture();
		let allowed = true;
		douyin.host.exclusive = async (_label, run) => {
			if (stage === 'window') config.masterUid = 'douyin:3';
			return run();
		};
		douyin.driver.sendEmoji = () => { sent.push('emoji'); allowed = false; return { ok: false }; };
		const result = await relayTo(gateway, 'douyin', '[笑]', () => allowed);
		assert.equal(result.ok, false);
		assert.equal(result.delivered, false);
		assert.deepEqual(sent, stage === 'window' ? [] : ['emoji']);
	}
});

test('抖音保留已交给平台的分段回执，失效后不再发送下一段', async () => {
	const { gateway, douyin, sent } = douyinFixture();
	const row = { channel_id: 'douyin:2', peerName: '同名' };
	assert.equal((await sendDouyin(gateway, row, '错人', [], '0:1:1:3')).ok, false);
	let active = true;
	douyin.driver.sendText = (_name, text) => {
		sent.push(text);
		active = false;
		return { ok: true, verified: true };
	};
	const result = await sendDouyin(gateway, row, '一\n\n二', [], '0:1:1:2', '', undefined, () => active);
	assert.equal(result.ok, false);
	assert.equal(result.delivered, true);
	assert.equal(result.parts.length, 1);
	assert.equal(result.parts[0].delivered, true);
	assert.deepEqual(sent, ['一']);
});

test('B 站私信语音合成期间 QQ 掉线，尚未投递的语音改文字并保留后文；结果未知不重发', async t => {
	for (const stage of ['offline', 'timeout', 'rejected', 'no-id']) await t.test(stage, async () => {
		const sent = [], journal = [];
		const gw = {
			masterQq: () => '1', qqConfig: () => ({ enabled:true }), isPaused: () => false,
			biliConfig: () => ({ masterUid:'2' }),
			channel: { connected: true, async send() {
				sent.push('send');
				if (stage === 'timeout') throw Error('timeout');
				if (stage === 'rejected') throw Error('retcode:100');
				return 'unknown';
			} },
			voice: { readyFor: () => true, getConfig: () => ({ speak:'sometimes' }),
				async synthesize() {
					if (stage === 'offline') gw.channel.connected = false;
					return Buffer.of(1);
				} },
			voiceRelayTarget: id => voiceRelayTarget(gw, id),
			soul: { journalOut: (...args) => journal.push(args) }, history: { rememberOwn() {} }, note() {}, log() {}
		};
		const result = await relayDmVoice(gw, { channel_id:'bili:2' }, '第一段\n\n[语音] 早安\n\n第三段');
		assert.deepEqual(sent, stage === 'offline' ? [] : ['send']);
		assert.deepEqual(journal, []);
		assert.equal(result, ['offline','rejected'].includes(stage) ? '第一段\n\n早安\n\n第三段' : '第一段\n\n第三段');
	});
});

test('原会话在合成中失权，即使 QQ 目标未变也不转发语音或退回私信文字', async () => {
	const pending = Promise.withResolvers();
	const calls = [];
	let binding = 7;
	const gateway = {
		channel: { send: () => calls.push('send') },
		voice: {
			getConfig: () => ({ speak: 'sometimes' }),
			synthesize: () => { calls.push('synthesize'); return pending.promise; }
		},
		voiceRelayTarget: () => 'private:1'
	};
	const result = relayDmVoice(gateway, { channel_id: 'bili:2' }, '前文\n[语音] 早安', {
		canSend: () => binding === 7
	});
	binding++;
	pending.resolve(Buffer.of(1));
	assert.equal(await result, '');
	assert.deepEqual(calls, ['synthesize']);
});

test('语音合成后再次核对原私聊和实时策略，QQ 已确认时不因日记失败重复发文字', async () => {
	for (const stage of ['pause', 'policy', 'journal']) {
		const sent = [];
		const delivered = [];
		const origin = { channelId: 'bili:2' };
		const voice = { speak: 'sometimes' };
		const gateway = {
			quirks: { delivered: (...args) => delivered.push(args) },
			isPaused: () => false, masterQq: () => '1', qqConfig: () => ({ enabled: true }),
			biliConfig: () => ({ masterUid: '2' }), channel: { connected: true, send: () => sent.push('sent') },
			voice: {
				readyFor: () => true, getConfig: () => voice,
				synthesize() {
					if (stage === 'pause') gateway.isPaused = id => id === 'bili:2';
					if (stage === 'policy') voice.speak = 'mirror';
					return Buffer.of(1);
				}
			},
			voiceRelayTarget: id => voiceRelayTarget(gateway, id),
			soul: { journalOut() { throw Error('local journal'); } }, history: { rememberOwn() {} }, note() {}, log() {}
		};
		assert.equal(await relayDmVoice(gateway, { channel_id: 'bili:2', session_id: 'hub' }, '[语音] 早安', { origin }), '');
		assert.deepEqual(sent, stage === 'journal' ? ['sent'] : []);
		assert.deepEqual(delivered, stage === 'journal' ? [['hub', '早安', origin]] : []);
		if (stage === 'journal') assert.equal(delivered[0][2], origin);
	}
});
