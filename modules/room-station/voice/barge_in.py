"""Collect an interruption from the array while a room reply is playing."""
import os
import subprocess
import threading
import uuid
from collections import deque

import numpy as np
import sherpa_onnx as so

from barge_shadow import Shadow
from rpc import ROOM_FOLLOW_FLOOR, ROOM_MATCH_FLOOR, probe
from session_audio import left_samples, mono_samples
from room_settings import capture_device
from wake import FOLLOW_SECONDS, MATCH, MODELS, PROFILE_SLOTS, RATE, additional_profile, load_profile


WINDOW = 512
LOOKBACK = 10  # 320 ms before Silero's speech start.
MIN_VOICE = int(1.25 * RATE)
MIN_TRIAL_VOICE = int(.40 * RATE)
MATCH_INTERVAL = 8 * WINDOW
END_SILENCE = .45
# A live Silero prefix can still contain the endpoint silence. Don't pause
# on a borderline score until there is room for at least MIN_VOICE of speech.
HOLD_AFTER = MIN_VOICE + int(END_SILENCE * RATE)
HOLD_SCORE = .50  # Playback control only. Never used to issue speaker proof.
MAX_SPEECH_SECONDS = 15
TRIAL_PRE_ROLL_WINDOWS = 4 * RATE // WINDOW
TRIAL_TAIL = int(1.5 * RATE)


def aligned_speech(left, right):
    # AEC can delay the left channel. Shorten a short lead only with strong
    # zero-lag agreement over the most recent 96 ms. This is a timing check,
    # never an identity score. Unknown timing keeps the full onset.
    if len(left) < 3 or len(right) < 3:
        return False
    a = np.concatenate((left[-3], left[-2], left[-1]))
    b = np.concatenate((right[-3], right[-2], right[-1]))
    energy = np.linalg.norm(a) * np.linalg.norm(b)
    return energy > 0 and abs(a @ b) >= .8 * energy


def playback_window(start, near, offset, history, recent):
    """Return the trim inside the VAD segment and the retained STT pre-roll."""
    # Keep room for a soft onset even when the conference VAD fires late.
    # For a long playback-only prefix, bound the lead relative to near speech.
    lead = LOOKBACK * WINDOW
    if near - start > 2 * lead:
        first = near - lead
    elif aligned_speech(history, recent):
        first = max(0, start - lead)
    else:
        return 0, lead
    # A short burst can fit entirely in STT pre-roll. Only advance through
    # contiguous, digitally muted conference blocks. A missing block, noise
    # or even one quiet near-end sample ends the cut for both consumers.
    for i, block in enumerate(history):
        end = offset - (len(history) - i - 1) * WINDOW
        if end <= first:
            continue
        if end - WINDOW > first or first >= near or np.any(block):
            break
        first = min(near, end)
    return max(0, first - start), max(0, start - first)


def open_duplex_capture():
    device = capture_device()
    return subprocess.Popen(
        ['arecord', '-q', '-D', device, '-c2', '-r16000', '-f', 'S16_LE', '-t', 'raw',
         '--period-time=20000', '--buffer-time=120000'],
        stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
    )


def voice_detector():
    config = so.VadModelConfig()
    config.silero_vad.model = str(MODELS / 'silero_vad.onnx')
    config.silero_vad.min_speech_duration = .20
    config.silero_vad.min_silence_duration = END_SILENCE
    config.silero_vad.max_speech_duration = MAX_SPEECH_SECONDS
    config.sample_rate = RATE
    config.num_threads = 1
    return so.VoiceActivityDetector(config, buffer_size_in_seconds=20)


def owner_profiles(main):
    # A usable primary profile is required, as in the normal wake path.
    primary = load_profile(main)
    profiles = [primary]
    for slot in PROFILE_SLOTS:
        try:
            profiles.append(load_profile(additional_profile(main, slot), primary.shape))
        except (OSError, EOFError, ValueError):
            continue
    return profiles


