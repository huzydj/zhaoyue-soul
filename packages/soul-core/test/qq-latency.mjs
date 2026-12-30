import { InboundState } from '../lib/inbound-state.js';
import { MessageHistory } from '../lib/message-history.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ChatGateway } from '../lib/gateway.js';
import { FishSubscription } from '../lib/siwc-provider.js';
import { registerSiwc, consumeSiwcStep } from '../lib/siwc-gate.js';
import { QqTiming, timingFor, timingTag } from '../lib/qq-timing.js';

const model = { provider:'openai', model:'gpt-6.2-sol', reasoningEffort:'high' };
const catalog = [{id:model.model,reasoning:{efforts:[{id:'high'},{id:'medium'}]}}];
function service(refreshModels) {
  return Object.assign(Object.create(FishSubscription.prototype), {
    enabled:true, connected:true, generation:1, connection:'local', catalogUntil:0, cooldownUntil:0,
    lifetime:new AbortController(), store:{connection:async()=>({id:'local'})},
    adapter:{refreshModels, resetConnections(){},clearModels(){}}
  });
}
test('OneBot → decide → enqueue, preheat once only on active live owner and preserve the timer', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  let warm=0;
  t.after(registerSiwc({warmCatalog(){warm++;}}));
  const user='12345678', channel='private:'+user, binding={status:'active',channel_id:channel,session_id:'local'};
  const sent=[];
  const gw=Object.assign(Object.create(ChatGateway.prototype),{
    masterQq:()=>user, getConfig:()=>({}), qqConfig:()=>({enabled:true,batchMs:3000,replyWindowMinutes:10}),
    channel:{selfId:'999',isFriend:()=>true}, db:{prepare:()=>({get(){},run(){}})},
    ownerAnchorSession:()=>binding,chatForSession:()=>binding,chatModelFor:()=>model,
    history: new MessageHistory(),inbound: new InboundState(),
    cursorOf:()=>null, advanceCursor(){}, handleCommand:()=>false,
    soul:{resolvePerson:()=>({})},isPaused:()=>false,reactTo(){},note(){},dispatch:async(...args)=>sent.push(args),
  });
  const receive=(n,id=user,backfill=false)=>gw.onEvent({post_type:'message',message_type:'private',sub_type:'friend',
    user_id:id,message_id:n,message:'合成消息',time:Math.floor(Date.now()/1000)}, {backfill});
  await receive(1);await receive(2);await receive(3,'555');
  assert.equal(warm,1);
  assert.equal(sent.length,0);
  t.mock.timers.tick(21000);
  assert.equal(sent.length,2);
  assert.equal(sent.find(([ch])=>ch===channel)[2].values.n,2);
  assert.equal(sent.find(([ch])=>ch!==channel)[2],undefined);
  await receive(4,user,true);t.mock.timers.tick(21000);
  assert.equal(sent.at(-1)[2],undefined);
  binding.status='inactive';
  await receive(5);t.mock.timers.tick(21000);
  binding.status='active';gw.chatModelFor=()=>({...model,reasoningEffort:'medium'});
  await receive(6);t.mock.timers.tick(21000);
  assert.equal(warm,2);
  gw.chatModelFor=()=>({...model,provider:'other'});
  await receive(7);t.mock.timers.tick(21000);
  assert.equal(warm,2);
});

test('cold concurrent catalog check joins once; a hot or disabled subscription does not fetch the directory again',async()=>{
  const pending=Promise.withResolvers();
  let calls=0;
  const s=service(()=>{calls++;return pending.promise;});
  s.enabled=false;s.warmCatalog();assert.equal(s.warming,undefined);
  s.enabled=true;s.warmCatalog();s.warmCatalog();
  const trace=new QqTiming(performance.now(),1);
  const ready=s.ready(undefined,trace);
  assert.ok('warmJoin' in trace.values);
  pending.resolve(catalog);
  assert.equal(await ready,true);
  s.warmCatalog();
  assert.equal(await s.ready(),true);
  assert.equal(calls,1);
  assert.equal(consumeSiwcStep(s,{signal:new AbortController().signal}),false);
});

test('speculative failure cannot trip cooldown or disable the verified route',async()=>{
  for(const joined of [false,true]){
    let calls=0;
    const s=service(async()=>{if(!calls++)throw Error('offline');return catalog;});
    s.warmCatalog();
    if(!joined) await s.warming.result;
    assert.equal(await s.ready(),true);
    assert.equal(calls,2);
    assert.equal(s.cooldownUntil,0);
  }
});
test('staged catalog is not a grant, and cannot survive revocation or replace live scope checks',async()=>{
  const s=service(async()=>catalog);
  s.warmCatalog();await s.warming.result;
  assert.ok(!s.modelReady);
  const trace=new QqTiming(performance.now(),1);
  assert.equal(await s.ready(undefined,trace),true);
  assert.ok('warmHit' in trace.values);
  s.catalogUntil=0;
  s.warmCatalog();
  const ready=s.ready();
  s.reset();
  assert.equal(await ready,false);
  assert.equal(s.modelReady,false);
  assert.equal(s.warming,undefined);
  assert.equal(await s.ready(),false);
});

