import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { apply, formatCodexCallbackText, loadJobs, reconcileStaleJobs, resolveAllowedCwd, spawnDetachedRunner, stopRunningJob } from './index.mjs';
import { restartService } from './restart.mjs';

async function makeTempEnv(t) {
  const root = await mkdtemp(join(tmpdir(), 'fish-codex-bridge-'));
  const allowed = join(root, 'codex');
  const project = join(allowed, 'fish-soul');
  const outside = join(root, 'outside');
  const jobsDir = join(root, 'jobs');
  const binDir = join(root, 'bin');
  await mkdir(project, { recursive: true });
  await mkdir(outside, { recursive: true });
  await mkdir(jobsDir, { recursive: true });
  await mkdir(binDir, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, allowed, project, outside, jobsDir, binDir };
}

async function makeFakeCli(binDir, scriptBody) {
  const p = join(binDir, 'fake-cli');
  await writeFile(p, `#!/usr/bin/env bash\n${scriptBody}\n`, 'utf8');
  await chmod(p, 0o755);
  return p;
}

function mountBridge(opts, gatewayStub) {
  let tools;
  const hooks = new Map();
  const stops = [];
  const ctx = {
    get: (id) => (id === 'fishSoulGateway' ? gatewayStub : null),
    effect: (fn) => { const stop = fn(); if (typeof stop === 'function') stops.push(stop); },
    on: (ev, fn) => { if (!hooks.has(ev)) hooks.set(ev, []); hooks.get(ev).push(fn); },
    tools: { include: source => { tools = source; } }
  };
  const bridge = apply(ctx, { healthUrl: '', ...opts });
  const assemble = async id => ({ tools: [{ name: 'remember' }, ...tools.getAll({ id })] });
  return {
    tool: tools.get(opts.toolName ?? 'codex_task'),
    assemble,
    poll: bridge.pollCompletedJobs,
    stop: () => { for (const s of stops.reverse()) s(); }
  };
}

test('自定义 CLI 工具名跟随注册、提示和授权，未验证的会话不能触发它', async t => {
  const { jobsDir, allowed } = await makeTempEnv(t);
  let registered;
  const bridge = mountBridge({ jobsDir, allowedRoots: [allowed], toolName: 'local_cli' }, {
    registerOwnerTool(spec) { registered = spec; return () => { registered = null; }; },
    isMasterPrivateToolSession: sid => sid === 'owner',
    isOwnerTurnAuthorized: () => false
  });
  assert.equal(registered.name, 'local_cli');
  assert.equal(registered.role, 'cli');
  assert.deepEqual(registered.capabilities, ['interactive']);
  assert.equal(registered.definition, bridge.tool);
  assert.equal(registered.quietProgress, true);
  assert.match(registered.compactPrompt, /^local_cli:/);
  assert.ok((await bridge.assemble('owner')).tools.some(tool => tool.name === 'local_cli'));
  assert.deepEqual((await bridge.assemble('other')).tools.map(tool => tool.name), ['remember']);
  assert.match(await bridge.tool.execute({ action: 'status' }, { sessionId: 'owner' }), /^local_cli 只能在已验证/);
  bridge.stop();
  assert.equal(registered, null);
});

test('异步核对只看运行中的已登记单元，状态查询期间完成的回执不可被冲掉', async t => {
  const { jobsDir } = await makeTempEnv(t);
  const file = id => join(jobsDir,id+'.json');
  const write = job => writeFile(file(job.id), JSON.stringify(job));
  const row = {id:'cx_race',unit:'fish-codex-cx_race',status:'running',startedAt:1};
  await write(row);
  await write({...row,id:'cx_done',unit:'fish-codex-cx_done',status:'done'});
  await write({...row,id:'cx_other',unit:'fish-codex-cx_other'});
  await write({...row,id:'cx_starting',unit:'fish-codex-cx_starting',startedAt:19999});
  const checks=[];
  const jobs=await reconcileStaleJobs(jobsDir,20000,async unit=>{
    checks.push(unit);
    if (unit.endsWith('other')) return null;
    await write({...row, status:'done', summary:'finished during query', runnerPid:9999999});
    return false;
  });
  assert.deepEqual(checks.sort(),['fish-codex-cx_other','fish-codex-cx_race']);
  assert.equal(jobs.find(j=>j.id==='cx_race').summary,'finished during query');
  assert.equal(jobs.find(j=>j.id==='cx_other').status,'running');
  assert.equal(jobs.find(j=>j.id==='cx_starting').status,'running');
});

