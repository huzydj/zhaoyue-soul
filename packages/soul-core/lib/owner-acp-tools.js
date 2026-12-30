// A private MCP connection belongs to one agy conversation. Tool authority
// belongs only to the current, verified Fish Soul turn, never to the socket.
import { randomBytes, randomUUID } from 'node:crypto';
import { chmod, mkdtemp, rmdir } from 'node:fs/promises';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { importDshPackage } from './hostdeps.mjs';
import { interactiveOwnerChannel } from './tool-catalog.js';

const { createAssistantMessage, createToolResultMessage, AssistantStreamAccumulator } =
	await importDshPackage('dsh-llm');
const worker = fileURLToPath(new URL('./owner-acp-tools-worker.mjs', import.meta.url));
const versions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const unavailable = '本轮工具权限已失效或当前来源不可用。';
const failed = text => ({ isError: true, content: [{ type: 'text', text }] });
const object = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const allowed = run => {
	try { return !!run && !run.end.signal.aborted && !run.signal.aborted && run.validate() === true; }
	catch { return false; }
};

// Only expose the model-facing result, never structured values, UI metadata,
// host paths resolved from attachments, or unfiltered exception messages.
async function renderResult(run, result) {
	const content = [];
	for (const block of result.content) {
		if (!allowed(run)) return failed(unavailable);
		if (block.type === 'text') content.push({ type: 'text', text: block.text });
		if (block.type === 'image' && block.attachment) {
			try {
				const image = await run.agent.ctx.get('attachments').readImage(block.attachment, run.signal);
				content.push({ type: 'image', mimeType: image.ref.mediaType, data: Buffer.from(image.data).toString('base64') });
			} catch { content.push({ type: 'text', text: '本次未能读取图片。' }); }
		}
	}
	return allowed(run) ? { content, isError: result.isError === true } : failed(unavailable);
}

async function execute(run, name, args, cancel) {
	const { agent, turn, step, model } = run;
	const { session } = agent;
	if (cancel.aborted || !allowed(run)) return failed(unavailable);
	run.used = true;
	run.admit();
	if (!allowed(run)) return failed(unavailable);
	const callId = randomUUID();
	const block = { type: 'tool-call', id: callId, name, arguments: JSON.stringify(args) };
	const stream = new AssistantStreamAccumulator();
	for (const chunk of [
		{ type: 'block-start', index: 0, blockType: 'tool-call' },
		{ type: 'block-end', index: 0, block },
		{ type: 'finish', reason: { kind: 'stop' } }
	]) stream.push({ time: Date.now(), chunk });
	const message = createAssistantMessage({ source: { provider: 'antigravity-acp', model }, content: [block] });
	session.append('assistant/message', { turn, step, message, stream: [...stream.snapshot()] }, { surfaceOp: 'append' });
	const call = session.append('tool/call', { turn, step, callId, name, arguments: block.arguments });
	let result = failed(unavailable);
	if (!cancel.aborted && allowed(run)) {
		try {
			// Bind the exact recorded call before entering the DSH approval
			// pipeline. A cancelled request cannot be approved later.
			const signal = run.channelTools.bindAcpCall(run, callId, name, cancel);
			if (signal && !signal.aborted) {
				// This bridge already committed the call before binding its
				// cancellation signal. Let DSH run the batch without a second log.
				const batch = await agent.ctx.tools.execute({ agent, signal, calls: [block] });
				if (batch.results[0]?.callId === callId) result = batch.results[0].result;
			}
		} catch { result = failed('工具执行结果不确定，请先核实。'); }
	}
	session.append('tool/result', {
		turn, step, message: createToolResultMessage({ callId, content: result.content, isError: result.isError === true }),
		...(result.meta !== undefined ? { meta: result.meta } : {}),
		...(result.error?.info ? { error: result.error.info } : {})
	}, { surfaceOp: 'append', sourceEventSeqs: [call.seq] });
	return renderResult(run, result);
}

