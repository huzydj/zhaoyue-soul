import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { ChatGPTSiwcAdapter } from '../lib/siwc-runtime.js';
import { noteOwnerProjection, siwcCacheHints, stageSiwcPrefix } from '../lib/siwc-cache.js';
import { consumeOwnerSiwcWire, emitOwnerStep, ownerLiveSummary, ownerMetricTag } from '../lib/owner-metric.js';
import { measureReply, noteReplyMetric } from '../lib/reply-metrics.js';
import { QqTiming } from '../lib/qq-timing.js';
import { report } from '../lib/qq-latency-report.js';

const {SocketInterrupted} = await import('../vendor/siwc/provider/transport/socket.js');
const model = 'gpt-6.2-sol';
const astra = 'gpt-6.3-astra';
const owner = 'private:123';
const qq = { kind: 'fish-soul/qq', userId:'123', channelId:owner, chatType:'private', speakers:[{userId:'123'}] };
const user = (id, source=qq) => ({id, role:'user', source, content:[{type:'text', text:id}]});

const first = [user('A'),user('B'),user('clock',{kind:'time-context'})];
const completed = (id='r1') => ({type:'response.completed',response:{id,status:'completed',output:[
  {type:'message',role:'assistant',content:[{type:'output_text',text:'ok',annotations:[]}]}
]}});
const denied = {code:'subscription_sharing_unsupported_capability', param:'input[1].content[0].prompt_cache_breakpoint.mode'};
const sse = (...events) => new Response(events.map(e=>'data: '+JSON.stringify(e)+'\n\n').join(''));
const marked = body => body.input.flatMap(m=>m.content?.[0]?.prompt_cache_breakpoint ? [m.content[0].text] : []);

function fixture(t, {socket, http, broken, enhancements=siwcCacheHints}={}) {
  const bodies = [], answers = [], confirmed = new Set();
  const connection = {id:'fixture', replayScope:'grant-A', accessToken:'fixture'};
  const adapter = new ChatGPTSiwcAdapter({
    connection: async()=>connection, authorize:async()=>{}, enhancements,
    websocket:!!socket || !!broken, confirmedResponses:async()=>confirmed,
    image:async b=>'data:image/jpeg;base64,'+b.attachment.id,
    socketFactory:async()=>{
      if(broken) throw new SocketInterrupted({cause:'handshake-failed'});
      const ws = new EventEmitter();
      ws.readyState=1;
      ws.terminate = ()=>{ ws.readyState=3; };
      ws.send = (data, done)=>{
        const body=JSON.parse(data);
        bodies.push(body);
        done();
        queueMicrotask(()=>ws.emit('message',JSON.stringify(socket(body,bodies.length))));
      };
      return ws;
    },
    fetch: async(url, init)=>{
      if(url.endsWith('/models'))return Response.json({models:[model,astra].map(slug=>({visibility:'list',slug,
        display_name:'fixture',supported_reasoning_levels:['high'],input_modalities:['text','image']}))});
      assert.ok(url.endsWith('/responses'));
      bodies.push(JSON.parse(init.body));
      return http?.(bodies.at(-1),bodies.length) ?? sse(completed());
    }
  });
  t.after(()=>adapter.dispose());
  const received=[];
  async function run(messages=first, sessionId='session', current=messages.findLast(m=>m.source===qq),
      {signal=new AbortController().signal, projection, system, channel='qq', selected=model, tools}={}) {
    if(projection) noteOwnerProjection(signal,projection);
    const trace = new QqTiming(0,1);
    trace.bind(signal);
    trace.event('step/start');
    const options = Object.freeze({model:selected,tools,sessionId,signal,provider:'chatgpt-siwc',reasoningEffort:'high',messages,system});
    const events = [{type:'turn/start',data:{turn:1}},{type:'user/message',data:current}];
    const release=stageSiwcPrefix(options,{id:sessionId,seq:2,eventAt:i=>events[i]},1,owner,channel);
    try {
      const chunks = await Array.fromAsync(adapter.stream(options),chunk=>{received.push(chunk);return chunk});
      assert.equal(chunks.at(-1).reason.kind,'stop');
      answers.push({role:'assistant',content:chunks.filter(c=>c.type==='block-end').map(c=>c.block),
        source:{provider:'chatgpt-siwc', model:selected, replayState:chunks.at(-1).replayState}});
      return trace.values;
    } finally {
      release?.();
      assert.equal(siwcCacheHints(options,connection,'a'.repeat(64))?.decorateFull,undefined);
    }
  }
  return {adapter, bodies, answers, confirmed, connection, run, received};
}

