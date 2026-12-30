import { existsSync } from 'node:fs';
import { bridgeCredentials } from './credentials.mjs';
import { join, resolve } from 'node:path';
import { Bridge, listenWithRetry, serverFor, terminalHost } from './bridge.mjs';
import {
  DESKTOP_TERMINAL_TOOLS,
  desktopTerminalHosts,
  dshHome,
  ownerAnchor,
  voiceConfig,
} from '@zhaoyue-soul/core/sdk';
import { Companion } from './companion/service.mjs';
import { companionRouting } from './companion/routing.mjs';
import { installShareContext } from './companion/main-context.mjs';
import { DesktopVoice } from './voice.mjs';
import { allowedPorts, roomRemoteSttUrl, roomSttPort } from './room-stt.mjs';
import { RoomPtt } from './ptt.mjs';

export const name = 'dsh-desktop-pet';
export const inject = ['fishSoulGateway', 'sessionController', 'agents', 'tools', 'llm'];

// A null port explicitly means a remote STT provider. Unknown local targets
// fail closed without ever handing arbitrary URLs or ports to the probe.
export function voiceHealthTargets(config) {
  function target(raw, allowed) {
    try {
      const url = new URL(String(raw ?? '').trim().replace(/\/+$/, ''));
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return 0;
      if (!/^(?:localhost\.?|127\.\d+\.\d+\.\d+|\[::1\]|0\.0\.0\.0)$/.test(url.hostname)) return null;
      const port = Number(url.port);
      if (url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname) &&
          url.pathname === '/v1' && !url.search && !url.hash && allowed.includes(port)) return port;
    } catch { /* malformed configuration */ }
    return 0;
  }
  const ttsPorts = allowedPorts('ZHAOYUE_LOCAL_TTS_PORTS', [17744]);
  const ttsPort = target(config?.ttsBaseURL, ttsPorts);
  const asrPort = roomSttPort(config) || target(config?.sttBaseURL, []);
  return {
    asrPort,
    asrRemote: !asrPort && Boolean(roomRemoteSttUrl(config)),
    // false explicitly denotes a remote service. Unknown targets are not ready.
    localTts: ttsPort === 0 ? null : ttsPorts.includes(ttsPort),
  };
}

