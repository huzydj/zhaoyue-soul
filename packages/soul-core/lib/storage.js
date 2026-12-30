/** Verified, lossless snapshots of the whole memory database; never deletes live data. */
import { createReadStream, createWriteStream, existsSync, mkdirSync, readdirSync, rmSync, statSync, statfsSync, renameSync, chmodSync } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { createGzip, createGunzip } from 'node:zlib';
import { createHash, randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { CHARACTER_ID, fishSoulDir } from './storage/instance.js';
import { getKv, setKv } from './storage/kv.js';
import { backupDir } from './backup.js';
import { stampLocal } from './time-util.js';
const MB=1024*1024, WEEK=7*86400000;
const ARCHIVE=/^memory-\d{8}-\d{6}-[a-f0-9]{8}\.db\.gz$/;
function safeSize(path) { try { return statSync(path).size; } catch { return 0; } }
async function hash(path) { const h=createHash('sha256'); for await(const chunk of createReadStream(path)) h.update(chunk); return h.digest('hex'); }
const dir=()=>join(fishSoulDir(),'archives');
const numOpt=(v,fallback,lo,hi,int=false)=>{if(typeof v==='number'){if(!Number.isFinite(v))return fallback;if(int&&!Number.isInteger(v))return fallback;return v>=lo&&v<=hi?v:fallback;}if(typeof v==='string'){const s=v.trim();if(int?!/^\d+$/.test(s):!/^\d+(?:\.\d+)?$/.test(s))return fallback;const n=Number(s);return Number.isFinite(n)&&n>=lo&&n<=hi?n:fallback;}return fallback;};
export class MemoryArchive {
 constructor({db,getConfig,clock={now:()=>Date.now()},isIdle=()=>true,log=()=>{}}) { Object.assign(this,{db,getConfig,clock,isIdle,log});this.running=false;this.prunePending=false;this.lastError='';this.budget={samples:0,consecutive:0,lastRatio:0}; }
 config() { const c=this.getConfig()?.storage ?? {};return {auto:c.auto!==false, keep:numOpt(c.keep,0,0,200,true), warnMB:numOpt(c.warnMB,1024,50,1048576), freeMB:numOpt(c.freeMB,512,50,1048576)}; }
 validArchive(file, expectedSize = 0) {
  if(!ARCHIVE.test(String(file??'')))return false;
  try {
   const st=statSync(join(dir(),file));
   if(!st.isFile()||st.size<=0)return false;
   if(Number(expectedSize)>0&&st.size!==Number(expectedSize))return false;
   return true;
  } catch { return false; }
 }
 orderMap() {
  const raw=getKv(this.db,'archive.order',[]);
  const map=new Map();
  if(Array.isArray(raw)) raw.forEach((f,i)=>{ if(ARCHIVE.test(String(f??''))) map.set(String(f),i+1); });
  return map;
 }
 recordOrder(file) {
  const existing=new Set(existsSync(dir())?readdirSync(dir()).filter(x=>ARCHIVE.test(x)):[]);
  existing.add(file);
  const raw=getKv(this.db,'archive.order',[]);
  const list=(Array.isArray(raw)?raw.map(x=>String(x??'')).filter(x=>ARCHIVE.test(x)&&existing.has(x)&&x!==file):[]);
  list.push(file);
  setKv(this.db,'archive.order',list);
 }
 syncOrder(existing) {
  const raw=getKv(this.db,'archive.order',[]);
  if(!Array.isArray(raw)||raw.length===0)return;
  const keep=raw.filter(f=>existing.has(f));
  if(keep.length!==raw.length)setKv(this.db,'archive.order',keep);
 }
 listEntries() {
  if(!existsSync(dir()))return [];
  const order=this.orderMap();
  const out=[];
  for(const file of readdirSync(dir())) {
   if(!ARCHIVE.test(file))continue;
   try { const st=statSync(join(dir(),file)); if(st.isFile()) out.push({file,size:st.size,mtimeMs:st.mtimeMs,seq:order.get(file)??0}); } catch {}
  }
  return out.sort((a,b)=>(b.seq-a.seq)||(b.mtimeMs-a.mtimeMs)||b.file.localeCompare(a.file));
 }
 list() { return this.listEntries().map(({file,size})=>({file,size})); }
 state() {
  const cfg=this.config(), files=this.list(), dbPath=join(fishSoulDir(),'soul.db');
  const databaseBytes=['','-wal','-shm'].reduce((n,s)=>n+safeSize(dbPath+s),0);
  const archivesBytes=files.reduce((n,f)=>n+f.size,0);
  const backupsBytes=existsSync(backupDir())?readdirSync(backupDir()).reduce((n,f)=>n+safeSize(join(backupDir(),f)),0):0;
  const chatBytes=['','-wal','-shm'].reduce((n,s)=>n+safeSize(join(fishSoulDir(),'chat-archive.db')+s),0);
  let freeBytes=null; try { const fs=statfsSync(fishSoulDir()); freeBytes=Number(fs.bavail)*Number(fs.bsize); } catch {}
  const used=databaseBytes+archivesBytes+backupsBytes+chatBytes;
  const now=this.clock.now();
  const t=this.db.prepare(`SELECT SUM(CASE WHEN kind='weekly' THEN 1 ELSE 0 END) weekly,
   SUM(CASE WHEN kind<>'weekly' AND importance<3 AND created_at>? THEN 1 ELSE 0 END) recent,
   SUM(CASE WHEN kind<>'weekly' AND (importance>=3 OR created_at<=?) THEN 1 ELSE 0 END) longTerm
   FROM memory WHERE character_id='${CHARACTER_ID}' AND status='active' AND valid_to IS NULL`).get(now-7*86400000,now-7*86400000);
  const tiers={weekly:Number(t.weekly||0),recent:Number(t.recent||0),longTerm:Number(t.longTerm||0)};
  const rawLast=getKv(this.db,'archive.last',null);
  const last=rawLast&&this.validArchive(rawLast.file,rawLast.size)?rawLast:null;
  return {ok:true,...cfg,databaseBytes,archivesBytes,backupsBytes,chatBytes,freeBytes,usedBytes:used,warning:used>=cfg.warnMB*MB || (freeBytes!==null&&freeBytes<cfg.freeMB*MB),files,last,error:this.lastError,running:this.running,tiers,budget:{...this.budget}};
 }
 noteBudget(used,budget,truncated) { if(!(budget>0))return;const ratio=Math.max(0,used/budget);this.budget.samples++;this.budget.lastRatio=Math.round(ratio*100)/100;this.budget.consecutive=truncated||ratio>=0.9?this.budget.consecutive+1:0; }
 async snapshot({force=false,maxAgeMs=5*60_000}={}) {
  if(this.running) return {ok:false,error:'存档正在生成'};
  // 复用窗口：周记批次的 beforeRun 会给 24h，避免每半小时重打整库；force=true 永远重新生成。
  const windowMs=Number.isFinite(Number(maxAgeMs))&&Number(maxAgeMs)>=0?Number(maxAgeMs):5*60_000;
  const last=getKv(this.db,'archive.last',null);
  const age=last?Date.now()-Number(last.at):Number.NaN;
  if(!force&&last&&windowMs>0&&Number.isFinite(age)&&age>=0&&age<windowMs&&this.validArchive(last.file,last.size))return {ok:true,...last,reused:true};
  this.running=true;let raw='',tmp='',verify='';
  try {
   mkdirSync(dir(),{recursive:true,mode:0o700});chmodSync(dir(),0o700);
   const free=statfsSync(dir()); const dbPath=join(fishSoulDir(),'soul.db'); const size=['','-wal'].reduce((n,s)=>n+safeSize(dbPath+s),0);
   if(Number(free.bavail)*Number(free.bsize)<size*3+16*MB)throw new Error('磁盘剩余空间不足');
   const name=`memory-${stampLocal(Date.now())}-${randomBytes(4).toString('hex')}.db.gz`;
   raw=join(dir(),`.${name}.raw`);tmp=join(dir(),`.${name}.tmp`);verify=join(dir(),`.${name}.verify`);
   this.db.exec(`VACUUM INTO '${raw.replace(/'/g,"''")}'`);chmodSync(raw,0o600);
   await pipeline(createReadStream(raw),createGzip({level:6}),createWriteStream(tmp,{mode:0o600,flags:'wx'}));
   await pipeline(createReadStream(tmp),createGunzip(),createWriteStream(verify,{mode:0o600,flags:'wx'}));
   if(await hash(raw)!==await hash(verify))throw new Error('存档校验失败');
   const check=new DatabaseSync(verify,{readOnly:true});try {const row=check.prepare('PRAGMA quick_check').get();if(Object.values(row??{})[0]!=='ok')throw new Error('数据库校验失败');}finally{check.close();}
   renameSync(tmp,join(dir(),name));const result={file:name,at:Date.now(),size:safeSize(join(dir(),name)),originalSize:safeSize(raw)};
   setKv(this.db,'archive.last',result);this.recordOrder(name);this.lastError='';
   const keep=this.config().keep; const {pruned,failed}=this.trimLatest(keep,name);
   if(pruned) this.log('info',`[fish-soul] 存档超过 ${keep} 份，已删最旧 ${pruned} 份`);
   if(failed>0) this.lastError='部分旧存档删除失败';
   return {ok:true,...result,...(failed>0?{pruneFailed:failed}:{})};
  } catch(e) { this.lastError='存档失败，请检查磁盘空间和权限';this.log('warn','[fish-soul] '+this.lastError);return {ok:false,error:this.lastError}; }
  finally {
   for(const x of [raw,tmp,verify]) if(x)try { rmSync(x,{force:true}); } catch { this.log('warn','[fish-soul] 存档临时文件清理失败'); }
   this.running=false;
   if(this.prunePending) { this.prunePending=false; try { this.prune(); } catch { this.log('warn','[fish-soul] 延后存档清理失败'); } }
  }
 }
 check() {
  try {
   if(!this.config().auto || this.running || !this.isIdle()) return;
   const last=getKv(this.db,'archive.last',null);
   const age=last?Date.now()-Number(last.at):Number.NaN;
   if(last && Number.isFinite(age) && age>=0 && age<WEEK && this.validArchive(last.file,last.size))return;
   return this.snapshot();
  } catch {this.lastError='自动存档检查失败';this.log('warn','[fish-soul] '+this.lastError);}
 }
 start() {
  const check=()=>{void this.check();};
  this.first=setTimeout(check,60000);this.timer=setInterval(check,3600000);this.first.unref?.();this.timer.unref?.();
 }
 stop(){clearTimeout(this.first);clearInterval(this.timer);}
 async stageRestore(file,backup) {
  if(!this.validArchive(file))return {ok:false,error:'存档不存在'};
  mkdirSync(backupDir(),{recursive:true,mode:0o700});let name=`soul-${stampLocal(Date.now())}.db`,i=0;
  while(existsSync(join(backupDir(),name)))name=`soul-${stampLocal(Date.now()+(++i)*1000)}.db`;
  const path=join(backupDir(),name);
  try {await pipeline(createReadStream(join(dir(),file)),createGunzip(),createWriteStream(path,{mode:0o600,flags:'wx'})); const pending=backup.stageRestore(name);return {ok:true,pending};}
  catch {rmSync(path,{force:true});return {ok:false,error:'存档损坏或无法恢复'};}
 }
 remove(file) {
  if(!ARCHIVE.test(file)||!existsSync(join(dir(),file)))return {ok:false,error:'存档不存在'};
  rmSync(join(dir(),file));
  const last=getKv(this.db,'archive.last',null);
  if(last?.file===file) setKv(this.db,'archive.last',null);
  this.syncOrder(new Set(this.listEntries().map(x=>x.file)));
  return {ok:true};
 }
 /**
  * 轮转：按单调生成序（无账本时回退 mtimeMs、文件名）严格保留最新 `keep` 份非空有效快照，删掉更旧及 0 字节损坏文件。
  * 只动 archives/ 里符合 ARCHIVE 命名的常规文件，不碰在线库和备份。
  * @returns {{pruned: number, failed: number}}
  */
 trimLatest(keep, keepFile = '') {
  if(!(keep>0))return {pruned:0,failed:0};
  const files=this.listEntries();
  const valid=files.filter(x=>x.size>0);
  const corrupt=files.filter(x=>x.size<=0);
  const lastBefore=getKv(this.db,'archive.last',null);
  if(lastBefore&&!this.validArchive(lastBefore.file,lastBefore.size))setKv(this.db,'archive.last',null);
  if(valid.length<=keep && corrupt.length===0){this.syncOrder(new Set(files.map(x=>x.file)));return {pruned:0,failed:0};}
  const protectedFiles=new Set();
  if(keepFile&&valid.some(x=>x.file===keepFile))protectedFiles.add(keepFile);
  for(const f of valid) { if(protectedFiles.size>=keep)break; protectedFiles.add(f.file); }
  let pruned=0, failed=0;
  for(const f of files) {
   if(protectedFiles.has(f.file))continue;
   try { rmSync(join(dir(),f.file)); pruned++; } catch { failed++; this.log('warn','[fish-soul] 存档轮转删除失败'); }
  }
  const remaining=new Set(this.listEntries().map(x=>x.file));
  this.syncOrder(remaining);
  const last=getKv(this.db,'archive.last',null);
  if(last&&!this.validArchive(last.file,last.size))setKv(this.db,'archive.last',null);
  return {pruned,failed};
 }
 /**
  * 按 keep 手动/即时清理最旧的存档（设置页改小保留份数后立刻生效）。
  * 生成存档中的话记下 prunePending，等 snapshot 的 finally 收尾补跑（即使快照失败也不丢）。
  */
 prune() {
  const keep=this.config().keep;
  if(!(keep>0))return {ok:true,pruned:0};
  if(this.running){this.prunePending=true;return {ok:true,pruned:0,deferred:true};}
  const {pruned,failed}=this.trimLatest(keep);
  if(pruned)this.log('info',`[fish-soul] 存档超过 ${keep} 份，已删最旧 ${pruned} 份`);
  if(failed>0){this.lastError='部分旧存档删除失败';return {ok:false,pruned,failed,error:this.lastError};}
  return {ok:true,pruned};
 }
}
