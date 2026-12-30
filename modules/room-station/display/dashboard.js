const metrics = document.querySelector("#metrics");
const panel = document.querySelector(".panel");
const sampleTime = document.querySelector("#sample-time");
const workstationMetrics = document.querySelector("#workstation-metrics");
const workstationStatus = document.querySelector("#workstation-status");
const upsStatus = document.querySelector("#ups-status");
const upsMetrics = document.querySelector("#ups-metrics");
const number = (value, unit, decimals = 0) => Number.isFinite(value)
  ? `${value.toFixed(decimals)} ${unit}` : "—";

new ResizeObserver(([entry]) => {
  const { inlineSize: width, blockSize: height } = entry.borderBoxSize[0];
  if (!width || !height) return;
  // Coordinates on room.webp at 1920×1080. The top and bottom edges
  // converge toward the same vanishing point as the wall molding.
  const wallX = 1340;
  const wallWidth = 553;
  const vanishingX = -2700;
  const vanishingY = 477;
  const topLeft = 64;
  const bottomLeft = 922;
  const stretch = 1 + wallWidth / (wallX - vanishingX);
  const topRight = vanishingY + (topLeft - vanishingY) * stretch;
  const scale = width / wallWidth;
  const inverseStretch = 1 / stretch;
  const xPerspective = (inverseStretch - 1) / width;
  const yFromX = (topRight * inverseStretch - topLeft) * scale / width;
  const yScale = (bottomLeft - topLeft) * scale / height;
  panel.style.transform = `matrix3d(
    ${inverseStretch}, ${yFromX}, 0, ${xPerspective},
    0, ${yScale}, 0, 0,
    0, 0, 1, 0,
    0, ${topLeft * scale}, 0, 1
  )`;
}).observe(panel);

function threadGrid(canvas, countLabel, hostName, historySamples, lineColor) {
  const ctx = canvas.getContext("2d");
  const histories = new Map();
  const gap = 2;
  let threads = [];
  let columns = 0;
  let rows = 0;
  let lastSample;

  function step() {
    return [(canvas.width + gap) / columns, (canvas.height + gap) / rows];
  }

  canvas.addEventListener("pointermove", event => {
    if (!columns) return;
    const [stepX, stepY] = step();
    const x = event.offsetX * canvas.width / canvas.clientWidth;
    const y = event.offsetY * canvas.height / canvas.clientHeight;
    const column = Math.floor(x / stepX);
    const row = Math.floor(y / stepY);
    const thread = column >= 0 && column < columns && row >= 0 ? threads[row * columns + column] : undefined;
    canvas.title = thread ? `${hostName} CPU ${thread.id} · ${number(thread.usage, "%", 1)}` : "";
  });

  return function draw(nextThreads, sample) {
    if (!nextThreads?.length || !ctx || sample === lastSample) return;
    lastSample = sample;
    threads = nextThreads;
    columns = Math.ceil(threads.length / 4);
    rows = Math.ceil(threads.length / columns);
    countLabel.textContent = `${threads.length} 线程`;
    canvas.setAttribute("aria-label", `${hostName} ${threads.length} 个逻辑 CPU 的负载历史`);
    const [stepX, stepY] = step();
    const width = stepX - gap;
    const height = stepY - gap;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    if (sample === null) histories.clear();

    for (const [index, thread] of threads.entries()) {
      const history = histories.get(thread.id) ?? [];
      if (sample !== null) {
        history.push(thread.usage);
        if (history.length > historySamples) history.shift();
        histories.set(thread.id, history);
      }
      const x = index % columns * stepX;
      const y = Math.floor(index / columns) * stepY;
      const floor = y + height - 3;
      const graphHeight = Math.max(0, height - 14);
      ctx.beginPath();
      ctx.roundRect(x, y, width, height, 3);
      ctx.fillStyle = `rgba(195, 152, 171, ${.09 + (thread.usage ?? 0) * .0023})`;
      ctx.fill();
      ctx.fillStyle = "#e2cbd0";
      ctx.font = "9px system-ui";
      ctx.fillText(thread.id, x + 3, y + 10);
      ctx.fillStyle = "#d2a8895c";
      ctx.fillRect(x + 3, floor, width - 6, 1);
      ctx.beginPath();
      let connected = false;
      for (const [sampleIndex, usage] of history.entries()) {
        if (!Number.isFinite(usage)) {
          connected = false;
          continue;
        }
        const px = x + width - 3 - (history.length - 1 - sampleIndex) * (width - 6) / (historySamples - 1);
        const py = floor - usage / 100 * graphHeight;
        if (connected) ctx.lineTo(px, py);
        else {
          ctx.moveTo(px, py);
          ctx.lineTo(px + .25, py);
        }
        connected = true;
      }
      ctx.strokeStyle = lineColor;
      ctx.lineWidth = 1;
      ctx.stroke();
    }
  };
}

