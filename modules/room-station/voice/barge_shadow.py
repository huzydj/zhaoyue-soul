"""Observe a possible earlier hold. No playback, authorization or RPC callbacks."""
from collections import deque
from dataclasses import dataclass
from functools import lru_cache
import json
import os
from queue import Full, Queue
import secrets
import threading
import time

import numpy as np
import sherpa_onnx as so

from wake import MODELS, RATE, VAD_WINDOW, unit
from room_settings import CAPTURE_DEVICE, ROOM_ARRAY as ARRAY, SPEAKER

FILE = 'zhaoyue-b3-shadow.json'
MAX_DELAY_MS = 256  # One regular prefix-check interval.


def _save(runtime, stats):
    """Only the worker writes this bounded, per-process summary in the user's tmpfs."""
    directory = os.open(runtime, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        info = os.fstat(directory)
        if info.st_uid != os.getuid() or info.st_mode & 0o077:
            return
        temp = '.' + FILE + '.' + secrets.token_hex(8)
        fd = os.open(temp, os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, 0o600, dir_fd=directory)
        try:
            with os.fdopen(fd, 'w', encoding='ascii') as output:
                json.dump(stats, output, separators=(',', ':'))
                output.write('\n')
            os.replace(temp, FILE, src_dir_fd=directory, dst_dir_fd=directory)
        except OSError:
            os.unlink(temp, dir_fd=directory)
            raise
    finally:
        os.close(directory)


def _mix(blocks, right):
    # Some Silero builds stop one sample before the last complete frame. Do not
    # assume an offset or extend the already trimmed right-channel window.
    stereo = np.frombuffer(b''.join(blocks), '<i2').reshape(-1, 2)
    for end in (len(stereo), len(stereo) - 1):
        if end >= len(right):
            pair = stereo[end - len(right):end].astype(np.float32) / 32768
            if np.array_equal(pair[:, 1], right):
                return pair.mean(axis=1)
    return None


def _extractor():
    config = so.SpeakerEmbeddingExtractorConfig(model=str(MODELS / 'speaker.onnx'), num_threads=1)
    return so.SpeakerEmbeddingExtractor(config)


def _predict(model, samples, profiles, threshold):
    stream = model.create_stream()
    stream.accept_waveform(RATE, samples)
    stream.input_finished()
    if not model.is_ready(stream):
        raise ValueError('short shadow window')
    vector = unit(model.compute(stream))
    if not np.isfinite(vector).all():
        raise ValueError('invalid shadow vector')
    return any(float(np.dot(profile, vector)) >= threshold for profile in profiles)


@dataclass
class _Candidate:
    origin: int
    result: str = 'ineligible'
    test_ms: int | None = None
    hold_ms: int | None = None
    elapsed_ms: int | None = None
    ready_ns: int = 0
    cutoff_ns: int = 0

    def age(self, offset):
        return max(0, offset - self.origin) * 1000 // RATE


class _Worker:
    """A single low-priority model, one in-flight window, bounded metadata queue."""

    def __init__(self, runtime):
        self.runtime = runtime
        self.jobs = Queue(maxsize=16)
        self.slot = threading.BoundedSemaphore(1)
        self.stats = dict(playbacks=0, candidates=0, eligible=0, compared=0, would_hold=0,
                          late=0, skipped=0, recent=[])
        self.model = None
        threading.Thread(target=self._run, name='room-b3-shadow', daemon=True).start()

    def post(self, fn, *args):
        try:
            self.jobs.put_nowait((fn, args))
            return True
        except Full:
            return False

    def _run(self):
        try:
            os.nice(5)
        except OSError:
            pass
        try:
            self.model = _extractor()
        except Exception:
            pass
        self.stats['model_ready'] = self.model is not None
        while True:
            fn, args = self.jobs.get()
            try:
                fn(*args)
            except Exception:
                pass  # A failed side observation cannot affect the live capture.
            finally:
                del args  # No waveform or profile reference while the worker is idle.
                self.jobs.task_done()

    def playback(self):
        self.stats['playbacks'] += 1
        _save(self.runtime, self.stats)

    def compare(self, candidate, started, blocks, right, profiles, threshold):
        try:
            candidate.result = 'error'
            if candidate.cutoff_ns or time.monotonic_ns() - started >= MAX_DELAY_MS * 1_000_000:
                candidate.result = 'late'
                return
            mixed = _mix(blocks, right)
            if mixed is None:
                candidate.result = 'unaligned'
                return
            passed = _predict(self.model, mixed, profiles, threshold)
            candidate.result = 'would_hold' if passed else 'no_hold'
        finally:
            candidate.ready_ns = time.monotonic_ns()
            candidate.elapsed_ms = (candidate.ready_ns - started) // 1_000_000
            self.slot.release()

    def report(self, candidate, end_ms, outcome):
        # FIFO order places this after any comparison for the same utterance.
        result = candidate.result
        if result in ('would_hold', 'no_hold') and (
                candidate.ready_ns >= candidate.cutoff_ns or candidate.elapsed_ms >= MAX_DELAY_MS):
            result = 'late'
        stats = self.stats
        stats['candidates'] += 1
        stats['eligible'] += int(candidate.test_ms is not None)
        stats['compared'] += int(result in ('would_hold', 'no_hold'))
        stats['would_hold'] += int(result == 'would_hold')
        stats['late'] += int(result == 'late')
        stats['skipped'] += int(result in ('busy', 'error', 'unaligned', 'backlog', 'unavailable'))
        stats['recent'].append(dict(result=result, outcome=outcome, test_ms=candidate.test_ms,
                                    elapsed_ms=candidate.elapsed_ms, hold_ms=candidate.hold_ms, end_ms=end_ms))
        del stats['recent'][:-64]
        _save(self.runtime, stats)


@lru_cache(maxsize=1)
def _worker(runtime):
    return _Worker(runtime)


class Shadow:
    """Collect only from active array playback. No reference to the live classifier."""

    @classmethod
    def enabled(cls, collecting):
        return (not collecting and os.environ.get('ROOM_B3_SHADOW') == '1' and
                os.environ.get('ROOM_MIC', CAPTURE_DEVICE) == os.environ.get('ROOM_SPEAKER', SPEAKER) == ARRAY and
                os.path.isabs(os.environ.get('XDG_RUNTIME_DIR', '')))

    def __init__(self):
        self.worker = _worker(os.environ['XDG_RUNTIME_DIR'])
        self.worker.post(self.worker.playback)
        self.blocks = deque(maxlen=int(2.5 * RATE) // VAD_WINDOW + 2)
        self.current = None
        self.backlog = False

    def begin(self, origin, offset):
        self.finish(offset, 'aborted')
        self.current = _Candidate(origin)

    def check(self, offset, right, profiles, threshold, session, recorder):
        candidate = self.current
        if candidate is None or candidate.test_ms is not None:
            return
        candidate.test_ms = candidate.age(offset)
        if session is not None and session.cursor - recorder.cursor >= MAX_DELAY_MS * RATE // 1000:
            self.backlog = True
        if self.backlog:
            candidate.result = 'backlog'
        elif self.worker.model is None:
            candidate.result = 'unavailable'
        else:
            candidate.result = 'busy'
            if self.worker.slot.acquire(blocking=False):
                if not self.worker.post(self.worker.compare, candidate, time.monotonic_ns(), tuple(self.blocks),
                                        right, profiles, threshold):
                    self.worker.slot.release()

    def cutoff(self, hold=None):
        if self.current:
            if hold is not None:
                self.current.hold_ms = self.current.age(hold)
            self.current.cutoff_ns = self.current.cutoff_ns or time.monotonic_ns()

    def finish(self, offset, outcome):
        candidate, self.current = self.current, None
        if candidate:
            candidate.cutoff_ns = candidate.cutoff_ns or time.monotonic_ns()
            self.worker.post(self.worker.report, candidate, candidate.age(offset), outcome)
