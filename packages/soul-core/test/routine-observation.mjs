import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RoutineTurns } from '../lib/routine-turns.js';
import { openObservation } from '../lib/routine-observation.js';

const cfg = { mode:'shadow', workdayWakeup:{enabled:true,start:'07:00',end:'09:00'},
	eveningWinddown:{enabled:true,start:'21:00',end:'00:00'} };
const time = t => Date.parse('2026-12-' + t + ':00+08:00');
test('拒绝误链、悬空链接和其它业务库', t => {
	const root = mkdtempSync(join(tmpdir(),'observation-path-'));
	t.after(()=>rmSync(root,{recursive:true,force:true}));
	const target = join(root,'unrelated.sqlite');
	for (const kind of ['symlink','link','db']) {
		const home = join(root,kind);
		const dir = join(home,'routine-observation');
		const file = join(dir,'observation.sqlite');
		mkdirSync(dir,{recursive:true});
		writeFileSync(join(dir,'enabled'),'1');
		if (kind === 'symlink') symlinkSync(target,file);
		if (kind === 'link') { writeFileSync(target,''); linkSync(target,file); }
		if (kind === 'db') {
			const db = new DatabaseSync(file);
			db.exec('CREATE TABLE keep_me(id INTEGER)');
			db.close();
		}
		const before = kind === 'symlink' ? null : readFileSync(file);
		assert.deepEqual(openObservation(home).summary(),{error:true});
		if (kind === 'symlink') assert.equal(existsSync(target),false);
		else assert.deepEqual(readFileSync(file),before);
	}
});
function fixture(t) {
	const root = mkdtempSync(join(tmpdir(),'observation-'));
	const dir = join(root,'routine-observation');
	const file = join(dir,'observation.sqlite');
	assert.equal(openObservation(root), null);
	mkdirSync(dir);
	writeFileSync(join(dir,'enabled'), '1');
	const db = new DatabaseSync(':memory:');
	const observer = openObservation(root);
	const scope = 'private:123456789';
	let counter = 0;
	function say(s,text,owner=scope,id='msg'+(++counter)) {
		const at = time(s);
		observer.record(cfg, owner, new Map([[id,{ at,text }]]), at+1000);
	}
	t.after(()=>{ observer.close(); db.close(); rmSync(root,{recursive:true,force:true}); });
	return {observer,scope,db,say,file,root};
}

test('只有已完成的本人单源轮次进入对照，不写主库，不注入，混轮、中止和迟到丢弃', t => {
	const {observer,scope,db} = fixture(t);
	const turns = new RoutineTurns(db,()=>cfg,observer);
	const now = Date.now, at = time('14T08:58');
	Date.now = () => at + 180000; // already outside the window on completion
	t.after(()=> { Date.now = now; });
	const signal = new AbortController().signal;
	const claim = (turn,id,text='我还在被窝',origin='qq')=>turns.claim('x',turn,origin,text,{scope,id,at});
	const end = (turn,kind='completed')=>turns.event('x',{type:'turn/end',data:{turn,reason:{kind}}});
	claim(1,'a'); assert.equal(turns.hint('x',signal),'');
	claim(1,'a'); claim(1,'b','请勿催'); end(1);
	claim(2,'c'); end(2,'aborted');
	claim(3,'d'); claim(3,'e','你好','web'); end(3);
	claim(4,'f'); end(4);
	claim(5,'f'); end(5);
	turns.claim('x',6,'qq','好困'); end(6);
	observer.record(cfg,scope,new Map([['late',{at,text:'我还在被窝'}]]), at+3600000);
	assert.deepEqual(observer.summary(Date.now()),{turns:2,wake:2,evening:0,baseline:1,candidate:0,study:0});
	assert.equal(db.prepare('SELECT COUNT(*) n FROM sqlite_master').get().n,0);
});

