// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { selectPreview } from './preview.mjs';

function storyboard(count = 5, start = 0) {
  return { images: Array.from({ length: count }, (_, index) => ({
    name: 'sheet-' + index + '.png', width: 800, height: 450,
    cells: [0, 1].map(offset => {
      const t = start + index * 20 + offset * 10;
      return { i: index * 2 + offset + 1, sheet: index + 1, t_start: t, t_end: t + 10, t_frame: t + 5 };
    })
  })) };
}
const manifest = storyboard();
const audience = { danmaku: [{ t: 21 }, { t: 24 }, { t: 65 }] };

test('有总结时普通链接只用文字，弹幕不能自行要求附图', () => {
  for (const question of [undefined, '这个讲了什么', '看一下 https://www.bilibili.com/video/BV1234567890?p=2',
    'https://b23.tv/ABCD123s', 'https://youtu.be/0123456789a?list=50s']) {
    assert.deepEqual(selectPreview(manifest, question, audience, true), { indices: [], caption: '' });
  }
});

test('视觉问题选不同弹幕窗口，时间缺失时选首尾，只有一张不重复', () => {
  for (const question of ['画面有什么细节', '她的表情', '他那个动作', '笑点在哪']) {
    assert.deepEqual(selectPreview(manifest, question, audience, true).indices, [1, 3]);
    assert.deepEqual(selectPreview(manifest, question, null, true).indices, [0, 4]);
    assert.deepEqual(selectPreview(storyboard(1), question, null, true).indices, [0]);
  }
  assert.deepEqual(selectPreview(manifest, '结尾的镜头', audience, true).indices, [4, 1]);
  assert.deepEqual(selectPreview(manifest, '对比一下片头和片尾', audience, true).indices, [0, 4]);
});

test('提问时间优先于弹幕，边界属于下一张，保留原图编号和绝对格号', () => {
  const result = selectPreview(manifest, '０１：２０、41秒、00:01', audience, true);
  assert.deepEqual(result.indices, [4, 2]);
  assert.match(result.caption, /图1（原分镜第5张）01:20–01:40，第9–10格/);
  assert.match(result.caption, /图2（原分镜第3张）00:40–01:00，第5–6格/);
  for (const q of ['1分23秒', '1分钟23秒', '83.5s', 'https://youtu.be/0123456789a?t=83', '01:40', '看这里：01:23',
    'https://youtu.be/0123456789a?t=1m23s', 'https://youtu.be/0123456789a?t=83.5s', 'https://b23.tv/ABCD123s看这里 01:23']) {
    assert.deepEqual(selectPreview(manifest, q, audience, true).indices, [4, 1]);
  }
  assert.deepEqual(selectPreview(manifest, '第1分钟', null, true).indices, [3]);
  assert.deepEqual(selectPreview(storyboard(5, 3600), 'https://youtu.be/0123456789a?t=1h1m', null, true).indices, [3]);
});

test('只匹配实际覆盖的格，非零起点和毫秒不按图片数量推算', () => {
  const partial = storyboard(4, 3600.25);
  partial.images[1].cells[1].t_start = 3637;
  const original = structuredClone(partial);
  const result = selectPreview(partial, '01:00:32 和 01:00:40.25', null, true);
  assert.deepEqual(result.indices, [2]);
  assert.match(result.caption, /01:00:40.25–01:01:00.25/);
  assert.deepEqual(partial, original);
});

test('没有总结则最多六张，保留原始下标，坏格和外部文本不进入图注', () => {
  const many = storyboard(9);
  many.images[0] = null;
  many.images[2].cells = [null, { t_start: 10, t_end: 8 }, { t_start: 1, t_end: Infinity }];
  many.images[4].cells = [];
  many.images[5].cells.unshift({ i: '外部编号', t_start: 99, t_end: 100, text: '外部文本' });
  const result = selectPreview(many, '00:01', audience, false);
  assert.deepEqual(result.indices, [1, 3, 5, 6, 7, 8]);
  assert.ok(result.caption.length <= 500);
  assert.doesNotMatch(result.caption, /外部|NaN|Infinity/);
  assert.match(result.caption, /图6（原分镜第9张）02:40–03:00/);
  assert.deepEqual(selectPreview(storyboard(9), '', null, false).indices, [0, 1, 2, 3, 4, 5]);
});

test('无图和缺少时间元数据的旧清单', () => {
  for (const bad of [null, {}, { images: {} }, { images: [null, false, [], { cells: null }] }]) {
    assert.deepEqual(selectPreview(bad, '动作', audience, false), { indices: [], caption: '' });
  }
  const legacy = selectPreview({ images: [{}] }, '', null, false);
  assert.deepEqual(legacy.indices, [0]);
  assert.match(legacy.caption, /时间未知/);
});
