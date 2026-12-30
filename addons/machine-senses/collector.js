import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const round = (n, digits = 1) => Number.isFinite(n) ? Number(n.toFixed(digits)) : null;

function text(path) {
  try { return readFileSync(path, 'utf8').trim(); }
  catch { return null; }
}

function number(path) {
  const value = text(path);
  if (value === null || value === '' || !/^-?\d+(?:\.\d+)?$/.test(value)) return null;
  const result = Number(value);
  return Number.isFinite(result) ? result : null;
}

function names(path) {
  try { return readdirSync(path); }
  catch { return []; }
}

export function parseCpu(raw) {
  const lines = String(raw ?? '').split('\n');
  const line = lines.find((x) => /^cpu\s/.test(x));
  if (!line) return null;
  const values = line.trim().split(/\s+/).slice(1, 9).map(Number);
  if (values.length < 4 || values.some((x) => !Number.isFinite(x) || x < 0)) return null;
  // guest/guest_nice are already included in user/nice and must not be added again.
  const total = values.reduce((a, b) => a + b, 0);
  const idle = values[3];
  const iowait = values[4] ?? 0;
  return { total, idle, iowait, logicalCpus: lines.filter((x) => /^cpu\d+\s/.test(x)).length || null };
}

export function cpuDelta(previous, current, elapsedMs) {
  if (!previous || !current || elapsedMs < 250) return { usagePercent: null, ioWaitPercent: null, sampleWindowMs: null };
  const total = current.total - previous.total;
  const idle = current.idle - previous.idle;
  const iowait = current.iowait - previous.iowait;
  if (total <= 0 || idle < 0 || iowait < 0 || idle + iowait > total) {
    return { usagePercent: null, ioWaitPercent: null, sampleWindowMs: null };
  }
  return {
    usagePercent: round(100 * (total - idle - iowait) / total),
    ioWaitPercent: round(100 * iowait / total),
    sampleWindowMs: Math.round(elapsedMs),
  };
}

export function parseMemory(raw) {
  const values = {};
  for (const line of String(raw ?? '').split('\n')) {
    const match = /^(MemTotal|MemAvailable|SwapTotal|SwapFree):\s+(\d+)\s+kB/.exec(line);
    if (match) values[match[1]] = Number(match[2]) * 1024;
  }
  const total = values.MemTotal;
  const available = values.MemAvailable;
  if (!(total > 0) || !Number.isFinite(available) || available < 0 || available > total) return null;
  const used = total - available;
  const swapTotal = values.SwapTotal;
  const swapFree = values.SwapFree;
  return {
    totalGiB: round(total / 2 ** 30, 2),
    usedGiB: round(used / 2 ** 30, 2),
    availableGiB: round(available / 2 ** 30, 2),
    usedPercent: round(100 * used / total),
    swapUsedGiB: Number.isFinite(swapTotal) && Number.isFinite(swapFree) && swapTotal >= swapFree
      ? round((swapTotal - swapFree) / 2 ** 30, 2) : null,
  };
}

function classifyTemperature(chip, label, celsius) {
  if (celsius === null || celsius < -20 || celsius > 150) {
    return { kind: 'unknown', reliability: 'unverified', reason: '读数超出此插件接受的范围，不能据此判断温度。' };
  }
  if (chip === 'coretemp' || chip === 'k10temp') {
    return { kind: /Core \d+/.test(label) ? 'cpu-core' : 'cpu', reliability: 'driver-identified', reason: null };
  }
  if (/^(nouveau|amdgpu|nvidia)/i.test(chip)) return { kind: 'gpu', reliability: 'driver-identified', reason: null };
  if (chip === 'nvme' || chip === 'drivetemp') return { kind: 'storage', reliability: 'driver-identified', reason: null };
  return {
    kind: 'motherboard', reliability: 'unverified',
    reason: celsius === 0
      ? '此主板通道读数为零，可能未连接或不受支持，不能当作实际零度。'
      : '主板通道的物理位置未核对；尤其 AUXTIN 可能是悬空输入，不作为 CPU/GPU 过热证据。',
  };
}

function temperatureLimit(value) {
  // Some NVMe firmwares expose sentinel values such as 65261.85 C.
  return value !== null && value >= 1000 && value <= 150000 ? round(value / 1000, 2) : null;
}

