import {
  beginModelCall, companionApi, companionSiwc, companionSiwcStatus,
  prepareCompanionSiwc, readOwnerBrain, readShareConfig,
} from '@zhaoyue-soul/core/sdk';
import { CompanionError, waitWithSignal } from './grant-state.mjs';

const reasons = {
  share_invalid: '共享模型设置无效，请检查桌宠共享设置。',
  share_acp: '当前主脑不支持屏幕共享，请为桌宠指定视觉模型。',
  share_api_required: '尚未授权当前主脑 API 接收画面，请在桌宠共享设置中指定同一视觉模型。',
  share_api_unavailable: '共享 API 提供方或模型不可用，请检查模型目录。',
  share_api_credentials: '无法使用共享 API，请检查提供方凭据与模型目录。',
  share_route_changed: '共享授权、连接或模型已变更，请重新开启共享。',
  siwc_not_loaded: '未加载 ChatGPT 订阅服务。',
  siwc_disconnected: 'ChatGPT 订阅未连接，请检查登录状态。',
  siwc_not_enabled: '未启用 ChatGPT 订阅。',
  siwc_cooldown: 'ChatGPT 订阅暂不可用，请检查订阅状态后重试。',
  siwc_choice_required: '请先选择订阅模型，或为主人设置可用的 OpenAI 聊天模型。',
  siwc_catalog_pending: '尚未读取订阅目录，启动共享时将刷新。',
  siwc_model_unavailable: '订阅目录中没有选定的共享模型，请检查订阅选型。',
  siwc_effort_unavailable: '订阅模型不支持所选思考档位。',
  siwc_unavailable: 'ChatGPT 订阅预检失败，请检查订阅状态和网络。',
  share_timeout: '共享模型预检超时，请稍后重试。',
  vision_unsupported: '选定的共享模型不支持图像，请选择视觉模型。',
};

function describe(route, result, fallbackReason) {
  const { provider, model, reasoningEffort, code } = result;
  return {
    route, provider, model, ...(reasoningEffort ? { reasoningEffort } : {}),
    fallback: !!fallbackReason, ...(fallbackReason ? { fallbackReason } : {}),
    available: result.available, ...(code ? { code, reason: reasons[code] } : {}),
  };
}

function fail(code) {
  throw new CompanionError(503, code, reasons[code]);
}

const incidents = {
  siwc_not_loaded: 'missing', siwc_disconnected: 'disconnected', siwc_unavailable: 'temporary',
  siwc_model_unavailable: 'catalog', siwc_effort_unavailable: 'catalog',
  siwc_choice_required: 'catalog', vision_unsupported: 'catalog',
};

async function inspect({ route, target, fallbackReason }, signal) {
  if (route === 'api' && target.available) {
    // The provider may include endpoint or credential details in errors.
    if (!await waitWithSignal(target.ready(signal), signal).catch(() => false)) {
      target = { ...target, available: false, code: signal.aborted ? 'share_timeout' : 'share_api_credentials' };
    }
  }
  return { ...describe(route, target, fallbackReason), checkedAt: Date.now() };
}

