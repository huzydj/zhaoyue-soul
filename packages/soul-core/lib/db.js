// One database keeps memory and pending work in the same transaction.
// Opening the database is the only place that applies schema migrations.
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { CHARACTER_ID, fishSoulDir } from './storage/instance.js';

const DDL = `
CREATE TABLE IF NOT EXISTS memory (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  character_id  TEXT NOT NULL DEFAULT '${CHARACTER_ID}',
  owner_id      TEXT NOT NULL,
  channel       TEXT NOT NULL,
  channel_id    TEXT NOT NULL DEFAULT '',
  kind          TEXT NOT NULL,
  content       TEXT NOT NULL,
  keywords      TEXT NOT NULL DEFAULT '',
  importance    INTEGER NOT NULL DEFAULT 1,
  emotion       INTEGER NOT NULL DEFAULT 0,
  source_session TEXT,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  valid_to      INTEGER,
  superseded_by INTEGER,
  status        TEXT NOT NULL DEFAULT 'active'
);
CREATE INDEX IF NOT EXISTS idx_memory_owner_active
  ON memory(character_id, owner_id, status, valid_to);
CREATE INDEX IF NOT EXISTS idx_memory_channel_recent
  ON memory(character_id, channel, channel_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS person (
  canonical_id      TEXT PRIMARY KEY,
  qq_uin            TEXT UNIQUE,
  douyin_uid        TEXT UNIQUE,
  display_name      TEXT NOT NULL DEFAULT '未知用户',
  aliases           TEXT NOT NULL DEFAULT '[]',
  relation_stage    TEXT NOT NULL DEFAULT 'stranger',
  interaction_count INTEGER NOT NULL DEFAULT 0,
  first_seen_at     INTEGER NOT NULL,
  last_seen_at      INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS day (
  date              TEXT NOT NULL,
  character_id      TEXT NOT NULL DEFAULT '${CHARACTER_ID}',
  plan_json         TEXT NOT NULL,
  proactive_count   INTEGER NOT NULL DEFAULT 0,
  last_proactive_at INTEGER,
  generated_at      INTEGER NOT NULL,
  PRIMARY KEY (character_id, date)
);

CREATE TABLE IF NOT EXISTS media_work (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  character_id      TEXT NOT NULL DEFAULT '${CHARACTER_ID}',
  owner_id          TEXT NOT NULL DEFAULT 'user:master',
  scope             TEXT NOT NULL DEFAULT 'owner',
  kind              TEXT NOT NULL DEFAULT 'other',
  title             TEXT NOT NULL,
  aliases           TEXT NOT NULL DEFAULT '',
  creator           TEXT NOT NULL DEFAULT '',
  status            TEXT NOT NULL DEFAULT 'unknown',
  progress          TEXT NOT NULL DEFAULT '',
  impression        TEXT NOT NULL DEFAULT '',
  summary           TEXT NOT NULL DEFAULT '',
  keywords          TEXT NOT NULL DEFAULT '',
  source_ref        TEXT NOT NULL DEFAULT '',
  pinned            INTEGER NOT NULL DEFAULT 0,
  impression_locked INTEGER NOT NULL DEFAULT 0,
  legacy_memory_id  INTEGER,
  recall_count      INTEGER NOT NULL DEFAULT 0,
  last_recalled_at  INTEGER,
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL,
  row_status        TEXT NOT NULL DEFAULT 'active'
);
CREATE INDEX IF NOT EXISTS idx_media_work_active
  ON media_work(character_id, row_status, scope, owner_id, kind);
CREATE UNIQUE INDEX IF NOT EXISTS idx_media_work_source_ref
  ON media_work(character_id, source_ref) WHERE source_ref <> '';

CREATE TABLE IF NOT EXISTS media_chunk (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  work_id      INTEGER NOT NULL REFERENCES media_work(id) ON DELETE CASCADE,
  arc          TEXT NOT NULL DEFAULT '',
  topic        TEXT NOT NULL DEFAULT '',
  triggers     TEXT NOT NULL DEFAULT '',
  content      TEXT NOT NULL,
  keywords     TEXT NOT NULL DEFAULT '',
  spoiler_safe INTEGER NOT NULL DEFAULT 0,
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL,
  row_status   TEXT NOT NULL DEFAULT 'active'
);
CREATE INDEX IF NOT EXISTS idx_media_chunk_work
  ON media_chunk(work_id, row_status);

CREATE TABLE IF NOT EXISTS media_ingest_job (
  id           TEXT PRIMARY KEY,
  character_id TEXT NOT NULL DEFAULT '${CHARACTER_ID}',
  work_id      INTEGER,
  title        TEXT NOT NULL,
  kind         TEXT NOT NULL DEFAULT 'other',
  arc          TEXT NOT NULL DEFAULT '',
  source_kind  TEXT NOT NULL,
  source_label TEXT NOT NULL DEFAULT '',
  status       TEXT NOT NULL DEFAULT 'queued',
  total_units  INTEGER NOT NULL DEFAULT 0,
  done_units   INTEGER NOT NULL DEFAULT 0,
  chunks_added INTEGER NOT NULL DEFAULT 0,
  reaction     TEXT NOT NULL DEFAULT '',
  error        TEXT NOT NULL DEFAULT '',
  notify_channel TEXT NOT NULL DEFAULT '',
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL,
  finished_at  INTEGER
);
CREATE INDEX IF NOT EXISTS idx_media_ingest_status
  ON media_ingest_job(status, created_at DESC);

CREATE TABLE IF NOT EXISTS media_vec (
  target_type   TEXT NOT NULL,
  target_id     INTEGER NOT NULL,
  model_id      TEXT NOT NULL,
  dim           INTEGER NOT NULL,
  generation_id INTEGER NOT NULL,
  blob          BLOB NOT NULL,
  PRIMARY KEY (target_type, target_id)
);

CREATE TABLE IF NOT EXISTS pending (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  character_id  TEXT NOT NULL DEFAULT '${CHARACTER_ID}',
  owner_id      TEXT NOT NULL,
  channel       TEXT NOT NULL,
  channel_id    TEXT NOT NULL,
  due_at        INTEGER NOT NULL,
  reason        TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'pending',
  created_at    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_pending_due
  ON pending(character_id, status, due_at ASC);

CREATE TABLE IF NOT EXISTS vec_meta (
  id            INTEGER PRIMARY KEY CHECK (id = 1),
  model_id      TEXT NOT NULL,
  dim           INTEGER NOT NULL,
  provider      TEXT NOT NULL DEFAULT 'openai-compatible',
  generation_id INTEGER NOT NULL DEFAULT 1,
  built_at      INTEGER NOT NULL,
  status        TEXT NOT NULL DEFAULT 'ready'
);

CREATE TABLE IF NOT EXISTS vec (
  memory_id     INTEGER PRIMARY KEY REFERENCES memory(id) ON DELETE CASCADE,
  model_id      TEXT NOT NULL,
  dim           INTEGER NOT NULL,
  generation_id INTEGER NOT NULL,
  blob          BLOB NOT NULL
);

CREATE TABLE IF NOT EXISTS weekly_source (
  summary_id INTEGER NOT NULL REFERENCES memory(id) ON DELETE CASCADE,
  source_id INTEGER NOT NULL REFERENCES memory(id) ON DELETE CASCADE,
  PRIMARY KEY (summary_id, source_id), UNIQUE(source_id)
);
CREATE INDEX IF NOT EXISTS idx_weekly_summary ON weekly_source(summary_id);

-- 只有已采纳的跨日观察才登记，最多 40 × 2 个来源。撤销不依赖 KV 内容，也不限制删除原记忆。
CREATE TABLE IF NOT EXISTS growth_reflection_source (
  memory_id INTEGER PRIMARY KEY
);

CREATE TABLE IF NOT EXISTS kv (
  key           TEXT PRIMARY KEY,
  value         TEXT NOT NULL
);

-- 一个外部聊天（QQ 私聊 / QQ 群）对应一个 DSH 会话；status='retired' 表示已被迁移或失效
CREATE TABLE IF NOT EXISTS chat_session (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  channel        TEXT NOT NULL,
  channel_id     TEXT NOT NULL,
  session_id     TEXT NOT NULL UNIQUE,
  workspace_path TEXT NOT NULL,
  title          TEXT NOT NULL DEFAULT '',
  created_at     INTEGER NOT NULL,
  last_inbound_at INTEGER,
  status         TEXT NOT NULL DEFAULT 'active'
);
CREATE INDEX IF NOT EXISTS idx_chat_session_active
  ON chat_session(channel, channel_id, status);

-- 鱼自己刷 B站看过的视频（去重 + 设置页"最近看过"）；seen_at 虚拟钟、seen_real_at 物理钟
CREATE TABLE IF NOT EXISTS bili_seen (
  bvid          TEXT PRIMARY KEY,
  aid           TEXT NOT NULL DEFAULT '',
  title         TEXT NOT NULL DEFAULT '',
  owner_name    TEXT NOT NULL DEFAULT '',
  source        TEXT NOT NULL DEFAULT 'recommend',
  impression    TEXT NOT NULL DEFAULT '',
  skipped       INTEGER NOT NULL DEFAULT 0,
  liked         INTEGER NOT NULL DEFAULT 0,
  memory_id     INTEGER,
  seen_at       INTEGER NOT NULL,
  seen_real_at  INTEGER NOT NULL
);

-- 鱼自己发的动态（v0.10）；created_at 虚拟钟、created_real_at 物理钟
CREATE TABLE IF NOT EXISTS social_post (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  platform        TEXT NOT NULL DEFAULT 'bili',
  post_id         TEXT NOT NULL DEFAULT '',
  content         TEXT NOT NULL,
  created_at      INTEGER NOT NULL,
  created_real_at INTEGER NOT NULL
);

-- L2 持久化短期对话流（ChatJournal 落盘：重启不丢近期跨端上下文与待整理队列）
CREATE TABLE IF NOT EXISTS owner_stream (
  seq        INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id   TEXT,
  channel_id TEXT NOT NULL,
  who        TEXT NOT NULL DEFAULT '',
  self       INTEGER NOT NULL DEFAULT 0,
  text       TEXT NOT NULL,
  at         INTEGER NOT NULL,
  proactive  INTEGER NOT NULL DEFAULT 0,
  kind       TEXT NOT NULL DEFAULT 'chat',
  source_id  TEXT,
  digested   INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_owner_stream_ch_at ON owner_stream(channel_id, at DESC);
CREATE INDEX IF NOT EXISTS idx_owner_stream_undigested ON owner_stream(digested, channel_id, seq);
CREATE UNIQUE INDEX IF NOT EXISTS idx_owner_stream_source_id ON owner_stream(source_id) WHERE source_id IS NOT NULL;

-- 别人在她评论区的留言，回没回都记一笔（去重用）；status = replied / skipped / failed
CREATE TABLE IF NOT EXISTS social_reply (
  platform        TEXT NOT NULL DEFAULT 'bili',
  notify_id       TEXT NOT NULL,
  from_uid        TEXT NOT NULL DEFAULT '',
  from_name       TEXT NOT NULL DEFAULT '',
  subject         TEXT NOT NULL DEFAULT '',
  content         TEXT NOT NULL DEFAULT '',
  reply           TEXT NOT NULL DEFAULT '',
  status          TEXT NOT NULL DEFAULT 'replied',
  created_real_at INTEGER NOT NULL,
  PRIMARY KEY (platform, notify_id)
);

-- 鱼自己刷抖音看过的视频（同上）
CREATE TABLE IF NOT EXISTS douyin_seen (
  aweme_id      TEXT PRIMARY KEY,
  title         TEXT NOT NULL DEFAULT '',
  author        TEXT NOT NULL DEFAULT '',
  impression    TEXT NOT NULL DEFAULT '',
  skipped       INTEGER NOT NULL DEFAULT 0,
  liked         INTEGER NOT NULL DEFAULT 0,
  memory_id     INTEGER,
  seen_at       INTEGER NOT NULL,
  seen_real_at  INTEGER NOT NULL
);
`;

