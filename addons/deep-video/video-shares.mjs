// SPDX-License-Identifier: Apache-2.0
// Modified by zhaoyue-soul contributors to route shares by channel and owner binding.
import { randomUUID } from 'node:crypto';
import { getLocalVideoLimits, getLocalVideoMaxBytes } from '@zhaoyue-soul/shared/video';
import { videoUrls } from './video-service.mjs';
import { findRequest } from './video-state.mjs';

const attachmentPending =
  '【QQ 视频附件正在后台取分镜和语音。现在尚未看到内容，不猜测、不重复提交。完成后在这个私聊接着回应。】';

// 先确定整批的来源。主人追问可以和同批的唯一视频合并，多个视频则只带各自那条消息。
function batch(gateway, items, admission) {
  if (!items.length) return;
  const channelId = items[0].m.channelId;
  const parts = [];
  let total = 0;
  for (const { m, person, backfill } of items) {
    if (m.chatType !== 'private' || !gateway.isMasterChannel(m.channelId)) return;
    const qq = m.channelId.startsWith('private:');
    if (qq && (!m.userId || m.channelId !== 'private:' + m.userId || m.userId !== gateway.masterQq())) return;
    // 旧版 QQ 事件可缺 channel，显式不符时不能取得个人任务授权。
    if (backfill || m.channelId !== channelId || (qq && m.channel != null && m.channel !== 'qq'))
      admission = undefined;
    const text = String(m.videoShareText ?? m.text ?? '');
    const urls = videoUrls([text, ...(m.links ?? [])].join(' '));
    const videos = qq ? (m.videos ?? []) : [];
    total += urls.length + videos.length;
    parts.push({ m, person, text, urls, videos });
  }
  const question =
    total === 1 && parts.every(({ m }) => m.channelId === channelId)
      ? parts
          .map((p) => p.text)
          .filter(Boolean)
          .join('\n')
          .slice(-1500)
      : null;
  return { parts, question, admission };
}

// The queue stores job identity and delivery context. Temporary QQ download
// details, confirmed payloads and subscription admission stay in process memory.
export function queueShares({ gateway, items, admission, requests, now, trackOwner, qqVideos }) {
  const incoming = batch(gateway, items, admission);
  const notes = [];
  let changed = false;
  if (!incoming) return { notes, changed };
  for (const { m, person, text, urls, videos } of incoming.parts) {
    if (!urls.length && !videos.length) continue;
    const { channelId, userId, messageId } = m;
    const bili = channelId.startsWith('bili:');
    // A destination is required even for an unconfirmed share. It never grants
    // permission to use the owner's subscription, including after a restart.
    const sessionId = admission?.sessionId;
    const target =
      sessionId &&
      (bili
        ? m.channel === 'bili' &&
          channelId === 'bili:' + userId &&
          person?.bili_uid === userId &&
          gateway.biliSummaryBinding(sessionId, channelId)
        : gateway.videoBinding(sessionId, channelId));
    function append(key, fields) {
      if (!target) {
        notes.push('【未能核实这条视频的原私聊，没有提交视频，不要猜测视频内容。】');
        return;
      }
      const req = {
        id: randomUUID(),
        key,
        ...fields,
        channelId,
        userId,
        person,
        question: incoming.question ?? text.slice(0, 1500),
        created: now(),
        status: 'pending',
        attempts: 0,
      };
      if (!req.biliTarget) req.target = target;
      if (!bili && messageId && incoming.admission?.payloadId) trackOwner(req, incoming.admission.payloadId);
      requests.push(req);
      changed = true;
      return req;
    }
    for (const [videoIndex, video] of videos.entries()) {
      const { maxMiB } = getLocalVideoLimits();
      if (video.size > getLocalVideoMaxBytes()) {
        notes.push(`【这个视频附件超过 ${maxMiB} MiB，无法读取。请对方压缩、截取片段或发视频链接，不要猜测内容。】`);
        continue;
      }
      const key = channelId + '|' + (messageId || randomUUID()) + '|attachment-' + videoIndex;
      const existing = findRequest(requests, key);
      const req = existing ?? append(key, { kind: 'qq-video', messageId, videoIndex });
      if (!req) continue;
      // A replay cannot replace an attachment under the first message's grant.
      // On restart the gateway can fetch the original by its verified message id.
      if (!existing) qqVideos.set(req, { ...video });
      if (req.status !== 'queued_to_chat') notes.push(attachmentPending);
    }
    for (const url of urls) {
      const key = channelId + '|' + (messageId || randomUUID()) + '|' + url;
      const existing = findRequest(requests, key);
      if (existing?.status === 'queued_to_chat') continue;
      if (!existing) {
        const link = { url };
        if (bili && (url.startsWith('https://www.bilibili.com/video/') || url.startsWith('https://b23.tv/'))) {
          if (messageId && incoming.admission?.payloadId) link.biliTarget = target;
          if (!link.biliTarget) {
            notes.push('【未能核实这条 B 站私信的原会话，没有提交视频，不要猜测视频内容。】');
            continue;
          }
        }
        if (!append(key, link)) continue;
      }
      notes.push(
        '【视频深度分析已排队：' +
          url +
          '。目前尚未读完；可以先自然回应并说明正在看，不要根据标题、热评猜测视频内容。完成后会在这个私聊继续回应。】'
      );
    }
  }
  return { notes, changed };
}
