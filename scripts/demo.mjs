#!/usr/bin/env node
// Disposable Web example. No model credentials, external channels or tool calls.
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

if (process.argv.length !== 2) {
	console.error('演示只使用临时实例。正式实例请运行 npm start。');
	process.exit(1);
}

const key = randomUUID();
const token = '本次暗号是蓝莓气泡';
const question = '暗号是什么';
const prompts = new Set(['你好', token, question]);

function reply(messages) {
	const inputs = messages.filter(m => m.role === 'user').map(({ content }) =>
		(Array.isArray(content) ? content.map(c => c.text).join('') : String(content)).trim());
	const last = inputs.findLastIndex(text => prompts.has(text));
	if (inputs[last] === question) return inputs.slice(0, last).includes(token) ? '历史中有蓝莓气泡' : '这段对话里还没有暗号';
	if (inputs[last] === token) return '收到暗号';
	if (inputs[last] === '你好') return '你好！这是本地演示，等回复结束后可以绑定主会话。';
	return '这是固定应答演示。请按 README 的步骤试试「你好」。';
}

const mock = createServer(async (req, res) => {
	if (req.method !== 'POST' || req.url !== '/v1/chat/completions' || req.headers.authorization !== 'Bearer ' + key)
		return res.writeHead(404).end();
	try {
		let body = '';
		req.setEncoding('utf8');
		for await (const part of req) {
			body += part;
			if (body.length > 4_000_000) return res.writeHead(413).end();
		}
		const { model, messages, stream } = JSON.parse(body);
		const base = { id: 'chatcmpl-' + randomUUID(), model, created: Math.floor(Date.now() / 1000) };
		const message = { role: 'assistant', content: reply(messages) };
		if (!stream) {
			res.writeHead(200, { 'Content-Type': 'application/json' });
			return res.end(JSON.stringify({ ...base, object: 'chat.completion', choices: [{ index: 0, message, finish_reason: 'stop' }] }));
		}
		res.writeHead(200, { 'Content-Type': 'text/event-stream' });
		for (const [delta, finish_reason] of [[message, null], [{}, 'stop']]) {
			const choices = [{ index: 0, delta, finish_reason }];
			res.write('data: ' + JSON.stringify({ ...base, object: 'chat.completion.chunk', choices }) + '\n\n');
		}
		res.end('data: [DONE]\n\n');
	} catch {
		if (!res.headersSent) res.writeHead(400);
		res.end();
	}
});
await new Promise((resolve, reject) => mock.once('error', reject).listen(0, '127.0.0.1', resolve));
mock.unref();

const home = mkdtempSync(join(tmpdir(), 'zhaoyue-demo-'));
process.once('exit', () => {
	try { rmSync(home, { recursive: true, force: true, maxRetries: 3 }); }
	catch { console.warn('演示退出后请清理临时目录', home); }
});
// Set up the environment before importing the normal launchers or any plugins.
const config = join(home, 'instance.json');
const model = { id: 'local-demo', baseURL: 'http://127.0.0.1:' + mock.address().port + '/v1', apiKeyEnv: 'ZHAOYUE_API_KEY' };
writeFileSync(config, JSON.stringify({ model, web: { host: '127.0.0.1', port: 0 } }), { mode: 0o600 });
process.env = {
	...Object.fromEntries(Object.entries(process.env).filter(([name]) =>
		/^(PATH|PATHEXT|SystemRoot|ComSpec|WINDIR|TEMP|TMP|TMPDIR|LANG|TZ|LC_ALL)$/i.test(name))),
	HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, OTEL_SDK_DISABLED: 'true',
	ZHAOYUE_CONFIG: config, ZHAOYUE_API_KEY: key,
};
console.info('本地固定应答演示。只用虚构内容。按 Ctrl+C 退出，演示数据随实例清理。');
await import('./init.mjs');
if (!process.exitCode) await import('./start.mjs');
