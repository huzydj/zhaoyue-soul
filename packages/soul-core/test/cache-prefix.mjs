// Exercise DSH's loop, the owner projection, and the real SIWC prefix comparison.
// Use synthetic inputs, tool, storage barrier and network. Responses still
// need a matching replay envelope on DSH's actual current session surface.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { importDshPackage } from '../../shared/hostdeps.mjs';
import { SOURCE_QQ, SOURCE_DESKTOP_PET, SOURCE_ROOM_VOICE, roomHint, localHint } from '../../shared/channel-hints.mjs';
import { apply, inject } from '../../owner-compaction/index.mjs';
import { ChatGPTSiwcAdapter, confirmedResponses } from '../lib/siwc-runtime.js';
import { siwcCacheHints } from '../lib/siwc-cache.js';
import { consumeOwnerSiwcWire } from '../lib/owner-metric.js';
import { mockTools, mountDshHost } from './dsh-host.mjs';

const { Context } = await importDshPackage('cordis');
const { freezeMessage } = await importDshPackage('dsh-llm');
const route = { provider: 'chatgpt-siwc', model: 'gpt-6.3-astra', reasoningEffort: 'medium' };
const image = id => ({ type:'image', attachment:{ attachmentId:id, mediaType:'image/png', bytes:100, width:16, height:16 } });
const text = text => ({ type:'text', text });

async function fixture(t, { toolName = 'fixture', execute, clock = false } = {}) {
  const root = new Context();
  t.after(() => root.fiber.dispose());
  const sends = [], calls = [];
  let useTool = false, durable = true;
  await mockTools(root, async exec => {
    calls.push(exec.name);
    return { kind:'final-result', exec, result:{ content: execute ? execute(exec) : [text('fixture-result')], isError:false } };
  });
  await mountDshHost(root);
  if (clock) await root.plugin(await importDshPackage('dsh-time-context'), { refreshIntervalMs:0, timeZone:'UTC' });
  const store = { get:id => root.sessions.get(id), flush:async () => durable };
  const adapter = new ChatGPTSiwcAdapter({
    connection: async () => ({ id:'fixture', accessToken:'fixture' }),
    authorize:async () => {}, confirmedResponses:(...args) => confirmedResponses(store, ...args), enhancements:siwcCacheHints,
    image:async b => 'data:image/png;base64,' + b.attachment.attachmentId,
    fetch:async url => {
      assert.ok(url.endsWith('/models'));
      return Response.json({models:[route.model, 'gpt-6.2-sol'].map(slug => ({ visibility:'list', slug, display_name:'fixture',
        context_window:1000000, supports_images:true, supported_reasoning_levels:['medium'] }))});
    },
    websocket:true,
    socketFactory:async () => {
      const ws = new EventEmitter();
      ws.readyState = 1;
      ws.terminate = () => { ws.readyState = 3; };
      ws.send = (wire, done) => {
        sends.push(JSON.parse(wire));
        const id = 'reply-' + sends.length;
        const output = useTool ? sends.at(-1).tools.find(t => t.name === 'dsh').tools.map(({ name }, i) => ({
          type:'function_call', status:'completed', id:'fc_fixture_' + i, namespace:'dsh',
          name, call_id:'call_fixture_' + i, arguments:'{}'
        }))
          : [{ type:'message', role:'assistant', content:[{ type:'output_text', text:id, annotations:[] }] }];
        useTool = false;
        done();
        queueMicrotask(() => ws.emit('message', JSON.stringify({ type:'response.completed', response:{
          id, status:'completed', output
        }})));
      };
      return ws;
    }
  });
  t.after(() => adapter.dispose());
  root.llm.registerAdapter([route.provider], adapter);
  let runtime = '', identity = 'partner', claim;
  root.systemPrompt.section({ name:'identity', order:1, text:() => identity });
  root.systemPrompt.context({ name:'dynamic', order:1, text:() => runtime });
  const schemas = [toolName].flat().map(name => ({ name, description:'synthetic', parameters:{ type:'object', properties:{} } }));
  root.systemPrompt.tools(() => ({ schemas }));
  const row = { id:1, session_id:'fixture', channel_id:'owner:master', channel:'hub', status:'active' };
  const conversation = { focusedOwnerHistory:true };
  root.provide('fishSoulGateway', {
    getConfig:() => ({ conversation }), chatForSession:() => row, db:{ prepare:() => ({ get:() => row }) },
    isOurSession:id => id === row.session_id, isOwnerAnchor:id => id === row.channel_id,
    isMasterChannel:id => id === row.channel_id, masterQq:() => '123', reminderAuthority:() => claim
  });
  await root.plugin({ name:'prefix-projection', apply, inject });
  const { agent } = await root.agents.create({ sessionId:row.session_id, agentOptions:route });
  const errors = [];
  root.on('agent/error', e => errors.push(e.error));
  let turns = 0;
  async function send(kind, { pictures = [], sameSnapshot = false, changeSystem = false, tool = false, flush = true, body, quote } = {}) {
    const n = sends.length + 1, id = 'test-input-' + n;
    if (!sameSnapshot) runtime = 'turn-state-' + n;
    if (changeSystem) identity += '-changed';
    useTool = tool;
    durable = flush;
    turns++;
    claim = kind === SOURCE_QQ ? { verified:true, origin:'qq', turn:turns, bindingId:row.id } : undefined;
    const source = kind === SOURCE_QQ ? { kind, channelId:'private:123', userId:'123', chatType:'private' }
      : { kind, rpcId:id, ...(kind === SOURCE_ROOM_VOICE ? {voiceAuth:{ verified:true }} : {}) };
    if (quote) Object.assign(source, { qqDocumentSummary:'引用摘要', qqDirectText:'再看看' });
    const hint = kind === SOURCE_QQ ? '' : (kind === SOURCE_ROOM_VOICE ? roomHint : localHint) + '\n';
    agent.send(freezeMessage({ id, role:'user', source, content:[text(hint + (body ?? 'question-' + n)), ...pictures] }), 'next-turn', true);
    await agent.whenIdle();
    assert.deepEqual(errors, []);
    assert.equal(sends.length, tool ? n + 1 : n);
    return { body:sends.at(-1), metric:consumeOwnerSiwcWire(agent.id) };
  }
  return { send, sends, conversation, agent, calls };
}