test('trace never logs payload, distinguishes progress, first QQ ack and final completion',()=>{
  const st={}, id='secret-id';
  let at=0, lines=[];
  const tr=new QqTiming(0,2,()=>at);
  tr.open(id);
  QqTiming.claim('foreign',st);assert.equal(st.qqTiming,undefined);
  QqTiming.claim(id,st);assert.equal(st.qqTiming,tr);
  const signal=new AbortController().signal;
  tr.bind(signal);assert.equal(timingFor(signal),tr);
  tr.mark('secret-content');
  tr.event('step/start',{});
  tr.event('assistant/message',{usage:{inputTokens:100,cacheReadTokens:22},message:{source:{provider:'chatgpt-siwc'},text:'secret-content'}});
  tr.mark('progress',4500);tr.mark('first',7000);tr.mark('first',8000);at=9500;
  tr.close(true,x=>lines.push(x));tr.close(false,x=>lines.push(x));
  assert.equal(lines.length,1);assert.doesNotMatch(lines[0],/secret/);
  const row=JSON.parse(lines[0].slice(timingTag.length));
  assert.deepEqual([row.input,row.route,row.progress,row.first,row.done,row.outcome],[122,'siwc',4500,7000,9500,'sent']);
});

import { makeBgeWarmup } from '../lib/qq-bge.js';
test('local BGE preheat is empty, rate limited and skips other endpoints, disabled or resident models', async()=>{
  const cfg={enabled:true,baseURL:'http://127.0.0.1:11434/v1',model:'bge-m3',apiKey:'secret'};
  const calls=[],status={};
  const warm=makeBgeWarmup(async (...args)=>{
    calls.push(args);
    return args[0]?{model:'bge-m3',embeddings:[]}:{models:[]};
  });
  for(const change of [{enabled:false},{baseURL:'https://example.com/v1'},{model:'another'}])
    await warm({...cfg,...change});
  await Promise.all([warm(cfg,status),warm(cfg)]);
  await warm(cfg);
  assert.deepEqual(calls,[[false,{hostname:'127.0.0.1',port:11434}],[true,{hostname:'127.0.0.1',port:11434}]]);
  assert.deepEqual(status,{started:true,ready:true});
  const customCalls=[];
  await makeBgeWarmup(async (...args)=>{ customCalls.push(args); return {models:[]}; })({
    ...cfg, baseURL:'http://127.0.0.1:11436/v1', model:'BAAI/bge-m3',
  });
  assert.deepEqual(customCalls,[[false,{hostname:'127.0.0.1',port:11436}],[true,{hostname:'127.0.0.1',port:11436}]]);
  const resident={};
  await makeBgeWarmup(async load=>{
    assert.equal(load,false);
    return {models:[{name:'bge-m3:latest'}]};
  })(cfg,resident);
  assert.equal(resident.resident,true);
  await makeBgeWarmup(async()=>{throw Error('down');})(cfg);
});

import { parseTiming, report } from '../lib/qq-latency-report.js';
import { buildLiveSnapshot } from '../lib/panel/host.js';
test('pressure connection and cold catalog timings stay separate and do not invent values for old traces', () => {
  const old = { n:1, steps:1, first:5000, pressure:1000, pressureEnd:1004 };
  const out = report([old, {
    ...old, pressureEnd:3008, pressureConnection:1002, pressureConnectionEnd:2900,
    pressureCatalog:2902, pressureCatalogEnd:3006,
  }]);
  assert.match(out, /压缩检查（可重叠） +2 +1006 +2008/);
  assert.match(out, /压缩检查内的订阅连接校验 +1 +1898 +1898/);
  assert.match(out, /压缩检查内的订阅目录等待 +1 +104 +104/);
  assert.match(out, /最长压缩检查 2008 毫秒，订阅连接校验 1898 毫秒，订阅目录等待 104 毫秒/);
  assert.match(report([old]), /最长压缩检查 4 毫秒\n/);
  assert.doesNotMatch(report([old]), /压缩检查内/);
});

