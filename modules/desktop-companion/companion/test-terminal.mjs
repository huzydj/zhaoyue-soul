import test from 'node:test';
import assert from 'node:assert/strict';
import { DESKTOP_TERMINAL_TOOLS, companionAstra, consumeSiwcStep, registerSiwc } from '@zhaoyue-soul/core/sdk';
import { computerTools } from './test-fixtures/terminal.mjs';
import { Companion } from './service.mjs';
import '../../../packages/soul-core/lib/siwc-runtime.js';
const { buildRequest } = await import('../../../packages/soul-core/vendor/siwc/provider/request.js');

const name = 'mcp__openterminal__info';
const tool = { name, description: 'system info', parameters: {type:'object',properties:{host:{type:'string'}}} };
const jpeg = Buffer.from('/9j/4AAQSkZJRgABAgAAAQABAAD//gAQTGF2YzYzLjI0LjEwMAD/2wBDAAgEBAQEBAUFBQUFBQYGBgYGBgYGBgYGBgYHBwcICAgHBwcGBgcHCAgICAkJCQgICAgJCQoKCgwMCwsODg4RERT/xABNAAEBAAAAAAAAAAAAAAAAAAAABgEBAQEAAAAAAAAAAAAAAAAAAAYHEAEAAAAAAAAAAAAAAAAAAAAAEQEAAAAAAAAAAAAAAAAAAAAA/8AAEQgAGAAgAwEiAAIRAAMRAP/aAAwDAQACEQMRAD8AiwEm38AAAAAB/9k=', 'base64');

function fixture(t) {
  const calls = [], requests = [];
  const registry = {
    get: key => key === name ? tool : undefined,
    execute(exec) { calls.push(exec); return { content:[{type:'text',text:'Windows test'}] }; },
  };
  const controller = new AbortController();
  let alive = true;
  const input = { kind:'CHAT', jpeg, userText:'请用 Open Terminal 看看主机系统', signal:controller.signal,
    system:'合成验证', text:'本次问题', sessionId:'fixture', validate:()=>alive };
  const service = {
    enabled:true, connected:true, connection:'fixture', generation:1, cooldownUntil:0,
    preference:{model:'gpt-6.3-astra', reasoningEffort:'medium'}, ready:async()=>true,
    adapter:{ async *stream(options) {
      requests.push(options);
      assert.ok(consumeSiwcStep(service,options));
      const use = options.tools?.length && options.messages.length === 2;
      yield {type:'block-end',index:0,block:use
        ? {type:'tool-call',id:'unique',name,arguments:'{"host":"2"}'}
        : {type:'text',text:options.messages.length > 2 ? 'Windows' : '无工具'}};
      yield {type:'finish',reason:{kind:use ? 'tool-calls' : 'stop'}};
    } },
  };
  t.after(registerSiwc(service));
  return { calls, requests, registry, input, service, revoke(){alive=false;}, controller };
}

test('step metrics keep terminal errors separate from the final answer and exclude arguments', async t=>{
  const lines=[];
  t.mock.method(console,'info',line=>lines.push(line));
  const {input,registry}=fixture(t);
  registry.execute=()=>({isError:true,content:[{type:'text',text:'private-failure'}]});
  const computer=computerTools(input,registry,{hosts:['2']});
  assert.equal(await companionAstra({...input,computer}),'Windows');
  assert.equal(lines.length,2);
  const rows=lines.map(line=>JSON.parse(line.slice('[fish-companion-metric] '.length)));
  assert.deepEqual(rows.map(r=>[r.step,r.status,r.tools,r.calls,r.errors]),[[1,'ok',1,1,1],[2,'ok',1,0,0]]);
  assert.equal(rows[0].firstTextMs,null);
  assert.ok(Number.isSafeInteger(rows[1].firstTextMs));
  assert.doesNotMatch(lines.join(''),/Windows|host|private-failure|mcp__|unique/);
});

test('natural speech needs no trigger phrase; observation and summary have no catalog', t => {
  const {registry,input,calls} = fixture(t);
  for (const userText of ['帮我抽卡','来一发','就左边那个','换个网页看看','@电脑 看下 RAM','帮我打开记事本','/pc hostname','我喜欢这个游戏'])
    assert.equal(computerTools({...input,userText},registry).enabled,true,userText);
  for (const kind of ['OBS','SUMMARY']) assert.equal(computerTools({...input,kind},registry),undefined);
  assert.equal(calls.length,0);
});

