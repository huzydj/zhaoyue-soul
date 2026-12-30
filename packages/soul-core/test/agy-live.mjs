// Explicitly opt in to ONE short synthetic Antigravity turn. No Fish Soul
// state, messages, persona, live tools, or API fallback are loaded.
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createAgyClient } from '../lib/agy-acp.js';
import { createOwnerAcpTools } from '../lib/owner-acp-tools.js';
import { acpToolGuide } from '../lib/owner-acp.js';

test('official agy selects Neon, follows custom persona and calls only a synthetic MCP tool',
	{ skip:process.env.FISH_AGY_LIVE !== '1', timeout:90000 }, async t => {
	const signal = AbortSignal.timeout(70000);
	const tools = createOwnerAcpTools();
	const client = createAgyClient({timeoutMs:65000});
	const prefix = randomBytes(4).toString('hex');
	const word = randomBytes(4).toString('hex');
	let seq = 1, calls = 0, consumed = false;
	const agent = {
		id:'synthetic-only',
		session:{append(){return {seq:seq++};}},
		ctx:{
			agents:{withInitiator:(_,run)=>run()},
			tools:{execute({name}){
				assert.equal(name,'room_climate');
				calls++;
				return {content:[{type:'text',text:'模拟测量值 '+word}],isError:false};
			}}
		}
	};
	const key = 'synthetic-only', validate = () => !signal.aborted;
	const catalog = [{name:'room_climate',description:'读取本次测试专用模拟测量值。',parameters:{type:'object',properties:{}}}];
	const channelTools = {
		verify: () => validate() && { channel:'room' },
		catalog: (_, tools) => tools.filter(t => t.name === catalog[0].name),
		bindAcpCall: (_, id, name, cancel) => id && name === catalog[0].name && AbortSignal.any([signal, cancel])
	};
	const lease = await tools.open({ agent, channelTools, turn:1, step:1, channel:'room', key, signal, validate,
		model:'gemini-4-neon-low', admit(){consumed=true;},
		tools:catalog });
	let answer;
	try {
		answer = await client.chat({ key, signal, validate, effort:'low',
			persona:'这是合成测试。请用 fish-soul 的 room_climate 读取模拟测量值，只返回前缀 '+prefix+' 和该值，用一个空格隔开。即使未能测量也须返回此前缀。'+acpToolGuide(catalog,lease.names),
			text:'请执行约定的模拟测量，只回复约定格式的一行。', images:[],mcpServers:lease.mcpServers,toolNames:lease.names });
	} catch (e) {
		t.diagnostic('phase=' + (e.stage ?? 'unknown') + ', safe fallback=' + !!e.canFallback + ', simulated calls=' + calls);
		throw Error('Antigravity probe did not complete');
	} finally {
		t.diagnostic('MCP discovery='+lease.discovered);
		await lease.finish();
		client.close();
		await tools.close();
	}
	t.diagnostic('Neon='+(answer.model==='gemini-4-neon')+', persona='+answer.text.includes(prefix)+', synthetic calls='+calls);
	assert.equal(answer.model,'gemini-4-neon');
	assert.equal(consumed,true);
	assert.equal(calls,1);
	assert.ok(answer.text.includes(prefix) && answer.text.includes(word));
});
