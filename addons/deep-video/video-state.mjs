// SPDX-License-Identifier: Apache-2.0
import { readFileSync, writeFileSync, renameSync, mkdirSync, existsSync, unlinkSync } from 'node:fs';
import { dirname } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
const DAY = 86400000;
export const storyboardCache = 'storyboard-0.7.6|';
export const biliCache = 'bili-summary-128-v1|';
// Pin the sampling options to the submitted job. A later configuration change
// must not promote older, lower-resolution sheets into the new cache.
export function cachePrefix(req) {
  if (req.biliTarget) return biliCache;
  if (!req.summaryMode) return storyboardCache;
  const { maxFrames = 128, maxSheets = 6, strategy = 'auto' } = req.sampling ?? {};
  const size = maxFrames === 128 && maxSheets === 6 ? '128' : maxFrames + 'x' + maxSheets;
  return (
    (req.directMode ? 'qq-direct-' : 'qq-summary-') + size + (strategy === 'auto' ? '' : '-' + strategy) + '-v1|'
  );
}

// The service derives job identity from both request_key and the options.
// Preserve the original key for default service summaries and ordinary links.
export function linkSubmission(req) {
  const body = { url: req.canonical, mode: 'storyboard', request_key: req.id, purpose: 'fish-deep' };
  if (req.biliTarget) return { ...body, purpose: '', maxFrames: 128, maxSheets: 6 };
  if (!req.summaryMode) return body;
  const prefix = cachePrefix(req);
  if (prefix !== 'qq-summary-128-v1|') body.request_key = prefix + req.id;
  return { ...body, purpose: req.directMode ? 'fish-deep' : '', ...req.sampling };
}
const fingerprint = (key) => createHash('sha256').update(key).digest('hex');
export const findRequest = (requests, key) => {
  const hash = fingerprint(key);
  return requests.find((row) => row.key === key || row.keyHash === hash);
};

// The video service owns the material. Keep an index for lookups, and only
// a fingerprint for completed deliveries. Give paused chats a day to resume.
export function compactState(state, now) {
  if (
    !Array.isArray(state.requests) ||
    !state.cache ||
    typeof state.cache !== 'object' ||
    Array.isArray(state.cache)
  )
    throw Error('Invalid deep-video state');
  const entries = Object.entries(state.cache);
  const fresh = entries
    .filter(([, row]) => row?.result?.id && Number.isFinite(row.at) && now - row.at < 7 * DAY)
    .sort((a, b) => b[1].at - a[1].at)
    .slice(0, 256);
  let changed = fresh.length !== entries.length;
  const cache = Object.create(null);
  for (const [key, row] of fresh) {
    if (Object.keys(row).length === 2 && Object.keys(row.result).length === 1) cache[key] = row;
    else {
      changed = true;
      cache[key] = { at: row.at, result: { id: row.result.id } };
    }
  }
  const live = [],
    done = [];
  for (const row of state.requests) {
    if (row.status === 'ready' && row.readyAt == null) {
      row.readyAt = now;
      changed = true;
    }
    if (row.status !== 'queued_to_chat' && now - row.readyAt >= DAY) {
      changed = true;
      continue;
    }
    if (row.status !== 'queued_to_chat' || (!row.key && !row.keyHash)) {
      live.push(row);
      continue;
    }
    const queuedAt = row.queuedAt ?? row.created ?? now;
    if (now - queuedAt >= 30 * DAY) {
      changed = true;
      continue;
    }
    if (row.keyHash && row.queuedAt != null && Object.keys(row).length === 4) done.push(row);
    else {
      changed = true;
      done.push({ id: row.id, status: row.status, queuedAt, keyHash: row.keyHash ?? fingerprint(row.key) });
    }
  }
  if (done.length > 1024) {
    done.sort((a, b) => b.queuedAt - a.queuedAt);
    done.length = 1024;
    changed = true;
  }
  state.requests = live.concat(done);
  state.cache = cache;
  return changed;
}

export function loadState(file) {
  const state = existsSync(file)
    ? JSON.parse(readFileSync(file, 'utf8'))
    : { version: 1, requests: [], cache: {} };
  if (state.version !== 1) throw Error('Unsupported deep-video state');
  // Re-read an already submitted link by id. Never submit it again or
  // reconstruct subscription authorization from the queue.
  for (const row of state.requests) {
    if (row.status === 'ready' && row.jobId && !row.failure && !row.result) row.status = 'pending';
  }
  return state;
}

export function writeState(file, state) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = file + '.' + randomUUID() + '.tmp';
  try {
    // Remote jobs may contain entire transcripts, summaries and file paths.
    // Local QQ attachments have no remote job, so persist their DSH references.
    const requests = state.requests.map((row) => {
      if (!row.jobId || !row.result) return row;
      const { result, ...receipt } = row;
      return receipt;
    });
    writeFileSync(tmp, JSON.stringify({ ...state, requests }), { flag: 'wx', mode: 0o600, flush: true });
    renameSync(tmp, file);
  } catch (error) {
    if (error.code !== 'EEXIST')
      try {
        unlinkSync(tmp);
      } catch {}
    throw error;
  }
}
