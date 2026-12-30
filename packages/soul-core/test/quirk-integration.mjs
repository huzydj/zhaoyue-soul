// Registered by siwc-routing.mjs to reuse its real DSH session and owner ingress.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { importDshPackage } from '../../shared/hostdeps.mjs';
import { test } from 'node:test';
import { changeQuirkPack, loadPacks, quirkDir } from '../../shared/quirk-store.mjs';
import { resolveOrCreatePerson } from '../lib/storage/people.js';
import { addMemoryAndWork, memory, mountOwnerRecall, story, word, work } from './owner-recall-fixture.mjs';
import { localHint, roomHint } from '../../shared/channel-hints.mjs';
import { consumeSiwcStep } from '../lib/siwc-gate.js';
import { handleQuirkRoute } from '../lib/panel/routes/quirks.js';

const context = request => {
  // DSH retains earlier context messages and omits an identical refresh.
  const m = request.messages.findLast(m => m.source?.kind === 'runtime-context');
  return m.content.map(block => block.text).join('\n');
};
const web = (f, body) => f.speak({ kind:'user', rpcId:randomUUID() }, { body });

async function setup(t, biliFixture, { seed = true } = {}) {
  const f = await biliFixture(t);
  const { state, cfg } = f;
  state.reply = '[不回]';
  state.toolCalls = 0;
  cfg.ownerBrain = { route:'api' };
  cfg.tools = { sessionAllow:'master' };
  return { ...f, ...await mountOwnerRecall(t, f, seed) };
}

// The base fixture stops at the DSH guard. For a permitted save_quirk, also
// dispatch through the live execution hook and invoke the registered tool.
async function enableLearning(t, f) {
  f.state.executeTool = async exec => {
    if (exec.name !== f.tool.name) return;
    assert.ok(exec.toolStep.declares(f.tool));
    return f.agent.ctx.waterfall('tools/execute', exec, async () => {
      const value = await f.tool.execute(exec.arguments, exec);
      return { content: [{ type:'text', text:value }], isError:false };
    });
  };
  t.after(() => { delete f.state.executeTool; });
  f.cfg.ownerBrain = { route:'siwc' };
  return async (text, args) => {
    let pending = true;
    f.state.wireAdapter = { async *stream(options) {
      assert.ok(consumeSiwcStep(f.service, options));
      if (pending) {
        pending = false;
        yield { type:'block-start', index:0, blockType:'tool-call' };
        yield { type:'block-end', index:0, block:{ type:'tool-call', id:randomUUID(),
          name:'save_quirk', arguments:JSON.stringify(args) } };
      } else {
        yield { type:'block-start', index:0, blockType:'text' };
        yield { type:'text-delta', index:0, text:'记住了。' };
        yield { type:'block-end', index:0, block:{type:'text',text:'记住了。'} };
      }
      yield { type:'finish',reason:{ kind:'stop' } };
    } };
    const requests = await web(f,text);
    f.state.wireAdapter = undefined;
    assert.equal(requests.length, 2);
    assert.deepEqual(f.denied, []);
    assert.match(requests[1].messages.findLast(m => m.role === 'tool').content[0].text, /已记下/);
    await f.gateway.quirks.sync();
  };
}

