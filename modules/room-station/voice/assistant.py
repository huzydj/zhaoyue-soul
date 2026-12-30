"""Wake, dialogue and playback for the room."""
import argparse
import errno
import http.client
import json
import os
import select
import signal
import subprocess
import sys
import tempfile
import termios
import threading
import time
from datetime import datetime
from pathlib import Path

import numpy as np
import requests

import rpc
from wake import MATCH, PROFILE_SLOTS, REPEAT_PROMPT, Trial, additional_profile
from wake_words import WAKE_KEYS, WAKE_NAMES, spoken_key, wake_names_text

from room_settings import (BRAIN, ROOM_ARRAY, SETTINGS, TEMPLATE, V2_TEMPLATE, VERIFICATION, VOICE,
                           capture_device, enabled, playback_device, playback_levels)

ARRAY_PLAYBACK_GAIN, DEFAULT_PLAYBACK_GAIN, DUCK_RATIO = playback_levels(VOICE)
DUPLEX_PERIOD = 960 * 2 * 2  # 20 ms at 48 kHz, stereo S16_LE.
SILENT_PERIOD = bytes(DUPLEX_PERIOD)
CANDIDATE_TIMEOUT = 16  # One 15 s Silero segment plus endpoint and matching time.
RETRYABLE = (REPEAT_PROMPT, '未确认主人', '这一句太短', '本轮等待结束', '确认超时')


def use_array_wake():
    return capture_device() == ROOM_ARRAY


class EmbeddingWarmup:
    """Room host only. Never give the loader a transcript or a client credential."""
    def __init__(self):
        self.next_check = 0.
        self.worker = None

    @staticmethod
    def _gpu_resident():
        if os.environ.get('FISH_BGE_GPU') == '0':
            return False
        try:
            import brain2b
            # Same private-socket ownership, mode and /health checks as room intent.
            address = SETTINGS.path(os.environ.get('FISH_BGE_SOCKET') or VOICE.get('embeddingSocket'),
                                    f'/run/user/{os.getuid()}/zhaoyue-bge.sock')
            brain2b.health(address, timeout=.15)
            return True
        except (ImportError, OSError, RuntimeError, ValueError, http.client.HTTPException):
            return False

    @staticmethod
    def _local(load):
        # Plain HTTPConnection ignores proxy configuration and follows no redirects.
        connection = http.client.HTTPConnection('127.0.0.1', 11434, timeout=8 if load else 1)
        try:
            if load:
                connection.request('POST', '/api/embed', b'{"model":"bge-m3","input":[]}',
                                   {'Content-Type': 'application/json'})
            else:
                connection.request('GET', '/api/ps')
            response = connection.getresponse()
            if response.status != 200:
                raise OSError('local model unavailable')
            return json.loads(response.read(65536))
        finally:
            connection.close()

    def _check(self, turn):
        start = time.monotonic()
        event = 'warm_failed'
        try:
            if self._gpu_resident():
                event = 'warm_resident'
                return
            models = self._local(False)['models']
            if not isinstance(models, list):
                return
            for model in models:
                if model.get('name') in ('bge-m3', 'bge-m3:latest'):
                    expiry = model.get('expires_at')
                    if not expiry or datetime.fromisoformat(expiry).timestamp() > time.time() + 30:
                        event = 'warm_resident'
                        return
            rpc.probe('warm_start', turn)
            reply = self._local(True)
            if reply.get('model') in ('bge-m3', 'bge-m3:latest') and reply.get('embeddings') == []:
                event = 'warm_ready'
        except (OSError, http.client.HTTPException, ValueError, AttributeError, KeyError,
                TypeError, RecursionError, OverflowError):
            pass
        finally:
            rpc.probe(event, turn, lag_ms=int((time.monotonic() - start) * 1000))

    def schedule(self, trial):
        # Only the main room loop schedules work, including the fallback after
        # a verified first question with no early listening feedback.
        now = time.monotonic()
        if (trial.collecting or trial.probe_turn is None or now < self.next_check or
                (self.worker is not None and self.worker.is_alive())):
            return
        self.next_check = now + 30
        self.worker = threading.Thread(target=self._check, args=(trial.probe_turn,),
                                       name='room-embedding-warmup', daemon=True)
        try:
            self.worker.start()
        except RuntimeError:
            rpc.probe('warm_failed', trial.probe_turn)


def usb_pcm(pcm, *, gain=DEFAULT_PLAYBACK_GAIN, ducked=False):
    if ducked:
        gain *= DUCK_RATIO
    return (np.frombuffer(pcm, '<i2').astype(np.float32) * gain).astype('<i2')


