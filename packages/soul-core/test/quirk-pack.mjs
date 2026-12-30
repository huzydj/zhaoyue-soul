import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { LEARNED, changeQuirkPack, listQuirks, loadPacks, saveQuirkEntry } from '../../shared/quirk-store.mjs';
import { apply, matchQuirks, recordAssistantUsage, renderDynamicHints, renderStaticTaboos } from '../../quirk-pack/index.mjs';
import { prepareCombinedAutomaticRecall } from '../lib/automatic-recall.js';
import { openDatabase } from '../lib/db.js';
import { readVecMeta, writeVecMeta } from '../lib/storage/vector-meta.js';
import { createQuirkIndex } from '../lib/quirk-index.js';
import { handleQuirkRoute } from '../lib/panel/routes/quirks.js';
import { createTurnRecall } from '../lib/turn-recall.js';

const laughing = { intent: 'definition', name: '破绷', meaning: '被逗得没忍住笑', scenes: ['意外反转', '忍笑失败'] };
const story = '他一脸认真地讲完，结果自己先笑出声了';
const sad = '今天被他说得心里很难受';
const score = (key, score) => ({ key: 'meme:' + key, score });
const action = (state, row) => ({ revision: state.revision, file: row.file, id: row.id, kind: row.kind });
const names = entries => entries.map(entry => entry.name);

function packs(t) {
	const dir = mkdtempSync(join(tmpdir(), 'soul-quirks-'));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const read = () => loadPacks(dir);
	const change = (verb, input) => changeQuirkPack(dir, verb, input);
	const save = input => change('save', input);
	const learn = (input, text) => saveQuirkEntry(dir, input, text);
	return { dir, read, change, save, learn };
}

test('manual names and explicit aliases take precedence even when disabled, with guarded transfer and deletion', t => {
	const { dir, read, change, save, learn } = packs(t);
	save({ name: 'ＡＢＣ', meaning: '主人维护', aliases: ['小写法'], cooldownTurns: 5 });
	const manualBefore = readFileSync(join(dir, 'memes.json'), 'utf8');
	assert.match(learn({ name: 'abc', meaning: '主人维护' }), /无需重复/);
	assert.equal(read().rows.length, 1);
	assert.match(learn({ name: '小写法', intent: 'correction', scenes: ['搞笑时'] }), /建议/);
	assert.match(learn({ name: ' abc ', meaning: '补充说明', scenes: ['反转时'] }), /建议/);
	assert.equal(readFileSync(join(dir, 'memes.json'), 'utf8'), manualBefore);
	const state = listQuirks(read());
	assert.equal(state.rows.length, 2);
	const manual = state.rows.find(r => r.source === 'manual');
	const learned = state.rows.find(r => r.source === 'learned');
	assert.equal(learned.shadowedBy, manual.id);
	assert.equal(learned.item.cooldownTurns, 5);
	assert.equal(learned.effective, false);
	assert.equal(read().entries[0].meaning, '主人维护');
	assert.throws(() => change('promote', action(state, learned)), /差异/);
	assert.throws(() => change('delete', action(state, manual)), /自学/);
	change('enable', { ...action(state, manual), enabled: false });
	assert.equal(read().entries.length, 0);
	assert.throws(() => save({ ...action(state, manual), meaning: '过期编辑' }), /刷新/);
	change('enable', { ...action(read(), manual), enabled: true });
	change('toggle', { file: 'memes.json', enabled: false });
	assert.equal(read().entries.length, 0);
	change('toggle', { file: 'memes.json', enabled: true });
	change('promote', { ...action(read(), learned), replace: true });
	assert.deepEqual(read().rows.map(r => [r.source, r.item.meaning]), [['manual', '补充说明']]);
	learn({ name: 'ABC', meaning: '又有建议', scenes: ['另一个场景'] });
	change('delete', { ...action(read(), manual), disableLearned: true });
	assert.equal(read().rows[0].item.enabled, false);
	assert.deepEqual(read().entries, []);
	change('enable', { ...action(read(), read().rows[0]), enabled: true });
	save({ name: 'abc', meaning: '再次手动' });
	change('delete', { file: 'memes.json', name: 'abc', disableLearned: false });
	assert.equal(read().entries[0].meaning, '又有建议');
});

