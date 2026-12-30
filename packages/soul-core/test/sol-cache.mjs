// Real DSH loop -> registered pi-ai -> Responses SDK, with synthetic messages only.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { Socket } from 'node:net';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { apply, inject } from '../../owner-compaction/index.mjs';
import { roomHint, localHint } from '../../shared/channel-hints.mjs';
import { prepareOwnerCall, stableQuestions, withBreakpoints } from '../lib/sol-cache.js';
import { loadSharp } from '../lib/imageconv.js';
import { companionApi } from '../lib/companion-api.js';
import { installSiwcRouting } from '../lib/siwc-routing.js';
import * as gate from '../lib/siwc-gate.js';
import { importDshPackage } from '../../shared/hostdeps.mjs';
import { mountDshHost } from './dsh-host.mjs';
const [{ Context }, { createUserMessage, freezeMessage }, pi] = await Promise.all(
  ['cordis', 'dsh-llm', 'dsh-llm-pi-ai'].map(name => importDshPackage(name))
);
const route = { provider:'openai', model:'gpt-6.2-sol', reasoningEffort:'high' };
const qq = { kind:'fish-soul/qq', channelId:'private:123', chatType:'private', userId:'123', speakers:[{ userId:'123' }] };
const device = (kind, rpcId) => kind === 'fish-soul/room-voice'
  ? { kind, rpcId, voiceAuth: { verified: true } } : { kind, rpcId };
const text = value => [{type:'text', text:value}];
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const data = Buffer.from(png,'base64');
const image = {attachmentId:'fixture',mediaType:'image/png',width:1,height:1,bytes:data.length};
function response(n) {
  const message = { type:'message', id:'msg_'+n, role:'assistant', content:[{type:'output_text',text:'答'+n}] };
  const frames = [
    { type:'response.created', response:{id:'resp_'+n} },
    { type:'response.output_item.added', output_index:0, item:{...message, content:[]} },
    { type:'response.output_text.delta', output_index:0, delta:'答'+n },
    { type:'response.output_item.done', output_index:0, item:message },
    { type:'response.completed', response:{ status:'completed',model:route.model,output:[message],
      usage:{input_tokens:1200,output_tokens:2,total_tokens:1202} } },
  ];
  return new Response(frames.map(e=>'event: '+e.type+'\ndata: '+JSON.stringify(e)+'\n\n').join(''),
    {headers:{'Content-Type':'text/event-stream'}});
}
async function fixture(t, pixels = new Map()) {
  const root=new Context();
  t.after(()=>root.fiber.dispose());
  const bodies=[];
  t.mock.method(Socket.prototype,'connect',()=>{throw Error('No network allowed')});
  t.mock.method(globalThis,'fetch',async(url,init)=>{
    assert.equal(new URL(url).origin,'https://api.openai.com');
    bodies.push(JSON.parse(init.body));
    return response(bodies.length);
  });
  await mountDshHost(root);
  const llm=root.llm;
  const services={
    credentials:{resolve:()=>({value:'sk-offline-test'})},
    attachments:{imageHostPath:()=>undefined,readImageRequest:ref=>({...ref,data:pixels.get(ref.attachmentId) ?? data})}
  };
  for (const [name, value] of Object.entries(services)) root.provide(name, value);
  await root.plugin(pi, {providers:{openai:{api:'openai-responses', apiKeyEnv:'OFFLINE_TEST',models:[{
      id:route.model,name:route.model,contextWindow:1050000,maxTokens:128000,reasoningEfforts:{high:'high'},input:['text','image']
    }]}}});
  let state='initial', owner=true;
  root.systemPrompt.context({name:'current',order:1,text:()=>state});
  root.systemPrompt.section({name:'identity',order:1,text:()=>'测试人设'.repeat(600)});
  root.systemPrompt.tools(()=>({schemas:[{name:'fixture',description:'仅测试',parameters:{type:'object',properties:{}}}]}));
  const row = {id:1,session_id:'test-sol',channel_id:'private:123',status:'active'};
  root.provide('fishSoulGateway',{
    getConfig:()=>({masterQqUin:'123'}), masterQq:()=> '123',
    chatForSession:()=>row, isOurSession:id=>id===row.session_id,
    isMasterChannel:id=>owner && id==='private:123', db:{prepare:()=>({get:()=>row})}
  });
  await root.plugin({name:'test-sol',apply,inject});
  const { agent }=await root.agents.create({sessionId:'test-sol',agentOptions:route});
  async function send(line,source=qq) {
    const n=bodies.length;
    state='short-lived memory #'+n;
    const message = source.rpcId
      ? freezeMessage({role:'user',id:source.rpcId,source,content:text(line)})
      : createUserMessage({source,content:Array.isArray(line)?line:text(line)});
    agent.send(message,'next-turn',true);
    await agent.whenIdle();
    assert.equal(bodies.length,n+1);
    return bodies[n];
  }
  return {root,agent,send,llm,bodies,row,gateway:root.get('fishSoulGateway'),unbind:()=>{owner=false}};
}
const marked = body => body.input.flatMap(item=>Array.isArray(item.content)
  ? item.content.filter(b=>b.prompt_cache_breakpoint).map(b=>b.text) : []);