class Speaker:
    """Hold one ALSA process from first audio until drain or cancellation."""
    def __init__(self, avatar, on_started=None, probe_turn=None):
        self.avatar = avatar
        self.probe_turn = probe_turn
        self.device = playback_device()
        self.gain = ARRAY_PLAYBACK_GAIN if self.device == ROOM_ARRAY else DEFAULT_PLAYBACK_GAIN
        self.process = None
        self.playing = False
        self.tail = b''
        self.previous = None
        self.on_started = on_started
        self.ducked = threading.Event()
        self.cut = threading.Event()
        self._gate = threading.Condition()
        self._held = False
        self._candidate_until = None

    def set_duck(self, active):
        with self._gate:
            if active and not self.cut.is_set():
                self.ducked.set()
                if not self.playing:
                    self._held = True
                if self._candidate_until is None:
                    self._candidate_until = time.monotonic() + CANDIDATE_TIMEOUT
            else:
                self.ducked.clear()
                self._candidate_until = None
                self._held = False
                self._gate.notify_all()

    def set_hold(self, active):
        """Pause the reply cursor. Only a verified interruption cancels the stream."""
        if not self.on_started:
            return
        with self._gate:
            self._held = active and not self.cut.is_set()
            if self._held and self._candidate_until is None:
                self._candidate_until = time.monotonic() + CANDIDATE_TIMEOUT
            elif not self._held and not self.ducked.is_set():
                self._candidate_until = None
            self._gate.notify_all()

    def _wait_for_candidate(self, fd=None):
        # During playback preserve the next PCM block and keep ALSA clocked.
        # After drain, even a ducked candidate may still be reaching its endpoint.
        deadline = self._candidate_until
        if not self.on_started or deadline is None or (fd is not None and not self._held):
            return
        self.avatar.set_mouth(0.)
        next_period = time.monotonic()
        while True:
            with self._gate:
                if self._candidate_until != deadline or self.cut.is_set() or (fd is not None and not self._held):
                    return
                now = time.monotonic()
                if now >= deadline:
                    self.set_duck(False)
                    return
                if fd is None or next_period > now:
                    until = deadline if fd is None else min(deadline, next_period)
                    self._gate.wait(until - now)
                    continue
            if not self._write_block(fd, SILENT_PERIOD):
                return
            next_period = max(next_period + .020, time.monotonic())

    def interrupt(self):
        # Called on the capture thread. The playback thread still owns the pipe.
        self.cut.set()
        self.set_duck(False)
        process = self.process
        if process and process.poll() is None:
            process.kill()
            rpc.probe('player_cut', self.probe_turn)

    def __enter__(self):
        return self

    def write_mono(self, chunk):
        # The bridge supplies 24 kHz signed little-endian mono. Preserve both the
        # partial sample and the previous sample across arbitrary network chunks.
        pcm = self.tail + chunk
        complete = len(pcm) & ~1
        self.tail = pcm[complete:]
        if not complete:
            return
        mono = np.frombuffer(pcm, '<i2', count=complete // 2).astype(np.int32)
        # Interpolate 2:1, then duplicate into left/right before the final gain.
        doubled = np.empty(len(mono) * 2, dtype='<i2')
        first = mono[0] if self.previous is None else self.previous
        doubled[0] = (first + mono[0]) // 2
        doubled[2::2] = (mono[:-1] + mono[1:]) // 2
        doubled[1::2] = mono
        self.previous = mono[-1]
        self.write_stereo(doubled.repeat(2).tobytes())

    def write_stereo(self, pcm):
        if self.cut.is_set():
            return
        if self.process is None:
            cmd = ['aplay', '-q', '-D', self.device,
                   '-t', 'raw', '-f', 'S16_LE', '-r48000', '-c2', '--buffer-time=80000',
                   '--start-delay=20000']
            if self.on_started:
                cmd.append('--period-time=20000')
            self.process = subprocess.Popen(cmd, stdin=subprocess.PIPE, bufsize=0,
                                            pipesize=4096 if self.on_started else -1)
            os.set_blocking(self.process.stdin.fileno(), False)
        fd = self.process.stdin.fileno()
        block = DUPLEX_PERIOD if self.on_started else 4 * DUPLEX_PERIOD
        for start in range(0, len(pcm), block):
            self._wait_for_candidate(fd)
            if self.cut.is_set():
                return
            samples = usb_pcm(memoryview(pcm)[start:start + block], gain=self.gain,
                              ducked=self.ducked.is_set())
            if not self._write_block(fd, samples):
                return
            if not self.playing:
                self.playing = True
                if self.on_started:
                    self.on_started()
                rpc.probe('player_write', self.probe_turn)
                self.avatar.speaking(True)
            amplitude = samples.astype(np.float32) / 32768
            self.avatar.set_mouth(min(1., float(np.sqrt(np.mean(amplitude ** 2))) * 36))

    def _write_block(self, fd, samples):
        data = memoryview(samples).cast('B')
        while data:
            if self.cut.is_set():
                return False
            if not select.select([], [fd], [], 4)[1]:
                raise RuntimeError('房间播放器写入超时')
            try:
                data = data[os.write(fd, data):]
            except BrokenPipeError:
                if self.cut.is_set():
                    return False
                raise
        return True

    def stop(self):
        self.set_duck(False)
        if self.process:
            if self.process.poll() is None:
                self.process.kill()
            self.process.stdin.close()
            self.process.wait()
        if self.playing:
            self.playing = False
            if self.cut.is_set():
                rpc.probe('player_cut_done', self.probe_turn)
            self.avatar.speaking(False)
        self.tail = b''

    def __exit__(self, exc_type, *_):
        try:
            if exc_type is None and self.tail and not self.cut.is_set():
                raise ValueError('房间音频结尾缺少半个样本')
            if self.process and not self.process.stdin.closed and exc_type is None:
                self.process.stdin.close()
                if self.process.wait(timeout=5) and not self.cut.is_set():
                    raise RuntimeError('房间音频未完成播放，请核对输出设备')
                self._wait_for_candidate()
                if exc_type is None and not self.cut.is_set() and self.playing:
                    rpc.probe('player_done', self.probe_turn)
            elif exc_type is None and self.process is None:
                # A text-only reply may finish while the user is still speaking.
                self._wait_for_candidate()
        finally:
            self.stop()


def decode_mp3(mp3):
    ffmpeg = (os.environ.get('ZHAOYUE_FFMPEG_BIN') or os.environ.get('FFMPEG_PATH') or
              SETTINGS.path(VOICE.get('ffmpegPath'), 'ffmpeg'))
    return subprocess.run(
        [str(ffmpeg), '-nostdin', '-loglevel', 'error', '-f', 'mp3', '-i', 'pipe:0',
         '-vn', '-ac', '2', '-ar', '48000', '-f', 's16le', 'pipe:1'],
        input=mp3, stdout=subprocess.PIPE, check=True, timeout=30).stdout


def play(mp3, avatar):
    with Speaker(avatar) as speaker:
        speaker.write_stereo(decode_mp3(mp3))


def confirm(timeout):
    # Ignore Enter pressed during recording (or kept in the terminal from the last turn).
    termios.tcflush(sys.stdin.fileno(), termios.TCIFLUSH)
    print('本句已匹配。按回车发送，输入其他内容丢弃。20 秒内有效。', flush=True)
    ready, _, _ = select.select([sys.stdin], [], [], timeout)
    return bool(ready) and sys.stdin.readline() == '\n'


def check_foreground():
    if not sys.stdin.isatty():
        return
    try:
        foreground_group = os.tcgetpgrp(sys.stdin.fileno())
    except OSError as exc:
        # IDE and remote execution consoles can provide an attached PTY without
        # Unix job control. The CLI still requires a TTY and a bounded session.
        if exc.errno == errno.ENOTTY:
            return
        raise
    if foreground_group != os.getpgrp():
        raise RuntimeError('终端已转入后台，房间语音已关闭。')


def capture(trial, mode, deadline, avatar=None, *, follow_seconds=None):
    check_foreground()
    if follow_seconds is None:
        trial.begin(mode)
    else:
        trial.begin(mode, follow_seconds=follow_seconds)
    last = None
    while True:
        check_foreground()
        state = trial.status()
        if state['state'] != last:
            last = state['state']
            print(last.removesuffix(' · 确认后发送'), flush=True)
            if last == '听到了，请说话' and state.get('wake_word'):
                print(f'唤醒词命中 · {state["wake_word"]}', flush=True)
                if getattr(trial, 'warmup', None):
                    trial.warmup.schedule(trial)
            if avatar and last == '听到了，请说话':
                avatar.set_state('listening')
            elif avatar and last == '可以接着说':
                avatar.set_state('listening')
            elif avatar and last.startswith(REPEAT_PROMPT):
                avatar.set_state('retry')
        if time.monotonic() >= deadline:
            trial.stop()
            trial.worker.join(timeout=2)
            return None
        if not state['active']:
            return state
        trial.worker.join(.08)


def wake_hint():
    names = wake_names_text(filter(None, WAKE_NAMES))
    return f'可用唤醒词 {names}' if names else '请使用配置的唤醒词'


def enroll(trial):
    if trial.template.exists():
        raise ValueError('已有主人声纹，可直接运行 listen。需要重新录入时请运行 assistant.py enroll --refresh。')
    print('请坐在平常使用麦克风的位置。每次提示后用本组的说话方式说一句 4–8 秒的话，句末停顿。')
    while not trial.template.exists():
        input(f'准备第 {len(trial.parts) + 1}/3 次录入，按回车开始。')
        state = capture(trial, 'enroll', time.monotonic() + 40)
        if state is None:
            raise RuntimeError('录入超时，请重试')
        if not (state['enrolled'] or state['state'].startswith(('已录', '与先前样本', *RETRYABLE))):
            raise RuntimeError(state['state'])
    print(f'主人声纹已就绪。运行 listen 开始监听。{wake_hint()}。')


def refresh_enrollment(template):
    # Stage the new enrollment beside the old one so an incomplete recording
    # leaves the existing profile usable, and publication is atomic.
    template.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix='.enroll-', dir=template.parent) as directory:
        trial = Trial(Path(directory) / template.name)
        try:
            enroll(trial)
            os.replace(trial.template, template)
        finally:
            trial.stop()


