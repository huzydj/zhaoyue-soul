"""Local wake-word detection, capture, and speaker verification."""
import os
import stat
import subprocess
import tempfile
import threading
import time
import uuid
from collections import deque
from dataclasses import dataclass
from itertools import islice
from pathlib import Path

import numpy as np
import sherpa_onnx as so
from rpc import ROOM_FOLLOW_FLOOR, ROOM_MATCH_FLOOR, probe
from wake_words import KEYWORDS
from room_settings import capture_device, MODELS

BASE = Path(__file__).resolve().parent
RATE = 16000
BLOCK = 1280
MATCH = .65  # Experimental cosine threshold, to be calibrated on the final microphone.
WAKE_LOOKBACK_BLOCKS = 6  # 480 ms before the keyword model reports the wake.
WAKE_FEEDBACK_BLOCKS = 16  # 1.28 s, local display hint only. Never sent to ASR.
QUIET_WAKE_SECONDS = 7  # Wait for one question to start, without extending on rejection.
VAD_WINDOW = 512
VAD_MIN_SPEECH = .25
ASR_LEAD_WINDOWS = 7  # 224 ms of audio before the VAD's estimated speech start.
REPEAT_PROMPT = '请再说一遍'
PROFILE_SLOTS = (1, 2, 3, 4)
FOLLOW_SECONDS = 10
FOLLOW_REFERENCE_SECONDS = 90  # Includes the time spent waiting for and playing the reply.
FOLLOW_RECHECK_MIN = .40
REMINDER_FLOOR = .60
AUDIT_PRE_ROLL = 4 * RATE
AUDIT_POST_ROLL = int(1.5 * RATE)
UNVERIFIED_MIN_VOICE = int(.35 * RATE)


def additional_profile(template, slot):
    return template.with_name(f'{template.stem}-profile-{slot}{template.suffix}')


def load_profile(path, shape=None):
    """Require one normalized embedding. A scaled vector must never inflate cosine scores."""
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as stream:
        info = os.fstat(stream.fileno())
        if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size > 16384
                or stream.read(6) != b'\x93NUMPY'):
            raise ValueError('invalid voiceprint')
        stream.seek(0)
        vector = np.load(stream, allow_pickle=False)
    if (vector.ndim != 1 or (shape is not None and vector.shape != shape)
            or not np.issubdtype(vector.dtype, np.floating) or not np.isfinite(vector).all()
            or not .99 <= np.linalg.norm(vector) <= 1.01):
        raise ValueError('invalid voiceprint')
    return vector


def open_microphone(*, stdout=subprocess.PIPE, duration=None, channels=1, fail_on_xrun=False):
    # ALSA converts the FreeDSP hardware's 48 kHz mono capture to the models' 16 kHz.
    device = capture_device()
    command = ['arecord', '-q', '-D', device, '-c', str(channels), '-r16000', '-f', 'S16_LE', '-t', 'raw']
    if channels == 2:
        command.extend(['--period-time=20000', '--buffer-time=160000'])
    if fail_on_xrun:
        command.append('--fatal-errors')
    if duration is not None:
        command.extend(['-d', str(duration)])
    return subprocess.Popen(command, stdout=stdout)


def unit(vector):
    vector = np.asarray(vector, np.float32)
    return vector / max(np.linalg.norm(vector), 1e-9)


