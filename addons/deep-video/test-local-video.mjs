// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { extractContentSource } from '../../packages/soul-core/lib/media-extract.js';
import { analyzeLocalVideo, MAX_VIDEO_BYTES, resolveFfmpegBin } from '@zhaoyue-soul/shared/video';
import { hostAnchorUrl } from '../../packages/shared/hostdeps.mjs';

const sharp = createRequire(hostAnchorUrl())('sharp');
const ffmpeg = resolveFfmpegBin();
function clip(source, { audio = false, webm = false } = {}) {
  return execFileSync(ffmpeg, [
    '-nostdin', '-loglevel', 'error', '-f', 'lavfi', '-i', source,
    ...(audio ? ['-f', 'lavfi', '-i', 'sine=frequency=600', '-shortest', '-c:a', 'aac'] : []),
    '-threads:v', '1', '-filter_threads', '1',
    ...(webm ? ['-c:v', 'libvpx', '-f', 'webm'] :
      ['-c:v', 'libx264', '-preset', 'ultrafast', '-movflags', '+empty_moov+frag_keyframe', '-f', 'mp4']),
    'pipe:1'
  ], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 10000, killSignal: 'SIGKILL', maxBuffer: 4 * 1024 * 1024 });
}

const redBlue = "color=c=red:s=160x90:r=10:d=2,drawbox=color=blue:t=fill:enable='gte(t,1)'";
const voiced = clip(redBlue, { audio: true });

test('本地媒体导入复用分镜提取器，图像按阅读单元格式传递', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'zhaoyue-video-ingest-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const source = join(dir, 'sample.mp4');
  await writeFile(source, voiced);
  const { sourceKind, units } = await extractContentSource({ source, transcribe: () => '测试台词' });
  assert.equal(sourceKind, 'local-video');
  assert.equal(units.length, 1);
  assert.equal(units[0].type, 'visual');
  assert.match(units[0].text, /测试台词/);
  const [sheet] = units[0].images;
  assert.equal(sheet.mediaType, 'image/jpeg');
  assert.equal(typeof sheet.data, 'string');
  assert.equal((await sharp(Buffer.from(sheet.data, 'base64')).metadata()).format, 'jpeg');
});

test('MP4 的首尾色块按时间排列，音轨交给转写函数', async () => {
  let wav;
  const { images, text } = await analyzeLocalVideo(voiced, {
    transcribe: bytes => { wav = bytes; return '测试台词'; }
  });
  assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
  assert.equal(wav.readUInt16LE(22), 1);
  assert.equal(wav.readUInt32LE(24), 16000);
  assert.equal(wav.readUInt16LE(34), 16);
  assert.match(text, /测试台词/);
  assert.match(text, /抽样/);
  assert.match(text, /从左到右、从上到下/);
  assert.equal(images.length, 1);
  assert.equal(images[0].mediaType, 'image/jpeg');
  const cells = await sharp(images[0].data).resize(3, 3, { fit: 'fill' }).raw().toBuffer();
  assert.ok(cells[0] > 200 && cells[2] < 50);
  assert.ok(cells.at(-3) < 50 && cells.at(-1) > 200);
});

test('极短静音视频与未写入总时长的 WebM 也能取样', async () => {
  let transcribed = false;
  const short = await analyzeLocalVideo(clip('color=red:s=90x160:r=10:d=0.1'), {
    transcribe() { transcribed = true; }
  });
  assert.equal(transcribed, false);
  assert.match(short.text, /未检测到音轨/);
  assert.ok(short.images[0].data.length);
  const webm = await analyzeLocalVideo(clip(redBlue, { webm: true }));
  assert.match(webm.text, /2 秒/);
  assert.equal(webm.images.length, 1);
});

test('七种附件容器均可按内容识别，支持文件尾部索引', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fish-video-formats-'));
  try {
    for (const ext of ['mp4', 'mov', 'm4v', 'mkv', 'webm', 'avi', '3gp']) {
      const file = join(dir, `sample.${ext}`);
      const codec = ext === 'webm' ? 'libvpx' : ext === 'avi' ? 'mpeg4' : 'libx264';
      execFileSync(ffmpeg, [
        '-nostdin', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=green:s=256x144:r=10:d=1',
        '-threads:v', '1', '-c:v', codec, file
      ], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 10000, killSignal: 'SIGKILL' });
      const { images } = await analyzeLocalVideo(await readFile(file));
      assert.equal(images.length, 1, ext);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('长视频仅处理前 120 秒，最多两张分镜', async () => {
  const bytes = clip('color=yellow:s=120x72:r=1:d=125', { audio: true });
  let audioLength;
  const { images, text } = await analyzeLocalVideo(bytes, {
    transcribe: wav => { audioLength = wav.length; return ''; }
  });
  assert.ok(audioLength >= 120 * 32000 && audioLength < 120 * 32000 + 1024);
  assert.match(text, /只分析前 120 秒/);
  assert.match(text, /图 1 约 0–60 秒，图 2 约 60–120 秒/);
  assert.match(text, /未识别出清晰语音/);
  assert.equal(images.length, 2);
  const fine = await analyzeLocalVideo(bytes, { detailed: true });
  assert.equal(fine.images.length, 4);
  assert.match(fine.text, /图 4 约 90–120 秒/);
});

test('转写服务关闭或出错时仍交付画面，且不泄露内部错误', async () => {
  for (const transcribe of [undefined, () => { throw new Error('private-error'); }]) {
    const { images, text } = await analyzeLocalVideo(voiced, { transcribe });
    assert.equal(images.length, 1);
    assert.match(text, /未能转写/);
    assert.doesNotMatch(text, /private-error/);
  }
});

test('拒绝超限、损坏内容和播放列表，解码结束与取消时均清理临时文件', async () => {
  const prev = process.env.TMPDIR;
  const root = await mkdtemp(join(tmpdir(), 'fish-video-test-'));
  process.env.TMPDIR = root;
  try {
    await assert.rejects(analyzeLocalVideo(Buffer.alloc(MAX_VIDEO_BYTES + 1)), /32 MiB/);
    for (const body of ['invalid-video', 'ffconcat version 1.0\nfile other-video.mp4\n']) {
      await assert.rejects(analyzeLocalVideo(Buffer.from(body)), { message: '没能从附件读出视频画面，文件可能损坏或格式不支持' });
    }
    const controller = new AbortController();
    await assert.rejects(analyzeLocalVideo(voiced, {
      signal: controller.signal,
      transcribe: () => { controller.abort(); return new Promise(() => {}); }
    }), { name: 'AbortError' });
    assert.deepEqual(await readdir(root), []);
  } finally {
    if (prev === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = prev;
    await rm(root, { recursive: true, force: true });
  }
});