for (const end of [SOURCE_DESKTOP_PET, SOURCE_ROOM_VOICE, SOURCE_QQ]) {
  test('真实 SIWC 续传：QQ 图片、连续房间语音、跨过图片轮次边界到 ' + end, async t => {
    const { send, sends, agent } = await fixture(t);
    const first = await send(SOURCE_QQ);
    assert.equal(first.metric.imagesDropped, null);
    assert.equal(first.metric.snapshotsRetired, 0);
    await send(SOURCE_QQ, { pictures:[image('old')] });
    await send(SOURCE_QQ);
    await send(SOURCE_ROOM_VOICE);
    await send(SOURCE_ROOM_VOICE, { sameSnapshot:true });
    await send(SOURCE_ROOM_VOICE);
    const last = await send(end);
    assert.deepEqual(sends.map(b => b.previous_response_id), [undefined, ...Array.from({length:6}, (_,i) => 'reply-' + (i+1))]);
    assert.equal(last.metric.transportReason, 'continued');
    assert.equal(last.metric.imagesDropped, 0);
    assert.equal(last.metric.snapshotsRetired, 0);
    const cleaned = await send(SOURCE_QQ);
    assert.equal(cleaned.metric.transportReason, 'prefix-changed');
    assert.ok(cleaned.metric.firstDifference >= 0);
    assert.equal(cleaned.metric.imagesDropped, 1);
    assert.equal(cleaned.metric.snapshotsRetired, 6);
    assert.doesNotMatch(JSON.stringify(cleaned.body), /input_image|turn-state-2/);
    assert.match(JSON.stringify(cleaned.body), /turn-state-8/);
    const old = agent.session.snapshotEvents().find(e => e.type === 'user/message' && e.data.id === 'test-input-2');
    assert.equal(old.data.content[1].offloaded, undefined);
    const next = await send(SOURCE_DESKTOP_PET);
    assert.equal(next.body.previous_response_id, 'reply-8');
    assert.equal(next.metric.imagesDropped, 0);
  });
}

