"""One XVF3800 capture process, with exclusive readers at sample boundaries."""
import subprocess
import threading

import numpy as np

from wake import RATE, open_microphone


PERIOD = RATE // 50                 # ALSA's 20 ms stereo period
CAPACITY = RATE * 2                # two seconds of volatile lookback
FRAME_BYTES = 4                    # two little-endian signed 16-bit samples
READ_TIMEOUT = 2
GAP = '本轮等待结束 · 采音不连续，请重新唤醒'


def mono_samples(raw):
    """ALSA plug's stereo -> S16_LE mono route, including negative odds."""
    stereo = np.frombuffer(raw, '<i2').reshape(-1, 2)
    return (stereo.sum(axis=1, dtype=np.int32) // 2).astype('<i2')


def left_samples(raw):
    """XVF3800 left (conference AEC auto-beam) channel as S16_LE mono."""
    return np.ascontiguousarray(np.frombuffer(raw, '<i2').reshape(-1, 2)[:, 0], dtype='<i2')


class SessionAudio:
    """Only the pump owns arecord. Closing a reader releases its turn, not ALSA."""

    def __init__(self, *, channel_mode='mix'):
        if channel_mode not in ('mix', 'left'):
            raise ValueError('invalid channel mode')
        self.channel_mode = channel_mode
        self._lifecycle = threading.Lock()
        self._changed = threading.Condition()
        self._source = self._thread = self._reader = None
        self._broken = False
        self._ring = bytearray(CAPACITY * FRAME_BYTES)
        self._first = self._end = 0

    @property
    def cursor(self):
        with self._changed:
            return self._end

    def retained(self, sample):
        """A handoff must still refer to this live device and retained interval."""
        with self._changed:
            return (type(sample) is int and self._source is not None and
                    not self._broken and self._first <= sample <= self._end)

    def open(self, channels=2, start=None):
        """Read from an explicit retained frame, or the live edge if omitted."""
        if channels not in (1, 2):
            raise ValueError('invalid input channel count')
        with self._lifecycle:
            with self._changed:
                if self._reader is not None:
                    raise OSError('麦克风正忙')
                if start is not None and not self.retained(start):
                    raise OSError(GAP)
                broken = self._broken
            if broken:
                self._close()
            with self._changed:
                if self._source is None:
                    self._source = open_microphone(channels=2, fail_on_xrun=True)
                    self._thread = threading.Thread(target=self._pump, args=(self._source,),
                                                    daemon=True, name='room-array')
                    self._thread.start()
                if self._broken or (start is not None and start < self._first):
                    raise OSError(GAP)
                self._first = self._end if start is None else start
                self._reader = _Reader(self, channels, self._first)
                return self._reader

    def _pump(self, source):
        try:
            while True:
                block = source.stdout.read(PERIOD * FRAME_BYTES)
                if len(block) != PERIOD * FRAME_BYTES:
                    return
                with self._changed:
                    if source is not self._source or self._broken:
                        return
                    # A device restart resets the ring index at an aligned boundary.
                    offset = (self._end % CAPACITY) * FRAME_BYTES
                    self._ring[offset:offset + len(block)] = block
                    self._end += PERIOD
                    self._first = max(self._first, self._end - CAPACITY)
                    self._changed.notify_all()
        except (OSError, ValueError):
            pass
        finally:
            with self._changed:
                if source is self._source:
                    self._broken = True
                    self._ring[:] = bytes(len(self._ring))
                    self._changed.notify_all()

    def _read(self, reader, frames):
        with self._changed:
            start = reader.cursor
            stop = start + frames
            ready = self._changed.wait_for(
                lambda: reader is not self._reader or reader.cursor != start or self._broken or stop <= self._end,
                timeout=READ_TIMEOUT + frames / RATE)
            if reader is not self._reader:
                return b''
            if not ready:
                self._broken = True
            if self._broken:
                raise OSError('阵列采音中断')
            if reader.cursor != start or start < self._first:
                raise OSError(GAP)
            offset = (start % CAPACITY) * FRAME_BYTES
            size = frames * FRAME_BYTES
            data = self._ring[offset:offset + size]
            if len(data) < size:
                data.extend(self._ring[:size - len(data)])
            reader.cursor = stop
            return bytes(data)

    def close(self):
        with self._lifecycle:
            self._close()

    def _close(self):
        with self._changed:
            source, thread = self._source, self._thread
            self._source = self._reader = self._thread = None
            self._broken = False
            self._ring[:] = bytes(len(self._ring))
            # Never let a cursor from an earlier device refer to a new frame.
            self._first = self._end = (self._end // PERIOD + 1) * PERIOD
            self._changed.notify_all()
        if source is not None:
            if source.poll() is None:
                source.terminate()
            try:
                source.wait(timeout=.5)
            except subprocess.TimeoutExpired:
                source.kill()
                source.wait(timeout=1)
            thread.join(timeout=1)
            if not thread.is_alive():
                source.stdout.close()


class _Reader:
    """The small process/pipe interface used by Trial and BargeIn."""

    def __init__(self, session, channels, start):
        self._session = session
        self._channels = channels
        self.cursor = start

    @property
    def stdout(self):
        return self

    def ptt_slice(self, start, floor=0, lead=0):
        """Read through the latest 20 ms boundary without moving the wake reader."""
        s = self._session
        with s._changed:
            if s._reader is not self or s._broken:
                raise OSError(GAP)
            end = s._end
            if start is None:
                start = max(s._first, floor, end - lead)
            if not s._first <= start <= end:
                raise OSError(GAP)
            size = (end - start) * FRAME_BYTES
            offset = (start % CAPACITY) * FRAME_BYTES
            raw = s._ring[offset:offset+size]
            if len(raw) < size:
                raw.extend(s._ring[:size - len(raw)])
            return end, raw

    def skip_to_live(self):
        """Abandon one complete candidate. Caller must also reset all VAD state."""
        session = self._session
        with session._changed:
            if session._reader is not self or session._broken:
                raise OSError(GAP)
            self.cursor = session._first = session._end
            session._ring[:] = bytes(len(session._ring))
            session._changed.notify_all()
            return self.cursor

    def read(self, size):
        frames, remainder = divmod(size, self._channels * 2)
        if remainder or not 0 < frames <= CAPACITY:
            raise ValueError('invalid capture read size')
        raw = self._session._read(self, frames)
        if self._channels == 2 or not raw:
            return raw
        if self._session.channel_mode == 'left':
            return left_samples(raw).tobytes()
        return mono_samples(raw).tobytes()

    def poll(self):
        with self._session._changed:
            return None if self is self._session._reader else 0

    def terminate(self):
        with self._session._changed:
            if self is self._session._reader:
                self._session._reader = None
                self._session._changed.notify_all()

    close = kill = terminate

    def wait(self, timeout=None):
        with self._session._changed:
            if not self._session._changed.wait_for(lambda: self is not self._session._reader, timeout):
                raise subprocess.TimeoutExpired('room microphone reader', timeout)
        return 0