test.beforeEach(t=>{
  const saved=process.env.FISH_SIWC_BREAKPOINTS;
  process.env.FISH_SIWC_BREAKPOINTS='1';
  t.after(()=>{
    if(saved===undefined) delete process.env.FISH_SIWC_BREAKPOINTS;
    else process.env.FISH_SIWC_BREAKPOINTS=saved;
  });
});

test('normal subscription requests use a key on full bodies only and retain confirmed delta reuse',async t=>{
  delete process.env.FISH_SIWC_BREAKPOINTS;
  const {run,bodies,answers,confirmed}=fixture(t,{socket:(_,n)=>completed('r'+n)});
  assert.equal((await run()).siwcMarks,0);
  assert.equal(consumeOwnerSiwcWire('session').transportReason,'cold-connection');
  confirmed.add('r1');
  assert.equal((await run([...first,answers[0],user('C')])).siwcDelta,1);
  assert.deepEqual(consumeOwnerSiwcWire('session'),{
    delta:1, transport:'ws-incremental', transportReason:'continued',
    firstDifference:null, imagesDropped:null, snapshotsRetired:null, documentsCollapsed:null, documentsRestored:null,
  });
  assert.equal(bodies[1].previous_response_id,'r1');
  assert.equal(bodies.length,2);
  assert.match(bodies[0].prompt_cache_key,/^[a-f0-9]{64}$/);
  assert.deepEqual(marked(bodies[0]),[]);
  assert.doesNotMatch(JSON.stringify(bodies[1]),/prompt_cache_/);
});

test('2026-12-17 SIWC invalid_parameter for a sent breakpoint retries plain once, even on WS',async t=>{
  const error={code:'invalid_parameter',param:'prompt_cache_breakpoint'};
  for(const mock of [
    {http:(_,n)=>n===1?Response.json({error},{status:400}):sse(completed())},
    {socket:(_,n)=>n===1?{type:'error',status:400,error}:completed()},
    {http:(_,n)=>n===1?sse({type:'error',status:400,error}):sse(completed())}
  ]) {
    const {run,bodies}=fixture(t,mock);
    const trace=await run();
    assert.equal(trace.siwcRejected,1);
    assert.equal(trace.siwcKeyRejected,0);
    assert.equal(trace.siwcSends,2);
    assert.equal(bodies.length,2);
    assert.ok(marked(bodies[0]).length);
    assert.doesNotMatch(JSON.stringify(bodies[1]),/prompt_cache_/);
    assert.equal((await run()).siwcBlocked,1);
    assert.equal(bodies.length,3);
  }
});

test('SIWC HTTP annotates copies only, checks audience, and scopes keys to grant and session',async t=>{
  const {run,bodies,connection}=fixture(t);
  const snapshot=structuredClone(first);
  const trace=await run();
  assert.deepEqual(first,snapshot);
  assert.deepEqual(consumeOwnerSiwcWire('session'),{
    delta:0, transport:'http', transportReason:'websocket-disabled',
    firstDifference:null, imagesDropped:null, snapshotsRetired:null, documentsCollapsed:null, documentsRestored:null,
  });
  assert.deepEqual(marked(bodies[0]),['A','B']);
  assert.equal(trace.siwcMarks,2);
  assert.equal(bodies[0].prompt_cache_options,undefined);
  assert.equal(bodies[0].prompt_cache_retention,undefined);
  assert.equal(bodies[0].store,false);
  assert.match(bodies[0].prompt_cache_key,/^[a-f0-9]{64}$/);
  await run([user('before'),user('other',{kind:'unknown'}),user('oldest'),user('later'),...first]);
  assert.deepEqual(marked(bodies[1]),['oldest','A','B']);
  assert.equal(bodies[1].prompt_cache_key,bodies[0].prompt_cache_key);
  await run(first,'different');
  assert.notEqual(bodies[2].prompt_cache_key,bodies[0].prompt_cache_key);
  connection.replayScope='grant-B';
  await run();
  assert.notEqual(bodies[3].prompt_cache_key,bodies[0].prompt_cache_key);
  await run(first,'session',user('A',{...qq,userId:'other'}),{channel:null});
  assert.equal(bodies[4].prompt_cache_key,undefined);
  assert.deepEqual(marked(bodies[4]),[]);
  const summary=report([{...trace,first:100,route:'siwc',input:100,cached:73}]);
  assert.match(summary,/全量带断点 单步缓存读占比 73.00%/);
});

