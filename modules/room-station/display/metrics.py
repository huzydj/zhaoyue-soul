"""Read-only Linux host telemetry for the HDMI dashboard."""

import csv
import ctypes
import math
import re
import shutil
import statistics
import subprocess
import threading
import time
from pathlib import Path

PROC = Path("/proc")
SYS = Path("/sys/class")
UPS_FIELDS = {
    "power_w": "ups.realpower",
    "load_pct": "ups.load",
    "battery_pct": "battery.charge",
    "runtime_s": "battery.runtime",
    "temp_c": "ups.temperature",
    "input_v": "input.voltage",
    "output_v": "output.voltage",
    "input_hz": "input.frequency",
    "output_hz": "output.frequency",
    "battery_v": "battery.voltage",
}


def read(path):
    try:
        return path.read_text(encoding="utf-8")
    except OSError:
        return ""


def number(value):
    try:
        return int(value)
    except (TypeError, ValueError):
        return None


def decimal(value):
    try:
        result = float(value)
    except (TypeError, ValueError):
        return None
    return result if math.isfinite(result) else None


def rate(current, previous, elapsed):
    if current is None or previous is None or current < previous or elapsed <= 0:
        return None
    return round((current - previous) / elapsed)


def cpu_times():
    result = {}
    for line in read(PROC / "stat").splitlines():
        if not line.startswith("cpu"):
            break
        label, *fields = line.split()
        counts = [int(value) for value in fields[:8]]
        # Guest counters are already included in user and nice.
        result[label] = sum(counts), counts[3] + counts[4]
    return result


def cpu_load(current, previous):
    if previous is None or current[0] <= previous[0]:
        return None
    busy = 100 * (1 - (current[1] - previous[1]) / (current[0] - previous[0]))
    return round(max(0, min(100, busy)), 1)


def cpu_sensors():
    temperatures = []
    fan = None
    for device in (SYS / "hwmon").glob("hwmon*"):
        name = read(device / "name").strip()
        if name in ("coretemp", "k10temp", "zenpower"):
            for label in device.glob("temp*_label"):
                if read(label).startswith(("Package id", "Tdie", "Tctl")):
                    value = number(read(label.with_name(label.name.replace("_label", "_input"))))
                    if value is not None:
                        temperatures.append(value / 1000)
        elif name == "nct6779":
            # The server's CPU fan tachometer is wired to fan1 on this chip.
            fan = number(read(device / "fan1_input"))
    return max(temperatures, default=None), fan


def rapl_package_energy():
    packages = {}
    for device in (SYS / "powercap").glob("intel-rapl:*"):
        if not read(device / "name").strip().startswith("package-"):
            continue
        energy = number(read(device / "energy_uj"))
        if energy is None:
            return {}
        packages[device.name] = energy, number(read(device / "max_energy_range_uj"))
    return packages


def package_power(current, previous, elapsed, now, snapshot=None):
    if current and current.keys() == previous.keys() and elapsed > 0:
        energy = 0
        for name, (value, counter_range) in current.items():
            delta = value - previous[name][0]
            if delta < 0 and counter_range:
                delta += counter_range
            if delta < 0:
                break
            energy += delta
        else:
            return round(energy / elapsed / 1_000_000, 1)

    fields = read(snapshot).split() if snapshot else []
    if len(fields) == 2:
        sampled_at, watts = map(decimal, fields)
        if sampled_at is not None and 0 <= now - sampled_at <= 4:
            if watts is not None and watts >= 0:
                return watts
    return None


def memory_usage():
    values = {}
    for line in read(PROC / "meminfo").splitlines():
        name, _, value = line.partition(":")
        if name in ("MemTotal", "MemAvailable"):
            values[name] = int(value.split()[0]) * 1024
    total = values.get("MemTotal")
    available = values.get("MemAvailable")
    return {"used": total - available if total is not None and available is not None else None,
            "total": total}


def disk_counters():
    read_bytes = write_bytes = 0
    found = False
    for line in read(PROC / "diskstats").splitlines():
        parts = line.split()
        if len(parts) < 14:
            continue
        device = SYS / "block" / parts[2]
        if not (device / "device").exists():
            continue
        # Linux reports sectors here in fixed 512-byte units.
        read_bytes += int(parts[5]) * 512
        write_bytes += int(parts[9]) * 512
        found = True
    return (read_bytes, write_bytes) if found else (None, None)


def mount_path(value):
    return re.sub(r"\\([0-7]{3})", lambda match: chr(int(match[1], 8)), value)