@dataclass(repr=False)
class _FollowRecheck:
    """One follow window, never passed to ASR, RPC or a later capture."""
    reference: np.ndarray
    expires: float
    first: tuple[np.ndarray, int | None] | None = None

    def verify(self, trial, vector, score, slot, samples, lead):
        # A recent reply only enables a second measurement. Require a speaker
        # match to that turn as well as evidence against the enrolled template.
        if (not FOLLOW_RECHECK_MIN <= score < ROOM_MATCH_FLOOR or time.monotonic() >= self.expires
                or vector.shape != self.reference.shape or not (np.dot(vector, self.reference) >= ROOM_MATCH_FLOOR)):
            return None
        first, self.first = self.first, None
        if first is not None:
            prior, prior_slot = first
            if prior_slot != slot or not (np.dot(prior, vector) >= ROOM_MATCH_FLOOR):
                return None
        # VAD sometimes cuts off a soft onset. Recheck precisely the audio that
        # would go to ASR, bounded by the last endpoint, never a previous phrase.
        if lead is not None and len(lead) and np.any(lead):
            try:
                full = trial.engine.embedding(np.concatenate((lead, samples)))
                onset_score, onset_slot = trial._profile_score(full)
                if (onset_slot == slot and ROOM_MATCH_FLOOR <= onset_score < REMINDER_FLOOR
                        and np.dot(full, vector) >= .80 and np.dot(full, self.reference) >= ROOM_MATCH_FLOOR
                        and time.monotonic() < self.expires):
                    return onset_score, '补回起音'
            except (ValueError, RuntimeError, OSError):
                return None
        if first is None:
            self.first = vector, slot
            return None
        combined, combined_slot = trial._profile_score(unit(prior + vector))
        if (combined_slot == slot and ROOM_MATCH_FLOOR <= combined < REMINDER_FLOOR
                and time.monotonic() < self.expires):
            return combined, '两句复核'
        return None


def asr_lead(history, end_offset, speech_start, earliest):
    """Return the available start of this phrase without including an earlier segment."""
    history_start = end_offset - len(history) * VAD_WINDOW
    start = max(history_start, earliest, speech_start - ASR_LEAD_WINDOWS * VAD_WINDOW)
    if start >= speech_start:
        return np.empty(0, dtype=np.float32)
    index, offset = divmod(start - history_start, VAD_WINDOW)
    length = speech_start - start
    blocks = (offset + length + VAD_WINDOW - 1) // VAD_WINDOW
    return np.concatenate(list(islice(history, index, index + blocks)))[offset:offset + length]


def create_vad():
    cfg = so.VadModelConfig()
    cfg.silero_vad.model = str(MODELS / 'silero_vad.onnx')
    cfg.silero_vad.min_silence_duration = .65
    cfg.silero_vad.min_speech_duration = VAD_MIN_SPEECH
    cfg.sample_rate = RATE
    cfg.num_threads = 1
    return so.VoiceActivityDetector(cfg, buffer_size_in_seconds=25)


class Engine:
    def __init__(self, *, array_wake=False, sv_socket=None):
        def required(directory, pattern):
            match = next(iter(sorted(directory.glob(pattern))), None)
            if match is None:
                raise FileNotFoundError(f'Missing wake model: {directory / pattern}')
            return match
        folder = required(MODELS, 'sherpa-onnx-kws-*/')
        def file(pattern):
            return str(required(folder, pattern))
        self.kws = so.KeywordSpotter(file('tokens.txt'), file('encoder*chunk-8*.int8.onnx'),
            file('decoder*chunk-8*.onnx'), file('joiner*chunk-8*.int8.onnx'),
            str(KEYWORDS), num_threads=1, num_trailing_blanks=2,
            max_active_paths=8 if array_wake else 4, keywords_threshold=.18 if array_wake else .25)
        self.remote_speaker = None
        if sv_socket:
            from sv_client import RemoteSpeakerExtractor
            self.speaker = None
            self.remote_speaker = RemoteSpeakerExtractor(sv_socket)
        else:
            config=so.SpeakerEmbeddingExtractorConfig(model=str(MODELS/'speaker.onnx'),num_threads=1)
            self.speaker=so.SpeakerEmbeddingExtractor(config)

    def close(self):
        if self.remote_speaker is not None:
            self.remote_speaker.close()

    def detect(self, stream, samples):
        stream.accept_waveform(RATE, samples)
        while self.kws.is_ready(stream):
            self.kws.decode_stream(stream)
            word=self.kws.get_result(stream)
            if word:return word
        return ''

    def embedding(self, samples):
        if self.remote_speaker is not None:
            return self.remote_speaker.embedding(samples)
        stream=self.speaker.create_stream()
        stream.accept_waveform(RATE,samples)
        stream.input_finished()
        if not self.speaker.is_ready(stream): raise ValueError('声音太短，请说一整句')
        return unit(self.speaker.compute(stream))