test('full → confirmed delta → missing previous response uses the last send for a plain full request',async t=>{
  const {run,bodies,answers,confirmed}=fixture(t,{socket:(_,n)=>n===3?
    {type:'error',error:{code:'previous_response_not_found'}}:completed('r'+n)});
  await run();
  confirmed.add('r1');
  const next=[...first,answers[0],user('C')];
  assert.equal((await run(next)).siwcDelta,1);
  assert.equal(bodies[1].previous_response_id,'r1');
  assert.equal(bodies[1].input.length,1);
  assert.equal(bodies[1].prompt_cache_key,undefined);
  confirmed.add('r2');
  const trace=await run([...next,answers[1],user('D')]);
  assert.deepEqual(consumeOwnerSiwcWire('session'),{
    delta:0, transport:'ws-full', transportReason:'previous-response-missing',
    firstDifference:null, imagesDropped:null, snapshotsRetired:null, documentsCollapsed:null, documentsRestored:null,
  });
  assert.equal(trace.siwcSends,2);
  assert.equal(trace.siwcDelta,0);
  assert.equal(bodies[2].previous_response_id,'r2');
  assert.equal(bodies[3].previous_response_id,undefined);
  assert.equal(bodies[3].prompt_cache_key,undefined);
  assert.equal(marked(bodies[3]).length,0);
  assert.ok(bodies[3].input.length>next.length);
  assert.deepEqual(marked(bodies[0]),['A','B']);
});

test('a handshake failure uses a fully annotated HTTP fallback',async t=>{
  const {run,bodies}=fixture(t,{broken:true});
  await run();
  assert.deepEqual(consumeOwnerSiwcWire('session'),{
    delta:0, transport:'http-fallback', transportReason:'socket-fallback',
    firstDifference:null, imagesDropped:null, snapshotsRetired:null, documentsCollapsed:null, documentsRestored:null,
  });
  assert.deepEqual(marked(bodies[0]),['A','B']);
  assert.equal(bodies[0].stream,true);
  await run();
  assert.equal(consumeOwnerSiwcWire('session').transportReason,'ws-cooldown');
});

test('an unconfirmed response, settings change and connection-limit recovery are distinct from a prefix change',async t=>{
  const {run,confirmed,bodies}=fixture(t,{socket:(_,n)=>n===4?
    {type:'error',error:{code:'websocket_connection_limit_reached'}}:completed('r'+n)});
  await run();
  await run();
  assert.equal(consumeOwnerSiwcWire('session').transportReason,'unconfirmed-response');
  confirmed.add('r2');
  await run(first,'session',undefined,{system:'new instructions'});
  assert.equal(consumeOwnerSiwcWire('session').transportReason,'settings-changed');
  await run(first,'session',undefined,{projection:{imagesDropped:1,snapshotsRetired:2,documentsCollapsed:3,documentsRestored:0}});
  assert.equal(bodies.length,5);
  assert.equal(bodies[4].stream,true);
  assert.deepEqual(consumeOwnerSiwcWire('session'),{
    delta:0, transport:'http-fallback',transportReason:'connection-limit',
    firstDifference:null,imagesDropped:1,snapshotsRetired:2,documentsCollapsed:3,documentsRestored:0,
  });
});

