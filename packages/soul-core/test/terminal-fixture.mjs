// A local stdio peer for the actual DSH MCP client. It only reports the
// received tool name and host. No commands or device operations exist here.
import { importDshPackage } from '../lib/hostdeps.mjs';
import { DESKTOP_TERMINAL_TOOLS } from '../lib/device-policy.js';

const mcp = await importDshPackage('dsh-mcp-client');

function terminalFixture(names) {
	const input = require('node:readline').createInterface({ input: process.stdin });
	input.on('line', line => {
		const { method, params, id } = JSON.parse(line);
		if (id === undefined) return;
		let result;
		if (method === 'initialize') {
			result = { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } };
		} else if (method === 'tools/list') {
			const inputSchema = { type: 'object', properties: { host: { type: 'string' } }, required: ['host'], additionalProperties: false };
			result = { tools: names.map(name => ({ name, description: 'Synthetic ' + name, inputSchema })) };
		} else if (method === 'tools/call' && names.includes(params.name)) {
			const text = JSON.stringify({ name: 'mcp__openterminal__' + params.name, host: params.arguments.host });
			result = { content: [{ type: 'text', text }] };
		} else {
			throw Error('Unsupported synthetic MCP request');
		}
		process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
	});
}

export function mountTerminal(root, tools = DESKTOP_TERMINAL_TOOLS) {
	const names = tools.map(name => name.slice('mcp__openterminal__'.length));
	const code = '(' + terminalFixture.toString() + ')(' + JSON.stringify(names) + ')';
	return root.plugin(mcp, { serverName: 'openterminal', transport: 'stdio', command: process.execPath,
		args: ['-e', code], failOnStartupError: true, reconnect: { enabled: false } });
}