const drawServerGrid = threadGrid(document.querySelector("#cpu-grid"),
  document.querySelector("#thread-count"), "Debian", 60, "#eac19d");
const drawWorkstationGrid = threadGrid(document.querySelector("#workstation-grid"),
  document.querySelector("#workstation-count"), "Workstation", 30, "#d9b6ff");
const emptyThreads = count => Array.from({ length: count }, (_, id) => ({ id, usage: null }));

function bytes(value, rate = false) {
  if (!Number.isFinite(value)) return "—";
  const units = ["B", "KiB", "MiB", "GiB", "TiB", "PiB"];
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index++;
  }
  return `${number(value, units[index], index ? 1 : 0)}${rate ? "/s" : ""}`;
}

function metric(title, description = "") {
  const section = document.createElement("section");
  section.className = "metric";
  const heading = document.createElement("div");
  heading.className = "metric-heading";
  const name = document.createElement("h3");
  name.textContent = title;
  const detail = document.createElement("span");
  detail.textContent = description;
  heading.append(name, detail);
  const list = document.createElement("dl");
  section.append(heading, list);
  return { section, list };
}

function row(list, label, value) {
  const wrapper = document.createElement("div");
  wrapper.className = "metric-row";
  const key = document.createElement("dt");
  const text = document.createElement("dd");
  key.textContent = label;
  text.textContent = value;
  wrapper.append(key, text);
  list.append(wrapper);
}

function capacity(data) {
  return `${bytes(data.used)} / ${bytes(data.total)}`;
}

function hardware(title, data, name, cpuThermals) {
  const { section, list } = metric(title, name);
  const gpu = title === "GPU";
  row(list, "占用", number(data.usage, "%"));
  row(list, gpu ? "核心频率" : "频率", number(data.clock_mhz, "MHz"));
  row(list, gpu ? "显卡功耗" : "封装功耗", number(data.power_w, "W", 1));
  if (gpu || cpuThermals) {
    const temperature = number(data.temp_c, "°C");
    let fan = number(data.fan_rpm, data.fan_rpm_kind === "target" ? "RPM 目标" : "RPM");
    if (fan === "—" && Number.isFinite(data.fan_pct)) fan = `${number(data.fan_pct, "%")} 档位`;
    if (gpu) row(list, "温度 / 风扇", `${temperature} / ${fan}`);
    else {
      row(list, "温度", temperature);
      row(list, "风扇", fan);
    }
  }
  if (gpu) row(list, "显存", capacity(data.vram ?? {}));
  return section;
}

function volumeRow(list, volume) {
  const wrapper = document.createElement("div");
  wrapper.className = "volume-row";
  const name = document.createElement("dt");
  name.textContent = volume.name;
  name.title = volume.name;
  const detail = document.createElement("dd");
  detail.textContent = capacity(volume);
  wrapper.append(name, detail);
  if (volume.total > 0 && Number.isFinite(volume.used)) {
    const meter = document.createElement("meter");
    meter.max = volume.total;
    meter.value = volume.used;
    meter.low = volume.total * .8;
    meter.high = volume.total * .92;
    meter.optimum = 0;
    meter.setAttribute("aria-label", `${volume.name} 占用率`);
    const occupancy = Math.round(volume.used * 100 / volume.total);
    meter.title = `${occupancy}% 已用`;
    wrapper.append(meter);
  }
  list.append(wrapper);
}

