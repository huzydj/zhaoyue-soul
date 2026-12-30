import { InboundState } from '../lib/inbound-state.js';
import { MessageHistory } from '../lib/message-history.js';
import { ReplyTurns } from '../lib/reply-turns.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ChatGateway } from '../lib/gateway.js';
import { deliveryFor } from '../lib/delivery-state.js';
import { QqShadow, ordinaryText, shadowTag } from '../lib/qq-shadow.js';
import { shadowReport } from '../lib/qq-shadow-report.js';
import { shortSentenceMs } from '../lib/qq-batch.js';
import { LocalShadowModel, RoomShadowModel, shadowPayload } from '../lib/qq-shadow-local.js';

test('room shadow is opt-in, uses a single constrained reply, and never owns the room process', async t => {
	t.mock.property(process, 'env', { ...process.env, FISH_QQ_SHADOW_BRAIN2B:'1' });
	const shared = new QqShadow();
	assert.ok(shared.model instanceof RoomShadowModel);
	const payload = shadowPayload('合成句', true);
	assert.equal(payload.model, 'brain2b');
	assert.equal(payload.grammar, 'root ::= [AB]');
	assert.equal(payload.max_tokens, 1);
	assert.equal(payload.messages.length, 2);
	assert.equal(payload.messages[1].content, '合成句');
	shared.stop();
	assert.equal(await shared.model.classify('合成句', new AbortController().signal), 'busy');
	process.env.FISH_QQ_SHADOW_BRAIN2B = '0';
	const isolated = new QqShadow();
	assert.ok(isolated.model instanceof LocalShadowModel);
	assert.equal(shadowPayload('合成句').model, 'router');
	assert.equal(shadowPayload('合成句').grammar, undefined);
	isolated.stop();
});

// A lead-in stays in the original 4500 ms shadow cohort.
const owner = '12345678', channel = 'private:' + owner, sample = '比如这个故事怎么样';
const settle = async () => { await Promise.resolve(); await Promise.resolve(); };

function harness(t, classify = async () => 'A') {
	t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
	let now = 10, seq = 0;
	t.mock.method(performance, 'now', () => now);
	const tick = ms => { now += ms; t.mock.timers.tick(ms); };
	const cfg = { enabled: true, batchMs: 3000, replyWindowMinutes: 10 };
	const sent = [], calls = [], log = [];
	const model = {
		classify(text, signal) { calls.push({ text, signal }); return classify(text, signal); },
		stop() { this.stopped = true; }
	};
	const gw = Object.assign(Object.create(ChatGateway.prototype), {
		inbound: new InboundState({ shadow: new QqShadow({ model, emit: x => log.push(x) }) }),
		masterQq: () => owner, getConfig: () => ({}), qqConfig: () => cfg,
		channel: { selfId: '999', isFriend: () => true }, db: { prepare: () => ({ get() {}, run() {} }) },
		// Exercise the legacy adapter without inheriting the database lookup.
		ownerAnchorSession: undefined,
		desktopPetBinding: () => ({ status: 'active', channel_id: channel, session_id: 's' }),
		history: new MessageHistory(),
		replies: new ReplyTurns(),
		soul: { resolvePerson: () => ({ canonical_id: 'master' }) }, isPaused: () => false, note() {},
		dispatch: async (...args) => sent.push(args)
	});
	const send = async (message = sample, overrides = {}, backfill = false) => {
		await gw.onEvent({ post_type: 'message', message_type: 'private', sub_type: 'friend',
			user_id: owner, message_id: ++seq, message, time: Math.floor(Date.now()/1000), ...overrides }, { backfill });
		await settle();
	};
	const recall = id => gw.onEvent({ post_type: 'notice', notice_type: 'friend_recall', user_id: owner, message_id: id });
	return { gw, cfg, sent, calls, log, model, tick, send, recall, report: () => shadowReport(log) };
}

function typingHarness(t) {
	const h = harness(t);
	const row = { ...h.gw.desktopPetBinding(), id:42 };
	h.gw.bound = new Map([['s', row]]);
	h.gw.desktopPetBinding = () => row;
	h.notice = (event_type = 1, overrides = {}, backfill = false) => h.gw.onEvent({
		post_type:'notice', notice_type:'notify', sub_type:'input_status', group_id:0,
		user_id:owner, self_id:999, event_type, time:Math.floor(Date.now()/1000), ...overrides
	}, {backfill});
	return h;
}