test('systemd 单元先登记且只透传环境名，快速退出不会退回 running', {
  skip: !existsSync('/usr/bin/systemd-run'),
}, async t=>{
  const {jobsDir,project}=await makeTempEnv(t);
  const job={id:'cx_fast',startedAt:Date.now(),cwd:project,type:'codex',status:'running'};
  const file=join(jobsDir,job.id+'.json');
  const run=async (_program,args,options)=>{
    const saved=JSON.parse(await readFile(file,'utf8'));
    assert.equal(saved.unit,'fish-codex-cx_fast');
    assert.equal(options.env.TZ,'UTC');
    assert.equal(options.env.ZHAOYUE_SOUL_HEALTH_URL,'http://health.invalid/status');
    assert.equal(options.env.PRIVATE_MARKER,undefined);
    assert.ok(args.includes('--setenv=TZ'));
    assert.ok(args.includes('--setenv=ZHAOYUE_SOUL_HEALTH_URL'));
    assert.equal(args.at(-3),process.execPath);
    assert.ok(!args.some(a=>a.includes('UTC')||a.includes('PRIVATE_MARKER')||a.includes('health.invalid')));
    await writeFile(file,JSON.stringify({...saved,status:'done',runnerPid:42,cliPid:43,summary:'ok'}));
  };
  await spawnDetachedRunner(job,file,{useSystemdRun:true,env:{
    TZ:'UTC',PRIVATE_MARKER:'never',ZHAOYUE_SOUL_HEALTH_URL:'http://health.invalid/status'
  },run});
  const [done]=loadJobs(jobsDir);
  assert.deepEqual([done.status,done.runnerPid,done.cliPid,done.summary],['done',42,43,'ok']);
});

test('发出启动请求后超时不重复派发，取消请求只能由运行器或退出确认收尾', {
  skip: !existsSync('/usr/bin/systemd-run'),
}, async t=>{
  const {jobsDir,project}=await makeTempEnv(t);
  const job={id:'cx_uncertain',startedAt:Date.now(),cwd:project,type:'codex',status:'running',delivered:false};
  const file=join(jobsDir,job.id+'.json');
  let launches=0;
  await assert.rejects(spawnDetachedRunner(job,file,{
    useSystemdRun:true,run:async()=>{launches++;throw Error('timeout')}
  }), /timeout/);
  assert.equal(launches,1);
  await writeFile(file+'.cancel','');
  assert.equal((await reconcileStaleJobs(jobsDir,job.startedAt+9000,async()=>true))[0].status,'running');
  const [cancelled]=await reconcileStaleJobs(jobsDir,job.startedAt+10000,async()=>false);
  assert.equal(cancelled.status,'cancelled');
  assert.equal(cancelled.delivered,true);
});

test('重启仅认实际状态，未配置健康地址不探测，HTTP 不跟随跳转', async () => {
  let time = 0, active = 'active', responses = [], requests = [];
  const commands = [];
  const deps = {
    exec: (bin, args) => { commands.push([bin, ...args]); return active; },
    now: () => time,
    wait: async ms => { time += ms; },
    request: async (url, opts) => {
      requests.push([url, opts.redirect]);
      return { ok: responses.shift() ?? false };
    },
  };
  const service = 'test.service';
  const healthUrl = 'http://service.invalid/status';
  const custom = await restartService(service, { command: 'fixture' }, deps);
  assert.deepEqual(commands, [['bash','-c','fixture']]);
  assert.match(custom.detail, /未检查服务状态/);
  const unit = await restartService(service, {}, deps);
  assert.deepEqual(commands.slice(1), [['systemctl','--user','restart',service],['systemctl','--user','is-active',service]]);
  assert.match(unit.detail, /active.*未检查应用健康/);
  assert.equal(requests.length, 0);
  responses = [false, true];
  const http = await restartService(service, { healthUrl }, deps);
  assert.match(http.detail, /HTTP 健康检查通过/);
  assert.deepEqual(requests, [[healthUrl,'error'], [healthUrl,'error']]);
  const failed = await restartService(service, { command: 'fixture', healthUrl }, deps);
  assert.equal(failed.ok, false);
  assert.match(failed.error, /HTTP 健康检查未通过/);
  assert.doesNotMatch(JSON.stringify(failed), /service.invalid|fixture/);
  active = 'inactive';
  requests = [];
  assert.match((await restartService(service, { healthUrl }, deps)).error, /未确认用户服务进入 active/);
  assert.equal(requests.length, 0);
  commands.length = 0;
  for (const url of ['file:///invalid', 'https://user:password@service.invalid/']) {
    assert.match((await restartService(service, { healthUrl: url }, deps)).error, /未执行重启/);
  }
  assert.equal(commands.length, 0);
});

