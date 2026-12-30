import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTurnChoices, stickerCatalog } from '../lib/prompt-stability.js';
import { matchLore } from '../lib/worldinfo.js';

const session = (query, channelId = 'private:123') => ({channelId, speakers:[{query}]});
const claim = turn => ({turn, human:true, audience:'private:123'});

test('probability is sampled per claim and entry, without freezing edits or disabled lore', t => {
  const turnChoices = createTurnChoices();
  const current = claim(1);
  const who = session('壁挂孔');
  const controller = new AbortController();
  const input = {agent:{}, signal:controller.signal};
  const entry = {keys:['壁挂孔'],content:'靠左',probability:50};
  const run = (c, text = '壁挂孔') => matchLore([entry], text, {random:turnChoices(input,c,who).draw});
  const rng = t.mock.method(Math, 'random', () => 0.1);
  assert.equal(run(current)[0].content, '靠左');
  rng.mock.mockImplementation(() => 0.9);
  entry.content = '靠右';
  assert.equal(run(current)[0].content, '靠右');
  assert.equal(run(current, '午饭').length, 0);
  entry.disabled = true;
  assert.equal(run(current).length, 0);
  entry.disabled = false;
  assert.equal(rng.mock.callCount(), 1);
  assert.equal(run(claim(1)).length, 0);
  assert.equal(rng.mock.callCount(), 2);
  controller.abort();
  assert.equal(turnChoices(input, current, who), undefined);
});

test('telemetry follow-up is scoped to next turn, agent, time and channel', t => {
  const choices = createTurnChoices();
  const arg = {agent:{},signal:new AbortController().signal};
  let clock = 1000;
  t.mock.method(Date,'now',()=>clock);
  const q = (turn, words, channel, input=arg) => choices(input,claim(turn),session(words,channel)).detail;
  assert.equal(q(1,'你服务器热不热'), true);
  assert.equal(q(2,'那现在呢？',undefined,{...arg,agent:{}}), false);
  assert.equal(q(2,'那现在呢？'), true);
  assert.equal(q(3,'现在呢'), false);
  assert.equal(q(4,'CPU呢'), true);
  assert.equal(q(5,'现在呢','room:master'), false);
  assert.equal(q(6,'你主机的风扇'), true);
  clock += 120000;
  assert.equal(q(7,'现在呢'), false);
  assert.equal(q(8,'房间温度多少'), false);
});

test('ordinary QQ keeps spontaneous feeling lookup, exact file lists and tags remain available on demand', () => {
  const opts = {entries:[{file:'a.gif',tags:['开心']}],extraImages:['work/p.jpg'],where:'qq',ownerQq:true};
  const normal = stickerCatalog({...opts,text:'晚安'}).join('');
  assert.match(normal, /@感觉/);
  assert.doesNotMatch(normal, /a\.gif/);
  assert.match(normal, /work\/p\.jpg/);
  // Auto-inserted photo markers must not falsely dump the full sticker catalog.
  assert.doesNotMatch(stickerCatalog({...opts,text:'【图片】（第1张）'}).join(''), /a\.gif/);
  assert.doesNotMatch(stickerCatalog({...opts,text:'【图片】 情头'}).join(''), /a\.gif/);
  for (const extra of [{text:'发一张可爱的'}, {text:'看这张图片'}, {text:'有什么表情'}, {stickerIn:true}, {ownerQq:false}]) {
    assert.match(stickerCatalog({...opts,...extra}).join(''), /_stickers\/a\.gif（开心）/);
  }
  assert.deepEqual(stickerCatalog({entries:[]}), []);
});