test('hub 主人输入提示和影子判断保留 QQ 批次，撤回后不会投递', async t => {
	const h = typingHarness(t), { gw } = h;
	const row = gw.bound.get('s');
	Object.assign(row, { channel: 'hub', channel_id: 'owner:master' });
	gw.ownerAnchorSession = options => {
		assert.deepEqual(options, { remember: false });
		return row;
	};
	gw.desktopPetBinding = assert.fail;
	await h.send();
	assert.equal(h.calls[0].text, sample);
	h.tick(3000);
	await h.notice();
	assert.equal(gw.inbound.typing.channelId, channel);
	h.tick(1500);
	assert.ok(gw.inbound.batches.get(channel).typingHeld);
	await h.recall(1);
	h.tick(5000);
	assert.equal(gw.inbound.typing, undefined);
	assert.equal(h.sent.length, 0);
	assert.equal(gw.inbound.pendingOwner.size, 0);
});

test('hub 短句按真实 QQ 开启提前回复窗口，撤回只命中原消息', async t => {
	const h = typingHarness(t), { gw } = h;
	const row = gw.bound.get('s');
	Object.assign(row, { channel: 'hub', channel_id: 'owner:master' });
	await h.send('有空吗？');
	h.tick(1200);
	assert.equal(h.sent[0][0], channel);
	assert.equal(h.sent[0][2].values.quickMs, 1200);
	assert.equal(gw.inbound.quick.channelId, channel);
	const replies = [];
	gw.sendReply = async (_, st) => replies.push(st.text);
	gw.inbound.quick.payloadId = 'short';
	const emit = (type, data) => gw.onSessionEvent({ id: 's' }, { type, data });
	emit('user/message', { id: 'short', role: 'user', source: { kind: 'fish-soul/qq', channelId: channel,
		userId: owner, chatType: 'private', messageId: '1' } });
	gw.replies.get('s').text = '未发送';
	await h.recall(2);
	assert.ok(!gw.inbound.quick.recalled);
	await h.recall(1);
	assert.equal(gw.inbound.quick.recalled, true);
	emit('turn/end', { reason: { kind: 'completed' } });
	assert.deepEqual(replies, []);
});

test('hub 同会话换绑后，旧短句回到普通计时，旧影子结果不计入报告', async t => {
	const h = typingHarness(t);
	const row = h.gw.bound.get('s');
	Object.assign(row, { channel: 'hub', channel_id: 'owner:master' });
	await h.send('有空吗？');
	row.id++;
	h.tick(1200);
	assert.equal(h.sent.length, 0);
	h.tick(3300);
	await settle();
	assert.equal(h.sent.length, 1);
	await h.send();
	assert.equal(h.calls.length, 1);
	row.id++;
	h.tick(4500);
	assert.equal(h.log.length, 0);
});

test('phone replay: 887 ms start, duplicate clears before a 4145 ms follow-up, one batch', async t => {
	const h = typingHarness(t);
	await h.notice();
	await h.send('有空吗？');
	h.tick(887);
	await h.notice(1, {status_text:'对方正在输入...'});
	h.tick(3054);
	await h.notice(2);
	h.tick(11);
	await h.notice(2);
	h.tick(52);
	await h.notice(2, {status_text:'对方正在输入...'});
	h.tick(141);
	assert.equal(h.sent.length, 0);
	await h.send('周末可以吗？');
	h.tick(3599);
	assert.equal(h.sent.length, 0);
	h.tick(1);
	await settle();
	assert.deepEqual(h.sent.map(([,items]) => items.map(i => i.m.text)), [['有空吗？','周末可以吗？']]);
	const v = h.sent[0][2].values;
	assert.equal(v.quickMs, undefined);
	assert.equal(v.typingHeld, 1);
	assert.equal(v.typingFollow, 1);
	assert.equal(h.gw.inbound.quick, undefined);
	assert.equal(h.gw.inbound.typing, undefined);
	assert.equal(h.gw.inbound.pendingOwner.size, 0);
});

test('typing extends ordinary 4.5s; no follow-up releases once and repeated starts respect 20s', async t => {
	const h = typingHarness(t);
	await h.send();
	h.tick(4000);
	await h.notice('1');
	h.tick(4499);
	assert.equal(h.sent.length, 0);
	h.tick(1);
	await settle();
	assert.equal(h.sent.length, 1);
	assert.equal(h.sent[0][2].values.flush,8500);
	assert.equal(h.sent[0][2].values.typingFollow,undefined);
	await h.send('我到家了');
	for (let i=0;i<5;i++) {
		h.tick(i===0 ? 1000 : 4000);
		await h.notice();
	}
	h.tick(2999);
	assert.equal(h.sent.length,1);
	h.tick(1);
	assert.equal(h.sent.length,2);
	assert.equal(h.sent[1][2].values.flush,20000);
	h.tick(6000);
	assert.equal(h.sent.length,2);
});

