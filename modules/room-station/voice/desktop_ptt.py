"""Arbitrate desktop capture/playback against the room wake loop. No ALSA ownership."""
import base64
import json
import os
from pathlib import Path
import re
import socket
import socketserver
from room_settings import SETTINGS
import threading
import time

LEASE = 2.8
LIMIT = 31.0
LOOKBACK_SECONDS = .30
PLAYBACK_TAIL = .40


def error(status, message):
    return dict(ok=False, status=status, error=message)


class DesktopPTT:
    """An idle reader can accept one desktop claim or yield to room wake.

    Capture on the desktop and speaker playback never read the microphone.
    Only array PTT uses the existing shared reader and returns PCM to the bridge.
    """
    def __init__(self, clock=time.monotonic):
        self.clock = clock
        self.lock = threading.Lock()
        self.reader = self.key = self.phase = None
        self.history = {}
        self.epoch = self.boundary = 0
        self.tail_until = 0
        self.buf = bytearray()

    def idle(self, reader):
        with self.lock:
            self.reader = reader
            self.boundary = getattr(reader, 'cursor', 0)
            return self.epoch

    def leave(self, reader):
        with self.lock:
            if self.reader is reader:
                if self.phase == 'ptt':
                    self._clear()
                self.reader = None

    def _clear(self):
        now = self.clock()
        self.history[self.key] = now + 15
        if self.phase == 'audio_play':
            self.tail_until = now + PLAYBACK_TAIL
        elif self.phase == 'audio_capture':
            # A direct ALSA pipe may still contain part of the last block.
            self.tail_until = max(self.tail_until, now)
        self.key = self.phase = None
        self.buf.clear()
        self.epoch += 1
        self._drop_pending()

    def _drop_pending(self):
        # The array pump can have frames queued beyond the wake reader.
        # A plain arecord pipe is drained every block by step() instead.
        if hasattr(self.reader, 'ptt_slice'):
            self.boundary = self.reader._session.cursor

    def _advance(self):
        if not self.key:
            return
        now = self.clock()
        if now >= self.until or now >= self.limit:
            self._clear()
        elif self.phase == 'ptt':
            try:
                self.pos, block = self.reader.ptt_slice(self.pos)
                self.buf.extend(block)
            except OSError:
                self._clear()

    def step(self, reader, block_size):
        """Called only by the wake loop. Never hold the lock for model or socket I/O."""
        with self.lock:
            self._advance()
            if self.tail_until:
                self._drop_pending()
                if self.clock() >= self.tail_until:
                    self.tail_until = 0
                return self.epoch, True
            stale = hasattr(reader, 'cursor') and reader.cursor - block_size < self.boundary
            return self.epoch, bool(self.key or stale)

    def claim_wake(self, epoch):
        with self.lock:
            if self.reader is None or self.key or self.tail_until or epoch != self.epoch:
                return False
            # While the room verifies, speaks or listens for a follow-up there
            # is no idle reader. Only the next wake loop can admit the desktop.
            self.reader = None
            return True

    def command(self, op, key):
        if not isinstance(key, str) or not re.fullmatch('[0-9a-f]{32}', key):
            return error(400, '无效的音频请求')
        array_ptt = op in ('start', 'ping', 'cancel', 'stop')
        with self.lock:
            self._advance()
            now = self.clock()
            self.history = {k:v for k,v in self.history.items() if v > now}
            same_device = array_ptt == (self.phase == 'ptt')
            if op in ('cancel', 'audio_cancel', 'audio_stop'):
                if key == self.key and same_device:
                    self._clear()
                elif key != self.key:
                    # A cancellation may arrive before its start request.
                    self.history[key] = now + 15
                return dict(ok=True)
            if op in ('start', 'audio_capture', 'audio_play'):
                if key in self.history:
                    return error(409, '本次录音或播放已结束')
                phase = 'ptt' if array_ptt else op
                if self.key == key and self.phase == phase:
                    self.until = now + LEASE
                    return dict(ok=True)
                if self.reader is None or self.key:
                    return error(409, '语音正在使用，请稍后再试')
                if array_ptt:
                    if not hasattr(self.reader, 'ptt_slice'):
                        return error(503, '房间未启用共用麦克风')
                    if self.tail_until:
                        return error(409, '刚刚结束播报，请稍后再试')
                    from session_audio import RATE
                    try:
                        self.pos, start = self.reader.ptt_slice(None, self.boundary, int(LOOKBACK_SECONDS * RATE))
                    except OSError:
                        return error(503, '房间麦克风未就绪')
                    self.buf.extend(start)
                self.key, self.phase = key, phase
                self.epoch += 1
                self.limit = now + LIMIT if array_ptt else float('inf')
                self.until = now + LEASE
                return dict(ok=True)
            if op not in ('ping', 'stop', 'audio_ping'):
                return error(400, '无效操作')
            if key != self.key or not same_device:
                return error(409, '本次录音或播放已结束')
            if op in ('ping', 'audio_ping'):
                self.until = now + LEASE
                return dict(ok=True)
            audio = bytes(self.buf)
            left = self.reader._session.channel_mode == 'left'
            self._clear()
        from session_audio import left_samples, mono_samples
        pcm = (left_samples if left else mono_samples)(audio)
        return dict(ok=True, pcm=base64.b64encode(pcm.tobytes()).decode('ascii'))


class Handler(socketserver.StreamRequestHandler):
    def handle(self):
        self.connection.settimeout(.6)
        try:
            data = json.loads(self.rfile.readline(256))
            if not isinstance(data, dict):
                return
            gate = self.server.gate
            if data.get('op') == 'status':
                with gate.lock:
                    gate._advance()
                    reply = dict(idle=gate.reader is not None, phase=gate.phase,
                                 held=bool(gate.key), tail=bool(gate.tail_until))
            else:
                reply = gate.command(data.get('op'), data.get('id'))
            self.wfile.write(json.dumps(reply).encode()+b'\n')
        except (ValueError, OSError):
            pass


def start(trial):
    runtime = SETTINGS.runtime_dir or Path(os.environ.get('XDG_RUNTIME_DIR') or f'/run/user/{os.getuid()}')
    runtime.mkdir(parents=True, mode=0o700, exist_ok=True)
    path = runtime / 'zhaoyue-ptt.sock'
    if path.is_socket():
        # A second voice process must not steal an active listener.
        with socket.socket(socket.AF_UNIX) as probe:
            probe.settimeout(0.5)
            try:
                probe.connect(str(path))
            except ConnectionRefusedError:
                path.unlink()
            else:
                raise RuntimeError('PTT is already running')
    server = socketserver.UnixStreamServer(str(path), Handler)
    os.chmod(path, 0o600)
    server.gate = DesktopPTT()
    threading.Thread(target=server.serve_forever, daemon=True, name='desktop-ptt').start()
    trial.desktop_ptt = server.gate
    return server