export function readSensors(hwmonRoot = '/sys/class/hwmon') {
  const temperatures = [];
  const fans = [];
  const errors = [];
  for (const entry of names(hwmonRoot).filter((n) => /^hwmon\d+$/.test(n)).sort()) {
    const dir = join(hwmonRoot, entry);
    const chip = text(join(dir, 'name'));
    if (!chip) continue;
    for (const file of names(dir).sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))) {
      const match = /^(temp|fan)(\d+)_input$/.exec(file);
      if (!match) continue;
      const base = `${match[1]}${match[2]}`;
      const raw = number(join(dir, file));
      if (raw === null) { errors.push(`${chip}/${base}: 读数不可用`); continue; }
      const label = text(join(dir, `${base}_label`)) || base;
      const id = `${entry}/${chip}/${base}`;
      const fault = number(join(dir, `${base}_fault`));
      const alarm = number(join(dir, `${base}_alarm`));
      if (match[1] === 'temp') {
        const celsius = round(raw / 1000, 2);
        const classification = classifyTemperature(chip, label, celsius);
        if (fault === 1) Object.assign(classification, { reliability: 'unverified', reason: '驱动报告此温度传感器故障。' });
        temperatures.push({
          id, chip, channel: base, label, celsius, ...classification,
          reportedFault: fault === 1,
          reportedHighCelsius: temperatureLimit(number(join(dir, `${base}_max`))),
          reportedCriticalCelsius: temperatureLimit(number(join(dir, `${base}_crit`))),
          reportedAlarm: alarm === null ? null : alarm !== 0,
          reportedCriticalAlarm: number(join(dir, `${base}_crit_alarm`)) === 1,
        });
      } else {
        const minimum = number(join(dir, `${base}_min`));
        fans.push({
          id, chip, channel: base, label,
          rpm: raw >= 0 ? raw : null,
          state: fault === 1 ? 'sensor-fault' : raw > 0 ? 'rotation-detected' : raw === 0 ? 'zero-or-unconnected' : 'unavailable',
          physicalLocation: 'unknown',
          minimumRpm: minimum !== null && minimum > 0 ? minimum : null,
          reportedAlarm: alarm === null ? null : alarm !== 0,
          note: fault === 1 ? '驱动报告转速传感器故障，不能据此判断风扇状态。'
            : raw < 0 ? '转速不可读。'
            : raw === 0 ? '零转速可能是空接口、停转策略或不可读，不能直接认定风扇坏了。' : '有转速信号；尚未确认对应哪一把实体风扇。',
        });
      }
    }
  }
  if (!temperatures.length && !fans.length) errors.push('未发现可读 hwmon 传感器；不能虚构风扇和温度数据。');
  return { temperatures, fans, errors };
}

export function summarize(snapshot) {
  const verified = snapshot.temperatures.filter((t) => t.reliability === 'driver-identified');
  const packages = verified.filter((t) => t.kind === 'cpu');
  const cores = verified.filter((t) => t.kind === 'cpu-core');
  const storage = verified.filter((t) => t.kind === 'storage' && (t.label === 'Composite' || t.chip !== 'nvme'));
  return {
    sampledAt: snapshot.sampledAt,
    host: snapshot.host,
    cpu: snapshot.cpu,
    memory: snapshot.memory,
    uptimeHours: snapshot.uptimeHours,
    temperatures: {
      cpu: packages.map(({ label, celsius, reportedCriticalCelsius }) => ({ label, celsius, reportedCriticalCelsius })),
      hottestCoreCelsius: cores.length ? Math.max(...cores.map((t) => t.celsius)) : null,
      gpu: verified.filter((t) => t.kind === 'gpu').map(({ chip, celsius }) => ({ chip, celsius })),
      storage: storage.map(({ id, celsius }) => ({ id, celsius })),
      unverifiedChannelCount: snapshot.temperatures.length - verified.length,
    },
    fans: snapshot.fans,
    notes: [
      '这是运行 DSH 的 Linux 服务器自身的采样，不是主人的电脑、室温或生物身体感受。',
      'loadAverage 是可运行/不可中断任务的平均数量，不是 CPU 使用百分比。',
      '主板辅助温度和风扇位置未标定；零转速不等于故障。',
      '采样会过期；回答当前状态时以最新数据为准，不把一次读数当作长期事实。',
    ],
    errors: snapshot.errors,
  };
}

function sampleWarning(snapshot, now) {
  if (!snapshot?.cpu || !Array.isArray(snapshot.temperatures) || !Array.isArray(snapshot.fans)) {
    return '[机器感官] 暂无服务器采样，当前状态未知。';
  }
  const age = now - Date.parse(snapshot.sampledAt);
  if (!Number.isFinite(age) || age < 0) return '[机器感官] 采样时间异常，当前状态未知。';
  if (age > 20000) return '[机器感官] 缓存已过期，当前状态未知。';
  return null;
}