test('派单仅接受网关认证的原始绑定，不能使用调用参数或回查其他会话补齐', async t => {
  const { jobsDir, project } = await makeTempEnv(t);
  const route = { sessionId:'synthetic', channelId:'private:owner' };
  const exec = { ...route, bindingId:50 };
  const gateway = { isOwnerTurnAuthorized:()=>true, chatForSession:()=>({ id:50, channel_id:route.channelId }) };
  const b = mountBridge({ jobsDir, allowedRoots:[project], useSystemdRun:false, codexBin:join(project,'never-run'),
    runnerEnv:{ CODEX_BRIDGE_RESTART_CMD:'exit 44' } }, gateway);
  t.after(() => b.stop());
  for (const current of [undefined, route, {...route,bindingId:0}, {...route,bindingId:'50'}]) {
    gateway.currentTurnRoute = current && (()=>current);
    for (const action of ['start','restart_self']) {
      assert.match(await b.tool.execute({action, prompt:'denied'}, exec), /只能在已验证的主人私聊/);
    }
  }
  assert.deepEqual(loadJobs(jobsDir), []);
});

test('临时离线可重投，绑定失效和旧记录终止重投，回传期间替换的记录不被改写', async t => {
  const { jobsDir } = await makeTempEnv(t);
  const row = { status:'done', type:'codex', sessionId:'original', channelId:'bili:owner', bindingId:77,
    startedAt:1, delivered:false };
  const save = job => writeFile(join(jobsDir, job.id+'.json'), JSON.stringify(job));
  await save({ ...row, id:'cx_stale' });
  await save({ ...row, id:'cx_retry' });
  await save({ ...row, id:'cx_legacy', bindingId:undefined });
  await save({ ...row, id:'cx_replace' });
  const attempts = {};
  const b = mountBridge({ jobsDir, pollIntervalMs:60_000 }, {
    deliverCodexResult:async job=>{
      attempts[job.id] = (attempts[job.id] ?? 0) + 1;
      if (job.id === 'cx_retry') return attempts[job.id] === 2;
      if (job.id === 'cx_replace') {
        if (job.bindingId === 78) return false;
        await save({ ...row, id:job.id, bindingId:78 });
        return true;
      }
      return 'stale';
    }
  });
  t.after(() => b.stop());
  await b.poll();
  await b.poll();
  await b.poll();
  assert.deepEqual(attempts, { cx_stale:1, cx_legacy:1, cx_retry:2, cx_replace:3 });
  for (const job of loadJobs(jobsDir)) {
    assert.equal(job.delivered, job.id==='cx_retry');
    if (job.id === 'cx_stale' || job.id === 'cx_legacy') assert.equal(job.deliveryStatus, 'stale');
    if (job.id === 'cx_replace') assert.equal(job.bindingId, 78);
  }
});

test('显式探测地址和旧配置均在重启前校验，失败通过原会话回传', async t => {
  const { jobsDir, project } = await makeTempEnv(t);
  const restartFlag = join(jobsDir, 'unexpected-restart');
  const invalid = 'file:///invalid-health-url';
  const delivered = [];
  const gateway = {
    isOwnerTurnAuthorized:()=>true,
    currentTurnRoute:()=>({sessionId:'original',channelId:'bili:owner',bindingId:81}),
    deliverCodexResult:async (job,text)=>{delivered.push({job,text});return true;},
  };
  for (const healthUrl of [invalid, undefined]) {
    const previous = delivered.length;
    const b = mountBridge({jobsDir, allowedRoots:[project], useSystemdRun:false, pollIntervalMs:50,
      healthUrl, restartDelayMs:0, runnerEnv:{
        FISH_SOUL_HEALTH_URL: healthUrl ? '' : invalid,
        CODEX_BRIDGE_RESTART_CMD:'touch '+restartFlag,
      }}, gateway);
    t.after(() => b.stop());
    await b.tool.execute({action:'restart_self'},{sessionId:'injected',channelId:'private:other',bindingId:99});
    for (let i=0;i<100 && delivered.length===previous;i++) await new Promise(r=>setTimeout(r,30));
    b.stop();
    assert.equal(delivered.length,previous+1);
    const {job,text} = delivered.at(-1);
    assert.deepEqual([job.sessionId,job.channelId,job.bindingId],['original','bili:owner',81]);
    assert.equal(job.status,'failed');
    assert.match(text,/健康检查地址无效，未执行重启/);
    assert.doesNotMatch(JSON.stringify({job,text}),/invalid-health-url|unexpected-restart/);
  }
  await assert.rejects(readFile(restartFlag),{code:'ENOENT'});
});