test('do not reuse pre-message, stale, foreign, paused, backfilled, type 2 or disabled signals', async t => {
	const h = typingHarness(t);
	await h.notice();
	await h.send('有空吗？');
	h.tick(900);
	for (const overrides of [{user_id:'77'}, {user_id:999}, {self_id:'17'}, {group_id:1},
		{time:Math.floor(Date.now()/1000)-12}, {time:'invalid'}, {sub_type:'other'}]) await h.notice(1, overrides);
	await h.notice(1,{},true);
	await h.notice(2,{status_text:'对方正在输入...'});
	h.gw.isPaused=()=>true;
	await h.notice();
	h.gw.isPaused=()=>false;
	h.cfg.adaptiveBatch=false;
	await h.notice();
	h.cfg.adaptiveBatch=true;
	t.mock.property(process,'env',{...process.env,FISH_QQ_TYPING_WAIT:'0'});
	await h.notice();
	process.env.FISH_QQ_TYPING_WAIT='1';
	assert.equal(h.gw.inbound.typing,undefined);
	h.tick(300);
	assert.equal(h.sent[0][2].values.flush,1200);
});

test('a rebind invalidates the signal and recall or stop cannot resurrect deferred batches',async t=>{
	const h=typingHarness(t);
	await h.send('我到家了');
	await h.notice();
	h.gw.bound.set('s',{...h.gw.desktopPetBinding(),id:43});
	h.tick(1500);
	await settle();
	assert.equal(h.sent.length,1);
	h.gw.bound.set('s',h.gw.desktopPetBinding());
	await h.send('有空吗？');
	h.tick(800);await h.notice();h.tick(700);
	await h.recall(2);
	h.tick(6000);
	assert.equal(h.gw.inbound.pendingOwner.size,0);
	await h.send('有空吗？');
	await h.notice();h.tick(1500);
	h.gw.stop();
	h.tick(6000);
	assert.equal(h.sent.length,1);
	assert.equal(h.gw.inbound.typing,undefined);
});

for (const why of ['pause','rebind','disable']) test('while waiting to batch, cancel on '+why,async t=>{
	const h=typingHarness(t);
	await h.send('有空吗？');
	h.tick(700);
	await h.notice();
	h.tick(600);
	assert.ok(h.gw.inbound.batches.get(channel).typingHeld);
	if (why==='pause') h.gw.setPaused(channel,5);
	if (why==='rebind') h.gw.bound.set('s',{...h.gw.desktopPetBinding(),id:43});
	if (why==='disable') h.cfg.enabled=false;
	h.tick(6000);
	await settle();
	assert.equal(h.sent.length,0);
	assert.equal(h.gw.inbound.pendingOwner.size,0);
	assert.equal(h.gw.inbound.batches.size,0);
});

test('a typing notice can arrive during dispatch and after handoff but before the inbox claim',async t=>{
	const h=typingHarness(t), {gw}=h;
	const pending=Promise.withResolvers();
	gw.dispatch=()=>pending.promise;
	await h.send('有空吗？');
	h.tick(1300);
	assert.equal(gw.inbound.batches.size,0);
	await h.notice();
	const first=gw.inbound.typing.until;
	h.tick(300);
	gw.inbound.payload={id:'a',session:'s',until:Date.now()+20_000};
	pending.resolve();
	await settle();
	assert.equal(gw.inbound.pendingOwner.size,0);
	await h.notice();
	assert.equal(gw.inbound.typing.until,first+300);
});

test('typing during generation waits for a real steer and does not dispatch before handoff',async t=>{
	const h=typingHarness(t), {gw}=h;
	const agent={ id:'s',status:'idle',followup:receive,steer:receive };
	const inputs=[];
	function receive(message){
		agent.status='running';
		inputs.push(message);
		gw.onSessionEvent(agent,{type:'user/message', data:message});
	}
	let delivery;
	Object.assign(gw.bound.get('s'), { channel: 'hub', channel_id: 'owner:master' });
	Object.assign(gw,{ensureSession:async()=>agent,applyChatModelFor(){},
		typing(){},judgeTurn(){},moodOf:()=>null,videoNotes:async()=>[],
		dispatch(...args){return delivery=ChatGateway.prototype.dispatch.apply(gw,args);}});
	gw.soul.beginTurn=()=>{};
	await h.send();
	h.tick(4500);
	await delivery;
	await settle();
	assert.equal(gw.replies.get('s').liveOwnerQq,true);
	h.tick(2000);
	await h.notice();
	h.tick(500);
	let finished=false;
	const stop=gw.waitForOwnerBatch({agent,signal:new AbortController().signal}).then(()=>{finished=true;});
	h.tick(900);
	await h.notice(2);
	await settle();
	assert.equal(finished,false);
	h.tick(200);
	await h.send('还想补充一点');
	await settle();
	h.tick(4499);
	assert.equal(finished,false);
	assert.equal(inputs.length,1);
	h.tick(1);
	await stop;
	assert.equal(inputs.length,2);
	assert.equal(gw.inbound.typing,undefined);
	assert.ok(!JSON.stringify(inputs).includes('input_status'));
});

