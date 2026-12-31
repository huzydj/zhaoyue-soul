import { SEARCH_GUIDANCE, SEARCH_ROUTE_ID } from '@zhaoyue-soul/shared/web-search';
import { createChain, mcpBackends } from '@zhaoyue-soul/shared/search-chain';
import { AsyncLocalStorage } from 'node:async_hooks';
import { registerLocalExtractor } from './fetch.mjs';

export const name = 'dsh-web-search-routing';
export const inject = ['web', 'tools', 'systemPrompt'];

export function apply(ctx) {
  const sessions = new AsyncLocalStorage();
  const standalone = createChain(mcpBackends(ctx));
  ctx.effect(() => ctx.on('tools/execute', (exec, next) => {
    if (exec.name !== 'web_search' && exec.name !== 'web_fetch') return next();
    const gateway = ctx.get?.('fishSoulGateway');
    const id = exec.agent?.id ?? exec.sessionId;
    const managed = id != null && gateway?.isOurSession(id);
    return sessions.run(managed ? gateway.soul : undefined, next);
  }), 'web-search-routing: search scope');

  ctx.effect(() => ctx.web.registerSearchProvider({
    id: SEARCH_ROUTE_ID, available: () => true,
    search(request, signal) {
      const soul = sessions.getStore();
      return soul ? soul.searchWeb(request, signal) : standalone(request, signal);
    },
  }), 'web-search-routing: provider');
  ctx.effect(() => registerLocalExtractor(ctx.web, {
    configured: () => sessions.getStore()?.webFetch(),
  }), 'web-search-routing: local extraction');

  ctx.effect(() => ctx.systemPrompt.section({
    name: 'web-search-routing: use available evidence', order: 3145, interpolate: false,
    text: ({ scope, toolStep }) => {
      if (toolStep && !toolStep.declarations.some(tool => tool.name === 'web_search')) return '';
      return ctx.tools.get('web_search', scope) ? SEARCH_GUIDANCE : '';
    },
  }), 'web-search-routing: instructions');
}