test('工具执行、同轮续答和下轮跨设备仍逐步续传', async t => {
  const { send, calls, sends } = await fixture(t);
  await send(SOURCE_QQ, { pictures:[image('one')] });
  const answer = await send(SOURCE_ROOM_VOICE, { tool:true });
  assert.deepEqual(calls, ['fixture']);
  assert.equal(sends[1].previous_response_id, 'reply-1');
  assert.equal(answer.body.previous_response_id, 'reply-2');
  assert.equal(answer.metric.transportReason, 'continued');
  assert.match(JSON.stringify(answer.body.input), /fixture-result/);
  assert.equal((await send(SOURCE_DESKTOP_PET)).body.previous_response_id, 'reply-3');
});

test('DSH 0.4 真切换模型时保留原生通知，后续跨端请求继续沿用首个新模型响应', async t => {
  const { agent, send } = await fixture(t);
  const { installModelSelection } = await importDshPackage('dsh-agent');
  installModelSelection(agent.ctx);
  await send(SOURCE_QQ);
  agent.model.select({ ...route, model:'gpt-6.2-sol' });
  const switched = await send(SOURCE_DESKTOP_PET);
  assert.equal(switched.metric.transportReason, 'cold-connection');
  assert.match(JSON.stringify(switched.body.input), /model changed: .*gpt-6\.3-astra.*gpt-6\.2-sol/);
  const reply = await send(SOURCE_ROOM_VOICE);
  assert.equal(reply.metric.transportReason, 'continued');
  assert.equal(reply.body.previous_response_id, 'reply-2');
  assert.equal((await send(SOURCE_QQ)).body.previous_response_id, 'reply-3');
});

test('尚未通过 DSH 持久化确认时按全量发送，确认后自动恢复', async t => {
  const { send } = await fixture(t);
  await send(SOURCE_QQ);
  const second = await send(SOURCE_ROOM_VOICE, { flush:false });
  assert.equal(second.body.previous_response_id, undefined);
  assert.equal(second.metric.transportReason, 'unconfirmed-response');
  assert.equal((await send(SOURCE_DESKTOP_PET)).body.previous_response_id, 'reply-2');
});

test('DSH 0.4 追加规则和增量更新只追加新内容，不触发旧快照提前清理', async t => {
  const { agent, send } = await fixture(t);
  await send(SOURCE_QQ);
  agent.ctx.systemPrompt.section({ name:'optional-rule', order:2, text:() => 'extra static rule' });
  const next = await send(SOURCE_ROOM_VOICE);
  assert.equal(next.body.previous_response_id, 'reply-1');
  assert.match(JSON.stringify(next.body.input), /extra static rule/);
  assert.equal(next.metric.snapshotsRetired, 0);
  const changed = await send(SOURCE_DESKTOP_PET, { changeSystem:true });
  assert.equal(changed.body.previous_response_id, 'reply-2');
  assert.match(JSON.stringify(changed.body.input), /partner-changed/);
  assert.equal(changed.metric.snapshotsRetired, 0);
});

test('系统头真正替换时合并退出超龄图片和快照，无需再等图片批次', async t => {
  const { agent, send } = await fixture(t);
  await send(SOURCE_QQ, { pictures:[image('first')] });
  await send(SOURCE_QQ, { pictures:[image('second')] });
  await send(SOURCE_ROOM_VOICE);
  await send(SOURCE_ROOM_VOICE);
  const { session } = agent;
  const { seq } = session.surface.systemNodes[0];
  const original = session.eventAt(seq).data;
  const { createMessage } = await importDshPackage('dsh-llm');
  session.append('system/message', { ...original, message:createMessage({
    role:'system', source:original.message.source, content:[text('updated system head')]
  }) }, { surfaceOp:{ op:'replace', startSeq:seq, endSeq:seq }, sourceEventSeqs:[seq] });
  const rebuilt = await send(SOURCE_DESKTOP_PET);
  assert.match(JSON.stringify(rebuilt.body), /updated system head/);
  assert.equal(rebuilt.body.previous_response_id, undefined);
  assert.equal(rebuilt.metric.imagesDropped, 1);
  assert.equal(rebuilt.metric.snapshotsRetired, 4);
  assert.doesNotMatch(JSON.stringify(rebuilt.body), /base64,first/);
  assert.match(JSON.stringify(rebuilt.body), /base64,second/);
  const next = await send(SOURCE_QQ);
  assert.equal(next.body.previous_response_id, 'reply-5');
  assert.equal(next.metric.imagesDropped, 0);
});

