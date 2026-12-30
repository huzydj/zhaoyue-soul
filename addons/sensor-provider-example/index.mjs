/**
 * addons/sensor-provider-example/index.mjs —— Generic room/environment sensor extension example.
 *
 * Demonstrates the public `gateway.registerSensorProvider(...)` contract in `@zhaoyue-soul/core`:
 *  - Zero hardcoded file paths, room labels, or Home Assistant entity IDs;
 *  - Returns `{ status: 'unconfigured' }` until the user supplies `dbFile` and `sensors`;
 *  - Read-only SQLite query (`readOnly: true`) with freshness validation (`staleAfterMinutes`);
 *  - Exposes readings to `/sensors/state`, the Web Dashboard, and optional addons like `character-draw`.
 */
import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { scopedTool } from '@zhaoyue-soul/shared/scoped-tool';
import { importDshPackage } from '@zhaoyue-soul/shared/hostdeps';

const { defineTool } = await importDshPackage('dsh-tools');

export const name = 'sensor-provider-example';
export const inject = ['fishSoulGateway', 'tools'];

function readEntity(db, entityId, staleAfterMs, nowMs) {
	if (!entityId) return null;
	const meta = db.prepare('SELECT metadata_id FROM states_meta WHERE entity_id = ?').get(entityId);
	if (!meta) return { status: 'missing', entityId };
	const row = db.prepare(
		'SELECT state, last_updated_ts FROM states WHERE metadata_id = ? ORDER BY state_id DESC LIMIT 1'
	).get(meta.metadata_id);
	if (!row) return { status: 'missing', entityId };
	const value = Number(row.state);
	const updatedAtMs = Number(row.last_updated_ts) * 1000;
	if (!Number.isFinite(value) || !Number.isFinite(updatedAtMs)) {
		return { status: 'unavailable', entityId, raw: row.state };
	}
	const ageMs = Math.max(0, nowMs - updatedAtMs);
	const stale = ageMs > staleAfterMs;
	return {
		status: stale ? 'stale' : 'recent',
		entityId,
		value: Math.round(value * 10) / 10,
		updatedAt: new Date(updatedAtMs).toISOString(),
		ageMinutes: Math.round(ageMs / 60_000),
	};
}

/**
 * Pure read helper usable both from the DSH plugin and unit tests.
 * Never defaults to any personal Home Assistant path or entity ID.
 */
export function readClimateSensors(config = {}, nowMs = Date.now()) {
	const dbFile = String(config.dbFile ?? '').trim();
	const sensors = config.sensors && typeof config.sensors === 'object' ? config.sensors : {};
	const tempId = String(sensors.temperature?.entityId ?? '').trim();
	const humId = String(sensors.humidity?.entityId ?? '').trim();

	if (!dbFile || (!tempId && !humId)) {
		return {
			status: 'unconfigured',
			summary: '尚未配置传感器数据源（请在配置中指定 dbFile 与 sensors.temperature/humidity.entityId）。',
		};
	}
	if (!existsSync(dbFile)) {
		return {
			status: 'unavailable',
			summary: '配置的传感器数据库文件不存在或暂不可读。',
		};
	}

	const staleAfterMs = Math.max(1, Number(config.staleAfterMinutes) || 90) * 60_000;
	const db = new DatabaseSync(dbFile, { readOnly: true });
	try {
		const temperature = tempId ? readEntity(db, tempId, staleAfterMs, nowMs) : null;
		const humidity = humId ? readEntity(db, humId, staleAfterMs, nowMs) : null;
		const parts = [];
		if (temperature?.status === 'recent') {
			parts.push(`${sensors.temperature?.label || '温度'} ${temperature.value}${sensors.temperature?.unit || '°C'}`);
		}
		if (humidity?.status === 'recent') {
			parts.push(`${sensors.humidity?.label || '湿度'} ${humidity.value}${sensors.humidity?.unit || '%'}`);
		}
		return {
			status: parts.length > 0 ? 'ok' : 'stale',
			summary: parts.length > 0 ? parts.join('，') : '传感器读数已过期或暂不可用',
			temperature,
			humidity,
		};
	} finally {
		db.close();
	}
}

export function apply(ctx, config = {}) {
	const providerId = String(config.id || 'room-climate');
	const title = String(config.title || config.label || 'Room Climate (Home Assistant SQLite)');
	const gateway = ctx.get('fishSoulGateway');
	const toolName = config.exposeTool === false ? undefined : 'room_sensors';
	const read = () => readClimateSensors(config);

	ctx.effect(() => gateway.registerSensorProvider({
		id: providerId,
		title,
		toolName,
		read,
		readEnvironment: read,
	}), 'sensor-provider-example: sensor provider');

	if (toolName) {
		const definition = defineTool({
			name: toolName,
			description: '只读查询已配置的房间环境传感器（例如 Home Assistant 温湿度）。未配置时返回 unconfigured。',
			parameters: {},
			output: { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
			async execute(_args, exec) {
				if (gateway.isOwnerToolAuthorized(exec, toolName) !== true) return { status: 'denied' };
				return readClimateSensors(config);
			},
		});
		const source = scopedTool(definition, id => gateway.isMasterPrivateToolSession(id));
		ctx.effect(() => ctx.tools.include(source), 'sensor-provider-example: tool');
		ctx.effect(() => gateway.registerOwnerTool({
			name: toolName, definition,
			role: 'climate',
			capabilities: ['interactive'],
			compactPrompt: `${toolName}: 读取已配置的房间温湿度或自定义环境传感器（只读）`,
		}), 'sensor-provider-example: owner tool');
	}

	ctx.logger?.info?.(`[sensor-provider-example] registered sensor provider "${providerId}"`);
}