export function companionRouting(gateway, ctx) {
  // Local observation only. Never keep a frame, question, owner, host or session identifier.
  let lastVision = null;
  function plan() {
    const config = gateway.getConfig();
    const share = readShareConfig(config);
    const brain = readOwnerBrain(config);
    const route = share.route === 'follow' ? brain.route : share.route;
    let code;
    if (route === 'disabled') code = 'share_invalid';
    if (route === 'acp') code = 'share_acp';
    let ownerModel;
    if (route === 'siwc' || (route === 'api' && share.route === 'follow')) {
      const owner = gateway.ownerAnchorSession?.({ remember: false });
      ownerModel = owner && gateway.chatModelFor?.(owner.channel_id, { hostDefault: true });
      if (route === 'api' && (!share.api || ownerModel?.provider !== share.api.provider || ownerModel?.model !== share.api.model))
        code = 'share_api_required';
    }
    const base = route === 'siwc' && (ownerModel?.provider === 'openai' ? ownerModel : brain.fallbackApi);
    const key = JSON.stringify([share, route, code, base, brain.desktopEffort]);
    return { config, share, route, code, key, ownerModel };
  }

  // Only start may choose the fallback. After start the grant owns a single
  // route, including for observation, follow-ups and the optional recap.
  function choose({ share, route, code }, subscription) {
    if (route === 'siwc' && subscription.available) return { route, target: subscription };
    const reason = subscription?.code ?? code;
    const mayFallback = share.fallback && ['siwc', 'acp'].includes(route) && reason !== 'share_route_changed';
    if ((route === 'api' && !code) || mayFallback)
      return { route: 'api', target: companionApi(ctx.get('llm'), share.api), fallbackReason: reason };
    return { route, target: subscription ?? { available: false, code } };
  }

  // Local catalog and credential checks only. A slow keychain must not hold
  // up the room's unrelated health checks, nor trigger subscription notices.
  async function health(pinned) {
    const p = plan();
    if (pinned) {
      if (pinned.valid()) return inspect(pinned.selection, AbortSignal.timeout(250));
      const status = pinned.info.route === 'siwc' && companionSiwcStatus(p.config, p.ownerModel);
      const code = status?.model === pinned.info.model && status.code || 'share_route_changed';
      return { ...pinned.info, available: false, code, reason: reasons[code] };
    }
    const sub = p.route === 'siwc' ? companionSiwcStatus(p.config, p.ownerModel) : undefined;
    // A cold catalog will be refreshed by start. No fallback decision yet.
    if (sub?.code === 'siwc_catalog_pending') return describe('siwc', sub);
    return inspect(choose(p, sub), AbortSignal.timeout(250));
  }

  async function prepare(signal) {
    const p = plan();
    const subscription = p.route === 'siwc' ? await prepareCompanionSiwc(p.config, signal, p.ownerModel) : undefined;
    if (signal.aborted || p.key !== plan().key) fail('share_route_changed');
    const incident = incidents[subscription?.code];
    if (incident) gateway.siwcHealth?.fail(incident, 'companion');
    const selection = choose(p, subscription);
    const info = await inspect(selection, signal);
    if (signal.aborted || p.key !== plan().key) fail('share_route_changed');
    const { route, target } = selection;
    if (!info.available) fail(info.code);
    function valid(allowCooldown = false) {
      if (p.key !== plan().key || !target.valid()) return false;
      if (route === 'api') return true;
      const now = companionSiwcStatus(p.config, p.ownerModel);
      // Cooldown does not revoke the grant. API access still requires a
      // separate opt-in and an exact match at the provider boundary.
      return (now.available || (allowCooldown === true && now.code === 'siwc_cooldown')) &&
        now.model === info.model && now.reasoningEffort === info.reasoningEffort;
    }
    if (!valid()) fail('share_route_changed');
    let reportFallback = p.route === 'siwc' && route === 'api';
    function onSend(model) {
      const { provider, reasoningEffort, fallback, fallbackReason } = info;
      lastVision = Object.freeze({
        at: Date.now(), route, provider, model, reasoningEffort,
        tier: fallback ? 'fallback' : 'primary',
        reason: fallback ? (reasons[fallbackReason] ?? '首选视觉模型不可用') : '按共享授权选择',
      });
      if (!reportFallback) return;
      reportFallback = false;
      if (!gateway.siwcHealth?.status?.().recoveredAt) gateway.siwcHealth?.fallback(model, 'companion');
    }
    // Only an explicit follow relationship permits using the owner's
    // own SIWC call. A separately chosen visual route stays separate.
    const direct = p.share.route === 'follow' && route === 'siwc' && !info.fallback;
    // Pin the exact PI registration at grant start. This is independent of
    // the existing start-time fallback and never chooses a chat destination.
    const retryApi = direct && p.share.retryVision ? companionApi(ctx.get('llm'), p.share.api) : null;
    function onRetry(config) {
      const { provider, model, reasoningEffort } = config;
      lastVision = Object.freeze({ at: Date.now(), route: 'api', provider, model, reasoningEffort,
        tier: 'fallback', reason: '按本次共享授权由主聊备用模型读图' });
    }
    return { info, valid, selection, onSend, ownerModel: p.ownerModel, direct, retryApi, onRetry };
  }

  async function infer(request, pinned) {
    const validate = () => request.validate() && pinned.valid();
    if (!validate()) fail('share_route_changed');
    // Only the owner agent can execute tools. Never pass a registry or a
    // caller-supplied computer capability to either visual transport.
    const { sessionId, kind, system, text, jpeg, historyJpeg, signal } = request;
    const turn = { sessionId, kind, system, text, jpeg, historyJpeg, signal, validate };
    let finish;
    function onSend(model) {
      pinned.onSend(model);
      const { route, provider, reasoningEffort, fallback } = pinned.info;
      finish ??= beginModelCall(gateway.db, kind === 'SUMMARY' ? 'companion-summary' : 'companion', {
        route, provider, model, reasoningEffort,
        tier: fallback ? 'fallback' : 'primary', cause: fallback ? 'vision' : undefined,
      });
    }
    try {
      const answer = pinned.info.route === 'api' ? await pinned.selection.target.infer(turn, onSend) : await companionSiwc({
        ...turn, config: gateway.getConfig(), ownerModel: pinned.ownerModel, onSend,
      });
      if (!validate()) fail('share_route_changed');
      finish?.('success');
      return answer;
    } catch (error) {
      finish?.(signal?.aborted || error?.code === 'share_route_changed' ? 'cancelled' : 'failed');
      throw error;
    }
  }

  return { prepare, infer, health, lastVision: () => lastVision };
}