test('空闲后在第一条新请求合并整理，追问可以看回同一渠道的图', async t => {
  const { send, conversation } = await fixture(t);
  conversation.imageTurns = 1;
  await send(SOURCE_QQ, { pictures:[image('before')] });
  await send(SOURCE_ROOM_VOICE);
  assert.equal((await send(SOURCE_DESKTOP_PET)).body.previous_response_id, 'reply-2');
  const base = performance.now();
  const fake = t.mock.method(performance, 'now', () => base + 11 * 60_000);
  const later = await send(SOURCE_QQ);
  assert.equal(later.metric.imagesDropped, 1);
  assert.equal(later.metric.snapshotsRetired, 3);
  assert.doesNotMatch(JSON.stringify(later.body), /input_image/);
  const follow = await send(SOURCE_QQ, { body:'之前那张图呢？' });
  assert.match(JSON.stringify(follow.body), /base64,before/);
  assert.equal((await send(SOURCE_ROOM_VOICE)).body.previous_response_id, 'reply-5');
  fake.mock.restore();
});

test('保留轮数热调，0 关闭按年龄退出，再开启时只清一次', async t => {
  const { send, conversation } = await fixture(t);
  conversation.imageTurns = 0;
  await send(SOURCE_QQ, { pictures:[image('before')] });
  for (let n = 2; n <= 6; n++) await send(SOURCE_ROOM_VOICE);
  const sweep = await send(SOURCE_DESKTOP_PET);
  assert.equal(sweep.metric.snapshotsRetired, 6);
  assert.equal(sweep.metric.imagesDropped, 0);
  assert.match(JSON.stringify(sweep.body), /base64,before/);
  conversation.imageTurns = 1;
  const reset = await send(SOURCE_ROOM_VOICE);
  assert.equal(reset.metric.imagesDropped, 1);
  assert.doesNotMatch(JSON.stringify(reset.body), /input_image/);
  assert.equal((await send(SOURCE_QQ)).body.previous_response_id, 'reply-8');
});

for (const bytes of [false, true]) {
  test('图片预算按出现次数计，优先保留新图且不会每轮反复清理，限制=' + (bytes ? '字节数' : '数量'), async t => {
    const { send, agent } = await fixture(t);
    const old = image('repeated');
    if (bytes) old.attachment.bytes = 8 * 1024 * 1024;
    const recent = image('newest');
    if (bytes) recent.attachment.bytes = 8 * 1024 * 1024;
    const count = bytes ? 1 : 32;
    await send(SOURCE_QQ, { pictures:Array(count).fill(old) });
    const full = await send(SOURCE_QQ, { pictures:[recent] });
    assert.equal(full.metric.imagesDropped, 1);
    assert.equal(full.metric.snapshotsRetired, 1);
    const payload = JSON.stringify(full.body.input);
    assert.match(payload, /base64,newest/);
    assert.equal(payload.split('base64,repeated').length, count);
    const resumed = await send(SOURCE_DESKTOP_PET);
    assert.equal(resumed.metric.imagesDropped, 0);
    assert.equal(resumed.metric.snapshotsRetired, 0);
    assert.equal(resumed.body.previous_response_id, 'reply-2');
    const first = agent.session.snapshotEvents().find(e => e.type === 'user/message' && e.data.id === 'test-input-1');
    assert.equal(first.data.content.some(b => b.offloaded), false);
  });
}

for (const large of [false, true]) {
  test('QQ 引用图切到房间时先按授权变成摘要，再核算图片预算和退出张数，大图=' + large, async t => {
    const { send } = await fixture(t);
    const ordinary = image('ordinary'), quoted = image('quoted');
    if (large) ordinary.attachment.bytes = quoted.attachment.bytes = 8 * 1024 * 1024;
    await send(SOURCE_QQ, { pictures:[ordinary] });
    const reply = await send(SOURCE_QQ, { quote:true, body:'引用原文', pictures:[quoted] });
    assert.match(JSON.stringify(reply.body), /base64,quoted/);
    const room = await send(SOURCE_ROOM_VOICE);
    assert.match(JSON.stringify(room.body), /引用摘要/);
    assert.doesNotMatch(JSON.stringify(room.body), /引用原文|base64,quoted/);
    assert.match(JSON.stringify(room.body), /base64,ordinary/);
    assert.equal(room.metric.imagesDropped, 1);
    assert.equal(room.metric.snapshotsRetired, large ? 1 : 2);
    assert.equal((await send(SOURCE_DESKTOP_PET)).body.previous_response_id, 'reply-3');
    const qq = await send(SOURCE_QQ);
    assert.equal(qq.body.previous_response_id, 'reply-4');
    assert.doesNotMatch(JSON.stringify(qq.body), /引用原文|base64,quoted/);
    assert.equal(qq.metric.snapshotsRetired, 0);
    assert.equal((await send(SOURCE_QQ)).body.previous_response_id, 'reply-5');
  });
}

