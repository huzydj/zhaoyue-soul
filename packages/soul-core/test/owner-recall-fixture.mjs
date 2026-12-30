// Offline owner retrieval against a temporary DSH database. The calling
// fixture supplies the isolated gateway, real agent and mocked fetch.
import assert from 'node:assert/strict';
import { apply as applyQuirks } from '../../quirk-pack/index.mjs';
import { changeQuirkPack, quirkDir } from '../../shared/quirk-store.mjs';
import { writeVecMeta } from '../lib/storage/vector-meta.js';
import { upsertMediaWork } from '../lib/media-memory.js';
import { normalizeToBlob } from '../lib/retrieval.js';
import { insertMemory } from '../lib/soul-memory.js';

export const story = '他一脸认真地讲完，结果自己先笑出声了';
export const word = { name:'破绷', meaning:'被逗得没忍住笑', triggers:['憋笑'], cooldownTurns:2,
  scenes:['讲笑话时自己先笑了', '听到搞笑的事情后憋不住笑'] };
export const memory = 'AmberFact8423';
export const work = 'CloudMovie7259';

export async function mountOwnerRecall(t, { root, agent, gateway, cfg = gateway.getConfig() }, seed = true) {
  cfg.embedding = { enabled:true, model:'bge-m3', apiKey:'offline', baseURL:'https://embedding.invalid/v1' };
  cfg.retrieval = { rerank:{ enabled:true } };
  const port = process.env.ZHAOYUE_RERANK_PORT;
  process.env.ZHAOYUE_RERANK_PORT = '18007';
  t.after(() => {
    if (port === undefined) delete process.env.ZHAOYUE_RERANK_PORT;
    else process.env.ZHAOYUE_RERANK_PORT = port;
  });
  const calls = { vectors:[], ranks:[], unavailable:false };
  globalThis.fetch.mock.mockImplementation(async (url, init) => {
    const body = JSON.parse(init.body);
    if (String(url) === cfg.embedding.baseURL + '/embeddings') {
      calls.vectors.push(body.input);
      calls.onEmbed?.();
      if (calls.unavailable) throw Error('simulated outage');
      return Response.json({ data:body.input.map((text,index) => ({
        index, embedding:text.includes('笑') ? [3,0,0] : [0,2,0]
      })) });
    }
    if (String(url) === 'http://127.0.0.1:18007/rerank') {
      calls.ranks.push(body.texts);
      return Response.json(body.texts.map((_,index) => ({ index, score:0.98 })));
    }
    throw Error('offline');
  });
  writeVecMeta(gateway.db, { model_id:'bge-m3', dim:3, generation_id:1, status:'ready' }, Date.now());
  if (seed) changeQuirkPack(quirkDir(), 'save', word);
  let tool;
  applyQuirks({
    get: id => root.get(id), on: (...args) => root.on(...args),
    effect: run => { const stop = run(); if (typeof stop === 'function') t.after(stop); },
    systemPrompt: agent.ctx.systemPrompt,
    tools: {
      register(value) { tool = value; return root.tools.register(value); },
      include(source) { [tool] = source.getAll(); return root.tools.include(source); }
    }
  });
  agent.ctx.systemPrompt.tools(() => ({ schemas: [tool] }));
  await gateway.quirks.sync();
  if (seed) assert.deepEqual(calls.vectors, [[ [word.meaning,...word.scenes].join('\n') ]]);
  calls.vectors.length = 0;
  return { calls, tool };
}

export function addMemoryAndWork(db) {
  const now = Date.now() - 86_400_000;
  const id = insertMemory(db, null, { ownerId:'user:master', channel:'dsh', channelId:'owner:master',
    kind:'fact', content:memory, private:true }, now);
  const media = upsertMediaWork(db, null, { scope:'owner', kind:'movie', title:work, status:'completed' }, now, { enqueue:false });
  const vector = normalizeToBlob([1,0,0]);
  db.prepare("INSERT INTO vec (memory_id, model_id, dim, generation_id, blob) VALUES (?, 'bge-m3', 3, 1, ?)").run(id, vector);
  db.prepare("INSERT INTO media_vec (target_type, target_id, model_id, dim, generation_id, blob) VALUES ('work', ?, 'bge-m3', 3, 1, ?)")
    .run(media.id, vector);
}
