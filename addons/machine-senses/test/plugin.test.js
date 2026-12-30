import test from 'node:test';
import assert from 'node:assert/strict';
import * as plugin from '../index.js';
import { importDshPackage } from '../../../packages/shared/hostdeps.mjs';

const { Context } = await importDshPackage('cordis');
const { SystemPrompt } = await importDshPackage('dsh-system-prompt');

test('Cordis exposes a per-call view, preserves global detail on DSH refresh and cleans up on unload', async () => {
  const ctx = new Context();
  try {
    ctx.provide('tools', { register: () => () => {}, get: () => undefined });
    for (const name of ['dsh-session-data-persisted', 'dsh-session-projection']) await ctx.plugin((await importDshPackage(name)).default, {});
    await ctx.plugin(SystemPrompt, {});
    const fiber = ctx.plugin(plugin);
    await fiber;
    const service = ctx.get('machineSenses');
    const prompts = ctx.get('systemPrompt');
    const assembly = await prompts.assemble();
    const machine = (a) => a.contexts.find((entry) => entry.name === 'machine-senses: current-machine');
    assert.match(machine(assembly).text, /服务器真实采样/);
    assert.match(service.contextText({ detail: true }), /服务器真实采样/);
    assert.doesNotMatch(service.contextText(), /服务器真实采样|RPM|℃|GiB|%/);
    assert.doesNotMatch(service.contextText({ detail: 'false' }), /服务器真实采样/);
    const brief = { ...machine(assembly), name: 'test: machine-status', text: service.contextText() };
    const scoped = prompts.refreshContext({ ...assembly, contexts: [brief] });
    assert.equal(scoped.contexts[0].text, brief.text);
    assert.equal(machine(scoped), undefined);
    assert.match(machine(prompts.refreshContext(assembly)).text, /服务器真实采样/);
    await fiber.dispose();
    assert.equal(ctx.get('machineSenses'), undefined);
    assert.equal(machine(await prompts.assemble()), undefined);
  } finally {
    await ctx.fiber.dispose();
  }
});

test('host SDK validates calls, renders sensor JSON and unregisters every plugin contribution', async () => {
  const tools = new Map();
  const contexts = new Map();
  const sections = new Map();
  const cleanup = [];
  const registry = (map) => (value) => {
    const key = value.name;
    assert.equal(map.has(key), false);
    map.set(key, value);
    return () => map.delete(key);
  };
  const ctx = {
    effect(factory) { cleanup.push(factory()); },
    tools: { register: registry(tools) },
    systemPrompt: { context: registry(contexts), section: registry(sections) },
    logger: { info() {} },
  };
  try {
    plugin.apply(ctx);
    const tool = tools.get('machine_senses');
    assert.ok(tool);
    assert.equal(tool.parameters.properties.detail.enum[0], 'summary');
    await assert.rejects(tool.execute({ detail: 'not-a-mode' }, { signal: new AbortController().signal }));
    const value = await tool.execute({ detail: 'summary' }, { signal: new AbortController().signal });
    assert.ok(value.sampledAt);
    assert.equal(value.host, '运行 DSH 的 Linux 服务器');
    assert.ok(Array.isArray(value.fans));
    assert.deepEqual(JSON.parse(tool.output.render({}, value)[0].text), value);
    assert.match(contexts.get('machine-senses: current-machine').text(), /机器感官/);
    assert.equal(sections.size, 1);
  } finally {
    for (const dispose of cleanup.reverse()) await dispose?.();
  }
  assert.equal(tools.size + contexts.size + sections.size, 0);
});
