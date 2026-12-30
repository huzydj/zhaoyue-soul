import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../lib/db.js';
import { VirtualClock } from '../lib/clock.js';
import { normalizeVoiceParagraphs, splitVoiceBlocks, stripVoiceControls, capParagraphs, splitLongParagraphs } from '../lib/behavior.js';
import { voiceScript } from '../lib/voice.js';
import { cleanSocialText } from '../lib/social.js';
import { BiliBrowser } from '../lib/browse.js';
import { ChatGateway } from '../lib/gateway.js';
import { speechText } from '../../../modules/desktop-companion/voice.mjs';

const ROOM_VOICE_DIR = fileURLToPath(new URL('../../../modules/room-station/voice', import.meta.url));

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

test('normalizeVoiceParagraphs promotes line-leading [语音] without touching mid-sentence or code blocks', () => {
	const screenshot = '你是想到，有一天换成玥玥在门口等你了。难怪那句「他每天都会回来的呀」这么疼。顺着你的话想了一下，我心里也酸酸的。\n[语音] 刚才你说被窝暖了，可以抱抱玥玥了，我听着可开心了。现在也还想让你多抱一会儿。';
	const norm = normalizeVoiceParagraphs(screenshot);
	assert.equal(norm.split(/\n{2,}/).length, 2);
	assert.ok(norm.split(/\n{2,}/)[1].startsWith('[语音] '));

	// Single newline AFTER [语音] isolates the voice line from trailing plain text
	const after = normalizeVoiceParagraphs('[语音] 抱抱你，别胡思乱想啦。\n快闭上眼睛睡吧。');
	assert.deepEqual(after.split(/\n{2,}/), ['[语音] 抱抱你，别胡思乱想啦。', '快闭上眼睛睡吧。']);

	// Consecutive single-newline [语音] lines become separate voice paragraphs
	const consec = normalizeVoiceParagraphs('[语音] 第一句。\n[语音] 第二句。');
	assert.deepEqual(consec.split(/\n{2,}/), ['[语音] 第一句。', '[语音] 第二句。']);

	// CRLF normalization
	const crlf = normalizeVoiceParagraphs('前文。\r\n[语音] 语音台词。');
	assert.deepEqual(crlf.split(/\n{2,}/), ['前文。', '[语音] 语音台词。']);

	// Mid-sentence mention of [语音] must NOT be split
	const mention = '刚才那个 [语音] 标签不小心露出来了';
	assert.equal(normalizeVoiceParagraphs(mention), mention);

	// Fenced code block containing [语音] must NOT be altered
	const fenced = '前文\n```\n示例\n[语音] 假装台词\n```\n后文';
	assert.equal(normalizeVoiceParagraphs(fenced), fenced);
});

test('capParagraphs preserves trailing/middle [语音] slot in order and degrades overflow voice tags cleanly', () => {
	const withTrailingVoice = ['第一条', '第二条', '第三条', '第四条', '第五条', '[语音] 抱抱你'];
	const capped1 = capParagraphs(withTrailingVoice, 5);
	assert.equal(capped1.length, 5);
	assert.equal(capped1[4], '[语音] 抱抱你');
	assert.equal(capped1[3], '第四条\n\n第五条');

	const withMidVoice = ['第一条', '第二条', '第三条', '第四条', '[语音] 语音条', '第五条'];
	const capped2 = capParagraphs(withMidVoice, 5);
	assert.deepEqual(capped2, ['第一条', '第二条', '第三条\n\n第四条', '[语音] 语音条', '第五条']);

	const allVoice = ['[语音] 一', '[语音] 二', '[语音] 三', '[语音] 四', '[语音]【语气：轻声】五', '[语音]【语气：带笑】六'];
	const capped3 = capParagraphs(allVoice, 5, {
		degradeVoice: (p) => voiceScript(p.replace(/^\s*\[语音\]\s*/, '')).text
	});
	assert.equal(capped3.length, 5);
	assert.equal(capped3[4], '五\n\n六');
	assert.ok(!capped3[4].includes('[语音]') && !capped3[4].includes('【语气'));
});