def storage_volumes():
    mounts = []
    for line in read(PROC / "self/mountinfo").splitlines():
        fields, _, filesystem = line.partition(" - ")
        mount = fields.split()
        details = filesystem.split()
        if len(mount) < 5 or len(details) < 2:
            continue
        source = mount_path(details[1])
        path = mount_path(mount[4])
        if not source.startswith("/dev/") or source == "/dev/fuse":
            continue
        if path == "/boot" or path.startswith(("/boot/", "/var/lib/docker/", "/var/lib/containers/",
                                                "/var/lib/kubelet/", "/run/")):
            continue
        # For each filesystem, prefer the system root or a primary mount over a bind.
        mounts.append((path != "/", mount[3] != "/", path, mount[2], source))

    volumes = []
    devices = set()
    sources = set()
    for _, _, path, device, source in sorted(mounts):
        if device in devices or source in sources:
            continue
        try:
            capacity = shutil.disk_usage(path)
        except OSError:
            continue
        if capacity.total > 0:
            volumes.append({"name": path, "used": capacity.used, "total": capacity.total})
            devices.add(device)
            sources.add(source)
    return volumes


def network_counters():
    rx_bytes = tx_bytes = 0
    found = False
    for interface in (SYS / "net").glob("*"):
        if not (interface / "device").exists():
            continue
        rx = number(read(interface / "statistics/rx_bytes"))
        tx = number(read(interface / "statistics/tx_bytes"))
        if rx is not None and tx is not None:
            rx_bytes += rx
            tx_bytes += tx
            found = True
    return (rx_bytes, tx_bytes) if found else (None, None)