/** 旧库增量迁移：ALTER 失败（列已存在）即忽略。 */
const MIGRATIONS = [
	'ALTER TABLE pending ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0',
	// 'user' = 用户亲口交代的提醒（不占每日主动配额）；'dream' = Dream 整理时补登记的（占配额）
	"ALTER TABLE pending ADD COLUMN origin TEXT NOT NULL DEFAULT 'user'",
	// v0.4：B站 UID（同一个人的 QQ 和 B站可以归到一个 canonical_id 下）
	'ALTER TABLE person ADD COLUMN bili_uid TEXT',
	'CREATE UNIQUE INDEX IF NOT EXISTS idx_person_bili ON person(bili_uid)',
	// v0.5：抖音会话名（建表时就有 UNIQUE 列，这里只给极老的库兜底）
	'CREATE UNIQUE INDEX IF NOT EXISTS idx_person_douyin ON person(douyin_uid)',
	// v0.6：记忆的出处（当时那句原话 / 从哪份聊天记录导入 / 主人在设置页改的）
	"ALTER TABLE memory ADD COLUMN evidence TEXT NOT NULL DEFAULT ''",
	// v0.8：私密（私聊里说的敏感事，群里不提）、说的是谁、被想起的次数 / 时间（遗忘曲线）
	"ALTER TABLE memory ADD COLUMN visibility TEXT NOT NULL DEFAULT 'normal'",
	'ALTER TABLE memory ADD COLUMN about TEXT',
	'ALTER TABLE memory ADD COLUMN recall_count INTEGER NOT NULL DEFAULT 0',
	'ALTER TABLE memory ADD COLUMN last_recalled_at INTEGER',
	"ALTER TABLE memory ADD COLUMN importance_locked INTEGER NOT NULL DEFAULT 0",
	"ALTER TABLE memory ADD COLUMN importance_auto_recalled INTEGER NOT NULL DEFAULT 0",
	'CREATE INDEX IF NOT EXISTS idx_memory_about ON memory(character_id, about, status)',
	// v0.8：好感度、上次结算时间、上一次来聊的时间（隔了 1 小时以上才算新的一次）、主人手动定的阶段不自动改
	'ALTER TABLE person ADD COLUMN affinity REAL',
	'ALTER TABLE person ADD COLUMN affinity_at INTEGER',
	'ALTER TABLE person ADD COLUMN prev_seen_at INTEGER',
	'ALTER TABLE person ADD COLUMN stage_locked INTEGER NOT NULL DEFAULT 0',
	// 0.11.3：刷 B站时收藏了（默认收藏夹）
	'ALTER TABLE bili_seen ADD COLUMN favorited INTEGER NOT NULL DEFAULT 0',
	`CREATE TRIGGER IF NOT EXISTS person_prev_seen AFTER UPDATE OF last_seen_at ON person
	 WHEN NEW.last_seen_at - OLD.last_seen_at > 3600000
	 BEGIN UPDATE person SET prev_seen_at = OLD.last_seen_at WHERE canonical_id = NEW.canonical_id; END`,
	// v0.15.9（#68）：删除整个人物卡（不只是清空记忆）——person 行软删除，
	// 已删的不出现在记忆区列表里，但行还在（不可恢复，先备份再删）
	'ALTER TABLE person ADD COLUMN deleted_at INTEGER',
	// #78 第 2 步：同一个人的 B站 / 抖音 私信并进 QQ 私聊那个会话。
	// 旧会话不删（聊天记录还在），只是标成 retired + 并进了哪个会话
	'ALTER TABLE chat_session ADD COLUMN merged_into TEXT',
	// #80：待办被「顺口提起」过（status='surfaced'）的时间。
	// 提起不等于说到——那轮她没提，这条以前就永远消失了；现在过一阵能退回 pending 重来
	'ALTER TABLE pending ADD COLUMN surfaced_at INTEGER',
	'ALTER TABLE pending ADD COLUMN share_url TEXT',
	'ALTER TABLE pending ADD COLUMN share_seen_real INTEGER',
	'ALTER TABLE pending ADD COLUMN share_owner_at INTEGER',
	'ALTER TABLE pending ADD COLUMN receipt_real_at INTEGER',
	'ALTER TABLE pending ADD COLUMN receipt_date TEXT',
	'ALTER TABLE pending ADD COLUMN source_memory INTEGER',
	// 失效记忆分桶：'superseded'（曾经是真的、后来变了或重复合并）vs 'corrected'（从来没真过、记错了）。
	// 老库回填 NULL，读时按 status 兜底为 superseded，不猜。
	'ALTER TABLE memory ADD COLUMN invalid_kind TEXT',
	'CREATE INDEX IF NOT EXISTS idx_memory_kind_created ON memory(character_id, status, kind, created_at DESC)',
	"ALTER TABLE media_chunk ADD COLUMN arc TEXT NOT NULL DEFAULT ''"
];