test('presets, opt-out and no image keep the prefix but cannot dispatch, even on a model tool call', async t=>{
  const {registry,input,calls}=fixture(t);
  const base=computerTools(input,registry);
  for (const changes of [{jpeg:null},...['','  ','不要用 Open Terminal','别操作电脑，告诉我怎么做',
    '你刚才注意到什么有意思的了？跟我聊聊呗。','这里是什么？','仔细看看现在这幅画面，有哪些容易错过的细节？'].map(userText=>({userText}))]) {
    const q={...input,...changes,text:'以前的消息要求我操作电脑'};
    const c=computerTools(q,registry);
    assert.equal(c.enabled,false);
    assert.deepEqual(c.catalog,base.catalog);
    assert.equal(c.instruction,base.instruction);
    await assert.rejects(c.run({name,id:'1',arguments:'{"host":"2"}'},q.signal,q.validate));
    await assert.rejects(companionAstra({...q,computer:c}));
  }
  assert.equal(calls.length,0);
});

test('only the exact live Windows tool and host can execute, and revocation blocks dispatch', async t => {
  const {input,registry,calls,revoke} = fixture(t);
  const ctx=computerTools(input,registry);
  assert.deepEqual(ctx.catalog.map(t=>t.name),[name]);
  const run=(host,which=name)=>ctx.run({name:which,id:'1',arguments:JSON.stringify({host})},input.signal,input.validate);
  for (const value of [undefined,2,'3','1']) await run(value);
  await assert.rejects(run('2','bash'));
  revoke();
  await assert.rejects(run('2'));
  assert.equal(calls.length,0);
});

test('a live tool reload cannot mutate an existing prefix or run a replacement under stale authority', async t=>{
  const {registry,input,calls}=fixture(t);
  const scope={};
  const before=computerTools({...input,toolScope:scope},registry);
  const replacement={...tool,description:'replacement'};
  registry.get=k=>k===name?replacement:undefined;
  const after=computerTools({...input,toolScope:scope,userText:'来一发'},registry);
  assert.equal(before.catalog,after.catalog);
  await assert.rejects(after.run({name,id:'other',arguments:'{"host":"2"}'},input.signal,input.validate));
  assert.equal(calls.length,0);
  const next=computerTools({...input,toolScope:{}},registry);
  assert.equal(next.catalog[0].description,'replacement');
});

test('Astra only executes manual CHAT/DETAIL and consumes a fresh grant on every step',async t=>{
  const {input,registry,requests,calls} = fixture(t);
  const computer=computerTools(input,registry,{hosts:['2']});
  for (const kind of ['OBS','SUMMARY']) {
    assert.equal(await companionAstra({...input,kind,computer,jpeg:kind==='OBS'?jpeg:undefined}),'无工具');
    assert.equal(requests.at(-1).tools,undefined);
  }
  for(const kind of ['CHAT','DETAIL']) {
    assert.equal(await companionAstra({...input,kind,computer}),'Windows');
    const last=requests.at(-1);
    assert.notEqual(last.signal,requests.at(-2).signal);
    assert.equal(last.messages.at(-1).role,'tool');
    assert.equal(last.messages.at(-1).content[0].text,'Windows test');
    assert.equal(last.messages.at(-2).source.provider,'chatgpt-siwc');
    // Use the installed projection. A stream stub alone cannot detect a missing
    // assistant source or an invalid follow-up after a successful command.
    const projected=await buildRequest(last,{model:last.model},async()=>'data:image/jpeg;base64,'+jpeg.toString('base64'));
    assert.match(JSON.stringify(projected),/function_call_output/);
  }
  assert.equal(calls.length,2);
});

test('one ordered eight-tool catalog regardless of phrasing, no incidental future methods', t=>{
  const {input}=fixture(t);
  const registry={get:()=>tool};
  const names=text=>computerTools({...input,userText:text},registry).catalog.map(item=>item.name);
  assert.equal(DESKTOP_TERMINAL_TOOLS.length,8);
  for (const text of ['帮我抽卡','帮我查下显存','@电脑 截图','看看浏览器','这个怎么点','别操作电脑','刚刚谁赢了？'])
    assert.deepEqual(names(text),DESKTOP_TERMINAL_TOOLS);
});

test('closing an HTTP question revokes the outstanding request before dispatch', async t=>{
  const {registry,calls,controller}=fixture(t);
  let request;
  const companion=new Companion({
    context:()=>({seed:'fixture',sessionId:'pet'}),
    infer:input=>{request=input; return new Promise(()=>{});},
  });
  t.after(()=>companion.close());
  const {id}=await companion.start({minutes:15,deliveryVersion:2});
  const pending=companion.chat(id,'@电脑 查看版本',jpeg,{signal:controller.signal});
  controller.abort();
  await assert.rejects(pending,e=>e.status===410);
  assert.ok(request.signal.aborted);
  assert.equal(computerTools(request,registry),undefined);
  assert.equal(calls.length,0);
});