test('跨端后旧资料只收起一次，再切 QQ 不改旧输入，新资料仍可首读和追问', async t => {
  const { send, agent } = await fixture(t);
  const q = SOURCE_QQ, d = SOURCE_DESKTOP_PET, r = SOURCE_ROOM_VOICE;
  const original = await send(q, { quote:true, body:'外部资料原文' });
  assert.match(JSON.stringify(original.body), /外部资料原文/);
  assert.equal((await send(q, { body:'接着说' })).body.previous_response_id, 'reply-1');
  const left = await send(d);
  assert.equal(left.metric.transportReason, 'prefix-changed');
  assert.match(JSON.stringify(left.body), /引用摘要/);
  assert.doesNotMatch(JSON.stringify(left.body), /外部资料原文/);
  const next = [q,d,r,q,d,q,r];
  for (const [i, kind] of next.entries()) {
    const out = await send(kind, { sameSnapshot:true });
    assert.equal(out.body.previous_response_id, 'reply-' + (i + 3));
    assert.doesNotMatch(JSON.stringify(out.body), /外部资料原文/);
    assert.equal(out.metric.snapshotsRetired,0);
  }
  const second = await send(q,{ quote:true, body:'另一份新资料' });
  assert.match(JSON.stringify(second.body), /另一份新资料/);
  assert.equal(second.body.previous_response_id,'reply-10');
  const follow = await send(q,{body:'那它呢？'});
  assert.equal(follow.body.previous_response_id,'reply-11');
  const away = await send(r);
  assert.doesNotMatch(JSON.stringify(away.body), /外部资料原文|另一份新资料/);
  assert.equal(away.metric.documentsCollapsed,1);
  assert.equal(left.metric.documentsCollapsed,1);
  assert.equal((await send(q)).body.previous_response_id,'reply-13');
  assert.equal(agent.session.snapshotEvents().find(e => e.data?.id === 'test-input-1').data.content[0].text, '外部资料原文');
});

test('QQ 续读结果只跟随所授权的这段 QQ 对话，离开后不因再次切换而翻回原文', async t => {
  const { send, sends } = await fixture(t, { toolName:'read_inbox_doc' });
  const q = SOURCE_QQ, d = SOURCE_DESKTOP_PET;
  await send(q,{body:'请读一下', tool:true});
  assert.match(JSON.stringify(sends[1].input),/fixture-result/);
  assert.equal((await send(q,{body:'再详细一点'})).body.previous_response_id,'reply-2');
  const away=await send(d);
  assert.doesNotMatch(JSON.stringify(away.body.input),/fixture-result/);
  assert.match(JSON.stringify(away.body.input),/文档读取结果已省略/);
  assert.equal((await send(q)).body.previous_response_id,'reply-4');
  assert.equal((await send(d)).body.previous_response_id,'reply-5');
});

test('QQ 跨端后追问已折叠资料中的图，不得把更早的普通图当成上一张', async t => {
  const { send } = await fixture(t);
  await send(SOURCE_QQ, { pictures:[image('unrelated')] });
  await send(SOURCE_QQ, { quote:true, pictures:[image('in-document')] });
  await send(SOURCE_ROOM_VOICE);
  for (let i = 0; i < 6; i++) await send(SOURCE_DESKTOP_PET);
  const question = await send(SOURCE_QQ, { body:'刚才那张图里写了什么' });
  assert.doesNotMatch(JSON.stringify(question.body.input), /base64,unrelated|base64,in-document/);
  assert.equal(question.body.previous_response_id, 'reply-9');
});

