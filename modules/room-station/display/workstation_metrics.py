"""Receive telemetry from the configured workstation on a dedicated LAN socket."""

import hmac
import ipaddress
import json
import logging
import os
import threading
import time
from contextlib import contextmanager
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

LOG = logging.getLogger(__name__)
SAMPLE_TTL = 8
MAX_BODY_SIZE = 32768
MAX_WHILE_ACCEPTING = 4
MAX_COUNTER = 2**53 - 1

USAGE = (0, 100)
CLOCK = (0, 20_000)
TEMPERATURE = (-100, 250)
RPM = (0, 100_000)
POWER = (0, 5000)
BYTES = (0, MAX_COUNTER)
CAPACITY = {"used": BYTES, "total": BYTES}
CPU_FIELDS = {"usage": USAGE, "clock_mhz": CLOCK, "power_w": POWER, "temp_c": TEMPERATURE, "fan_rpm": RPM}
GPU_FIELDS = {**CPU_FIELDS, "clock_max_mhz": CLOCK, "fan_pct": (0, 200)}


def object_fields(value, ranges):
    if not isinstance(value, dict):
        raise ValueError("Expected a metrics object")
    fields = {}
    for field, (minimum, maximum) in ranges.items():
        item = value.get(field)
        if item is not None and (type(item) not in (int, float) or not minimum <= item <= maximum):
            raise ValueError(f"Invalid metric {field}")
        fields[field] = item
    return fields


def normalize_storage(value):
    storage = object_fields(value, {
        **CAPACITY, "read_bps": BYTES, "write_bps": BYTES, "read_bytes": BYTES, "write_bytes": BYTES,
    })
    if "volumes" not in value:
        return storage
    volumes = value["volumes"]
    if not isinstance(volumes, list) or len(volumes) > 26:
        raise ValueError("Invalid volume data")
    storage["volumes"] = []
    seen = set()
    for volume in volumes:
        data = object_fields(volume, CAPACITY)
        name = volume.get("name")
        if (not isinstance(name, str) or len(name) != 2 or not "A" <= name[0] <= "Z"
                or name[1] != ":" or name in seen):
            raise ValueError("Invalid volume name")
        if (data["used"] is None or data["total"] is None or data["used"] > data["total"]):
            raise ValueError("Invalid volume capacity")
        data["name"] = name
        storage["volumes"].append(data)
        seen.add(name)
    storage["volumes"].sort(key=lambda volume: volume["name"])
    return storage


def normalize_metrics(payload):
    if not isinstance(payload, dict):
        raise ValueError("Expected a metrics object")
    cpu = payload["cpu"]
    cpu_data = object_fields(cpu, CPU_FIELDS)
    threads = cpu["threads"]
    if not isinstance(threads, list) or len(threads) > 256:
        raise ValueError("Invalid CPU thread data")
    cpu_data["threads"] = []
    seen = set()
    for item in threads:
        thread = object_fields(item, {"id": (0, 65535), "usage": USAGE})
        thread_id = thread["id"]
        if type(thread_id) is not int or thread_id in seen:
            raise ValueError("Invalid CPU thread ID")
        cpu_data["threads"].append(thread)
        seen.add(thread_id)
    cpu_data["threads"].sort(key=lambda thread: thread["id"])

    gpus = payload["gpus"]
    if not isinstance(gpus, list) or len(gpus) > 16:
        raise ValueError("Invalid GPU data")
    gpu_data = []
    for gpu in gpus:
        data = object_fields(gpu, GPU_FIELDS)
        name = gpu.get("name")
        if not isinstance(name, str) or not 0 < len(name) <= 120 or not name.isprintable():
            raise ValueError("Invalid GPU name")
        data["name"] = name
        data["vram"] = object_fields(gpu.get("vram", {}), CAPACITY)
        if gpu.get("fan_rpm_kind") == "target":
            data["fan_rpm_kind"] = "target"
        gpu_data.append(data)

    return {
        "cpu": cpu_data,
        "gpus": gpu_data,
        "memory": object_fields(payload["memory"], CAPACITY),
        "storage": normalize_storage(payload["storage"]),
        "network": object_fields(payload["network"], {
            "rx_bps": BYTES, "tx_bps": BYTES, "rx_bytes": BYTES, "tx_bytes": BYTES,
        }),
    }


class WorkstationMetrics:
    def __init__(self, stale_after=SAMPLE_TTL):
        self.stale_after = stale_after
        self.lock = threading.Lock()
        self.received_at = None
        self.sample = None

    def update(self, sample):
        with self.lock:
            now = time.monotonic()
            if self.received_at is not None and now - self.received_at < 0.2:
                return False
            self.received_at = now
            self.sample = {**sample, "sampled_at": time.time()}
            return True

    def snapshot(self):
        with self.lock:
            if self.received_at is None or time.monotonic() - self.received_at >= self.stale_after:
                self.sample = None
            return {"online": self.sample is not None, "metrics": self.sample}