test('legacy packs stay usable and panel and tool share validation, identity and atomic error behavior', async t => {
	const { dir, read, save, learn, change } = packs(t);
	writeFileSync(join(dir, '自定义（旧版）.json'), JSON.stringify({
		items: [{ name: '老梗', meaning: '无场景', triggers: ['/old/i', '/[/'] }],
		tics: [{ name: '口癖', meaning: '老习惯' }],
		reactions: [{ name: '反应', meaning: '情景', cooldownTurns: 300 }],
		taboos: [{ pattern: '不使用' }]
	}));
	assert.match(renderStaticTaboos(read()), /不使用/);
	assert.deepEqual(names(matchQuirks(read(), 'OLD、口癖、反应')), ['老梗', '口癖', '反应']);
	assert.throws(() => save({ name: '老梗', meaning: '错误来源' }), /另一个手动词包/);
	for (const invalid of [{ cooldownTurns: -1 }, { triggers: ['/[/'] }, { scenes: [123] },
		{ aliases: ['a'.repeat(81)] }, { meaning: 'a'.repeat(401) }]) {
		assert.throws(() => save({ ...laughing, ...invalid }));
		assert.throws(() => learn({ ...laughing, ...invalid }));
	}
	assert.throws(() => save({ ...laughing, file: '../oops.json' }));
	assert.throws(() => save({ ...laughing, file: 'unknown.json' }));
	assert.throws(() => learn({ name: '新梗', meaning: '新词义' }), /适用场景/);
	learn(laughing);
	const req = async (path, data, site = 'same-origin') => {
		const stream = Readable.from([Buffer.from(JSON.stringify(data ?? {}))]);
		stream.headers = { 'sec-fetch-site': site };
		return handleQuirkRoute(data ? 'POST' : 'GET', '/quirks/' + path, stream, (code, body) => ({ code, body }),
			{ quirks: { dir, status: () => 'keywords', sync() {} } });
	};
	const state = (await req('state')).body;
	assert.equal(state.rows.find(r => r.file === LEARNED).indexState, 'keywords');
	assert.equal((await req('save', laughing, 'cross-site')).code, 403);
	assert.equal((await req('save', { ...laughing, cooldownTurns: 101 })).code, 400);
	const item = state.rows.find(r => r.file === LEARNED);
	assert.equal((await req('promote', action(state, item))).code, 200);
	assert.equal((await req('delete', action(state, item))).code, 409);
	assert.ok(read().rows.some(r => r.item.name === laughing.name && r.file === 'memes.json'));
	// Don't remove the suggestion on a failed promotion.
	learn({ ...laughing, name: '另一个梗' });
	writeFileSync(join(dir, 'memes.json'), 'invalid');
	assert.ok(listQuirks(loadPacks(dir, () => {})).unreadable.includes('memes.json'));
	assert.throws(() => change('promote', { file: LEARNED, name: '另一个梗' }), /无法读取/);
	assert.equal(readFileSync(join(dir, 'memes.json'), 'utf8'), 'invalid');
	assert.ok(read().rows.some(r => r.item.name === '另一个梗' && r.file === LEARNED));
});

test('aliases and fallback names containing slashes are literal even across edits', t => {
	const { dir, read, learn, save } = packs(t);
	writeFileSync(join(dir, 'old.json'), JSON.stringify({
		items: [{ name: '/old/b', meaning: '旧版自动填充名称', triggers: ['/old/b'], aliases: ['/legacy/b'] }]
	}));
	assert.deepEqual(names(matchQuirks(read(), '/legacy/b')), ['/old/b']);
	assert.deepEqual(names(matchQuirks(read(), '/old/b')), ['/old/b']);
	save({ name: '/a/b', meaning: '包含路径的名称' });
	learn({ ...laughing, aliases: ['/c/d', '/ha/i'] });
	save({ name: '/go/i', meaning: '像正则的名称' });
	save({ name: '显式正则', meaning: '指定模式', triggers: ['/wow/i'] });
	assert.deepEqual(names(matchQuirks(read(), 'go ha')), []);
	assert.deepEqual(names(matchQuirks(read(), '/a/b')), ['/a/b']);
	assert.deepEqual(names(matchQuirks(read(), '/go/i')), ['/go/i']);
	assert.deepEqual(names(matchQuirks(read(), '/c/d')), ['破绷']);
	assert.deepEqual(names(matchQuirks(read(), '/ha/i')), ['破绷']);
	assert.deepEqual(names(matchQuirks(read(), 'WOW')), ['显式正则']);
	save({ name: '/a/b', meaning: '修改成功' });
	assert.equal(matchQuirks(read(), '/a/b')[0].meaning, '修改成功');
	assert.throws(() => save({ ...laughing, triggers: ['/a/b'] }), /正则/);
});

test('a learned list of taboo words cannot disable a manually maintained name or alias', t => {
	const { read, learn, save } = packs(t);
	save({ name: '摸鱼', meaning: '休息一会儿', aliases: ['休个假'] });
	for (const name of ['摸鱼/划水', '晒太阳／休个假']) {
		const evidence = '以后不要再说「' + name + '」';
		assert.match(learn({ intent: 'ban', name, meaning: '主人要求', evidence }, evidence), /建议/);
		assert.equal(read().rows.find(r => r.file === LEARNED && r.item.name === name).item.enabled, false);
		assert.deepEqual(read().taboos, []);
		assert.deepEqual(names(matchQuirks(read(), '摸鱼')), ['摸鱼']);
	}
});

