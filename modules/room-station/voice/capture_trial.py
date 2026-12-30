"""管理房间常驻服务的 48 小时本机试录。试录音频只供本机回听，不转写、不进入主人会话。"""
import argparse
import fcntl
import json
import math
import os
import shutil
import sys
import tempfile
import time
import uuid
import wave
from datetime import datetime, timezone
from pathlib import Path

from room_settings import SETTINGS


SAMPLE_RATE = 16000
MAX_SECONDS = 45
TRIAL_SECONDS = 48 * 60 * 60
DEFAULT_ROOT = SETTINGS.capture_trial_root()


def timestamp(value):
    return datetime.fromtimestamp(value, timezone.utc).isoformat(timespec='milliseconds')


def private_output(path):
    return os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), 'wb')


def write_metadata(path, data):
    with private_output(path) as output:
        output.write((json.dumps(data, ensure_ascii=False, indent=2) + '\n').encode())
        output.flush()
        os.fsync(output.fileno())


class CaptureTrial:
    def __init__(self, session_dir, started_at, expires_at):
        self.session_dir = session_dir
        self.started_at = started_at
        self.expires_at = expires_at
        self.failed = False

    @classmethod
    def load(cls, root):
        try:
            marker = json.loads((root / 'trial.json').read_text(encoding='utf-8'))
            name = marker['session']
            started, expires = float(marker['started_at']), float(marker['expires_at'])
            if (not name.startswith('trial-') or Path(name).name != name or
                    not math.isfinite(started) or not math.isfinite(expires) or
                    expires != started + TRIAL_SECONDS or not (root / name).is_dir()):
                raise ValueError('invalid trial marker')
        except FileNotFoundError:
            return None
        except (OSError, KeyError, ValueError, TypeError, AttributeError):
            print('试录状态无法读取，本机试录未启用。常规对话仍需逐句验声。', file=sys.stderr, flush=True)
            return None
        return cls(root / name, started, expires)

    @property
    def active(self):
        if self.failed or not self.started_at <= time.time() < self.expires_at:
            return False
        try:
            return self.session_dir.is_dir() and not (self.session_dir / 'stopped').exists()
        except OSError:
            self.fail()
            return False

    def fail(self):
        if self.failed:
            return
        self.failed = True
        try:
            self.stop()
        except OSError:
            pass
        print('无法写入本机试录，已停止采集。常规对话仍需逐句验声。', file=sys.stderr, flush=True)

    def stop(self):
        try:
            with private_output(self.session_dir / 'stopped') as marker:
                marker.write(timestamp(time.time()).encode())
        except FileExistsError:
            pass

    def open(self, mode, channels, initial, *, wake_word=None, trigger_sample):
        if not self.active:
            return None
        return Recording(self, mode, channels, initial, wake_word, trigger_sample)