for (const why of ['timeout','abort','stop']) test('typing alone never discards a draft: '+why, async t=>{
	const h=typingHarness(t), {gw}=h;
	const agent={id:'s',steer(){}}, ctrl=new AbortController();
	const turn=Object.assign(gw.replies.open('s'),{channelId:channel,qqInput:true,liveOwnerQq:true,fromUs:true,text:'保留原答',qqTiming:{values:{}}});
	await h.notice();
	let finished=false;
	const p=gw.waitForOwnerBatch({agent,signal:ctrl.signal}).then(()=>{finished=true;});
	h.tick(4000);
	await h.notice();
	await settle();
	assert.equal(finished,false);
	if (why==='stop') gw.stop();
	else if (why==='abort') ctrl.abort();
	else h.tick(500);
	await p;
	assert.equal(turn.text,'保留原答');
	assert.equal(h.sent.length,0);
	assert.equal(turn.qqTiming.values.typingWaitMs,why==='timeout'?4500:4000);
});

test('default live owner messages use short timers without asking the shadow model', async t => {
	const h = harness(t);
	for (const [text, ms] of [['晚安',1200], ['有空吗？',1200], ['我到家了',1500], ['今天有点冷',1500],
		['你觉得，今天吃什么好',1500], ['刚好路过，已经买好啦',1500],
		['吃饱了，坐等开场',1500], ['外面好热啊，屋里还是舒服',1500], ['行了行了，马上出门',1500],
		['准备睡了',1500], ['有点饿了',1500], ['今天好热啊（）',1500], ['你在干嘛()',1200]]) {
		await h.send(text);
		h.tick(ms - 1);
		assert.equal(h.sent.length, 0, text);
		h.tick(1);
		const [,items,trace] = h.sent.shift();
		assert.equal(items[0].m.text, text);
		assert.equal(trace?.values.quickMs, ms);
		assert.equal(trace?.values.flush, ms);
		await settle();
		h.tick(5000);
		assert.equal(h.sent.length, 0);
	}
	assert.equal(h.calls.length, 0);
});

test('fragments, pending attachments, commands, waiting requests and corrections never use the short timer', () => {
	for (const text of ['等我发完', '我的意思是这个行吗', '你知道吗', '这个的话', '我想说', '我好像觉得', '我到家了，',
		'我想问你，等一下', '今天有点', '主要是', '明天如果', '已经搞定了，但是', '如果能成的话。', '等我一下好吗',
		'吃饱了，我还有个事', '好啦，给你发张图', '好啦，我要说的是', '收到啦，再等两秒', '知道了，再补一句',
		'想起来了', '突然想到了', '我发现了', '说错了', '我到家了（等我）', '今天好热啊（', '等等（）',
		'我还没说完呢', '你看这个！', '/鱼 帮助', 'https://example.org', '好\n下次再说', '【图片】', '看图【表情】'])
		assert.equal(shortSentenceMs(text), 0, text);
});

test('realtime text guard excludes mixed segments, backfill, active work, recent bursts and fixed waits', async t => {
	const h = harness(t);
	async function ordinary(body = '我到家了', meta = {}, backfill = false) {
		await h.send(body, meta, backfill);
		h.tick(1501);
		assert.equal(h.sent.length, 0);
		h.tick(10000);
		assert.equal(h.sent.shift()[2]?.values.quickMs, undefined);
		await settle();
	}
	await ordinary(undefined, {}, true);
	await ordinary(undefined, {user_id:'3333'});
	await ordinary([{ type:'reply', data:{ id:4 } }, { type:'text', data:{ text:'有空吗？' } }]);
	await ordinary([{ type:'text', data:{ text:'晚安' } }, { type:'at', data:{ qq:'999' } }]);
	Object.assign(h.gw.replies.open('s'),{fromUs:true}); await ordinary(); h.gw.replies.clear();
	const send = deliveryFor(h.gw).beginSend(channel);
	await ordinary();
	assert.equal(send.signal.aborted, true);
	h.gw.inbound.lastBurst = { channelId:channel, at:Date.now() }; await ordinary(); delete h.gw.inbound.lastBurst;
	h.cfg.adaptiveBatch = false; await ordinary(); h.cfg.adaptiveBatch = true;
});

