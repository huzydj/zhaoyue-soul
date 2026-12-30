import { isDashScopeStt, isMinimaxStt } from '@zhaoyue-soul/core/voice';

export function allowedPorts(envKey, fallback, env = process.env) {
  const raw = String(env[envKey] ?? '').trim();
  if (!raw) return fallback;
  const parsed = raw.split(',').map((s) => Number(s.trim())).filter((n) => Number.isInteger(n) && n >= 1024 && n <= 65535);
  return parsed.length ? parsed : fallback;
}

export function localSttPort(baseURL, env = process.env) {
  const raw = String(baseURL ?? '').trim().replace(/\/+$/, '');
  const explicit = String(env.ZHAOYUE_LOCAL_ASR_PORTS ?? '').trim();
  if (explicit) {
    return allowedPorts('ZHAOYUE_LOCAL_ASR_PORTS', [8026, 8027], env).find(port =>
      raw === `http://127.0.0.1:${port}/v1` || raw === `http://localhost:${port}/v1`);
  }
  const m = /^http:\/\/(?:127\.0\.0\.1|localhost):(\d{4,5})(?:\/v1)?$/i.exec(raw);
  if (!m) return undefined;
  const port = Number(m[1]);
  return Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : undefined;
}

function validRemoteSttUrl(baseURL) {
  const raw = String(baseURL ?? '').trim().replace(/\/+$/, '');
  try {
    const url = new URL(raw);
    return /^https?:$/.test(url.protocol) && !url.username && !url.password && !url.search && !url.hash ? raw : null;
  } catch { return null; }
}

// Mirror the adapter selection in VoiceService.transcribe before recording or
// reserving quota. Explicit OpenAI also supports local model names like Paraformer.
export function roomSttPort(config, env = process.env) {
  const port = localSttPort(config?.sttBaseURL, env);
  if (!port) return;
  const { sttBaseURL, sttModel, sttProvider } = config;
  if (sttProvider && sttProvider !== 'openai') return;
  if (isDashScopeStt(sttBaseURL, sttModel, sttProvider) || isMinimaxStt(sttBaseURL, sttModel, sttProvider)) return;
  return port;
}

export function roomRemoteSttUrl(config, env = process.env) {
  if (config?.roomAllowRemoteStt === true || env.ZHAOYUE_ROOM_STT_ALLOW_REMOTE === '1') {
    return validRemoteSttUrl(config?.sttBaseURL);
  }
  return null;
}
