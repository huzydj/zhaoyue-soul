// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { videoPolicy } from '../../packages/shared/video-policy.mjs';
import { DeepVideoBridge } from './bridge.js';

const url = 'https://www.bilibili.com/video/BV1234567890';
const other = 'https://www.bilibili.com/video/BV1234567891';
const sessionId = 'original';
const channelId = 'private:12345';
const text = (message) => message.content[0].text;

function fixture(t, settings = {}, remote = {}) {
  const root = mkdtempSync(join(tmpdir(), 'zhaoyue-video-'));
  const file = join(root, 'requests.json');
  const live = { bindingId: 1, enabled: true, background: true, paused: false, busy: false, now: Date.now() };
  const submitted = [],
    jobs = [],
    jobsByKey = new Map(),
    sent = [],
    watches = [],
    downloaded = [];
  const gateway = {
    channel: { connected: true },
    bili: { connected: true },
    masterQq: () => '12345',
    getConfig: () => ({ ownerBrain: { backgroundSiwc: live.background } }),
    qqConfig: () => ({ enabled: live.enabled }),
    isPaused: () => live.paused,
    isMasterChannel: (id) => id === channelId || id === 'bili:56789',
    videoBinding: (s, id) =>
      s === sessionId && id === channelId ? { sessionId, bindingId: live.bindingId } : null,
    biliSummaryBinding: (s, id) => ({ sessionId: s, bindingId: live.bindingId, biliChannel: id }),
    ensureSession: async () => ({ id: sessionId }),
    hasActiveReply: () => live.busy,
    applyChatModelFor: async () => {},
    enqueueVideoReply: async (agent, message, options) => {
      sent.push({ ...message, ...options });
      return true;
    },
  };
  const fetchImpl = async (address, options) => {
    const path = new URL(address).pathname;
    if (path === '/api/submit') {
      const body = JSON.parse(options.body);
      submitted.push(body);
      const create = () => {
        const key = remote.dedupe ? JSON.stringify(body) : null;
        if (key && jobsByKey.has(key)) return Response.json({ ok: true, id: jobsByKey.get(key) });
        const id = String(jobs.push(body)).padStart(12, '0');
        if (key) jobsByKey.set(key, id);
        return Response.json({ ok: true, id });
      };
      const action = await remote.onSubmit?.({ body, attempt: submitted.length });
      if (action === 'lose') {
        create();
        throw Error('lost response');
      }
      if (action === 'timeout') {
        create();
        const error = new Error('timeout');
        error.name = 'TimeoutError';
        throw error;
      }
      if (action instanceof Response) return action;
      return create();
    }
    const [, id, index] = path.match(/^\/api\/jobs\/(\d+)(?:\/storyboards\/(\d+)\.png)?$/) ?? [];
    if (!id) throw Error('unexpected fetch');
    const job = jobs[Number(id) - 1];
    if (index != null) {
      downloaded.push(Number(index));
      return new Response('pic-' + index, { status: Number(index) === live.missing ? 404 : 200 });
    }
    return Response.json({
      status: 'done',
      id,
      url: job.url,
      duration: job.url === other ? 30 : 1500,
      summary: '只供服务模式的摘要',
      storyboard: { text: '时间码原台词', images: Array(job.maxSheets ?? 3).fill({}) },
    });
  };
  const create = () => {
    const bridge = new DeepVideoBridge({
      file,
      fetchImpl,
      now: () => live.now,
      policy: videoPolicy(settings),
      watchVideoImpl: async (args) => {
        watches.push(args);
        return '只供原会话的独立笔记';
      },
    });
    bridge.gateway = gateway;
    bridge.attachments = { saveImage: async ({ data }) => ({ id: data.toString() }) };
    t.after(() => bridge.stop());
    return bridge;
  };
  const bridge = create();
  t.after(() => rmSync(root, { force: true, recursive: true }));
  function shareOn(target, n, { link = url, confirm = true, backfill = false, ...overrides } = {}) {
    const m = {
      channel: 'qq',
      chatType: 'private',
      userId: '12345',
      messageId: String(n),
      channelId,
      text: '我的问题 ' + n + ' ' + link,
      ...overrides,
    };
    const payloadId = 'payload-' + n;
    target.handle(gateway, [{ m, person: { bili_uid: m.userId }, backfill }], { sessionId, payloadId });
    if (confirm) target.confirmOwnerReply(gateway, sessionId, payloadId);
  }
  const share = (n, opts) => shareOn(bridge, n, opts);
  const round = async (n, opts) => {
    share(n, opts);
    await bridge.tick();
    await bridge.tick();
  };
  return { file, gateway, live, bridge, create, share, shareOn, round, submitted, jobs, sent, watches, downloaded };
}