const photo = { type:'image', data:{file:'sample.png'} };
const caption = text => ({ type:'text', data:{text} });

test('disabled adaptive batching never schedules quick dispatch for text or a caption', async t => {
	const h = harness(t);
	h.cfg.adaptiveBatch = false;
	for (const body of ['好的',[photo,caption('这是什么？')]]) {
		await h.send(body);
		const batch = [...h.gw.inbound.batches.values()][0];
		assert.ok(!batch.quickMs);
		h.tick(2999); assert.equal(h.sent.length,0);
		h.tick(1); assert.equal(h.sent.shift()[2]?.values.quickMs,undefined);
		await settle();
	}
});

test('explicit questions accelerate at custom positive bases without extending an earlier cutoff', async t => {
	const h = harness(t);
	for (const [base, text, ms] of [[2000,'我到家了',1500],[1800,'晚上见吗？',1200],
		[3000,'话说，几点出门？',1200],[3000,'今晚啥时候开服',1500],
		[3400,'这关咋过',1500],[1000,'今晚开吗？',1000],[0,'我到家了',0]]) {
		h.cfg.batchMs = base;
		await h.send(text);
		if (ms) { h.tick(ms - 1); assert.equal(h.sent.length, 0, text); h.tick(1); }
		const [,items,trace] = h.sent.shift();
		assert.equal(items[0].m.text, text);
		assert.equal(trace?.values.flush, ms);
		assert.equal(trace?.values.quickMs, base <= 1000 ? undefined : ms);
		await settle(); h.tick(10000);
	}
});

test('one direct photo with an explicit question starts at 1500ms and retains its original continuation deadline', async t => {
	const h = harness(t), now = Date.now();
	await h.send([photo,caption('这关咋过')]);
	h.tick(1499);
	assert.equal(h.sent.length, 0);
	h.tick(1);
	await settle();
	const [,items,timing] = h.sent[0];
	assert.equal(timing.values.quickMs, 1500);
	assert.equal(items[0].m.images.length, 1);
	assert.equal(items[0].m.text,'【图片】这关咋过');
	assert.equal(items[0].m.imageText,'【图片】\0这关咋过');
	assert.equal(h.gw.inbound.quick.until, now + 3000);
	h.tick(1000);
	await h.send('打不过第二波');
	h.tick(5400);
	assert.equal(h.sent.length, 2);
	assert.equal(h.sent[1][2].values.quickFollow, 1);
	assert.equal(h.sent[1][1].length, 1);
	assert.equal(h.calls.length, 0);
});

test('owner bare photos wait 3s instead of 7.5s while keeping complete rhetorical endings fast', async t => {
	const h = harness(t);
	await h.send([photo]);
	h.tick(2999);
	assert.equal(h.sent.length, 0);
	h.tick(1);
	assert.equal(h.sent.length, 1);
	assert.equal(h.sent.shift()[2]?.values.flush, 3000);
	await settle();
	for (const [text, ms] of [['今天鸣潮新版本欸', 1500], ['你果然想要压我一头是吧', 1500]]) {
		await h.send(text);
		h.tick(ms - 1);
		assert.equal(h.sent.length, 0, text);
		h.tick(1);
		assert.equal(h.sent.shift()[2]?.values.quickMs, ms, text);
		await settle();
		h.tick(5000);
	}
});

test('photo-only messages, fragments, promises of more, replies, mixed segments and other people keep normal waits', async t => {
	const h = harness(t);
	for (const [body,meta] of [[[photo]],[[photo,caption('这个')]],[[photo,caption('下一张')]],
		[[photo,caption('这个呢')]],[[photo,caption('等我发完好吗')]],[[photo,caption('给你看一下')]],
		[[photo,photo,caption('这是什么？')]],[[photo,caption('这是什么？')],{user_id:'3333'}],
		[[{type:'at',data:{qq:'999'}},photo,caption('这是什么？')]],
		[[{type:'image',data:{...photo.data,sub_type:1}},caption('这是什么？')]],
		[[{type:'reply',data:{id:4}},photo,caption('这是什么？')]]]) {
		await h.send(body,meta);
		h.tick(1501);
		assert.equal(h.sent.length, 0);
		h.tick(9000);
		assert.equal(h.sent.shift()[2]?.values.quickMs, undefined);
		await settle();
	}
	assert.equal(h.calls.length, 0);
});