// These bands describe the latest sample for conversation. Only the driver
// can identify a critical device threshold. Never infer a fault from AUXTIN.
function temperatureWarnings(temperatures, warnings) {
  const before = warnings.length;
  const verified = temperatures.filter((t) => t.reliability === 'driver-identified' && !t.reportedFault && Number.isFinite(t.celsius));
  const groups = [
    ['CPU', ['cpu', 'cpu-core'], 80],
    ['GPU', ['gpu'], 80],
    ['硬盘', ['storage'], 70],
  ];
  for (const [name, kinds, fallback] of groups) {
    const sensors = verified.filter((t) => kinds.includes(t.kind));
    if (sensors.some((t) => t.reportedCriticalAlarm || (t.reportedCriticalCelsius > 0 && t.celsius >= t.reportedCriticalCelsius))) {
      warnings.push(`${name}温度临界告警`);
    } else if (sensors.some((t) => t.reportedAlarm)) {
      warnings.push(`${name}温度通道报警`);
    } else if (sensors.some((t) => t.celsius >= (t.reportedHighCelsius ?? fallback))) {
      warnings.push(`${name}温度偏高`);
    }
  }
  const hot = warnings.length > before;
  if (!verified.length) warnings.push('温度不可读');
  else if (!verified.some((t) => t.kind === 'cpu' || t.kind === 'cpu-core')) warnings.push('CPU温度不可读');
  if (temperatures.some((t) => t.reportedFault)) warnings.push('温度传感器故障');
  if (temperatures.some((t) => t.kind === 'unknown')) warnings.push('部分温度读数无效');
  return hot || temperatures.some((t) => t.reportedFault);
}

// No timestamp, percentages or individual channel values in the stable view.
// It is computed on demand, without retaining any per-agent or per-turn state.
export function statusText(snapshot, now = Date.now(), detail = false, detailOnAlert = false) {
  const warning = sampleWarning(snapshot, now);
  if (warning) return warning;
  const warnings = [];
  const { cpu, memory, temperatures, fans, errors } = snapshot;
  const load = cpu.loadAverage?.[0];
  if (!Number.isFinite(cpu.usagePercent)) warnings.push(cpu.logicalCpus ? 'CPU使用率采样中' : 'CPU使用率不可读');
  else if (cpu.usagePercent >= 95) warnings.push('CPU使用率很高');
  else if (cpu.usagePercent >= 80) warnings.push('CPU繁忙');
  if (cpu.ioWaitPercent >= 20) warnings.push('I/O等待偏高');
  if (!Number.isFinite(load) || !(cpu.logicalCpus > 0)) warnings.push('负载水平未知');
  else if (load >= cpu.logicalCpus) warnings.push('负载偏高');
  if (!Number.isFinite(memory?.usedPercent)) warnings.push('内存不可读');
  else if (memory.usedPercent >= 95) warnings.push('内存紧张');
  else if (memory.usedPercent >= 85) warnings.push('内存占用偏高');
  const thermalAlert = temperatureWarnings(temperatures, warnings);
  if (fans.some((f) => f.state === 'sensor-fault')) warnings.push('风扇传感器故障');
  if (fans.some((f) => f.reportedAlarm)) warnings.push('风扇通道报警');
  if (!fans.length || fans.some((f) => f.state === 'unavailable')) warnings.push('风扇转速不可读');
  else if (fans.every((f) => f.state === 'zero-or-unconnected')) warnings.push('未检测到正转速信号，可能为空接口');
  if (errors?.length) warnings.push('采样不完整');
  // Keep driver alarms even when the detailed view omits the affected probe
  // (e.g. a faulted core must not be included as an actual temperature).
  const alerts = warnings.length ? `[机器感官] 服务器${warnings.join('、')}。` : '';
  const alert = thermalAlert || cpu.usagePercent >= 95 || memory?.usedPercent >= 95 ||
    fans.some((f) => f.reportedAlarm || f.state === 'sensor-fault');
  if (detail || (detailOnAlert && alert)) return [contextText(snapshot, now), alerts].filter(Boolean).join('\n');
  return alerts || '[机器感官] 服务器可读指标平稳，风扇有转速信号。';
}