test('直看缓存隔离服务摘要、默认分镜、自定义规格与分镜策略，同一轮重复链接只提交一次', async (t) => {
  const { bridge, file, share, round, submitted, sent, watches } = fixture(t);
  share(1);
  share(1);
  share(2);
  await bridge.tick();
  await bridge.tick();
  assert.equal(submitted.length, 1);
  assert.equal(watches.length, 2);
  assert.equal(sent.length, 2);
  assert.equal(submitted[0].purpose, 'fish-deep');
  assert.equal(submitted[0].strategy, undefined);
  assert.equal(submitted[0].maxFrames, 128);
  assert.equal(submitted[0].maxSheets, 6);
  assert.deepEqual(
    watches.map((w) => JSON.parse(w.content[0].text).question),
    ['我的问题 1 ' + url, '我的问题 2 ' + url]
  );
  assert.equal(watches[0].content.length, 7);
  assert.match(text(sent[0]), /只供原会话的独立笔记/);
  assert.doesNotMatch(text(sent[0]), /只供服务模式的摘要|时间码原台词/);
  assert.equal(sent[0].content.length, 2);
  for (const settings of [
    { mode: 'service' },
    { maxSheets: 3 },
    { maxSheets: 3, maxFrames: 48 },
    { maxSheets: 3, maxFrames: 48, strategy: 'full' },
  ]) {
    bridge.policy = videoPolicy(settings);
    await round(10 + submitted.length);
  }
  assert.equal(submitted.length, 5);
  assert.equal(submitted[1].purpose, '');
  assert.equal(submitted[1].request_key, sent[2].id);
  assert.match(text(sent[2]), /只供服务模式的摘要/);
  assert.equal(submitted[4].strategy, 'full');
  assert.equal(submitted[4].maxSheets, 3);
  assert.equal(submitted[4].maxFrames, 48);
  await round(20);
  assert.equal(submitted.length, 5);
  const cache = JSON.parse(readFileSync(file)).cache;
  assert.equal(Object.keys(cache).length, 5);
  assert.ok(cache['qq-summary-128-v1|' + url]);
  assert.ok(cache['qq-direct-128-v1|' + url]);
  for (const entry of Object.values(cache)) assert.deepEqual(Object.keys(entry.result), ['id']);
  assert.doesNotMatch(readFileSync(file, 'utf8'), /独立笔记|我的问题|原台词|供服务模式/);
});

test('自动开关关闭使用旧摘要，强制直看仍要求真实 QQ 确认，B 站私信固定走原服务摘要', async (t) => {
  const { bridge, live, share, round, submitted, sent, watches } = fixture(t);
  live.background = false;
  await round(1);
  assert.equal(submitted[0].purpose, '');
  bridge.policy = videoPolicy({ mode: 'direct', maxSheets: 3, maxFrames: 48, strategy: 'skim' });
  await round(2, { link: other });
  assert.equal(submitted[1].purpose, 'fish-deep');
  assert.equal(submitted[1].maxSheets, 3);
  assert.match(text(sent[1]), /时间码原台词/);
  share(3, { confirm: false });
  share(4, { backfill: true });
  share(5, { channel: 'other' });
  live.now += 31_000;
  await bridge.tick();
  await bridge.tick();
  assert.equal(submitted[2].purpose, 'fish-deep');
  assert.equal(submitted[2].maxSheets, undefined);
  assert.ok(sent.slice(2).every((m) => !m.binding));
  await round(6, { channel: 'bili', userId: '56789', channelId: 'bili:56789' });
  assert.equal(submitted[3].purpose, '');
  assert.equal(submitted[3].maxSheets, 6);
  assert.equal(submitted[3].maxFrames, 128);
  assert.equal(submitted[3].strategy, undefined);
  assert.equal(sent.at(-1).requireTicket, true);
  assert.equal(sent.at(-1).content.length, 1);
  assert.match(text(sent.at(-1)), /只供服务模式的摘要/);
  assert.equal(watches.length, 0);
});