test('模拟重启失败的任务记录不含命令或标准错误内容', async t=>{
  const {allowed,project,jobsDir}=await makeTempEnv(t);
  const b=mountBridge({jobsDir,allowedRoots:[allowed],defaultCwd:project,useSystemdRun:false,
    restartDelayMs:0,runnerEnv:{CODEX_BRIDGE_RESTART_CMD:'echo MARKER_FOR_LOCAL_LOG_ONLY >&2; exit 3'}},
    {isOwnerTurnAuthorized:()=>true,currentTurnRoute:()=>({sessionId:'synthetic',channelId:'',bindingId:7}),deliverCodexResult:async()=>true});
  t.after(()=>b.stop());
  await b.tool.execute({action:'restart_self'},{sessionId:'synthetic'});
  let row;
  for (let i=0; i<100; ++i) {
    [row]=loadJobs(jobsDir);
    if (row?.status==='failed') break;
    await new Promise(resolve=>setTimeout(resolve,30));
  }
  assert.equal(row?.restartStatus,'failed');
  assert.equal(row.bindingId,7);
  assert.equal(row.channelId,'');
  assert.match(formatCodexCallbackText(row),/重启命令执行失败/);
  assert.doesNotMatch(JSON.stringify(row), /MARKER_FOR_LOCAL_LOG_ONLY/);
});

test('真实分离进程在启动窗口接到取消不能执行模拟重启', async t=>{
  const {allowed,project,jobsDir}=await makeTempEnv(t);
  const flag=join(jobsDir,'restart-should-not-run');
  const b=mountBridge({jobsDir,allowedRoots:[allowed],defaultCwd:project,useSystemdRun:false,
    restartDelayMs:250,runnerEnv:{CODEX_BRIDGE_RESTART_CMD:'touch '+flag}},
    {isOwnerTurnAuthorized:()=>true,currentTurnRoute:()=>({sessionId:'synthetic',channelId:'owner:master',bindingId:8}),
      deliverCodexResult:async()=>assert.fail('unexpected callback')});
  t.after(()=>b.stop());
  const exec={sessionId:'synthetic'};
  await b.tool.execute({action:'restart_self'},exec);
  const [row]=loadJobs(jobsDir);
  assert.equal(row.bindingId,8);
  assert.equal(row.channelId,'owner:master');
  const response=await b.tool.execute({action:'cancel',job_id:row.id},exec);
  assert.match(response,/请求取消/);
  await new Promise(r=>setTimeout(r,500));
  const [cancelled]=await reconcileStaleJobs(jobsDir,Date.now()+10000);
  assert.equal(cancelled.status,'cancelled');
  assert.equal(cancelled.delivered,true);
  await assert.rejects(readFile(flag),{code:'ENOENT'});
});

for (const cancel of ['stale-pid','marker-only']) test('分离派工能在运行中途取消命令及其子进程 '+cancel, async t=>{
  const {project,jobsDir,binDir}=await makeTempEnv(t);
  const flag=join(project,'unexpected-work');
  const ready=join(project,'started');
  const codexBin=await makeFakeCli(binDir,`
    (sleep 2; touch "${flag}") &
    touch "${ready}"
    wait
  `);
  const job={id:'cx_latepid',startedAt:Date.now(),cwd:project,type:'codex',mode:'workspace-write',
    status:'running',prompt:'fixture',logPath:join(jobsDir,'fixture.log'),codexBin,delivered:false};
  const file=join(jobsDir,job.id+'.json');
  await spawnDetachedRunner(job,file,{useSystemdRun:false});
  const pause=()=>new Promise(r=>setTimeout(r,25));
  let live;
  for (let i=0;i<100;i++) {
    [live]=loadJobs(jobsDir);
    if(live.runnerPid && await readFile(ready).then(()=>true,()=>false)) break;
    await pause();
  }
  assert.ok(live?.runnerPid && live?.cliPid);
  await readFile(ready);
  const before=Date.now();
  if(cancel==='marker-only') await writeFile(file+'.cancel','');
  else assert.equal(await stopRunningJob({...live,runnerPid:null}),true);
  let current;
  for (let i=0;i<120;i++){
    [current]=loadJobs(jobsDir);
    if(current.status!=='running') break;
    await pause();
  }
  assert.equal(current.status,'cancelled');
  assert.equal(current.delivered,true);
  assert.ok(Date.now()-before<1500,'未在限时内终止');
  await assert.rejects(readFile(flag),{code:'ENOENT'});
});