test('owner metrics use the zero-based wire difference and observe projection counts once per step',async t=>{
  delete process.env.FISH_SIWC_BREAKPOINTS;
  const {run,confirmed}=fixture(t,{socket:(_,n)=>completed('r'+n)});
  const signal=new AbortController().signal;
  const secret='private-fixture-never-emit';
  const st={metricChannel:'room'}, emitted=[];
  t.mock.method(console,'info',line=>emitted.push(line));
  const capture=async (step,messages,projection,usage)=>{
    noteReplyMetric(st,{type:'step/start',data:{step}},secret);
    await run(messages,secret,undefined,{signal,projection});
    measureReply({id:secret},st,{data:{message:{source:{provider:'chatgpt-siwc',model}},usage}},0);
    noteReplyMetric(st,{type:'step/end'},secret);
    confirmed.add('r'+step);
  };
  await capture(1,first,{imagesDropped:0,snapshotsRetired:0},{inputTokens:80});
  const changed=[user(secret),...first.slice(1)];
  await capture(2,changed,{imagesDropped:2,snapshotsRetired:3},{inputTokens:20,cacheReadTokens:80});
  await capture(3,[changed[0],user('another'),first[2]],undefined,{inputTokens:100,cacheReadTokens:0});
  assert.doesNotMatch(emitted.join(' '),/private-fixture-never-emit|replayScope|response_id|cache_key|connectionId/);
  const {total,recent,byChannel,byPhase,invalid}=ownerLiveSummary(emitted);
  assert.equal(invalid,0);
  assert.deepEqual(recent.map(r=>[r.transportReason,r.firstDifference,r.imagesDropped,r.snapshotsRetired]),
    [['prefix-changed',1,null,null],['prefix-changed',0,2,3],['cold-connection',null,0,0]]);
  assert.deepEqual(recent.map(r=>[r.input,r.read,r.cacheReadPct]),[[100,0,0],[100,80,80],[80,null,null]]);
  assert.equal(total.transportSteps,3);
  assert.equal(total.usageCalls,2);
  assert.equal(total.cacheReadPct,40);
  assert.deepEqual(total.transportCounts,{'ws-full':3});
  assert.deepEqual(total.transportReasons,{'cold-connection':1,'prefix-changed':2});
  assert.equal(byPhase.first.imagesDropped,0);
  assert.equal(byPhase.next.imagesDropped,2);
  assert.equal(byChannel.room.snapshotsRetired,3);
  assert.equal(byChannel.desktop.snapshotsRetired,null);
});

test('QQ document transitions accompany the actual SIWC decision without changing the request or exposing data',async t=>{
  delete process.env.FISH_SIWC_BREAKPOINTS;
  const {run,bodies,answers,confirmed}=fixture(t,{socket:(_,n)=>completed('r'+n)});
  const signal=new AbortController().signal;
  const secret='private-fixture-never-emit';
  const emitted=[], session={id:'session'}, st={metricChannel:'qq'};
  t.mock.method(console,'info',line=>emitted.push(line));
  async function step(n,messages,projection) {
    noteReplyMetric(st,{type:'step/start',data:{step:n}},session.id);
    await run(messages,session.id,undefined,{signal,projection});
    measureReply(session,st,{data:{message:{source:{provider:'chatgpt-siwc',model}}}},0);
    noteReplyMetric(st,{type:'step/end'},session.id);
    confirmed.add('r'+n);
  }
  await step(1,first,{documentsCollapsed:0,documentsRestored:1,id:secret,text:secret});
  await step(2,[first[0],user('private-fixture-body'),first[2]],{documentsCollapsed:2,documentsRestored:0});
  await step(3,first);
  await step(4,[...first,answers[2],user('next')],{documentsCollapsed:0,documentsRestored:0});
  assert.deepEqual(bodies[0],bodies[2]);
  assert.equal(bodies[3].previous_response_id,'r3');
  assert.doesNotMatch(JSON.stringify(bodies),/documentsCollapsed|documentsRestored|private-fixture-never-emit/);
  assert.doesNotMatch(emitted.join(' '),/private-fixture-never-emit|private-fixture-body/);
  const {recent,total,byPhase,byChannel}=ownerLiveSummary(emitted);
  assert.deepEqual(recent.map(r=>[r.transportReason,r.firstDifference,r.documentsCollapsed,r.documentsRestored]),[
    ['continued',null,0,0],['prefix-changed',1,null,null],['prefix-changed',1,2,0],['cold-connection',null,0,1]
  ]);
  assert.equal(total.documentsCollapsed,2);
  assert.equal(total.documentsRestored,1);
  assert.equal(byPhase.first.documentsCollapsed,0);
  assert.equal(byPhase.next.documentsRestored,0);
  assert.equal(byChannel.qq.documentsRestored,1);
  assert.equal(byChannel.web.documentsCollapsed,null);
});