test('未确认、缺消息号、补拉和渠道不符的分享已有收件地址，换绑后不能回传或升级权限', async (t) => {
  for (const scenario of [{ confirm: false }, { messageId: '' }, { backfill: true }, { channel: 'other' }]) {
    const { bridge, live, share, create, submitted, sent, watches } = fixture(t);
    share(1, scenario);
    assert.deepEqual(bridge.state.requests[0].target, { sessionId, bindingId: 1 });
    live.now += 31_000;
    await bridge.tick();
    assert.equal(submitted[0].maxFrames, undefined);
    live.bindingId++;
    bridge.stop();
    const next = create();
    await next.tick();
    assert.equal(sent.length + watches.length + next.state.requests.length, 0);
  }
});

test('视频分析期间断线保留任务，重启后账号或来源代次更换则终止回传', async (t) => {
  for (const changed of [{ account: '99001' }, { epoch: 2 }]) {
    const { gateway, bridge, live, share, create, submitted, sent, watches } = fixture(t);
    const origin = { source: channelId, account: '99000', epoch: 0 };
    gateway.videoBinding = () => ({ sessionId, bindingId: 1, qqOrigin: { ...origin } });
    share(1, { confirm: false });
    live.now += 31_000;
    await bridge.tick();
    assert.equal(submitted.length, 1);
    bridge.stop();
    const next = create();
    gateway.channel.connected = false;
    await next.tick();
    assert.equal(next.state.requests.length, 1);
    Object.assign(origin, changed);
    gateway.channel.connected = true;
    await next.tick();
    assert.equal(sent.length + watches.length + next.state.requests.length, 0);
  }
});

test('补拉、重放或原始对象变动不能在已确认的附件上置换下载地址', async (t) => {
  const { bridge, gateway, file, create } = fixture(t);
  const video = { file: 'original.mp4', url: 'https://original.invalid/private' };
  const m = { channel: 'qq', channelId, userId: '12345', chatType: 'private', messageId: '1', videos: [video] };
  const admission = { sessionId, payloadId: 'first' };
  bridge.handle(gateway, [{ m }], admission);
  bridge.confirmOwnerReply(gateway, sessionId, 'first');
  const [req] = bridge.state.requests;
  assert.equal(bridge.origins.get(req).confirmed, true);
  video.url = 'https://changed.invalid/';
  for (const backfill of [true, false])
    bridge.handle(gateway, [{ m, backfill }], { sessionId, payloadId: 'next' });
  assert.equal(bridge.state.requests.length, 1);
  assert.equal(bridge.qqVideos.get(req).url, 'https://original.invalid/private');
  assert.doesNotMatch(readFileSync(file, 'utf8'), /\.invalid|original\.mp4/);
  bridge.stop();
  const next = create();
  next.handle(gateway, [{ m, backfill: true }], { sessionId });
  assert.equal(next.qqVideos.get(next.state.requests[0]), undefined);
});

test('无原始收件地址拒绝入队，旧无绑定记录不能发给当前会话', async (t) => {
  const { bridge, gateway, sent, submitted } = fixture(t);
  const m = { channelId, userId: '12345', text: url, chatType: 'private', messageId: '1' };
  const notes = bridge.handle(gateway, [{ m }]);
  assert.match(notes[0], /未能核实/);
  assert.equal(bridge.state.requests.length, 0);
  bridge.state.requests.push({ ...m, id: 'legacy', status: 'ready', failure: '过期任务' });
  await bridge.tick();
  assert.equal(sent.length + submitted.length + bridge.state.requests.length, 0);
});