def ups_metrics(device, bridge=None):
    if not device or not re.fullmatch(r"[a-zA-Z0-9_][a-zA-Z0-9_.-]*", device):
        return None
    try:
        if bridge and time.time() - bridge.stat().st_mtime > 15:
            return None
    except OSError:
        pass  # NUT still reports connection and driver errors if the bridge file is private.
    try:
        output = subprocess.check_output(
            ["upsc", device + "@localhost"], text=True, stderr=subprocess.DEVNULL, timeout=0.35,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    fields = {}
    for line in output.splitlines():
        key, separator, value = line.partition(":")
        if separator:
            fields[key] = value.strip()
    status = fields.get("ups.status")
    if not status:
        return None
    return {"status": status, **{key: decimal(fields.get(source)) for key, source in UPS_FIELDS.items()}}


class NvmlUtilization(ctypes.Structure):
    _fields_ = [("gpu", ctypes.c_uint), ("memory", ctypes.c_uint)]


class NvmlMemory(ctypes.Structure):
    _fields_ = [("total", ctypes.c_ulonglong), ("free", ctypes.c_ulonglong),
                ("used", ctypes.c_ulonglong)]


class NvmlFanSpeed(ctypes.Structure):
    _fields_ = [("version", ctypes.c_uint), ("fan", ctypes.c_uint), ("speed", ctypes.c_uint)]


def nvml_integer(query, *args):
    result = ctypes.c_uint()
    return result.value if query(*args, ctypes.byref(result)) == 0 else None


def nvml_fan_rpm(library, device):
    query = getattr(library, "nvmlDeviceGetFanSpeedRPM", None)
    if query is None:
        return None
    fan = NvmlFanSpeed(version=ctypes.sizeof(NvmlFanSpeed) | (1 << 24), fan=0)
    return fan.speed if query(device, ctypes.byref(fan)) == 0 else None


def nvidia_nvml():
    """Read NVML when nvidia-smi is unavailable or omits fan RPM."""
    try:
        library = ctypes.CDLL("libnvidia-ml.so.1")
        if library.nvmlInit_v2() != 0:
            return []
    except (OSError, AttributeError):
        return []

    devices = []
    graphics_clock = 0  # NVML_CLOCK_GRAPHICS
    power_query = getattr(library, "nvmlDeviceGetPowerUsage", None)
    try:
        count = nvml_integer(library.nvmlDeviceGetCount_v2)
        for index in range(count or 0):
            device = ctypes.c_void_p()
            if library.nvmlDeviceGetHandleByIndex_v2(index, ctypes.byref(device)) != 0:
                continue
            name = ctypes.create_string_buffer(128)
            result = library.nvmlDeviceGetName(device, name, len(name))
            usage = NvmlUtilization()
            measured = library.nvmlDeviceGetUtilizationRates(device, ctypes.byref(usage)) == 0
            memory = NvmlMemory()
            memory_measured = library.nvmlDeviceGetMemoryInfo(device, ctypes.byref(memory)) == 0
            rpm = nvml_fan_rpm(library, device)
            power_mw = nvml_integer(power_query, device) if power_query is not None else None
            devices.append({
                "name": name.value.decode(errors="replace") if result == 0 else "NVIDIA GPU",
                "usage": usage.gpu if measured else None,
                "clock_mhz": nvml_integer(library.nvmlDeviceGetClockInfo, device, graphics_clock),
                "clock_max_mhz": nvml_integer(library.nvmlDeviceGetMaxClockInfo, device, graphics_clock),
                "temp_c": nvml_integer(library.nvmlDeviceGetTemperature, device, 0),
                "fan_rpm": rpm,
                "fan_rpm_kind": "target" if rpm is not None else None,
                "fan_pct": nvml_integer(library.nvmlDeviceGetFanSpeed, device),
                "power_w": power_mw / 1000 if power_mw is not None else None,
                "vram": {"used": memory.used if memory_measured else None,
                         "total": memory.total if memory_measured else None},
            })
    except AttributeError:
        return []
    finally:
        library.nvmlShutdown()
    return devices


def gpu_metrics():
    gpus = nvidia_nvml()
    if gpus:
        return gpus
    try:
        output = subprocess.check_output(
            ["nvidia-smi", "--query-gpu=name,utilization.gpu,clocks.current.graphics,clocks.max.graphics,"
             "temperature.gpu,fan.speed,memory.used,memory.total,power.draw",
             "--format=csv,noheader,nounits"],
            text=True, stderr=subprocess.DEVNULL, timeout=2,
        )
    except (OSError, subprocess.SubprocessError):
        return []
    for fields in csv.reader(output.splitlines(), skipinitialspace=True):
        if len(fields) != 9:
            continue
        name, usage, clock, max_clock, temperature, fan, used, total, power = fields
        used, total = number(used), number(total)
        gpus.append({
            "name": name, "usage": number(usage), "clock_mhz": number(clock),
            "clock_max_mhz": number(max_clock), "temp_c": number(temperature),
            "fan_rpm": None, "fan_pct": number(fan),
            "power_w": decimal(power),
            "vram": {"used": used * 2**20 if used is not None else None,
                     "total": total * 2**20 if total is not None else None},
        })
    return gpus


class HostMetrics:
    """Cache readings and calculate rates from monotonic deltas."""

    def __init__(self, interval=1, *, rapl_snapshot=None, ups_device=None, ups_bridge=None):
        self.rapl_snapshot = rapl_snapshot
        self.ups_device = ups_device
        self.ups_bridge = ups_bridge
        self.interval = interval
        self.lock = threading.Lock()
        self.previous = None
        self.cached = None
        self.ups = None
        self.ups_sampled_at = float("-inf")

    def snapshot(self):
        with self.lock:
            now = time.monotonic()
            old_time, old_cpu, old_disk, old_network, old_energy = self.previous or (
                now, {}, (None, None), (None, None), {},
            )
            elapsed = now - old_time
            if self.cached is not None and elapsed < self.interval:
                return self.cached
            cpu = cpu_times()
            usage = cpu_load(cpu["cpu"], old_cpu.get("cpu")) if "cpu" in cpu else None
            threads = [{"id": int(label[3:]), "usage": cpu_load(value, old_cpu.get(label))}
                       for label, value in cpu.items() if label != "cpu"]
            clocks = [float(line.partition(":")[2]) for line in read(PROC / "cpuinfo").splitlines()
                      if line.partition(":")[0].strip() == "cpu MHz"]
            temp, fan = cpu_sensors()
            energy = rapl_package_energy()
            disk = disk_counters()
            network = network_counters()
            volumes = storage_volumes()
            try:
                capacity = shutil.disk_usage("/")
                used, total = capacity.used, capacity.total
            except OSError:
                used = total = None
            if now - self.ups_sampled_at >= 3:
                self.ups = ups_metrics(self.ups_device, self.ups_bridge)
                self.ups_sampled_at = now
            self.cached = {
                "cpu": {"usage": usage, "clock_mhz": round(statistics.mean(clocks)) if clocks else None,
                        "temp_c": temp, "fan_rpm": fan, "threads": threads,
                        "power_w": package_power(energy, old_energy, elapsed, now, self.rapl_snapshot)},
                "gpus": gpu_metrics(),
                "memory": memory_usage(),
                "storage": {"used": used, "total": total, "read_bytes": disk[0], "write_bytes": disk[1],
                            "read_bps": rate(disk[0], old_disk[0], elapsed),
                            "write_bps": rate(disk[1], old_disk[1], elapsed), "volumes": volumes},
                "network": {"rx_bytes": network[0], "tx_bytes": network[1],
                            "rx_bps": rate(network[0], old_network[0], elapsed),
                            "tx_bps": rate(network[1], old_network[1], elapsed)},
                "ups": self.ups,
                "sampled_at": time.time(),
            }
            self.previous = (now, cpu, disk, network, energy)
            return self.cached