test('single-image questions retain typing and recall protection, plus the feature switch and limits', async t => {
	const h = typingHarness(t);
	const question = [caption('为什么叶子变黄了？'),photo];
	t.mock.property(process,'env',{...process.env,FISH_QQ_SHORT_BATCH:'0'});
	await h.send(question);
	h.tick(2499); assert.equal(h.sent.length, 0);
	h.tick(1); assert.equal(h.sent.shift()[2].values.quickMs, undefined);
	await settle();
	process.env.FISH_QQ_SHORT_BATCH = '1';
	h.cfg.batchMaxMs = 3300;
	await h.send(question);
	h.tick(1000); await h.notice();
	h.tick(500); h.tick(1799); assert.equal(h.sent.length, 0);
	h.tick(1); assert.equal(h.sent.shift()[2].values.typingHeld, 1);
	await settle(); h.tick(10000);
	await h.send(question);
	h.tick(1100); await h.recall(3); h.tick(8000);
	assert.equal(h.sent.length, 0);
});

test('changing adaptive batch settings during the fast timer restores the original cutoff', async t => {
	const h = harness(t);
	await h.send('今天有点冷');
	h.cfg.batchMs = 2000;
	h.tick(1500); h.tick(2999); assert.equal(h.sent.length, 0);
	h.tick(1); assert.equal(h.sent[0][2].values.quickMs, undefined);
});

test('follow-up before cutoff restores normal burst timing and a short confirmation after a burst waits too', async t => {
	const h = harness(t);
	await h.send('有空吗？');
	h.tick(1142);
	await h.send('周末可以吗？');
	h.tick(3599);
	assert.equal(h.sent.length, 0);
	h.tick(1);
	assert.equal(h.sent[0][1].length, 2);
	assert.equal(h.sent[0][2].values.quickMs, undefined);
	await settle();
	await h.send('好的');
	h.tick(2499);
	assert.equal(h.sent.length, 1);
	h.tick(1);
	assert.equal(h.sent.length, 2);
});

test('an arrival cancels acceleration before a slow second message reaches enqueue', async t => {
	const h = harness(t);
	await h.send('我回来了');
	h.tick(1100);
	const pending = Promise.withResolvers();
	h.gw.hearVoice = async m => { await pending.promise; m.text = '再加一句'; };
	const voice = h.send([{type:'record',data:{file:'fake.amr'}}]);
	h.tick(1000);
	assert.equal(h.sent.length, 0);
	pending.resolve();
	await voice;
	h.tick(5400);
	assert.deepEqual(h.sent.map(([,items]) => items.map(x => x.m.text)), [['我回来了','再加一句']]);
});

test('late continuation keeps original window, batch deadline and turn-stopping handoff', async t => {
	const h = harness(t);
	await h.send('我到家了');
	const firstAt = Date.now();
	h.tick(1500);
	await settle();
	assert.equal(h.sent.length, 1);
	const agent = { id:'s', steer() {} };
	Object.assign(h.gw.replies.open('s'),{ fromUs:true, qqInput:true, channelId:channel });
	let finished = false;
	const stopped = h.gw.waitForOwnerBatch({ agent, signal:new AbortController().signal }).then(() => { finished = true; });
	h.tick(600);
	await h.send('路上还买了牛奶');
	assert.equal(h.gw.inbound.batches.get(channel).ownerDeadline, firstAt + 20000);
	h.tick(2400);
	await settle();
	assert.equal(finished, false);
	h.tick(2999);
	assert.equal(h.sent.length, 1);
	h.tick(1);
	await stopped;
	assert.equal(h.sent[1][2].values.quickFollow, 1);
	assert.deepEqual(h.sent.map(([,items]) => items.map(x => x.m.text)), [['我到家了'],['路上还买了牛奶']]);
});