def speak_turn(trial, avatar, utterance, *, live, barge_in, playback, log_dialogue,
               pre_transcribed=None, allow_continuation=None):
    raw, voice_auth = utterance
    turn = getattr(trial, 'probe_turn', None)
    brain_socket = getattr(trial, 'brain_socket', None)
    turn_meta = {}
    if getattr(trial, '_close_after_reply', False):
        trial._close_after_reply = False
    detector = None
    cancellation = rpc.StreamCancellation() if barge_in else None
    shared = getattr(trial, 'session_audio', None) if live and barge_in else None
    start = getattr(trial, 'next_sample', None)
    if shared is not None:
        trial.next_sample = None
    accepted = threading.Event()
    parent = None

    def on_accepted(request):
        nonlocal parent
        parent = request
        accepted.set()

    def valid_capture():
        return (not detector.trial_active and not detector.closing.is_set() and
                detector.recorder is not None and shared.retained(shared.cursor))

    def prepare(pcm, proof, candidate):
        # Keep each utterance's proof, session and transcription separate.
        def active():
            return valid_capture() and not detector.playing.is_set() and not cancellation.cancelled

        try:
            if accepted.wait(1) and active():
                if brain_socket is None:
                    return rpc.prepare_supplement(pcm, proof, candidate, parent, active)
                return rpc.prepare_supplement(pcm, proof, candidate, parent, active, brain_socket=brain_socket)
        except (OSError, RuntimeError, ValueError, KeyError, requests.RequestException):
            pass
        rpc.probe('wait_skip', candidate, parent=turn)
        return None

    def interrupt():
        speaker.interrupt()
        cancellation.cancel()

    def start_detector():
        nonlocal detector
        if detector is not None:
            detector.playing.set()
            return
        from barge_in import BargeIn
        detector = BargeIn(trial.template, trial.engine, on_duck=speaker.set_duck,
                           on_hold=speaker.set_hold, on_interrupt=interrupt,
                           capture_trial=trial.capture_trial, match_threshold=trial.match_threshold)
        if getattr(trial, 'prefer_left', False):
            detector.verify_channel = 'left'
        if getattr(trial, 'follow_threshold', trial.match_threshold) != trial.match_threshold:
            detector.wait_threshold = trial.follow_threshold
        if getattr(trial, 'min_follow_sec', .85) != .85:
            detector.min_wait_sec = trial.min_follow_sec
        detector.probe_parent = turn
        if shared is not None:
            detector.session_audio = shared
            detector.start_sample = start
            detector.on_waiting = prepare
            detector.playing.clear()
        detector.__enter__()

    avatar.set_state('thinking')
    try:
        with Speaker(avatar, on_started=start_detector if barge_in else None, probe_turn=turn) as speaker:
            warmup = getattr(trial, 'warmup', None) if live else None
            if shared is not None or warmup:
                rpc.require_verified(voice_auth)
            if warmup:
                warmup.schedule(trial)
            if shared is not None:
                start_detector()
            voice_turn_extra = {}
            if brain_socket is not None or pre_transcribed is not None:
                voice_turn_extra['brain_socket'] = brain_socket
                voice_turn_extra['turn_meta'] = turn_meta
                if pre_transcribed is not None:
                    voice_turn_extra['pre_transcribed'] = pre_transcribed
                allow = (live and pre_transcribed is None and bool(brain_socket)) if allow_continuation is None else bool(allow_continuation)
                if allow:
                    voice_turn_extra['allow_continuation'] = True
            try:
                heard, reply, mp3, notice = rpc.voice_turn(
                    raw, voice_auth=voice_auth, on_caption=avatar.set_caption, on_pcm=speaker.write_mono, stop_playback=speaker.stop,
                    cancellation=cancellation, end_phrases=rpc.END_PHRASES if live else (),
                    ignore_wake_name=True, probe_turn=turn, on_accepted=on_accepted,
                    valid_capture=valid_capture if shared is not None else None,
                    **voice_turn_extra,
                )
            except (rpc.WakeNameOnly, rpc.IncompleteUtterance):
                if shared is not None:
                    trial.next_sample = start
                raise
            except rpc.VoiceInterrupted:
                mp3 = b''
            else:
                if log_dialogue:
                    display = SETTINGS.display
                    name = display.get('assistantName') if isinstance(display, dict) else None
                    label = name.strip() if isinstance(name, str) else ''
                    print(f'听到“{heard}”\n{label or "伙伴"}：{reply or "（安静）"}', flush=True)
                if notice:
                    raise RuntimeError(notice)
            if mp3 and barge_in:
                speaker.write_stereo(decode_mp3(mp3))
                mp3 = b''
        if detector and detector.interrupted:
            print('已打断播报，接着听这句', flush=True)
            avatar.set_state('listening')
            captured = detector.take_with_auth(timeout=15)
            if captured:
                if shared is not None:
                    boundary = detector.next_sample if captured[1]['mode'] == 'barge' else shared.cursor
                    if not valid_capture() or not shared.retained(boundary):
                        raise ValueError('采音已中断，请重新唤醒')
                    trial.next_sample = boundary
                trial.probe_turn = getattr(detector, 'probe_turn', None)
            return captured
        if mp3:
            playback(mp3, avatar)
        if shared is not None:
            trial.next_sample = shared.cursor
        if live and accepted.is_set() and getattr(trial, 'follow_recheck', False):
            trial.completed_reply(voice_auth)
        if turn_meta.get('close_after_reply'):
            trial._close_after_reply = True
        print('本轮播放结束', flush=True)
        return None
    finally:
        if detector:
            detector.close()