test('promoting a taboo that overlaps a manual expression requires its own confirmation and leaves the expression intact', t => {
	const { change, dir, read, save } = packs(t);
	writeFileSync(join(dir, LEARNED), JSON.stringify({ taboos: [{ pattern: '休息/摸鱼', reason: '旧禁词' }] }));
	save({ name: '摸鱼', meaning: '保留这条' });
	const suggestion = read().rows.find(r => r.file === LEARNED);
	assert.equal(suggestion.manualWordConflict, true);
	const request = action(read(), suggestion);
	assert.throws(() => change('promote', { ...request, replace: true }), /确认影响/);
	change('promote', { ...request, confirmTaboo: true });
	assert.equal(read().taboos.length, 1);
	const manual = read().rows.find(r => r.item.name === '摸鱼');
	assert.equal(manual.item.meaning, '保留这条');
	assert.equal(manual.banned, true);
});

test('a disabled manual taboo list shadows a learned component without expanding the evidence', t => {
	const { read, learn, save } = packs(t);
	save({ kind: 'taboo', name: 'Ａ / B', meaning: '保留但停用', enabled: false });
	const evidence = '以后不要再说「A」';
	assert.match(learn({ intent: 'ban', name: 'A', meaning: '主人要求', evidence }, evidence), /建议/);
	const learned = read().rows.find(r => r.file === LEARNED);
	assert.equal(learned.item.pattern, 'A');
	assert.equal(learned.shadowedBy, read().rows.find(r => r.source === 'manual').id);
	assert.deepEqual(read().taboos, []);
});

test('an old learned taboo list is shadowed on load without rewriting it or broadening later bans', t => {
	const { dir, read, save, learn } = packs(t);
	const old = JSON.stringify({ taboos: [{ pattern: '休息/摸鱼', reason: '旧禁词' }] });
	writeFileSync(join(dir, LEARNED), old);
	save({ name: '摸鱼', meaning: '手动保留' });
	assert.deepEqual(names(matchQuirks(read(), '摸鱼')), ['摸鱼']);
	assert.equal(readFileSync(join(dir, LEARNED), 'utf8'), old);
	save({ kind: 'taboo', name: '组合标签', pattern: '甲/乙', meaning: '手动规则', enabled: false });
	const evidence = '以后不要再说「甲/乙」';
	learn({ intent: 'ban', name: '甲/乙', meaning: '主人要求', evidence }, evidence);
	assert.deepEqual(read().rows.filter(r => r.file === LEARNED).map(r => r.item.pattern), ['休息/摸鱼', '甲/乙']);
	assert.deepEqual(read().taboos, []);
});

test('ignored pack directories and links allow revisioned edits and semantic recall', async t => {
	const { dir, read, save, change, mount, index, query, render } = vectors(t);
	save(laughing);
	mkdirSync(join(dir, 'folder.json'));
	symlinkSync('memes.json', join(dir, 'link.json'));
	const state = read();
	assert.deepEqual(listQuirks(state).unreadable, ['folder.json', 'link.json']);
	assert.equal(read().revision, state.revision);
	assert.throws(() => change('toggle', { file: 'link.json', enabled: false }), /无法读取/);
	save({ ...action(state, state.rows[0]), meaning: '笑得停不下来' });
	assert.notEqual(read().revision, state.revision);
	mount();
	await index.sync();
	assert.match(render(index.rank(query())), /破绷/);
	rmSync(join(dir, 'link.json'));
	writeFileSync(join(dir, 'link.json'), JSON.stringify({ items: [{ name: '普通文件', meaning: '可读' }] }));
	assert.deepEqual(listQuirks(read()).unreadable, ['folder.json']);
	assert.deepEqual(names(matchQuirks(read(), '普通文件')), ['普通文件']);
});

test('deleting a manual entry while the learned pack is off still requires a choice about its shadow', t => {
	const { read, learn, save, change } = packs(t);
	learn(laughing);
	save({ ...laughing, meaning: '手动版本' });
	change('toggle', { file: LEARNED, enabled: false });
	const state = read();
	const target = action(state, state.rows.find(r => r.source === 'manual'));
	assert.throws(() => change('delete', target), { status: 409 });
	change('delete', { ...target, disableLearned: true });
	change('toggle', { file: LEARNED, enabled: true });
	assert.equal(read().rows[0].item.enabled, false);
	assert.deepEqual(read().entries, []);

	change('enable', { ...action(read(), read().rows[0]), enabled: true });
	save({ ...laughing, meaning: '手动版本' });
	change('toggle', { file: LEARNED, enabled: false });
	change('delete', { name: '破绷', disableLearned: false });
	assert.deepEqual(read().entries, []);
	change('toggle', { file: LEARNED, enabled: true });
	assert.deepEqual(names(read().entries), ['破绷']);
});

test('learning adds triggers to the literal name, while a panel edit replaces the trigger list', t => {
	const { read, learn, save } = packs(t);
	const hits = text => names(matchQuirks(read(), text));
	learn(laughing);
	assert.deepEqual(hits('破绷'), ['破绷']);
	const extra = { intent: 'correction', name: '破绷', triggers: ['没绷住'] };
	learn(extra);
	assert.deepEqual(hits('破绷'), ['破绷']);
	assert.deepEqual(hits('没绷住'), ['破绷']);
	const updated = read();
	assert.match(learn(extra), /无需重复/);
	assert.equal(read().revision, updated.revision);
	save({ ...action(updated, updated.rows[0]), triggers: ['/wow/i'] });
	learn({ ...extra, triggers: ['憋笑'] });
	assert.deepEqual(hits('破绷'), []);
	assert.deepEqual(hits('没绷住'), []);
	assert.deepEqual(hits('WOW'), ['破绷']);
	assert.deepEqual(hits('憋笑'), ['破绷']);
	save({ ...action(read(), read().rows[0]), triggers: [] });
	assert.deepEqual(hits('破绷'), ['破绷']);
	assert.deepEqual(hits('憋笑'), []);
});

