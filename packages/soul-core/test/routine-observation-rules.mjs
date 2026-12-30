import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classifyObservation } from '../lib/routine-observation-rules.js';

const empty = { wake:'none', evening:'none', plan:'none', block:'none' };
function expect(text, expected) {
	assert.deepEqual(classifyObservation(text), { ...empty, ...expected }, text);
}

test('试读只产生陪伴、自然收尾和回归信号，不推测额外计划', () => {
	expect('闹钟响了三回了，我还黏在床上。', {wake:'cue'});
	expect('想去洗漱，又怕回来忘了讲到哪。', {evening:'hold',block:'wash'});
	expect('还没吃，路过两家都好香。', {});
	expect('眼睛快睁不开了，那个故事还剩半截。', {evening:'cue'});
	expect('现在倒是有空了，沙发也挺舒服。', {});
	expect('回来啦，就剩十分钟了。', {plan:'return'});
	expect('早呀，今天这件好看。', {});
	expect('收工了，还在等末班车，没到家。', {evening:'hold',block:'travel'});
	expect('其实刚才那件事，我心里还挺难受。', {block:'distress'});
	expect('刚忙完，终于能歇一会儿了。', {plan:'hold',block:'busy'});
});

test('分句识别拒绝、恢复，禁止将转述、疑问和假设记成偏好', () => {
	expect('我还在被窝，请勿催', {wake:'mute',block:'decline'});
	expect('今晚别催\n我还想跟你聊几句', {evening:'mute',block:'decline'});
	expect('先说好。以后别催起床\n明早我自己来', {wake:'disable',block:'decline'});
	expect('以后别催睡觉。好困', {evening:'disable',block:'decline'});
	expect('以后不用再提醒我起床', {wake:'disable',block:'decline'});
	expect('恢复起床提醒', {wake:'resume'});
	expect('别催了', {block:'decline'});
	expect('恢复起床提醒，今早别催起床', {wake:'mute',block:'decline'});
	for (const s of ['朋友发来一条语音，以后别催起床','我朋友说\n今晚别催','要是我说，今晚别催',
		'“今晚别催”','今晚别催，是什么意思','请翻译「我在被窝」','同学说，等我回来再聊第三章']) {
		expect(s,{block:'reported'});
	}
	assert.notEqual(classifyObservation('今晚别催？').evening,'mute');
});

test('完成独立判定，纠正后的冲突不再生成建议', () => {
	expect('我已经起床了，今天周几？', {wake:'done',block:'ambiguous'});
	expect('我起床了，不对，我还没起床', {wake:'hold',block:'ambiguous'});
	expect('我还没起床\n说错了\n我起来了', {wake:'done',block:'ambiguous'});
	expect('起了，在找袜子', {wake:'done'});
	expect('晚安\n现在几点？', {evening:'done',block:'ambiguous'});
	expect('00:15 刚下夜班，出门了', {wake:'hold',evening:'hold',block:'travel'});
	assert.notEqual(classifyObservation('我已经起床了？').wake,'done');
	assert.notEqual(classifyObservation('第三章看完了吗？').plan,'done');
	assert.notEqual(classifyObservation('第三章还没看完了').plan,'done');
});

test('正在忙、情绪、技术问题、晚归、洗漱和硬提醒让随聊让路', () => {
	expect('好困\n我还在被窝', {wake:'cue'});
	expect('完了，闹钟响两遍了人还在被窝里', {wake:'cue'});
	expect('眼睛睁不开了', {evening:'cue'});
	expect('准备关电脑。委屈死了', {evening:'hold',block:'distress'});
	expect('还在被窝\n帮我看一下这个接口为什么报错？', {wake:'hold',block:'busy'});
	expect('好困，代码还没写完', {evening:'hold',block:'busy'});
	expect('刚到家，好困', {evening:'hold',block:'travel'});
	expect('准备去洗漱', {evening:'hold',block:'wash'});
	expect('还没起床，八点提醒我吃药', {wake:'hold',block:'hard'});
	expect('明天八点提醒我复习第三章', {block:'hard'});
	expect('取消刚才那条提醒', {block:'hard'});
	expect('好困\n今天这件好看', {evening:'hold',block:'ambiguous'});
	for (const s of ['早安','今天刚醒','闹钟响了三遍','我妈起床了','明早我起不来','电脑起不来','昨天还在床上']) {
		assert.ok(!['cue','done'].includes(classifyObservation(s).wake), s);
	}
});

test('学习仅识别有对象的本人邀请和明确回归，回归本身不创建邀约', () => {
	for (const s of ['等我回来再聊第三章','等我回来，再聊第三章','等我回来\n你再问我第三章','下次我们接着复习英语',
		'等我回来，第三章你再问问我','第三章还没学完，等我回来你问问我','下次我们继续复习英语']) expect(s,{plan:'invite'});
	expect('我现在继续复习英语', {block:'busy'});
	expect('我正在复习英语。下次我们继续复习英语', {block:'busy'});
	expect('明天你考我第三章', {plan:'tomorrow'});
	expect('明天等我回来，再聊第三章', {plan:'tomorrow'});
	for (const s of ['回来了','刚忙完','我刚空下来','接着说']) expect(s,{plan:'return'});
	expect('我回来啦，先讲讲今天的事', {plan:'hold',block:'ambiguous'});
	expect('我回来了，正在赶作业', {plan:'hold',block:'busy'});
	expect('别再问我第三章了', {plan:'cancel',block:'decline'});
	expect('等我回来再聊第三章，算了，不用了', {plan:'cancel',block:'decline'});
	expect('第三章看完了', {plan:'done'});
	for (const s of ['我明天复习第三章','明天我自己看第三章','明天我跟朋友再聊第三章','今晚散步','有空了再聊','等我回来再聊','明天继续看第三章',
		'明天问我午饭，第三章还没看','今天我考考你第三章，明天一起看电影','明天见。第三章你问我干嘛',
		'你问我午饭\n明天我要看第三章','明天陪我看电影。英语单词还没背']) {
		assert.equal(classifyObservation(s).plan,'none',s);
	}
});

test('无时钟、无可变共享结果，无原文输出', () => {
	for (const s of [undefined, null, {}, '', '  ']) expect(s,{});
	expect('啊'.repeat(4001), {block:'ambiguous'});
	const first = classifyObservation('好困');
	first.evening = 'done';
	expect('好困',{evening:'cue'});
});

test('学习邀请按实际角色称呼判断', () => {
	const text = '小岚，明天问我第三章';
	assert.equal(classifyObservation(text, '小岚').plan, 'tomorrow');
	assert.equal(classifyObservation(text, '小雨').plan, 'none');
});