test('持有读快照仍可提交，写冲突限时返回并保留失败计数', t => {
	const {observer,say,file} = fixture(t);
	const other = new DatabaseSync(file);
	t.after(() => other.close());
	other.exec('BEGIN');
	const count = () => other.prepare('SELECT COUNT(*) n FROM samples').get().n;
	assert.equal(count(), 0);
	say('15T07:01','已经起了');
	assert.equal(observer.summary(time('15T07:02')).turns, 1);
	assert.equal(count(), 0);
	other.exec('ROLLBACK');
	assert.equal(count(), 1);
	other.exec('BEGIN IMMEDIATE');
	const start = performance.now();
	say('15T07:02','今天');
	assert.ok(performance.now()-start < 300);
	assert.equal(observer.summary(time('15T07:03')).error, true);
	other.exec('ROLLBACK');
	say('15T07:04','你好');
	const report = observer.summary(time('15T07:05'));
	assert.equal(report.turns, 2);
	assert.equal(report.failures, 1);
	assert.equal(report.error, undefined);
	assert.equal(other.prepare('PRAGMA quick_check').get().quick_check, 'ok');
});

test('完成、跨夜、24 小时上限、偏好恢复和换绑分离', t => {
	const {observer,say} = fixture(t);
	say('14T07:10','闹钟响了三回了，我还黏在床上。');
	say('14T21:30','好困');
	say('15T07:20','我已经起床了');
	say('15T07:40','我还在被窝');
	say('15T21:11','以后不要催睡觉');
	say('16T21:11','好困');
	assert.equal(observer.summary(time('16T22:00')).candidate,1);
	say('16T21:12','恢复睡觉提醒');
	say('16T21:13','好困');
	assert.equal(observer.summary(time('16T22:00')).candidate,2);
	say('16T21:14','好困','private:456');
	assert.equal(observer.summary(time('16T22:00')).turns,1);
	assert.equal(observer.summary(time('16T22:00')).candidate,1);
});

test('周末关闭仍影响工作日，指定今晚的拒绝不会封掉晨窗，零点后的完成只影响实际窗口', t => {
	const {observer,say} = fixture(t);
	say('13T10:00','以后别催我起床');
	say('14T07:30','我起不来');
	assert.equal(observer.summary(time('14T07:31')).candidate,0);
	say('14T07:32','恢复起床提醒');
	say('14T07:33','今晚别催我');
	say('14T07:35','我起不来');
	assert.equal(observer.summary(time('14T07:40')).candidate,1);
	say('15T00:15','我出门了');
	say('15T07:45','我起不来');
	assert.equal(observer.summary(time('15T08:00')).candidate,2);
});

test('仅明确邀请的学习计划在同一私聊接续一次，跨日及放弃按时生效', t => {
	const {observer,say} = fixture(t);
	say('14T10:00','我要看第三章');
	say('14T10:01','我回来了');
	say('14T10:02','等我回来再聊第三章');
	say('14T16:02','我回来了');
	say('14T17:00','等我回来再聊第三章');
	say('14T17:01','不学了');
	say('14T17:02','我回来了');
	say('14T18:00','明天再聊第三章');
	say('14T19:00','我回来了');
	assert.equal(observer.summary(time('14T19:10')).study,0);
	say('15T08:10','我回来了');
	say('15T08:11','回来啦');
	assert.equal(observer.summary(time('15T08:15')).study,1);
	say('15T08:12','等我回来再聊第三章');
	say('15T08:13','我回来了','private:2222');
	assert.equal(observer.summary(time('15T08:15')).study,0);
});

test('跨重启去重，持久化库只含匿名计数和状态，不含消息、账号或明文编号', t => {
	const {observer,scope,say,file,root} = fixture(t);
	const id='unique-synthetic-number', text='假数据 TEST-PRIVATE-NEVER-LOG';
	const at=time('15T17:00');
	say('15T17:00',text,scope,id);
	const next=openObservation(root);
	try {
		next.record(cfg,scope,new Map([[id,{at,text}]]),at);
		assert.equal(next.summary(at).turns,1);
		assert.equal(statSync(file).mode & 0o777,0o600);
		const bytes=readFileSync(file);
		for(const x of [id,text,scope]) assert.equal(bytes.includes(Buffer.from(x)),false);
	} finally {next.close();}
	assert.equal(observer.summary(at + 8*86400000).turns,0);
});