test('命令的父进程先退出且子进程关闭管道、忽略 TERM 时取消仍能终止剩余进程', async t=>{
  const {project,jobsDir,binDir}=await makeTempEnv(t);
  const flag=join(project,'continued');
  const ready=join(project,'ready');
  const codexBin=await makeFakeCli(binDir,`
    (trap '' TERM; touch "${ready}"; sleep 1; touch "${flag}") </dev/null >/dev/null 2>&1 &
    wait
  `);
  const job={id:'cx_child',startedAt:Date.now(),cwd:project,type:'codex',mode:'read-only',
    status:'running',prompt:'fixture',logPath:join(jobsDir,'fixture.log'),codexBin,delivered:false};
  const file=join(jobsDir,job.id+'.json');
  await spawnDetachedRunner(job,file,{useSystemdRun:false});
  for(let i=0;i<80 && !await readFile(ready).then(()=>true,()=>false);i++) await new Promise(r=>setTimeout(r,25));
  await readFile(ready);
  assert.equal(await stopRunningJob(loadJobs(jobsDir)[0]),true);
  await new Promise(r=>setTimeout(r,1200));
  assert.equal(loadJobs(jobsDir)[0].status,'cancelled');
  await assert.rejects(readFile(flag),{code:'ENOENT'});
});

test('无法打开日志时禁止派工，任务结果也不能写进替换后的记录', async t=>{
  const {project,jobsDir,binDir}=await makeTempEnv(t);
  const flag=join(project,'work');
  const ready=join(project,'ready');
  const codexBin=await makeFakeCli(binDir,`
    touch "${ready}"
    sleep .25
    touch "${flag}"
  `);
  const job={id:'cx_store',startedAt:Date.now(),cwd:project,type:'codex',mode:'read-only',
    status:'running',prompt:'fixture',logPath:join(jobsDir,'fixture.log'),codexBin,delivered:false};
  const file=join(jobsDir,job.id+'.json');
  await spawnDetachedRunner({...job,logPath:project},file,{useSystemdRun:false});
  await new Promise(r=>setTimeout(r,500));
  assert.equal(loadJobs(jobsDir)[0].status,'failed');
  await assert.rejects(readFile(ready),{code:'ENOENT'});
  await spawnDetachedRunner({...job,startedAt:Date.now()},file,{useSystemdRun:false});
  for(let i=0;i<80 && !await readFile(ready).then(()=>true,()=>false);i++) await new Promise(r=>setTimeout(r,25));
  await readFile(ready);
  const {file:ignored,...running}=loadJobs(jobsDir)[0];
  const replacement={...running,bindingId:99};
  await writeFile(file,JSON.stringify(replacement));
  await new Promise(r=>setTimeout(r,450));
  const {file:_,...latest}=loadJobs(jobsDir)[0];
  assert.deepEqual(latest,replacement);
});

test('真实用户临时单元只运行合成 CLI，保留 PID、结果和指定环境', {
  skip: process.env.FISH_CLI_TEST_UNIT !== '1', timeout: 20000,
}, async t => {
  const { jobsDir, project, binDir } = await makeTempEnv(t);
  const fake = await makeFakeCli(binDir, 'test "$TZ" = UTC || exit 4\necho synthetic-completion');
  const id = 'cx_fixture_' + Date.now();
  const job = { id, type:'codex', codexBin:fake, cwd:project, status:'running', mode:'read-only',
    prompt:'synthetic', logPath:join(jobsDir,id+'.log'), startedAt:Date.now(), delivered:false };
  const file = join(jobsDir,id+'.json');
  await spawnDetachedRunner(job,file,{env:{TZ:'UTC'}});
  const until = Date.now()+8000;
  while (Date.now()<until && loadJobs(jobsDir)[0]?.status==='running') await new Promise(r=>setTimeout(r,50));
  const [row] = await reconcileStaleJobs(jobsDir);
  assert.equal(row.status,'done');
  assert.ok(row.runnerPid>0 && row.cliPid>0);
  assert.equal(row.unit,'fish-codex-'+id);
  assert.match(row.summary,/synthetic-completion/);
});

test('resolveAllowedCwd 严格放行白名单目录并拦截路径穿越', async t => {
  const { allowed, project, outside } = await makeTempEnv(t);
  assert.equal(resolveAllowedCwd('', [allowed], project), project);
  assert.equal(resolveAllowedCwd('fish-soul', [allowed], project), project);
  assert.equal(resolveAllowedCwd(allowed, [allowed], project), allowed);
  assert.throws(() => resolveAllowedCwd(outside, [allowed], project), /超出允许范围/);
  assert.throws(() => resolveAllowedCwd(join(allowed, '..', 'outside'), [allowed], project), /超出允许范围/);
  assert.throws(() => resolveAllowedCwd(join(allowed, 'missing-dir'), [allowed], project), /不存在/);
});

