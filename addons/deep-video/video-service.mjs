// SPDX-License-Identifier: Apache-2.0
// Modified by zhaoyue-soul contributors to load storyboards through the video job API.
import { setTimeout as delay } from 'node:timers/promises';
import { fetchVideoService, videoSummarizerBase } from '@zhaoyue-soul/shared/video';

export function manifest(job) {
  const raw = job.storyboard;
  if (typeof raw !== 'string') return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export function videoUrls(text) {
  const out = new Set();
  for (const raw of String(text).match(/https?:\/\/[^\s<>「」【】]+/gi) ?? []) {
    let u;
    try {
      u = new URL(raw.replace(/[，。！!？?）),;；]+$/g, ''));
    } catch {
      continue;
    }
    if (u.username || u.password || u.port) continue;
    const host = u.hostname.toLowerCase();
    let url = '';
    if (
      ['www.bilibili.com', 'm.bilibili.com', 'bilibili.com'].includes(host) &&
      /^\/video\/(BV[0-9A-Za-z]{10}|av\d+)\/?$/.test(u.pathname)
    ) {
      url = 'https://www.bilibili.com' + u.pathname.replace(/\/$/, '');
      const part = Number(u.searchParams.get('p'));
      if (Number.isInteger(part) && part > 1) url += '?p=' + part;
    } else if (host === 'b23.tv' && /^\/[A-Za-z0-9]+\/?$/.test(u.pathname)) {
      url = 'https://b23.tv' + u.pathname;
      const part = Number(u.searchParams.get('p'));
      if (Number.isSafeInteger(part) && part > 1) url += '?p=' + part;
    } else if (['www.youtube.com', 'm.youtube.com', 'youtube.com'].includes(host)) {
      const id =
        u.pathname === '/watch'
          ? u.searchParams.get('v')
          : u.pathname.match(/^\/(?:shorts|live)\/([\w-]{11})/)?.[1];
      if (/^[\w-]{11}$/.test(id ?? '')) url = 'https://www.youtube.com/watch?v=' + id;
    } else if (host === 'youtu.be' && /^\/[\w-]{11}\/?$/.test(u.pathname))
      url = 'https://www.youtube.com/watch?v=' + u.pathname.split('/')[1];
    if (url) out.add(url);
  }
  for (const bv of String(text)
    .replace(/https?:\/\/[^\s<>「」【】]+/gi, '')
    .match(/\bBV[0-9A-Za-z]{10}\b/g) ?? [])
    if (![...out].some((u) => u.includes(bv))) out.add('https://www.bilibili.com/video/' + bv);
  return [...out];
}
export function evidence(job, question = '') {
  const storyboard = manifest(job);
  if (storyboard)
    return JSON.stringify({
      job_id: job.id,
      title: job.title,
      url: job.url,
      source: job.source,
      window: storyboard.window,
      material: storyboard.text,
      coverage: '分镜抽样与时间码台词，图片随消息提供；不是连续视频每一帧。',
    });
  const raw = String(job.vision_text || job.summary || job.transcript || '');
  const sections = raw.split(/(?=^###\s)/m).filter(Boolean);
  let selected = sections;
  if (raw.length > 12000 && sections.length > 3) {
    const terms = String(question).match(/[\u4e00-\u9fff]{2,6}|[a-zA-Z]{3,}/g) ?? [];
    const scored = sections
      .map((text, i) => ({ text, i, score: terms.filter((t) => text.includes(t)).length }))
      .sort((a, b) => b.score - a.score || a.i - b.i);
    const ids = new Set([0, sections.length - 1, ...scored.slice(0, 4).map((x) => x.i)]);
    selected = sections.filter((_, i) => ids.has(i));
  }
  const material = selected
    .map((x) => x.slice(0, 3000))
    .join('\n')
    .slice(0, 12000);
  return JSON.stringify({
    title: String(job.title || '视频').slice(0, 180),
    url: job.url,
    duration: job.duration,
    source: job.source,
    coverage:
      material.length < raw.length ? '以下为选取的分析片段，完整材料可按任务查询' : '以下为服务返回的分析材料',
    material,
  });
}

// This boundary owns the storyboard wire format. No gateway, credentials, queue or chat selection.
export class VideoService {
  constructor({ base, fetchImpl = fetch, signal } = {}) {
    this.base = videoSummarizerBase(base);
    this.fetch = fetchImpl;
    this.stopped = signal;
  }
  signal(caller, ms) {
    const signals = [this.stopped, caller].filter(Boolean);
    if (ms) signals.push(AbortSignal.timeout(ms));
    const signal = AbortSignal.any(signals);
    signal.throwIfAborted();
    return signal;
  }
  async api(path, body, caller) {
    const signal = this.signal(caller, body ? 45000 : 10000);
    const r = await fetchVideoService(this.fetch, this.base + path, {
      method: body ? 'POST' : 'GET',
      headers: { 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      signal,
    });
    signal.throwIfAborted();
    if (!r.ok) {
      const missingJob = r.status === 404 && !body && /^\/api\/jobs\/[^/?]+$/.test(path);
      const error = new Error(
        missingJob ? '视频任务不存在或已删除，请用原链接重新分析' : '视频服务 HTTP ' + r.status
      );
      error.status = r.status;
      throw error;
    }
    const result = await r.json();
    signal.throwIfAborted();
    return result;
  }
  async resolve(url, caller) {
    this.signal(caller);
    if (!url.startsWith('https://b23.tv/')) return url;
    const part = Number(new URL(url).searchParams.get('p'));
    let current = url;
    for (let i = 0; i < 5; i++) {
      const signal = this.signal(caller, 10000);
      const r = await this.fetch(current, { method: 'HEAD', redirect: 'manual', signal });
      signal.throwIfAborted();
      if (r.status >= 300 && r.status < 400) {
        const next = new URL(r.headers.get('location'), current);
        if (
          next.protocol !== 'https:' ||
          !['b23.tv', 'www.bilibili.com', 'm.bilibili.com', 'bilibili.com'].includes(next.hostname) ||
          next.port ||
          next.username ||
          next.password
        )
          throw Error('短链接跳转目标不受支持');
        if (Number.isSafeInteger(part) && part > 1) next.searchParams.set('p', String(part));
        current = next.href;
        continue;
      }
      const canonical = videoUrls(current).find((x) => x.startsWith('https://www.bilibili.com/video/'));
      if (canonical) return canonical;
      throw Error('短链接未指向视频');
    }
    throw Error('短链接跳转次数过多');
  }
  async imageData(job, indices, caller) {
    this.signal(caller);
    const storyboard = manifest(job);
    if (!storyboard) return [];
    const images = [];
    for (const i of indices ?? (storyboard.images ?? []).keys()) {
      const signal = this.signal(caller, 20000);
      const r = await fetchVideoService(
        this.fetch,
        this.base + '/api/jobs/' + encodeURIComponent(job.id) + '/storyboards/' + i + '.png',
        { signal }
      );
      if (!r.ok) throw Error('分镜图片已过期或读取失败，请重新分析');
      images.push({
        data: Buffer.from(await r.arrayBuffer()).toString('base64'),
        mediaType: 'image/png',
        name: 'storyboard-' + job.id + '-' + i + '.png',
      });
      signal.throwIfAborted();
    }
    if (!images.length) throw Error('分镜任务没有返回图片，不能当作已看过');
    return images;
  }
  async waitJob(id, { waitMs = 80000, signal } = {}) {
    const until = Date.now() + waitMs;
    const active = this.signal(signal);
    do {
      const job = await this.api('/api/jobs/' + encodeURIComponent(id), undefined, active);
      job.id = id;
      if (job.status === 'error') throw Error('视频服务未能完成分析，请核对服务端任务状态');
      if (job.status === 'done') return job;
      const remaining = until - Date.now();
      if (remaining <= 0) return job;
      await delay(Math.min(2000, remaining), undefined, { signal: active });
    } while (true);
  }
}