def listen(trial, avatar, *, deadline, hands_free=False, once=False, approve=confirm, playback=play,
           live=False, barge_in=False, log_dialogue=True):
    if not trial.template.is_file():
        raise ValueError('尚未录入主人声纹。请在配置的 Python 环境中按声纹后端完成录入。')
    print(f'{wake_hint()}。稍停后说一句完整的话。Ctrl+C 随时关闭。', flush=True)
    follow = False
    raw = None
    pending_text = None
    allow_cont = None
    review_pending = trial.capture_trial if live and getattr(trial.capture_trial, 'active', False) else None
    try:
        while time.monotonic() < deadline:
            if raw is None:
                pending_text = None
                allow_cont = None
                if review_pending is not None and not review_pending.active:
                    try:
                        from review_capture import generate
                    except ImportError:
                        print('房间试录已结束，下一轮恢复逐句验声对话。', flush=True)
                    else:
                        try:
                            _, count = generate(review_pending.session_dir)
                            print(f'房间试录已结束，下一轮恢复逐句验声对话，回听页已收录 {count} 段。', flush=True)
                        except (OSError, ValueError):
                            print('下一轮恢复逐句验声对话。回听页生成失败，可稍后从试录目录重建。', file=sys.stderr, flush=True)
                    review_pending = None
                if not follow:
                    avatar.set_state('idle')
                state = capture(trial, 'follow' if follow else 'wake', deadline, avatar)
                follow = False
                if state is None:
                    break
                if not state['matched']:
                    if state['state'].startswith(RETRYABLE):
                        continue
                    raise RuntimeError(state['state'])
                if not hands_free and not approve(min(20, max(0, deadline - time.monotonic()))):
                    trial.stop()
                    print('本句已丢弃。', flush=True)
                    continue
                check_foreground()
                if time.monotonic() >= deadline:
                    break
                try:
                    raw = trial.take_with_auth()
                except ValueError as exc:
                    print(f'本句已丢弃 · {exc}', flush=True)
                    continue
            # Trial audio has no speaker proof. Never send it to the transcriber,
            # conversation, avatar captions, or playback, even across expiry.
            if raw[1] is None or (live and getattr(trial.capture_trial, 'active', False)):
                raw = None
                pending_text = None
                allow_cont = None
                follow = live and bool(getattr(trial.capture_trial, 'active', False))
                if once:
                    return
                continue
            try:
                if pending_text is None and allow_cont is None:
                    raw = speak_turn(trial, avatar, raw, live=live, barge_in=barge_in,
                                     playback=playback, log_dialogue=log_dialogue)
                else:
                    raw = speak_turn(trial, avatar, raw, live=live, barge_in=barge_in,
                                     playback=playback, log_dialogue=log_dialogue,
                                     pre_transcribed=pending_text, allow_continuation=allow_cont)
                pending_text = None
                allow_cont = None
                if raw is None and getattr(trial, '_close_after_reply', False):
                    trial._close_after_reply = False
                    follow = False
                    print('已自然道别，回到等待唤醒', flush=True)
                else:
                    if getattr(trial, '_close_after_reply', False):
                        trial._close_after_reply = False
                    follow = live
            except rpc.IncompleteUtterance as partial:
                print('检测到话没说完，等待续说…', flush=True)
                avatar.set_state('listening')
                cont_deadline = min(deadline, time.monotonic() + 18)
                state = capture(trial, 'follow', cont_deadline, avatar, follow_seconds=4.5)
                # A long VAD segment may exhaust just this continuation window.
                # Keep the verified first utterance and the server's outer loop alive.
                if state is None and time.monotonic() >= deadline:
                    break
                merged_raw, merged_text = (b'', partial.voice_auth), partial.heard
                if state is not None and state['matched']:
                    try:
                        cont = trial.take_with_auth()
                    except ValueError:
                        cont = None
                    if cont is not None:
                        if cont[1] is None or (live and getattr(trial.capture_trial, 'active', False)):
                            raw = None
                            pending_text = None
                            allow_cont = None
                            follow = live and bool(getattr(trial.capture_trial, 'active', False))
                            if once:
                                return
                            continue
                        try:
                            tail = rpc.transcribe_pcm(cont[0], probe_turn=getattr(trial, 'probe_turn', None))
                        except (OSError, RuntimeError, ValueError, KeyError, requests.RequestException):
                            tail = ''
                        if tail and spoken_key(tail) not in WAKE_KEYS:
                            hard_end = rpc.ends_conversation(tail, rpc.END_PHRASES if live else ())
                            if not hard_end and live and getattr(trial, 'brain_socket', None):
                                import brain2b
                                hard_end = brain2b.is_hard_mute(tail)
                            if hard_end:
                                avatar.set_caption('user', tail)
                                rpc.probe('exit', getattr(trial, 'probe_turn', None))
                                raw = None
                                pending_text = None
                                allow_cont = None
                                follow = False
                                print('已结束续聊，回到等待唤醒', flush=True)
                                if once:
                                    return
                                continue
                            sep = '' if partial.heard.endswith(('，', ',', '、', '…', ' ')) else '，'
                            merged_text = f'{partial.heard}{sep}{tail}'
                            merged_score = min(partial.voice_auth['score'], cont[1]['score'])
                            if merged_score >= partial.voice_auth['threshold']:
                                merged_auth = {**partial.voice_auth, 'score': merged_score}
                            else:
                                merged_auth = {
                                    'verified': True,
                                    'mode': 'follow',
                                    'threshold': min(partial.voice_auth['threshold'], cont[1]['threshold']),
                                    'score': merged_score,
                                }
                            merged_raw = (cont[0], merged_auth)
                elif state is not None and not state['state'].startswith(RETRYABLE):
                    rpc.probe('failed', getattr(trial, 'probe_turn', None))
                    if once:
                        raise RuntimeError(state['state'])
                    raw = None
                    pending_text = None
                    allow_cont = None
                    follow = False
                    print(f'本轮结束 · {state["state"]}', file=sys.stderr, flush=True)
                    continue
                raw = merged_raw
                pending_text = merged_text
                allow_cont = False
                continue
            except rpc.ConversationEnded:
                raw = None
                pending_text = None
                allow_cont = None
                follow = False
                print('已结束续聊，回到等待唤醒', flush=True)
            except rpc.WakeNameOnly:
                raw = None
                pending_text = None
                allow_cont = None
                follow = live
                print('已听到称呼，可以接着说', flush=True)
                continue
            except (ValueError, RuntimeError, OSError, requests.RequestException, subprocess.SubprocessError) as exc:
                rpc.probe('failed', getattr(trial, 'probe_turn', None))
                if once:
                    raise
                raw = None
                pending_text = None
                allow_cont = None
                follow = False
                print(f'本轮结束 · {exc}', file=sys.stderr, flush=True)
            if once:
                return
        if once:
            raise RuntimeError('本次监听已到时，未完成对话。')
        print('本次监听已到时。', flush=True)
    finally:
        trial.stop()
        avatar.set_state('idle')


