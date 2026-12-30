import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import {
	VoiceService,
	buildStepfunParams,
	isStepExpressiveModel,
	isVolcTts,
	isMinimaxTts,
	normalizePronunciationMap,
	qwenTier,
	rewriteStepfunLaughter,
	sanitizeStepInstruction,
	voiceConfig,
	voiceLines,
	voiceScript
} from '../lib/voice.js';
import { DesktopVoice } from '../../../modules/desktop-companion/voice.mjs';
import { importDshPackage } from '../../shared/hostdeps.mjs';
import { handleSettingsRoute } from '../lib/panel/routes/settings.js';
import { apply } from '../lib/index.js';
import { insertChatSession } from '../lib/storage/sessions.js';
import { resolveOrCreatePerson } from '../lib/storage/people.js';

const load = (name) => importDshPackage(name);

function makeDb() {
	const db = new DatabaseSync(':memory:');
	db.exec('CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
	return db;
}

function makeFakeMp3() {
	// Valid ID3 header + minimal frame payload so mediaTypeOfAudio detects audio/mpeg without invoking ffmpeg.
	return Buffer.concat([Buffer.from('ID3\x03\x00\x00\x00\x00\x00\x00', 'latin1'), Buffer.alloc(64, 0xff)]);
}

function makeFakePcm(samples = 4800) {
	return Buffer.alloc(samples * 2, 0x01);
}

test('voice panel recognizes the same Volcengine and MiniMax models and endpoints as the service', () => {
	const source = readFileSync(new URL('../lib/client.models.js', import.meta.url),'utf8');
	let panel;
	runInNewContext(source.replace('return { ModelsPane };','return { ModelsPane, ttsHints };'),{
		window:{__ModuleLoader__:{load({factory}){panel=factory(()=>({}));}}}
	});
	for (const [url,model] of [['','volcano_tts'],['','volc-xyz'],['','volcengine'],['','volc_test'],
		['','doubao'],['','speech-2.8-hd'],['','t2a_demo'],['https://bytedance.invalid',''],
		['https://openspeech.bytedance.com',''],['https://api.minimax.cn/v1','']]) {
		for (const p of ['', 'openai', 'minimax','volcengine']) {
			const hints=panel.ttsHints(url,model,p);
			assert.equal(hints.ttsVolc,isVolcTts(url,model,p));
			assert.equal(hints.ttsMini,isMinimaxTts(url,model,p));
		}
	}
});

test('StepAudio switches transport only once before speech starts, preserving a one-shot iterator', async t => {
	const db=makeDb();
	t.after(()=>db.close());
	const cfg=voiceConfig({enabled:true,ttsProvider:'stepfun',ttsApiKey:'synthetic',ttsVoice:'sample',
		ttsModel:'stepaudio-3-tts',stepExpressive:true,ttsSpeed:1.2,ttsPerDay:20});
	let mode='reset', openings=0;
	const calls=[], logs=[];
	class Socket extends EventEmitter {
		constructor(){
			super();
			openings++;
			queueMicrotask(()=>{
				if (mode==='reset') return this.emit('error',Object.assign(new Error('private-sentinel'),{code:'ECONNRESET'}));
				if (mode==='dual' || mode==='mixed' || mode==='empty') {
					const errors=mode==='empty' ? [] : [{code:'ENETUNREACH'},{code:mode==='mixed' ? 'AUTH' : 'ETIMEDOUT'}];
					const failure=new AggregateError(errors,'private-sentinel');
					if (mode==='mixed') failure.code='ENETUNREACH';
					return this.emit('error',failure);
				}
				if (mode==='early-close') return this.emit('close',1006);
				if (mode==='conflict') return this.emit('message',JSON.stringify({type:'error',
					data:{type:'authentication_error',code:'server_error',status:503}}));
				if (mode==='unknown') return this.emit('message',JSON.stringify({type:'error',
					data:{type:'private-sentinel',status:503}}));
				if (typeof mode==='number') return this.emit('unexpected-response',{}, {statusCode:mode,resume(){}});
				if (mode==='partial') this.emit('message',JSON.stringify({type:'tts.response.audio.delta',data:{audio:'AQE='}}));
				if (mode==='consumed') this.emit('message',JSON.stringify({type:'tts.response.created',data:{session_id:'s'}}));
				if (mode==='abort') controller.abort();
				this.emit('close',1006);
			});
		}
		send(){}
		close(){}
		terminate(){}
	}
	const controller=new AbortController();
	const voice=new VoiceService({db,getConfig:()=>cfg,wsImpl:Socket,log:(_,msg)=>logs.push(msg),
		fetchImpl:async(_url,init)=>{
			const body=JSON.parse(init.body);
			calls.push(body.input);
			assert.equal(body.speed,1.2);
			if(mode!=='early-close')return new Response(makeFakeMp3());
			const wave=Buffer.alloc(48);
			wave.write('RIFF');wave.writeUInt32LE(40,4);wave.write('WAVEfmt ',8);wave.writeUInt32LE(16,16);
			wave.writeUInt16LE(1,20);wave.writeUInt16LE(1,22);wave.writeUInt32LE(24000,24);
			wave.writeUInt16LE(16,34);wave.write('data',36);wave.writeUInt32LE(4,40);
			return new Response(wave);
		}});
	assert.ok(await voice.synthesize('你好',{expressive:true}));
	assert.deepEqual(calls,['你好']);
	mode='early-close';
	let reads=0, audio=0;
	async function* once(){reads++; yield {text:'第一句。'};yield {text:'第二句。'};}
	const opts={config:cfg,onAudio:async b=>{audio+=b.length},onComplete:async()=>'ok'};
	assert.equal(await voice.streamStepfun(once(),opts),'ok');
	assert.deepEqual(calls,['你好','第一句。','第二句。']);
	assert.equal(reads,1);
	assert.equal(audio,8);
	assert.equal(openings,2);
	mode=503;
	assert.ok(await voice.synthesize('服务暂不可用'));
	mode='dual';
	assert.ok(await voice.synthesize('双栈临时失败'));
	for (mode of [401,403,429,'conflict','unknown','partial','mixed','empty']) assert.equal(await voice.synthesize('不重试'),null);
	mode='consumed';
	await assert.rejects(voice.streamStepfun(once(),opts));
	mode='abort';
	assert.equal(await voice.synthesize('取消',{signal:controller.signal}),null);
	assert.equal(calls.length,5);
	assert.equal(voice.quotaLeft('tts'),16);
	assert.equal(voice.pending.tts,0);
	assert.doesNotMatch(logs.join('\n'),/private-sentinel/);
});

test('voiceConfig parses StepAudio expressive fields with finite floats and strict sanitization', () => {
	const def = voiceConfig({ enabled: true, ttsProvider: 'stepfun', ttsModel: 'stepaudio-3-tts' });
	assert.equal(def.stepExpressive, false);
	assert.equal(def.ttsSpeed, 1.0);
	assert.equal(def.ttsVolume, 1.0);
	assert.equal(def.stepBaseInstruction, '');
	assert.deepEqual(def.pronunciationMap, []);

	const custom = voiceConfig({
		enabled: true,
		ttsProvider: 'stepfun',
		ttsModel: 'stepaudio-3-tts',
		stepExpressive: true,
		ttsSpeed: '1.15',
		ttsVolume: 0.85,
		stepBaseInstruction: '  轻声温柔\n不要\t太急\x00  ',
		pronunciationMap: ['昭玥/zhao1 yue4', '昭玥/zhao1 yue4', '无效项没有斜杠', '重/chong2']
	});
	assert.equal(custom.stepExpressive, true);
	assert.equal(custom.ttsSpeed, 1.15);
	assert.equal(custom.ttsVolume, 0.85);
	assert.equal(custom.stepBaseInstruction, '轻声温柔 不要 太急');
	assert.deepEqual(custom.pronunciationMap, ['昭玥/zhao1 yue4', '重/chong2']);

	// Empty string / whitespace / array / null / boolean must fall back to 1.0 instead of clamping 0 to min.
	for (const bogus of ['', '   ', [], null, true, false]) {
		const bad = voiceConfig({ ttsSpeed: bogus, ttsVolume: bogus, stepExpressive: 'true' });
		assert.equal(bad.stepExpressive, false);
		assert.equal(bad.ttsSpeed, 1.0);
		assert.equal(bad.ttsVolume, 1.0);
	}

	// Out-of-range floats clamp cleanly without Math.floor truncation.
	const clamped = voiceConfig({ ttsSpeed: 0.2, ttsVolume: 9.9 });
	assert.equal(clamped.ttsSpeed, 0.5);
	assert.equal(clamped.ttsVolume, 2.0);

	// Multiline string pronunciation map & entry limit.
	assert.deepEqual(normalizePronunciationMap('重/chong2\n\n行/xing2\nbad\n'), ['重/chong2', '行/xing2']);
	assert.equal(sanitizeStepInstruction('a'.repeat(300), 200).length, 200);
});

test('voiceScript parses combined 【语气】 and <cot> spans while preserving Volcengine/Qwen compatibility', () => {
	const combined = voiceScript('【语气：轻声温柔，带点困意】<cot text=轻笑>笨蛋，</cot>早点睡。<cot text="叹气">好啦好啦。</cot>');
	assert.equal(combined.text, '笨蛋，早点睡。好啦好啦。');
	assert.equal(combined.instruction, '轻声温柔，带点困意');
	assert.deepEqual(combined.spans, [
		{ cue: '轻笑', text: '笨蛋，' },
		{ cue: '', text: '早点睡。' },
		{ cue: '叹气', text: '好啦好啦。' }
	]);

	// Max 3 inline cues: 4th cue downgrades to plain dialogue without dropping spoken text.
	const four = voiceScript('<cot text=轻笑>一</cot><cot text=叹气>二</cot><cot text=轻声>三</cot><cot text=撒娇>四</cot>');
	assert.equal(four.text, '一二三四');
	assert.deepEqual(four.spans, [
		{ cue: '轻笑', text: '一' },
		{ cue: '叹气', text: '二' },
		{ cue: '轻声', text: '三' },
		{ cue: '', text: '四' }
	]);

	// Invalid cue with parentheses or >16 chars downgrades to plain text.
	const badCue = voiceScript('<cot text=轻笑(大声)>哈哈</cot><cot text=这是一段超过十六个字的超长情绪提示词呀>嗯</cot>');
	assert.equal(badCue.text, '哈哈嗯');
	assert.equal(badCue.spans, null);

	// Nested, unclosed, or malformed quoted/extra-attribute <cot> downgrades spans to null and strips tags from plain text.
	const nested = voiceScript('<cot text=轻笑>外层<cot text=叹气>内层</cot></cot>');
	assert.equal(nested.text, '外层内层');
	assert.equal(nested.spans, null);
	const unclosed = voiceScript('<cot text=轻笑>还没闭合的台词');
	assert.equal(unclosed.text, '还没闭合的台词');
	assert.equal(unclosed.spans, null);
	for (const broken of ['<cot text="轻笑>你好</cot>', '<cot text="">你好</cot>', '<cot text=轻笑 foo=bar>你好</cot>']) {
		const r = voiceScript(broken);
		assert.equal(r.text, '你好');
		assert.equal(r.spans, null);
	}

	// Volcengine backwards compatibility.
	const volcCot = voiceScript('<cot text=故作镇定>前半句，</cot><cot text=轻声带笑>后半句。</cot>');
	assert.deepEqual(volcCot.additions, { use_tag_parser: true });
	assert.equal(volcCot.wire, '<cot text=故作镇定>前半句，</cot><cot text=轻声带笑>后半句。</cot>');
	const volcWhole = voiceScript('【语气：声音放轻】晚安。');
	assert.deepEqual(volcWhole.additions, { context_texts: ['声音放轻'] });

	// Qwen tier compatibility.
	const qwenCfg = voiceConfig({ ttsProvider: 'qwentts' });
	assert.equal(qwenTier(qwenCfg, voiceScript('【语气：俏皮】哼哼')).voice, 'playful');
	assert.equal(qwenTier(qwenCfg, voiceScript('【语气：俏皮】<cot text=轻笑>哼哼</cot>')).voice, 'playful');
});

test('buildStepfunParams strips plain ASCII/full-width brackets, gates by channel & model, and enforces caps', () => {
	const cfg3 = voiceConfig({
		enabled: true,
		ttsProvider: 'stepfun',
		ttsModel: 'stepaudio-3-tts',
		ttsVoice: 'voice-tone-test',
		stepExpressive: true,
		ttsSpeed: 1.05,
		ttsVolume: 0.9,
		stepBaseInstruction: '语气温柔自然',
		pronunciationMap: ['重/chong2']
	});

	// Plain brackets (both ASCII and full-width) must be stripped so StepAudio-3 does not swallow inner words.
	const plain = buildStepfunParams(cfg3, '我今天买了（两杯）热奶茶和(一块)蛋糕。', null, { expressive: true });
	assert.equal(plain.input, '我今天买了两杯热奶茶和一块蛋糕。');
	assert.equal(buildStepfunParams(cfg3, '()（）', null, { expressive: true }).input, '');
	const wsSpan = voiceScript('<cot text=轻笑>（ ）</cot>');
	assert.equal(buildStepfunParams(cfg3, wsSpan.text, wsSpan, { expressive: true }).input, '');
	assert.equal(plain.instruction, '语气温柔自然');
	assert.equal(plain.speed, 1.05);
	assert.equal(plain.volume, 0.9);
	assert.deepEqual(plain.pronunciationMap, ['重/chong2']);
	assert.equal(plain.hasOptionalParams, true);

	// Expressive QQ script inserts trusted (cue) while stripping ordinary brackets inside spans.
	const parsed = voiceScript('【语气：带点困意】<cot text=轻笑>笨蛋，</cot>买了（两杯）奶茶。<cot text=轻声>晚安。</cot>');
	const qqParams = buildStepfunParams(cfg3, parsed.text, parsed, { expressive: true });
	assert.equal(qqParams.input, '(轻笑)笨蛋，买了两杯奶茶。(轻声)晚安。');
	assert.equal(qqParams.instruction, '语气温柔自然；带点困意');

	// Non-QQ channel (expressive: false, e.g. room/desktop) ignores 【语气】, <cot>, and stepBaseInstruction.
	const roomParams = buildStepfunParams(cfg3, parsed.text, parsed, { expressive: false });
	assert.equal(roomParams.input, '笨蛋，买了两杯奶茶。晚安。');
	assert.equal(roomParams.instruction, '');
	assert.equal(roomParams.speed, 1.05);
	assert.deepEqual(roomParams.pronunciationMap, ['重/chong2']);

	// Older step-tts-mini is not an expressive model.
	const miniCfg = voiceConfig({ ...cfg3, ttsModel: 'step-tts-mini' });
	assert.equal(isStepExpressiveModel(miniCfg.ttsBaseURL, miniCfg.ttsModel, miniCfg.ttsProvider), false);
	const miniParams = buildStepfunParams(miniCfg, parsed.text, parsed, { expressive: true });
	assert.equal(miniParams.input, '笨蛋，买了两杯奶茶。晚安。');
	assert.equal(miniParams.instruction, '');
	assert.deepEqual(miniParams.pronunciationMap, []);

	// Instruction char caps: 200 on stepaudio-2.5-tts, 500 on stepaudio-3-tts.
	const longBase = '温'.repeat(180);
	const longTurn = '柔'.repeat(100);
	const cfg25 = voiceConfig({ ...cfg3, ttsModel: 'stepaudio-2.5-tts', stepBaseInstruction: longBase });
	const p25 = buildStepfunParams(cfg25, '你好', voiceScript(`【语气：${longTurn}】你好`), { expressive: true });
	assert.equal([...p25.instruction].length, 200);
	const cfg3Long = voiceConfig({ ...cfg3, stepBaseInstruction: longBase });
	const p3 = buildStepfunParams(cfg3Long, '你好', voiceScript(`【语气：${longTurn}】你好`), { expressive: true });
	assert.equal([...p3.instruction].length, 281); // 180 + '；' + 100
});

test('StepFun WS sends expressive params and retries once with baseline on 400 param error before audio', async () => {
	const db = makeDb();
	const cfg = voiceConfig({
		enabled: true,
		ttsProvider: 'stepfun',
		ttsApiKey: 'sk-test',
		ttsModel: 'stepaudio-3-tts',
		ttsVoice: 'voice-tone-test',
		ttsPerDay: 10,
		stepExpressive: true,
		ttsSpeed: 1.1,
		ttsVolume: 0.95,
		stepBaseInstruction: '温柔',
		pronunciationMap: ['重/chong2']
	});

	const createPayloads = [];
	const deltaTexts = [];
	let mode = 'succeed';
	let wsOpens = 0;

	class MockWs extends EventEmitter {
		constructor() {
			super();
			wsOpens++;
			const attempt = wsOpens;
			queueMicrotask(() => {
				this.emit('message', JSON.stringify({ type: 'tts.connection.done', data: { session_id: `sid-${attempt}` } }));
			});
		}
		send(raw) {
			const msg = JSON.parse(raw);
			if (msg.type === 'tts.create') {
				createPayloads.push(msg.data);
				if (mode === 'fail400Once' && createPayloads.length === 1) {
					queueMicrotask(() => this.emit('message', JSON.stringify({
						type: 'tts.response.error',
						data: { code: '400', message: 'instruction is not supported for this model' }
					})));
					return;
				}
				if (mode === 'fail401WithParamHint') {
					queueMicrotask(() => this.emit('message', JSON.stringify({
						type: 'tts.response.error',
						data: { code: '401', message: 'invalid param secret_instruction_leak' }
					})));
					return;
				}
				if (mode === 'fail400MixedAuth') {
					queueMicrotask(() => this.emit('message', JSON.stringify({
						type: 'tts.response.error',
						data: { status: 400, type: 'invalid_request_error', code: 'authentication_error', message: 'instruction not supported' }
					})));
					return;
				}
				if (mode === 'fail400NonParam') {
					queueMicrotask(() => this.emit('message', JSON.stringify({
						type: 'tts.response.error',
						data: { code: '400', type: 'authentication_error', message: 'secret_pronunciation_leak account region not supported' }
					})));
					return;
				}
				if (mode === 'fail400StatusSymbolicOnce' && createPayloads.length === 1) {
					queueMicrotask(() => this.emit('message', JSON.stringify({
						type: 'tts.response.error',
						data: { status: 400, code: 'invalid_param', message: 'secret_sym_leak' }
					})));
					return;
				}
				if (mode === 'dupCreated') {
					queueMicrotask(() => {
						this.emit('message', JSON.stringify({ type: 'tts.response.created', data: { session_id: msg.data.session_id } }));
						this.emit('message', JSON.stringify({ type: 'tts.response.created', data: { session_id: msg.data.session_id } }));
					});
					return;
				}
				if (mode === 'abortMidAttempt') {
					return;
				}
				queueMicrotask(() => this.emit('message', JSON.stringify({ type: 'tts.response.created', data: { session_id: msg.data.session_id } })));
			} else if (msg.type === 'tts.text.delta') {
				deltaTexts.push(msg.data.text);
			} else if (msg.type === 'tts.text.done') {
				queueMicrotask(() => {
					this.emit('message', JSON.stringify({
						type: 'tts.response.audio.delta',
						data: { audio: makeFakePcm().toString('base64') }
					}));
					if (mode === 'fail400AfterAudio') {
						this.emit('message', JSON.stringify({
							type: 'tts.response.error',
							data: { code: '400', type: 'request_params_invalid', message: 'instruction is not supported' }
						}));
						return;
					}
					this.emit('message', JSON.stringify({ type: 'tts.response.audio.done', data: { audio: makeFakePcm().toString('base64') } }));
				});
			}
		}
		close() {}
		terminate() {}
	}

	const logs = [];
	const voice = new VoiceService({ db, getConfig: () => cfg, wsImpl: MockWs, log: (_lvl, m) => logs.push(m) });

	// 0. Bracket-only input (plain or inside <cot> with spaces) skips synthesis without opening WS or charging quota
	assert.equal(await voice.synthesize('()（）', { expressive: true }), null);
	assert.equal(await voice.synthesize('<cot text=轻笑>（ ）</cot>', { expressive: true }), null);
	assert.equal(createPayloads.length, 0);
	assert.equal(voice.quotaLeft('tts'), 10);

	// 1. Happy path with expressive params
	const mp3 = await voice.synthesize('【语气：带笑】<cot text=轻笑>笨蛋，</cot>晚安。', { expressive: true });
	assert.ok(mp3 && mp3.length > 0);
	assert.equal(createPayloads.length, 1);
	assert.equal(createPayloads[0].instruction, '温柔；带笑');
	assert.equal(createPayloads[0].speed_ratio, 1.1);
	assert.equal(createPayloads[0].volume_ratio, 0.95);
	assert.deepEqual(createPayloads[0].pronunciation_map, { tone: ['重/chong2'] });
	assert.equal(deltaTexts[0], '(轻笑)笨蛋，晚安。');
	assert.equal(voice.quotaLeft('tts'), 9);

	// 2. 400 optional-param error -> single fallback retry with baseline params, single quota deduction
	createPayloads.length = 0;
	deltaTexts.length = 0;
	mode = 'fail400Once';
	const retried = await voice.synthesize('【语气：带笑】<cot text=轻笑>早安。</cot>', { expressive: true });
	assert.ok(retried && retried.length > 0);
	assert.equal(createPayloads.length, 2);
	assert.equal(createPayloads[0].instruction, '温柔；带笑');
	assert.equal(createPayloads[1].instruction, undefined);
	assert.equal(createPayloads[1].pronunciation_map, undefined);
	assert.equal(createPayloads[1].speed_ratio, 1.0);
	assert.equal(createPayloads[1].volume_ratio, 1.0);
	assert.equal(deltaTexts[0], '早安。');
	assert.equal(voice.quotaLeft('tts'), 8);

	// 3. 401 with 'invalid param' text -> NO retry, and raw provider secret never leaks into lastError or logs
	createPayloads.length = 0;
	logs.length = 0;
	mode = 'fail401WithParamHint';
	assert.equal(await voice.synthesize('你好', { expressive: true }), null);
	assert.equal(createPayloads.length, 1);
	assert.doesNotMatch(voice.lastError + logs.join('\n'), /secret_instruction_leak/);
	assert.equal(voice.quotaLeft('tts'), 8);

	// 3b. 400 authentication_error with 'not supported' -> NO retry, raw secret never leaks
	createPayloads.length = 0;
	logs.length = 0;
	mode = 'fail400NonParam';
	assert.equal(await voice.synthesize('你好', { expressive: true }), null);
	assert.equal(createPayloads.length, 1);
	assert.doesNotMatch(voice.lastError + logs.join('\n'), /secret_pronunciation_leak/);
	assert.equal(voice.quotaLeft('tts'), 8);

	// 3b1. 400 with BOTH invalid_request_error (type) and authentication_error (code) -> NO retry
	createPayloads.length = 0;
	mode = 'fail400MixedAuth';
	assert.equal(await voice.synthesize('你好', { expressive: true }), null);
	assert.equal(createPayloads.length, 1);
	assert.equal(voice.quotaLeft('tts'), 8);

	// 3b2. status=400 + symbolic code='invalid_param' -> DOES retry once without leaking raw message
	createPayloads.length = 0;
	logs.length = 0;
	mode = 'fail400StatusSymbolicOnce';
	assert.ok(await voice.synthesize('你好', { expressive: true }));
	assert.equal(createPayloads.length, 2);
	assert.doesNotMatch(voice.lastError + logs.join('\n'), /secret_sym_leak/);
	assert.equal(voice.quotaLeft('tts'), 7);

	// 3c. Caller signal aborts mid-attempt -> returns null cleanly, no retry, no quota charge
	createPayloads.length = 0;
	mode = 'abortMidAttempt';
	const ac = new AbortController();
	const pendingAbort = voice.synthesize('你好', { expressive: true, signal: ac.signal });
	setTimeout(() => ac.abort(new Error('user interrupted')), 10);
	assert.equal(await pendingAbort, null);
	assert.equal(createPayloads.length, 1);
	assert.equal(voice.quotaLeft('tts'), 7);
	assert.equal(voice.pending.tts, 0);

	// 3d. Duplicate tts.response.created never triggers concurrent iterator reads
	createPayloads.length = 0;
	deltaTexts.length = 0;
	mode = 'dupCreated';
	let concurrentReads = 0;
	let maxConcurrentReads = 0;
	const singleReadGen = {
		i: 0,
		[Symbol.asyncIterator]() { return this; },
		async next() {
			concurrentReads++;
			maxConcurrentReads = Math.max(maxConcurrentReads, concurrentReads);
			await new Promise((r) => setTimeout(r, 10));
			concurrentReads--;
			if (this.i++ === 0) return { done: false, value: { text: '只读一次。' } };
			return { done: true, value: undefined };
		}
	};
	await voice.streamStepfun(singleReadGen, {
		config: cfg,
		signal: AbortSignal.timeout(5000),
		onAudio: async () => {},
		onComplete: async () => 'dup-ok'
	});
	assert.equal(maxConcurrentReads, 1);
	assert.deepEqual(deltaTexts, ['只读一次。']);
	assert.equal(voice.quotaLeft('tts'), 6);

	// 4. Qualifying 400 param error AFTER partial audio -> NO retry
	createPayloads.length = 0;
	mode = 'fail400AfterAudio';
	const lateFail = await voice.synthesize('你好', { expressive: true });
	assert.equal(lateFail, null);
	assert.equal(createPayloads.length, 1);
	assert.equal(voice.quotaLeft('tts'), 6);
	assert.equal(voice.pending.tts, 0);

	// 5. streamStepfun WS 400 on tts.create retries once with baseline without losing the first segment
	createPayloads.length = 0;
	deltaTexts.length = 0;
	mode = 'fail400Once';
	async function* segs() {
		yield { text: '第一句（带括号）测试。' };
		yield { text: '第二句正常朗读。' };
	}
	const received = [];
	const doneRes = await voice.streamStepfun(segs(), {
		config: cfg,
		onAudio: async (chunk) => { received.push(chunk); },
		onComplete: async () => 'stream-ok'
	});
	assert.equal(doneRes, 'stream-ok');
	assert.equal(createPayloads.length, 2);
	assert.equal(createPayloads[0].instruction, undefined);
	assert.equal(createPayloads[0].speed_ratio, 1.1);
	assert.equal(createPayloads[1].speed_ratio, 1.0);
	assert.equal(createPayloads[1].volume_ratio, 1.0);
	assert.equal(createPayloads[1].pronunciation_map, undefined);
	assert.deepEqual(deltaTexts, ['第一句带括号测试。', '第二句正常朗读。']);
	assert.ok(received.length > 0);
	assert.equal(voice.quotaLeft('tts'), 5);

	// 6. Abort during onComplete must not charge quota and must leave pending.tts === 0
	mode = 'succeed';
	const acComp = new AbortController();
	async function* oneSeg() { yield { text: '取消测试。' }; }
	await assert.rejects(() => voice.streamStepfun(oneSeg(), {
		config: cfg,
		signal: acComp.signal,
		onAudio: async () => {},
		onComplete: async () => { acComp.abort(new Error('late cancel')); return 'late'; }
	}));
	assert.equal(voice.quotaLeft('tts'), 5);
	assert.equal(voice.pending.tts, 0);
});

test('StepFun HTTP path retries once on 400 request_params_invalid and never retries on 429', async () => {
	const db = makeDb();
	const cfg = voiceConfig({
		enabled: true,
		ttsProvider: 'stepfun',
		ttsApiKey: 'sk-test',
		ttsModel: 'stepaudio-3-tts',
		ttsVoice: 'voice-tone-test',
		ttsPerDay: 5,
		stepExpressive: true,
		ttsSpeed: 1.15,
		ttsVolume: 0.9
	});
	const bodies = [];
	let mode = 'fail400Once';
	const fakeFetch = async (_url, init) => {
		bodies.push(JSON.parse(init.body));
		if (mode === 'fail400Once' && bodies.length === 1) {
			return new Response(JSON.stringify({
				error: { message: 'volume is not supported', type: 'request_params_invalid' }
			}), { status: 400, headers: { 'content-type': 'application/json' } });
		}
		if (mode === 'throwTransportSecret') {
			throw new Error('secret_transport_leak_should_never_log');
		}
		if (mode === 'throwTimeoutSecret') {
			throw Object.assign(new Error('secret_timeout_leak_should_never_log'), { name: 'TimeoutError' });
		}
		if (mode.startsWith('throwBodyRead:')) {
			const kind = mode.slice('throwBodyRead:'.length);
			const rawErr = kind === 'Error'
				? new Error('secret_body_stream_leak')
				: new DOMException('secret_body_stream_leak', kind);
			return new Response(new ReadableStream({
				start(controller) { controller.error(rawErr); }
			}), { status: 200 });
		}
		if (mode === 'fail400Unstructured') {
			return new Response('invalid param secret_http_body_leak', { status: 400, headers: { 'content-type': 'text/plain' } });
		}
		if (mode === 'failSeg2Http400' && bodies.length === 2) {
			return new Response(JSON.stringify({
				error: { code: 'request_params_invalid', message: 'secret_seg2_leak' }
			}), { status: 400, headers: { 'content-type': 'application/json' } });
		}
		if (mode === 'fail429') {
			return new Response(JSON.stringify({
				error: { message: 'rate limit', type: 'rate_limit_exceeded' }
			}), { status: 429, headers: { 'content-type': 'application/json' } });
		}
		if (mode === 'failSeg2Http400') {
			// Return a valid minimal 24kHz mono 16-bit WAV header + PCM payload so segment 1 delivers real audio bytes.
			const pcm = makeFakePcm(480);
			const hdr = Buffer.alloc(44);
			hdr.write('RIFF', 0);
			hdr.writeUInt32LE(36 + pcm.length, 4);
			hdr.write('WAVEfmt ', 8);
			hdr.writeUInt32LE(16, 16);
			hdr.writeUInt16LE(1, 20);
			hdr.writeUInt16LE(1, 22);
			hdr.writeUInt32LE(24000, 24);
			hdr.writeUInt32LE(48000, 28);
			hdr.writeUInt16LE(2, 32);
			hdr.writeUInt16LE(16, 34);
			hdr.write('data', 36);
			hdr.writeUInt32LE(pcm.length, 40);
			return new Response(Buffer.concat([hdr, pcm]), { status: 200, headers: { 'content-type': 'audio/wav' } });
		}
		return new Response(makeFakeMp3(), { status: 200, headers: { 'content-type': 'audio/mpeg' } });
	};
	const httpLogs = [];
	const voice = new VoiceService({ db, getConfig: () => cfg, fetchImpl: fakeFetch, allowWs: false, log: (_lvl, m) => httpLogs.push(m) });

	const audio = await voice.synthesize('【语气：轻声】<cot text=轻笑>你好</cot>', { expressive: true });
	assert.ok(audio && audio.length > 0);
	assert.equal(bodies.length, 2);
	assert.equal(bodies[0].input, '(轻笑)你好');
	assert.equal(bodies[0].instruction, '轻声');
	assert.equal(bodies[0].volume, 0.9);
	assert.equal(bodies[1].input, '你好');
	assert.equal(bodies[1].instruction, undefined);
	assert.equal(bodies[1].volume, undefined);
	assert.equal(bodies[1].speed, 1.0);
	assert.equal(voice.quotaLeft('tts'), 4);

	// Unstructured plain-text 400 -> NO retry and NO raw body leakage
	bodies.length = 0;
	httpLogs.length = 0;
	mode = 'fail400Unstructured';
	assert.equal(await voice.synthesize('你好', { expressive: true }), null);
	assert.equal(bodies.length, 1);
	assert.doesNotMatch(voice.lastError + httpLogs.join('\n'), /secret_http_body_leak/);

	// HTTP streaming must NOT retry segment 2 after segment 1 already delivered audio
	bodies.length = 0;
	httpLogs.length = 0;
	mode = 'failSeg2Http400';
	async function* twoSegs() {
		yield { text: '第一段。' };
		yield { text: '第二段。' };
	}
	await assert.rejects(() => voice.streamStepfun(twoSegs(), {
		config: cfg,
		signal: AbortSignal.timeout(5000),
		onAudio: async () => {},
		onComplete: async () => 'should-not-finish'
	}));
	assert.equal(bodies.length, 2);
	assert.doesNotMatch(voice.lastError + httpLogs.join('\n'), /secret_seg2_leak/);

	bodies.length = 0;
	httpLogs.length = 0;
	mode = 'throwTransportSecret';
	assert.equal(await voice.synthesize('你好', { expressive: true }), null);
	assert.equal(bodies.length, 1);
	assert.doesNotMatch(voice.lastError + httpLogs.join('\n'), /secret_transport_leak_should_never_log/);

	bodies.length = 0;
	httpLogs.length = 0;
	mode = 'throwTimeoutSecret';
	assert.equal(await voice.synthesize('你好', { expressive: true }), null);
	assert.equal(bodies.length, 1);
	assert.doesNotMatch(voice.lastError + httpLogs.join('\n'), /secret_timeout_leak_should_never_log/);

	for (const kind of ['Error', 'TimeoutError', 'AbortError']) {
		mode = `throwBodyRead:${kind}`;
		bodies.length = 0;
		httpLogs.length = 0;
		assert.equal(await voice.synthesize('你好', { expressive: true }), null);
		assert.equal(bodies.length, 1);
		assert.doesNotMatch(voice.lastError + httpLogs.join('\n'), /secret_body_stream_leak/);

		bodies.length = 0;
		httpLogs.length = 0;
		async function* oneHttpSeg() { yield { text: '测试流式读取。' }; }
		await assert.rejects(
			() => voice.streamStepfun(oneHttpSeg(), {
				config: cfg,
				signal: AbortSignal.timeout(5000),
				onAudio: async () => {},
				onComplete: async () => 'no'
			}),
			(err) => {
				assert.doesNotMatch(String(err?.message ?? ''), /secret_body_stream_leak/);
				return true;
			}
		);
		assert.equal(bodies.length, 1);
		assert.doesNotMatch(voice.lastError + httpLogs.join('\n'), /secret_body_stream_leak/);
	}

	bodies.length = 0;
	mode = 'fail429';
	assert.equal(await voice.synthesize('你好', { expressive: true }), null);
	assert.equal(bodies.length, 1);
	assert.equal(voice.quotaLeft('tts'), 4);
});

test('voice route validates and persists float ttsSpeed/ttsVolume, stepExpressive, and pronunciationMap', async () => {
	let stored = {
		voice: { enabled: true, ttsProvider: 'stepfun', ttsApiKey: 'sk-test', ttsModel: 'stepaudio-3-tts', ttsVoice: 'voice-tone-test' },
		embedding: {}
	};
	const db = makeDb();
	let testArgs = null;
	const voice = new VoiceService({ db, getConfig: () => voiceConfig(stored.voice, stored.embedding), log: () => {} });
	voice.synthesize = async (text, opts) => {
		testArgs = { text, opts };
		return makeFakeMp3();
	};
	const call = async (path, method, payload) => {
		let result;
		const handled = await handleSettingsRoute({
			url: new URL(`http://127.0.0.1${path}`),
			path,
			method,
			req: {},
			res: {},
			readBody: async () => JSON.stringify(payload ?? {}),
			sameOrigin: () => true,
			send: (status, data) => { result = { status, data }; },
			deps: {
				voice,
				getConfig: () => stored,
				saveConfig: (patch) => { stored = { ...stored, voice: { ...stored.voice, ...(patch.voice ?? {}) } }; }
			}
		});
		assert.equal(handled, true);
		return result;
	};

	const postRes = await call('/voice/config', 'POST', {
		stepExpressive: true,
		ttsSpeed: 1.15,
		ttsVolume: 0.85,
		stepBaseInstruction: '柔和\n自然',
		pronunciationMap: ['昭玥/zhao1 yue4', '无效']
	});
	assert.equal(postRes.status, 200);
	assert.equal(postRes.data.ok, true);
	assert.equal(postRes.data.stepExpressive, true);
	assert.equal(postRes.data.ttsSpeed, 1.15);
	assert.equal(postRes.data.ttsVolume, 0.85);
	assert.equal(postRes.data.stepBaseInstruction, '柔和 自然');
	assert.deepEqual(postRes.data.pronunciationMap, ['昭玥/zhao1 yue4']);

	const stateRes = await call('/voice/state', 'GET');
	assert.equal(stateRes.data.stepExpressive, true);
	assert.equal(stateRes.data.ttsSpeed, 1.15);

	// Whitespace string / empty array must not overwrite saved floats with min values.
	const ignoreBad = await call('/voice/config', 'POST', { ttsSpeed: '   ', ttsVolume: [] });
	assert.equal(ignoreBad.data.ttsSpeed, 1.15);
	assert.equal(ignoreBad.data.ttsVolume, 0.85);

	const testRes = await call('/voice/test', 'POST', { text: '【语气：轻声】你好' });
	assert.equal(testRes.data.ok, true);
	assert.equal(testArgs.text, '【语气：轻声】你好');
	assert.equal(testArgs.opts.expressive, true);
});

test('voiceLines and real DSH assembly preserve static prefix byte-for-byte with zero per-turn drift', async (t) => {
	// Direct voiceLines unit check
	const vOff = voiceConfig({
		enabled: true, ttsProvider: 'stepfun', ttsModel: 'stepaudio-3-tts', speak: 'sometimes',
		stepExpressive: false, stepBaseInstruction: '绝不进提示词', pronunciationMap: ['昭玥/zhao1 yue4']
	});
	const vOn = voiceConfig({ ...vOff, stepExpressive: true });
	const linesOff = voiceLines({ v: vOff, ttsReady: true, where: 'QQ' }).join('\n');
	const linesOn = voiceLines({ v: vOn, ttsReady: true, where: 'QQ' }).join('\n');
	assert.doesNotMatch(linesOff, /<cot text=/);
	assert.match(linesOn, /【语气：轻声温柔】/);
	assert.match(linesOn, /<cot text=轻笑>/);
	assert.doesNotMatch(linesOn, /绝不进提示词|zhao1 yue4/);

	// Real DSH SystemPrompt prefix & runtime stability check
	const dir = await mkdtemp(join(tmpdir(), 'fish-step-prefix-'));
	t.mock.method(globalThis, 'fetch', async () => { throw Error('offline fixture'); });
	const home = process.env.DSH_HOME;
	process.env.DSH_HOME = dir;
	const stops = [];
	const services = new Map();
	const hooks = new Map();
	const errors = [];
	const [{ Context }, { SystemPrompt, renderContextSnapshot, renderPrompt }, { createScope }] =
		await Promise.all(['cordis', 'dsh-system-prompt', 'dsh-scope'].map(load));
	const host = new Context();
	t.after(async () => {
		for (const stop of stops.reverse()) stop();
		await host.fiber.dispose();
		if (home === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = home;
		await rm(dir, { recursive: true, force: true });
	});
	await mkdir(join(dir, 'fish-soul'));
	await copyFile(new URL('../../../templates/persona.example.json', import.meta.url), join(dir, 'fish-soul/persona.json'));
	for (const name of ['dsh-session-data-persisted', 'dsh-session-projection']) await host.plugin((await load(name)).default, {});
	await host.plugin(SystemPrompt, {});
	let loopCtx;
	await host.inject(['systemPrompt'], (ctx) => { loopCtx = ctx; });
	const root = {
		get: (id) => services.get(id),
		provide: (id, svc) => services.set(id, svc),
		effect: (fn) => { const stop = fn(); if (typeof stop === 'function') stops.push(stop); },
		on: (event, fn) => { if (!hooks.has(event)) hooks.set(event, []); hooks.get(event).push(fn); },
		webServer: { register() {} },
		tools: { register() {}, include() {}, guard() {} },
		logger: { error: (msg) => errors.push(msg) }
	};
	await apply(root, {
		masterQqUin: '12345',
		qq: { enabled: false },
		bili: { enabled: false },
		embedding: { enabled: false },
		voice: {
			enabled: true,
			ttsProvider: 'stepfun',
			ttsApiKey: 'sk-offline-test',
			ttsModel: 'stepaudio-3-tts',
			ttsVoice: 'voice-tone-test',
			speak: 'sometimes',
			stepExpressive: false
		}
	});
	await new Promise((resolve) => setTimeout(resolve, 5));
	assert.deepEqual(errors, []);

	const gw = services.get('fishSoulGateway');
	const qq = 'private:12345';
	const agent = { id: 'test-step-prefix' };
	agent.ctx = createScope(loopCtx, agent).ctx;
	const owner = resolveOrCreatePerson(gw.db, { qqUin: '12345', masterQqUin: '12345', nickname: '主人', nowMs: Date.now() });
	gw.bound.set(agent.id, insertChatSession(gw.db, { channel: 'qq', channelId: qq, sessionId: agent.id, workspacePath: dir, nowMs: Date.now() }));
	gw.agentSections(agent.ctx, new Set());

	let turn = 0;
	async function assembleQq(query) {
		const speaker = { person: owner, userId: '12345', text: query, displayName: '主人' };
		gw.soul.beginTurn(agent.id, {
			channel: 'qq-private',
			channelId: qq,
			replyChannel: qq,
			speakers: [speaker],
			workspacePath: dir
		});
		for (const listener of hooks.get('agent/inbox/claimed')) {
			listener({
				agent,
				turn: ++turn,
				message: { role: 'user', source: { kind: 'fish-soul/qq', channelId: qq, chatType: 'private', userId: '12345', speakers: [{ userId: '12345' }] } }
			});
		}
		const input = { agent, scope: agent, signal: AbortSignal.timeout(2000) };
		const assembly = await host.systemPrompt.assemble(input);
		const updated = host.systemPrompt.refreshContext(assembly, input);
		return { prefix: renderPrompt(assembly), runtime: renderContextSnapshot(updated) };
	}

	const fixedNow = Date.parse('2026-12-18T12:00:00+08:00');
	t.mock.method(Date, 'now', () => fixedNow);

	const turnOff = await assembleQq('午饭吃啥');
	gw.getConfig().voice.stepExpressive = true;
	const turnOn1 = await assembleQq('今天好热');
	const turnOn2 = await assembleQq('晚点出门');
	gw.getConfig().voice.stepBaseInstruction = '轻声细语';
	gw.getConfig().voice.pronunciationMap = ['昭玥/zhao1 yue4'];
	gw.getConfig().voice.ttsSpeed = 1.1;
	const turnOn3 = await assembleQq('好呀');

	// Static prefix must be 100% byte-identical regardless of stepExpressive or TTS params.
	assert.equal(turnOff.prefix, turnOn1.prefix);
	assert.equal(turnOn1.prefix, turnOn2.prefix);
	assert.equal(turnOn2.prefix, turnOn3.prefix);
	// Dynamic runtime context has expressive hint only when stepExpressive is true, and stays byte-identical across turns & TTS param edits.
	assert.doesNotMatch(turnOff.runtime, /<cot text=轻笑>/);
	assert.match(turnOn1.runtime, /<cot text=轻笑>/);
	assert.equal(turnOn1.runtime, turnOn2.runtime);
	assert.equal(turnOn2.runtime, turnOn3.runtime);
	assert.doesNotMatch(turnOn3.runtime, /轻声细语|zhao1 yue4/);
});

test('rewriteStepfunLaughter normalizes laughter across positions while protecting non-laughter words', () => {
	// Standalone / pure laughter
	assert.deepEqual(rewriteStepfunLaughter('哈哈哈'), { text: '(轻笑)哈哈！', usedCue: true });
	assert.deepEqual(rewriteStepfunLaughter('哈哈哈哈哈！'), { text: '(轻笑)哈哈！', usedCue: true });
	assert.deepEqual(rewriteStepfunLaughter('……哈哈哈'), { text: '(轻笑)哈哈！', usedCue: true });
	assert.deepEqual(rewriteStepfunLaughter('哈哈'), { text: '(轻笑)哈哈！', usedCue: true });
	assert.deepEqual(rewriteStepfunLaughter('啊哈哈哈~'), { text: '(轻笑)哈哈！', usedCue: true });
	assert.deepEqual(rewriteStepfunLaughter('哈哈哈', { allowCue: false }), { text: '哈哈！', usedCue: false });

	// Leading laughter
	assert.deepEqual(rewriteStepfunLaughter('哈哈哈，你这也太逗了。'), { text: '(轻笑)哈哈，你这也太逗了。', usedCue: true });
	assert.deepEqual(rewriteStepfunLaughter('哈哈哈哈哈第三狗格出现了！'), { text: '(轻笑)哈哈，第三狗格出现了！', usedCue: true });
	assert.deepEqual(rewriteStepfunLaughter('哈哈，你这也太逗了。'), { text: '(轻笑)哈哈，你这也太逗了。', usedCue: true });
	assert.deepEqual(rewriteStepfunLaughter('噗哈哈哈这什么鬼'), { text: '(轻笑)哈哈，这什么鬼', usedCue: true });
	assert.deepEqual(rewriteStepfunLaughter('哈哈哈，你这也太逗了。', { allowCue: false }), { text: '哈哈，你这也太逗了。', usedCue: false });

	// Trailing colloquial laughter -> strip literal 哈 and read whole sentence smiling
	assert.deepEqual(rewriteStepfunLaughter('原来是猫窝节能改造工程哈哈哈哈'), { text: '(开心)原来是猫窝节能改造工程', usedCue: true });
	assert.deepEqual(rewriteStepfunLaughter('原来是这样，哈哈哈哈。'), { text: '(开心)原来是这样。', usedCue: true });
	assert.deepEqual(rewriteStepfunLaughter('真的假的哈哈哈？'), { text: '(开心)真的假的？', usedCue: true });
	assert.deepEqual(rewriteStepfunLaughter('等她本人来了不得山呼万岁啊哈哈哈哈'), { text: '(开心)等她本人来了不得山呼万岁啊', usedCue: true });
	assert.deepEqual(rewriteStepfunLaughter('「其实我已经有办法了哈哈哈哈」'), { text: '(开心)「其实我已经有办法了」', usedCue: true });
	assert.deepEqual(rewriteStepfunLaughter('太好玩了哈哈哈哈。♡'), { text: '(开心)太好玩了。♡', usedCue: true });
	assert.deepEqual(rewriteStepfunLaughter('原来是猫窝节能改造工程哈哈哈哈', { allowCue: false }), { text: '原来是猫窝节能改造工程', usedCue: false });
	assert.deepEqual(rewriteStepfunLaughter('行吧哈哈哈哈', { hasInstruction: true }), { text: '行吧', usedCue: false });

	// Mid-sentence laughter
	assert.deepEqual(rewriteStepfunLaughter('还真是老大一坨哈哈哈哈，草莓酱都顺着杯壁往下流了。'), { text: '(开心)还真是老大一坨，草莓酱都顺着杯壁往下流了。', usedCue: true });
	assert.deepEqual(rewriteStepfunLaughter('我看完哈哈哈哈差点喷饭。'), { text: '(开心)我看完，差点喷饭。', usedCue: true });
	assert.deepEqual(rewriteStepfunLaughter('哈哈哈原来是这样哈哈哈哈'), { text: '(轻笑)哈哈，原来是这样', usedCue: true });

	// Multi-sentence precision: neutral sentence stays untouched
	assert.deepEqual(
		rewriteStepfunLaughter('今天真累。哈哈哈哈不过你这话给我逗笑了！'),
		{ text: '今天真累。(轻笑)哈哈，不过你这话给我逗笑了！', usedCue: true }
	);
	assert.deepEqual(
		rewriteStepfunLaughter('今天天气不错。原来是猫窝节能改造工程哈哈哈哈！'),
		{ text: '今天天气不错。(开心)原来是猫窝节能改造工程！', usedCue: true }
	);

	// Non-laughter words & mild trailing 2-char 哈哈 must remain untouched
	for (const keep of [
		'哈士奇负责使坏',
		'哈基米在呢！',
		'哈尔滨今天下雪了',
		'哈？你说啥？',
		'别跟我打哈哈。',
		'照哈哈镜真好玩。',
		'他哈哈大笑起来。',
		'整天嘻嘻哈哈的。',
		'好家伙，这逻辑绕一圈，倒把反派送上神坛了，哈哈。'
	]) {
		assert.deepEqual(rewriteStepfunLaughter(keep), { text: keep, usedCue: false }, `should keep: ${keep}`);
	}
});

test('StepAudio laughter rewriting applies uniformly to QQ, desktop-pet, companion and room without breaking replay cache or 400 fallback', async () => {
	const db = makeDb();
	const cfg = voiceConfig({
		enabled: true,
		ttsProvider: 'stepfun',
		ttsApiKey: 'sk-test',
		ttsModel: 'stepaudio-3-tts',
		ttsVoice: 'voice-tone-test',
		ttsPerDay: 20,
		stepExpressive: true
	});

	// 1. buildStepfunParams respects existing <cot> spans and 【语气】 instructions without duplicating cues
	const cotScript = voiceScript('<cot text=轻笑>哈哈哈，太逗了。</cot>原来是这样哈哈哈哈！');
	assert.equal(
		buildStepfunParams(cfg, cotScript.text, cotScript, { expressive: true }).input,
		'(轻笑)哈哈，太逗了。(开心)原来是这样！'
	);
	const instScript = voiceScript('【语气：无奈】行吧哈哈哈哈。');
	const instParams = buildStepfunParams(cfg, instScript.text, instScript, { expressive: true });
	assert.equal(instParams.input, '行吧。');
	assert.equal(instParams.instruction, '无奈');
	// Older step-tts-mini uses plain collapse without () cues
	const miniCfg = voiceConfig({ ...cfg, ttsModel: 'step-tts-mini' });
	assert.equal(buildStepfunParams(miniCfg, '哈哈哈，太逗了。', null, { expressive: true }).input, '哈哈，太逗了。');
	assert.equal(buildStepfunParams(miniCfg, '原来是这样哈哈哈哈。', null, { expressive: false }).input, '原来是这样。');

	// 2. Live WS across QQ (synthesize), Room (streamReply), Desktop Pet (streamReply), Companion (companion)
	const createPayloads = [];
	const deltaTexts = [];
	let fail400Once = false;
	let opens = 0;
	class MockWs extends EventEmitter {
		constructor() {
			super();
			opens++;
			const sid = `sid-${opens}`;
			queueMicrotask(() => this.emit('message', JSON.stringify({ type: 'tts.connection.done', data: { session_id: sid } })));
		}
		send(raw) {
			const msg = JSON.parse(raw);
			if (msg.type === 'tts.create') {
				createPayloads.push(msg.data);
				if (fail400Once) {
					fail400Once = false;
					queueMicrotask(() => this.emit('message', JSON.stringify({
						type: 'tts.response.error',
						data: { status: 400, code: 'invalid_param', message: 'inline cue rejected' }
					})));
					return;
				}
				queueMicrotask(() => this.emit('message', JSON.stringify({ type: 'tts.response.created', data: { session_id: msg.data.session_id } })));
			} else if (msg.type === 'tts.text.delta') {
				deltaTexts.push(msg.data.text);
			} else if (msg.type === 'tts.text.done') {
				queueMicrotask(() => {
					this.emit('message', JSON.stringify({ type: 'tts.response.audio.delta', data: { audio: makeFakePcm().toString('base64') } }));
					this.emit('message', JSON.stringify({ type: 'tts.response.audio.done', data: { audio: makeFakePcm().toString('base64') } }));
				});
			}
		}
		close() {}
		terminate() {}
	}
	const voice = new VoiceService({ db, getConfig: () => cfg, wsImpl: MockWs });

	// QQ voice: 400 param fallback retries once with cue-free rewritten laughter
	fail400Once = true;
	assert.ok(await voice.synthesize('哈哈哈，你这也太逗了。', { expressive: true }));
	assert.deepEqual(deltaTexts, ['哈哈，你这也太逗了。']);

	// QQ voice normal path
	deltaTexts.length = 0;
	assert.ok(await voice.synthesize('原来是猫窝节能改造工程哈哈哈哈', { expressive: true }));
	assert.deepEqual(deltaTexts, ['(开心)原来是猫窝节能改造工程']);

	// Desktop Pet + Room via DesktopVoice.streamReply: outbound WS gets instruction + rewritten laughter, original reply stays intact for replay verification
	const bridgeDb = new DatabaseSync(':memory:');
	const rows = new Map([
		['room-1', { id: 'room-1', channel: 'room', status: 'completed', detail: '【语气：俏皮】哈哈哈哈哈第三狗格出现了！原来是猫窝节能改造工程哈哈哈哈' }],
		['room-2', { id: 'room-2', channel: 'room', status: 'completed', detail: '【语气：轻声温柔】<cot text=轻笑>笨蛋，</cot>早点睡。<cot text=轻声>晚安。</cot>' }],
		['pet-1', { id: 'pet-1', channel: 'desktop-pet', status: 'completed', detail: '哈哈哈' }],
		['pet-2', { id: 'pet-2', channel: 'desktop-pet', status: 'completed', detail: '【语气：开心】<cot text=轻笑>收到啦，</cot>马上帮你打开。' }]
	]);
	const bridge = { db: bridgeDb, closed: false, enabled: () => true, get: (id) => rows.get(id) };
	const desktopVoice = new DesktopVoice(bridge, voice);

	createPayloads.length = 0;
	deltaTexts.length = 0;
	const roomMp3 = await desktopVoice.streamReply('room-1', 'room');
	assert.ok(roomMp3 && roomMp3.length > 0);
	assert.equal(createPayloads[0].instruction, '俏皮');
	// Because room-1 now forwards 【语气：俏皮】 as StepAudio instruction, trailing laughter stays clean without redundant (开心)
	assert.deepEqual(deltaTexts, ['(轻笑)哈哈，第三狗格出现了！原来是猫窝节能改造工程']);
	// Replay cache hit does not re-synthesize
	deltaTexts.length = 0;
	const roomCached = await desktopVoice.streamReply('room-1', 'room');
	assert.deepEqual(roomCached, roomMp3);
	assert.deepEqual(deltaTexts, []);

	// Room + Desktop Pet expressive 【语气】 + inline <cot> cues over WS
	createPayloads.length = 0;
	deltaTexts.length = 0;
	assert.ok(await desktopVoice.streamReply('room-2', 'room'));
	assert.equal(createPayloads[0].instruction, '轻声温柔');
	assert.deepEqual(deltaTexts, ['(轻笑)笨蛋，早点睡。(轻声)晚安。']);

	createPayloads.length = 0;
	deltaTexts.length = 0;
	assert.ok(await desktopVoice.streamReply('pet-2', 'desktop-pet'));
	assert.equal(createPayloads[0].instruction, '开心');
	assert.deepEqual(deltaTexts, ['(轻笑)收到啦，马上帮你打开。']);

	// Desktop Pet standalone laughter
	deltaTexts.length = 0;
	const petMp3 = await desktopVoice.streamReply('pet-1', 'desktop-pet');
	assert.ok(petMp3 && petMp3.length > 0);
	assert.deepEqual(deltaTexts, ['(轻笑)哈哈！']);

	// Shared Window Companion voice: explicit 【语气】+<cot> AND fallback emote instruction
	createPayloads.length = 0;
	deltaTexts.length = 0;
	const compPcm = await desktopVoice.companion('还真是老大一坨哈哈哈哈，草莓酱都顺着杯壁往下流了。', AbortSignal.timeout(5000));
	assert.ok(compPcm && compPcm.length > 0);
	assert.deepEqual(deltaTexts, ['(开心)还真是老大一坨，草莓酱都顺着杯壁往下流了。']);

	createPayloads.length = 0;
	deltaTexts.length = 0;
	assert.ok(await desktopVoice.companion('【语气：俏皮带笑】<cot text=轻笑>这波操作真帅，</cot>差点翻车呢。', AbortSignal.timeout(5000), { emote: 'cheer' }));
	assert.equal(createPayloads[0].instruction, '俏皮带笑');
	assert.deepEqual(deltaTexts, ['(轻笑)这波操作真帅，差点翻车呢。']);

	createPayloads.length = 0;
	deltaTexts.length = 0;
	assert.ok(await desktopVoice.companion('这局稳啦！', AbortSignal.timeout(5000), { emote: 'cheer' }));
	assert.equal(createPayloads[0].instruction, '开心轻快');
	assert.deepEqual(deltaTexts, ['这局稳啦！']);

	// HTTP fallback stream path also applies the exact same laughter rewrite
	const httpInputs = [];
	const wave = Buffer.alloc(48);
	wave.write('RIFF'); wave.writeUInt32LE(40, 4); wave.write('WAVEfmt ', 8); wave.writeUInt32LE(16, 16);
	wave.writeUInt16LE(1, 20); wave.writeUInt16LE(1, 22); wave.writeUInt32LE(24000, 24);
	wave.writeUInt16LE(16, 34); wave.write('data', 36); wave.writeUInt32LE(4, 40);
	const httpVoice = new VoiceService({
		db,
		getConfig: () => cfg,
		allowWs: false,
		fetchImpl: async (_url, init) => {
			httpInputs.push(JSON.parse(init.body).input);
			return new Response(wave);
		}
	});
	async function* segs() {
		yield { text: '哈哈哈，太逗了。' };
		yield { text: '原来是这样哈哈哈哈。' };
	}
	await httpVoice.streamStepfun(segs(), {
		config: cfg,
		signal: AbortSignal.timeout(5000),
		onAudio: async () => {},
		onComplete: async () => 'ok'
	});
	assert.deepEqual(httpInputs, ['(轻笑)哈哈，太逗了。', '(开心)原来是这样。']);

	bridgeDb.close();
	db.close();
});