test('QQ sendTurnReply splits text before single-newline [语音], sends record segment, and never leaks [语音] on fallback', async () => {
	const env = makeEnv('voice-leak');
	try {
		const sent = [];
		const synthesized = [];
		let synthOk = true;
		const gw = new ChatGateway({
			ctx: { provide: () => {}, effect: () => {}, on: () => () => {}, get: () => null },
			db: env.db,
			clock: env.clock,
			soul: { resolvePerson: () => ({ canonical_id: 'master', display_name: '主人' }), personaName: () => '昭玥' },
			channel: {
				selfId: '99999',
				connected: true,
				send: async (channelId, segs) => {
					sent.push({ channelId, segs });
					return `m-${sent.length}`;
				}
			},
			voice: {
				readyFor: () => true,
				getConfig: () => ({ maxChars: 60, speak: 'sometimes' }),
				lastError: '超时',
				synthesize: async (script) => {
					synthesized.push(script);
					return synthOk ? Buffer.from('ID3fake-mp3') : null;
				}
			},
			getConfig: () => ({
				qq: { enabled: true },
				behavior: { moodAffects: false, outFilter: { enabled: true, maxChars: 2000, split: true, extra: [] } }
			}),
			log: () => {}
		});
		gw.random = () => 0.99; // deterministic splitChat: always split sentences into bubbles
		gw.sleepAbortable = async () => true;

		const row = { channel_id: 'private:10001', title: 'QQ·主人', workspace_path: env.dir };
		const screenshotText = '你是想到，有一天换成玥玥在门口等你了。难怪那句「他每天都会回来的呀」这么疼。顺着你的话想了一下，我心里也酸酸的。\n[语音] 刚才你说被窝暖了，可以抱抱玥玥了，我听着可开心了。现在也还想让你多抱一会儿。';
		const ok = await gw.sendTurnReply('sess-1', { text: screenshotText, images: [], memories: [], recall: null }, row, new AbortController().signal);
		assert.equal(ok, true);
		// Front text got split into multiple bubbles, last bubble is the real record segment
		assert.ok(sent.length >= 3, `expected split text bubbles + record, got ${sent.length}`);
		assert.equal(sent.at(-1).segs[0].type, 'record');
		assert.equal(synthesized.length, 1);
		assert.equal(synthesized[0], '刚才你说被窝暖了，可以抱抱玥玥了，我听着可开心了。现在也还想让你多抱一会儿。');
		// Zero [语音] leaked in any text segment
		for (const item of sent) {
			for (const seg of item.segs) {
				if (seg.type === 'text') assert.ok(!seg.data.text.includes('[语音]'), `leaked [语音] in: ${seg.data.text}`);
			}
		}

		// Directed [语音]【语气：...】 after single newline preserves direction for TTS
		sent.length = 0;
		synthesized.length = 0;
		const directedText = '别难过啦，我一直都在。\n[语音]【语气：声音放轻】过来让我抱一会儿吧。';
		await gw.sendTurnReply('sess-2', { text: directedText, images: [], memories: [], recall: null }, row, new AbortController().signal);
		assert.equal(synthesized[0], '【语气：声音放轻】过来让我抱一会儿吧。');
		assert.equal(sent.at(-1).segs[0].type, 'record');

		// Fallback when TTS fails: [语音] and 【语气：...】 are stripped cleanly
		sent.length = 0;
		synthesized.length = 0;
		synthOk = false;
		await gw.sendTurnReply('sess-3', { text: '早点休息哦。\n[语音]【语气：温柔】晚安啦，梦里见。', images: [], memories: [], recall: null }, row, new AbortController().signal);
		assert.equal(sent.length, 2);
		assert.equal(sent[1].segs[0].type, 'text');
		assert.equal(sent[1].segs[0].data.text, '晚安啦，梦里见。');
	} finally {
		env.cleanup();
	}
});