test('视频服务已收件但响应遗失，重启后直看按原参数和键重试，不重做付费摘要', async (t) => {
  for (const mode of ['service', 'direct']) {
    const { bridge, create, share, submitted, sent, watches, file } = fixture(t, {
      mode,
      strategy: 'skim',
      maxFrames: 42,
      maxSheets: 3,
    });
    const fetchImpl = bridge.fetch;
    bridge.fetch = async (...args) => {
      await fetchImpl(...args);
      throw Error('lost response');
    };
    share(1);
    await bridge.tick();
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).requests[0].submission, submitted[0]);
    bridge.stop();
    const next = create();
    next.resolve = () => {
      throw Error('must not resolve again');
    };
    next.policy = videoPolicy({ mode, strategy: 'full' });
    await next.tick();
    await next.tick();
    assert.equal(sent.length, 1);
    assert.equal(watches.length, 0);
    assert.ok(!sent[0].binding);
    if (mode === 'service') {
      assert.equal(submitted.length, 1);
      assert.match(text(sent[0]), /未重复请求/);
    } else {
      assert.equal(submitted.length, 2);
      assert.deepEqual(submitted[0], submitted[1]);
      assert.equal(submitted[1].purpose, 'fish-deep');
      assert.match(text(sent[0]), /时间码原台词/);
    }
  }
});

test('服务拒绝复用父分镜后用原选项重提，超时的重试不改回父任务', async (t) => {
  const { bridge, share, submitted, sent } = fixture(t, { mode: 'service' });
  bridge.cachedStoryboard = async (key) =>
    key.startsWith('storyboard-') ? { url, id: 'a'.repeat(24), storyboard: {} } : null;
  const fetchImpl = bridge.fetch;
  bridge.fetch = async (address, options) => {
    const response = await fetchImpl(address, options);
    if (options.method === 'POST') {
      if (submitted.length === 1) return new Response('', { status: 400 });
      if (submitted.length === 2) throw Error('lost response');
    }
    return response;
  };
  share(5);
  await bridge.tick();
  await bridge.tick();
  await bridge.tick();
  assert.equal(submitted[0].parent_job, 'a'.repeat(24));
  assert.equal(submitted[1].parent_job, undefined);
  assert.deepEqual(submitted[1], submitted[2]);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].requireTicket, true);
});

test('无消息号不能误去重下一次分享，也不取得观看助手或订阅回传权限', async (t) => {
  const { round, submitted, watches, sent } = fixture(t);
  await round(1, { messageId: '' });
  await round(2, { messageId: '' });
  assert.equal(sent.length, 2);
  assert.equal(submitted.length, 1);
  assert.equal(watches.length, 0);
  assert.ok(sent.every((m) => !m.binding && !m.requireTicket));
});

test('等待中的链接只保存远端编号，重启恢复不二次提交，暂停超过一天清理', async (t) => {
  const { bridge, live, round, create, file, sent, submitted, watches } = fixture(t);
  live.busy = true;
  await round(1);
  const saved = readFileSync(file, 'utf8');
  assert.doesNotMatch(saved, /时间码原台词|供服务模式/);
  assert.ok(JSON.parse(saved).requests[0].jobId);
  bridge.stop();
  const next = create();
  live.now += 3 * 3600000;
  live.busy = false;
  await next.tick();
  assert.equal(submitted.length, 1);
  assert.equal(watches.length, 0);
  assert.equal(sent.length, 1);
  assert.match(text(sent[0]), /时间码原台词/);
  const queued = fixture(t);
  queued.live.busy = true;
  await queued.round(2);
  queued.live.now += 86400001;
  queued.live.busy = false;
  await queued.bridge.tick();
  assert.equal(queued.bridge.state.requests.length + queued.sent.length, 0);
  assert.doesNotMatch(readFileSync(queued.file, 'utf8'), /我的问题/);
});

