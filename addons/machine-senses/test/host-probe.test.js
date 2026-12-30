import assert from 'node:assert/strict';
import test from 'node:test';
import { importDshPackage } from '../../../packages/shared/hostdeps.mjs';
import * as sensors from '../index.js';
import * as probe from './host-probe.js';

const { Context } = await importDshPackage('cordis');

test('staging probe uses the owner gate and the DSH 0.4 tool batch and prompt', async t => {
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  let route;
  ctx.provide('webServer', {
    register(value) { route = value; return () => { route = undefined; }; }
  });
  for (const name of ['dsh-session-data-persisted', 'dsh-session-projection', 'dsh-system-prompt',
    'dsh-tools', 'dsh-tool-registry-native', 'dsh-user-approval']) {
    const plugin = await importDshPackage(name);
    await ctx.plugin(plugin.default ?? plugin, {});
  }
  const plugin = ctx.plugin(sensors);
  await plugin;
  const staging = ctx.plugin(probe);
  await staging;
  assert.equal(route.auth, 'required');
  assert.equal(route.path, '/api/plugins/machine-senses-probe');
  async function request(kind, method = 'GET') {
    let code, body;
    await route.handler({ method }, {
      writeHead(status, headers) {
        code = status;
        assert.equal(headers['cache-control'], 'no-store');
      },
      end(text) { body = JSON.parse(text); }
    }, kind && { principal: { kind } });
    return { code, body };
  }
  for (const kind of [undefined, 'guest']) {
    assert.deepEqual(await request(kind), { code: 403, body: { ok: false } });
  }
  assert.equal((await request('owner', 'POST')).code, 405);
  const { code, body } = await request('owner');
  assert.equal(code, 200, body.error);
  assert.equal(body.ok, true);
  assert.equal(body.schema.name, 'machine_senses');
  assert.ok(JSON.parse(body.result.content[0].text).sampledAt);
  await plugin.dispose();
  assert.equal((await request('owner')).code, 500);
  await staging.dispose();
  assert.equal(route, undefined);
});