test('relayDmVoice promotes single-newline [语音] to QQ voice relay and strips it from DM text', async () => {
	const env = makeEnv('dm-voice-leak');
	try {
		const qqSent = [];
		const gw = new ChatGateway({
			ctx: { provide: () => {}, effect: () => {}, on: () => () => {}, get: () => null },
			db: env.db,
			clock: env.clock,
			soul: { resolvePerson: () => ({ canonical_id: 'master', display_name: '主人' }), personaName: () => '昭玥' },
			channel: {
				selfId: '99999',
				connected: true,
				send: async (target, segs) => { qqSent.push({ target, segs }); return 'qq-1'; }
			},
			voice: {
				readyFor: () => true,
				getConfig: () => ({ maxChars: 60, speak: 'sometimes' }),
				synthesize: async () => Buffer.from('ID3fake-mp3')
			},
			getConfig: () => ({ qq: { enabled: true }, masterQqUin: '10001', bili: { masterUid: '888' } }),
			log: () => {}
		});
		const dmText = await gw.relayDmVoice({ channel_id: 'bili:888', title: 'B站·主人' }, '去 QQ 听我跟你说呀\n[语音] 晚安啦主人');
		assert.equal(dmText, '去 QQ 听我跟你说呀');
		assert.equal(qqSent.length, 1);
		assert.equal(qqSent[0].target, 'private:10001');
		assert.ok(gw.history.hasOwn('qq-1', 'private:10001'));
		assert.equal(qqSent[0].segs[0].type, 'record');

		// A4: 8 consecutive [语音] lines in DM relay MUST be capped to <= 5 (never 8 QQ recordings)
		qqSent.length = 0;
		const eightVoices = Array.from({ length: 8 }, (_, i) => `[语音] 第${i + 1}条语音测试`).join('\n');
		const dmCapped = await gw.relayDmVoice({ channel_id: 'bili:888', title: 'B站·主人' }, eightVoices);
		assert.ok(qqSent.length <= 4, `expected <=4 voice recordings after 5-para cap, got ${qqSent.length}`);
		assert.ok(!dmCapped.includes('[语音]'));
		assert.ok(dmCapped.includes('第5条语音测试'));
	} finally {
		env.cleanup();
	}
});

