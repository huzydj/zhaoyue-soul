import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createAgyClient } from '../lib/agy-acp.js';

// A real subprocess exercises pipe framing, replies interleaved with requests,
// user cancellation and process teardown. It has no account or network access.
async function fakeAgent() {
	const { createInterface } = await import('node:readline');
	const write = object => process.stdout.write(JSON.stringify({ jsonrpc:'2.0', ...object }) + '\n');
	const id = 'isolated-session';
	const notify = (update, sessionId = id) => write({ method:'session/update', params:{ sessionId, update } });
	const say = (text, sessionId) => notify({ sessionUpdate:'agent_message_chunk', content:{ type:'text', text } }, sessionId);
	const configOptions = ['model','thought_level','mode'].map((key,i) => {
		const values = [['orchestrator','gemini-4-neon'],['low','medium','high','xhigh'],['default']][i];
		return { id:key, currentValue:values[0], options:values.map(value => ({ value })) };
	});
	let promptId, count = 0;
	for await (const line of createInterface({ input:process.stdin })) {
		const request = JSON.parse(line);
		const result = value => write({ id:request.id, result:value });
		const params = request.params;
		if (request.method === 'initialize') {
			if (process.env.FIXTURE === 'offline') process.exit(1);
			result({ protocolVersion:1, agentCapabilities:{ promptCapabilities:{ image:true } } });
		} else if (request.method === 'session/new') {
			if (params.cwd !== process.cwd() || !Array.isArray(params.mcpServers)) process.exit(2);
			result({ configOptions, sessionId:id });
		} else if (request.method === 'session/set_config_option') {
			if (process.env.FIXTURE !== 'ignored') configOptions.find(o => o.id === params.configId).currentValue = params.value;
			result({ configOptions });
		} else if (request.method === 'session/prompt') {
			promptId = request.id;
			const body = params.prompt.at(-1).text;
			if (body === 'wait') continue;
			if (body === 'permission') {
				write({ method:'session/request_permission', id:90, params:{ sessionId:id } });
				continue;
			}
			if (body === 'native') {
				notify({ sessionUpdate:'tool_call', kind:'execute', toolCallId:'native-command' });
				continue;
			}
			if (body === 'quota') {
				write({ id:request.id, error:{ code:-32603, message:'RESOURCE_EXHAUSTED' } });
				continue;
			}
			if (body === 'partial' || body === 'error') {
				if (body === 'partial') say('partial');
				write({ id:request.id, error:{ code:-32603, message:'private diagnostic' } });
				continue;
			}
			if (body === 'changed') {
				configOptions[0].currentValue = 'orchestrator';
				notify({ sessionUpdate:'config_option_update', configOptions });
			}
			if (['mcp','lazy','forged'].includes(body)) {
				say('progress');
				const tool = body === 'lazy' ? { rawInput:{ServerName:'fish-soul',ToolName:'recall'} } :
					{ title:body === 'forged' ? 'mcp_fish-soul_forget' : 'mcp_fish-soul_recall' };
				notify({ sessionUpdate:'tool_call', kind:'execute', toolCallId:'mcp', ...tool });
				notify({ sessionUpdate:'tool_call_update', toolCallId:'mcp', status:'completed' });
			}
			notify({ sessionUpdate:'agent_thought_chunk', content:{ type:'text', text:'private' } });
			say('unrelated', 'other-session');
			say('回答');
			say(JSON.stringify({ prompt:params.prompt, count:++count, values:configOptions.map(o => o.currentValue) }));
			result({ stopReason:'end_turn' });
		} else if (request.id === 90 && request.result?.outcome?.outcome === 'cancelled') {
			say('denied');
			write({ id:promptId, result:{ stopReason:'end_turn' } });
		} else process.exit(3);
	}
}

function fixture(t, options = {}) {
	const sessions = [], disconnected = [];
	const client = createAgyClient({
		timeoutMs:3000,
		onDisconnect:key => disconnected.push(key),
		launchProcess(info) {
			const child = spawn(process.execPath, ['--input-type=module','-e','(' + fakeAgent + ')()'], {
				detached:true, cwd:info.cwd, stdio:['pipe','pipe','inherit'], env:{ FIXTURE:options.mode ?? '' }
			});
			sessions.push({ ...info, child });
			return { child, cwd:info.cwd, verifyAgent() {
				if (options.mode === 'missing') throw new Error('private diagnostic');
			} };
		},
		...options
	});
	t.after(() => client.close());
	const chat = (text, extra = {}) => client.chat({
		key:'owner', persona:'合成测试角色', text, effort:'xhigh', validate:() => true, ...extra
	});
	return { client, chat, sessions, disconnected };
}

const server = {
	name:'fish-soul', command:process.execPath,
	args:[fileURLToPath(new URL('../lib/owner-acp-tools-worker.mjs', import.meta.url)), '/tmp/fish-acp-abc123/mcp.sock'],
	env:[{ name:'FISH_ACP_WORKER', value:'a'.repeat(43) }]
};
const relay = { mcpServers:[server], toolNames:['recall'] };
const retryable = error => error.canFallback === true && !error.message.includes('private');
const terminal = error => !error.canFallback && !error.message.includes('private');

