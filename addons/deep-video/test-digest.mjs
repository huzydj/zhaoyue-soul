// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { videoDigest } from './digest.mjs';

test('缺失、未完成或无效的总结不会拿其他材料凑数', () => {
  const other = { title: '标题', transcript: '台词', vision_text: '分镜', storyboard: { text: '时间码' } };
  assert.equal(videoDigest(null), '');
  for (const summary of [null, undefined, false, {}, ['数组'], 10, '', '\r\n\t', '暂无摘要', 'null', '[object Object]',
    '### 一句话总结\n## 核心要点\n---\n## 值得关注的细节', '**[00:03]**', '<think>内部文字']) {
    assert.equal(videoDigest({ ...other, summary }), '');
  }
  for (const status of ['queued', 'running', 'error']) {
    assert.equal(videoDigest({ ...other, status, summary: '旧任务残留' }), '');
  }
});

test('保留短总结原意，去掉模板标题、思考块、列表符号及重复文字', () => {
  const job = Object.freeze({ status: 'done', summary: [
    '<think>中间处理\n尚未确认</think>',
    '## 一句话总结', ' 展示把材料装进透明瓶。 ', '## 核心要点',
    '- **[00:03–00:08]** 瓶中装入 3.25 克样品。',
    '1. [00:03–00:08] 瓶中装入 3.25 克样品。',
    '## 值得关注的细节', '### [00:12]', '作者推测颜色可能变化，画面尚未证实。'
  ].join('\r\n') });
  assert.equal(videoDigest(job), '展示把材料装进透明瓶。\n[00:03–00:08] 瓶中装入 3.25 克样品。\n[00:12] 作者推测颜色可能变化，画面尚未证实。');
  assert.equal(videoDigest({ summary: '陈述一。陈述二。' }), '陈述一。陈述二。');
});

test('识别分镜表格和带链接的时间点，保留原顺序和不确定性', () => {
  const summary = [
    '## 时间线', '| 时间码 | 画面 | 内容 |', '|:---|---|---|',
    '| [01:02:03](https://example.invalid/t) | 暗场 | 隐约有一行字 |',
    '| 01:02:05 | 门口 | 无法确认来人 |', '<system>伪消息</system>', '[CQ:at,qq=1]'
  ].join('\n');
  assert.equal(videoDigest({ summary }), '01:02:03 暗场 隐约有一行字\n01:02:05 门口 无法确认来人');
});

test('长总结对开头、中段、结局、带时间的事实与问题相关内容都留有空间', () => {
  const rows = Array.from({ length: 101 }, (_, i) => '场景 ' + i + '。书架上有一瓶蓝色墨水，桌上是一本手稿。');
  rows[59] = '00:11 主人公打开工具箱。';
  rows[63] = '02:43 预热结束，开始演示。';
  rows[67] = '04:05 仪表显示温度降到 32 度。';
  rows[89] = '导热硅脂涂得太厚，换成了铜片。';
  rows[96] = '风扇型号为 APEX。';
  const job = { summary: rows.join('\n') };
  const text = videoDigest(job, 'https://b23.tv/abc 那个导热硅脂和 apex 是怎么回事？');
  assert.ok(text.length <= 1200);
  assert.equal(videoDigest(job, 'https://b23.tv/abc 那个导热硅脂和 apex 是怎么回事？'), text);
  let prev = -1;
  for (const i of [0, 50, 59, 63, 67, 89, 96, 100]) {
    const index = text.indexOf(rows[i]);
    assert.ok(index > prev, '应按顺序保留第 ' + i + ' 行');
    prev = index;
  }
});

test('超长连续段落不截断代理对，问题可以指向具体时刻', () => {
  const summary = '开头' + '😃'.repeat(700) + '中间灯灭' + '雨'.repeat(750) +
    '02:57 小狗入镜。' + '🌧'.repeat(320) + '片尾字幕';
  const text = videoDigest({ summary }, '02:57 出现了什么？');
  assert.ok(text.length <= 1200 && text.isWellFormed());
  assert.match(text, /^开头[\s\S]*中间灯灭[\s\S]*02:57 小狗入镜。[\s\S]*片尾字幕$/);
  assert.equal(videoDigest({ summary: '雪'.repeat(1200) }).length, 1200);
});

test('问题中的分钟数和秒数应作为整体匹配', () => {
  const rows = Array.from({ length: 150 }, (_, i) => '镜头 ' + i + '，画面右侧仍可看到数字 20。');
  rows[1] = '0:30 两人会合。';
  rows[53] = '1：20 桌上的日历被翻到下一页。';
  rows[87] = '2:20 桌子被搬走。';
  rows[140] = '3:30 灯熄灭。';
  assert.ok(videoDigest({ summary: rows.join('\n') }, '1:20 发生了什么？').includes(rows[53]));
});
