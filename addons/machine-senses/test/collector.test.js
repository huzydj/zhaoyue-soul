import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { parseCpu, cpuDelta, parseMemory, readSensors, MachineCollector, summarize, contextText, statusText } from '../collector.js';

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'machine-senses-'));
  const put = (name, value) => {
    const path = join(root, name);
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, String(value));
  };
  return { root, put, dispose: () => rmSync(root, { recursive: true, force: true }) };
}

const now = Date.parse('2026-12-16T00:01:00Z');
function sample() {
  return {
    sampledAt: new Date(now - 5000).toISOString(),
    cpu: { usagePercent: 8.5, ioWaitPercent: 1.5, logicalCpus: 8, loadAverage: [0.3, 0.35, 0.4] },
    memory: { usedPercent: 25, usedGiB: 4, totalGiB: 16 },
    temperatures: [{ kind: 'cpu', label: 'Package', celsius: 42, reliability: 'driver-identified' }],
    fans: [{ state: 'rotation-detected', chip: 'nct6779', channel: 'fan1', rpm: 610 }],
    errors: [],
  };
}

test('routine changes leave the short view byte-identical while the detailed view shows actual readings', () => {
  const first = sample();
  const next = sample();
  next.sampledAt = new Date(now).toISOString();
  next.cpu.usagePercent = 45.1;
  next.cpu.loadAverage = [1.9, 0.6, 0.9];
  next.memory = { usedPercent: 50, usedGiB: 8, totalGiB: 16 };
  next.temperatures[0].celsius = 56;
  next.fans[0].rpm = 1120;
  const text = statusText(first, now);
  assert.equal(statusText(next, now), text);
  assert.match(text, /可读指标平稳/);
  assert.doesNotMatch(text, /\d|RPM|℃|GiB|%/);
  assert.match(statusText(next, now, true), /56℃.*45\.1%.*1120RPM/);
  assert.equal(statusText(first, now), text);
});

test('companion mode expands current alarms and goes back to the same brief view on recovery', () => {
  const s = sample();
  const view = () => statusText(s, now, false, true);
  const normal = view();
  assert.match(normal, /平稳/);
  s.temperatures[0].celsius = 83;
  assert.match(view(), /83℃[\s\S]*CPU温度偏高/);
  s.temperatures[0].celsius = 55;
  assert.equal(view(), normal);
  s.fans[0].reportedAlarm = true;
  assert.match(view(), /610RPM[\s\S]*风扇通道报警/);
  s.fans[0].reportedAlarm = false;
  s.memory.usedPercent = 96;
  assert.match(view(), /GiB[\s\S]*内存紧张/);
  assert.doesNotMatch(statusText(s, now+60000, false, true), /GiB|℃|RPM/);
});

test('high usage, load, I/O wait and memory are independently graded without fluctuating readings', () => {
  const s = sample();
  Object.assign(s.cpu, { usagePercent: 80, loadAverage: [8, 2, 1], ioWaitPercent: 0 });
  s.memory.usedPercent = 85;
  const text = statusText(s, now);
  assert.match(text, /CPU繁忙.*负载偏高.*内存占用偏高/);
  s.cpu.usagePercent = 84;
  s.memory.usedPercent = 91;
  assert.equal(statusText(s, now), text);
  Object.assign(s.cpu, { usagePercent: 60, ioWaitPercent: 20 });
  assert.match(statusText(s, now), /I\/O等待偏高/);
  Object.assign(s.cpu, { usagePercent: 95, ioWaitPercent: 0 });
  s.memory.usedPercent = 95;
  assert.match(statusText(s, now), /CPU使用率很高.*内存紧张/);
  assert.doesNotMatch(statusText(s, now), /\d|平稳/);
});

test('verified thermal thresholds and alarms survive both views, without treating faults as valid readings', () => {
  const f = fixture();
  try {
    for (const [k, v] of Object.entries({
      'hwmon0/name': 'coretemp', 'hwmon0/temp1_input': 65000, 'hwmon0/temp1_max': 65000,
      'hwmon0/temp2_input': 130000, 'hwmon0/temp2_fault': 1,
      'hwmon0/fan1_input': 1234, 'hwmon0/fan1_fault': 1, 'hwmon0/fan1_alarm': 1,
      'hwmon1/name': 'amdgpu', 'hwmon1/temp1_input': 42000, 'hwmon1/temp1_alarm': 1,
      'hwmon2/name': 'nvme', 'hwmon2/temp1_input': 70000, 'hwmon2/temp1_label': 'Composite',
    })) f.put(k, v);
    const s = { ...sample(), ...readSensors(f.root) };
    assert.match(statusText(s, now), /CPU温度偏高.*GPU温度通道报警.*硬盘温度偏高/);
    for (const detail of [false, true]) {
      const text = statusText(s, now, detail);
      assert.match(text, /温度传感器故障.*风扇传感器故障.*风扇通道报警/);
      assert.doesNotMatch(text, /130℃|1234RPM|平稳/);
    }
    s.temperatures[0].reportedCriticalCelsius = 65;
    s.temperatures[2].reportedCriticalAlarm = true;
    assert.match(statusText(s, now), /CPU温度临界告警.*GPU温度临界告警/);
    assert.doesNotMatch(s.fans[0].note, /有转速信号/);
  } finally { f.dispose(); }
});

