/** Optional local text journal. channels 留空 = 所有会话都记；填了 = 只记这些。不抓附件。 */
import { civilStamp } from './civil-time.js';
import { DatabaseSync } from 'node:sqlite';
import { existsSync,mkdirSync,chmodSync,openSync,closeSync } from 'node:fs';
import { join } from 'node:path';
import { fishSoulDir } from './storage/instance.js';
import { getKv } from './storage/kv.js';
import { findPersonByQq, findPersonByBili } from './storage/people.js';
import { biliIdentity, parseBiliLinks } from './account-identity.js';
const DAY=86400000;
export class ChatArchive {
 constructor({getConfig,log=()=>{},identityDb}){this.getConfig=getConfig;this.identityDb=identityDb;this.log=log;this.db=null;this.error='';this.failures=0;}

 // The legacy archive has no owner_id. Restrict both the hits and context
 // lines to the current private identity's uninterrupted ownership window.
 privateSince(channel, ownerId) {
  const db = this.identityDb;
  if (!db || !/^(private|bili):/.test(channel)) return 0;
  const config = this.getConfig();
  const [kind, uid] = channel.split(':');
  const masterQqUin = String(config.masterQqUin ?? '').trim();
  const { owner, qq } = kind === 'private' ? { owner: uid === masterQqUin, qq: uid } :
   biliIdentity(uid, { masterUid: config.bili?.masterUid, masterQqUin, linkedQq: parseBiliLinks(config.bili?.links).get(uid) });
  if (owner !== (ownerId === 'user:master')) return Infinity;
  const person = kind === 'private' || (!owner && qq) ? findPersonByQq(db, qq) : findPersonByBili(db, uid);
  if (!person || 'user:' + person.canonical_id !== ownerId) return Infinity;
  if (!owner && !qq && (person.qq_uin || person.douyin_uid)) return Infinity;
  return Math.max(getKv(db, 'account.guest.' + channel)?.since ?? 0,
   getKv(db, 'chat.privateBindings')?.[channel]?.since ?? 0);
 }
 config(){const c=this.getConfig()?.chatArchive ?? {};return {enabled:c.enabled===true,channels:Array.isArray(c.channels)?c.channels.filter(x=>typeof x==='string'&&x.length>0):[],days:Math.max(1,Math.min(3650,Math.floor(Number(c.days)||30)))};}
 open(create=false){if(this.db)return this.db;const path=join(fishSoulDir(),'chat-archive.db');if(!create&&!existsSync(path))return null;mkdirSync(fishSoulDir(),{recursive:true,mode:0o700});if(!existsSync(path)){try {closeSync(openSync(path,'wx',0o600));}catch(e){if(e.code!=='EEXIST')throw e;}}chmodSync(path,0o600);const db=new DatabaseSync(path);db.exec('PRAGMA journal_mode=WAL; PRAGMA secure_delete=ON; PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS chat_text(id INTEGER PRIMARY KEY, channel_id TEXT NOT NULL, who TEXT NOT NULL, self INTEGER NOT NULL, content TEXT NOT NULL, at INTEGER NOT NULL); CREATE INDEX IF NOT EXISTS chat_text_channel_at ON chat_text(channel_id,at DESC);');if (!db.prepare('PRAGMA table_info(chat_text)').all().some(c => c.name === 'source_id'))
  db.exec('ALTER TABLE chat_text ADD COLUMN source_id TEXT');
 this.db=db;return db;}
 add(channel,line){const cfg=this.config();if(!cfg.enabled)return;
 // channels 留空 = 全记（默认）；填了才按白名单过滤
 if(cfg.channels.length>0&&!cfg.channels.includes(channel))return;try {const text=String(line?.text??'').trim();if(!text)return;if(Buffer.byteLength(text,'utf8')>2*1024*1024)throw new Error('文本过长');this.open(true).prepare('INSERT INTO chat_text(channel_id,who,self,content,at,source_id) VALUES(?,?,?,?,?,?)').run(channel,String(line.who??''),line.self===true?1:0,text,Date.now(),line.sourceId ?? null);this.error='';}catch {this.failures++;this.error='聊天存档写入失败';this.log('warn','[fish-soul] 聊天存档写入失败，聊天继续');}}
 prune(){try{const db=this.open();if(!db)return;db.prepare('DELETE FROM chat_text WHERE at < ?').run(Date.now()-this.config().days*DAY);db.exec('PRAGMA wal_checkpoint(TRUNCATE)');}catch{this.error='聊天存档清理失败';}}
 state(){let count=0, stored=[];try{const db=this.open();count=Number(db?.prepare('SELECT COUNT(*) n FROM chat_text').get()?.n??0);stored=db?db.prepare('SELECT channel_id AS channel, COUNT(*) AS count FROM chat_text GROUP BY channel_id ORDER BY max(at) DESC LIMIT 100').all():[];}catch{this.error='聊天存档读取失败';}return {ok:true,...this.config(),count,stored,error:this.error,failures:this.failures};}
 list(channel,before=Number.MAX_SAFE_INTEGER){try {const db=this.open();const items=db?db.prepare('SELECT id,channel_id AS channel,who,self,content,at FROM chat_text WHERE channel_id=? AND id<? ORDER BY id DESC LIMIT 50').all(channel,before):[];return {ok:true,items,next:items.length===50?items[items.length-1].id:null};}catch{return {ok:false,error:'读取聊天存档失败'};}}