def parse_options(argv=None):
    """Resolve the same options for offline checks and live operation before opening devices."""
    parser = argparse.ArgumentParser(description='房间语音助手')
    commands = parser.add_subparsers(dest='command', required=True)
    enrollment = commands.add_parser('enroll', help='录入本人三段语音，保存本地声纹')
    enrollment_mode = enrollment.add_mutually_exclusive_group()
    enrollment_mode.add_argument('--refresh', action='store_true', help='三段都成功后替换本机主声纹')
    enrollment_mode.add_argument('--add-profile', type=int, choices=PROFILE_SLOTS,
                                 help='补录一组本人在另一种说话状态下的声纹')
    enrollment_mode.add_argument('--refresh-profile', type=int, choices=PROFILE_SLOTS,
                                 help='三段都成功后替换指定的附加声纹')
    session = commands.add_parser('listen', help='在本终端显式开启一段唤醒会话')
    session.add_argument('--hands-free', action='store_true', help='本次限时会话内，逐句声纹匹配后自动发送')
    session.add_argument('--minutes', type=int, default=10, metavar='1..30')
    session.add_argument('--once', action='store_true', help='完成一轮对话即退出')
    daemon = commands.add_parser('serve', help='作为用户服务使用 XVF3800 常驻唤醒和续聊')
    daemon.add_argument('--no-barge-in', action='store_true', help='播放期间暂停拾音，保留常驻唤醒和续聊')
    daemon.add_argument('--match-threshold', type=float, default=VERIFICATION.get('matchThreshold', MATCH), help='常驻首问和打断的整句声纹门槛')
    daemon.add_argument('--follow-threshold', type=float, default=VERIFICATION.get('followThreshold'), help='常驻续聊的整句声纹门槛（默认与首问相同）')
    daemon.add_argument('--follow-seconds', type=int, default=VERIFICATION.get('followSeconds', 10), help='播完后的续聊等待秒数')
    daemon.add_argument('--min-wake-sec', type=float, default=VERIFICATION.get('minWakeSec', 1.25), help='首问最短有效语音秒数')
    daemon.add_argument('--min-follow-sec', type=float, default=VERIFICATION.get('minFollowSec', .85), help='续聊最短有效语音秒数')
    daemon.add_argument('--speaker-backend', choices=('campplus', 'eres2netv2'), default=VERIFICATION.get('backend', 'campplus'),
                        help='声纹后端：campplus（默认本机 CPU）或 eres2netv2（GPU Unix Socket）')
    daemon.add_argument('--speaker-socket', type=Path, default=None, help='GPU 声纹服务的私有 Unix Socket 路径')
    daemon.add_argument('--array-channel', choices=('mix', 'left'), default=VOICE.get('arrayChannel', 'mix'),
                        help='XVF3800 声纹与转写主声道：mix（默认混音）或 left（左路 AEC 波束）')
    daemon.add_argument('--brain-socket', type=Path, default=None, help='本地 2B 小脑服务的私有 Unix Socket 路径')
    args = parser.parse_args(argv)
    if args.command != 'serve' and not sys.stdin.isatty():
        parser.error('请在交互终端前台启动，例如 SSH 使用 -t')
    if args.command == 'listen' and not 1 <= args.minutes <= 30:
        parser.error('--minutes 必须在 1 到 30 之间')
    if args.command != 'serve':
        args.match_threshold = args.follow_threshold = MATCH
        args.follow_seconds, args.min_wake_sec, args.min_follow_sec = 10, 1.25, .85
        args.speaker_backend, args.array_channel = 'campplus', 'mix'
    elif args.follow_threshold is None:
        args.follow_threshold = args.match_threshold

    def check_number(name, value, low, high):
        if type(value) not in (int, float) or not low <= value <= high:
            parser.error(f'{name} 必须在 {low} 至 {high} 之间')

    check_number('--match-threshold', args.match_threshold, rpc.ROOM_MATCH_FLOOR, 1)
    check_number('--follow-threshold', args.follow_threshold, rpc.ROOM_FOLLOW_FLOOR, 1)
    if type(args.follow_seconds) is not int or not 5 <= args.follow_seconds <= 30:
        parser.error('--follow-seconds 必须是 5 到 30 之间的整数')
    check_number('--min-wake-sec', args.min_wake_sec, .50, 3.0)
    check_number('--min-follow-sec', args.min_follow_sec, .40, 3.0)
    if args.speaker_backend not in ('campplus', 'eres2netv2') or args.array_channel not in ('mix', 'left'):
        parser.error('请指定有效的 speakerVerification.backend 和 arrayChannel')
    args.sv_socket = None
    args.template = TEMPLATE
    if args.speaker_backend == 'eres2netv2':
        import sv_client
        args.sv_socket = args.speaker_socket or sv_client.default_socket_path()
        if args.sv_socket is None:
            parser.error('使用 eres2netv2 后端时必须提供 --speaker-socket 或设置 XDG_RUNTIME_DIR')
        args.template = V2_TEMPLATE
    if args.command == 'serve':
        for key in ('bargeIn', 'waitForSupplement'):
            if key in VOICE and not isinstance(VOICE[key], bool):
                parser.error(f'room.voice.{key} 必须是布尔值')
    args.array_wake = args.command == 'serve' and use_array_wake()
    # Simultaneous capture and playback require this card's own AEC reference.
    same_array = playback_device() == ROOM_ARRAY and args.array_wake
    args.barge_in = same_array and VOICE.get('bargeIn', True) and not args.no_barge_in
    args.supplement = enabled('ROOM_B2_WAIT', VOICE.get('waitForSupplement'))
    return args