test('failed sends, aborted turns, summaries and API fallback cannot lend a wire decision to another step',async t=>{
  const {run}=fixture(t,{http:(_,n)=>n===1?Response.json({error:{code:'other'}},{status:400}):sse(completed())});
  const controller=new AbortController(), signal=controller.signal;
  const session={id:'retry'}, st={metricChannel:'desktop'};
  await assert.rejects(run(first,session.id,undefined,{signal,projection:{imagesDropped:7,snapshotsRetired:2,documentsCollapsed:4}}));
  noteReplyMetric(st,{type:'assistant/attempt'},session.id);
  assert.equal(consumeOwnerSiwcWire(session.id),null);
  await run(first,session.id,undefined,{signal});
  const retry=consumeOwnerSiwcWire(session.id);
  assert.equal(retry.imagesDropped,null);
  assert.equal(retry.documentsCollapsed,null);
  const options={sessionId:session.id,signal,model};
  const send=options=>{
    const hints=siwcCacheHints(options,null,'a'.repeat(64));
    hints.onDecision({mode:'ws-full',reason:'prefix-changed',firstDifference:0});
    hints.onWire({input:[]});
  };
  noteOwnerProjection(signal,{imagesDropped:9,snapshotsRetired:9,documentsRestored:9});
  noteOwnerProjection(signal,{imagesDropped:1,snapshotsRetired:0,documentsCollapsed:0});
  send({...options,purpose:'compaction'});
  assert.equal(consumeOwnerSiwcWire(session.id),null);
  send(options);
  const latest=consumeOwnerSiwcWire(session.id);
  assert.equal(latest.imagesDropped,1);
  assert.equal(latest.documentsCollapsed,0);
  assert.equal(latest.documentsRestored,null);
  send(options);
  measureReply(session,st,{data:{message:{source:{provider:'openai',model}}}},0);
  assert.equal(st.metricPending.delta,null);
  assert.equal(st.metricPending.transport,undefined);
  assert.equal(consumeOwnerSiwcWire(session.id),null);
  send(options);
  measureReply(session,st,{data:{interrupted:true}},0);
  assert.equal(consumeOwnerSiwcWire(session.id),null);
  controller.abort();
  send(options);
  assert.equal(consumeOwnerSiwcWire(session.id),null);
});

test('metric output and old journal rows accept only bounded counts and mode-specific reasons',()=>{
  const emitted=[];
  const fields={channel:'qq',route:'siwc',model,first:1,step:1,delta:1};
  const secret='private-fixture-never-emit';
  const malicious={transport:secret,transportReason:secret,firstDifference:0,imagesDropped:-1,
    snapshotsRetired:1_000_000_001,documentsCollapsed:secret,documentsRestored:[secret],
    input:[secret],schema:secret,token:secret,id:secret};
  emitOwnerStep({...fields,...malicious},line=>emitted.push(line));
  assert.doesNotMatch(emitted[0],/private-fixture-never-emit/);
  const old={...fields,v:1,at:Date.now(),tools:0,calls:0,errors:0};
  const row=extra=>ownerMetricTag+JSON.stringify({...old,...extra});
  const report=ownerLiveSummary([...emitted,row({}),row({...malicious,input:null}),
    row({transport:'http',transportReason:'prefix-changed',firstDifference:2,documentsCollapsed:0.5,documentsRestored:-1}),
    row({route:'api',transport:'ws-full',transportReason:'cold-connection',imagesDropped:12,documentsCollapsed:3,documentsRestored:7})]);
  assert.equal(report.invalid,0);
  assert.equal(report.total.calls,5);
  assert.equal(report.total.deltaSteps,4);
  assert.equal(report.total.transportSteps,1);
  assert.deepEqual(report.total.transportCounts,{http:1});
  assert.deepEqual(report.total.transportReasons,{});
  assert.equal(report.total.imagesDropped,null);
  assert.equal(report.total.snapshotsRetired,null);
  assert.equal(report.total.documentsCollapsed,null);
  assert.equal(report.total.documentsRestored,null);
  assert.ok(report.recent.every(r=>r.documentsCollapsed===null && r.documentsRestored===null));
  assert.ok(report.recent.every(r=>r.firstDifference===null));
  assert.equal(report.recent.at(-2).transport,null);
  assert.doesNotMatch(JSON.stringify(report),/private-fixture-never-emit/);
});

