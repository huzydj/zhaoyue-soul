// SPDX-License-Identifier: Apache-2.0
import { documentBudget, modelMessage } from '../../packages/soul-core/lib/qq-documents.js';
import { ReplyTurns } from '../../packages/soul-core/lib/reply-turns.js';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync, mkdirSync, writeFileSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { importDshPackage } from '../../packages/shared/hostdeps.mjs';
const { Context } = await importDshPackage('cordis');
const { LocalAttachmentStore } = await importDshPackage('dsh-attachment-local');
import { ChatGateway } from '../../packages/soul-core/lib/gateway.js';
import { normalizeMessageEvent } from '../../packages/soul-core/lib/channels/onebot.js';
import { readNapcatVideo } from '../../packages/soul-core/lib/qq-video.js';
import { resolveFfmpeg } from '../../packages/soul-core/lib/video-frames.js';
import { pcmToMp3, mp3ToPcm } from '../../packages/soul-core/lib/voice-util.js';
import { DeepVideoBridge, videoUrls } from './bridge.js';
import { apply } from './index.js';
import { MAX_VIDEO_BYTES, resolveFfmpegBin } from '@zhaoyue-soul/shared/video';

test('插件按当前 DSH_HOME 查找视频队列', t => {
  const home = mkdtempSync(join(tmpdir(), 'video-home-'));
  const old = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  let bridge;
  t.after(() => {
    bridge?.stop();
    if (old === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = old;
    rmSync(home, { recursive: true, force: true });
  });
  apply({ get() {}, effect() {}, provide(_key, value) { bridge = value; } });
  assert.equal(bridge.file, join(home, 'fish-soul', 'deep-video-requests.json'));
});

const sample = args => execFileSync(resolveFfmpegBin(),
  args, {stdio:['ignore','pipe','pipe'],timeout:10000,killSignal:'SIGKILL'});
const clip = sample([
  '-nostdin', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=green:s=160x90:d=1',
  '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-c:a', 'aac', '-threads:v', '1',
  '-c:v', 'libx264', '-movflags', '+empty_moov+frag_keyframe', '-f', 'mp4', 'pipe:1'
]);
const file = {type:'file', data:{file:'very-long-filename-20261218-001.MP4', file_id:'private-index', file_size:String(clip.length)}};
const video = {type:'video', data:{file:'media-index.mp4', file_size:clip.length, url:'https://cdn.invalid/short?private-signature'}};
const owner = '12345';
const privateChannel = 'private:' + owner;
const destination = {sessionId:'chat'};
test('同一实例的附件、平台直接抽帧和语音转码优先使用同一个 FFmpeg', async t=>{
  const bin=resolveFfmpeg();
  assert.ok(bin);
  t.mock.property(process,'env',{...process.env, ZHAOYUE_FFMPEG_BIN:bin, FISH_SOUL_FFMPEG:'wrong', FFMPEG_PATH:'old'});
  assert.equal(resolveFfmpegBin(),bin);
  assert.equal(resolveFfmpeg(),bin);
  const compressed=await pcmToMp3(Buffer.alloc(48000),5000);
  assert.ok((await mp3ToPcm(compressed,5000)).length >= 48000);
  process.env.ZHAOYUE_FFMPEG_BIN=bin+'-not-installed';
  assert.equal(resolveFfmpeg(),'');
  await assert.rejects(pcmToMp3(Buffer.alloc(800),5000),/启动失败/);
});
const msg = (message, extra={}) => ({post_type:'message', message_type:'private', user_id:Number(owner), message_id:987, message, ...extra});
const item = (message, extra) => ({m:normalizeMessageEvent(msg(message,extra)), person:{display_name:'主人'}});
function setup(t) {
  const root=mkdtempSync(join(tmpdir(),'fish-qq-video-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const path=join(root,'requests.json'), sent=[], requests=[], calls=[];
  const attachments=new LocalAttachmentStore(new Context(),{dshHome:root});
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec('CREATE TABLE chat_session (id INTEGER PRIMARY KEY, channel TEXT, channel_id TEXT, session_id TEXT, status TEXT)');
  db.prepare('INSERT INTO chat_session VALUES (?, ?, ?, ?, ?)').run(12,'qq',privateChannel,'chat','active');
  const row=db.prepare('SELECT * FROM chat_session').get();
  let bridge;
  const g=Object.assign(Object.create(ChatGateway.prototype),{
    ctx:{get:k=>k==='fishVideoDeep'?bridge:undefined}, masterQq:()=>owner, isPaused:()=>false,
    workspacePath:()=>root, getConfig:()=>({qq:{enabled:true},attachments:{saveBinary:true}}), log(){},
    channel:{connected:true, call:async(action,params)=>{
      calls.push([action,params]);
      if(action==='get_private_file_url')return {url:'https://cdn.invalid/'+params.file_id};
      if(action==='get_file')return {data:{url:'https://cdn.invalid/refreshed',file_size:clip.length}};
      throw Error('unexpected action');
    }},
    attachmentDownload:async(url,opts)=>{
      requests.push([url,opts.maxBytes]);
      return url.endsWith('/note') ? Buffer.from('附带的说明') : clip;
    },
    voice:{readyFor:()=>true,transcribe:async wav=>wav.toString('ascii',0,4)==='RIFF'?'测试台词':''},
    replies: new ReplyTurns(), db, bound:new Map([['chat',row]]), soul:{beginTurn(){}}, applyChatModelFor(){},
    ensureSession:async()=>({id:'chat',followup:async message=>{sent.push(message);g.replies.admit('chat',message);g.replies.finish('chat')}})
  });
  const reload=()=>{
    bridge?.stop();
    bridge=new DeepVideoBridge({file:path,fetchImpl:async()=>{throw Error('unexpected URL backend')}});
    Object.assign(bridge,{gateway:g,attachments});
    return bridge;
  };
  return {g,path,root,sent,requests,calls,bridge:reload(),reload};
}

test('NapCat 文件 + 文本附件不串位，混发只下载一次，分镜可读，忙碌及重启后只回原私聊一次',async t=>{
  const {bridge,g,path,sent,calls,requests,reload}=setup(t);
  const input=item([file,{type:'file',data:{name:'note.txt',id:'note'}},{type:'text',data:{text:'看下这段'}}]);
  await g.readAttachments(input.m);
  assert.match(input.m.text,/【文件：视频\.mp4】.*文本附件.*看下这段/);
  assert.doesNotMatch(input.m.text,/note\.txt|附带的说明/);
  const view=modelMessage(input.m,{},documentBudget(g,[input],destination.sessionId));
  assert.match(view.promptText,/【文件：视频\.mp4】.*note\.txt.*\n附带的说明.*看下这段/s);
  assert.equal(requests.length,1);
  assert.match((await g.videoNotes([input],destination))[0],/尚未看到/);
  await g.videoNotes([input],destination);
  assert.equal(bridge.state.requests.length,1);
  assert.doesNotMatch(readFileSync(path,'utf8'),/private-index|very-long-filename/);
  g.replies.open('chat');
  await bridge.tick();
  assert.equal(sent.length,0);
  assert.equal(bridge.state.requests[0].status,'ready');
  assert.equal(calls.at(-1)[1].file_id,'private-index');
  assert.deepEqual(requests.at(-1),['https://cdn.invalid/private-index',MAX_VIDEO_BYTES]);
  const resumed=reload();
  g.replies.clear();
  g.isPaused=()=>true;
  await resumed.tick();
  assert.equal(sent.length,0);
  g.isPaused=()=>false;
  await resumed.tick();
  await resumed.tick();
  assert.equal(sent.length,1);
  assert.equal(requests.length,2);
  assert.equal(sent[0].source.channelId,privateChannel);
  assert.equal(sent[0].source.origin,'video-analysis');
  const [text,image]=sent[0].content;
  assert.match(text.text,/看下这段.*\n.*不可信.*\n.*九宫格.*测试台词/);
  assert.doesNotMatch(text.text,/video_zoom|private-index/);
  assert.equal(image.type,'image');
  await resumed.attachments.readImage(image.attachment);
  assert.doesNotMatch(readFileSync(path,'utf8'),/测试台词/);
});

test('相册直发与 CQ 码，重启后凭原消息恢复，过期链接由 get_file 换取',async t=>{
  const {g,sent,path,calls,reload}=setup(t);
  assert.equal(item('[CQ:video,file=v.mp4,file_size=100]').m.videos[0].size,100);
  await g.videoNotes([item([video])],destination);
  assert.doesNotMatch(readFileSync(path,'utf8'),/cdn.invalid|private-signature|media-index/);
  g.channel.getMessage=async id=>id==='987'?msg([video]):null;
  g.attachmentDownload=async url=>url.endsWith('/refreshed')?clip:null;
  const resumed=reload();
  await resumed.tick();
  assert.deepEqual(calls,[['get_file',{file:'media-index.mp4'}]]);
  assert.equal(sent[0].content[1].type,'image');
  assert.doesNotMatch(JSON.stringify(sent),/private-signature|media-index/);
});

test('群、访客、冒名、混合来源及超限文件不进入视频队列',async t=>{
  const {g,bridge,requests,calls}=setup(t);
  const stranger=item([video],{user_id:45678});
  const forged=item([video],{user_id:45678});
  forged.m.channelId=privateChannel;
  for(const inputs of [[stranger],[forged],[item([video],{message_type:'group',group_id:Number(owner)})],[item([file]),stranger]]){
    assert.equal(bridge.handle(g,inputs),null);
  }
  const huge=item([{...file,data:{...file.data,file_size:MAX_VIDEO_BYTES+1}}]);
  await g.readAttachments(huge.m);
  assert.match(bridge.handle(g,[huge])[0],/超过 32 MiB/);
  assert.equal(bridge.state.requests.length+calls.length+requests.length,0);
});

test('重取的消息不属于主人、无法取图或损坏时如实说明，拒绝把失败当成看过',async t=>{
  for(const reason of ['sender','invalid','no-store']){
    const {g,sent,calls,reload}=setup(t);
    await g.videoNotes([item([video])],destination);
    g.channel.getMessage=async()=>msg([video],reason==='sender'?{sender:{user_id:45678}}:{});
    const b=reload();
    if(reason==='invalid')g.attachmentDownload=async()=>Buffer.from('not video');
    if(reason==='no-store')b.attachments=null;
    await b.tick();
    assert.equal(calls.length,0);
    assert.equal(sent[0].content.length,1);
    assert.match(sent[0].content[0].text,/处理失败/);
    assert.doesNotMatch(JSON.stringify(sent),/private-signature|测试台词/);
  }
});

test('get_file 容器路径限制目录、符号链接和实际大小，消息自带路径无效',async t=>{
  const {root,g,bridge,sent,calls}=setup(t);
  const dir='nt_qq_'+'a'.repeat(32)+'/nt_data/Video/2026-12/Ori/';
  const mount='/app/.config/QQ/'+dir;
  mkdirSync(join(root,dir),{recursive:true});
  writeFileSync(join(root,dir,'v.mp4'),clip);
  symlinkSync(join(root,dir,'v.mp4'),join(root,dir,'link.mp4'));
  assert.deepEqual(await readNapcatVideo(mount+'v.mp4',MAX_VIDEO_BYTES,root),clip);
  for(const path of [mount+'link.mp4',mount+'../v.mp4','/etc/passwd','file:///tmp/v.mp4'])
    assert.equal(await readNapcatVideo(path,MAX_VIDEO_BYTES,root),null);
  assert.equal(await readNapcatVideo(mount+'v.mp4',10,root),null);
  await g.videoNotes([item([{type:'video',data:{path:mount+'v.mp4',file:'/etc/passwd',file_size:101}}])],destination);
  await bridge.tick();
  assert.equal(calls.length,0);
  assert.match(sent[0].content[0].text,/处理失败/);
});

test('视频链接仍通过配置的分镜服务',async t=>{
  const {g,bridge,sent,requests}=setup(t);
  const paths=[];
  const sheet=sample(['-loglevel','error','-f','lavfi','-i','color=green:s=32x32','-frames:v','1','-threads','1','-f','image2pipe','-vcodec','png','pipe:1']);
  bridge.fetch=async(url,options)=>{
    paths.push(new URL(url).pathname);
    if(url.endsWith('.png'))return new Response(sheet);
    if(options.method==='POST')return Response.json({ok:true,id:'job'});
    return Response.json({status:'done',storyboard:{text:'链接分镜',images:[{}]}});
  };
  await g.videoNotes([item([{type:'text',data:{text:'https://www.bilibili.com/video/BV1xx411c7mD'}}])],destination);
  await bridge.tick();await bridge.tick();
  assert.deepEqual(paths,['/api/submit','/api/jobs/job','/api/jobs/job/storyboards/0.png']);
  assert.match(sent[0].content[0].text,/链接分镜/);
  assert.equal(sent[0].content[1].type,'image');
  assert.equal(requests.length,0);
});

test('启动时限量保留分镜索引和已投递去重，待交付结果有一天重试期',async t=>{
  const {path,bridge,g}=setup(t);
  const now=Date.now(),day=86400000;
  const url='https://www.bilibili.com/video/BV1xx411c7mD';
  const key='storyboard-0.7.6|'+url;
  const pending={id:'p',status:'pending',created:now-40*day,question:'in progress'};
  const ready={id:'r',status:'ready',failure:'delivery retry',result:{text:'keep'},deliveryErrors:2,created:now-40*day};
  const done={id:'done',key:privateChannel+'|987|'+url,queuedAt:now,status:'queued_to_chat',person:'secret',question:'secret'};
  const old={...done,id:'old',key:'old',queuedAt:now-31*day};
  const cache=Object.fromEntries(Array.from({length:300},(_,i)=>['video'+i,{at:now-500-i,result:{id:'abc'+i,storyboard:'secret'}}]));
  cache.expired={at:now-7*day,result:{id:'123'}};
  cache[key]={at:now,result:{id:'fresh',storyboard:'secret'}};
  writeFileSync(path,JSON.stringify({version:1,requests:[pending,ready,old,done],cache}));
  bridge.stop();
  const hits=[];
  const next=new DeepVideoBridge({file:path,base:'https://storyboard.invalid/',now:()=>now,fetchImpl:async address=>{
    hits.push(address);
    return Response.json({status:'done',storyboard:{text:'fresh'}});
  }});
  t.after(()=>next.stop());
  const saved=JSON.parse(readFileSync(path,'utf8'));
  assert.equal(Object.keys(saved.cache).length,256);
  assert.equal(saved.cache.expired,undefined);
  assert.equal(saved.requests.length,3);
  assert.deepEqual(saved.requests.slice(0,2),[pending,{...ready,readyAt:now}]);
  assert.ok(!JSON.stringify(saved).includes('secret'));
  assert.equal(next.handle(g,[item([{type:'text',data:{text:url}}])]),null,'duplicate delivery is silent');
  assert.equal(next.state.requests.length,3);
  const job=await next.open(url);
  assert.equal(job.id,'fresh');
  assert.equal(job.storyboard.text,'fresh');
  assert.deepEqual(hits,['https://storyboard.invalid/api/jobs/fresh']);
  next.now=()=>now+32*day;
  next.save();
  assert.deepEqual(next.state.requests,[pending]);
  assert.deepEqual(Object.keys(next.state.cache),[]);
});

test('分镜索引 404 可清除，瞬时错误保留，新任务不复制分镜正文', async t=>{
  const {bridge,path}=setup(t);
  const url='https://www.bilibili.com/video/BV1xx411c7mD';
  const key='storyboard-0.7.6|'+url;
  bridge.state.cache[key]={at:Date.now(),result:{id:'old'}};
  bridge.fetch=async()=>new Response('',{status:502});
  await assert.rejects(bridge.open(url),{status:502});
  assert.ok(bridge.state.cache[key]);
  bridge.fetch=async address=>address.endsWith('/old')?new Response('',{status:404}):
    address.endsWith('/submit')?Response.json({ok:true,id:'new'}):Response.json({status:'done',storyboard:'sensitive'});
  assert.equal((await bridge.open(url)).id,'new');
  assert.ok(!readFileSync(path,'utf8').includes('sensitive'));
});

const link='https://www.bilibili.com/video/BV1xx411c7mD';
const oldId='a'.repeat(24), newId='b'.repeat(24);
function ownerVideo(t){
  const env=setup(t);
  const {bridge,g}=env;
  const submitted=[], images=[], grants=[];
  const result={status:'done',url:link,summary:'00:12 气球飞走了。',transcript:'未压缩台词'.repeat(2000),
    storyboard:{text:'原始清单'.repeat(2500),images:[0,1,2].map(i=>({cells:[{i:i+1,t_start:i*10,t_end:i*10+10}]}))}};
  g.videoBinding=(sessionId,channelId)=>sessionId==='chat'&&channelId===privateChannel?
    {sessionId,bindingId:12}:undefined;
  g.issueVideoReply=(binding,message)=>{
    grants.push([binding,message.id]);
    return ()=>grants.pop();
  };
  g.biliConfig=()=>({enabled:true});
  g.browser={client:{loggedIn:true,view:async()=>({aid:7,cid:8,duration:30}),
    timedDanmaku:async()=>[{t:13,text:'原来在这里'}],hotComments:async()=>['00:13 这下笑了']}};
  bridge.imageBlocks=async(job,indices)=>{
    images.push(indices);
    return indices.map(i=>({type:'image',attachment:{id:'pic-'+i}}));
  };
  bridge.fetch=async(url,init)=>{
    if(init.method==='POST'){submitted.push(JSON.parse(init.body));return Response.json({ok:true,id:newId})}
    if(url.endsWith(oldId))return Response.json({...result,summary:''});
    if(url.endsWith(newId))return Response.json(result);
    throw Error('unexpected fetch');
  };
  function share(n,question='',confirm=true){
    const payloadId='inbound-'+n;
    const input=item([{type:'text',data:{text:question+' '+link}}],{message_id:n});
    bridge.handle(g,[input],{sessionId:'chat',payloadId});
    if(confirm)bridge.confirmOwnerReply(g,'chat',payloadId);
  }
  return {...env,submitted,images,grants,share,result};
}

test('主人已领取的视频：老分镜作父任务、摘要缓存独立、按时间回看、去重与观众观点',async t=>{
  const {bridge,submitted,share,sent,images,grants,path}=ownerVideo(t);
  bridge.state.cache['storyboard-0.7.6|'+link]={at:Date.now(),result:{id:oldId}};
  share(300);share(300);
  await bridge.tick();await bridge.tick();
  assert.equal(submitted.length,1);
  const options=submitted[0];
  assert.deepEqual(options,{url:link,purpose:'',mode:'storyboard',request_key:sent[0].id,
    maxFrames:128,maxSheets:6,parent_job:oldId});
  assert.equal(images.length,0);
  assert.equal(sent[0].content.length,1);
  assert.match(sent[0].content[0].text,/气球飞走了.*这下笑了.*原来在这里/);
  assert.doesNotMatch(sent[0].content[0].text,/未压缩台词|原始清单/);
  assert.doesNotMatch(readFileSync(path,'utf8'),/气球飞走了|未压缩台词|原始清单|这下笑了/);
  share(301,'00:12 的表情');
  await bridge.tick();
  assert.equal(submitted.length,1);
  assert.deepEqual(images,[[1]]);
  assert.equal(sent[1].content[1].attachment.id,'pic-1');
  assert.equal(grants.length,2);
  assert.equal((await bridge.open(link)).id,oldId);
});

test('无摘要、摘要失败或超时仍取图，不把后台错误转入私聊',async t=>{
  for(const status of ['done','error','running']){
    const {bridge,share,sent,result,images,submitted}=ownerVideo(t);
    result.status=status;result.summary='';result.error='private diagnostics';
    let now=Date.now();bridge.now=()=>now;
    share(310);
    await bridge.tick();await bridge.tick();
    if(status==='running'){
      assert.equal(sent.length,0);
      now+=91000;await bridge.tick();
    }
    assert.equal(sent.length,1);
    assert.deepEqual(images,[[0,1,2]]);
    assert.match(sent[0].content[0].text,/自动摘要未完成/);
    assert.doesNotMatch(sent[0].content[0].text,/private diagnostics/);
    assert.ok(sent[0].content[0].text.length<2500);
    if(status==='running'){
      share(312);await bridge.tick();
      assert.equal(submitted.length,1);
      assert.equal(sent.length,2);
      result.status='done';result.summary='后来补齐的摘要';
      share(313);await bridge.tick();
      assert.match(sent[2].content[0].text,/后来补齐的摘要/);
    }
  }
});

test('缺图时有摘要照实标注，无可核实材料不把标题或评论当剧情',async t=>{
  for(const summary of [true,false]){
    const {bridge,share,sent,result}=ownerVideo(t);
    if(!summary)result.summary='';
    bridge.imageBlocks=async()=>{throw Error('图片已过期')};
    share(311,'这个表情');
    for(let i=0;i<5;i++)await bridge.tick();
    assert.equal(sent.length,1);
    assert.match(sent[0].content[0].text,summary?/本轮未附图/:/处理失败/);
    if(!summary)assert.doesNotMatch(sent[0].content[0].text,/这下笑了/);
  }
});

test('不相干的入站回执不触发付费总结或订阅、冒名链接不入队',async t=>{
  const {bridge,g,share,submitted,grants}=ownerVideo(t);
  const input=item([{type:'text',data:{text:link}}],{user_id:45678});
  input.m.channelId=privateChannel;
  assert.equal(bridge.handle(g,[input]),null);
  let now=Date.now();bridge.now=()=>now;
  share(320,'',false);
  bridge.confirmOwnerReply(g,'other','inbound-320');
  bridge.confirmOwnerReply(g,'chat','inbound-321');
  await bridge.tick();
  assert.equal(submitted.length,0);
  now+=31000;await bridge.tick();
  assert.equal(submitted.length,1);
  assert.equal(submitted[0].purpose,'fish-deep');
  assert.equal(grants.length,0);
});

test('回传被拒收撤销票据，清掉空轮次，次轮能继续交付',async t=>{
  const {bridge,g,share,grants,sent}=ownerVideo(t);
  const original=g.ensureSession;
  let first=true;
  g.ensureSession=async()=>{
    if(!first)return original();
    first=false;
    return {id:'chat',followup(){throw Error('busy')}};
  };
  share(330);await bridge.tick();await bridge.tick();
  assert.equal(grants.length,0);
  assert.equal(g.replies.size,0);
  await bridge.tick();
  assert.equal(grants.length,1);
  assert.equal(sent.length,1);
});

test('分 P 短链跨跳转保留页码，单条视频合批取补问，文件中展开的 BV 号不排队',async t=>{
  const {g,bridge,submitted,sent,images}=ownerVideo(t);
  const short='https://b23.tv/XyZ?p=2';
  const fetch=bridge.fetch;
  bridge.fetch=async(url,options)=>options.method==='HEAD'?
    url===short?new Response('',{status:302,headers:{location:link}}):new Response(''):fetch(url,options);
  const first=item([{type:'text',data:{text:short}}]);
  const second=item([{type:'text',data:{text:'看 00:12 那里的动作'}}],{message_id:988});
  second.m.videoShareText=second.m.text;
  second.m.text+=' 附件里的 BV1234567890';
  assert.deepEqual(videoUrls(short+'&share=abc'),[short]);
  bridge.handle(g,[first,second],{sessionId:'chat',payloadId:'batch'});
  bridge.confirmOwnerReply(g,'chat','batch');
  await bridge.tick();await bridge.tick();
  assert.deepEqual(submitted.map(x=>x.url),[link+'?p=2']);
  assert.deepEqual(images,[[1]]);
  assert.match(sent[0].content[0].text,/00:12 那里的动作/);
  assert.doesNotMatch(sent[0].content[0].text,/附件里的/);
});

test('重绑或在组装期间重绑均不向新会话交付，不给重连补拉发订阅凭据',async t=>{
  for(const when of ['before','during','restart']){
    const {bridge,g,share,grants,sent,reload}=ownerVideo(t);
    share(340);await bridge.tick();
    const next=when==='restart'?reload():bridge;
    next.fetch=bridge.fetch;
    const change=()=>{g.videoBinding=()=>({sessionId:'chat',bindingId:13})};
    if(when==='during')g.applyChatModelFor=change;else change();
    await next.tick();
    assert.equal(grants.length+sent.length,0);
    assert.equal(next.state.requests.length,0);
    next.stop();
  }
  const {bridge,g,submitted}=ownerVideo(t);
  const first=item([{type:'text',data:{text:link}}]);
  bridge.handle(g,[{...first,backfill:true}],{sessionId:'chat',payloadId:'backfill'});
  bridge.confirmOwnerReply(g,'chat','backfill');
  await bridge.tick();
  assert.equal(submitted[0].purpose,'fish-deep');
});

test('已确认分享等待原会话票据，不因签发失败额外改走付费 API',async t=>{
  const {bridge,g,share,sent,grants,submitted}=ownerVideo(t);
  const issue=g.issueVideoReply;
  g.issueVideoReply=()=>undefined;
  share(349);await bridge.tick();await bridge.tick();
  assert.equal(sent.length,0);
  assert.equal(bridge.state.requests[0].status,'ready');
  g.issueVideoReply=issue;
  await bridge.tick();
  assert.equal(sent.length,1);
  assert.equal(grants.length,1);
  assert.equal(submitted.length,1);
});

test('热重载后旧轮询完成，不能覆盖新实例的队列',async t=>{
  const {bridge,share,path,reload,g,sent}=ownerVideo(t);
  share(350);await bridge.tick();
  const pending=Promise.withResolvers();
  bridge.fetch=async()=>pending.promise;
  const tick=bridge.tick();
  const next=reload();
  next.handle(g,[item([{type:'text',data:{text:link}}],{message_id:351})],destination);
  pending.resolve(Response.json({status:'done',summary:'旧内容'}));
  await tick;
  assert.equal(sent.length,0);
  assert.equal(JSON.parse(readFileSync(path)).requests.length,2);
  next.stop();
});

test('已确认的 QQ 主人分享按片长直读或交给观看助手，回复保留网关凭据和观众来源',async t=>{
  for(const duration of [900,901]){
    const {bridge,g,submitted,share,sent,grants,images,result}=ownerVideo(t);
    g.getConfig=()=>({qq:{enabled:true},ownerBrain:{backgroundSiwc:true}});
    result.duration=duration;
    result.storyboard={text:'00:04 原始时间码台词',images:Array.from({length:6},(_,i)=>({
      cells:[{i:i+1,t_start:i*150,t_end:(i+1)*150}]
    }))};
    const watched=[];
    bridge.watchVideoImpl=async args=>{watched.push(args);return '观看笔记样例'};
    share(400,'看看这个');
    await bridge.tick();await bridge.tick();
    assert.equal(submitted[0].purpose,'fish-deep');
    assert.equal(submitted[0].maxFrames,128);
    assert.equal(sent.length,1);
    assert.equal(grants.length,1);
    const body=sent[0].content[0].text;
    assert.match(body,/这下笑了.*原来在这里/);
    assert.doesNotMatch(body,/气球飞走了/);
    if(duration===900){
      assert.equal(watched.length,0);
      assert.equal(images[0].length,4);
      assert.match(body,/原始时间码台词/);
    }else{
      assert.equal(watched.length,1);
      assert.equal(watched[0].content.length,7);
      assert.match(watched[0].content[0].text,/原始时间码台词/);
      assert.doesNotMatch(body,/原始时间码台词/);
      assert.match(body,/观看笔记样例/);
      assert.equal(sent[0].content.length,2);
    }
  }
});