export function apply(ctx, pluginConfig = {}) {
  const base = pluginConfig.stateDir ? resolve(pluginConfig.stateDir) : dshHome();
  const tokenFile = pluginConfig.tokenFile ? resolve(pluginConfig.tokenFile) : join(base, 'desktop-pet.token');
  const { desktop: token, room: roomToken } = bridgeCredentials(base, tokenFile);
  if (!token) throw new Error(process.platform === 'win32'
    ? 'Invalid desktop-pet.token. Check Windows PowerShell and the DPAPI CurrentUser account that ran init.'
    : 'Desktop companion token must be a regular 0600 file with at least 32 characters');
  if (!roomToken && existsSync(join(base, 'room-voice.token'))) {
    console.warn('[desktop-companion] invalid or reused room credential; room endpoint disabled');
  }

  const gateway = ctx.get('fishSoulGateway');
  const controller = ctx.get('sessionController');
  const dbPath = pluginConfig.dbFile ? resolve(pluginConfig.dbFile) : join(base, 'desktop-pet.sqlite');
  const bridge = new Bridge(
    dbPath,
    (options) => gateway.ownerAnchorSession?.(options) ?? gateway.desktopPetBinding(options),
    (id) => controller.resolveAgent(id),
    gateway.soul,
    () => gateway.desktopPetEnabled(),
    (agent) => gateway.applyChatModelFor?.(agent)
  );
  bridge.extensions = gateway.extensions;
  bridge.getConfig = () => gateway.getConfig?.();
  bridge.trustedHosts = () => desktopTerminalHosts(bridge.getConfig());
  installShareContext(ctx, bridge, gateway);

  ctx.effect(() => ctx.on('agent/inbox/claimed', (event) => bridge.claimed(event)), 'desktop-companion: claim');
  ctx.effect(() => ctx.on('agent/inbox/discarded', (event) => bridge.discarded(event)), 'desktop-companion: discard');
  ctx.effect(() => ctx.on('agent/disposed', ({ agent }) => bridge.dispose(String(agent.id))), 'desktop-companion: dispose turn');
  ctx.effect(() => ctx.on('session/event', (session, event) => bridge.event(session, event)), 'desktop-companion: receipt');
  ctx.effect(() => ctx.on('agent/assistant-stream', (event) => bridge.frame(event)), 'desktop-companion: live reply');
  ctx.effect(() => ctx.on('tools/pre-execute', (exec, next) => bridge.guard(exec, next)), 'desktop-companion: Open Terminal target');
  ctx.effect(() => ctx.on('tools/execute', (exec, next) => bridge.execute(exec, next)), 'desktop-companion: tool status');

  ctx.effect(() => {
    const voice = gateway.voice ? new DesktopVoice(bridge, gateway.voice) : null;
    const cacheTimer = voice && setInterval(() => {
      try { voice.pruneAudio(); }
      catch (error) { console.warn('[desktop-companion] replay cache cleanup failed', error.code ?? error.name); }
    }, 3600_000);
    cacheTimer?.unref();

    const routing = companionRouting(gateway, ctx);
    const companion = new Companion({
      roomPtt: process.getuid ? new RoomPtt(process.env.ZHAOYUE_CONFIG ? join(base, 'room-run/zhaoyue-ptt.sock') : undefined) : undefined,
      voiceConfig: () => voiceConfig(gateway.getConfig?.()?.voice, gateway.getConfig?.()?.embedding),
      async context(goal, question) {
        const targetHost = desktopTerminalHosts(gateway.getConfig?.())[0];
        const context = await gateway.soul.companionContext?.(goal, question);
        return context && { ...context, targetHost };
      },
      pending: gateway.soul.pendingShares,
      canRemember(owner) {
        if (!bridge.enabled() || gateway.stopped || !owner?.sessionId || owner.ownerId !== 'user:master') return false;
        const row = gateway.ownerAnchorSession?.({ remember: false }) ?? gateway.desktopPetBinding?.({ remember: false });
        return row?.status === 'active' && row.session_id === owner.sessionId &&
          row.channel_id === owner.channelId && ownerAnchor(gateway, row?.channel_id) && row.id === owner.bindingId;
      },
      persist: (owner, id, summary, meta) => gateway.soul.saveCompanionSummary(owner, id, summary, meta),
      prepare: routing.prepare,
      infer: routing.infer,
      mainChat: request => bridge.sharedChat(request),
    });

    bridge.roomEnabled = !!roomToken;
    bridge.health = async () => {
      bridge.db.prepare('SELECT 1 FROM request LIMIT 1').get();
      const config = gateway.voice?.getConfig();
      const tools = ctx.get('tools');
      const registeredAddons = gateway.extensions?.ownerToolNames?.() ?? [];
      return {
        gateway: !bridge.closed && typeof gateway.isOwnerTurnAuthorized === 'function' &&
          typeof controller.resolveAgent === 'function' && !!gateway.soul,
        plugins: registeredAddons.every((toolName) => !!tools?.get(toolName)),
        addons: registeredAddons.filter((toolName) => !!tools?.get(toolName)),
        owner: !!bridge.ownerBinding({ remember: false })?.session,
        audioCoordination: companion.roomPtt ? 1 : 0,
        roomVoiceEnabled: bridge.roomEnabled && !!companion.roomPtt?.path && existsSync(companion.roomPtt.path),
        desktopTools: DESKTOP_TERMINAL_TOOLS.filter((toolName) => !!tools?.get(toolName)).length,
        companion: {
          ...await routing.health(companion.current?.route),
          localObservation: true,
          pendingDays: 7,
          active: !!companion.current,
        },
        stt: !!gateway.voice?.readyFor('stt'),
        tts: !!gateway.voice?.readyFor('tts'),
        ...voiceHealthTargets(config),
      };
    };

    const server = serverFor(bridge, token, voice, companion, roomToken);
    const listenHost = process.env.ZHAOYUE_BRIDGE_HOST || pluginConfig.host || '127.0.0.1';
    const listenPort = Number(process.env.ZHAOYUE_BRIDGE_PORT || (pluginConfig.port ?? 17743));
    const listener = listenWithRetry(server, { host: listenHost, port: listenPort });

    // Register cleanly through gateway extension hooks (zero monkey-patching on gateway).
    const offDesktop = gateway.registerChannelBridge?.('desktop-pet', {
      verifyRequest: (...args) => bridge.isVerifiedDesktopRequest(...args),
      hasReceipt: id => bridge.get(id)?.channel === 'desktop-pet',
      screenGrant(session, binding, host) {
        const grant = companion.current;
        if (!grant?.identity || grant.identity.sessionId !== session || grant.identity.bindingId !== binding) return;
        if (host !== undefined && (host !== grant.identity.targetHost ||
            host !== desktopTerminalHosts(gateway.getConfig?.())[0])) return;
        // Observation backoff doesn't revoke the share. Pauses and changes to
        // the authorized visual route block screen tools on every owner input.
        if (!grant.discard && Date.now() < Math.min(grant.expiresAt, grant.leaseUntil) &&
            ['active', 'degraded'].includes(companion.stateOf(grant)) &&
            companion.canRemember(grant.identity) && grant.route?.valid()) return `${grant.id}:${grant.sourceEpoch}`;
      },
      status: () => ({
        ...listener.status(),
        lastActivityAt: bridge.lastActivityAt,
        lastVision: routing.lastVision(),
        targetHost: desktopTerminalHosts(gateway.getConfig?.())[0] ?? terminalHost,
        trustedHosts: desktopTerminalHosts(gateway.getConfig?.()),
      }),
    });
    const offRoom = gateway.registerChannelBridge?.('room', {
      verifyRequest: (...args) => bridge.isVerifiedRoomRequest(...args),
      receivedAt: (id) => bridge.get(id)?.created,
      hasReceipt: (id) => bridge.get(id)?.channel === 'room',
    });

    server.on('listening', () => console.info(`[desktop-companion] listening on 127.0.0.1:${listenPort}`));
    void bridge.recover().catch((error) => console.error(`[desktop-companion] recovery error: ${error.code ?? error.name}`));

    return () => {
      offDesktop?.();
      offRoom?.();
      listener.stop();
      server.closeAllConnections();
      clearInterval(cacheTimer);
      bridge.close();
      return companion.close();
    };
  }, 'desktop-companion: private HTTP listener');
}