test('codex_task 权限隔离 + 异步运行 + 跨重启回调不重发 + 写权限重启校验', async t => {
  const { allowed, project, jobsDir, binDir } = await makeTempEnv(t);
  const restartFlag = join(jobsDir, 'restarted.flag');
  const fakeCodex = await makeFakeCli(binDir, `
[[ ! -v CODEX_BRIDGE_RESTART_CMD && ! -v FISH_SOUL_HEALTH_URL && ! -v ZHAOYUE_SOUL_HEALTH_URL ]] || exit 33
out=""
for ((i=1; i<=$#; i++)); do
  if [ "\${!i}" = "--output-last-message" ]; then
    j=$((i+1))
    out="\${!j}"
  fi
done
echo "codex stdout line"
if [ -n "$out" ]; then
  echo "已完成修改并通过全部单测" > "$out"
fi
exit 0
`);

  const delivered = [];
  let authorized = false;
  const qqOrigin = { source: 'private:100000001', account: '99000', epoch: 3 };
  const gateway = {
    isMasterPrivateToolSession: (sid) => sid === 'master-session',
    isOwnerTurnAuthorized: (exec) => authorized && exec?.sessionId === 'master-session',
    currentTurnRoute: (exec) => ({ sessionId: exec.sessionId, channelId: qqOrigin.source, bindingId:42, qqOrigin }),
    deliverCodexResult: async (job, text) => { delivered.push({ job, text }); return true; }
  };

  const b = mountBridge({
    jobsDir,
    allowedRoots: [allowed],
    defaultCwd: project,
    codexBin: fakeCodex,
    useSystemdRun: false,
    pollIntervalMs: 50,
    restartDelayMs: 10,
    runnerEnv: {
      CODEX_BRIDGE_RESTART_CMD: `echo ok > "${restartFlag}"`
    }
  }, gateway);
  t.after(() => b.stop());

  // Non-master session hides tool & denies execution
  const nonMaster = await b.assemble('group-session');
  assert.deepEqual(nonMaster.tools.map(x => x.name), ['remember']);
  assert.match(await b.tool.execute({ action: 'start', prompt: '偷跑代码' }, { sessionId: 'group-session' }), /只能在已验证的主人私聊/);

  // Master session sees tool, but unauthorized mixed turn is still denied
  const masterVis = await b.assemble('master-session');
  assert.ok(masterVis.tools.some(x => x.name === 'codex_task'));
  assert.match(await b.tool.execute({ action: 'start', prompt: '混轮调用' }, { sessionId: 'master-session' }), /只能在已验证的主人私聊/);
  const authorize = gateway.isOwnerTurnAuthorized;
  delete gateway.isOwnerTurnAuthorized;
  assert.match(await b.tool.execute({ action: 'start', prompt: '缺本轮验证' }, { sessionId: 'master-session' }), /只能在已验证的主人私聊/);
  gateway.isOwnerTurnAuthorized = authorize;

  // Authorize master turn
  authorized = true;

  // restart_fish_soul forbidden in read-only mode
  assert.match(await b.tool.execute({
    action: 'start', prompt: '只读查代码', mode: 'read-only', restart_fish_soul: true
  }, { sessionId: 'master-session' }), /workspace-write/);

  // Start workspace-write task with restart_fish_soul=true
  const startMsg = await b.tool.execute({
    action: 'start', prompt: '修复 bug 并测试', cwd: project, mode: 'workspace-write', restart_fish_soul: true
  }, { sessionId: 'master-session' });
  assert.match(startMsg, /已派给 Codex 后台执行（任务 cx_/);

  // Wait for runner + poller delivery
  const deadline = Date.now() + 5000;
  while (delivered.length === 0 && Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 60));
  }
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].job.type, 'codex');
  assert.equal(delivered[0].job.bindingId,42);
  assert.deepEqual(delivered[0].job.qqOrigin, qqOrigin);
  assert.match(delivered[0].text, /已完成修改并通过全部单测/);
  assert.match(delivered[0].text, /自定义重启命令已执行，未检查服务状态/);
  assert.doesNotMatch(delivered[0].text, /已重启并恢复就绪/);
  assert.match(await b.tool.execute({action:'status',job_id:delivered[0].job.id},{sessionId:'master-session'}),/未检查服务状态/);
  assert.equal((await readFile(restartFlag, 'utf8')).trim(), 'ok');

  // Calling poll again must NOT double-deliver (delivered=true persisted on disk)
  await b.poll();
  assert.equal(delivered.length, 1);
  assert.equal(loadJobs(jobsDir)[0].delivered, true);

  // Simulate restart_self standalone flow
  const restartMsg = await b.tool.execute({ action: 'restart_self' }, { sessionId: 'master-session' });
  assert.match(restartMsg, /已安排独立重启任务 cx_/);
  const deadline2 = Date.now() + 5000;
  while (delivered.length < 2 && Date.now() < deadline2) {
    await new Promise(r => setTimeout(r, 60));
  }
  assert.equal(delivered.length, 2);
  assert.match(delivered[1].text, /(?:CLI|Codex) 独立重启完成/);
  assert.match(delivered[1].text, /自定义重启命令已执行，未检查服务状态/);
  assert.equal(delivered[1].job.bindingId,42);
  assert.deepEqual(delivered[1].job.qqOrigin, qqOrigin);
  assert.ok(loadJobs(jobsDir).every(job=>job.bindingId===42 && job.delivered===true));
});