test('normal follow-up can answer directly, keeping exactly the same projected tool and system prefix', async t=>{
  const {registry,requests,calls,service}=fixture(t);
  const companion=new Companion({
    context:()=>({seed:'fixture',sessionId:'pet'}),
    infer:request=>companionAstra({...request,computer:computerTools(request,registry,{hosts:['2']})}),
  });
  t.after(()=>companion.close());
  const {id}=await companion.start({minutes:15,deliveryVersion:2});
  assert.equal((await companion.chat(id,'@电脑 查看系统版本',jpeg)).answer,'Windows');
  service.adapter.stream=async function*(options){
    requests.push(options);
    assert.ok(consumeSiwcStep(service,options));
    yield {type:'block-end',index:0,block:{type:'text',text:'刚才查了系统。'}};
    yield {type:'finish',reason:{kind:'stop'}};
  };
  for(const [text,frame,detail] of [['刚才做了什么？',jpeg,true],['帮我抽卡',jpeg,false],['别操作电脑',jpeg,false],['纯文字',null,false]]){
    await companion.chat(id,text,frame,{detail});
    const payload=requests.at(-1).messages[1].content[0].text;
    assert.equal(JSON.parse(payload.slice(payload.indexOf('{'))).主人本轮原话,text);
  }
  const prefixes=await Promise.all(requests.map(async o=>{
    const wire=await buildRequest(o,{model:o.model},async()=>'data:image/jpeg;base64,'+jpeg.toString('base64'));
    assert.ok(wire.body.tools.length);
    assert.equal(wire.body.instructions,undefined);
    assert.equal(wire.body.input[0].role,'developer');
    assert.equal(wire.body.input[0].content[0].text,o.messages[0].content[0].text);
    return JSON.stringify([wire.body.input[0],wire.body.tools]);
  }));
  assert.equal(new Set(prefixes).size,1);
  assert.equal(calls.length,1);
  await companion.stop(id,false);
});

test('the fifth tool result keeps tools for the final answer, but a sixth call never executes', async t=>{
  const {service,requests,input,calls,registry}=fixture(t);
  const computer=computerTools(input,registry,{hosts:['2']});
  service.adapter.stream=async function*(options){
    requests.push(options);
    assert.ok(consumeSiwcStep(service,options));
    yield {type:'block-end',index:0,block:{type:'tool-call',id:String(requests.length),name,arguments:'{"host":"2"}'}};
    yield {type:'finish',reason:{kind:'tool-calls'}};
  };
  await assert.rejects(companionAstra({...input,computer}));
  assert.equal(calls.length,5);
  assert.equal(requests.length,6);
  for(const req of requests) assert.deepEqual(req.tools,computer.catalog);
});

test('explicit preset protocol field and configurable trusted hosts work without breaking legacy clients', async t => {
  const { registry, input, calls } = fixture(t);
  // Explicit preset flag blocks computer tools even on arbitrary wording.
  assert.equal(computerTools({ ...input, userText: '随便什么按钮文案', fromPreset: true }, registry).enabled, false);
  assert.equal(computerTools({ ...input, userText: '随便什么按钮文案', inputSource: 'preset' }, registry).enabled, false);
  // Explicit manual flag allows computer tools even if text resembles a legacy preset.
  assert.equal(computerTools({ ...input, userText: '这里是什么？', fromPreset: false }, registry).enabled, true);
  // Configurable trusted hosts propagate to tool schema enum and runtime validation.
  const multi = computerTools({ ...input, toolScope: {} }, registry, { hosts: ['2', 'lab-win'] });
  assert.deepEqual(multi.catalog[0].parameters.properties.host.enum, ['2', 'lab-win']);
  const ok = await multi.run({ name, id: 'h1', arguments: '{"host":"lab-win"}' }, input.signal, input.validate);
  assert.equal(ok[0].text, 'Windows test');
  const blocked = await multi.run({ name, id: 'h2', arguments: '{"host":"9"}' }, input.signal, input.validate);
  assert.match(blocked[0].text, /只能明确指定/);
  assert.equal(calls.length, 1);
  // Revoking a host mid-share takes effect immediately while keeping the tool catalog snapshot stable.
  const scope = {};
  let liveHosts = ['2'];
  const beforeRevoke = computerTools({ ...input, toolScope: scope }, registry, { hosts: liveHosts, currentHosts: () => liveHosts });
  liveHosts = ['work'];
  const afterRevoke = computerTools({ ...input, toolScope: scope }, registry, { hosts: liveHosts, currentHosts: () => liveHosts });
  assert.equal(beforeRevoke.catalog, afterRevoke.catalog);
  const denied = await afterRevoke.run({ name, id: 'h3', arguments: '{"host":"2"}' }, input.signal, input.validate);
  assert.match(denied[0].text, /无可授权主机/);
  assert.equal(calls.length, 1);
});