test('a supplemental trigger cannot turn a slash-delimited default name into a pattern', t => {
	const { read, learn, change, save } = packs(t);
	for (const [name, trigger] of [['/a/b', '路径'], ['/ha/i', '笑声'], ['/h.+/i', '带符号的名称']]) {
		learn({ ...laughing, name });
		learn({ intent: 'correction', name, triggers: [trigger, name] });
		const row = read().rows.find(r => r.item.name === name);
		change('promote', action(read(), row));
		assert.deepEqual(names(matchQuirks(read(), name)), [name]);
		assert.deepEqual(names(matchQuirks(read(), trigger)), [name]);
		const manual = read().rows.find(r => r.item.name === name);
		const renamed = '手动' + trigger;
		save({ ...action(read(), manual), name: renamed, triggers: manual.item.triggers });
		assert.deepEqual(names(matchQuirks(read(), name)), [renamed]);
	}
	assert.deepEqual(matchQuirks(read(), 'HA'), []);
});

test('scene preferences must provide a non-blank trigger after validation', t => {
	const { read, learn } = packs(t);
	assert.throws(() => learn({ intent: 'preference', name: '正事', meaning: '少玩梗', triggers: ['  '] }), /触发词/);
	assert.deepEqual(read().rows, []);
});

test('learning supplements existing fields, distinguishes a correction or preference from an explicit global ban', t => {
	const { read, learn, save } = packs(t);
	learn({ ...laughing, triggers: ['憋笑'], avoid: '安慰时不用', cooldownTurns: 5 });
	learn({ name: '破防', meaning: '防线失守', scenes: ['感动或难过'] });
	const correction = { intent: 'correction', name: '破绷', scenes: ['讲完自己笑出声'], howToPlay: '可接「没绷住」' };
	learn(correction);
	const previous = read().revision;
	assert.match(learn(correction), /无需重复/);
	assert.equal(previous, read().revision);
	const item = read().entries.find(x => x.name === '破绷');
	assert.deepEqual(item.scenes, [...laughing.scenes, correction.scenes[0]]);
	assert.equal(item.meaning, laughing.meaning);
	assert.equal(item.avoid, '安慰时不用');
	assert.equal(item.cooldownTurns, 5);
	assert.deepEqual(names(matchQuirks(read(), '破防')), ['破防']);
	const ban = { kind: 'taboo', intent: 'ban', name: '破防', meaning: '主人要求' };
	for (const evidence of ['这次应该说破绷，不是破防', '以后安慰的时候不要说破防', '以后不要用破防形容笑场', '以后不要再说破防？']) {
		assert.throws(() => learn({ ...ban, evidence }, evidence), /全局/);
	}
	const evidence = '以后任何时候都不要再说「破防」';
	assert.throws(() => learn({ ...ban, evidence }, '他说“' + evidence + '”'), /全局/);
	assert.throws(() => learn({ ...ban, evidence }, ''), /全局/);
	assert.equal(read().taboos.length, 0);
	assert.throws(() => learn({ intent: 'preference', name: '安慰', meaning: '少玩梗' }), /触发词/);
	assert.throws(() => save({ kind: 'preference', name: '安慰', meaning: '少玩梗', suppressMemes: 'yes' }), /跳过/);
	learn({ intent: 'preference', name: '安慰', meaning: '少玩梗', triggers: ['难受'], suppressMemes: true });
	assert.deepEqual(names(matchQuirks(read(), sad + '，憋笑', {}, [score('破绷', .97)])), ['安慰']);
	learn({ ...ban, evidence }, evidence + '。');
	assert.match(renderStaticTaboos(read()), /破防/);
	assert.deepEqual(matchQuirks(read(), '破防', {}, [score('破防', .95)]), []);
	save({ name: '手工梗', meaning: '主人保留' });
	const manualBan = '以后不要再说手工梗';
	assert.match(learn({ ...ban, name: '手工梗', evidence: manualBan }, manualBan), /建议/);
	assert.deepEqual(names(matchQuirks(read(), '手工梗')), ['手工梗']);
});

