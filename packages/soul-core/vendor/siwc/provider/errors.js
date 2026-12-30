import { CONTEXT_WINDOW_EXCEEDED_CODE, LlmError, ProviderRequestId } from '@deepseek-ai/dsh-llm';
export class ProviderError extends LlmError {
    providerCode;
    param;
    event;
    constructor(providerCode, param, status, requestId, retryAfterMs, event) {
        const quota = providerCode === 'subscription_sharing_usage_limit_exceeded';
        const overflow = (status === undefined || [400, 413, 422].includes(status)) &&
            (providerCode === 'context_length_exceeded' || providerCode === 'context_window_exceeded');
        const code = quota ? 'QUOTA' : status === 401 ? 'AUTH'
            : overflow ? CONTEXT_WINDOW_EXCEEDED_CODE : 'SIWC_PROVIDER_ERROR';
        const message = quota
            ? 'ChatGPT 计划用量已达上限，请在 ChatGPT 设置中管理用量。'
            : `ChatGPT 请求失败（${providerCode}${param ? `，字段 ${param}` : ''}）。`;
        super(message, code, {
            status,
            requestId: requestId ? ProviderRequestId(requestId) : undefined,
            providerRetryAfterMs: retryAfterMs,
        });
        this.providerCode = providerCode;
        this.param = param;
        this.event = event;
    }
}
export function safeIdentifier(value) {
    return typeof value === 'string' && /^[a-zA-Z0-9_.\-[\]]{1,160}$/.test(value) ? value : undefined;
}
export function providerError(value, response, event) {
    const body = value && typeof value === 'object' ? value : {};
    const raw = body.error && typeof body.error === 'object'
        ? body.error : body;
    const after = response?.headers.get('retry-after');
    const ms = after && /^\d+(\.\d+)?$/.test(after) ? Number(after) * 1000 : undefined;
    // A successful SSE handshake has status 200 even when a later event
    // reports a failure. WebSocket errors carry their own status too.
    const status = [response?.status, event?.status, event?.status_code, event?.response?.status,
        event?.response?.status_code, raw.status, raw.status_code]
        .find(v => Number.isInteger(v) && v >= 400 && v <= 599);
    return new ProviderError(safeIdentifier(raw.code) ?? safeIdentifier(raw.type) ?? 'unknown_error', safeIdentifier(raw.param), status, safeIdentifier(response?.headers.get('x-request-id')), ms && Number.isFinite(ms) && ms <= 86_400_000 ? ms : undefined, event);
}
export async function checkResponse(response) {
    if (response.ok)
        return;
    let body;
    try {
        body = await response.json();
    }
    catch {
        body = {};
    }
    // A non-streaming rejection can still report billable usage. Forward
    // just the usage and an output flag, never the HTTP response body.
    const usage = body?.response?.usage ?? body?.usage;
    const hasOutput = !!(body?.response?.output ?? body?.output)?.length;
    const event = usage != null || hasOutput ? { type: 'error', usage, hasOutput } : undefined;
    throw providerError(body, response, event);
}