test('A1-A6 & P2: <think> stripping, progress/desktop/room/social sanitization, fenced code, speak policy, and literal mentions', async () => {
	const env = makeEnv('voice-hardening');
	try {
		const sent = [];
		const synthesized = [];
		let speakMode = 'sometimes';
		const gw = new ChatGateway({
			ctx: { provide: () => {}, effect: () => {}, on: () => () => {}, get: () => null },
			db: env.db,
			clock: env.clock,
			soul: { resolvePerson: () => ({ canonical_id: 'master', display_name: '主人' }), personaName: () => '昭玥' },
			channel: {
				selfId: '99999',
				connected: true,
				send: async (channelId, segs) => { sent.push({ channelId, segs }); return `m-${sent.length}`; }
			},
			voice: {
				readyFor: () => true,
				getConfig: () => ({ enabled: true, maxChars: 60, speak: speakMode }),
				synthesize: async (script) => { synthesized.push(script); return Buffer.from('ID3fake-mp3'); }
			},
			getConfig: () => ({
				qq: { enabled: true },
				masterQqUin: '10001',
				bili: { enabled: true, masterUid: '888' },
				behavior: { moodAffects: false, outFilter: { enabled: true, maxChars: 2000, split: true, extra: [] } }
			}),
			log: () => {}
		});
		gw.random = () => 0.99;
		gw.sleepAbortable = async () => true;
		const row = { channel_id: 'private:10001', title: 'QQ·主人', workspace_path: env.dir };
		gw.bound.set('sess-p0', { session_id: 'sess-p0', ...row });

		// A1 (P0): <think> block containing a directed [语音] line MUST be completely stripped before voice parsing
		await gw.sendTurnReply('sess-p0', {
			text: '<think>\n[语音]【语气：轻声】隐藏的草稿。\n</think>\n公开回答。',
			images: [], memories: [], recall: null
		}, row, new AbortController().signal);
		assert.equal(synthesized.length, 0);
		assert.equal(sent.length, 1);
		assert.equal(sent[0].segs[0].type, 'text');
		assert.equal(sent[0].segs[0].data.text, '公开回答');

		// A5: Fenced code example containing [语音] must NOT become a recording even after deAi strips fences
		sent.length = 0;
		synthesized.length = 0;
		await gw.sendTurnReply('sess-p0', {
			text: '用法示例：\n```\n[语音] 假装台词\n```',
			images: [], memories: [], recall: null
		}, row, new AbortController().signal);
		assert.equal(synthesized.length, 0);

		// P2: Mid-sentence literal mention split by splitChat must NOT become a recording
		sent.length = 0;
		synthesized.length = 0;
		await gw.sendTurnReply('sess-p0', {
			text: '请看这句。[语音] 是标记。',
			images: [], memories: [], recall: null
		}, row, new AbortController().signal);
		assert.equal(synthesized.length, 0);

		// P2: Duplicate directed [语音] paragraphs collapse into ONE recording
		sent.length = 0;
		synthesized.length = 0;
		await gw.sendTurnReply('sess-p0', {
			text: '[语音]【语气：轻声】晚安啦，早点睡吧。\n\n[语音]【语气：轻声】晚安啦，早点睡吧。',
			images: [], memories: [], recall: null
		}, row, new AbortController().signal);
		assert.equal(synthesized.length, 1);
		assert.equal(sent.length, 1);

		// P2: Multiline bare [语音]\n【语气：轻声】晚安。 merges cleanly and never leaks 【语气：...】
		sent.length = 0;
		synthesized.length = 0;
		await gw.sendTurnReply('sess-p0', {
			text: '[语音]\n【语气：轻声】晚安啦。',
			images: [], memories: [], recall: null
		}, row, new AbortController().signal);
		assert.equal(synthesized.length, 1);
		assert.equal(synthesized[0], '【语气：轻声】晚安啦。');

		// A6: speak='never' MUST prevent QQ synthesis and degrade cleanly to plain text
		sent.length = 0;
		synthesized.length = 0;
		speakMode = 'never';
		await gw.sendTurnReply('sess-p0', {
			text: '先打字\n[语音]【语气：轻声】这条不该合成录音。',
			images: [], memories: [], recall: null
		}, row, new AbortController().signal);
		assert.equal(synthesized.length, 0);
		assert.ok(sent.every((x) => x.segs[0].type === 'text' && !x.segs[0].data.text.includes('[语音]') && !x.segs[0].data.text.includes('【语气')));

		// A6: speak='mirror' skips synthesis when neither voiceIn nor askedVoice, allows when voiceIn=true
		sent.length = 0;
		synthesized.length = 0;
		speakMode = 'mirror';
		await gw.sendTurnReply('sess-p0', {
			text: '[语音] 没收语音时改打字。',
			voiceIn: false, askedVoice: false,
			images: [], memories: [], recall: null
		}, row, new AbortController().signal);
		assert.equal(synthesized.length, 0);
		await gw.sendTurnReply('sess-p0', {
			text: '[语音] 收到语音才回语音。',
			voiceIn: true, askedVoice: false,
			images: [], memories: [], recall: null
		}, row, new AbortController().signal);
		assert.equal(synthesized.length, 1);

		// A2: QQ progress message strips second-line [语音]【语气：...】
		sent.length = 0;
		const active = Object.assign(gw.replies.open('sess-p0'), { fromUs: true, channelId: 'private:10001' });
		await gw.sendProgressMessage('sess-p0', active, '我去查一下\n[语音]【语气：轻声】稍等哦。');
		gw.replies.finish('sess-p0');
		assert.equal(sent.length, 1);
		assert.equal(sent[0].segs[0].data.text, '我去查一下\n稍等哦。');

		// A3: Desktop speechText & Room Python rpc.py strip multi-line [语音]【语气：...】
		assert.equal(speechText('前文。\n[语音]【语气：带笑】后文。'), '前文。 后文。');
		assert.equal(stripVoiceControls('前文。\n[语音]【语气：带笑】<cot text=轻笑>后文。</cot>'), '前文。\n后文。');
		const pyOut = execFileSync(process.env.ZHAOYUE_PYTHON?.trim() || 'python3', ['-c', `
import sys, json
import os; sys.path.insert(0, ${JSON.stringify(ROOM_VOICE_DIR)})
import rpc
t1, m1 = rpc.spoken_reply('前文。\\n[语音]【语气：轻声带笑】后文。')
t2, m2 = rpc.preview_reply('前文。\\n[语音]【语气：俏皮】后文。')
print(json.dumps([t1, m1, t2, m2], ensure_ascii=False))
`], { encoding: 'utf8' });
		assert.deepEqual(JSON.parse(pyOut.trim()), ['前文。\n后文。', 'playful', '前文。\n后文。', 'playful']);

		// P2: cleanSocialText strips voice controls
		assert.equal(cleanSocialText('[语音]【语气：开心】今天天气真好', 100), '今天天气真好');

		// Round-2 edge cases: nested <think> + hidden markdown image, 4-backtick fence, 3-line <cot>, blank-line direction, short duplicate voice, 72-char first voice cap, DM mirror + 5-part cap, full-width room indent, browse comments
		sent.length = 0;
		synthesized.length = 0;
		speakMode = 'sometimes';
		await gw.sendTurnReply('sess-p0', {
			text: '<think>外层<think>内层</think>[语音]【语气：轻声】隐藏草稿\n![图](a.png)</think>\n真正回答。',
			images: [], memories: [], recall: null
		}, row, new AbortController().signal);
		assert.equal(synthesized.length, 0);
		assert.equal(sent.length, 1);
		assert.equal(sent[0].segs.length, 1);
		assert.equal(sent[0].segs[0].data.text, '真正回答');

		// 4-backtick fence containing triple backticks must stay literal
		sent.length = 0;
		synthesized.length = 0;
		await gw.sendTurnReply('sess-p0', {
			text: '````md\n```\n[语音] 四反引号里的示例\n```\n````',
			images: [], memories: [], recall: null
		}, row, new AbortController().signal);
		assert.equal(synthesized.length, 0);

		// 3-line <cot> and blank-line-separated [语音]\n\n【语气：轻声】
		sent.length = 0;
		synthesized.length = 0;
		await gw.sendTurnReply('sess-p0', {
			text: '[语音]<cot text=轻声>第一行\n第二行\n第三行</cot>',
			images: [], memories: [], recall: null
		}, row, new AbortController().signal);
		assert.equal(synthesized.length, 1);
		assert.equal(sent.length, 1);
		assert.equal(sent[0].segs[0].type, 'record');

		sent.length = 0;
		synthesized.length = 0;
		await gw.sendTurnReply('sess-p0', {
			text: '[语音]\n\n【语气：轻声】晚安啦。',
			images: [], memories: [], recall: null
		}, row, new AbortController().signal);
		assert.equal(synthesized.length, 1);
		assert.equal(synthesized[0], '【语气：轻声】晚安啦。');

		// Identical short 2-char voice paragraphs dedupe to 1 synthesis
		sent.length = 0;
		synthesized.length = 0;
		await gw.sendTurnReply('sess-p0', {
			text: '[语音] 晚安。\n\n[语音] 晚安。',
			images: [], memories: [], recall: null
		}, row, new AbortController().signal);
		assert.equal(synthesized.length, 1);
		assert.equal(sent.length, 1);

		// 72-char first voice paragraph respects outFilter.maxChars=60
		sent.length = 0;
		synthesized.length = 0;
		const gwShort = new ChatGateway({
			ctx: { provide: () => {}, effect: () => {}, on: () => () => {}, get: () => null },
			db: env.db, clock: env.clock,
			soul: { resolvePerson: () => ({ canonical_id: 'master', display_name: '主人' }), personaName: () => '昭玥' },
			channel: { selfId: '99999', connected: true, send: async (channelId, segs) => { sent.push({ channelId, segs }); return `s-${sent.length}`; } },
			voice: { readyFor: () => true, getConfig: () => ({ enabled: true, maxChars: 60, speak: 'sometimes' }), synthesize: async (s) => { synthesized.push(s); return Buffer.from('ID3'); } },
			getConfig: () => ({ qq: { enabled: true }, behavior: { moodAffects: false, outFilter: { enabled: true, maxChars: 60, split: true, extra: [] } } }),
			log: () => {}
		});
		gwShort.sleepAbortable = async () => true;
		await gwShort.sendTurnReply('sess-short', { text: `[语音] ${'啊'.repeat(72)}`, images: [], memories: [], recall: null }, row, new AbortController().signal);
		assert.equal(synthesized.length, 0);
		assert.ok([...sent[0].segs[0].data.text].length <= 60);

		// Douyin 8-voice-line DM caps to <= 5 parts total (does NOT re-split on \n\n), and Bilibili relay enforces mirror policy
		const dySentParts = [];
		const biliRelaySent = [];
		const qqRelaySent = [];
		let relaySpeak = 'mirror';
		const gwDm = new ChatGateway({
			ctx: { provide: () => {}, effect: () => {}, on: () => () => {}, get: () => null },
			db: env.db, clock: env.clock,
			soul: { resolvePerson: () => ({ canonical_id: 'master', display_name: '主人' }), personaName: () => '昭玥' },
			channel: { selfId: '99999', connected: true, send: async (t, s) => { qqRelaySent.push({ t, s }); return 'q1'; } },
			bili: { connected: true, send: async (_m, p) => { biliRelaySent.push(p); } },
			douyin: { connected: true, send: async (_n, parts) => { dySentParts.push(...parts); return { ok: true, delivered: true, parts: parts.map((p) => ({ type: p.type, ok: true, delivered: true })) }; } },
			voice: { readyFor: () => true, getConfig: () => ({ enabled: true, maxChars: 60, speak: relaySpeak }), synthesize: async () => Buffer.from('ID3') },
			getConfig: () => ({ qq: { enabled: true }, masterQqUin: '10001', bili: { enabled: true, masterUid: '888' }, douyin: { enabled: true }, behavior: { moodAffects: false, outFilter: { enabled: true, maxChars: 2000, split: false, extra: [] } } }),
			log: () => {}
		});
		await gwDm.sendTurnReply('sess-bili-mirror', { text: '[语音] 镜像模式不该转达', voiceIn: false, askedVoice: false, images: [] }, { channel_id: 'bili:888', title: 'B站·主人', workspace_path: env.dir });
		assert.equal(qqRelaySent.length, 0);
		assert.equal(biliRelaySent.length, 1);
		assert.equal(biliRelaySent[0], '镜像模式不该转达');

		relaySpeak = 'sometimes';
		const eightLines = Array.from({ length: 8 }, (_, i) => `[语音] 第${i + 1}条测试内容`).join('\n');
		await gwDm.sendTurnReply('sess-dy-cap', { text: eightLines, convId: '0:1:1:2', peerName: '好友', images: [] }, { channel_id: 'douyin:2', title: '抖音·好友', workspace_path: env.dir });
		assert.ok(dySentParts.length <= 5, `expected <=5 Douyin parts, got ${dySentParts.length}`);

		// Room full-width space indentation (\u3000) before [语音] / 【语气：…】
		const pyFw = execFileSync(process.env.ZHAOYUE_PYTHON?.trim() || 'python3', ['-c', `
import sys, json
import os; sys.path.insert(0, ${JSON.stringify(ROOM_VOICE_DIR)})
import rpc
t1, m1 = rpc.spoken_reply('前文。\\n\\u3000[语音]\\u3000【语气：俏皮】后文。')
print(json.dumps([t1, m1], ensure_ascii=False))
`], { encoding: 'utf8' });
		assert.deepEqual(JSON.parse(pyFw.trim()), ['前文。\n后文。', 'playful']);

		// Bilibili browser commentOn & commentReplyOn strip voice controls
		const biliReplies = [];
		const br = new BiliBrowser({
			db: env.db, clock: env.clock,
			client: { uid: '1', commentList: async () => [{ rpid: '10', mid: '2', name: '甲', content: '不错' }], replyComment: async (p) => { biliReplies.push(p.message); return '11'; } },
			getConfig: () => ({ enabled: true, browse: { comment: true, commentReply: true } }),
			callLlm: async (prompt) => prompt.includes('序号|回复内容') ? '1|[语音]【语气：开心】确实不错呀' : '[语音]【语气：温柔】拍得真好',
			persona: () => ({ name: '昭玥', brief: '' }),
			playback: null
		});
		const c1 = await br.commentOn({ bvid: 'BV1xx411c7mD', aid: '1', title: 't' }, '好看');
		const c2 = await br.commentReplyOn({ bvid: 'BV1xx411c7mD', aid: '1', title: 't' });
		assert.equal(c1, '拍得真好');
		assert.equal(c2, '确实不错呀');
		assert.deepEqual(biliReplies, ['拍得真好', '确实不错呀']);
	} finally {
		env.cleanup();
	}
});