test('at most one optional semantic hint with confidence and margin, cooldown follows actual reply', t => {
	const { read, learn, save } = packs(t);
	learn({ ...laughing, triggers: ['憋笑'], aliases: ['破绷了'], howToPlay: '可以说「没绷住」', cooldownTurns: 2 });
	save({ name: '反转', meaning: '剧情反转' });
	const result = (...scores) => matchQuirks(read(), story, {}, scores);
	const match = score('破绷', .82);
	assert.deepEqual(result(score('破绷', .61)), []);
	assert.deepEqual(result(match, score('反转', .8)), []);
	const good = result(match, score('反转', .68));
	assert.deepEqual(names(good), ['破绷']);
	assert.equal(good[0].semantic, true);
	assert.match(renderDynamicHints(good), /可以完全不用/);
	assert.deepEqual(names(matchQuirks(read(), '反转', {}, [score('反转', .9), match])), ['反转', '破绷']);
	assert.deepEqual(names(matchQuirks(read(), '憋笑', {}, [match])), ['破绷']);
	assert.equal(recordAssistantUsage(read(), '你也在憋笑？', 1, new Map(), good).size, 0);
	assert.equal(recordAssistantUsage(read(), '没绷住', 1).size, 0);
	for (const text of ['破绷了', '没绷住']) {
		const lastUsed = recordAssistantUsage(read(), text, 1, new Map(), good);
		assert.deepEqual(matchQuirks(read(), story, { turn: 2, lastUsed }, [match]), []);
		assert.deepEqual(matchQuirks(read(), '憋笑', { turn: 3, lastUsed }), []);
		assert.deepEqual(names(matchQuirks(read(), story, { turn: 4, lastUsed }, [match])), ['破绷']);
	}
});

function vectors(t) {
	const data = packs(t);
	const previous = process.env.DSH_HOME;
	process.env.DSH_HOME = join(data.dir, 'synthetic-home');
	const db = openDatabase();
	const clock = { now: () => 1_760_000_000_000 };
	const cfg = { enabled: true, baseURL: 'http://127.0.0.1:11434/v1', apiKey: 'offline', model: 'bge-m3' };
	const retrieval = { topK: 5, rerank: { enabled: false } };
	const meta = writeVecMeta(db, { dim: 3, model_id: cfg.model }, clock.now());
	const indexBatches = [];
	const queryBatches = [];
	// Deterministic synthetic vectors, with no network/real utterances.
	const vector = text => text.includes('笑') ? [1, 0, 0] : text === sad ? [0, 1, 0] : [0, 0, 1];
	const embedder = {
		async embedDetailed(texts) {
			indexBatches.push(texts);
			return { ok: true, vectors: texts.map(vector) };
		},
		async embed(texts) {
			queryBatches.push(texts);
			return { vectors: texts.map(vector) };
		}
	};
	const shared = { db, clock, embedder, retrievalCfg: () => retrieval, embeddingCfg: () => cfg };
	const index = createQuirkIndex(shared);
	const mount = () => index.mount(data.dir, (arg, state, scores) => renderDynamicHints(matchQuirks(state, arg.text, {}, scores)));
	const recall = (input = {}, rerank) => prepareCombinedAutomaticRecall({
		db, clock, embedder, embeddingCfg: cfg, config: retrieval, characterId: 'feiyu',
		ownerId: 'user:master', ownerRecall: true, excludePrivate: false, query: story,
		media: { ownerAuthorized: true, ownerId: 'user:master', allowSelf: true },
		rankQuirks: index.rank, ...input
	}, rerank);
	const query = () => ({ meta: readVecMeta(db), qf32: Float32Array.of(1, 0, 0) });
	const render = (candidate, text = story, signal) => index.context({ text, signal }, candidate).hints;
	const cached = () => db.prepare("SELECT COUNT(*) AS n FROM kv WHERE key GLOB 'quirk.vec.*'").get().n;
	t.after(() => {
		index.close();
		db.close();
		if (previous === undefined) delete process.env.DSH_HOME;
		else process.env.DSH_HOME = previous;
	});
	return { ...data, ...shared, index, mount, meta, cfg, retrieval, queryBatches, indexBatches, recall, render, query, cached };
}

test('shared query still works with empty memory and media pools, no extra embeddings or reranking', async t => {
	const { learn, index, mount, recall, indexBatches, queryBatches, render, embedder, query } = vectors(t);
	learn(laughing);
	mount();
	await index.sync();
	assert.deepEqual(indexBatches, [[laughing.meaning + '\n' + laughing.scenes.join('\n')]]);
	const baseline = await recall({ rankQuirks: undefined });
	assert.deepEqual(baseline, { memories: [], media: [] });
	const result = await recall({ config: { topK: 4, rerank: { enabled: true } } }, () => assert.fail('unneeded rerank'));
	assert.deepEqual(queryBatches, [[story], [story]]);
	assert.equal(indexBatches.length, 1);
	assert.deepEqual(result.memories, []);
	assert.deepEqual(result.media, []);
	assert.match(render(result.quirks), /破绷/);
	assert.equal(render(result.quirks, story, AbortSignal.abort()), '');
	assert.equal(render((await recall({ query: sad })).quirks, sad), '');
	const queries = queryBatches.length;
	assert.match(render((await recall({ takeEmbedding: () => ({ vectors: [[1, 0, 0]] }) })).quirks), /破绷/);
	assert.equal((await recall({ config: { topK: 0 } })).quirks, undefined);
	assert.equal(queryBatches.length, queries);
	assert.equal((await recall({ ownerId: 'user:other', ownerRecall: false, media: null })).quirks, undefined);
	assert.equal((await recall({ excludePrivate: true })).quirks, undefined);
	assert.match(render((await recall({ config: { topK: 5, ownerTopK: 0 } })).quirks), /破绷/);
	assert.equal(index.rank({ ...query(), qf32: Float32Array.of(1, 0) }), undefined);
	embedder.embed = async () => { throw new Error('timeout'); };
	assert.deepEqual(await recall(), { memories: [], media: [] });
	assert.equal(render(undefined), '');
	assert.match(render(undefined, '破绷'), /破绷/);
	assert.equal(indexBatches.length, 1);
});