const plain = body => JSON.parse(JSON.stringify(body, (key, v) => key==='prompt_cache_breakpoint'?undefined:v));
function prefix(body, text) {
  const clean=plain(body).input;
  const pos=clean.findIndex(m=>m.role==='user' && m.content[0].text===text);
  assert(pos>=0);
  return clean.slice(0,pos+1);
}
test('real DSH -> Sol keeps a shared question boundary as runtime state changes',async t=>{
  const {agent,send}=await fixture(t);
  const a=await send('alpha'), b=await send('beta'), c=await send('gamma');
  assert.deepEqual(marked(a),['alpha']);
  assert.deepEqual(marked(b),['alpha','beta']);
  assert.deepEqual(marked(c),['beta','gamma']);
  assert.deepEqual(prefix(a,'alpha'),prefix(b,'alpha'));
  assert.deepEqual(prefix(b,'beta'),prefix(c,'beta'));
  assert.deepEqual(a.tools,c.tools);
  assert(c.prompt_cache_key && c.prompt_cache_key===a.prompt_cache_key);
  assert(!c.prompt_cache_options && !c.prompt_cache_retention && c.store===false);
  assert.match(JSON.stringify(c),/short-lived memory #2/);
  // Batched snapshot retention keeps recent snapshots intact so turn 3 is a strict prefix extension of turn 2.
  assert.deepEqual(plain(b).input, plain(c).input.slice(0, plain(b).input.length));
  // Crossing the batch cap (7th snapshot) sweeps older snapshots in one batch.
  let seventh;
  for (const label of ['delta', 'epsilon', 'zeta', 'eta']) seventh = await send(label);
  assert.match(JSON.stringify(seventh), /short-lived memory #6/);
  assert.doesNotMatch(JSON.stringify(seventh), /short-lived memory #[0-5]/);
  assert(!JSON.stringify(agent.session.snapshotEvents()).includes('prompt_cache_breakpoint'));
});
test('the 0.4 loop records the actual Sol fallback and keeps cache markers off the selected API', async t => {
  const { root, agent, gateway, row, send } = await fixture(t);
  const saved = { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'high' };
  agent.model.select(saved);
  Object.assign(gateway, {
    chatModelFor: () => saved, isPaused: () => false, qqConfig: () => ({ enabled: true }),
    getConfig: () => ({ ownerBrain: { route: 'siwc', fallbackApi: route } })
  });
  const session = { channel:'qq-private', channelId:qq.channelId, recallInboundId:'q1',
    speakers:[{ ownerId:'user:master', userId:qq.userId }] };
  let turn;
  root.on('agent/inbox/claimed', event => { turn = event.turn; });
  await root.plugin({ name:'test-owner-route', inject:['llm'], apply(ctx) {
    installSiwcRouting(ctx, {
      gateway, sessionFor: () => session, recallFor: () => ({ session, turn }),
      audienceFor: () => ({ human:true, audience:qq.channelId, turn, bindingId:row.id, sourceKind:qq.kind })
    }, { ...gate, canUseSiwc: async () => false });
  } });
  const first = await send('fallback one');
  const second = await send('fallback two');
  assert.equal(first.model, route.model);
  assert.deepEqual(marked(first), ['fallback one']);
  assert.deepEqual(marked(second), ['fallback one', 'fallback two']);
  assert.deepEqual(prefix(first, 'fallback one'), prefix(second, 'fallback one'));
  assert.deepEqual(agent.model.current(), saved);
  assert.deepEqual(agent.session.snapshotEvents().filter(e => e.type === 'model/selection').map(e => e.data), [saved]);
  assert.equal(agent.session.requestHeader().config.provider, route.provider);
  assert.equal(agent.session.requestHeader().config.model, route.model);
});

test('desktop API projects an in-memory frame with no chat entry, and refuses a closed grant', async t => {
  const { llm, bodies, agent } = await fixture(t);
  const target = companionApi(llm, route);
  assert.equal(target.available, true);
  const signal = new AbortController().signal;
  assert.equal(await target.ready(signal), true);
  const jpeg = await (await loadSharp())(data).jpeg().toBuffer();
  const calls = [];
  let live = true;
  const request = { kind:'CHAT', system:'desktop', text:'synthetic frame', jpeg, signal, validate: () => live };
  const before = agent.session.seq;
  assert.equal(await target.infer(request, model => calls.push(model)), '答1');
  const image = bodies[0].input.flatMap(item => item.content ?? []).find(item => item.type === 'input_image');
  assert.equal(image.image_url, 'data:image/jpeg;base64,' + jpeg.toString('base64'));
  assert.equal(agent.session.seq, before);
  live = false;
  await assert.rejects(target.infer(request, model => calls.push(model)));
  assert.deepEqual(calls, [route.model]);
  assert.equal(bodies.length, 1);
});
for (const [kind,hint,short] of [
  ['fish-soul/room-voice',roomHint,'[房间语音] '],['fish-soul/desktop-pet',localHint,'[桌宠] '],
]) test(kind+' has the same explicit boundary from the first send through replay',async t=>{
  const {send,agent}=await fixture(t);
  const bodies=[];
  for (let n=1;n<=4;n++) bodies.push(await send(hint+'\nq'+n,device(kind,'fixture-'+n)));
  assert.deepEqual(bodies.map(marked),[[short+'q1'],[short+'q1',short+'q2'],[short+'q2',short+'q3'],[short+'q3',short+'q4']]);
  for (let i=1;i<bodies.length;i++)
    assert.deepEqual(prefix(bodies[i-1],short+'q'+i),prefix(bodies[i],short+'q'+i));
  const originals=agent.session.snapshotEvents().filter(e=>e.type==='user/message' && e.data.source.kind===kind);
  assert.deepEqual(originals.map(e=>e.data.content[0].text),[1,2,3,4].map(n=>hint+'\nq'+n));
  assert.deepEqual(marked(await send('back')),['back']);
});
test('a typed device label, invalid room proof or changed message cannot create a cache boundary', async t=>{
  const {send,gateway}=await fixture(t);
  const room='fish-soul/room-voice';
  const desktop='fish-soul/desktop-pet';
  for (const [body,source] of [
    ['[桌宠] 普通文本',device(desktop,'raw')],
    [roomHint+'\n拒绝', {kind:room,rpcId:'invalid',voiceAuth:{verified:false}}],
    [localHint+'\n转述', {...device(desktop,'guest'),principal:'guest'}],
    [roomHint+'\n跨端',device(desktop,'other')],
  ]) {
    const sent=await send(body,source);
    assert.deepEqual(marked(sent),[]);
    assert.ok(sent.input.some(m=>m.role==='user' && m.content[0].text===body));
  }
  const quoted='  [桌宠] '+localHint+'\n\n  请原样保留  ';
  const original=await send(localHint+'\n'+quoted,device(desktop,'quoted'));
  assert.deepEqual(marked(original),['[桌宠] '+quoted]);
  gateway.getConfig=()=>({conversation:{compactHistoryHints:false}});
  const sent=await send(localHint+'\n保持完整',device(desktop,'disabled'));
  assert.deepEqual(marked(sent),[]);
  assert.ok(sent.input.some(m=>m.role==='user' && m.content[0].text===localHint+'\n保持完整'));
});
test('a projected label must still match the source and body admitted by DSH', ()=>{
  const raw=id=>({role:'user',id,source:device('fish-soul/room-voice',id),content:text(roomHint+'\n'+id)});
  const events=[{type:'user/message',data:raw('old')},{type:'turn/start',data:{turn:2}},{type:'user/message',data:raw('now')}];
  const session={seq:events.length,eventAt:i=>events[i]};
  const projected=id=>({...raw(id),content:text('[房间语音] '+id)});
  const plan=message=>stableQuestions([projected('old'),message],session,2,'');
  const current=projected('now');
  assert.equal(plan(current).questions.length,2);
  assert.equal(plan({...current,content:text('[房间语音] old')}),undefined);
  assert.equal(plan({...current,content:[...current.content,...text('补充')]}),undefined);
  assert.equal(plan({...current,source:{...current.source,voiceAuth:{verified:false}}}),undefined);
});
test('inactive, unrelated and automatic inputs only use the default cache',async t=>{
  const {send,unbind}=await fixture(t);
  assert.deepEqual(marked(await send('q')),['q']);
  for (const other of [{...qq,userId:'456'},{...qq,chatType:'group'},{kind:'fish-soul/proactive'},{kind:'user'}])
    assert.deepEqual(marked(await send('q',other)),[]);
  unbind();
  assert.deepEqual(marked(await send('q')),[]);
});

test('an owner hub with no QQ keeps device cache hints local to each verified source', async t => {
  const { send, row, gateway } = await fixture(t);
  Object.assign(row, { channel: 'hub', channel_id: 'owner:master' });
  gateway.masterQq = () => '';
  gateway.getConfig = () => ({});
  gateway.isOwnerAnchor = gateway.isMasterChannel = id => id === row.channel_id;
  for (const [kind, hint, short] of [
    ['fish-soul/desktop-pet', localHint, '[桌宠] '], ['fish-soul/room-voice', roomHint, '[房间语音] ']
  ]) {
    assert.deepEqual(marked(await send(hint + '\nfirst', device(kind,kind + '-a'))), [short + 'first']);
    assert.deepEqual(marked(await send(hint + '\nnext', device(kind,kind + '-b'))), [short + 'first',short + 'next']);
  }
  assert.deepEqual(marked(await send('unknown QQ')), []);
  assert.deepEqual(marked(await send('empty', { ...qq, channelId:'private:', userId:'', speakers:[{userId:''}] })), []);
});

test('the hub keeps QQ question boundaries tied to the actual sender across account changes', async t => {
  const { send, row, gateway } = await fixture(t);
  Object.assign(row, { channel: 'hub', channel_id: 'owner:master' });
  gateway.isOwnerAnchor = id => id === row.channel_id;
  gateway.isMasterChannel = id => gateway.isOwnerAnchor(id) || id === 'private:' + gateway.masterQq();
  assert.deepEqual(marked(await send('old')), ['old']);
  assert.deepEqual(marked(await send('continued')), ['old', 'continued']);
  gateway.masterQq = () => '456';
  assert.deepEqual(marked(await send('old account')), []);
  assert.deepEqual(marked(await send('new', { ...qq, channelId: 'private:456', userId: '456',
    speakers: [{ userId: '456' }] })), ['new']);
});
test('a replayed QQ attachment keeps its image and the next text boundary',async t=>{
  const {send}=await fixture(t);
  const photo=await send([...text('look'),{type:'image',attachment:image}]);
  assert.deepEqual(marked(photo),[]);
  const a=await send('alpha'), b=await send('beta');
  assert.deepEqual(marked(a),['alpha']);
  assert.deepEqual(marked(b),['alpha','beta']);
  assert(JSON.stringify(prefix(a,'alpha')).includes(png));
  assert.deepEqual(prefix(a,'alpha'),prefix(b,'alpha'));
});

test('Sol Responses keeps the mixed order and bytes of a 15-picture QQ input', async t=>{
  const pixels = new Map();
  const {send} = await fixture(t, pixels);
  const sharp = await loadSharp();
  const content = [];
  for (let i = 1; i <= 15; i++) {
    const bytes = await sharp({create:{width:16,height:16,channels:3,background:{r:i * 15,g:20,b:50}}}).png().toBuffer();
    const attachmentId = 'offline-image-' + i;
    pixels.set(attachmentId, bytes);
    content.push(...text('说明 ' + i), { type:'image', attachment:{
      attachmentId, mediaType:'image/png', width:16, height:16, bytes:bytes.length
    } });
  }
  const body = await send(content);
  const blocks = body.input.find(m=>m.role==='user' && m.content[0]?.text==='说明 1').content;
  assert.deepEqual(blocks.filter(b=>b.type==='input_image').map(b=>b.image_url.split(',')[1]),
    Array.from(pixels.values(), bytes=>bytes.toString('base64')));
  assert.deepEqual(blocks.filter(b=>b.type==='input_text' && b.text.startsWith('说明 ')).map(b=>b.text),
    content.filter(b=>b.type==='text').map(b=>b.text));
});
test('disabling the optimization leaves the original provider and credentials path intact',async t=>{
  const {send,llm,bodies}=await fixture(t);
  const registration=llm.registration('openai');
  const snapshot=registration.adapter.current();
  const stream=snapshot.models.streamSimple;
  const old=process.env.FISH_SOL_CACHE_BREAKPOINTS;
  try {
    process.env.FISH_SOL_CACHE_BREAKPOINTS='0';
    assert.deepEqual(marked(await send('first')),[]);
    process.env.FISH_SOL_CACHE_BREAKPOINTS='1';
    assert.deepEqual(marked(await send('second')),['first','second']);
  } finally {
    if (old===undefined) delete process.env.FISH_SOL_CACHE_BREAKPOINTS;
    else process.env.FISH_SOL_CACHE_BREAKPOINTS=old;
  }
  assert.equal(llm.registration('openai'),registration);
  assert.equal(registration.adapter.current(),snapshot);
  assert.equal(snapshot.models.streamSimple,stream);
  const original=await llm.prepareCall(route);
  await Array.fromAsync(original.stream({...original.config,sessionId:'test-sol',
    messages:[{role:'user',source:qq,content:text('direct')}]}));
  assert.deepEqual(marked(bodies.at(-1)),[]);
});
test('existing policy, stale text, other models, mixed sources and unsupported adapter are left alone', async()=>{
  const q={id:'q',role:'user',source:qq,content:text('same')};
  const messages=[q,{id:'ctx',role:'user',source:{kind:'runtime-context'},content:text('same')}];
  const events=[{type:'turn/start',data:{turn:1}},...messages.map(data=>({type:'user/message',data}))];
  const session={get seq(){return events.length},eventAt:i=>events[i]};
  const plan=stableQuestions(messages,session,1,qq.channelId);
  const input=messages.map(()=>({role:'user',content:[{type:'input_text',text:'same'}]}));
  const body={model:route.model,input,prompt_cache_key:'test'};
  const changed=withBreakpoints(body,plan);
  assert.deepEqual(changed.input[0].content[0].prompt_cache_breakpoint,{mode:'explicit'});
  assert.strictEqual(changed.input[1],body.input[1]);
  assert.deepEqual(plain(changed),body);
  for(const req of [changed,{...body,model:'other'},{...body,prompt_cache_key:undefined},
      {...body,prompt_cache_options:{mode:'explicit'}},{...body,input:input.slice(1)},
      {...body,input:[{role:'user',content:[{type:'input_text',text:'different'}]},input[1]]}])
    assert.strictEqual(withBreakpoints(req,plan),req);
  events.push({type:'user/message',data:{...q,id:'auto',source:{kind:'fish-soul/proactive'}}});
  assert.equal(stableQuestions(messages,session,1,qq.channelId),undefined);
  const mock={prepareCall:x=>x,registration:()=>({adapter:{}}),streamWithRegistration(){}};
  for(const provider of ['openai','chatgpt-siwc','mnm']) {
    const config={...route,provider}, policy={};
    assert.equal(await prepareOwnerCall(mock,[config],policy),config);
    assert.deepEqual(policy,{});
  }
});

test('a reused snapshot keeps a third stable boundary without displacing the implicit tool result',()=>{
  const user=(id,source=qq)=>({role:'user',id,source,content:text(id)});
  const messages=[user('old'),user('stable'),user('dynamic',{kind:'runtime-context'}),
    user('more'),user('previous'),user('now'),user('clock',{kind:'time-context'})];
  const events=[{type:'turn/start',data:{turn:4}},{type:'user/message',data:messages[5]}];
  const plan=stableQuestions(messages,{seq:events.length,eventAt:i=>events[i]},4,qq.channelId);
  const input=messages.map(m=>({role:'user',content:[{type:'input_text',text:m.id}]}));
  const tool={type:'function_call_output',call_id:'test',output:'tool result'};
  const body={model:route.model,input:[...input,tool],prompt_cache_key:'key'};
  const step=withBreakpoints(body,plan);
  assert.deepEqual(marked(step),['stable','previous','now']);
  assert.equal(step.input.at(-1),tool);
  assert.equal(step.prompt_cache_options,undefined);
  assert.deepEqual(plain(step),body);
  const withoutState=[user('photo'),user('now')];
  withoutState[0].content.push({type:'image',attachment:{attachmentId:'fixture'}});
  const imagePlan=stableQuestions(withoutState,{seq:2,eventAt:i=>events[i]},4,qq.channelId);
  const imageBody={...body,input:[{role:'user',content:[{type:'input_image'}]},input[5]]};
  assert.deepEqual(marked(withBreakpoints(imageBody,imagePlan)),[]);
  assert.deepEqual(marked(withBreakpoints({...imageBody,input:[...imageBody.input,tool]},imagePlan)),['now']);
});