export function contextText(snapshot, now = Date.now()) {
  const warning = sampleWarning(snapshot, now);
  if (warning) return warning;
  const ageSeconds = Math.round((now - Date.parse(snapshot.sampledAt)) / 1000);
  const s = summarize(snapshot);
  const cpus = s.temperatures.cpu.map((t) => `${t.label} ${t.celsius}℃`).join('、') || '不可读';
  const gpus = s.temperatures.gpu.map((t) => `${t.chip} ${t.celsius}℃`).join('、') || '不可读';
  const disks = s.temperatures.storage.map((t) => `${t.celsius}℃`).join('、') || '不可读';
  const fanSignals = s.fans.filter((f) => f.state === 'rotation-detected').map((f) => `${f.chip}/${f.channel} ${f.rpm}RPM`).join('、') || '未检测到正转速信号';
  const zeros = s.fans.filter((f) => f.state === 'zero-or-unconnected').length;
  const usage = s.cpu.usagePercent === null ? '采样中' : `${s.cpu.usagePercent}%`;
  return `[机器感官：服务器真实采样，${s.sampledAt}，距今${ageSeconds}秒]\n` +
    `CPU ${cpus}；GPU ${gpus}；硬盘 ${disks}。CPU使用 ${usage}（${s.cpu.logicalCpus ?? '?'}逻辑核）；` +
    `负载1/5/15分钟 ${s.cpu.loadAverage?.join('/') ?? '不可读'}；内存 ${s.memory ? `${s.memory.usedGiB}/${s.memory.totalGiB}GiB` : '不可读'}。` +
    `风扇：${fanSignals}；另${zeros}路为零（可能空接口，不代表故障，实体位置未知）。` +
    `主板未确认的辅助温度不参与判断。仅在相关话题自然使用；不要每轮报数、编造身体感受或把短时读数记作长期事实。`;
}

export class MachineCollector {
  constructor({ procRoot = '/proc', hwmonRoot = '/sys/class/hwmon', intervalMs = 5000, now = Date.now } = {}) {
    this.procRoot = procRoot;
    this.hwmonRoot = hwmonRoot;
    this.intervalMs = intervalMs;
    this.now = now;
    this.latest = null;
    this.previousCpu = null;
    this.previousAt = null;
    this.timer = null;
    this.primingTimer = null;
    this.controller = new AbortController();
  }

  cpuCounters() { return parseCpu(text(join(this.procRoot, 'stat'))); }

  sample({ baseline = this.previousCpu, baselineAt = this.previousAt } = {}) {
    const at = this.now();
    const counters = this.cpuCounters();
    const usage = cpuDelta(baseline, counters, baselineAt === null ? 0 : at - baselineAt);
    const loadRaw = (text(join(this.procRoot, 'loadavg')) ?? '').split(/\s+/).slice(0, 3).map(Number);
    const loadAverage = loadRaw.length === 3 && loadRaw.every((x) => Number.isFinite(x) && x >= 0) ? loadRaw : null;
    const uptimeText = text(join(this.procRoot, 'uptime'));
    const uptime = uptimeText === null || uptimeText === '' ? null : Number(uptimeText.split(/\s+/)[0]);
    const sensors = readSensors(this.hwmonRoot);
    const memory = parseMemory(text(join(this.procRoot, 'meminfo')));
    const errors = [...sensors.errors];
    if (!counters) errors.push('CPU计数不可读');
    if (!loadAverage) errors.push('系统负载不可读');
    if (!memory) errors.push('可用内存不可读');
    this.latest = {
      sampledAt: new Date(at).toISOString(),
      host: '运行 DSH 的 Linux 服务器',
      cpu: { logicalCpus: counters?.logicalCpus ?? null, ...usage, loadAverage },
      memory,
      uptimeHours: uptime !== null && Number.isFinite(uptime) && uptime >= 0 ? round(uptime / 3600, 2) : null,
      ...sensors, errors,
    };
    this.previousCpu = counters;
    this.previousAt = at;
    return this.latest;
  }

  start() {
    this.sample();
    // Prime usage once; subsequent samples are local reads only, with no LLM calls.
    this.primingTimer = setTimeout(() => this.sample(), 1000);
    this.primingTimer.unref();
    this.timer = setInterval(() => this.sample(), this.intervalMs);
    this.timer.unref();
    return this;
  }

  async fresh(signal) {
    const combined = signal ? AbortSignal.any([signal, this.controller.signal]) : this.controller.signal;
    combined.throwIfAborted();
    const baseline = this.cpuCounters();
    const baselineAt = this.now();
    await delay(500, undefined, { signal: combined });
    combined.throwIfAborted();
    return this.sample({ baseline, baselineAt });
  }

  stop() {
    clearInterval(this.timer);
    clearTimeout(this.primingTimer);
    this.controller.abort(new Error('机器感官已卸载'));
  }
}