class Recording:
    def __init__(self, trial, mode, channels, initial, wake_word, trigger_sample):
        if channels not in (1, 2) or len(initial) % (channels * 2):
            raise ValueError('invalid capture frame width')
        if not 0 <= trigger_sample <= len(initial) // (channels * 2):
            raise ValueError('invalid capture trigger offset')
        self.trial = trial
        self.mode = mode
        self.channels = channels
        self.wake_word = wake_word
        self.trigger_sample = trigger_sample
        self.trigger_time = time.time()
        self.pcm = bytearray(initial[:self.max_bytes])
        self.truncated = len(initial) > self.max_bytes
        self.speech_ranges = []
        self.closed = False

    @property
    def max_bytes(self):
        return MAX_SECONDS * SAMPLE_RATE * self.channels * 2

    @property
    def frame_count(self):
        return len(self.pcm) // (self.channels * 2)

    def append(self, raw):
        if self.closed or not self.trial.active:
            return
        if len(raw) % (self.channels * 2):
            raise ValueError('invalid capture frame width')
        available = self.max_bytes - len(self.pcm)
        self.truncated |= len(raw) > available
        self.pcm.extend(raw[:available])

    def mark_speech(self, start, end):
        if not self.closed and end > start:
            self.speech_ranges.append((int(start), int(end)))

    def close(self, outcome):
        if self.closed:
            return
        self.closed = True
        if not self.pcm:
            return
        clip = None
        try:
            clip = Path(tempfile.mkdtemp(prefix='.pending-', dir=self.trial.session_dir))
            with private_output(clip / 'audio.wav') as output:
                with wave.open(output, 'wb') as audio:
                    audio.setparams((self.channels, 2, SAMPLE_RATE, 0, 'NONE', ''))
                    audio.writeframes(self.pcm)
                output.flush()
                os.fsync(output.fileno())
            ranges = [[max(0, start), min(end, self.frame_count)] for start, end in self.speech_ranges
                      if end > 0 and start < self.frame_count]
            write_metadata(clip / 'event.json', {
                'version': 1,
                'audio': 'audio.wav',
                'mode': self.mode,
                'wake_word': self.wake_word,
                'trigger_time': timestamp(self.trigger_time),
                'channels': self.channels,
                'sample_rate': SAMPLE_RATE,
                'frames': self.frame_count,
                'trigger_sample': min(self.trigger_sample, self.frame_count),
                'speech_ranges': ranges,
                'outcome': outcome,
                'truncated': self.truncated,
            })
            name = datetime.fromtimestamp(self.trigger_time, timezone.utc).strftime('%Y%m%dT%H%M%S.%fZ')
            clip.rename(self.trial.session_dir / f'event-{name}-{uuid.uuid4().hex[:8]}')
        except (OSError, wave.Error):
            self.trial.fail()
        finally:
            if clip is not None:
                shutil.rmtree(clip, ignore_errors=True)
            self.pcm.clear()


def start_trial(root):
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    root.chmod(0o700)
    with os.fdopen(os.open(root / '.lock', os.O_RDWR | os.O_CREAT, 0o600), 'rb') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        previous = CaptureTrial.load(root)
        if previous and previous.active:
            raise ValueError('已有一轮试录正在进行。')
        now = time.time()
        day = datetime.fromtimestamp(now, timezone.utc).strftime('%Y%m%dT%H%M%SZ')
        session = root / f'trial-{day}-{uuid.uuid4().hex[:8]}'
        session.mkdir(mode=0o700)
        trial = CaptureTrial(session, now, now + TRIAL_SECONDS)
        with tempfile.TemporaryDirectory(prefix='.marker-', dir=root) as temp:
            marker = Path(temp) / 'trial.json'
            write_metadata(marker, {'session': session.name, 'started_at': trial.started_at, 'expires_at': trial.expires_at})
            marker.replace(root / 'trial.json')
        return trial


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--root', type=Path, default=DEFAULT_ROOT)
    parser.add_argument('command', choices=('start', 'status', 'stop'))
    args = parser.parse_args()
    root = args.root.expanduser()
    try:
        trial = start_trial(root) if args.command == 'start' else CaptureTrial.load(root)
        if trial is None:
            print('暂无试录。')
            return
        if args.command == 'stop':
            trial.stop()
        deadline = datetime.fromtimestamp(trial.expires_at).astimezone().isoformat(sep=' ', timespec='seconds')
        print('试录时间窗有效。常驻服务加载后仅在本机录音，不转写、不对话。' if trial.active else '试录已停止')
        if args.command == 'start' and root == DEFAULT_ROOT:
            print('请重启本实例的房间语音进程，并在日志中确认已进入本机采集模式。')
        print(f'计划截止 {deadline}')
        print(f'已留档 {sum(1 for item in trial.session_dir.glob("event-*") if item.is_dir())} 段')
        print(trial.session_dir)
    except (OSError, ValueError) as exc:
        parser.exit(1, f'房间语音试录 · {exc}\n')


if __name__ == '__main__':
    main()
