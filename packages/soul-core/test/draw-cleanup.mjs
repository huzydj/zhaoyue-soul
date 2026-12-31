import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import { importDshPackage } from '../lib/hostdeps.mjs';
import { mountDshHost, mockTools } from './dsh-host.mjs';
import { SOURCE_PROACTIVE } from '../lib/gateway-constants.js';
import { ChatArchive } from '../lib/chat-archive.js';
import { ChatJournal } from '../lib/chat-journal.js';
import { drawReturns } from '../lib/draw-return-log.js';
import { drawReplyList, drawReplyRoute, eraseDraw } from '../lib/draw-erasure.js';
import { imageDecoder, resolvePaths } from '../../../addons/character-draw/draw-engine.mjs';
import { recordAlbumEvent } from '../../../addons/character-draw/album-store.mjs';
import { createDrawPanel } from '../../../addons/character-draw/panel.mjs';

const current = () => true;
const channel = 'private:100';
const sessionId = 'synthetic-draw';
const request = 'draw-abcdef123456';
const message = (id, content) => ({ id, role: 'user', content,
	source: { kind: SOURCE_PROACTIVE, origin: 'character-draw', drawRequestId: id, channelId: channel, chatBindingId: 1 } });
const text = value => ({ type: 'text', text: value });

test('only standalone draw replies are deletable, including host hints but excluding mixed turns', () => {
	const events = [
		{ type: 'turn/start', data: { turn: 3 } },
		{ type: 'user/message', data: message(request, [text('fixture')]) },
		...['runtime-context', 'model-selection'].map(kind => ({ type: 'user/message', data: { source: { kind } } })),
		{ type: 'turn/end', data: { turn: 3 } },
	].map((e, seq) => ({ ...e, seq, time: seq }));
	assert.equal(drawReturns(sessionId, events).length, 1);
	assert.equal(drawReturns(sessionId, events, 1).length, 0);
	assert.equal(drawReturns(sessionId, events.slice(0, -1)).length, 0);
	for (const extra of [{ type: 'user/message', data: { source: { kind: 'qq' } } }, { type: 'tool/result' }])
		assert.equal(drawReturns(sessionId, events.with(2, extra)).length, 0);
	events[1].data.source.channelId = 'group:100';
	assert.equal(drawReturns(sessionId, events).length, 0);
});