test('QQ 统计同时展示中断、暂存和续接，未知不算失败，旧日志没有段数就不推算',()=>{
  const rows = [
    {outcome:'partial',confirmedParts:1,deferredParts:2,interrupted:500},
    {outcome:'unsent',confirmedParts:0,deferredParts:3,interrupted:0},
    {outcome:'queued',queuedParts:2}, {outcome:'unknown',unknownParts:1},
    {outcome:'sent',confirmedParts:2,resumed:1}, {outcome:'sent'},
    {outcome:'failed',confirmedParts:'test-private',deferredParts:-2,unknownParts:1.5}
  ].map(r=>'1700000000.10 '+timingTag+JSON.stringify({n:2,steps:1,done:600,...r}));
  const d=buildLiveSnapshot(rows.join('\n'),1700000010000).liveAll.delivery;
  assert.deepEqual([d.settled,d.partial,d.interrupted,d.resumed,d.failed],[7,1,2,1,1]);
  assert.deepEqual([d.confirmedParts,d.deferredParts,d.queuedParts,d.unknownParts],[3,5,2,1]);
  const summary=report(rows.map(parseTiming).filter(Boolean));
  assert.match(summary,/确认 3 段.*暂存 5 段.*排队 2 段.*未知 1 段/);
  assert.match(summary,/续接.*1 轮/);
  assert.doesNotMatch(JSON.stringify(d)+summary,/test-private/);
});
test('aggregate parser ignores raw text, counts continued and failed batches separately',()=>{
  const common={n:1,steps:1,route:'siwc',last:100,flush:2600,first:7400,done:8400,outcome:'sent',private:'not-for-output'};
  const lines=['noise',timingTag+'{',...[common,{...common,continued:1,first:41000},
    {...common,first:undefined,outcome:'failed'}].map(r=>'prefix '+timingTag+JSON.stringify(r))];
  const summary=report(lines.map(parseTiming).filter(Boolean));
  assert.match(summary,/批末入站到首条正文回执 +1 +7300 +7300/);
  assert.match(summary,/续批 1 轮/);
  assert.match(summary,/failed 1/);
  assert.doesNotMatch(summary,/not-for-output|41000/);
});
test('short batch latency is measured from ingress and keeps follow-up batches separate',()=>{
  const st={qqTiming:new QqTiming(0,1,()=>1000)};
  const follow=new QqTiming(0,1,()=>1000);
  follow.values.quickFollow=1;
  follow.open('quick-follow');
  QqTiming.claim('quick-follow',st);
  assert.equal(st.qqTiming.values.quickFollow,1);
  assert.equal(st.qqTiming.values.continued,1000);
  const single={n:1,steps:1,last:0,first:7350,done:7500,firstText:5400,flush:1204,outcome:'sent',quickMs:1200};
  const out=report([single,{...single,quickMs:undefined,quickFollow:1,flush:3600},{...single,quickMs:990}]);
  assert.match(out,/短句提前处理 1 轮，原等待窗口内收到后续批 1 轮/);
  assert.match(out,/短句入站到结束合批 +1 +1204/);
  assert.match(out,/短句入站到首文本 +1 +5400/);
  assert.match(out,/短句入站到首条正文回执 +1 +7350/);
});
test('typing stats count deferred batches and delivered follow-ups without duplicating turns',()=>{
  const st={qqTiming:new QqTiming(0,1,()=>9000)};
  st.qqTiming.values.typingWaitMs=1100;
  const follow=new QqTiming(0,2,()=>8000);
  Object.assign(follow.values,{typingHeld:1,typingFollow:1});
  follow.open('input-follow');
  QqTiming.claim('input-follow',st);
  const out=report([st.qqTiming.values,{n:1,typingHeld:1}]);
  assert.match(out,/输入提示延长合批 2 轮，其中等到补话 1 轮，生成后等输入 1 轮/);
  assert.match(out,/生成后等输入 +1 +1100/);
});

test('manual directory refresh must perform its own live fetch',async()=>{
  let calls=0;
  const s=service(async()=>{calls++;return catalog;});
  s.warmCatalog();await s.warming.result;
  assert.equal(await s.refresh(),true);
  assert.equal(calls,2);
});
test('cold directory refresh overlaps existing hold without extra inference or a second fetch',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:10000});
  for(const prefetch of [false,true]){
    let requests=0;
    const s=service(()=>new Promise(resolve=>{ requests++;setTimeout(()=>resolve(catalog),3000); }));
    const start=Date.now();
    if(prefetch)s.warmCatalog();
    await Promise.resolve();
    t.mock.timers.tick(2500);
    const ready=s.ready();
    t.mock.timers.tick(prefetch?500:3000);
    assert.equal(await ready,true);
    assert.equal(Date.now()-start,prefetch?3000:5500);
    assert.equal(requests,1);
  }
});