test('保存分镜期间取消任务，后续图片不再入附件库', async (t) => {
  for (const partial of [false, true]) {
    const { bridge } = fixture(t);
    const controller = new AbortController();
    let saves = 0;
    bridge.imageData = async (_, indices) => indices.map(() => ({ data: Buffer.from('img') }));
    bridge.attachments.saveImage = async () => {
      saves++;
      controller.abort();
      return { id: String(saves) };
    };
    await assert.rejects(bridge.imageBlocks({}, [0, 1], { signal: controller.signal, partial }), {
      name: 'AbortError',
    });
    assert.equal(saves, 1);
  }
});

test('远端失败信息不会进入私聊和持久化队列', async (t) => {
  const { bridge, share, file, sent } = fixture(t);
  bridge.resolve = async () => {
    throw Error('sensitive address');
  };
  share(1);
  for (let i = 0; i < 8; i++) {
    await bridge.tick();
    assert.doesNotMatch(readFileSync(file, 'utf8'), /sensitive address/);
  }
  assert.equal(sent.length, 1);
  assert.match(text(sent[0]), /处理失败/);
  assert.doesNotMatch(text(sent[0]), /sensitive address/);
});

test('长片观看期间其它任务可以完成，原私聊忙时只重试交付，笔记不落盘', async (t) => {
  const { bridge, share, round, live, file, sent } = fixture(t);
  const started = Promise.withResolvers(),
    done = Promise.withResolvers();
  let calls = 0;
  bridge.watchVideoImpl = async (args) => {
    calls++;
    started.resolve(args);
    return done.promise;
  };
  share(1);
  await bridge.tick();
  const first = bridge.tick();
  const { authorized } = await started.promise;
  assert.equal(authorized(), true);
  await round(2, { link: other });
  assert.equal(calls, 1);
  assert.equal(sent.length, 1);
  assert.match(text(sent[0]), /我的问题 2/);
  live.busy = true;
  done.resolve('本次观看笔记');
  await first;
  assert.equal(sent.length, 1);
  assert.doesNotMatch(readFileSync(file, 'utf8'), /本次观看笔记/);
  live.busy = false;
  await bridge.tick();
  assert.equal(calls, 1);
  assert.equal(sent.length, 2);
  assert.match(text(sent[1]), /本次观看笔记/);
  assert.equal(authorized(), false);
});

test('重启后同绑定仅普通回传，补发确认无法重获观看授权', async (t) => {
  const { bridge, share, create, gateway, watches, sent } = fixture(t);
  share(1);
  await bridge.tick();
  bridge.stop();
  const next = create();
  next.confirmOwnerReply(gateway, sessionId, 'payload-1');
  await next.tick();
  assert.equal(watches.length, 0);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].binding, undefined);
  assert.match(text(sent[0]), /时间码原台词/);
  assert.equal(sent[0].content.length, 4);
});

test('提交前与下载分镜期间发生重绑，不提交旧链接、不再调用观看助手或投递到新会话', async (t) => {
  for (const when of ['resolve', 'images']) {
    const { bridge, live, round, submitted, watches, sent } = fixture(t);
    if (when === 'resolve')
      bridge.resolve = async (input) => {
        live.bindingId++;
        return input;
      };
    else
      bridge.imageBlocks = async () => {
        live.bindingId++;
        return [];
      };
    await round(1);
    assert.equal(submitted.length, when === 'resolve' ? 0 : 1);
    assert.equal(watches.length + sent.length, 0);
    assert.equal(bridge.state.requests.length, 0);
  }
});

