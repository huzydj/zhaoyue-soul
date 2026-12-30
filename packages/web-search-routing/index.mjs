import { AsyncLocalStorage } from 'node:async_hooks';
import { importDshPackage } from '@zhaoyue-soul/shared/hostdeps';
import { createChain, mcpSources, PROVIDER_ID } from './chain.mjs';
import { registerLocalExtractor } from './fetch.mjs';

const { defineTool } = await importDshPackage('dsh-tools');
const { formatSearchOutput } = await importDshPackage('dsh-tool-web');

export const name = 'dsh-web-search-routing';
export const inject = ['web', 'tools', 'systemPrompt'];

export function apply(ctx) {
  const searchSession = new AsyncLocalStorage();
  const reserveFor = (agentId) => {
    const gateway = ctx.get('fishSoulGateway');
    return agentId != null && gateway?.isOurSession(agentId)
      ? (provider) => gateway.soul.reserveWebFallback?.(provider) === true
      : undefined;
  };
  ctx.effect(() => ctx.on('tools/execute', (exec, next) => exec.name === 'web_search'
    ? searchSession.run(exec.agent?.id, next) : next()), 'web-search-routing: search scope');

  async function mcp(name, args, signal, claim) {
    const definition = ctx.tools.get(name);
    if (!definition) throw new Error('Search MCP is disabled or disconnected');
    claim?.();
    const result = await definition.execute(args, { signal });
    return { sources: mcpSources(result), truncated: false };
  }

  const route = createChain({
    parallel: ({ query }, signal) => mcp('mcp__parallel__web_search', { objective: query, search_queries: [query] }, signal),
    tavily: ({ query, maxResults }, signal, claim) => mcp('mcp__tavily__tavily_search', {
      query, max_results: maxResults, search_depth: 'basic',
    }, signal, claim),
  }, { trace: (provider, status) => console.info(`[fish-web-search] ${provider}: ${status}`) });

  ctx.effect(() => ctx.web.registerSearchProvider({
    id: PROVIDER_ID, available: () => true, search: (request, signal) => route(request, signal, undefined, reserveFor(searchSession.getStore())),
  }), 'web-search-routing: provider');
  ctx.effect(() => registerLocalExtractor(ctx.web), 'web-search-routing: local extraction');

  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'web_search_more',
    description: 'Search Tavily once using a refined public query when the preceding Parallel results are off-topic, stale, or insufficient.',
    parameters: {
      query: { type: 'string', required: true, description: 'One concise public search query.' },
      after: { type: 'string', required: true, enum: ['parallel'], description: 'Provider shown in the preceding search result.' },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    timeoutMs: 45_000,
    async execute(args, exec) {
      if (args.after !== 'parallel') throw new Error('补查须从已有的 Parallel 结果继续');
      return formatSearchOutput(await route({ query: args.query, maxResults: 6 }, exec.signal, args.after, reserveFor(exec.agent?.id)));
    },
  })), 'web-search-routing: evidence follow-up');

  ctx.effect(() => ctx.systemPrompt.section({
    name: 'web-search-routing: use available evidence', order: 3145, interpolate: false,
    text: ({ scope }) => ctx.tools.get('web_search', scope) ? [
      '遇到时效事实、难题中需要核对的事实，或用户明确要求搜索，在推理过程中实际调用 web_search。别把「记下了」或「搜过了」当成检索结果。用一个具体的公开检索词，不带聊天原文、私人标识或凭据。',
      ctx.tools.get('web_search_more', scope) && 'web_search 按 Parallel → Tavily 自动处理限流、失败和空结果。如果 Parallel 的结果跑题、过时、互相矛盾或支撑不了结论，用更具体的公开检索词调用一次 web_search_more，设 after=parallel 继续查 Tavily。',
    ].filter(Boolean).join('\n') : '',
  }), 'web-search-routing: instructions');

  console.info('[fish-web-search] Native web_search routing registered: Parallel -> Tavily');
}