 /**
  * 给 Dream 用的**只读**取样：某个会话在 [since, until] 之间的原文，最多 limit 条。
  *
  * 右端是**闭区间**：写入和取样可能落在同一毫秒（真机上"刚说完话就整理"就是这个情形），
  * 用 `at < until` 会把最新那句漏掉 —— CI 上就因此红过一次。
  *
  * 为什么要它：Dream 原来只看「她已经总结出来的记忆」，没有原始对话可以核对
  * —— 记忆写错了它也没法发现（Anthropic 那篇《The components of agent memory》里
  * 「Mt. Moon」那个案例：记错一次，后面几轮一路信下去）。原文是唯一的地面真值。
  *
  * 只读、有上限、失败返回空：取样只是锦上添花，不能因为它把 Dream 拖挂。
  * @param {{channel?:string, since:number, until:number, limit?:number}} o
  * @returns {Array<{who:string, self:boolean, content:string, at:number}>}
  */
 sample({ channel = '', since = 0, until = Date.now(), limit = 40, ownerId } = {}) {
  try {
   if (ownerId) since = Math.max(since, this.privateSince(channel, ownerId));
   if (since > until) return [];
   const db = this.open();
   if (!db) return [];
   const n = Math.min(200, Math.max(1, Math.floor(Number(limit) || 40)));
   const rows = channel !== ''
    ? db.prepare('SELECT who,self,content,at FROM chat_text WHERE channel_id=? AND at>=? AND at<=? ORDER BY at DESC LIMIT ?').all(channel, since, until, n)
    : db.prepare('SELECT who,self,content,at FROM chat_text WHERE at>=? AND at<=? ORDER BY at DESC LIMIT ?').all(since, until, n);
   return rows.map((r) => ({ who: String(r.who ?? ''), self: r.self === 1, content: String(r.content ?? ''), at: Number(r.at) || 0 }));
  } catch { return []; }
 }