/**
 * 打开（必要时创建）soul.db，固定 PRAGMA + DDL。
 * @returns {DatabaseSync}
 */
export function openDatabase() {
	mkdirSync(fishSoulDir(), { recursive: true });
	const db = new DatabaseSync(join(fishSoulDir(), 'soul.db'));
	db.exec('PRAGMA journal_mode = WAL;');
	db.exec('PRAGMA synchronous = NORMAL;');
	db.exec('PRAGMA busy_timeout = 5000;');
	db.exec('PRAGMA foreign_keys = ON;');
	db.exec(DDL);
	for (const sql of MIGRATIONS) {
		try { db.exec(sql); } catch { /* 已迁移 */ }
	}
	db.exec(`
	CREATE UNIQUE INDEX IF NOT EXISTS idx_pending_share_url ON pending(share_url) WHERE share_url IS NOT NULL;
	CREATE TRIGGER IF NOT EXISTS growth_source_changed_v2 AFTER UPDATE OF
	  id,character_id,owner_id,channel,channel_id,source_session,kind,content,evidence,created_at,status,valid_to,visibility,about,superseded_by ON memory
	WHEN OLD.owner_id='self' AND OLD.status='active' AND
	  (OLD.id IS NOT NEW.id OR OLD.character_id IS NOT NEW.character_id OR OLD.owner_id IS NOT NEW.owner_id OR
	   OLD.channel IS NOT NEW.channel OR OLD.channel_id IS NOT NEW.channel_id OR OLD.source_session IS NOT NEW.source_session OR
	   OLD.kind IS NOT NEW.kind OR OLD.content IS NOT NEW.content OR OLD.evidence IS NOT NEW.evidence OR OLD.created_at IS NOT NEW.created_at OR
	   OLD.status IS NOT NEW.status OR OLD.valid_to IS NOT NEW.valid_to OR OLD.visibility IS NOT NEW.visibility OR
	   OLD.about IS NOT NEW.about OR OLD.superseded_by IS NOT NEW.superseded_by)
	BEGIN DELETE FROM growth_reflection_source WHERE memory_id=OLD.id; END;
	CREATE TRIGGER IF NOT EXISTS growth_source_deleted_v2 AFTER DELETE ON memory
	WHEN OLD.owner_id='self'
	BEGIN DELETE FROM growth_reflection_source WHERE memory_id=OLD.id; END;
	DROP TRIGGER IF EXISTS growth_source_changed;
	DROP TRIGGER IF EXISTS growth_source_deleted;
	CREATE TRIGGER IF NOT EXISTS weekly_source_changed AFTER UPDATE OF content,status,valid_to,visibility,owner_id,channel,channel_id,kind,about ON memory
	WHEN OLD.content IS NOT NEW.content OR OLD.status IS NOT NEW.status OR OLD.valid_to IS NOT NEW.valid_to OR OLD.visibility IS NOT NEW.visibility OR OLD.owner_id IS NOT NEW.owner_id OR OLD.channel IS NOT NEW.channel OR OLD.channel_id IS NOT NEW.channel_id OR OLD.kind IS NOT NEW.kind OR OLD.about IS NOT NEW.about
	BEGIN
	 UPDATE memory SET status='outdated', valid_to=NEW.updated_at, updated_at=NEW.updated_at WHERE id IN (SELECT summary_id FROM weekly_source WHERE source_id=OLD.id) AND status='active';
	 DELETE FROM vec WHERE memory_id IN (SELECT summary_id FROM weekly_source WHERE source_id=OLD.id);
	END;
	CREATE TRIGGER IF NOT EXISTS weekly_source_deleted BEFORE DELETE ON memory
	BEGIN
	 UPDATE memory SET status='outdated', valid_to=OLD.updated_at WHERE id IN (SELECT summary_id FROM weekly_source WHERE source_id=OLD.id) AND status='active';
	 DELETE FROM vec WHERE memory_id IN (SELECT summary_id FROM weekly_source WHERE source_id=OLD.id);
	END;
	CREATE TRIGGER IF NOT EXISTS weekly_protect BEFORE UPDATE ON memory
	WHEN OLD.kind='weekly' AND (OLD.content IS NOT NEW.content OR OLD.kind IS NOT NEW.kind OR OLD.visibility IS NOT NEW.visibility OR OLD.owner_id IS NOT NEW.owner_id OR OLD.channel IS NOT NEW.channel OR OLD.channel_id IS NOT NEW.channel_id OR OLD.about IS NOT NEW.about OR (OLD.status != 'active' AND NEW.status = 'active'))
	BEGIN SELECT RAISE(ABORT, 'derived weekly summary cannot be edited or restored'); END;
	CREATE TRIGGER IF NOT EXISTS media_work_vec_cleanup AFTER DELETE ON media_work
	BEGIN DELETE FROM media_vec WHERE target_type='work' AND target_id=OLD.id; END;
	CREATE TRIGGER IF NOT EXISTS media_work_archived_vec AFTER UPDATE OF row_status ON media_work
	WHEN NEW.row_status != 'active'
	BEGIN
	 DELETE FROM media_vec WHERE target_type='work' AND target_id=OLD.id;
	 DELETE FROM media_vec WHERE target_type='chunk' AND target_id IN (SELECT id FROM media_chunk WHERE work_id=OLD.id);
	END;
	CREATE TRIGGER IF NOT EXISTS media_chunk_vec_cleanup AFTER DELETE ON media_chunk
	BEGIN DELETE FROM media_vec WHERE target_type='chunk' AND target_id=OLD.id; END;
	CREATE TRIGGER IF NOT EXISTS media_chunk_archived_vec AFTER UPDATE OF row_status ON media_chunk
	WHEN NEW.row_status != 'active'
	BEGIN DELETE FROM media_vec WHERE target_type='chunk' AND target_id=OLD.id; END;
	`);
	return db;
}