for (const supplement of [false, true]) test('recalling an early input suppresses its reply, supplement=' + supplement, async t => {
	const h = harness(t), { gw } = h;
	const agent = { id:'s', status:'idle', followup:receive, steer:receive };
	const replies = [];
	const emit = (type, data) => gw.onSessionEvent(agent, { type, data });
	function receive(message) {
		agent.status = 'running';
		emit('user/message', message);
		gw.replies.get('s').text = '答' + message.source.messageId;
	}
	let delivery;
	gw.soul.beginTurn = () => {};
	Object.assign(gw, {
		bound:new Map([['s', { ...gw.desktopPetBinding(), channel: 'hub', channel_id: 'owner:master' }]]),
		ensureSession:async () => agent, applyChatModelFor() {}, typing() {}, judgeTurn() {}, moodOf:() => null,
		videoNotes:async () => [], sendReply:async (_, st) => replies.push(st.text),
		dispatch(...args) { return delivery = ChatGateway.prototype.dispatch.apply(gw, args); }
	});
	await h.send('吃饱了，坐等开场');
	h.tick(1500);
	await delivery;
	assert.equal(gw.replies.get('s').text, '答1');
	h.tick(500);
	if (supplement) await h.send('明天几点见面');
	await h.recall(1);
	assert.equal(gw.replies.get('s').shortInput.recalled, true);
	h.tick(5500);
	await delivery;
	emit('turn/end', { reason:{kind:'completed'} });
	assert.deepEqual(replies, supplement ? ['答2'] : []);
});

test('recall, cold vector preload and loss of active binding cannot force an early send', async t => {
	const h = harness(t);
	await h.send('我回来了'); await h.recall(1);
	h.tick(5000); assert.equal(h.sent.length,0);
	await h.send('我回来了');
	h.gw.inbound.batches.get(channel).bge.started = true;
	h.tick(4499); assert.equal(h.sent.length,0);
	h.tick(1); await settle(); assert.equal(h.sent.length,1);
	await h.send('我回来了');
	h.gw.desktopPetBinding = () => null;
	h.tick(4499); assert.equal(h.sent.length,1);
	h.tick(1); assert.equal(h.sent.length,2);
});

test('A leaves the original 4500 ms timer and QQ payload intact, reports a hypothetical 900 ms', async t => {
	const h = harness(t);
	await h.send([{ type: 'text', data: { text: sample } }]);
	assert.equal(h.calls[0].text, sample);
	h.tick(4499);
	assert.equal(h.sent.length, 0);
	h.tick(1);
	assert.equal(h.sent[0][1].length, 1);
	assert.equal(h.sent[0][1][0].m.text, sample);
	assert.equal(h.log.length, 1);
	assert.doesNotMatch(h.log[0], /这个故事|12345678|private:|message_id|"A"/);
	const r = await h.report();
	assert.equal(r.gap.single, 1);
	assert.equal(r.strategies.at(-1).avgSingleSavedMs, 900);
	assert.equal(r.strategies.at(-2).avgSingleSavedMs, 900);
});

for (const gap of [2999, 3000, 3599, 3600, 4499]) {
	test('second item at ' + gap + ' ms stays in the original batch', async t => {
		const h = harness(t);
		await h.send();
		h.tick(gap);
		await h.send('还有一句补充');
		assert.equal(h.calls.length, 1);
		h.tick(5399);
		assert.equal(h.sent.length, 0);
		h.tick(1);
		assert.equal(h.sent.length, 1);
		assert.equal(h.sent[0][1].length, 2);
		const r = await h.report();
		assert.equal(r.strategies[2].splits, Number(gap >= 3000));
		assert.equal(r.strategies[5].splits, Number(gap >= 3600));
		assert.equal(r.strategies[5].savedMs, 0);
	});
}

test('skip non-owner, history, mixed segments, links, commands, wait lead-ins, recent bursts, active turns and custom timers', async t => {
	const h = harness(t);
	for (const x of ['链接 https://x.test', '明日再聊😀', '等我发完再答', '稍等一下',
		'没说完别回复', '明天\n再说', '/鱼 帮助', '看下这个【图片】', '红'.repeat(65)]) {
		assert.equal(ordinaryText(x), false, x);
	}
	// Normal chat mentioning years, prices, APIs or addresses is no longer blocked from fast-batching or offline 2B observation.
	for (const x of ['2026年放假几天？', '帮我看下这个API报错行不行？', '附近那家店地址在哪呀？']) {
		assert.equal(ordinaryText(x), true, x);
	}
	const skip = async (...args) => { await h.send(...args); h.tick(21000); await settle(); };
	h.gw.groupAllowed = () => true;
	h.gw.follow = new Map();
	await skip([{ type: 'at', data: { qq: '999' } }, { type: 'text', data: { text: sample } }],
		{ message_type: 'group', group_id: '3000' });
	await skip(sample, { user_id: '87654321' });
	await skip(sample, {}, true);
	await skip(sample, { time: Math.floor(Date.now()/1000) - 20 });
	await skip([{ type: 'text', data: { text: sample } }, { type: 'at', data: { qq: '999' } }]);
	await skip([{ type: 'text', data: { text: sample } }, { type: 'reply', data: { id: 1 } }]);
	await skip('你还好吗？');
	await skip('主要是');
	h.cfg.adaptiveBatch = false; await skip(); h.cfg.adaptiveBatch = true;
	h.cfg.batchMs = 2000; await skip(); h.cfg.batchMs = 3000;
	const send = deliveryFor(h.gw).beginSend(channel);
	await skip();
	assert.equal(send.signal.aborted, true);
	Object.assign(h.gw.replies.open('s'),{ fromUs: true }); await skip(); h.gw.replies.clear();
	h.gw.inbound.lastBurst = { channelId: channel, at: Date.now() }; await skip(); delete h.gw.inbound.lastBurst;
	h.gw.desktopPetBinding = () => null; await skip();
	assert.equal(h.calls.length + h.log.length, 0);
});