test('codex_task 识别额度耗尽报错，且非零退出绝不触发自重启', async t => {
  const { allowed, project, jobsDir, binDir } = await makeTempEnv(t);
  const restartFlag = join(jobsDir, 'should-not-exist.flag');
  const fakeCodex = await makeFakeCli(binDir, `
echo "Error: You have hit your usage limit. Try again at 12:20." >&2
exit 1
`);

  const delivered = [];
  const gateway = {
    isMasterPrivateToolSession: () => true,
    isOwnerTurnAuthorized: () => true,
    currentTurnRoute: () => ({ sessionId: 'master-session', channelId: 'private:100000001',bindingId:43 }),
    deliverCodexResult: async (job, text) => { delivered.push({ job, text }); return true; }
  };

  const b = mountBridge({
    jobsDir,
    allowedRoots: [allowed],
    defaultCwd: project,
    codexBin: fakeCodex,
    useSystemdRun: false,
    pollIntervalMs: 50,
    runnerEnv: {
      CODEX_BRIDGE_RESTART_CMD: `echo bad > "${restartFlag}"`
    }
  }, gateway);
  t.after(() => b.stop());

  await b.tool.execute({
    action: 'start', prompt: '尝试改代码', mode: 'workspace-write', restart_fish_soul: true
  }, { sessionId: 'master-session' });

  const deadline = Date.now() + 5000;
  while (delivered.length === 0 && Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 60));
  }
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].job.status, 'failed');
  assert.match(delivered[0].text, /额度\/限流提示：.*usage limit/i);
  assert.equal(delivered[0].job.restartStatus, undefined);
});