test('missing settings and incompatible models use keywords. Configured BGE-M3 reuses the memory client regardless of endpoint', async t => {
	const { cfg, db, learn, index, mount, indexBatches, query, render, retrieval } = vectors(t);
	learn(laughing);
	cfg.enabled = false;
	mount();
	await index.sync();
	cfg.enabled = true;
	cfg.apiKey = '';
	await index.sync();
	cfg.apiKey = 'offline';
	cfg.baseURL = '';
	await index.sync();
	cfg.baseURL = 'https://configured-memory.invalid/v1';
	cfg.model = 'other-model';
	writeVecMeta(db, { model_id: cfg.model }, Date.now());
	await index.sync();
	assert.equal(indexBatches.length, 0);
	assert.equal(index.rank(query()), undefined);
	assert.match(render(undefined, '破绷'), /破绷/);
	cfg.model = 'BAAI/bge-m3';
	writeVecMeta(db, { model_id: cfg.model }, Date.now());
	retrieval.topK = 0;
	await index.sync();
	assert.equal(indexBatches.length, 0);
	retrieval.topK = 4;
	await index.sync();
	assert.equal(indexBatches.length, 1);
	assert.match(render(index.rank(query())), /破绷/);
});

test('incremental updates retain unchanged vectors, invalidate stale approvals, reload direct edits and survive restart', async t => {
	const { dir, db, read, save, learn, change, index, mount, indexBatches, render, query, cfg, cached } = vectors(t);
	learn(laughing);
	save({ name: '晚安', meaning: '道别' });
	mount();
	await index.sync();
	assert.equal(cached(), 2);
	assert.equal(indexBatches.length, 1);
	const initial = index.rank(query());
	assert.match(render(initial), /破绷/);
	change('enable', { file: LEARNED, name: '破绷', enabled: false });
	assert.equal(render(initial, '破绷'), '');
	assert.equal(index.rank(query()), undefined);
	change('enable', { file: LEARNED, name: '破绷', enabled: true });
	await index.sync();
	assert.equal(render(initial), ''); // changed revision
	assert.match(render(index.rank(query())), /破绷/);
	learn({ intent: 'correction', name: '破绷', cooldownTurns: 8, avoid: '别重复', triggers: ['没绷住'] });
	await index.sync();
	assert.match(render(undefined, '破绷'), /破绷/);
	assert.match(render(undefined, '没绷住'), /破绷/);
	assert.equal(indexBatches.length, 1);
	change('promote', { file: LEARNED, name: '破绷' });
	await index.sync();
	assert.equal(indexBatches.length, 1);
	const prior = index.rank(query());
	save({ name: '破绷', scenes: ['笑场'] });
	assert.equal(render(prior), '');
	assert.match(render(prior, '破绷'), /笑场/);
	await index.sync();
	assert.deepEqual(indexBatches.at(-1), [laughing.meaning + '\n笑场']);
	assert.equal(indexBatches.length, 2);
	index.close();
	mount();
	await index.sync();
	assert.equal(indexBatches.length, 2);
	const old = query();
	const before = index.rank(old);
	writeVecMeta(db, { generation_id: 2 }, Date.now());
	assert.equal(render(before), '');
	await index.sync();
	assert.equal(indexBatches.length, 3);
	assert.equal(index.rank(old), undefined);
	assert.match(render(index.rank(query())), /破绷/);
	cfg.model = 'incompatible';
	await index.sync();
	assert.equal(index.rank(query()), undefined);
	assert.match(render(undefined, '破绷'), /破绷/);
	cfg.model = 'bge-m3';
	await index.sync();
	const path = join(dir, 'memes.json');
	const pack = JSON.parse(readFileSync(path));
	pack.items = pack.items.filter(item => item.name !== '破绷');
	const stale = index.rank(query());
	writeFileSync(path, JSON.stringify(pack));
	assert.equal(render(stale), '');
	await index.sync();
	assert.equal(cached(), 1);
	assert.equal(read().entries.length, 1);
	index.close();
	mount();
	await index.sync();
	assert.equal(index.rank(query()), undefined);
	assert.equal(indexBatches.length, 3);
});