for (const bytes of [false, true]) {
  test('仅工具续读包含图片时，仍沿用 SIWC 图片预算，限制=' + (bytes ? '字节数' : '数量'), async t => {
    const first = image('oldest'), last = image('newest');
    if (bytes) first.attachment.bytes = last.attachment.bytes = 8 * 1024 * 1024;
    const { send } = await fixture(t, { toolName:'read_inbox_doc',
      execute:() => [text('【文档 history:1】'), ...Array(bytes ? 1 : 32).fill(first), last] });
    await send(SOURCE_QQ, { quote:true, pictures:[image('embedded')] });
    await send(SOURCE_DESKTOP_PET);
    const out = await send(SOURCE_QQ, { body:'重新读图', tool:true });
    const payload = JSON.stringify(out.body.input);
    assert.equal(payload.split('base64,oldest').length - 1, bytes ? 0 : 31);
    assert.match(payload, /base64,newest/);
    assert.doesNotMatch(payload, /base64,embedded/);
  });
}

test('无效续读不给面板误报已恢复原文', async t => {
  const { send } = await fixture(t, { toolName:'read_inbox_doc',
    execute:() => [text('文档不可用、已过期或不属于当前会话。')] });
  await send(SOURCE_QQ);
  const answer = await send(SOURCE_QQ, { tool:true });
  assert.equal(answer.metric.documentsRestored,0);
  assert.match(JSON.stringify(answer.body), /文档不可用/);
});

test('保留刚续读的长段供紧接着的 QQ 追问，跨端后不再翻回', async t => {
  const middle = '需要再次辨认的中段细节';
  const reply = text('【文档 history:8】' + '前'.repeat(3200) + middle + '后'.repeat(3200));
  const { send, agent } = await fixture(t, { toolName:'read_inbox_doc', execute:() => [reply], clock:true });
  await send(SOURCE_QQ, { quote:true });
  await send(SOURCE_DESKTOP_PET);
  const read = await send(SOURCE_QQ, { tool:true });
  assert.match(JSON.stringify(read.body.input),new RegExp(middle));
  const follow = await send(SOURCE_QQ, { body:'中间那段再解释一下？' });
  assert.equal(follow.body.previous_response_id,'reply-4');
  const visible = () => agent.session.surface.nodes.map(seq => agent.session.eventAt(seq))
    .find(e => e.type === 'tool/result').data.message.content.map(b => b.text).join('');
  assert.ok(visible().includes(middle));
  const away = await send(SOURCE_ROOM_VOICE);
  assert.doesNotMatch(JSON.stringify(away.body.input),new RegExp(middle));
  assert.ok(!visible().includes(middle));
  assert.equal((await send(SOURCE_QQ)).body.previous_response_id,'reply-6');
});

test('长资料续读后立刻切端，随后清理已折叠回执不应再次破坏前缀', async t => {
  const reply = text('【文档 history:9】' + '中段合成图文'.repeat(1100));
  const { send } = await fixture(t, { toolName:'read_inbox_doc', execute:() => [reply] });
  await send(SOURCE_QQ, { tool:true });
  const away = await send(SOURCE_ROOM_VOICE);
  assert.equal(away.metric.documentsCollapsed, 1);
  assert.doesNotMatch(JSON.stringify(away.body.input), /中段合成图文/);
  const back = await send(SOURCE_QQ);
  assert.equal(back.body.previous_response_id, 'reply-3');
  assert.equal(back.metric.snapshotsRetired,0);
  assert.equal((await send(SOURCE_DESKTOP_PET)).body.previous_response_id, 'reply-4');
});


for (const mixed of [false, true]) test('普通长工具结果变化时仍然整理快照，混合已折叠文档=' + mixed, async t => {
  const { send } = await fixture(t, { toolName:mixed ? ['read_inbox_doc','fixture'] : 'fixture',
    execute:exec => [text((exec.name === 'fixture' ? '普通长结果' : '折叠的原文').repeat(1300))] });
  await send(SOURCE_QQ, { tool:true });
  const follow = await send(SOURCE_ROOM_VOICE);
  if (mixed) {
    assert.equal(follow.metric.documentsCollapsed,1);
    assert.doesNotMatch(JSON.stringify(follow.body.input), /折叠的原文/);
    assert.match(JSON.stringify(follow.body.input), /普通长结果/);
  } else assert.equal(follow.body.previous_response_id,'reply-2');
  const sweep = await send(SOURCE_DESKTOP_PET);
  assert.equal(sweep.body.previous_response_id,undefined);
  assert.ok(sweep.metric.snapshotsRetired > 0);
  assert.doesNotMatch(JSON.stringify(sweep.body.input), /折叠的原文/);
  assert.equal((await send(SOURCE_QQ)).body.previous_response_id,'reply-4');
});