test('real DSH writer, live projection, QQ journals, shared attachment and cold restart', async t => {
	const home = mkdtempSync(join(tmpdir(), 'draw-erase-'));
	const old = process.env.DSH_HOME;
	process.env.DSH_HOME = home;
	const [{ Context }, { LlmAdapter, createUserMessage }, { LocalAttachmentStore }] =
		await Promise.all(['cordis', 'dsh-llm', 'dsh-attachment-local'].map(n => importDshPackage(n)));
	const ctx = new Context();
	const db = new DatabaseSync(':memory:');
	const chatArchive = new ChatArchive({ getConfig: () => ({ chatArchive: { enabled: true } }) });
	t.after(async () => {
		await ctx.fiber.dispose();
		chatArchive.db?.close();
		db.close();
		if (old === undefined) delete process.env.DSH_HOME;
		else process.env.DSH_HOME = old;
		rmSync(home, { recursive: true, force: true });
	});
	await mockTools(ctx, () => {});
	await mountDshHost(ctx);
	await ctx.plugin(await importDshPackage('dsh-session-persistence-jsonl'), { root: join(home, 'sessions') });
	await ctx.plugin(LocalAttachmentStore, { dshHome: home });
	await ctx.plugin((await importDshPackage('dsh-session-search-sqlite')).default, { indexPath: ':memory:' });
	const search = async query => (await ctx.sessionSearch.searchSession({ sessionId, query })).items.length;
	let reply = 'test caption';
	class Adapter extends LlmAdapter {
		async resolveModel(provider, model) { return { provider, id: model, name: model, context: { contextWindow: 128000 } }; }
		async *stream() {
			yield { type: 'block-start', index: 0, blockType: 'text' };
			yield { type: 'text-delta', index: 0, text: reply };
			yield { type: 'block-end', index: 0, block: text(reply) };
			yield { type: 'finish', reason: { kind: 'stop' } };
		}
	}
	ctx.llm.registerAdapter(['api'], new Adapter());
	const agentOptions = { provider: 'api', model: 'ordinary' };
	const handle = await ctx.agents.create({ sessionId, agentOptions });
	const { agent } = handle;
	const { session } = agent;
	const journal = new ChatJournal({ db, onAdd: (key, line) => chatArchive.add(key, line) });
	const gateway = { ctx, db, ownerAnchorSession: () => ({ id: 1, session_id: sessionId, status: 'active' }) };
	const deps = { gateway, journal, chatArchive };
	const paths = resolvePaths({ dshHome: home });
	mkdirSync(paths.generatedDir, { recursive: true });
	const file = join(paths.generatedDir, 'demo-chat-20250513-132546-bcde.png');
	const bytes = await imageDecoder()({ create: { width: 720, height: 540, channels: 3, background: 'cyan' } }).png().toBuffer();
	writeFileSync(file, bytes);
	const relPath = relative(paths.workspace, file).replaceAll('\\', '/');
	const sha256 = createHash('sha256').update(bytes).digest('hex');
	const delivered = 'test caption!';
	assert.ok(recordAlbumEvent(paths, { relPath, sha256, caption: delivered }));
	const part = async (color, name) => {
		const data = await imageDecoder()(bytes).tint(color).webp({ quality: 88 }).toBuffer();
		const attachment = await ctx.attachments.saveImage({ data, name, mediaType: 'image/webp' });
		return { type: 'image', attachment };
	};
	const unique = { type: 'image', attachment: await ctx.attachments.saveImage({
		data: await imageDecoder()(bytes).webp({ quality: 88 }).toBuffer(), name: 'preview-1.webp', mediaType: 'image/webp'
	}) };
	const shared = await part('red', 'preview-2.webp');
	const sibling = await ctx.agents.create({ sessionId: 'a-second-log', agentOptions });
	sibling.agent.followup(createUserMessage({ source: { kind: 'ordinary' }, content: [text('sibling'), shared] }));
	await sibling.agent.whenIdle();
	await sibling.dispose();
	agent.followup(message(request, [text('private preview marker'), unique, shared]));
	await agent.whenIdle();
	await ctx.sessionPersistence.flush();
	const object = block => {
		const hash = block.attachment.attachmentId.slice(7);
		return join(ctx.attachments.root, 'objects', hash.slice(0, 2), hash);
	};
	assert.ok(existsSync(object(unique)));
	journal.add(channel, { text: delivered, self: true });
	journal.add(channel, { text: delivered, self: false });
	const list = () => drawReplyList(deps, current);
	const [first] = await list();
	assert.equal(first.caption, reply);
	assert.equal(first.count, 2);
	assert.ok(await search('test caption'));
	await assert.rejects(eraseDraw(deps, () => false, { id: first.id }), /变化/);
	const draw = createDrawPanel(paths, {});
	const ask = async (path, body) => {
		const url = new URL('/album/' + path, 'http://localhost');
		const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []);
		req.headers = {};
		let answer;
		await draw({ method: body ? 'POST' : 'GET', path: url.pathname, url, req,
			eraseDraw: photo => eraseDraw(deps, current, { photo }), res: { setHeader() {} },
			send: (status, obj) => { answer = { ...obj, status }; return true; }, sameOrigin: current, current });
		return answer;
	};
	const { id } = (await ask('list')).items[0];
	const { revision } = await ask('photo?id=' + id);
	const erase = () => ask('delete', { id, revision, scope: 'all', confirm: true });
	db.exec('CREATE TABLE outbox (id INTEGER PRIMARY KEY,channel_id TEXT,meta_json TEXT,status TEXT)');
	db.prepare('INSERT INTO outbox VALUES(?,?,?,?)').run(1, channel, JSON.stringify({ drawRequestId: request, sessionId }), 'queued');
	assert.equal((await erase()).status, 409);
	assert.equal((await list()).length, 1);
	assert.ok(existsSync(file));
	db.exec("UPDATE outbox SET status='sent'");
	const receipt = await erase();
	assert.deepEqual(receipt, { ok: true, status: 200, linked: true, messages: 1, previews: 1, retained: 1 });
	assert.equal(journal.recentEntries(channel).length, 1);
	assert.equal(journal.recentEntries(channel)[0].self, false);
	assert.equal(chatArchive.list(channel).items.length, 1);
	assert.equal(db.prepare('SELECT count(*) AS n FROM outbox').get().n, 0);
	assert.ok(!existsSync(file) && !existsSync(object(unique)) && existsSync(object(shared)));
	assert.equal((await list()).length, 0);
	const check = log => assert.doesNotMatch(JSON.stringify(log), /private preview marker|test caption/);
	check(session.deriveMessages());
	check(session.snapshotEvents());
	assert.equal(await search('test caption'), 0);
	await assert.rejects(eraseDraw(deps, current, { id: first.id }), /变化/);
	reply = 'following message';
	agent.followup(createUserMessage({ source: { kind: 'ordinary' }, content: [text('keep me')] }));
	await agent.whenIdle();
	reply = 'second caption';
	const retry = 'draw-9876543210ab-retry';
	agent.followup(message(retry, [text('accepted on retry')]));
	await agent.whenIdle();
	journal.add(channel, { text: 'edited for delivery', self: true, sourceId: retry });
	await handle.dispose();
	const [second] = await list();
	assert.equal(second.caption, reply);
	assert.ok(await search('second caption'));
	const remove = async confirm => {
		const req = Readable.from([Buffer.from(JSON.stringify({ id: second.id, confirm }))]);
		return drawReplyRoute({ path: '/album/replies/delete', method: 'POST', deps, req, send: (status, obj) => ({ status, ...obj }) }, current);
	};
	assert.equal((await remove(false)).status, 400);
	const done = await remove(true);
	assert.equal(done.messages, 1, JSON.stringify(done));
	assert.equal(await search('second caption'), 0);
	assert.ok(await search('following message'));
	assert.equal(journal.recentEntries(channel).length, 1);
	assert.equal(chatArchive.list(channel).items.length, 1);
	const resumed = await ctx.agents.resume({ resumeSessionId: sessionId, agentOptions });
	const history = resumed.agent.session.snapshotEvents();
	check(history);
	assert.doesNotMatch(JSON.stringify(history), /second caption|accepted on retry/);
	assert.match(JSON.stringify(history), /keep me/);
	assert.match(JSON.stringify(history), /following message/);
	await resumed.dispose();
})
