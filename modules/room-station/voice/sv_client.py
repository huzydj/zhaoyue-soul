"""Zero-dependency client for the local private GPU speaker-embedding socket."""
import json
import os
import socket
import stat
import struct
import threading
import time
from pathlib import Path
from room_settings import SETTINGS, VERIFICATION

import numpy as np

RATE = 16000
EMBED_DIM = 192
MODEL_NAME = 'eres2netv2-w24s4ep4'
MAX_SAMPLES = 30 * RATE


def default_socket_path():
    explicit = os.environ.get('ROOM_SV_SOCKET', '').strip()
    if explicit:
        return Path(explicit)
    if VERIFICATION.get('socketPath'):
        return SETTINGS.path(VERIFICATION['socketPath'])
    runtime = os.environ.get('XDG_RUNTIME_DIR', '')
    if os.path.isabs(runtime):
        return Path(runtime) / 'zhaoyue-sv.sock'
    return None


def _check_private_socket(path):
    path = Path(path)
    info = path.lstat()
    if not stat.S_ISSOCK(info.st_mode):
        raise OSError(f'声纹服务路径不是 Unix 套接字: {path}')
    if info.st_uid != os.getuid() or (info.st_mode & 0o077):
        raise PermissionError(f'声纹服务套接字权限不安全: {path}')
    return str(path)


def _recv_exact(sock, size):
    buf = bytearray()
    while len(buf) < size:
        chunk = sock.recv(size - len(buf))
        if not chunk:
            raise ConnectionError('声纹服务连接中断')
        buf.extend(chunk)
    return bytes(buf)


def health(sock_path, timeout=2.0):
    target = _check_private_socket(sock_path)
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as conn:
        conn.settimeout(timeout)
        conn.connect(target)
        conn.sendall(struct.pack('<I', 0))
        status, length = struct.unpack('<BI', _recv_exact(conn, 5))
        if length > 4096:
            raise RuntimeError('声纹健康响应过长')
        body = _recv_exact(conn, length) if length else b''
        if status != 0:
            raise RuntimeError(body.decode('utf-8', 'replace') or '声纹服务不可用')
        data = json.loads(body.decode('utf-8'))
        if not isinstance(data, dict) or data.get('ok') is not True:
            raise RuntimeError('声纹服务未就绪')
        return data


def wait_ready(sock_path, timeout=30.0):
    deadline = time.monotonic() + timeout
    last_error = None
    while True:
        try:
            info = health(sock_path, timeout=min(2.0, max(0.2, deadline - time.monotonic())))
            if info.get('model') != MODEL_NAME or info.get('dim') != EMBED_DIM:
                raise RuntimeError('声纹服务模型或维度与注册模板不符')
            return info
        except (OSError, ValueError, RuntimeError, ConnectionError) as exc:
            last_error = exc
            if time.monotonic() >= deadline:
                raise RuntimeError(f'等待声纹服务就绪超时: {last_error}') from exc
            time.sleep(0.25)


class RemoteSpeakerExtractor:
    """Thread-safe persistent-connection client returning L2-normalized embeddings."""

    def __init__(self, sock_path, *, timeout=5.0, expected_dim=EMBED_DIM):
        self.sock_path = Path(sock_path)
        self.timeout = float(timeout)
        self.expected_dim = expected_dim
        self._lock = threading.Lock()
        self._conn = None

    def _close_locked(self):
        if self._conn is not None:
            try:
                self._conn.close()
            except OSError:
                pass
            self._conn = None

    def close(self):
        with self._lock:
            self._close_locked()

    def _ensure_conn_locked(self):
        if self._conn is not None:
            return self._conn
        target = _check_private_socket(self.sock_path)
        conn = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        try:
            conn.settimeout(self.timeout)
            conn.connect(target)
        except OSError:
            conn.close()
            raise
        self._conn = conn
        return conn

    def embedding(self, samples):
        arr = np.ascontiguousarray(samples, dtype='<f4')
        if arr.ndim != 1 or len(arr) < int(0.35 * RATE):
            raise ValueError('声音太短，请说一整句')
        if len(arr) > MAX_SAMPLES:
            raise ValueError('音频超出 30 秒上限')
        if not np.isfinite(arr).all():
            raise ValueError('音频包含无效采样值')
        payload = arr.tobytes()
        header = struct.pack('<I', len(payload))
        with self._lock:
            last_exc = None
            for attempt in range(2):
                try:
                    conn = self._ensure_conn_locked()
                    conn.sendall(header)
                    conn.sendall(payload)
                    status, length = struct.unpack('<BI', _recv_exact(conn, 5))
                    if (status == 0 and length != self.expected_dim * 4) or length > 4096:
                        self._close_locked()
                        raise RuntimeError(f'声纹响应长度异常: {length}')
                    body = _recv_exact(conn, length) if length else b''
                    if status != 0:
                        msg = body.decode('utf-8', 'replace') or '声纹提取失败'
                        raise ValueError(msg)
                    vec = np.frombuffer(body, dtype='<f4').copy()
                    norm = float(np.linalg.norm(vec))
                    if not np.isfinite(vec).all() or not 0.98 <= norm <= 1.02:
                        raise RuntimeError('声纹向量数值异常')
                    return (vec / max(norm, 1e-9)).astype(np.float32, copy=False)
                except (OSError, ConnectionError) as exc:
                    self._close_locked()
                    last_exc = exc
                    if attempt == 0:
                        continue
                    raise RuntimeError(f'声纹服务连接失败: {exc}') from exc
            raise RuntimeError(f'声纹服务调用失败: {last_exc}')
