// agy starts this file as a stdio MCP server. It has no tool implementations,
// DSH credentials or authority to choose a session, turn, step or call id.
import { createConnection } from 'node:net';

const token = process.env.FISH_ACP_WORKER;
delete process.env.FISH_ACP_WORKER;
if (!token || !process.argv[2]) process.exit(1);
const socket = createConnection(process.argv[2]);
socket.on('error', () => process.exit(1));
process.stdin.on('error', () => socket.destroy());
process.stdout.on('error', () => socket.destroy());
socket.on('close', () => process.stdin.destroy());
socket.once('connect', () => {
	socket.write(token + '\n');
	process.stdin.pipe(socket).pipe(process.stdout);
});