test('观看过程中动态核对暂停、网关、绑定、确认和模式，旧笔记不能交给替换会话', async (t) => {
  const { bridge, gateway, live, round, sent } = fixture(t);
  const checks = [];
  bridge.watchVideoImpl = async ({ authorized }) => {
    for (const [obj, key, val] of [
      [live, 'paused', true],
      [gateway, 'stopped', true],
      [gateway.channel, 'connected', false],
      [live, 'enabled', false],
      [live, 'background', false],
      [bridge.policy, 'mode', 'service'],
      [bridge.origins.get(bridge.state.requests[0]), 'confirmed', false],
    ]) {
      const prev = obj[key];
      obj[key] = val;
      checks.push(authorized());
      obj[key] = prev;
    }
    live.bindingId++;
    checks.push(authorized());
    return '已经失效';
  };
  await round(1);
  assert.deepEqual(checks, Array(8).fill(false));
  assert.equal(sent.length, 0);
});

test('关闭长片助手或未确认分享时只下载抽样预算的图片和台词', async (t) => {
  for (const disabled of [true, false]) {
    const { bridge, round, sent, watches, downloaded } = fixture(t, { fallbackSheets: 1, fallbackChars: 3 });
    if (disabled) bridge.watchVideoImpl = null;
    assert.equal(bridge.viewerState().watcher, !disabled);
    await round(1, { backfill: !disabled });
    assert.equal(downloaded.length, 1);
    assert.equal(sent[0].content.length, 2);
    assert.equal(watches.length, 0);
    assert.match(text(sent[0]), /时间码/);
    assert.doesNotMatch(text(sent[0]), /原台词/);
  }
});

test('工具查询失败不会把服务端的原始错误交给对话模型', async (t) => {
  const { bridge } = fixture(t);
  bridge.fetch = async () => Response.json({ status: 'error', error: 'sensitive backend details' });
  await assert.rejects(
    bridge.waitJob('a'.repeat(24)),
    (err) => /未能完成分析/.test(err.message) && !err.message.includes('sensitive')
  );
});

test('分镜缺图保留原编号，助手失败时不泄露错误、不复用服务摘要', async (t) => {
  const { bridge, live, round, sent, downloaded } = fixture(t);
  live.missing = 1;
  let pictures;
  bridge.watchVideoImpl = async ({ content }) => {
    pictures = JSON.parse(content[0].text).pictures;
    throw Error('internal upstream error');
  };
  await round(1);
  assert.deepEqual(downloaded, [0, 1, 2, 3, 4, 5]);
  assert.match(pictures, /图2（原分镜第3张）/);
  assert.equal(sent[0].content.length, 4);
  assert.match(text(sent[0]), /时间码原台词/);
  assert.doesNotMatch(text(sent[0]), /internal upstream error|只供服务模式的摘要/);
});

