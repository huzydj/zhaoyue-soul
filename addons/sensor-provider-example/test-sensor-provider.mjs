import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { ChatGateway } from '@zhaoyue-soul/core/gateway';
import { createExtensionRegistry } from '@zhaoyue-soul/core/sdk';
import { apply, readClimateSensors } from './index.mjs';

test('readClimateSensors returns unconfigured when no dbFile or sensors are provided', () => {
	const res = readClimateSensors({});
	assert.equal(res.status, 'unconfigured');
});

test('readClimateSensors reads recent and stale readings from Home Assistant SQLite schema', async (t) => {
	const dir = mkdtempSync(join(tmpdir(), 'sensor-example-'));
	const dbFile = join(dir, 'ha.db');
	t.after(() => rmSync(dir, { recursive: true, force: true }));

	const nowMs = Date.now();
	const db = new DatabaseSync(dbFile);
	db.exec(`
		CREATE TABLE states_meta (metadata_id INTEGER PRIMARY KEY, entity_id TEXT UNIQUE);
		CREATE TABLE states (state_id INTEGER PRIMARY KEY, metadata_id INTEGER, state TEXT, last_updated_ts REAL);
		INSERT INTO states_meta VALUES (1, 'sensor.room_temp'), (2, 'sensor.room_hum');
		INSERT INTO states VALUES (1, 1, '23.46', ${(nowMs - 5 * 60_000) / 1000});
		INSERT INTO states VALUES (2, 2, '52.1', ${(nowMs - 10 * 60_000) / 1000});
	`);
	db.close();

	const cfg = {
		dbFile,
		staleAfterMinutes: 60,
		sensors: {
			temperature: { entityId: 'sensor.room_temp', label: '室温', unit: '°C' },
			humidity: { entityId: 'sensor.room_hum', label: '湿度', unit: '%' },
		},
	};
	const fresh = readClimateSensors(cfg, nowMs);
	assert.equal(fresh.status, 'ok');
	assert.equal(fresh.temperature.value, 23.5);
	assert.equal(fresh.humidity.value, 52.1);
	assert.match(fresh.summary, /室温 23\.5°C，湿度 52\.1%/);

	const stale = readClimateSensors(cfg, nowMs + 120 * 60_000);
	assert.equal(stale.status, 'stale');
	assert.equal(stale.temperature.status, 'stale');

	const extensions = createExtensionRegistry();
	const gateway = Object.assign(Object.create(ChatGateway.prototype), { extensions });
	apply({ get: () => gateway, effect: fn => fn() }, { ...cfg, exposeTool: false });
	assert.deepEqual(await extensions.readEnvironment(), {
		temperature: { status: 'recent', value: 23.5, updatedAt: fresh.temperature.updatedAt },
		humidity: { status: 'recent', value: 52.1, updatedAt: fresh.humidity.updatedAt },
	});
	assert.equal((await extensions.readSensors())[0].data.temperature.entityId, 'sensor.room_temp');
});

test('the registry publishes provider metadata and checks room access at execution', async () => {
	const tools = new Map();
	const off = [];
	const gateway = Object.assign(Object.create(ChatGateway.prototype), {
		extensions: createExtensionRegistry(),
		isMasterPrivateToolSession: id => id === 'verified-room',
		isOwnerToolAuthorized: (exec, name) => exec?.sessionId === 'verified-room' && name === 'room_sensors',
	});
	const ctx = {
		get: (id) => (id === 'fishSoulGateway' ? gateway : null),
		effect: (fn) => off.push(fn()),
		tools: { include(source) {
			const [tool] = source.getAll();
			assert.deepEqual(source.getAll({ id: 'guest' }), []);
			assert.equal(source.get(tool.name, { id: 'guest' }), undefined);
			assert.equal(source.get(tool.name, { id: 'verified-room' }), tool);
			tools.set(tool.name, tool);
			return () => tools.delete(tool.name);
		} },
		logger: { info() {} },
	};

	apply(ctx, { id: 'demo-room', label: 'Demo Room' });
	const [reading] = await gateway.extensions.readSensors();
	assert.equal(reading.id, 'demo-room');
	assert.equal(reading.title, 'Demo Room');
	assert.equal(reading.toolName, 'room_sensors');
	assert.equal(reading.data.status, 'unconfigured');
	assert.equal(await gateway.extensions.readEnvironment(), null);
	const registered = gateway.extensions.ownerTool('room_sensors');
	assert.equal(registered.role, 'climate');
	assert.equal(registered.allowInRoom, true);
	assert.equal(registered.allowInMorning, false);
	assert.deepEqual(registered.channels, ['qq-private', 'web-owner', 'desktop-pet', 'room']);
	const tool = tools.get('room_sensors');
	assert.deepEqual(registered.capabilities, ['interactive']);
	assert.equal(registered.definition, tool);
	assert.equal((await tool.execute({}, { sessionId: 'guest' })).status, 'denied');
	assert.equal((await tool.execute({}, { sessionId: 'verified-room' })).status, 'unconfigured');
	for (const dispose of off.reverse()) dispose();
	assert.deepEqual(await gateway.extensions.readSensors(), []);
	assert.deepEqual(gateway.extensions.ownerToolNames(), []);

	apply(ctx, { title: 'Panel only', exposeTool: false });
	const [panel] = await gateway.extensions.readSensors();
	assert.equal(panel.title, 'Panel only');
	assert.equal(panel.toolName, undefined);
	assert.equal(tools.size, 0);
	assert.deepEqual(gateway.extensions.ownerToolNames(), []);
});