test('throwing transport observers do not change WS sends, HTTP fallback or direct HTTP',async t=>{
  for(const mock of [{socket:()=>completed()},{broken:true},{}]) {
    const decisions=[];
    const {run,bodies}=fixture(t,{...mock,enhancements:{
      onDecision(value) { decisions.push(value); throw Error('observer'); },
      onWire() { throw Error('observer'); },
    }});
    await run();
    assert.equal(bodies.length,1);
    assert.equal(decisions.length,1);
    assert.deepEqual(Object.keys(decisions[0]).sort(),['firstDifference','mode','reason']);
    assert.ok(bodies[0].input.length);
    assert.doesNotMatch(JSON.stringify(bodies[0]),/firstDifference|transportReason|snapshotsRetired|imagesDropped/);
  }
});

test('a real unsupported path retries once without hints and only suppresses the same grant',async t=>{
  const {run,bodies,connection,adapter}=fixture(t,{http:(_,n)=>n===1?Response.json({error:denied},{status:400}):sse(completed())});
  const trace=await run();
  assert.equal(trace.siwcRejected,1);
  assert.equal(trace.siwcSends,2);
  assert.equal(trace.siwcBlocked,1);
  assert.equal(bodies[1].prompt_cache_key,undefined);
  assert.deepEqual(marked(bodies[1]),[]);
  assert.deepEqual(marked(bodies[0]),['A','B']);
  assert.equal((await run()).siwcBlocked,1);
  connection.replayScope='other';
  assert.equal((await run()).siwcMarks,2);
  assert.equal(bodies.length,4);
  connection.replayScope='grant-A';
  adapter.capabilities.record('grant-A',model,'stable_prefix','unsupported',Date.now()-1800001);
  assert.equal((await run()).siwcMarks,2);
});

test('WS structured key rejection also retries without decorations',async t=>{
  const {run,bodies}=fixture(t,{socket:(_,n)=>n===1?
    {type:'error',error:{code:'unknown_parameter',param:'prompt_cache_key'}}:completed()});
  assert.equal((await run()).siwcKeyRejected,1);
  assert.equal(bodies.length,2);
  assert.equal(bodies[1].prompt_cache_key,undefined);
});

test('opting out of breakpoints leaves the session key active',async t=>{
  const old=process.env.FISH_SIWC_BREAKPOINTS;
  try {
    process.env.FISH_SIWC_BREAKPOINTS='0';
    const {run,bodies}=fixture(t);
    assert.equal((await run()).siwcMarks,0);
    assert.match(bodies[0].prompt_cache_key,/^[a-f0-9]{64}$/);
  } finally {
    if(old==null) delete process.env.FISH_SIWC_BREAKPOINTS;
    else process.env.FISH_SIWC_BREAKPOINTS=old;
  }
});

test('error frames override a successful SSE handshake and preserve WebSocket status',async t=>{
  for (const event of [{type:'error',status:400,error:denied},
    {type:'response.failed',response:{status:'failed',error:denied}}]) {
    const {run,bodies}=fixture(t,{http:(_,n)=>n===1?sse(event):sse(completed())});
    assert.equal((await run()).siwcRejected,1);
    assert.equal(bodies.length,2);
  }
  for (const event of [{type:'error',status:403,error:denied},
    {type:'error',error:{...denied,status_code:429}},
    {type:'response.failed',response:{status_code:503,error:denied}}]) {
    for(const mock of [{socket:()=>event},{http:()=>sse(event)}]) {
      const {run,bodies}=fixture(t,mock);
      await assert.rejects(run(),{code:'SIWC_PROVIDER_ERROR'});
      assert.equal(bodies.length,1);
    }
  }
});

test('terminal usage reaches the owner routing gate exactly once for SSE and WS errors',async t=>{
  const event={type:'response.failed',response:{usage:{input_tokens:9,output_tokens:2},
    error:{code:'subscription_sharing_usage_limit_exceeded'}}};
  for(const mock of [{socket:()=>event},{http:()=>sse(event)}]) {
    const {run,bodies,received}=fixture(t,mock);
    await assert.rejects(run(),{code:'QUOTA'});
    assert.deepEqual(received.map(c=>c.type),['usage']);
    assert.equal(bodies.length,1);
  }
});