test('late background results cannot revive deletions, retry failures only off the query path', async t => {
	const { learn, index, mount, embedder, change, query, render, cached } = vectors(t);
	learn(laughing);
	const wait = Promise.withResolvers();
	const started = Promise.withResolvers();
	embedder.embedDetailed = () => { started.resolve(); return wait.promise; };
	mount();
	await started.promise;
	assert.match(render(undefined, '破绷'), /破绷/);
	change('delete', { file: LEARNED, name: '破绷' });
	const completed = index.sync();
	wait.resolve({ ok: true, vectors: [[1, 0, 0]] });
	await completed;
	assert.equal(index.rank(query()), undefined);
	assert.equal(cached(), 0);
	let tries = 0;
	embedder.embedDetailed = async () => { tries++; return { ok: false, error: 'TIMEOUT' }; };
	learn(laughing);
	await index.sync();
	for (let i = 0; i < 3; i++) {
		assert.match(render(index.rank(query()), '破绷'), /破绷/);
		await index.sync();
	}
	assert.equal(tries, 1);
	assert.equal(index.status('meme:破绷'), 'unavailable');
	embedder.embedDetailed = async () => ({ ok: true, vectors: [[1, 0, 0]] });
	await index.sync(true);
	assert.equal(index.status('meme:破绷'), 'ready');
	assert.match(render(index.rank(query())), /破绷/);
});

test('a partial embedding batch keeps valid rows, retries only gaps and discards scores when reconciliation fails', async t => {
	const { embedder, index, mount, query, save, render, cached, cfg } = vectors(t);
	save(laughing);
	save({ name: '鼓掌', meaning: '赞同和肯定' });
	const batches = [];
	embedder.embedDetailed = async texts => {
		batches.push(texts);
		return { ok: true, vectors: texts.map(text => text.includes('笑') ? [1, 0, 0] :
			batches.length === 1 ? [0, 0, 0] : [0, 1, 0]) };
	};
	mount();
	await index.sync();
	assert.equal(cached(), 1);
	assert.equal(index.status('meme:鼓掌'), 'unavailable');
	assert.match(render(index.rank(query())), /破绷/);
	assert.equal(batches.length, 1);
	await index.sync(true);
	assert.deepEqual(batches[1], ['赞同和肯定']);
	assert.equal(cached(), 2);
	const current = index.rank(query());
	const saved = Object.getOwnPropertyDescriptor(cfg, 'enabled');
	Object.defineProperty(cfg, 'enabled', { get() { throw Error('no fresh model'); } });
	assert.equal(render(current), '');
	assert.match(render(current, '鼓掌'), /鼓掌/);
	Object.defineProperty(cfg, 'enabled', saved);
	await index.sync();
	assert.match(render(index.rank(query())), /破绷/);
	assert.equal(batches.length, 2);
});

test('a semantic hint is only published with the current approved speaker and input', async t => {
	const v = vectors(t);
	v.learn(laughing);
	v.mount();
	await v.index.sync();
	for (const state of ['ok', 'cancel', 'replaced', 'edited', 'query', 'new-speaker']) {
		const controller = new AbortController();
		const sp = { ownerId: 'user:master', query: story, searchQuery: story };
		const session = { channel: 'dsh', speakers: [sp] };
		const audience = { human: true, web: true };
		const current = { session };
		let claim = current;
		const turns = {
			audienceFor: () => audience, verifiedOwnerChannel: () => 'private:1',
			verifiedWebSession: () => session, sessionFor: () => session, recallFor: () => claim
		};
		const waitForRecall = createTurnRecall({
			...v, turns, getConfig: () => ({}),
			gateway: { quirks: v.index, replies: { trace: () => null }, chatForSession: () => null }
		});
		const promise = waitForRecall({ agent: { id: 's' }, signal: controller.signal });
		assert.equal(current.quirks, undefined);
		if (state === 'cancel') controller.abort();
		if (state === 'replaced') claim = { session };
		if (state === 'edited') sp.query = sad;
		if (state === 'query') sp.searchQuery = sad;
		if (state === 'new-speaker') session.speakers = [{ ...sp }];
		await promise;
		if (state === 'ok') assert.match(v.render(current.quirks), /破绷/);
		else assert.equal(current.quirks, undefined, state);
	}
});