function serve(socket, endpoint) {
	const seen = new Set();
	const pending = new Map();
	let authenticated = false, initialized = false, buffer = '', owner;
	function send(id, result, code, message) {
		if (socket.writableLength > 32 * 1024 * 1024) return socket.destroy();
		if (!socket.destroyed) socket.write(JSON.stringify({
			jsonrpc: '2.0', id, ...(code ? { error: { code, message } } : { result })
		}) + '\n');
	}
	function receive(line, run) {
		if (!authenticated) {
			if (line !== endpoint.token) return socket.destroy();
			authenticated = true;
			socket.setTimeout(0);
			return;
		}
		let msg;
		try { msg = JSON.parse(line); }
		catch { return send(null, null, -32700, 'Parse error'); }
		if (!object(msg) || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string')
			return send(null, null, -32600, 'Invalid request');
		const { method, id, params } = msg;
		if (id === undefined) {
			if (method === 'notifications/cancelled') pending.get(params?.requestId)?.abort();
			return;
		}
		if ((!Number.isSafeInteger(id) && (typeof id !== 'string' || id.length > 256)) || seen.has(id))
			return send(null, null, -32600, 'Invalid or reused request id');
		seen.add(id);
		if (method === 'initialize' && !initialized) {
			initialized = true;
			return send(id, {
				protocolVersion: versions.includes(params?.protocolVersion) ? params.protocolVersion : versions[0],
				capabilities: { tools: {} }, serverInfo: { name: 'fish-soul', version: '1.0.0' }
			});
		}
		if (method === 'ping') return send(id, {});
		if (!initialized) return send(id, null, -32600, 'Initialization required');
		if (method === 'tools/list') {
			if (!allowed(run)) return send(id, { tools:[] });
			endpoint.discovered = true;
			return send(id, { tools:run.catalog });
		}
		if (method !== 'tools/call') return send(id, null, -32601, 'Method not found');
		const { name, arguments: args = {} } = params ?? {};
		if (!allowed(run) || !run.names.includes(name) || !object(args) || pending.size >= 64)
			return send(id, failed(unavailable));
		// Even when the MCP client submits several calls together, serialize
		// admission, execution and settlement. No queued work can cross turns.
		const controller = new AbortController();
		pending.set(id, controller);
		run.queue = run.queue.then(async () => {
			if (controller.signal.aborted || socket.destroyed) return;
			if (!allowed(run)) return send(id, failed(unavailable));
			const cancel = AbortSignal.any([controller.signal, run.end.signal]);
			const result = await run.agent.ctx.agents.withInitiator(run.agent, () => execute(run, name, args, cancel));
			if (!controller.signal.aborted) send(id, allowed(run) ? result : failed(unavailable));
		}).catch(error => {
			run.end.abort();
			run.error = error;
			send(id, failed(unavailable));
		}).finally(() => pending.delete(id));
	}
	socket.setTimeout(5000, () => socket.destroy());
	socket.on('error', () => socket.destroy());
	function cancelPending() {
		for (const controller of pending.values()) controller.abort();
	}
	socket.once('end', cancelPending);
	socket.once('close', cancelPending);
	socket.setEncoding('utf8');
	socket.on('data', data => {
		if (!buffer) owner = endpoint.active;
		buffer += data;
		while (buffer.includes('\n')) {
			const end = buffer.indexOf('\n');
			if (end > 262144 || seen.size >= 65536) return socket.destroy();
			receive(buffer.slice(0, end).trimEnd(), owner);
			if (socket.destroyed) return;
			buffer = buffer.slice(end + 1);
			owner = buffer ? endpoint.active : undefined;
		}
		if (buffer.length > 262144) socket.destroy();
	});
}

async function listen() {
	const dir = await mkdtemp('/tmp/fish-acp-');
	const path = dir + '/mcp.sock';
	const sockets = new Set();
	const token = randomBytes(32).toString('base64url');
	const endpoint = {
		token, active: null,
		mcpServers: [{ name: 'fish-soul', command: process.execPath, args: [worker, path],
			env: [{ name: 'FISH_ACP_WORKER', value: token }] }],
		async close() {
			for (const socket of sockets) socket.destroy();
			if (server.listening) await new Promise(resolve => server.close(resolve));
			await rmdir(dir);
		}
	};
	const server = createServer(socket => {
		sockets.add(socket);
		socket.once('close', () => sockets.delete(socket));
		serve(socket, endpoint);
	});
	server.maxConnections = 4;
	try {
		await new Promise((resolve, reject) => {
			server.once('error', reject);
			server.listen(path, resolve);
		});
		await chmod(path, 0o600);
		server.unref();
		return endpoint;
	} catch (error) {
		await endpoint.close();
		throw error;
	}
}

export function createOwnerAcpTools() {
	let endpoint, opening, closed = false;
	async function retire() {
		const old = endpoint;
		endpoint = undefined;
		if (!old) return;
		old.active?.end.abort();
		await Promise.all([old.active?.queue, old.close()]);
	}
	async function close() {
		closed = true;
		if (opening) await opening.catch(() => {});
		await retire();
	}
	async function prepare(input) {
		const channel = input.channel === 'qq' ? 'qq-private' : input.channel;
		const { agent, channelTools } = input;
		const run = { ...input, end:new AbortController(), used:false, queue:Promise.resolve() };
		if (!input.key || !interactiveOwnerChannel(channel) || !agent?.id || !allowed(run) ||
			channelTools?.verify(agent)?.channel !== channel) throw new Error(unavailable);
		run.catalog = channelTools.catalog(channel, input.tools ?? [], agent)
			.map(({ name, description, parameters }) => ({ name, description, inputSchema: parameters }));
		run.names = Object.freeze(run.catalog.map(t => t.name));
		if (endpoint && (endpoint.key !== input.key || endpoint.agent !== input.agent))
			await retire();
		if (!endpoint && run.catalog.length) {
			// A long-lived server must not capture the first turn's initiator.
			const server = await (input.agent.ctx.agents.withoutInitiator?.(listen) ?? listen());
			endpoint = Object.assign(server, { key: input.key, agent: input.agent });
		}
		if (closed || !allowed(run)) throw new Error(unavailable);
		const current = endpoint;
		if (current) current.active = run;
		return {
			mcpServers: current?.mcpServers ?? [], names:run.names,
			get used() { return run.used; },
			get discovered() { return current?.discovered === true; },
			async finish() {
				run.end.abort();
				await run.queue;
				if (current?.active === run) current.active = null;
				if (run.error) throw run.error;
			}
		};
	}
	async function open(input) {
		if (closed) throw new Error(unavailable);
		if (opening || endpoint?.active) throw new Error('上一轮工具调用尚未结束。');
		opening = prepare(input);
		try { return await opening; }
		finally { opening = undefined; }
	}
	return { open, close };
}