test('QQ private uncapped splitting, CJK+English space protection, and scheduled QQ reminder image delivery', async () => {
	// 1. CJK + English space must NOT split a sentence in half before the English word
	const mixed = '我亲你，你拿亲亲买 token，买来的 token 又用来让我亲你，圣诞老人干脆搬了个小板凳坐在咱俩旁边。';
	assert.equal(splitLongParagraphs(mixed).changed, false, '60-100字以内正常中英混排单句不该被强拆');
	const longMixed = '我亲你，你拿亲亲买 token，买来的 token 又用来让我亲你，圣诞老人干脆搬了个小板凳坐在咱俩旁边，一会儿拿着羽毛笔写下你的名字，一会儿又忍不住笑着用橡皮擦掉重新写一遍，写到最后干脆把整本名单都合上不记了。';
	const splitMixed = splitLongParagraphs(longMixed);
	assert.equal(splitMixed.changed, true);
	for (const seg of splitMixed.text.split('\n\n')) {
		assert.ok(!/买$/.test(seg) && !/^token/.test(seg), `must not split on space around English word: ${seg}`);
	}
	// Space-separated unpunctuated text still splits on spaces
	const noPunct = '今天早上起来泡了杯热茶 然后打开电脑看笔记 顺手测了桌宠语音 晚上一起看新番吧';
	assert.equal(splitLongParagraphs(noPunct, { maxLen: 25 }).changed, true);

	// 2. Private QQ sends all 7 paragraphs without 5-bubble cap; group QQ still caps at 5
	const env = makeEnv('qq-split-reminder');
	try {
		const sent = [];
		const gw = new ChatGateway({
			ctx: { provide: () => {}, effect: () => {}, on: () => () => {}, get: () => null },
			db: env.db,
			clock: env.clock,
			soul: { resolvePerson: () => ({ canonical_id: 'master', display_name: '主人' }), personaName: () => '昭玥' },
			channel: { selfId: '99999', connected: true, send: async (channelId, segs) => { sent.push({ channelId, segs }); return `m-${sent.length}`; } },
			voice: null,
			getConfig: () => ({ qq: { enabled: true }, masterQqUin: '10001', behavior: { moodAffects: false, outFilter: { enabled: true, maxChars: 2000, split: true, extra: [] } } }),
			log: () => {}
		});
		gw.sleepAbortable = async () => true;
		const sevenParas = ['第一段。', '第二段。', '第三段。', '第四段。', '第五段。', '第六段。', '第七段。'].join('\n\n');
		await gw.sendTurnReply('sess-priv', { text: sevenParas, images: [], memories: [], recall: null }, { channel_id: 'private:10001', title: 'QQ·主人', workspace_path: env.dir }, new AbortController().signal);
		assert.equal(sent.length, 7, 'QQ private chat should not cap bubbles at 5');
		assert.ok(sent.every((m) => !m.segs[0].data.text.includes('\n\n')), 'private bubbles must not glue blank-line tails');

		sent.length = 0;
		await gw.sendTurnReply('sess-grp', { text: sevenParas, images: [], memories: [], recall: null }, { channel_id: 'group:20002', title: 'QQ群', workspace_path: env.dir }, new AbortController().signal);
		assert.equal(sent.length, 5, 'QQ group chat should keep 5-bubble anti-spam cap');

		// 3. Scheduled 【QQ提醒】 parses markdown local image into real base64 image segment & rejects out-of-workspace path
		mkdirSync(join(env.dir, '_generated'), { recursive: true });
		const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x00]);
		writeFileSync(join(env.dir, '_generated', 'xmas.png'), pngBytes);
		const payload = gw.buildScheduledQqReminder('平安夜快乐！🎄\n![平安夜的昭玥](_generated/xmas.png)', env.dir);
		assert.equal(payload.text, '平安夜快乐！🎄');
		assert.equal(payload.segs.length, 2);
		assert.equal(payload.segs[0].type, 'text');
		assert.equal(payload.segs[0].data.text, '平安夜快乐！🎄');
		assert.equal(payload.segs[1].type, 'image');
		assert.ok(payload.segs[1].data.file.startsWith('base64://'));

		const outside = gw.buildScheduledQqReminder('文字\n![越界](/etc/passwd)', env.dir);
		assert.equal(outside.segs.length, 1);
		assert.equal(outside.segs[0].type, 'text');
	} finally {
		env.cleanup();
	}
});