 /** Read verbatim excerpts from the caller's explicit channel allowlist. */
 search({ channels = [], query = '', since = 0, until = Date.now(), limit = 4, contextWindow = 2, maxChars = 1000 } = {}) {
  if (!Array.isArray(channels) || channels.length === 0 ||
      channels.some((channel) => typeof channel !== 'string' || !channel.trim())) return [];

  const requestedLimit = Number(limit);
  const snippetLimit = Number.isFinite(requestedLimit) ? Math.max(1, Math.floor(requestedLimit)) : 4;
  const window = Math.max(0, Math.floor(Number(contextWindow) || 0));
  let remaining = Math.max(0, Math.floor(Number(maxChars) || 0));
  if (remaining === 0) return [];

  try {
   const path = join(fishSoulDir(), 'chat-archive.db');
   if (!this.db && !existsSync(path)) return [];
   const reader = this.db ? null : new DatabaseSync(path, { readOnly: true });
   try {
    const db = this.db ?? reader;
    const terms = String(query ?? '').trim().split(/\s+/).filter(Boolean).slice(0, 4);
    const pattern = terms.map((term) => '%' + term.replace(/[\\%_]/g, '\\$&') + '%');
    const bounds = new Map(channels.map(id => [id, this.privateSince(id, 'user:master')]).filter(([, start]) => start <= until));
    if (!bounds.size) return [];
    const predicates = [...bounds.keys()].map(() => '(channel_id = ? AND at >= ?)').join(' OR ');
    const filters = terms.map(() => " AND content LIKE ? ESCAPE '\\'").join('');
    const columns = 'id, channel_id, who, self, content, at';
    const hits = db.prepare(
     'SELECT ' + columns + ' FROM chat_text WHERE (' + predicates + ')' +
     ' AND at >= ? AND at <= ?' + filters + ' ORDER BY at DESC, id DESC LIMIT ?'
    ).all(...[...bounds].flat(), since, until, ...pattern, terms.length ? Math.min(12, snippetLimit * 2) : snippetLimit * 3);
    if (hits.length === 0) return [];

    const hitRank = new Map(hits.map((hit, index) => [hit.id, index]));
    const byChannel = new Map();
    for (const hit of hits) {
     if (!byChannel.has(hit.channel_id)) byChannel.set(hit.channel_id, []);
     byChannel.get(hit.channel_id).push(hit);
    }

    const spans = [];
    if (terms.length === 0 || window === 0) {
     if (terms.length === 0) spans.push(...byChannel.values());
     else for (const hit of hits) spans.push([hit]);
    } else {
     const before = db.prepare('SELECT ' + columns + ' FROM chat_text WHERE channel_id = ? AND id < ? ORDER BY id DESC LIMIT ?');
     const after = db.prepare('SELECT ' + columns + ' FROM chat_text WHERE channel_id = ? AND id > ? ORDER BY id ASC LIMIT ?');
     for (const [channel, channelHits] of byChannel) {
      const windows = channelHits.map((hit) => [
       ...before.all(channel, hit.id, window).reverse(), hit, ...after.all(channel, hit.id, window)
      ].filter(row => row.at >= bounds.get(channel))).sort((a, b) => a[0].id - b[0].id);
      let span;
      for (const rows of windows) {
       if (!span || rows[0].id > span[span.length - 1].id) {
        span = rows;
        spans.push(span);
       } else {
        const lastId = span[span.length - 1].id;
        span.push(...rows.filter((row) => row.id > lastId));
       }
      }
     }
    }

    const rank = (row) => hitRank.get(row.id) ?? Infinity;
    const excerpts = spans.map((rows) => {
     const anchor = rows.reduce((best, row) => rank(row) < rank(best) ? row : best);
     return { anchor, rows };
    }).sort((a, b) => rank(a.anchor) - rank(b.anchor));
    const snippets = [];
    for (const { anchor, rows } of excerpts) {
     if (snippets.length >= snippetLimit) break;
     const lines = [];
     // Fit matching lines first, then restore transcript order for display.
     rows.sort((a, b) => (rank(a) - rank(b)) ||
      Math.abs(a.id - anchor.id) - Math.abs(b.id - anchor.id));
     for (const row of rows) {
      const timeLabel = civilStamp(row.at).slice(0, 16).replace('T', ' ');
      const who = row.who || (row.self === 1 ? '她' : '对方');
      const separator = lines.length > 0 ? 1 : snippets.length > 0 ? 2 : 0;
      // Tool output renders "timeLabel who：content", with blank lines between excerpts.
      const overhead = separator + timeLabel.length + who.length + 2;
      const room = remaining - overhead;
      if (room < 1) continue;
      const content = row.content.length <= room ? row.content
       : row.content.slice(0, room - 1).replace(/[\uD800-\uDBFF]$/, '').trimEnd() + '…';
      lines.push({ id: row.id, who, self: row.self === 1, content, at: row.at, timeLabel });
      remaining -= overhead + content.length;
     }
     if (lines.length) {
      lines.sort((a, b) => a.id - b.id);
      snippets.push({ channelId: anchor.channel_id, at: anchor.at, lines });
     }
    }
    return snippets;
   } finally {
    reader?.close();
   }
  } catch {
   return [];
  }
 }

 remove(channel){try{const db=this.open();const changed=db?Number(db.prepare('DELETE FROM chat_text WHERE channel_id=?').run(channel).changes):0;db?.exec('PRAGMA wal_checkpoint(TRUNCATE)');return {ok:true,changed};}catch{return {ok:false,error:'清理聊天存档失败'};}}
 start(){this.prune();this.timer=setInterval(()=>this.prune(),3600000);this.timer.unref?.();}
 stop(){clearInterval(this.timer);try{this.db?.close();}catch{}this.db=null;}
}
