// Loaded only by the isolated staging profile; never installed in production.
import { randomUUID } from 'node:crypto';

export const name = 'machine-senses-host-probe';
export const inject = ['webServer', 'tools', 'systemPrompt'];

export function apply(ctx) {
  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix', path: '/api/plugins/machine-senses-probe',
    auth: 'required',
    handler: async (req, res, peer) => {
      const send = (code, payload) => {
        res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        res.end(JSON.stringify(payload));
      };
      if (peer?.principal?.kind !== 'owner') return send(403, { ok: false });
      if (req.method !== 'GET') return send(405, { ok: false });
      try {
        const signal = AbortSignal.timeout(5000);
        const assembly = await ctx.systemPrompt.assemble({ signal });
        const schema = assembly.tools.find(t => t.name === 'machine_senses');
        const id = randomUUID();
        const batch = await ctx.tools.execute({
          calls: [{ type: 'tool-call', id, name: 'machine_senses', arguments: JSON.stringify({ detail: 'summary' }) }],
          signal,
        });
        const result = batch.results[0]?.callId === id ? batch.results[0].result : undefined;
        const context = assembly.contexts.find(c => c.name === 'machine-senses: current-machine');
        const guidance = assembly.sections.find(c => c.name === 'machine-senses: guidance');
        const ok = Boolean(schema && result && !result.isError && context && guidance);
        send(ok ? 200 : 500, { ok, schema, result, context, guidance });
      } catch (error) {
        send(500, { ok: false, error: String(error) });
      }
    },
  }), 'machine-senses: staging probe');
}