test('save_quirk checks turn authority, current direct evidence and admission. It keeps a stable owner declaration', async t => {
	const v = vectors(t);
	const agent = { id: 'owner', session: { id: 'owner' } };
	const signal = new AbortController().signal;
	const exec = { agent, signal };
	let permitted = false;
	const gateway = {
		quirks: v.index, chatForSession: id => ({ channel_id: id, status: 'active' }), isMasterChannel: id => id === 'owner',
		registerOwnerTool(spec) {
			assert.equal(spec.definition, tool);
			assert.deepEqual(spec.capabilities, ['interactive']);
		},
		isOwnerToolAuthorized: (_exec, name) => name === 'save_quirk' && permitted
	};
	const hooks = {};
	let tool, source;
	apply({
		get: id => id === 'agents' ? { get: () => agent } : gateway,
		effect: run => run(),
		on: (name, hook) => { hooks[name] = hook; },
		tools: { include(value) { source = value; [tool] = source.getAll(); } },
		systemPrompt: { section() {} }
	}, { dir: v.dir });
	assert.equal(tool.name, 'save_quirk');
	assert.deepEqual(source.getAll(agent), [tool]); // restricted owner ingress still shares the prefix
	assert.equal(source.get(tool.name, agent), tool);
	assert.deepEqual(source.getAll({ id: 'other' }), []);
	assert.equal(source.get(tool.name, { id: 'other' }), undefined);
	assert.match(await tool.execute(laughing, exec), /仅已验证/);
	permitted = true;
	assert.match(await tool.execute(laughing, { agent, signal: AbortSignal.abort() }), /仅已验证/);
	assert.equal(v.read().entries.length, 0);
	v.save({ name: '反转', meaning: '情节突然变化' });
	assert.match(await tool.execute(laughing, exec), /已记下/);
	await v.index.sync();
	const hint = v.index.rank(v.query());
	const start = turn => hooks['session/event'](agent.session, { type: 'turn/start', data: { turn } });
	const msg = (content, source) => ({ role: 'user', content, source });
	const admit = (message, accepted = message) =>
		hooks['agent/pre-step']({ agent, messages: [message] }, () => ({ kind: 'enter', messages: [accepted] }));
	start(1);
	hooks['agent/inbox/claimed']({ agent, message: msg(story) });
	hint.scores.push(score('反转', .81));
	assert.match(v.index.context(exec, hint).hints, /破绷/);
	hooks['session/event'](agent.session, { type: 'assistant/message', data: { turn: 1, message: { content: '破绷了！' } } });
	v.index.delivered(agent.session.id, '破绷了！', 1);
	assert.equal(v.index.context(exec, hint).hints, ''); // no second suggestion in this turn
	start(2);
	await admit(msg(story), msg(sad));
	assert.equal(v.index.context(exec, hint).hints, '');
	start(3);
	const evidence = '以后不要再说「测试词」';
	const args = { kind: 'taboo', intent: 'ban', name: '测试词', meaning: '主人明确禁用', evidence };
	await admit(msg(evidence, { kind: 'fish-soul/qq', qqDocumentSummary: evidence, qqDirectText: '看看这份文档' }));
	assert.match(await tool.execute(args, exec), /只有主人/);
	await admit(msg(evidence));
	hooks['session/event'](agent.session, { type: 'turn/end', data: { turn: 3 } });
	assert.match(await tool.execute(args, exec), /只有主人/);
	start(4);
	await admit(msg(evidence));
	assert.match(await tool.execute(args, exec), /已记下/);
	assert.deepEqual(v.read().taboos.map(t => t.pattern), ['测试词']);
});

test('词包仅按已确认正文冷却，作废、工具和未确认的本地答复都不算', async t => {
	const v = vectors(t);
	v.learn({ ...laughing, triggers: ['憋笑'], howToPlay: '可以说「没绷住」', cooldownTurns: 2 });
	const agent = { session: { id: 'owner' } };
	const hooks = {};
	let reply;
	const gateway = {
		quirks: v.index,
		chatForSession: () => ({ channel_id: 'owner' }),
		replies: { get: () => reply },
		registerOwnerTool() {}
	};
	apply({
		get: id => id === 'agents' ? { get: () => agent } : gateway,
		effect: run => run(),
		on: (name, hook) => { hooks[name] = hook; },
		tools: { include() {} }, systemPrompt: { section() {} }
	}, { dir: v.dir });
	await v.index.sync();
	const event = (type, turn, data) => hooks['session/event'](agent.session, { type, data: { turn, ...data } });
	const hint = () => v.index.context({ agent }, v.index.rank(v.query())).hints;
	for (const [i, draft] of [
		{ interrupted: true }, { tools: true }, { desktopPet: true }, { fromUs: false }
	].entries()) {
		reply = draft;
		event('turn/start', i + 1);
		assert.match(hint(), /破绷/);
		event('assistant/message', i + 1, { interrupted: draft.interrupted,
			message: { content: [{ type: 'text', text: '破绷' }, ...(draft.tools ? [{ type: 'tool-call' }] : [])] } });
		event('turn/end', i + 1);
	}
	event('turn/start', 5);
	assert.match(hint(), /破绷/);
	reply = { fromUs: true };
	event('assistant/message', 5, { message: { content: '没绷住' } });
	event('turn/end', 5);
	event('turn/start', 6);
	const previous = reply;
	reply = {};
	// An unrelated outbox retry has no hints. A late confirmation uses the
	// original suggestion, even if another turn has started in this session.
	assert.match(hint(), /破绷/);
	event('assistant/message', 6, { message: { content: '无关正文' } });
	v.index.delivered('owner', '没绷住');
	assert.match(hint(), /破绷/);
	v.index.delivered('owner', '没绷住', previous);
	assert.equal(hint(), '');
	event('turn/start', 8);
	assert.equal(hint(), '');
	event('turn/start', 9);
	assert.match(hint(), /破绷/);
	event('assistant/message', 9, { message: { content: '没绷住' } });
	event('turn/end', 9);
	v.index.delivered('owner', '没绷住', 9);
	event('turn/start', 10);
	assert.equal(hint(), '');
});