test('no capability retry for unrelated errors, absent paths, quota, output or usage',async t=>{
  for(const http of [
    ()=>Response.json({error:{code:'invalid_parameter',param:'input.1.content.0.text'}},{status:400}),
    ()=>Response.json({error:{code:'invalid_parameter',param:'prompt_cache_breakpoint'}},{status:403}),
    ()=>Response.json({error:{...denied,param:'input.2.content.0.prompt_cache_breakpoint'}},{status:400}),
    ()=>Response.json({error:{...denied,param:'input.1.content.0.text'}},{status:400}),
    ()=>Response.json({error:{code:denied.code}},{status:400}),
    ()=>Response.json({error:denied},{status:429}),
    ()=>Response.json({error:denied},{status:403}),
    ()=>sse({type:'response.output_text.delta',output_index:0,content_index:0,delta:'a'},{type:'error',error:denied}),
    ()=>sse({type:'response.failed',response:{error:denied,usage:{input_tokens:1,output_tokens:0}}})
  ]) {
    const {bodies,run}=fixture(t,{http});
    await assert.rejects(run(),{code:'SIWC_PROVIDER_ERROR'});
    assert.equal(bodies.length,1);
  }
});

test('Astra keys follow a verified owner session across five entrances, never a purpose or guest',async t=>{
  const {run,bodies,connection}=fixture(t);
  for(const channel of ['qq','room','desktop-pet','bili','web']) {
    await run(first,'session',undefined,{channel,selected:astra});
    const body=bodies.at(-1);
    assert.match(body.prompt_cache_key,/^[0-9a-f]{64}$/);
    assert.equal(body.prompt_cache_key,bodies[0].prompt_cache_key);
    assert.deepEqual(marked(body),[]);
  }
  for(const channel of [null,'guest','qq-casual','qq-video','qq-draw']) {
    await run(first,'session',undefined,{channel,selected:astra});
    assert.equal(bodies.at(-1).prompt_cache_key,undefined);
  }
  await run();
  const solKey=bodies.at(-1).prompt_cache_key;
  await run(first,'other',undefined,{selected:astra});
  const otherKey=bodies.at(-1).prompt_cache_key;
  connection.replayScope='grant-B';
  await run(first,'session',undefined,{selected:astra});
  assert.equal(new Set([solKey,otherKey,bodies[0].prompt_cache_key,bodies.at(-1).prompt_cache_key]).size,4);
});

test('a staged key cannot escape to a different call, revoked signal or standalone vision',()=>{
  const control=new AbortController();
  const options={signal:control.signal,provider:'chatgpt-siwc',model:astra,sessionId:'owner',messages:first};
  const key='a'.repeat(64);
  const hints=patch=>siwcCacheHints({...options,...patch},null,key)?.decorateFull;
  const session={id:'owner'};
  assert.equal(hints(),undefined);
  assert.equal(stageSiwcPrefix(options,{id:'other'},1,owner,'qq'),undefined);
  const release=stageSiwcPrefix(options,session,1,owner,'web');
  const add=hints();
  assert.equal(add({}).prompt_cache_key,key);
  for(const patch of [{sessionId:'other'},{model},{provider:'other'},{reasoningEffort:'high'},
    {purpose:'compaction'},{purpose:'desktop-companion'}]) assert.equal(hints(patch),undefined);
  assert.equal(siwcCacheHints(options,null,'raw-id')?.decorateFull,undefined);
  assert.equal(add({previous_response_id:'previous'}).prompt_cache_key,undefined);
  assert.equal(add({prompt_cache_key:'existing'}).prompt_cache_key,'existing');
  release();
  assert.equal(add({}).prompt_cache_key,undefined);
  const end=stageSiwcPrefix(options,session,1,owner,'desktop-pet');
  const next=hints();
  control.abort();
  assert.equal(next({}).prompt_cache_key,undefined);
  end();
});

test('two transient screen observations use one key, then ordinary chat resumes confirmed deltas',async t=>{
  delete process.env.FISH_SIWC_BREAKPOINTS;
  const {run,bodies,answers,confirmed}=fixture(t,{socket:(_,n)=>completed('r'+n)});
  const history=[], decisions=[];
  for(const [i,id] of ['YXNk','Zm9v',null,null].entries()) {
    history.push(user('question-'+i));
    const messages=[...history];
    if(id) messages.push({role:'user',source:{kind:'runtime-context'},content:[
      {type:'text',text:'ephemeral-'+i},{type:'image',attachment:{id,mediaType:'image/jpeg',size:3}}]});
    await run(messages,'session',undefined,{selected:astra,channel:'desktop-pet'});
    confirmed.add('r'+(i+1));
    decisions.push(consumeOwnerSiwcWire('session').transportReason);
    history.push(answers.at(-1));
  }
  assert.deepEqual(decisions,['cold-connection','prefix-changed','prefix-changed','continued']);
  assert.equal(bodies.length,4);
  assert.match(bodies[0].prompt_cache_key,/^[0-9a-f]{64}$/);
  assert.equal(bodies[0].prompt_cache_key,bodies[1].prompt_cache_key);
  assert.equal(bodies[1].prompt_cache_key,bodies[2].prompt_cache_key);
  assert.match(JSON.stringify(bodies[0]),/base64,YXNk/);
  assert.match(JSON.stringify(bodies[1]),/base64,Zm9v/);
  assert.doesNotMatch(JSON.stringify(bodies.slice(1)),/base64,YXNk|ephemeral-0/);
  assert.doesNotMatch(JSON.stringify(bodies.slice(2)),/input_image|ephemeral/);
  assert.doesNotMatch(JSON.stringify(bodies),/prompt_cache_breakpoint/);
  assert.equal(bodies[3].previous_response_id,'r3');
  assert.equal(bodies[3].prompt_cache_key,undefined);
});