test('disabled shadow, pause, and loss of owner binding cannot produce suggestions', async t => {
	const h = harness(t);
	const previous = process.env.FISH_QQ_RHYTHM_SHADOW;
	try {
		process.env.FISH_QQ_RHYTHM_SHADOW = '0';
		await h.send(); h.tick(4500); await settle();
		assert.equal(h.calls.length, 0);
	} finally {
		if (previous === undefined) delete process.env.FISH_QQ_RHYTHM_SHADOW;
		else process.env.FISH_QQ_RHYTHM_SHADOW = previous;
	}
	await h.send();
	h.gw.setPaused(channel, 5); h.tick(4500); await settle();
	assert.equal(h.sent.length, 1, 'pause discards the waiting batch before handoff');
	assert.equal(h.gw.inbound.busy(channel), false);
	h.gw.setPaused(channel, 0);
	await h.send();
	h.gw.masterQq = () => '99887766'; h.tick(4500);
	assert.equal(h.log.length, 0);
	assert.equal(h.sent.length, 2);
});

for (const why of ['new', 'recall', 'stop', 'timeout', 'command']) {
	test('abort in-flight work on ' + why + ', stale A cannot count or send', async t => {
		const pending = Promise.withResolvers(), h = harness(t, () => pending.promise);
		await h.send();
		if (why === 'command') await h.send('/soul 继续');
		if (why === 'new') await h.send('补充');
		if (why === 'stop') h.gw.stop();
		if (why === 'recall') await h.recall(1);
		if (why === 'timeout') h.tick(900);
		assert.equal(h.calls[0].signal.aborted, true);
		pending.resolve('A');
		await settle();
		h.tick(21000);
		const r = await h.report();
		assert.equal(r.strategies.at(-1).suggested, 0);
		if (why === 'stop') assert.equal(h.model.stopped, true);
		if (why === 'timeout') assert.equal(r.result.timeout, 1);
		if (why === 'recall') assert.equal(r.gap.recall, 1);
		if (why === 'command') assert.equal(r.gap.changed, 1);
		assert.equal(h.sent.length, ['stop','recall'].includes(why) ? 0 : 1);
	});
}

test('a partial recall never reclassifies the remaining item or counts a split', async t => {
	const h = harness(t);
	await h.send(); h.tick(3900); await h.send('补充一句'); await h.recall(1); h.tick(21000);
	assert.equal(h.calls.length, 1);
	assert.equal(h.sent[0][1].length, 1);
	const r = await h.report();
	assert.equal(r.gap.recall, 1);
	assert.equal(r.evaluated, 0);
});

test('fixed labels, bounded sampling, non-A responses, failures, and no raw model strings in logs', async t => {
	const outputs = ['B', 'cold', 'busy', 'invalid', 'unavailable', 'sensitive raw reply'];
	const h = harness(t, () => { if (!outputs.length) throw Error('secret error'); return outputs.shift(); });
	for (let i = 0; i < 13; i++) {
		await h.send(); h.tick(4500); await settle();
	}
	assert.equal(h.calls.length, 12);
	assert.equal(h.sent.length, 13);
	assert.doesNotMatch(h.log.join(''), /secret|sensitive/);
	h.log.push(shadowTag + 'not JSON', shadowTag + '{"v":1,"gap":"single","result":"secret","rule":1,"early":1}');
	const r = await h.report();
	assert.equal(r.evaluated, 13);
	assert.equal(r.result.quota, 1);
	assert.equal(r.result.error, 7);
	assert.equal(r.strategies.at(-1).suggested, 0);
	assert.doesNotMatch(JSON.stringify(r), /secret/);
});