function renderHost(target, data, thermals = false) {
  if (!data) {
    target.replaceChildren();
    return;
  }

  const { cpu = {}, gpus = [], memory = {}, storage = {}, network = {} } = data;
  const sections = [hardware("CPU", cpu, "", thermals)];
  for (const gpu of gpus.length ? gpus : [{}]) {
    sections.push(hardware("GPU", gpu, gpu.name?.replace(/^NVIDIA GeForce /, "")));
  }

  const ram = metric("内存");
  row(ram.list, "已用 / 总量", capacity(memory));

  const disk = metric("存储");
  const volumes = storage.volumes ?? [];
  if (volumes.length) {
    for (const volume of volumes) volumeRow(disk.list, volume);
  } else if (storage.total > 0) {
    volumeRow(disk.list, { name: thermals ? "/" : "系统盘", ...storage });
  }
  row(disk.list, "读取", bytes(storage.read_bps, true));
  row(disk.list, "写入", bytes(storage.write_bps, true));

  const net = metric("网络");
  row(net.list, "接收", bytes(network.rx_bps, true));
  row(net.list, "发送", bytes(network.tx_bps, true));
  target.replaceChildren(...sections, ram.section, disk.section, net.section);
}

const upsStates = {
  OL: "市电", OB: "电池供电", LB: "电量低", RB: "需更换电池",
  BYPASS: "旁路", BOOST: "升压", TRIM: "降压", OVER: "过载",
  CHRG: "充电", DISCHRG: "放电", FSD: "准备关机", OFF: "输出关闭",
  ALARM: "告警", CAL: "自检",
};

function renderUps(data) {
  const flags = data?.status?.split(/\s+/) ?? [];
  upsStatus.textContent = data
    ? flags.map(flag => upsStates[flag] ?? flag).filter(Boolean).join(" · ") || "状态未知"
    : "离线";
  upsStatus.dataset.state = !data || flags.some(flag => ["LB", "RB", "OVER", "FSD", "OFF", "ALARM"].includes(flag))
    ? "alert" : flags.includes("OB") ? "battery" : "online";
  if (!data) {
    upsMetrics.replaceChildren();
    return;
  }

  const groups = document.createElement("dl");
  groups.className = "ups-values";
  for (const [label, value] of [
    ["输出功耗", number(data.power_w, "W")],
    ["负载", number(data.load_pct, "%")],
    ["电池", number(data.battery_pct, "%")],
    ["机内温度", number(data.temp_c, "°C", 1)],
    ["电池电压", number(data.battery_v, "V", 1)],
    ["预计续航", Number.isFinite(data.runtime_s) ? `${Math.floor(data.runtime_s / 60)} 分 ${Math.floor(data.runtime_s % 60)} 秒` : "—"],
    ["输入电压 / 频率", `${number(data.input_v, "V", 1)} / ${number(data.input_hz, "Hz", 1)}`],
    ["输出电压 / 频率", `${number(data.output_v, "V", 1)} / ${number(data.output_hz, "Hz", 1)}`],
  ]) row(groups, label, value);
  upsMetrics.replaceChildren(groups);
}

const displayTime = seconds => new Date(seconds * 1000).toLocaleTimeString("zh-CN", {
  hourCycle: "h23", timeZone: "Asia/Shanghai",
});

let previousWorkstationSample;

function render(data) {
  drawServerGrid(data.cpu.threads, data.sampled_at);
  renderHost(metrics, data, true);
  renderUps(data.ups);
  sampleTime.textContent = displayTime(data.sampled_at);

  const remote = data.workstation?.online ? data.workstation.metrics : null;
  const sample = remote?.sampled_at ?? null;
  if (sample === previousWorkstationSample) return;
  previousWorkstationSample = sample;
  workstationStatus.dataset.online = String(Boolean(remote));
  workstationStatus.textContent = remote ? displayTime(sample) : "离线";
  drawWorkstationGrid(remote?.cpu.threads ?? emptyThreads(32), sample);
  renderHost(workstationMetrics, remote);
}

async function poll() {
  if (!document.hidden) {
    try {
      const response = await fetch("./metrics", { cache: "no-store", signal: AbortSignal.timeout(3800) });
      if (!response.ok) throw new Error("metrics unavailable");
      render(await response.json());
    } catch {
      sampleTime.textContent = "更新失败";
    }
  }
  setTimeout(poll, 1000);
}

poll();