test('selects Neon and effort, sends short history once and isolates every conversation', async t => {
	const { chat, sessions, disconnected } = fixture(t);
	const chunks = [];
	const image = { data:'YQ==', mimeType:'image/png' };
	const first = await chat('第一句', { introduction:'前情', images:[image], onText:chunk => chunks.push(chunk) });
	assert.equal(first.model, 'gemini-4-neon');
	assert.equal(chunks.length, 2);
	assert.equal(chunks.join(''), first.text);
	assert.deepEqual(JSON.parse(first.text.slice(2)), {
		prompt:[{ type:'text', text:'前情\n\n' }, { type:'text', text:'第一句' }, { type:'image', ...image }],
		values:['gemini-4-neon','xhigh','default'], count:1
	});
	const second = await chat('第二句', { introduction:'前情' });
	assert.equal(JSON.parse(second.text.slice(2)).count, 2);
	assert.ok(!second.text.includes('前情'));
	assert.equal(sessions.length, 1);
	const agent = join(sessions[0].home,'.gemini/config/agents/fish-companion.md');
	assert.equal(statSync(agent).mode & 0o777, 0o600);
	assert.match(readFileSync(agent,'utf8'),/excludeDefaultComponents: true\ntools: \[\]\n---\n\n合成测试角色/);
	assert.match(readFileSync(agent,'utf8'),/inheritMcp: false/);
	await chat('第三句', { key:'desktop-pet' });
	assert.equal(sessions.length, 2);
	assert.deepEqual(disconnected,['owner']);
	assert.ok(!existsSync(sessions[0].root));
});

test('does not grant file/terminal access or relay raw server errors', async t => {
	const { chat } = fixture(t);
	assert.equal((await chat('permission')).text, 'denied');
	await assert.rejects(chat('native', relay), terminal);
	await assert.rejects(chat('partial'), terminal);
	await assert.rejects(chat('error', relay), terminal);
	await assert.rejects(chat('quota', relay), error => error.stage === 'prompt' && retryable(error));
	await assert.rejects(chat('error'), retryable);
});

test('writes 15 ordered text/image pairs to ACP session/prompt', async t => {
	const { chat } = fixture(t);
	const content = Array.from({ length:15 }, (_, i) => [
		{ type:'text', text:`图片说明 ${i + 1}` },
		{ type:'image', mimeType:'image/png', data:Buffer.from([i + 1]).toString('base64') }
	]).flat();
	const result = await chat('本轮', { content });
	const { prompt } = JSON.parse(result.text.slice(2));
	assert.deepEqual(prompt, [{ type:'text', text:'本轮' }, ...content]);
});

test('only allows the fixed MCP worker and discards pre-tool progress', async t => {
	const { chat, sessions } = fixture(t);
	await assert.rejects(chat('mcp', { ...relay, mcpServers:[{ ...server, command:'/bin/sh' }] }), terminal);
	await assert.rejects(chat('mcp', { ...relay, toolNames:['*)'] }), terminal);
	assert.equal(sessions.length, 0);
	const { text } = await chat('mcp', relay);
	assert.ok(text.startsWith('回答'));
	assert.ok(!text.includes('progress'));
	assert.deepEqual(sessions[0].servers, [server]);
	const config = join(sessions[0].home,'.gemini/config');
	const permission = JSON.parse(readFileSync(join(config,'fish-cli/settings.json'),'utf8')).permissions;
	assert.deepEqual(permission.allow,['mcp(fish-soul/recall)']);
	assert.ok(permission.deny.includes('command(*)'));
	assert.match(readFileSync(join(config,'agents/fish-companion.md'),'utf8'), /inheritMcp: true/);
	assert.ok((await chat('lazy',relay)).text.startsWith('回答'));
	await assert.rejects(chat('forged',relay), terminal);
});

test('fails closed on a missing custom agent, unsupported model switch or transport loss', async t => {
	for (const mode of ['ignored','missing','offline']) {
		const { chat, sessions } = fixture(t, { mode });
		await assert.rejects(chat('test'), retryable);
		assert.ok(!existsSync(sessions[0].root));
	}
	const { chat } = fixture(t);
	await assert.rejects(chat('changed', relay), terminal);
});

test('revocation, signal cancellation, disconnection and timeouts cannot leave a child behind', async t => {
	const { client, chat, sessions, disconnected } = fixture(t, { idleMs:50 });
	await assert.rejects(chat('test', { validate:() => false }), terminal);
	assert.equal(sessions.length, 0);
	await chat('first');
	let valid = true;
	const pending = chat('wait', { validate:() => valid });
	await assert.rejects(chat('concurrent'), terminal);
	valid = false;
	await assert.rejects(pending, terminal);
	const controller = new AbortController();
	const abort = chat('wait', { signal:controller.signal });
	controller.abort();
	await assert.rejects(abort, terminal);
	await chat('finish');
	await wait(100);
	assert.deepEqual(disconnected, ['owner','owner','owner']);
	client.close();
	assert.ok(sessions.every(s => !existsSync(s.root)));
	const hanging = fixture(t, { timeoutMs:300 });
	await assert.rejects(hanging.chat('wait', relay), terminal);
});