class Trial:
    def __init__(self, template, *, retry_after_wake=False, match_threshold=MATCH, array_wake=False,
                 capture_trial=None, follow_threshold=None, min_wake_sec=1.25, min_follow_sec=.85,
                 follow_seconds=FOLLOW_SECONDS, sv_socket=None, prefer_left=False):
        self.template=template
        self.engine=None
        self.guard=threading.RLock()
        self.worker=None
        self.generation=0
        self.parts=[]
        self.pending=None
        self.state='关闭'
        self.lease=0
        self.rec=None
        self.wake_word = None
        self.retry_after_wake=retry_after_wake
        self.match_threshold = match_threshold
        self.follow_threshold = match_threshold if follow_threshold is None else follow_threshold
        if not ROOM_FOLLOW_FLOOR <= self.follow_threshold <= 1:
            raise ValueError('续聊声纹门槛超出允许范围')
        self.min_wake_sec = float(min_wake_sec)
        self.min_follow_sec = float(min_follow_sec)
        self.follow_seconds = float(follow_seconds)
        self.sv_socket = sv_socket
        self.prefer_left = bool(prefer_left)
        self.array_wake = array_wake
        self.capture_trial = capture_trial
        self.probe_turn = None
        self.session_audio = None
        self.next_sample = None
        self.follow_recheck = (array_wake and retry_after_wake and match_threshold == ROOM_MATCH_FLOOR
                               and self.follow_threshold > FOLLOW_RECHECK_MIN
                               and os.environ.get('ROOM_FOLLOW_RECHECK', '1') == '1')
        self._last_match = self._recheck = None

    @property
    def collecting(self):
        return self.capture_trial is not None and self.capture_trial.active

    def status(self):
        with self.guard:
            self.lease=time.monotonic()
            if self.pending and time.monotonic()-self.pending[0]>20:
                self.pending=None;self.state='确认超时'
                self.next_sample = None
            return {'state':self.state,'count':len(self.parts),'enrolled':self.template.is_file(),
                    'active':bool(self.worker and self.worker.is_alive()),'matched':self.pending is not None,
                    'wake_word':self.wake_word}

    def stop(self):
        with self.guard:
            self.generation+=1
            self.pending=None
            self._last_match = self._recheck = None
            self.next_sample = None
            self.state='关闭'
            if self.rec and self.rec.poll() is None:self.rec.terminate()
            if self.session_audio is not None:
                self.session_audio.close()

    def forget(self):
        with self.guard:
            self.stop()
            self.parts.clear()
            for slot in PROFILE_SLOTS:
                additional_profile(self.template, slot).unlink(missing_ok=True)
            self.template.unlink(missing_ok=True)

    def completed_reply(self, auth):
        """Arm only after the exact verified request has completed normally."""
        with self.guard:
            previous = self._last_match
            self._last_match = self._recheck = None
            if previous is None or previous[1] is not auth or self.collecting:
                return
            now = time.monotonic()
            expires = min(previous[0] + FOLLOW_REFERENCE_SECONDS, now + FOLLOW_SECONDS)
            if expires > now:
                self._recheck = _FollowRecheck(previous[2], expires)

    def begin(self,mode,*,follow_seconds=None):
        with self.guard:
            if self.worker and self.worker.is_alive():raise ValueError('麦克风正忙')
            if mode=='enroll' and self.template.exists():raise ValueError('如需重新注册，请先删除原声纹')
            self.pending=None
            self.wake_word = None
            self.generation+=1
            self.lease=time.monotonic()
            self.state='正在准备'
            review = self._recheck if mode == 'follow' else None
            self._last_match = self._recheck = None
            self.worker=threading.Thread(target=self.run,args=(self.generation,mode,review,follow_seconds),daemon=True)
            self.worker.start()

    def run(self,generation,mode,review=None,follow_seconds=None):
        rec=None
        clip = None
        shared = False
        ptt = None
        outcome = 'capture_stopped'
        try:
            if self.engine is None:self.engine=Engine(array_wake=self.array_wake, sv_socket=self.sv_socket)
            stream=self.engine.kws.create_stream()
            array_keyword = self.array_wake and mode == 'wake'
            right_stream = self.engine.kws.create_stream() if array_keyword else None
            vad = create_vad()
            listening=mode!='wake'
            with self.guard:
                if generation!=self.generation:return
                # Pin the mode before opening the microphone. A mode change
                # must discard even the KWS/VAD buffers and pre-roll.
                archive_allowed = self.capture_trial is not None and mode != 'enroll'
                collecting = archive_allowed and self.collecting
                turn = self.probe_turn = uuid.uuid4() if not collecting and mode != 'enroll' else None
                start_frame = self.next_sample if mode == 'follow' else None
                self.next_sample = None
                shared = (self.session_audio is not None and self.array_wake and
                          mode in ('wake', 'follow') and not collecting)
                # Shared mono readers already select the configured beam. With a
                # direct ALSA reader request stereo so it cannot mix the echo back in.
                direct_left = (self.array_wake and mode == 'follow' and self.prefer_left
                               and not shared and not collecting)
                channels = 2 if array_keyword or direct_left else 1
                if shared:
                    rec = self.session_audio.open(channels=channels, start=start_frame)
                    origin = rec.cursor
                else:
                    if self.session_audio is not None:
                        self.session_audio.close()
                    rec = open_microphone(channels=2) if channels == 2 else open_microphone()
                self.rec=rec
                self.state={'enroll':'请说一句四到八秒的话','wake':'等待唤醒','follow':'可以接着说'}[mode]
            if mode == 'follow':
                probe('follow_open', turn)
            if mode == 'wake' and not collecting:
                ptt = getattr(self, 'desktop_ptt', None)
                if ptt:
                    epoch = ptt.idle(rec)
            start=time.monotonic()
            carry=np.empty(0,np.float32)
            quiet_wake = array_keyword and not collecting
            recent = deque(maxlen=WAKE_FEEDBACK_BLOCKS if quiet_wake else WAKE_LOOKBACK_BLOCKS)
            feedback = False
            checked_start = None
            # Keep enough raw samples to recover an onset even when VAD waits
            # through a full room utterance before returning its endpoint.
            history = deque(maxlen=30 * RATE // VAD_WINDOW)
            vad_offset = earliest = 0
            input_offset = vad_origin = clip_origin = 0
            archive_history = deque(maxlen=AUDIT_PRE_ROLL // BLOCK + 1)
            trial_changed = '本轮等待结束 · 试录状态已变，请重新唤醒'

            def open_clip(wake_word=None):
                initial = b''.join(archive_history)
                trigger = len(initial) // (2 * channels)
                return self.capture_trial.open(mode, channels, initial, wake_word=wake_word,
                                               trigger_sample=trigger), input_offset - trigger

            before_wake=0
            repeated_short = False
            can_retry=self.retry_after_wake and mode in ('wake', 'follow')
            minimum=RATE*{'enroll': 2.5, 'wake': self.min_wake_sec, 'follow': self.min_follow_sec}[mode]

            def show_listening(word):
                nonlocal feedback
                with self.guard:
                    if generation != self.generation:
                        return
                    feedback = True
                    self.state = '听到了，请说话'
                    self.wake_word = word
                if quiet_wake:
                    probe('wake_feedback', turn)

            while True:
                raw=rec.stdout.read(2*BLOCK*channels)
                with self.guard:
                    if self.generation!=generation:return
                    if time.monotonic()-self.lease>5:raise ValueError('页面已断开，麦克风已关')
                if len(raw)!=2*BLOCK*channels:raise ValueError('麦克风没有数据')
                input_offset += BLOCK
                if archive_allowed and self.collecting != collecting:
                    raise ValueError(trial_changed)
                if review is not None and (collecting or time.monotonic() >= review.expires):
                    review = None
                if collecting:
                    if clip is None:
                        archive_history.append(raw)
                    else:
                        clip.append(raw)
                x=np.frombuffer(raw,'<i2').astype(np.float32)/32768
                if channels == 2:
                    # Either the primary channel (left AEC beam or mix) or right channel can wake.
                    frames = x.reshape(-1, 2)
                    x = frames[:, 0].copy() if self.prefer_left else frames.mean(axis=1)
                if not listening:
                    if ptt:
                        current, skip = ptt.step(rec, BLOCK)
                        if current != epoch:
                            # Never join either side of a desktop turn into a wake word.
                            recent.clear()
                            stream = self.engine.kws.create_stream()
                            right_stream = self.engine.kws.create_stream() if array_keyword else None
                            epoch = current
                        if skip:
                            continue
                    recent.append(x)
                    word=self.engine.detect(stream,x)
                    if right_stream is not None and not word:
                        word = self.engine.detect(right_stream, frames[:, 1].copy())
                    if not word:continue
                    if ptt and not ptt.claim_wake(epoch):
                        continue
                    probe('wake', turn)
                    if collecting:
                        clip, clip_origin = open_clip(word)
                    context = np.concatenate(recent)
                    if not quiet_wake or self._looks_like_owner(context):
                        show_listening(word)
                    listening=True;start=time.monotonic()
                    # KWS can resolve partway through the user's very next word.
                    # Do not include the longer feedback context in VAD, STT or proof.
                    x = context[-WAKE_LOOKBACK_BLOCKS * BLOCK:]
                    before_wake=len(x)
                    vad_origin = input_offset - before_wake
                    recent.clear()
                carry=np.concatenate((carry,x))
                while len(carry) >= VAD_WINDOW:
                    window, carry = carry[:VAD_WINDOW], carry[VAD_WINDOW:]
                    history.append(window)
                    vad.accept_waveform(window)
                    vad_offset += VAD_WINDOW
                # A weak or very short name must not block a full question.
                # Try once on the live phrase. Only finish() can authorize it.
                if quiet_wake and not feedback and vad.is_speech_detected():
                    voice = vad.current_segment
                    if voice.start != checked_start and len(voice.samples) >= minimum:
                        checked_start = voice.start
                        if self._looks_like_owner(voice.samples[-WAKE_FEEDBACK_BLOCKS * BLOCK:]):
                            show_listening(word)
                if collecting and mode == 'follow' and clip is None and (vad.is_speech_detected() or not vad.empty()):
                    clip, clip_origin = open_clip()
                while not vad.empty():
                    segment=vad.front
                    samples=np.array(segment.samples,np.float32)
                    vad.pop()
                    end = segment.start + len(samples)
                    if clip is not None:
                        clip.mark_speech(vad_origin + segment.start - clip_origin, vad_origin + end - clip_origin)
                    # A brief wake-name tail is not a question. If enough new
                    # speech followed a visible wake, let the short-phrase
                    # path prompt once even when VAD joined it to the name.
                    retry = can_retry and (not quiet_wake or feedback)
                    wake_tail = (segment.start < before_wake and len(samples) < minimum and
                                 (not retry or collecting or end - before_wake < VAD_MIN_SPEECH * RATE))
                    if end <= before_wake or wake_tail:
                        earliest = end
                        continue
                    if collecting and (clip is None or not self.collecting):
                        raise ValueError(trial_changed)
                    # Tail in the input sample clock, not the acoustic end of speech.
                    probe('endpoint', turn, lag_ms=max(0, input_offset - vad_origin - end) * 1000 // RATE)
                    if turn is not None:
                        probe('speech_span', turn, lag_ms=len(samples) * 1000 // RATE)
                    short = len(samples) < (UNVERIFIED_MIN_VOICE if collecting else minimum)
                    if short:
                        probe('short', turn)
                        problem='这一句太短，请再说长一点'
                        if not retry or repeated_short:
                            raise ValueError(problem)
                        repeated_short = True
                    else:
                        # The primary speaker check remains VAD-only. Restore
                        # quiet consonants for STT and the optional onset check.
                        lead = asr_lead(history, vad_offset, segment.start, earliest)
                        if collecting:
                            self._archive_tail(rec, clip, generation, channels,
                                               vad_origin + end + AUDIT_POST_ROLL - input_offset)
                            clip.close('speech_captured')
                            clip = None
                            # close() may disable collection on a write failure.
                            if not self.collecting:
                                raise ValueError(trial_changed)
                        vector = None if collecting else self.engine.embedding(samples)
                        with self.guard:
                            if generation!=self.generation:return
                            if archive_allowed and self.collecting != collecting:
                                raise ValueError(trial_changed)
                            if collecting:
                                self._queue(samples, lead, None)
                                self.state = '试录仅在本地留档 · 未验证声纹，不发送'
                            else:
                                if shared and not 0 <= vad_origin + end <= input_offset:
                                    raise ValueError('本轮等待结束 · 语音边界无效，请重新唤醒')
                                self.finish(mode, vector, samples, lead=lead, review=review)
                                if shared and self.pending:
                                    # The VAD endpoint precedes the read cursor by the
                                    # silence budget. Preserve any new onset in between.
                                    self.next_sample = origin + vad_origin + end
                                probe('verified' if self.pending else 'rejected', turn)
                            problem=self.state
                        if not (retry and problem.startswith('未确认主人')):
                            outcome = 'speech_captured'
                            return
                    with self.guard:
                        if generation!=self.generation:return
                        self.state = f'{REPEAT_PROMPT} · {problem}'
                    # One short prompt never spends the independent speaker retry.
                    # A second short utterance or failed verification ends the turn.
                    if not short or collecting:
                        can_retry = False
                    if review is not None and review.first is None:
                        # Short, unrelated or invalid speech ends rechecks.
                        # The normal independent retry is still available.
                        review = None
                    earliest = end
                    start=time.monotonic()
                    break
                elapsed = time.monotonic()-start
                if mode == 'follow':
                    wait_limit = self.follow_seconds if follow_seconds is None else float(follow_seconds)
                    if elapsed > max(28, wait_limit + 18) or (elapsed > wait_limit and not vad.is_speech_detected()):
                        probe('timeout', turn)
                        outcome = 'no_complete_speech'
                        raise ValueError('本轮等待结束')
                elif (elapsed > (35 if mode == 'enroll' else 15) or
                      (quiet_wake and not feedback and elapsed > QUIET_WAKE_SECONDS
                       and not vad.is_speech_detected())):
                    probe('timeout', turn)
                    outcome = 'no_complete_speech'
                    raise ValueError('本轮等待结束')
        except Exception as e:
            with self.guard:
                if generation==self.generation:
                    self.state=str(e)[:100]
                    if shared and self.state != '本轮等待结束':
                        self.pending = self.next_sample = None
                        self.session_audio.close()
        finally:
            if ptt:
                ptt.leave(rec)
            if clip is not None:
                clip.close(outcome)
            if rec:
                if rec.poll() is None:rec.terminate()
                rec.wait();rec.stdout.close()
            with self.guard:
                if self.rec is rec:self.rec=None

    def _archive_tail(self, rec, clip, generation, channels, remaining):
        while remaining > 0 and self.collecting:
            if generation != self.generation:
                return
            raw = rec.stdout.read(2 * BLOCK * channels)
            if len(raw) != 2 * BLOCK * channels:
                return
            clip.append(raw)
            remaining -= BLOCK

    def _profile_score(self, vector):
        score = float(np.dot(load_profile(self.template, vector.shape), vector))
        matched_slot = None
        for slot in PROFILE_SLOTS:
            try:
                profile = load_profile(additional_profile(self.template, slot), vector.shape)
            except (OSError, EOFError, ValueError):
                continue
            extra = float(np.dot(profile, vector))
            if np.isfinite(extra) and extra > score:
                score = extra
                matched_slot = slot
        return score, matched_slot

    def _looks_like_owner(self, context):
        """Best-effort feedback only. Never queue audio or cache an identity."""
        if len(context) < .85 * RATE:
            return False
        try:
            vector = self.engine.embedding(np.asarray(context, dtype=np.float32))
            score, _ = self._profile_score(vector)
        except (ValueError, OSError, RuntimeError):
            return False
        return np.isfinite(score) and score >= self.match_threshold

    def finish(self, mode, vector, samples, *, lead=None, review=None):
        if mode=='enroll':
            if self.parts and np.dot(unit(np.mean(self.parts,axis=0)),vector)<MATCH:
                self.state='与先前样本差异较大，请重录本句';return
            self.parts.append(vector)
            if len(self.parts)<3:
                self.state=f'已录 {len(self.parts)}/3，请再次点击注册';return
            self.template.parent.mkdir(mode=0o700,parents=True,exist_ok=True)
            with tempfile.NamedTemporaryFile(dir=self.template.parent,delete=False) as f:
                np.save(f,unit(np.mean(self.parts,axis=0)));name=f.name
            os.replace(name,self.template);self.parts.clear();self.state='声纹已注册';return
        if not self.template.exists():
            self.state='已唤醒，尚未注册声纹';return
        score, matched_slot = self._profile_score(vector)
        threshold = self.follow_threshold if mode == 'follow' else self.match_threshold
        result = None
        if not np.isfinite(score) or score < threshold:
            if (self.follow_recheck and mode == 'follow' and review is not None
                    and not self.collecting and len(samples) >= RATE * self.min_follow_sec):
                result = review.verify(self, vector, score, matched_slot, samples, lead)
            if result is None:
                self.state=f'未确认主人 · 相似度 {score:.2f}';return
        verified_score = result[0] if result else score
        auth = {'verified': True, 'score': min(1., verified_score), 'threshold': threshold, 'mode': mode}
        # Never renew a reference from a recheck or include a vector in auth.
        reference = vector if self.follow_recheck and result is None and mode in ('wake', 'follow') else None
        self._queue(samples, lead, auth, reference)
        profile = f' · 补录组 {matched_slot}' if matched_slot else ''
        evidence = f' · {result[1]}，原句 {score:.2f}' if result else ''
        self.state=f'声音匹配 {verified_score:.2f}{profile}{evidence} · 确认后发送'

    def _queue(self, samples, lead, auth, reference=None):
        if lead is not None and lead.size:
            samples = np.concatenate((lead, samples))
        pcm = (np.clip(samples, -1, 1) * 32767).astype('<i2').tobytes()
        self.pending = (time.monotonic(), pcm, auth, reference)
        ticket=self.pending[0]
        def expire():
            with self.guard:
                if self.pending and self.pending[0]==ticket:
                    self.pending=None
                    self.next_sample = None
                    self.state='确认超时'
        timer=threading.Timer(20,expire)
        timer.daemon=True
        timer.start()

    def take(self):
        pcm, _ = self.take_with_auth()
        return pcm

    def take_with_auth(self):
        with self.guard:
            item,self.pending=self.pending,None
            self._last_match = None
            self.state='关闭'
            if not item or time.monotonic()-item[0]>20:
                self.next_sample = None
                raise ValueError('请重新唤醒')
            if item[2] is None and not self.collecting:
                raise ValueError('试录已停止，请重新唤醒')
            if item[2] is not None and self.session_audio is not None:
                if self.collecting or (self.next_sample is not None and
                                       not self.session_audio.retained(self.next_sample)):
                    self.next_sample = None
                    self.session_audio.close()
                    raise ValueError('采音状态已变，请重新唤醒')
            if item[3] is not None:
                self._last_match = (item[0], item[2], item[3])
            return item[1], item[2]