class BargeIn:
    """Playback-scoped mic with early ducking and local speaker confirmation.

    Callbacks run on the capture thread. A prefix can only hold playback.
    Normal conversation commits an interruption at a verified endpoint.
    """

    def __init__(self, template, engine, *, on_duck, on_interrupt, on_hold=None, capture_trial=None,
                 match_threshold=MATCH, verify_channel='right', wait_threshold=None, min_wait_sec=.85):
        if not ROOM_MATCH_FLOOR <= match_threshold <= 1:
            raise ValueError('打断声纹门槛超出房间允许范围')
        if verify_channel not in ('right', 'left'):
            raise ValueError('无效的打断验声声道')
        self.match_threshold = match_threshold
        self.wait_threshold = match_threshold if wait_threshold is None else wait_threshold
        if not ROOM_FOLLOW_FLOOR <= self.wait_threshold <= 1:
            raise ValueError('等待期补充声纹门槛超出允许范围')
        self.min_wait_sec = float(min_wait_sec)
        self.verify_channel = verify_channel
        self.template = template
        self.engine = engine
        self.on_duck = on_duck
        self.on_hold = on_hold
        self.holding = False
        self.on_interrupt = on_interrupt
        self.capture_trial = capture_trial
        self.recorder = None
        self.worker = None
        self.closing = threading.Event()
        self.finished = threading.Event()
        self._interrupted = threading.Event()
        self.captured = None
        self.probe_parent = self.probe_turn = None
        self.playing = threading.Event()
        self.playing.set()
        self.session_audio = self.start_sample = self.next_sample = None
        self.on_waiting = None

    @property
    def interrupted(self):
        return self._interrupted.is_set()

    @property
    def trial_active(self):
        return self.capture_trial is not None and self.capture_trial.active

    def __enter__(self):
        # Pin the mode before opening the mic, including the first pre-roll frames.
        collecting = self.trial_active
        try:
            if self.session_audio is not None:
                if collecting:
                    self.session_audio.close()
                    self.finished.set()
                    return self
                self.recorder = self.session_audio.open(channels=2, start=self.start_sample)
                probe('wait_open', self.probe_parent)
            else:
                self.recorder = open_duplex_capture()
        except OSError:
            probe('duplex_unavailable', self.probe_parent)
            print('XVF3800 双工采集不可用，本轮继续播报。', flush=True)
            self.finished.set()
            return self
        self.worker = threading.Thread(target=self._run, args=(collecting,), name='room-barge-in', daemon=True)
        self.worker.start()
        return self

    def take(self, timeout=MAX_SPEECH_SECONDS + 1):
        captured = self.take_with_auth(timeout)
        return captured[0] if captured else None

    def take_with_auth(self, timeout=MAX_SPEECH_SECONDS + 1):
        if not self.interrupted or not self.finished.wait(timeout):
            return None
        captured, self.captured = self.captured, None
        if captured and captured[1] is None and not self.trial_active:
            return None
        return captured

    def close(self):
        self.closing.set()
        if self.recorder and self.recorder.poll() is None:
            self.recorder.terminate()
        if self.worker:
            self.worker.join(timeout=1)
            if self.worker.is_alive() and self.recorder.poll() is None:
                self.recorder.kill()
                self.worker.join(timeout=1)
        self.captured = None

    def __exit__(self, *_):
        self.close()

    def _score(self, samples, profiles):
        try:
            vector = self.engine.embedding(np.asarray(samples, dtype=np.float32))
        except ValueError:
            return None
        if not np.isfinite(vector).all():
            return None
        score = max(float(np.dot(profile, vector)) for profile in profiles)
        return min(1., score) if np.isfinite(score) else None

    def _release(self):
        self.on_duck(False)
        if self.holding:
            self.holding = False
            self.on_hold(False)
            if not self.interrupted:
                probe('barge_resume' if self.playing.is_set() else 'wait_resume',
                      self.probe_turn, parent=self.probe_parent)

    def _stop_reply(self):
        if not self.interrupted and not self.closing.is_set():
            self._interrupted.set()
            self.on_interrupt()
            if self.playing.is_set():
                probe('barge_stop', self.probe_turn, parent=self.probe_parent)

    def _run(self, collecting):
        recorder = self.recorder
        try:
            self._collect(recorder, voice_detector(), voice_detector(), collecting)
        except (OSError, RuntimeError, ValueError):
            if not self.closing.is_set():
                probe('duplex_unavailable', self.probe_parent)
                print('XVF3800 双工采集中断，本轮结束。', flush=True)
        finally:
            try:
                self._release()
            finally:
                try:
                    if recorder.poll() is None:
                        recorder.terminate()
                    try:
                        recorder.wait(timeout=.5)
                    except subprocess.TimeoutExpired:
                        recorder.kill()
                        recorder.wait()
                    recorder.stdout.close()
                finally:
                    self.finished.set()

    def _collect(self, recorder, detector, conference_detector, collecting):
        # Silero exposes the segment start and samples before the endpoint.
        # Retain recent input so STT also receives speech immediately before it.
        recent = deque(maxlen=LOOKBACK * 3)
        # Cover pre-roll, a short playback burst and VAD confirmation latency.
        left_history = deque(maxlen=(MAX_SPEECH_SECONDS + 4) * RATE // WINDOW
                             if self.verify_channel == 'left' else LOOKBACK * 3 + RATE // WINDOW)
        offset = 0
        segment_start = None
        trim = 0
        next_match = MIN_VOICE
        pre_roll = np.empty(0, dtype=np.float32)

        def slice_left(start_pos, end_pos):
            if self.verify_channel != 'left' or not left_history or end_pos <= start_pos:
                return None
            hist_start = offset - len(left_history) * WINDOW
            if start_pos < hist_start or end_pos > offset:
                return None
            i0, off0 = divmod(start_pos - hist_start, WINDOW)
            length = end_pos - start_pos
            blocks = (off0 + length + WINDOW - 1) // WINDOW
            from itertools import islice
            chunk = np.concatenate(list(islice(left_history, i0, i0 + blocks)))
            return chunk[off0:off0 + length]
        archive_audio = deque(maxlen=TRIAL_PRE_ROLL_WINDOWS)
        recording = None
        recording_start = 0
        tail_until = None
        outcome = 'partial'
        captured = None
        conference_start = conference_end = 0
        waiting = not collecting and self.on_waiting is not None and not self.playing.is_set()
        playback_vad = detector
        # The two playback VADs see only real stereo, including a short onset
        # that may straddle the first write. Never carry a mixed proof across it.
        handoff = deque(maxlen=2 * LOOKBACK)
        if waiting:
            detector = voice_detector()
            wait_remaining = FOLLOW_SECONDS * RATE
            probe('wait_ready', self.probe_parent)

        profiles = None if collecting else owner_profiles(self.template)
        shadow_enabled = Shadow.enabled(collecting)
        shadow = None

        try:
            while not self.closing.is_set():
                data = handoff.popleft() if handoff and not waiting else recorder.stdout.read(WINDOW * 4)
                if self.closing.is_set() or collecting != self.trial_active:
                    return
                if len(data) != WINDOW * 4:
                    if captured is not None:
                        return
                    raise OSError('short duplex capture')
                # Bound waiting to the normal follow window. Never join samples
                # across a long tool wait, receipt recovery or device gap.
                if waiting and self.playing.is_set():
                    if segment_start is not None:
                        self._release()
                        handoff.clear()
                    handoff.append(data)
                    data = handoff.popleft()
                    waiting = False
                    detector = playback_vad
                    segment_start = None
                    offset = 0
                    recent.clear()
                    left_history.clear()
                if waiting:
                    wait_remaining -= WINDOW
                    if wait_remaining < 0 and segment_start is None:
                        if wait_remaining >= -WINDOW:
                            probe('wait_expired', self.probe_parent)
                        handoff.clear()
                        continue
                    handoff.append(data)
                offset += WINDOW
                if collecting:
                    archive_audio.append(data)
                    if recording is not None:
                        recording.append(data)
                if tail_until is not None and offset >= tail_until:
                    recording.close(outcome)
                    recording = tail_until = None
                    if captured is not None or not self.trial_active:
                        return
                if captured is not None:
                    continue  # Keep the real trailing context without extending the submitted speech.

                if shadow_enabled and not waiting and self.playing.is_set():
                    if shadow is None:
                        try:
                            shadow = Shadow()
                        except Exception:
                            shadow_enabled = False
                    if shadow:
                        shadow.blocks.append(data)

                if waiting:
                    # No playback to suppress yet. Match the configured follow channel.
                    extract = left_samples if self.verify_channel == 'left' else mono_samples
                    samples = extract(data).astype(np.float32) / 32768
                else:
                    # During playback require near speech on the conference channel.
                    conference, samples = (np.frombuffer(data, '<i2').reshape(-1, 2).T
                                           .astype(np.float32, order='C') / 32768)
                    left_history.append(conference)
                    conference_detector.accept_waveform(conference)
                    while not conference_detector.empty():
                        near = conference_detector.front
                        conference_start, conference_end = near.start, near.start + len(near.samples)
                        conference_detector.pop()
                    if conference_detector.is_speech_detected():
                        near = conference_detector.current_segment
                        conference_start, conference_end = near.start, near.start + len(near.samples)
                recent.append(samples)
                detector.accept_waveform(samples)
                if detector.is_speech_detected():
                    voice = detector.current_segment
                    confirmed = waiting or (conference_start < voice.start + len(voice.samples)
                                 and voice.start < conference_end)
                    if segment_start != voice.start and confirmed:
                        if segment_start is not None:
                            self._release()
                        segment_start = voice.start
                        # ASR can start on far-end playback before the near speaker
                        # joins it. Bound the lead once and use the same boundary
                        # for prefix checks, proof and transcription.
                        trim, extra_lead = ((0, LOOKBACK * WINDOW) if collecting or waiting else
                                            playback_window(voice.start, conference_start, offset, left_history, recent))
                        next_match = MIN_VOICE
                        buffer = np.concatenate(recent)
                        boundary = max(0, min(len(buffer), voice.start - offset + len(buffer)))
                        pre_roll = buffer[max(0, boundary - extra_lead):boundary]
                        self.on_duck(True)
                        if waiting and self.on_hold:
                            self.holding = True
                            self.on_hold(True)
                        if shadow:
                            shadow.begin(voice.start + trim, offset)
                        if not collecting:
                            self.probe_turn = uuid.uuid4()
                            probe('wait_hold' if waiting else 'duck', self.probe_turn, parent=self.probe_parent,
                                  lag_ms=max(0, offset - voice.start - trim) * 1000 // RATE)
                            if trim:
                                probe('barge_trim', self.probe_turn, lag_ms=trim * 1000 // RATE)
                        if collecting:
                            tail_until = None
                            if recording is None:
                                initial = b''.join(archive_audio)
                                frames = len(initial) // 4
                                recording_start = offset - frames
                                recording = self.capture_trial.open('barge', 2, initial, trigger_sample=frames)
                                outcome = 'partial'
                                if recording is None or not self.trial_active:
                                    return
                    if segment_start == voice.start and not self.interrupted:
                        available = len(voice.samples) - trim
                        if collecting and len(voice.samples) >= MIN_TRIAL_VOICE:
                            self._stop_reply()
                        elif (not collecting and not waiting and self.on_hold and not self.holding
                              and available >= next_match):
                            # Pause without cancelling the stream. The endpoint
                            # still has to pass its own independent check.
                            speech = voice.samples[-min(available, int(2.5 * RATE)):]
                            if self.verify_channel == 'left':
                                seg_end = voice.start + len(voice.samples)
                                speech = slice_left(seg_end - len(speech), seg_end)
                            next_match = available + MATCH_INTERVAL
                            score = self._score(speech, profiles) if speech is not None and len(speech) >= MIN_VOICE else None
                            required = HOLD_SCORE if available >= HOLD_AFTER else MATCH
                            if score is not None and score >= required and not self.closing.is_set():
                                self.holding = True
                                self.on_hold(True)
                                if shadow:
                                    shadow.cutoff(hold=offset)
                                probe('barge_hold', self.probe_turn, parent=self.probe_parent)
                            elif (shadow and available >= HOLD_AFTER and score is not None and score < HOLD_SCORE
                                  and conference_detector.is_speech_detected() and not self.closing.is_set()):
                                # No result flows back to the detector, audio or proof.
                                try:
                                    shadow.check(offset, speech, profiles, HOLD_SCORE, self.session_audio, recorder)
                                except Exception:
                                    shadow_enabled = False
                                    shadow = None
                while not detector.empty():
                    final = detector.front
                    if final.start != segment_start:
                        detector.pop()
                        continue
                    speech = np.array(final.samples, dtype=np.float32)
                    end = final.start + len(speech)
                    speech = speech[trim:]
                    detector.pop()
                    if shadow:
                        shadow.cutoff()
                    probe('endpoint', self.probe_turn, lag_ms=max(0, offset - end) * 1000 // RATE)
                    if recording is not None:
                        recording.mark_speech(max(0, final.start - recording_start), end - recording_start)
                        tail_until = end + TRIAL_TAIL
                        outcome = 'not-verified' if len(speech) >= MIN_TRIAL_VOICE else 'short'
                    bypass = collecting and len(speech) >= MIN_TRIAL_VOICE
                    if waiting:
                        handoff.clear()
                        if self.playing.is_set():
                            break
                    minimum = int(self.min_wait_sec * RATE) if waiting else MIN_VOICE
                    threshold = self.wait_threshold if waiting else self.match_threshold
                    verify_speech = speech
                    if not waiting and self.verify_channel == 'left':
                        # Never authorize right-channel playback echo if the AEC history has a gap.
                        left_end = slice_left(final.start + trim, end)
                        if left_end is not None:
                            verify_speech = left_end
                        elif not collecting:
                            verify_speech = np.empty(0, np.float32)
                    score = self._score(verify_speech, profiles) if not collecting and len(verify_speech) >= minimum else None
                    verified = score is not None and score >= threshold
                    if not collecting:
                        probe('speech_span', self.probe_turn, lag_ms=len(verify_speech) * 1000 // RATE)
                        verdict = 'short' if len(verify_speech) < minimum else 'verified' if verified else 'rejected'
                        probe(verdict, self.probe_turn)
                        if shadow:
                            shadow.finish(offset, verdict)
                    if bypass or verified:
                        if not waiting and self.verify_channel == 'left':
                            left_full = slice_left(max(0, final.start + trim - extra_lead), end)
                            full = left_full if left_full is not None else verify_speech
                        else:
                            full = np.concatenate((pre_roll, speech))
                        pcm = (np.clip(full, -1, 1) * 32767).astype('<i2').tobytes()
                        auth = None if bypass else {'verified': True, 'score': score,
                                                   'threshold': threshold,
                                                   'mode': 'follow' if waiting else 'barge'}
                        if self.session_audio is not None:
                            self.next_sample = recorder.cursor - (offset - end)
                        if waiting:
                            if self.closing.is_set() or self.trial_active:
                                return
                            prepared = self.on_waiting(pcm, auth, self.probe_turn)
                            if self.closing.is_set() or self.trial_active:
                                return
                            if prepared is None or self.playing.is_set():
                                self._release()
                                segment_start, self.next_sample = None, None
                                recorder.skip_to_live()
                                wait_remaining = -WINDOW
                                break
                            pcm, auth = prepared
                            probe('wait_commit', self.probe_turn, parent=self.probe_parent)
                        self._stop_reply()
                        if not self.closing.is_set() and self.interrupted:
                            captured = (pcm, auth)
                            outcome = 'accepted'
                        if recording is None:
                            return
                        break
                    segment_start = None
                    self._release()
                    probe('unduck', self.probe_turn)
        finally:
            if shadow:
                shadow.finish(offset, 'aborted')
            if recording is not None:
                if tail_until is None and segment_start is not None:
                    recording.mark_speech(max(0, segment_start - recording_start), offset - recording_start)
                recording.close(outcome)
            if not self.closing.is_set() and collecting == self.trial_active:
                self.captured = captured