test('停止桥接会取消短链、分镜下载和运行中的观看任务，不排队旧结果', async (t) => {
  for (const stage of ['resolve', 'images', 'watch']) {
    const { bridge, share, sent } = fixture(t);
    const started = Promise.withResolvers();
    const wait = ({ signal }) =>
      new Promise((resolve, reject) => {
        started.resolve(signal);
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    const fetch = bridge.fetch;
    bridge.fetch = async (address, opts) =>
      opts.method === 'HEAD' || (stage === 'images' && address.endsWith('.png'))
        ? wait(opts)
        : fetch(address, opts);
    bridge.watchVideoImpl = wait;
    share(1, { link: stage === 'resolve' ? 'https://b23.tv/test' : url });
    if (stage !== 'resolve') await bridge.tick();
    const tick = bridge.tick();
    const signal = await started.promise;
    bridge.stop();
    await tick;
    assert.equal(signal.aborted, true);
    assert.equal(sent.length, 0);
  }
});

test('工具在取消或卸载后不能新建、查询、下载视频任务', async (t) => {
  const { bridge } = fixture(t);
  let calls = 0;
  bridge.fetch = async () => {
    calls++;
    throw new Error('unexpected request');
  };
  const signal = AbortSignal.abort();
  const job = { id: '123456789abc', status: 'done', storyboard: { images: [{}] } };
  const cancelled = { name: 'AbortError' };
  await assert.rejects(bridge.open(url, { signal }), cancelled);
  await assert.rejects(bridge.open('https://b23.tv/abc', { signal, mode: 'omni' }), cancelled);
  await assert.rejects(bridge.waitJob(job.id, { signal }), cancelled);
  await assert.rejects(bridge.toolResult(job, signal), cancelled);
  bridge.stop();
  await assert.rejects(bridge.open(url), cancelled);
  await assert.rejects(bridge.imageData(job), cancelled);
  assert.equal(calls, 0);
});

test('单个工具取消只打断自己的 HTTP、轮询等待和后续取图，不影响队列', async (t) => {
  const { bridge } = fixture(t);
  const started = Promise.withResolvers();
  const controller = new AbortController();
  const id = '123456789abc';
  bridge.fetch = async (_address, { signal }) => {
    started.resolve(signal);
    return new Promise((_resolve, reject) =>
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    );
  };
  const running = bridge.open(url, { signal: controller.signal });
  const pending = await started.promise;
  controller.abort();
  await assert.rejects(running, { name: 'AbortError' });
  assert.ok(pending.aborted);
  const delay = new AbortController();
  const waiting = Promise.withResolvers();
  bridge.fetch = async () => {
    waiting.resolve();
    return Response.json({ id, status: 'running' });
  };
  const polled = bridge.waitJob(id, { signal: delay.signal });
  await waiting.promise;
  await new Promise((resolve) => setImmediate(resolve));
  delay.abort();
  await assert.rejects(polled, { name: 'AbortError' });
  const sheets = new AbortController();
  let requested = 0;
  bridge.fetch = async () => {
    requested++;
    sheets.abort();
    return new Response('sheet');
  };
  await assert.rejects(bridge.imageData({ id, storyboard: { images: [{}, {}] } }, undefined, sheets.signal), {
    name: 'AbortError',
  });
  assert.equal(requested, 1);
  bridge.fetch = async () => Response.json({ id, status: 'done' });
  assert.equal((await bridge.waitJob(id)).status, 'done');
});

test('连续分享复用丢响应的提交键和任务，不因缺少 jobId 重复付费，回执各自独立', async (t) => {
  for (const mode of ['service', 'direct']) {
    for (const failure of ['lose', 'timeout', 503]) {
      let failed = false;
      const env = fixture(
        t,
        { mode },
        {
          dedupe: true,
          onSubmit: () =>
            failed ? undefined : ((failed = true), failure === 503 ? new Response('', { status: 503 }) : failure),
        }
      );
      const { bridge, share, submitted, jobs, sent, file } = env;
      share(1);
      share(2);
      await bridge.tick();
      assert.equal(jobs.length, 1);
      assert.ok(submitted.length >= 2);
      assert.equal(new Set(submitted.map((x) => x.request_key)).size, 1);
      const saved = JSON.parse(readFileSync(file, 'utf8')).requests;
      assert.equal(saved.length, 2);
      assert.ok(saved[0].jobId && saved.every((x) => x.jobId === saved[0].jobId && !x.submission));
      for (let i = 0; i < 4 && sent.length < 2; i++) await bridge.tick();
      assert.equal(jobs.length, 1);
      assert.equal(new Set(submitted.map((x) => x.request_key)).size, 1);
      assert.equal(sent.length, 2);
      assert.deepEqual(
        sent.map((m) => m.speaker?.text).sort(),
        ['我的问题 1 ' + url, '我的问题 2 ' + url].sort()
      );
    }
  }
});

test('相同提交重试已取得任务号后，即使提交端持续故障也能接回两条提问', async (t) => {
  for (const mode of ['service', 'direct']) {
    const { bridge, share, jobs, submitted, sent } = fixture(t, { mode }, {
      dedupe: true,
      onSubmit: ({ attempt }) => {
        if (attempt === 1) return 'lose';
        if (attempt > 2) return new Response('', { status: 503 });
      },
    });
    share(1);
    share(2);
    for (let n = 0; n < 9 && sent.length < 2; n++) await bridge.tick();
    assert.equal(jobs.length, 1);
    assert.equal(sent.length, 2);
    for (const message of sent) assert.doesNotMatch(text(message), /处理失败/);
    assert.equal(submitted.length, 2);
  }
});

test('同一提交放弃已被拒绝的父分镜后，其余提问不能再提交旧选项', async (t) => {
  const { bridge, share, jobs, submitted, sent } = fixture(t, { mode: 'service' }, {
    dedupe: true,
    onSubmit: ({ attempt }) => {
      if (attempt === 1) return new Response('', { status: 503 });
      if (attempt === 2) return new Response('', { status: 400 });
    },
  });
  bridge.cachedStoryboard = async (key) =>
    key.startsWith('storyboard-') ? { url, id: 'a'.repeat(24), storyboard: {} } : null;
  share(1);
  share(2);
  for (let n = 0; n < 4 && sent.length < 2; n++) await bridge.tick();
  assert.equal(sent.length, 2);
  assert.equal(jobs.length, 1);
  assert.deepEqual(submitted.map((x) => x.parent_job), ['a'.repeat(24), 'a'.repeat(24), undefined]);
});

test('丢响应的分镜任务保留原采样意图，换策略或分 P 另建任务', async (t) => {
  const { bridge, share, jobs, sent } = fixture(t, { mode: 'direct', strategy: 'skim' }, {
    dedupe: true,
    onSubmit: ({ attempt }) => attempt < 3 ? 'lose' : undefined,
  });
  share(1);
  await bridge.tick();
  bridge.policy = videoPolicy({ mode: 'direct', strategy: 'full' });
  share(2);
  share(3, { link: url + '?p=2' });
  for (let n = 0; n < 4 && sent.length < 3; n++) await bridge.tick();
  assert.equal(sent.length, 3);
  assert.deepEqual(jobs.map((job) => [job.url, job.strategy]), [
    [url, 'skim'], [url, 'full'], [url + '?p=2', 'full'],
  ]);
});

test('丢响应后重启仍复用已保存的提交键，恢复只对应一个远端任务', async (t) => {
  for (const mode of ['service', 'direct']) {
    const actions = ['lose', 'timeout'];
    const { bridge, create, share, sent, submitted, jobs } = fixture(
      t,
      { mode },
      { dedupe: true, onSubmit: () => actions.shift() }
    );
    share(1);
    share(2);
    await bridge.tick();
    assert.equal(jobs.length, 1);
    assert.equal(new Set(submitted.map((x) => x.request_key)).size, 1);
    bridge.stop();
    const next = create();
    next.resolve = () => {
      throw Error('must not resolve again');
    };
    for (let i = 0; i < 3; i++) await next.tick();
    assert.equal(jobs.length, 1);
    assert.equal(new Set(submitted.map((x) => x.request_key)).size, 1);
    assert.equal(sent.length, 2);
  }
});

test('撤回或未确认的普通任务不被已确认摘要复用，失败后重新分享使用新提交', async (t) => {
  {
    const { bridge, live, share, submitted, jobs } = fixture(
      t,
      { mode: 'direct' },
      { dedupe: true, onSubmit: ({ attempt }) => (attempt === 1 ? 'lose' : undefined) }
    );
    share(1, { confirm: false });
    live.now += 31000;
    await bridge.tick();
    assert.equal(jobs.length, 1);
    share(2);
    await bridge.tick();
    assert.equal(jobs.length, 2);
    assert.notEqual(submitted[0].request_key, submitted[2].request_key);
  }
  {
    const { bridge, share, submitted, jobs, sent } = fixture(
      t,
      { mode: 'service' },
      {
        dedupe: true,
        onSubmit: ({ attempt }) => (attempt <= 8 ? new Response('', { status: 503 }) : undefined),
      }
    );
    share(1);
    for (let i = 0; i < 8; i++) await bridge.tick();
    assert.equal(jobs.length, 0);
    assert.equal(sent.length, 1);
    assert.match(text(sent[0]), /处理失败/);
    share(2);
    await bridge.tick();
    assert.equal(jobs.length, 1);
    assert.equal(submitted.length, 9);
    assert.notEqual(submitted[0].request_key, submitted[8].request_key);
  }
});