test('missing, invalid, expired and incomplete samples never claim a normal machine', () => {
  const s = sample();
  assert.match(statusText(null, now), /暂无.*未知/);
  for (const sampledAt of ['invalid', new Date(now + 1000).toISOString()]) {
    assert.match(statusText({ ...s, sampledAt }, now), /时间异常.*未知/);
  }
  const sampled = Date.parse(s.sampledAt);
  assert.match(statusText(s, sampled + 20000), /平稳/);
  const expired = statusText(s, sampled + 20001);
  assert.match(expired, /过期.*未知/);
  assert.equal(statusText(s, now + 60000, true), expired);
  assert.doesNotMatch(expired, /\d|平稳/);
  s.cpu.usagePercent = null;
  s.errors.push('unavailable');
  assert.match(statusText(s, now), /采样中.*采样不完整/);
  s.fans = [{ state: 'zero-or-unconnected', rpm: 0 }];
  assert.match(statusText(s, now), /未检测到正转速.*空接口/);
  assert.doesNotMatch(statusText(s, now), /平稳|故障/);
});

test('CPU percentage does not double-count guest time and is separate from load average', () => {
  const before = parseCpu('cpu  100 0 50 800 50 0 0 0 90 0\ncpu0 1 0 0 0\ncpu1 1 0 0 0\n');
  const after = parseCpu('cpu  130 0 60 850 60 0 0 0 120 0\ncpu0 1 0 0 0\ncpu1 1 0 0 0\n');
  assert.equal(before.total, 1000);
  assert.equal(after.logicalCpus, 2);
  assert.deepEqual(cpuDelta(before, after, 500), { usagePercent: 40, ioWaitPercent: 10, sampleWindowMs: 500 });
  assert.equal(cpuDelta(after, before, 500).usagePercent, null);
  assert.equal(cpuDelta(before, after, 10).usagePercent, null);
});

test('memory uses MemAvailable rather than treating filesystem cache as used', () => {
  const memory = parseMemory('MemTotal: 1048576 kB\nMemFree: 1 kB\nMemAvailable: 786432 kB\nSwapTotal: 0 kB\nSwapFree: 0 kB\n');
  assert.equal(memory.totalGiB, 1);
  assert.equal(memory.usedGiB, 0.25);
  assert.equal(memory.usedPercent, 25);
  assert.equal(parseMemory('MemTotal: 100 kB\n'), null);
});

test('unconnected fans and uncalibrated AUXTIN readings are not diagnosed as faults or CPU overheating', () => {
  const f = fixture();
  try {
    for (const [k, v] of Object.entries({
      'hwmon0/name': 'nct6779', 'hwmon0/fan1_input': 660, 'hwmon0/fan2_input': 0,
      'hwmon0/temp1_input': 111000, 'hwmon0/temp1_label': 'AUXTIN2',
      'hwmon0/temp1_max': 0, 'hwmon0/temp1_alarm': 1,
      'hwmon1/name': 'coretemp', 'hwmon1/temp1_input': 34000, 'hwmon1/temp1_label': 'Package id 0',
      'hwmon2/name': 'nvme', 'hwmon2/temp1_input': 44850, 'hwmon2/temp1_label': 'Composite',
      'hwmon2/temp1_max': 65261850,
    })) f.put(k, v);
    const sensors = readSensors(f.root);
    assert.equal(sensors.fans[1].state, 'zero-or-unconnected');
    assert.equal(sensors.fans[0].physicalLocation, 'unknown');
    assert.equal(sensors.temperatures[0].reliability, 'unverified');
    assert.equal(sensors.temperatures[0].reportedHighCelsius, null);
    assert.equal(sensors.temperatures.find((t) => t.chip === 'nvme').reportedHighCelsius, null);
    const s = summarize({ ...sensors, cpu: {}, memory: null, sampledAt: new Date().toISOString() });
    assert.equal(s.temperatures.cpu[0].celsius, 34);
    assert.equal(s.temperatures.unverifiedChannelCount, 1);
    assert.match(statusText({ ...sample(), ...sensors }, now), /可读指标平稳/);
  } finally { f.dispose(); }
});

test('missing hardware and proc files remain unknown, never fabricated as zero utilization', () => {
  const f = fixture();
  try {
    const collector = new MachineCollector({ procRoot: f.root, hwmonRoot: f.root });
    const s = collector.sample();
    assert.equal(s.cpu.usagePercent, null);
    assert.equal(s.cpu.loadAverage, null);
    assert.equal(s.memory, null);
    assert.equal(s.uptimeHours, null);
    assert.ok(s.errors.length >= 4);
    assert.match(contextText(s), /不可读/);
    assert.match(contextText(s, Date.parse(s.sampledAt) + 30000), /缓存已过期/);
    assert.match(statusText(s), /CPU使用率不可读.*负载水平未知.*内存不可读.*温度不可读.*风扇转速不可读/);
    assert.doesNotMatch(statusText(s), /平稳/);
  } finally { f.dispose(); }
});

test('cancelled calls stop waiting and disposing cancels a pending fresh sample', async () => {
  const collector = new MachineCollector();
  const abort = new AbortController();
  const pending = collector.fresh(abort.signal);
  abort.abort(new Error('test cancel'));
  await assert.rejects(pending, /abort/i);
  const second = collector.fresh();
  collector.stop();
  await assert.rejects(second, /abort|卸载/i);
});