const keyError={code:'unknown_parameter',param:'prompt_cache_key'};
test('key rejection on Astra retries once without hints and retains a scoped capability decision',async t=>{
  for(const mock of [
    {http:(_,n)=>n===1?Response.json({error:keyError},{status:400}):sse(completed())},
    {http:(_,n)=>n===1?sse({type:'error',error:keyError}):sse(completed())},
    {socket:(_,n)=>n===1?{type:'error',status:400,error:keyError}:completed('r'+n)},
  ]) {
    const {run,bodies,connection}=fixture(t,mock);
    const ask=()=>run(first,'session',undefined,{selected:astra});
    const trace=await ask();
    assert.equal(trace.siwcKeyRejected,1);
    assert.equal(trace.siwcMarks,0);
    assert.equal(bodies.length,2);
    const {prompt_cache_key,...plain}=bodies[0];
    assert.match(prompt_cache_key,/^[0-9a-f]{64}$/);
    assert.deepEqual(plain,bodies[1]);
    await ask();
    assert.equal(bodies[2].prompt_cache_key,undefined);
    await run();
    assert.ok(bodies[3].prompt_cache_key);
    connection.replayScope='grant-B';
    await ask();
    assert.ok(bodies[4].prompt_cache_key);
    assert.equal(bodies.length,5);
  }
});

test('an unsupported key never replays partial text, a tool call or a metered request',async t=>{
  const tools=[{name:'test',description:'test',parameters:{type:'object',properties:{}}}];
  const failure={type:'error',status:400,error:keyError};
  const usage={input_tokens:4,output_tokens:1};
  for(const http of [
    ()=>sse({type:'response.output_text.delta',output_index:0,content_index:0,delta:'start'},failure),
    body=>sse({type:'response.output_item.added',output_index:0,item:{type:'function_call',
      name:body.tools[0].tools[0].name,call_id:'fn1'}},failure),
    ()=>sse({...failure,usage}),
    ()=>Response.json({error:keyError,usage},{status:400}),
    ()=>Response.json({error:keyError,usage:{input_tokens:4}},{status:400}),
    ()=>Response.json({error:keyError,output:[{type:'function_call'}]},{status:400}),
    ()=>sse({type:'response.failed',response:{error:keyError,output:[{type:'message'}]}}),
  ]) {
    const {run,bodies}=fixture(t,{http});
    await assert.rejects(run(first,'session',undefined,{selected:astra,tools}),{code:'SIWC_PROVIDER_ERROR'});
    assert.equal(bodies.length,1,http.toString());
  }
});

test('a key rejection with WebSocket usage is metered once and a repeated rejection gets no third send',async t=>{
  const failed={type:'error',status:400,error:keyError};
  const metered=fixture(t,{socket:()=>({...failed,usage:{input_tokens:7,output_tokens:2}})});
  await assert.rejects(metered.run(first,'session',undefined,{selected:astra}),{code:'SIWC_PROVIDER_ERROR'});
  assert.equal(metered.bodies.length,1);
  assert.deepEqual(metered.received.map(c=>c.type),['usage']);
  const plain=fixture(t,{socket:()=>failed});
  await assert.rejects(plain.run(first,'session',undefined,{selected:astra}),{code:'SIWC_PROVIDER_ERROR'});
  assert.equal(plain.bodies.length,2);
  assert.equal(plain.bodies[1].prompt_cache_key,undefined);
});