test('Antigravity 共用主人权限、并发与回传，Landlock 生效才允许启动', async t => {
  const { root, allowed, project, outside, jobsDir, binDir } = await makeTempEnv(t);
  const stateDir = join(root, '.gemini', 'antigravity-cli');
  await mkdir(stateDir, { recursive: true });
  // Exercise the installed utility and kernel together. Older setpriv builds
  // may exist but lack both Landlock options. A failed probe never skips a job.
  const landlock = spawnSync('/usr/bin/setpriv', [
    '--no-new-privs', '--landlock-access', 'fs:write-file,refer,truncate',
    '--landlock-rule', `path-beneath:write-file,refer,truncate:${stateDir}`,
    '--', '/usr/bin/true'
  ], { timeout: 3000 }).status === 0;
  await symlink(outside, join(project, 'escape'));
  const fakeAgy = await makeFakeCli(binDir, `
echo fake-agy-started >&2
set -eu
[[ "$#" == 6 && "$1" == --no-server && "$2" == --sandbox && "$3" == --disable-slash-commands ]]
[[ "$5" == --output-format=text && "$6" == '--print=--dangerously-skip-permissions; echo no' ]]
echo ok > "$TMPDIR/temp"
echo ok > "$HOME/.gemini/antigravity-cli/state"
# A current agy --no-server also creates a per-invocation project config.
mkdir -p "$HOME/.gemini/config/projects"
echo ok > "$HOME/.gemini/config/projects/default-cli-project.json"
if (echo bad > escape/file) 2>/dev/null; then exit 10; fi
case "$4" in
  --mode=plan)
    if (echo bad > read-only-file) 2>/dev/null; then exit 11; fi
    echo "已只读审查"
    ;;
  --mode=accept-edits)
    echo ok > write-file
    echo "已改代码"
    ;;
  *) exit 12 ;;
esac
echo '仅供日志' >&2
`);
  const delivered = [];
  const owner = { sessionId: 'master' };
  const start = { action: 'start', engine: 'antigravity', prompt: '--dangerously-skip-permissions; echo no' };
  const gateway = {
    isOwnerTurnAuthorized: exec => exec === owner,
    currentTurnRoute: exec => ({ sessionId: exec.sessionId, channelId: 'private:owner', bindingId:44 }),
    deliverCodexResult: async (job, text) => { delivered.push({ job, text }); return true; }
  };
  const b = mountBridge({
    jobsDir, allowedRoots: [allowed], defaultCwd: project, agyBin: fakeAgy,
    codexBin: join(binDir, 'never-run-codex'), useSystemdRun: false, pollIntervalMs: 50,
    runnerEnv: { HOME: root, CODEX_BRIDGE_RESTART_CMD: 'echo called > "$HOME/restart-called"; exit 44' }
  }, gateway);
  t.after(() => b.stop());
  assert.match(await b.tool.execute(start, {}), /只能在已验证的主人私聊/);
  await assert.rejects(async () => b.tool.execute({ ...start, engine: 'constructor' }, owner), /"engine" must be one of/);
  assert.match(await b.tool.execute({ ...start, cwd: join(project, 'escape') }, owner), /超出允许范围/);
  assert.match(await b.tool.execute({ ...start, restart_fish_soul: true }, owner), /workspace-write/);
  assert.equal(loadJobs(jobsDir).length, 0);
  assert.match(await b.tool.execute(start, owner), /已派给 Antigravity .*read-only/);
  assert.match(await b.tool.execute({ ...start, mode: 'workspace-write', restart_fish_soul: !landlock }, owner), /已派给 Antigravity .*workspace-write/);
  assert.match(await b.tool.execute({ ...start, engine: 'codex' }, owner), /已有 2 个 CLI 任务/);
  const deadline = Date.now() + 5000;
  while (delivered.length < 2 && Date.now() < deadline) await new Promise(r => setTimeout(r, 50));
  assert.equal(delivered.length, 2);
  assert.deepEqual(delivered.map(({ job }) => job.mode).sort(), ['read-only', 'workspace-write']);
  for (const { job, text } of delivered) {
    assert.equal(job.status, landlock ? 'done' : 'failed', text);
    assert.equal(job.type, 'antigravity');
    assert.equal(job.channelId, 'private:owner');
    assert.equal((await readFile(job.logPath, 'utf8')).includes('fake-agy-started'), landlock);
    if (landlock) {
      assert.equal(job.summary, job.mode === 'read-only' ? '已只读审查' : '已改代码');
    } else {
      assert.match(job.summary, /setpriv|landlock/i);
      assert.ok(job.exitCode > 0);
      assert.equal(job.restartStatus, undefined);
    }
    assert.match(text, /Antigravity 后台任务结果/);
    assert.doesNotMatch(text, /Codex|仅供日志/);
    assert.match(await b.tool.execute({ action: 'status', job_id: job.id }, owner), /Antigravity/);
  }
  assert.match(await b.tool.execute({ action: 'status' }, owner), /Antigravity/);
  for (const file of [join(project, 'write-file'), join(stateDir, 'state')]) {
    if (landlock) assert.equal(await readFile(file, 'utf8'), 'ok\n');
    else await assert.rejects(readFile(file), { code: 'ENOENT' });
  }
  await assert.rejects(readFile(join(root, '.gemini/config/projects/default-cli-project.json')), { code: 'ENOENT' });
  await assert.rejects(readFile(join(project, 'read-only-file')), { code: 'ENOENT' });
  await assert.rejects(readFile(join(outside, 'file')), { code: 'ENOENT' });
  await b.poll();
  assert.equal(delivered.length, 2);

  // 若状态目录被换成指向工作区的链接，不能通过 Landlock 的状态目录例外写项目。
  await rm(stateDir, { recursive: true });
  await symlink(project, stateDir);
  await b.tool.execute({ ...start, mode: 'workspace-write', restart_fish_soul: true }, owner);
  const failDeadline = Date.now() + 5000;
  while (delivered.length < 3 && Date.now() < failDeadline) await new Promise(r => setTimeout(r, 50));
  assert.equal(delivered.length, 3);
  assert.equal(delivered[2].job.status, 'failed');
  assert.match(delivered[2].text, /已停止派发/);
  assert.equal(delivered[2].job.restartStatus, undefined);
  await assert.rejects(readFile(join(root, 'restart-called')), { code: 'ENOENT' });
  t.diagnostic(landlock ? 'Landlock 已限制只读和工作区写入' : 'Landlock 不可用，两种模式均未启动 CLI 或重启服务');
});