def main():
    args = parse_options()
    sv_socket = args.sv_socket
    prefer_left = args.array_channel == 'left'

    def interrupted(signum, frame):
        raise KeyboardInterrupt

    signal.signal(signal.SIGHUP, interrupted)
    signal.signal(signal.SIGTERM, interrupted)
    capture_trial = None
    if args.command == 'serve':
        from capture_trial import CaptureTrial
        capture_trial = CaptureTrial.load(SETTINGS.capture_trial_root(args.speaker_backend))
    trial = Trial(args.template, retry_after_wake=True, match_threshold=args.match_threshold,
                  follow_threshold=args.follow_threshold, min_wake_sec=args.min_wake_sec,
                  min_follow_sec=args.min_follow_sec, follow_seconds=args.follow_seconds,
                  sv_socket=sv_socket, prefer_left=prefer_left,
                  array_wake=args.array_wake,
                  capture_trial=capture_trial)
    try:
        check_foreground()
        if args.command == 'enroll':
            if args.refresh:
                refresh_enrollment(TEMPLATE)
            elif args.refresh_profile:
                target = additional_profile(TEMPLATE, args.refresh_profile)
                if not target.is_file():
                    raise ValueError('这组附加声纹尚未录入，请用 --add-profile')
                refresh_enrollment(target)
            elif args.add_profile:
                if not TEMPLATE.is_file():
                    raise ValueError('请先录入主声纹')
                target = additional_profile(TEMPLATE, args.add_profile)
                if target.exists():
                    raise ValueError('这组附加声纹已经录过')
                trial = Trial(target)
                enroll(trial)
            else:
                enroll(trial)
        elif args.command == 'listen':
            mode = '每句声纹匹配后自动发送' if args.hands_free else '每句声纹匹配后按回车确认'
            print(f'已开启 {args.minutes} 分钟前台会话，{mode}。', flush=True)
            from avatar_feedback import RoomAvatar
            avatar = RoomAvatar()
            try:
                listen(trial, avatar, deadline=time.monotonic() + args.minutes * 60,
                       hands_free=args.hands_free, once=args.once)
            finally:
                avatar.close()
        else:
            barge_in = args.barge_in
            if sv_socket is not None:
                import sv_client
                info = sv_client.wait_ready(sv_socket, timeout=25)
                print(f'GPU 声纹后端就绪 · {info.get("model")} ({info.get("device")}) · 声道 {"左路 AEC" if prefer_left else "混音"}', flush=True)
            if args.brain_socket is not None or enabled('ROOM_BRAIN2B', BRAIN.get('enabled')):
                import brain2b
                brain_sock = args.brain_socket or brain2b.default_socket_path()
                if brain_sock is not None:
                    trial.brain_socket = brain_sock
                    try:
                        brain2b.health(brain_sock, timeout=1.5)
                        threading.Thread(target=brain2b.warmup, args=(brain_sock,),
                                         name='room-brain2b-warmup', daemon=True).start()
                        print(f'本地 2B 小脑就绪 · {brain_sock.name}（自然收尾 / 半句续等 / 等待期附和过滤）', flush=True)
                    except (OSError, RuntimeError, ValueError) as exc:
                        print(f'本地 2B 小脑暂未就绪，已启用 fail-open 降级 · {exc}', flush=True)
            if trial.array_wake and enabled('ROOM_B4_WARM_BGE', VOICE.get('warmEmbedding')):
                trial.warmup = EmbeddingWarmup()
            if args.supplement and not barge_in:
                print('未启用同阵列打断，等待期补充和桌宠借用房间麦克风不可用。', flush=True)
            if barge_in and args.supplement:
                from session_audio import SessionAudio
                trial.session_audio = SessionAudio(channel_mode='left' if prefer_left else 'mix')
                print('XVF3800 会话共用采音，普通对话等待期间可补充，逐句独立验声', flush=True)
            from avatar_feedback import RoomAvatar
            avatar = RoomAvatar()
            ptt_server = None
            try:
                # Muting wake during desktop-local capture/playback works with
                # any microphone. Only lending room PCM requires SessionAudio.
                try:
                    import desktop_ptt
                    ptt_server = desktop_ptt.start(trial)
                except (ImportError, OSError, RuntimeError) as err:
                    print(f'桌宠语音协调不可用，房间语音继续运行 · {err}', flush=True)
                print(f'房间语音常驻，续聊 {args.follow_seconds}s 已开启，语音打断{"已开启" if barge_in else "已关闭"}', flush=True)
                if trial.collecting:
                    expires = datetime.fromtimestamp(capture_trial.expires_at).astimezone().isoformat(timespec='seconds')
                    print(f'房间试录仅在本机采集，不转写或对话，{expires} 自动停止。', flush=True)
                if trial.array_wake and not trial.collecting:
                    print('称呼静默候选，声纹匹配后显示聆听，首问与续聊均需验声', flush=True)
                    if trial.follow_recheck:
                        print('普通续聊已启用限时起音和重说复核，复核通过不能写提醒', flush=True)
                if barge_in:
                    from barge_in import HOLD_SCORE
                    print(f'插话可逆暂停 {HOLD_SCORE:.2f}，句末通过才停播，否则复播', flush=True)
                print(f'首问/打断门槛 {args.match_threshold:.2f}（≥{args.min_wake_sec:.2f}s），续聊门槛 {args.follow_threshold:.2f}（≥{args.min_follow_sec:.2f}s）', flush=True)
                listen(trial, avatar, deadline=float('inf'), hands_free=True, live=True,
                       barge_in=barge_in, log_dialogue=False)
            finally:
                if ptt_server is not None:
                    ptt_server.shutdown()
                    ptt_server.server_close()
                    Path(ptt_server.server_address).unlink(missing_ok=True)
                avatar.close()
    except KeyboardInterrupt:
        print('\n已关闭房间语音。')
    except (ValueError, RuntimeError, OSError, EOFError, requests.RequestException, subprocess.SubprocessError) as exc:
        parser.exit(1, f'房间语音 · {exc}\n')
    finally:
        trial.stop()
        if trial.worker:
            # Let native wake/VAD calls return before the interpreter tears down.
            trial.worker.join(timeout=5)
        if trial.engine and hasattr(trial.engine, 'close'):
            trial.engine.close()


if __name__ == '__main__':
    main()