class WorkstationRequest(BaseHTTPRequestHandler):
    def log_message(self, *_):
        # Routine polls and rejected requests must not write data into the journal.
        return

    def do_POST(self):
        if self.path != "/metrics":
            self.send_error(HTTPStatus.NOT_FOUND)
            return
        authorization = self.headers.get_all("Authorization", [])
        if (len(authorization) != 1
                or not hmac.compare_digest(authorization[0].encode("latin-1"), self.server.authorization)):
            self.send_error(HTTPStatus.UNAUTHORIZED)
            return
        if self.headers.get_content_type() != "application/json":
            self.send_error(HTTPStatus.UNSUPPORTED_MEDIA_TYPE)
            return
        lengths = self.headers.get_all("Content-Length", [])
        if self.headers.get("Transfer-Encoding") is not None or len(lengths) != 1:
            self.send_error(HTTPStatus.BAD_REQUEST)
            return
        length = lengths[0]
        if not length.isascii() or not length.isdecimal() or len(length) > 8:
            self.send_error(HTTPStatus.BAD_REQUEST)
            return
        length = int(length)
        if not 0 < length <= MAX_BODY_SIZE:
            self.send_error(HTTPStatus.REQUEST_ENTITY_TOO_LARGE)
            return
        try:
            data = self.rfile.read(length)
            if len(data) != length:
                raise ValueError("Incomplete request body")
            sample = normalize_metrics(json.loads(data))
        except (KeyError, OSError, RecursionError, ValueError):
            self.send_error(HTTPStatus.BAD_REQUEST)
            return
        if not self.server.metrics.update(sample):
            self.send_error(HTTPStatus.TOO_MANY_REQUESTS)
            return
        self.send_response(HTTPStatus.NO_CONTENT)
        self.end_headers()


class WorkstationReceiver(ThreadingHTTPServer):
    timeout = 0.5

    def __init__(self, address, source, token, metrics):
        self.source = source
        self.authorization = b"Bearer " + token
        self.metrics = metrics
        self.slots = threading.BoundedSemaphore(MAX_WHILE_ACCEPTING)
        super().__init__(address, WorkstationRequest)

    def verify_request(self, request, client_address):
        if client_address[0] != self.source:
            return False
        request.settimeout(2)
        return True

    def process_request(self, request, client_address):
        if not self.slots.acquire(blocking=False):
            self.shutdown_request(request)
            return
        try:
            super().process_request(request, client_address)
        except BaseException:
            self.slots.release()
            raise

    def process_request_thread(self, request, client_address):
        try:
            super().process_request_thread(request, client_address)
        finally:
            self.slots.release()


def configured_receiver():
    host, separator, port = os.environ["ZHAOYUE_WORKSTATION_LISTEN"].rpartition(":")
    if not separator or not port.isascii() or not port.isdecimal() or not 1 <= int(port) <= 65535:
        raise ValueError("Expected private address and port in ZHAOYUE_WORKSTATION_LISTEN")
    address = ipaddress.IPv4Address(host)
    source = ipaddress.IPv4Address(os.environ["ZHAOYUE_WORKSTATION_SOURCE"])
    if not address.is_private or address.is_unspecified or not source.is_private or source.is_unspecified:
        raise ValueError("Workstation ingress requires explicit private IPv4 addresses")
    token = Path(os.environ["ZHAOYUE_WORKSTATION_TOKEN_FILE"]).read_bytes().strip()
    if not 24 <= len(token) <= 256 or not all(33 <= value <= 126 for value in token):
        raise ValueError("Workstation credential must be 24–256 printable ASCII bytes")
    return (str(address), int(port)), str(source), token


def serve_when_ready(stop, config, metrics):
    address, source, token = config
    last_error = None
    while not stop.is_set():
        try:
            receiver = WorkstationReceiver(address, source, token, metrics)
        except OSError as error:
            detail = str(error)
            if detail != last_error:
                LOG.warning("Workstation metrics listener waiting for %s:%s: %s", *address, detail)
                last_error = detail
            stop.wait(3)
            continue
        with receiver:
            LOG.info("Workstation metrics listener ready on %s:%s for %s", *address, source)
            while not stop.is_set():
                receiver.handle_request()
        return


@contextmanager
def workstation_listener(metrics, enabled):
    if not enabled or not os.environ.get("ZHAOYUE_WORKSTATION_LISTEN"):
        yield
        return
    try:
        config = configured_receiver()
    except (KeyError, OSError, ValueError) as error:
        LOG.warning("Workstation metrics listener disabled: %s", error)
        yield
        return
    stop = threading.Event()
    listener = threading.Thread(target=serve_when_ready, args=(stop, config, metrics), daemon=True)
    listener.start()
    try:
        yield
    finally:
        stop.set()
        listener.join(timeout=1)