export function registerQuirkIntegration({ biliFixture, qq, room, desktop }) {
  test('词包贯通：五个主人入口都在真实 DSH 请求中复用当轮向量，B 站只读', async t => {
    const f = await setup(t, biliFixture);
    const { gateway, agent, root, calls, receive, state, speak, denied } = f;
    addMemoryAndWork(gateway.db);
    gateway.channel = { selfId:'321', connected:true, send:async () => 'synthetic' };
    gateway.roomVoiceVerified = (key,id) => key === agent.id && id === room.rpcId;
    gateway.desktopPetVerified = (key,id,text,turn) => key === agent.id && id === desktop.rpcId &&
      text === localHint + '\n' + story && Number.isInteger(turn);
    root.on('agent/inbox/claimed', ({ message }) => {
      if (message.id === desktop.rpcId) gateway.soul.beginDesktopPetTurn(agent.id, story, message.id);
      if (message.id === room.rpcId) gateway.soul.beginRoomVoiceTurn(agent.id, story, message.id);
    });
    const person = resolveOrCreatePerson(gateway.db, {
      qqUin:qq.userId, masterQqUin:qq.userId, nickname:'fixture', nowMs:Date.now()
    });
    const projected = new Map();
    for (const source of ['bili', qq, desktop, room, 'web']) {
      const label = source.kind ?? source;
      if (source === qq) gateway.soul.beginTurn(agent.id, {
        channel:'qq-private', channelId:qq.channelId, recallInboundId:qq.messageId,
        speakers:[{ person, userId:qq.userId, text:story }]
      });
      if (source === 'bili') {
        state.forceTool = 'blocked-learn';
        state.toolName = 'save_quirk';
      }
      const incoming = (source === desktop ? localHint + '\n' : source === room ? roomHint + '\n' : '') + story;
      const [request] = await (source === 'bili' ? receive(story) : source === 'web' ? web(f,story) : speak(source,{body:incoming}));
      if (source === room) gateway.soul.clearRoomVoiceTurn(agent.id);
      if (source === desktop) gateway.soul.clearDesktopPetTurn(agent.id);
      assert.deepEqual(calls.vectors.splice(0), [[story]], label);
      assert.ok(request.tools.some(tool => tool.name === 'save_quirk'), label);
      const body = context(request);
      assert.equal(body.includes(localHint), source === desktop, label);
      assert.equal(body.includes(roomHint), source === room, label);
      if (source === desktop || source === room)
        projected.set(source.rpcId, (source === desktop ? '[桌宠] ' : '[房间语音] ') + story);
      for (const [id, expected] of projected)
        assert.equal(request.messages.find(m => m.id === id)?.content[0].text, expected, label);
      assert.equal(body.split(word.meaning).length - 1, 1, label);
      assert.ok(body.includes(memory), label + ' missing private recall');
      assert.ok(body.includes(work), label + ' missing work recall');
      assert.equal(calls.ranks.length, 1, label + ' more than one rerank');
      const ranked = calls.ranks.shift();
      assert.ok(ranked.some(text => text.includes(memory)));
      if (source !== room) assert.ok(ranked.some(text => text.includes(work)));
      assert.ok(!ranked.some(text => text.includes(word.meaning)));
    }
    assert.deepEqual(denied.map(call => call.name), ['save_quirk']);
    assert.equal(state.toolCalls, 0);
    assert.equal(loadPacks().rows.length, 1);
  });

  test('词包贯通：桥拒绝、混入其他来源和召回期间取消的桌宠输入不携带主人上下文', async t => {
    for (const mode of ['no receipt', 'changed body', 'mixed first', 'mixed last', 'revoked', 'cleared']) {
      await t.test(mode, async t => {
        const { gateway, root, agent, speak, calls } = await setup(t, biliFixture);
        const body = localHint + '\n' + story;
        let active = mode !== 'no receipt';
        gateway.desktopPetVerified = (key,id,text,turn) => active && key === agent.id && id === desktop.rpcId &&
          text === body && Number.isInteger(turn);
        const claims = [];
        root.on('agent/inbox/claimed', ({ message, turn }) => {
          claims.push(turn);
          if (message.id === desktop.rpcId)
            gateway.soul.beginDesktopPetTurn(agent.id, mode === 'changed body' ? '其他文本' : story, message.id);
        });
        calls.onEmbed = () => {
          if (mode === 'revoked') active = false;
          if (mode === 'cleared') gateway.soul.clearDesktopPetTurn(agent.id);
        };
        const foreign = { ...qq, userId:'45678', channelId:'private:45678', speakers:[{userId:'45678'}] };
        if (mode.startsWith('mixed')) {
          const { freezeMessage, createUserMessage } = await importDshPackage('dsh-llm');
          agent.inject(mode === 'mixed first'
            ? createUserMessage({source:foreign,content:[{type:'text',text:'其他人的消息'}]})
            : freezeMessage({ id:desktop.rpcId,source:desktop,role:'user',content:[{type:'text',text:body}] }));
        }
        const requests = mode === 'mixed last' ? await speak(foreign, {body:'其他人的消息'}) : await speak(desktop, {body});
        if (mode.startsWith('mixed')) assert.deepEqual(claims, [1,1]);
        assert.deepEqual(calls.vectors, ['revoked', 'cleared'].includes(mode) ? [[story]] : []);
        assert.equal(requests.length, 0);
      });
    }
  });

  test('词包贯通：增量嵌入失败仍能使用已就绪词条，失败项保留关键词', async t => {
    const f = await setup(t, biliFixture);
    const index = f.gateway.quirks;
    changeQuirkPack(quirkDir(), 'save', { name:'捧场', meaning:'给朋友鼓劲', triggers:['来撑腰'] });
    f.calls.unavailable = true;
    await index.sync();
    f.calls.unavailable = false;
    assert.equal(index.status('meme:捧场'), 'unavailable');
    assert.equal(index.status('meme:破绷'), 'ready');
    const n = f.calls.vectors.length;
    assert.match(context((await web(f,story))[0]), /梗·破绷/);
    assert.match(context((await web(f,'朋友们都来撑腰了！'))[0]), /梗·捧场/);
    assert.equal(f.calls.vectors.length, n + 2);
    await index.sync(true);
    assert.equal(index.status('meme:捧场'), 'ready');
  });

  test('词包贯通：桌宠和房间短句沿用上文，桥接说明不参与关键词匹配', async t => {
    for (const [source, hint] of [[desktop,localHint], [room,roomHint]]) {
      await t.test(source.kind, async t => {
        const f = await setup(t, biliFixture);
        const { agent, gateway, root } = f;
        const short = '然后呢';
        const body = hint + '\n' + short;
        gateway.roomVoiceVerified = (key,id) => key === agent.id && id === room.rpcId;
        gateway.desktopPetVerified = (key,id,text) => key === agent.id && id === desktop.rpcId && text === body;
        root.on('agent/inbox/claimed', ({ message }) => {
          if (message.id === desktop.rpcId) gateway.soul.beginDesktopPetTurn(agent.id, short, message.id);
          if (message.id === room.rpcId) gateway.soul.beginRoomVoiceTurn(agent.id, short, message.id);
        });
        changeQuirkPack(quirkDir(), 'save', { name:'误触发', meaning:'来自控制前缀', triggers:['授权主机','自然口语'] });
        await gateway.quirks.sync();
        // No vector candidates. Only the preceding human message contains the keyword.
        f.cfg.retrieval.topK = 0;
        await web(f,'她还在努力憋笑呢。');
        const [request] = await f.speak(source, { body });
        const text = context(request);
        assert.match(text, /梗·破绷/);
        assert.doesNotMatch(text, /梗·误触发/);
        assert.equal(request.messages.findLast(m => m.id === source.rpcId).content[0].text,
          (source === desktop ? '[桌宠] ' : '[房间语音] ') + short);
        assert.equal(text.split(hint).length, 2);
        assert.ok(!text.includes(source === desktop ? roomHint : localHint));
        assert.equal(agent.session.snapshotEvents().find(e => e.type === 'user/message' && e.data.id === source.rpcId)
          .data.content[0].text, body);
      });
    }
  });

  test('词包贯通：DSH 真实执行 save_quirk，补充词条和面板停用均改变下一轮提示', async t => {
    const f = await setup(t, biliFixture, { seed:false });
    const teach = await enableLearning(t, f);
    await teach('破绷就是被逗得没忍住笑。', { intent:'definition', ...word });
    const ask = async () => context((await web(f,story))[0]);
    assert.match(await ask(), /梗·破绷/);
    const hint = '只在轻松的反转后接话';
    await teach('刚才笑场该说破绷，不是破防。', {intent:'correction', name:word.name, howToPlay:hint});
    assert.ok((await ask()).includes(hint));
    const state = loadPacks();
    assert.equal(state.rows.length, 1);
    const { file, kind, id } = state.rows[0];
    const body = JSON.stringify({ file, kind, id, revision:state.revision, enabled:false });
    const res = await handleQuirkRoute('POST', '/quirks/enable', Readable.from([Buffer.from(body)]),
      (code, data) => ({code,data}), f.gateway);
    assert.equal(res.code, 200);
    assert.ok(!(await ask()).includes(word.meaning));
    assert.equal(f.calls.vectors.filter(batch => batch.includes(story)).length, 3);
    assert.equal(f.calls.vectors.filter(batch => batch[0].startsWith(word.meaning)).length, 1);
  });

  for (const source of [desktop, room]) {
    test('词包冷却等待本地桥确认，模型输出不等同于送达 · ' + source.kind, async t => {
      const f = await setup(t, biliFixture);
      const { gateway, agent, root, speak, state } = f;
      const isRoom = source === room;
      const body = (isRoom ? roomHint : localHint) + '\n' + story;
      gateway.roomVoiceVerified = (key, id) => key === agent.id && id === room.rpcId;
      gateway.desktopPetVerified = (key, id, text, turn) => key === agent.id && id === desktop.rpcId &&
        text === body && Number.isInteger(turn);
      root.on('agent/inbox/claimed', ({ message }) => {
        if (message.id !== source.rpcId) return;
        if (isRoom) gateway.soul.beginRoomVoiceTurn(agent.id, story, message.id);
        else gateway.soul.beginDesktopPetTurn(agent.id, story, message.id);
      });
      state.reply = '破绷了。';
      const [request] = await speak(source, { body });
      assert.ok(context(request).includes(word.meaning));
      if (isRoom) gateway.soul.clearRoomVoiceTurn(agent.id);
      else gateway.soul.clearDesktopPetTurn(agent.id);
      state.reply = '嗯。';
      assert.ok(context((await web(f, '他还在憋笑呢'))[0]).includes(word.meaning));
      gateway.soul.confirmLocalReply(agent.id, '破绷了。', 1);
      assert.ok(!context((await web(f, '还没憋笑成功'))[0]).includes(word.meaning));
    });
  }

  test('词包冷却认已完成的 Web 回答', async t => {
    const f = await setup(t, biliFixture);
    f.state.reply = '破绷了。';
    assert.ok(context((await web(f, story))[0]).includes(word.meaning));
    f.state.reply = '嗯。';
    assert.ok(!context((await web(f, '她又憋笑了'))[0]).includes(word.meaning));
  });

  for (const delivery of ['partial', 'unknown', 'retry', 'bili', 'bili-sent', 'sent']) {
    test('词包冷却跟随渠道回执，不能把草稿当成已发送 · ' + delivery, async t => {
      const f = await setup(t, biliFixture);
      const { gateway, state, agent, cfg } = f;
      const attempts = [];
      const send = async (_target, content) => {
        attempts.push(content);
        if (delivery === 'retry' && attempts.length === 1) throw Error('QQ 未连接');
        if (delivery === 'bili') throw Error('offline');
        return delivery === 'unknown' || (delivery === 'partial' && attempts.length === 2) ? 'unknown' : 123;
      };
      cfg.behavior = { outFilter:{ enabled:false } };
      gateway.channel = { selfId:'321', connected:true, send };
      gateway.bili.send = send;
      const log = gateway.log;
      gateway.log = (level, msg) => {
        if (delivery !== 'bili' || !msg?.endsWith('失败：offline')) log(level, msg);
      };
      const sent = [];
      const deliver = gateway.sendReply.bind(gateway);
      gateway.sendReply = (...args) => { const p = deliver(...args); sent.push(p); return p; };
      state.reply = (delivery === 'partial' ? '真有意思。\n\n' : '') + '这下真的破绷了！';
      if (delivery.startsWith('bili')) await f.receive(story);
      else {
        const person = resolveOrCreatePerson(gateway.db, {
          qqUin:qq.userId, masterQqUin:qq.userId, nickname:'fixture', nowMs:Date.now()
        });
        await gateway.dispatch(qq.channelId, [{person, m:{...qq, text:story, images:[]}}]);
        await agent.whenIdle();
      }
      await Promise.all(sent);
      assert.equal(attempts.length, delivery === 'partial' ? 2 : 1);
      state.reply = '我知道啦。';
      const offered = async text => context((await web(f, text))[0]).includes(word.meaning);
      assert.equal(await offered('那个人一直在憋笑呢'), !delivery.endsWith('sent'));
      if (delivery === 'retry') {
        await gateway.outbox.flush({ force: true });
        assert.equal(attempts.length, 2);
        assert.equal(await offered('他还在憋笑呢'), false);
      }
    });
  }

  test('词包贯通：只为实际说过的梗冷却，向量失效时关键词照常使用', async t => {
    const f = await setup(t,biliFixture);
    const ask = async text => {
      const [request] = await web(f,text);
      return context(request).split(word.meaning).length - 1;
    };
    const direct = '那个人一直在憋笑呢';
    assert.equal(await ask(story),1);
    f.state.reply = '这下真的破绷了！';
    assert.equal(await ask(direct),1);
    f.state.reply = '我听着呢。';
    assert.equal(await ask(story),0);
    assert.equal(await ask(direct),0);
    assert.equal(await ask(story),1);
    f.calls.unavailable = true;
    assert.equal(await ask(story),0);
    assert.equal(await ask(direct),1);
    assert.deepEqual(f.calls.vectors, [story,direct,story,direct,story,story,direct].map(v=>[v]));
  });
}
