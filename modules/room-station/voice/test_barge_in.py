"""Run the production pickup with stereo samples in memory, never the sound card."""
from pathlib import Path
import io
import json
import os
import tempfile
import time
from unittest.mock import patch

import numpy as np

from barge_in import BargeIn, TRIAL_TAIL
from capture_trial import start_trial
from test_wake import read
from wake import BASE, MODELS, RATE, Engine


class Recorder:
    def __init__(self, left, right):
        stereo = np.column_stack((left, right))
        self.stdout = io.BytesIO((32767 * np.clip(stereo, -1, 1)).astype('<i2').tobytes())
        self.exited = False

    def poll(self):
        return 0 if self.exited else None

    def terminate(self):
        self.exited = True

    def wait(self, timeout=None):
        return 0


def run(template, engine, left, right, capture_trial=None, *, recorder=None, match_threshold=.65):
    actions = []
    stop_at = []
    recorder = recorder or Recorder(left, right)

    def interrupt():
        actions.append(('interrupt',))
        stop_at.append(recorder.stdout.tell() // 4)

    with patch('barge_in.open_duplex_capture', return_value=recorder):
        with BargeIn(template, engine,
                     match_threshold=match_threshold,
                     on_duck=lambda enabled: actions.append(('duck', enabled)),
                     on_hold=lambda enabled: actions.append(('hold', enabled, recorder.stdout.tell() // 4)),
                     on_interrupt=interrupt, capture_trial=capture_trial) as monitor:
            assert monitor.finished.wait(5)
            matched = monitor.take_with_auth()
            assert monitor.take() is None
    assert recorder.exited and recorder.stdout.closed
    return actions, matched, stop_at


def check_early_right_audio(template, engine, original):
    """Right-only playback can precede speech in the segment or STT pre-roll."""
    def trim(samples):
        active = np.flatnonzero(np.abs(samples) > .014)
        return samples[active[0]:active[-1] + 1]

    owner = trim(original)
    guest = trim(read(next(MODELS.glob('sherpa-*/test_wavs/zh_2.wav'))))[-2 * RATE:]
    silence = np.zeros(RATE, np.float32)
    cases = [(guest, owner, True), (owner[-2 * RATE:], guest * .3, False)]
    cases.extend((guest[-ms * RATE // 1000:], owner, True) for ms in (128, 256, 576))
    for playback, near, expected in cases:
        # No pause at the change of speaker. The right VAD sees a single segment.
        left = np.concatenate((silence, np.zeros_like(playback), near, silence))
        right = np.concatenate((silence, playback, near, silence))
        with patch.object(engine, 'embedding', wraps=engine.embedding) as scored:
            actions, captured, stop_at = run(template, engine, left, right, match_threshold=.50)
        assert ('duck', True) in actions and scored.call_count >= 2
        assert bool(captured) == bool(stop_at) == expected, actions
        # Locate every actual classifier input in the fixture. Neither an early
        # hold nor the endpoint may be based on the preceding two seconds.
        raw = (np.clip(right, -1, 1) * 32767).astype('<i2').tobytes()
        onset = len(silence) + len(playback)
        for call in scored.call_args_list:
            samples = np.asarray(call.args[0], dtype=np.float32)
            offset = raw.find((samples * 32768).astype('<i2').tobytes()) // 2
            assert offset >= onset - int(.10 * RATE), (offset, onset)
        if expected:
            # STT can include a near-end syllable before the VAD boundary,
            # never a long stretch of the preceding playback.
            extra = len(captured[0]) // 2 - len(samples)
            assert extra >= 0 and captured[0][extra * 2:] == (samples * 32767).astype('<i2').tobytes()
            assert abs(offset - extra - onset) <= int(.10 * RATE), (offset, extra, onset)
            if len(playback) == 2 * RATE:
                assert extra == 0
            assert captured[1]['score'] >= captured[1]['threshold'] == .50
        else:
            assert not any(a[0] == 'hold' for a in actions)


class ArchiveProbe:
    def __init__(self, *, expire_on_open=False, expire_on_close=False):
        self.active = True
        self.expire_on_open = expire_on_open
        self.expire_on_close = expire_on_close
        self.trigger = None
        self.pcm = bytearray()
        self.ranges = []
        self.outcome = None

    def open(self, mode, channels, initial, *, trigger_sample):
        assert mode == 'barge' and channels == 2 and self.trigger is None
        self.trigger = trigger_sample
        self.append(initial)
        if self.expire_on_open:
            self.active = False
        return self

    def append(self, pcm):
        self.pcm.extend(pcm)

    def mark_speech(self, start, end):
        self.ranges.append((start, end))

    def close(self, outcome):
        assert self.outcome is None
        self.outcome = outcome
        if self.expire_on_close:
            self.active = False


if __name__ == '__main__':
    engine = Engine()
    original = read(BASE.parent / 'voice-comparison/d.mp3')
    silence = np.zeros(RATE, dtype=np.float32)
    right = np.concatenate([silence, original, silence])
    with tempfile.TemporaryDirectory() as directory:
        template = Path(directory) / 'owner.npy'
        vector = engine.embedding(original)
        np.save(template, vector)
        check_early_right_audio(template, engine, original)

        # Left-only speech cannot trigger a right-channel interruption.
        actions, captured, stop_at = run(template, engine, right, np.zeros_like(right))
        assert ('duck', True) not in actions and ('interrupt',) not in actions
        assert captured is None and not stop_at

        # Right-only playback echo must not duck, interrupt or enter the trial.
        echo_archive = ArchiveProbe()
        actions, captured, stop_at = run(template, None, np.zeros_like(right), right, echo_archive)
        assert ('duck', True) not in actions and ('interrupt',) not in actions
        assert captured is None and not stop_at and not echo_archive.pcm

        # Speech confirmed by both channels may duck. A non-owner must then restore it.
        np.save(template, -vector)
        actions, captured, stop_at = run(template, engine, right, right)
        assert ('duck', True) in actions and ('interrupt',) not in actions
        assert actions[-1] == ('duck', False)
        assert captured is None and not stop_at

        # The same capture continues past confirmation until the speech endpoint.
        np.save(template, vector)
        # The stronger echo suppression can make the left channel confirm later.
        lag = int(.22 * RATE)
        left = np.concatenate((np.zeros(lag, dtype=np.float32), right[:-lag]))
        marker = Path(directory) / 'zhaoyue-b-probe.until'
        marker.touch(mode=0o600)
        marker.write_text(str(int(time.time()) + 300))
        with patch.dict(os.environ, XDG_RUNTIME_DIR=directory):
            actions, captured, stop_at = run(template, engine, left, right)
        rows = [json.loads(line) for line in (Path(directory) / 'zhaoyue-b-probe.jsonl').read_text().splitlines()]
        assert [row['event'] for row in rows] == ['duck', 'barge_hold', 'endpoint', 'speech_span', 'verified', 'barge_stop']
        assert 1250 <= rows[3]['lag_ms'] <= len(right) * 1000 // RATE
        assert len({row['turn'] for row in rows}) == 1
        assert rows[0]['lag_ms'] >= 0 and rows[2]['lag_ms'] >= 0
        assert [a[:2] for a in actions] == [('duck', True), ('hold', True), ('interrupt',),
                                           ('duck', False), ('hold', False)]
        pcm, auth = captured
        assert auth['mode'] == 'barge' and auth['verified'] is True and auth['score'] >= auth['threshold']
        assert len(pcm) > 2 * RATE * 1.5
        y = np.frombuffer(pcm, '<i2').astype(np.float32) / 32768
        # Align on the first voiced sample. With that same alignment the end
        # must still be present, rather than only the prefix used for identity.
        voiced = np.flatnonzero(abs(original) > .025)
        assert actions[1][2] < RATE + voiced[-1] < stop_at[0]
        offset = np.flatnonzero(abs(y) > .025)[0] - voiced[0]
        ending = slice(voiced[-1] - 2000, voiced[-1])
        assert np.corrcoef(y[ending.start + offset:ending.stop + offset], original[ending])[0, 1] > .99

        # A borderline prefix must wait through the potential endpoint silence.
        # Even a strong prefix has no authority when the complete voice changes.
        for prefix in (.50, .80):
            with patch.object(BargeIn, '_score', side_effect=lambda samples, _: (
                    prefix if len(samples) < 2 * RATE else .54)):
                actions, captured, stop_at = run(template, engine, right, right)
            assert not stop_at and captured is None
            assert [a[:2] for a in actions if a[0] == 'hold'] == [('hold', True), ('hold', False)]
            assert (actions[1][2] >= RATE * (1 + 1.70)) == (prefix == .50)

        # Rejection releases the previous stream and allows a fresh, independent
        # attempt in the same playback. Only that second utterance may be sent.
        both = np.concatenate([right, right])
        with patch.object(BargeIn, '_score', side_effect=[.90, .12, .85, .72]):
            actions, captured, stop_at = run(template, engine, both, both)
        assert len(stop_at) == 1 and stop_at[0] > len(right)
        assert captured[1]['score'] == .72 and captured[1]['threshold'] == .65
        assert [a[1] for a in actions if a[0] == 'hold'] == [True, False, True, False]

        # At the deployed floor only the final score can authorize the current
        # segment. A partial match and an earlier turn cannot grant it.
        for final_score in (.499, .50, .535):
            with patch.object(BargeIn, '_score', side_effect=[.80, final_score]):
                actions, captured, stop_at = run(template, engine, right, right, match_threshold=.50)
            assert bool(stop_at) == bool(captured) == (final_score >= .50)
            if captured:
                assert captured[1] == dict(verified=True, threshold=.50, mode='barge', score=final_score)

        # A short utterance can contain >1.25s in the unfinished VAD buffer.
        # Do not pause it on a weak score or accept it after the silence is removed.
        brief = np.concatenate([silence, original[:RATE], silence])
        with patch.object(BargeIn, '_score', return_value=.53) as check:
            actions, captured, stop_at = run(template, engine, brief, brief, match_threshold=.50)
        assert check.called and not stop_at and captured is None
        assert not any(a[0] == 'hold' for a in actions)

        # EOF or a failed endpoint classifier cannot leave the speaker suspended.
        with patch.object(BargeIn, '_score', side_effect=[.8, RuntimeError('offline')]):
            actions, captured, stop_at = run(template, engine, right, right)
        assert actions[-1][:2] == ('hold', False) and captured is None and not stop_at

        # Trial capture works without a voiceprint and never claims authority.
        template.unlink()
        right = np.concatenate([np.zeros(RATE * 5), original, np.zeros(RATE * 2)])
        left = right * .5
        archive = ArchiveProbe()
        actions, captured, stop_at = run(template, None, left, right, archive)
        assert actions[:2] == [('duck', True), ('interrupt',)] and captured[1] is None
        assert 3.8 * RATE < archive.trigger <= 4 * RATE and archive.outcome == 'accepted'
        stereo = np.frombuffer(archive.pcm, '<i2').reshape(-1, 2)
        assert np.max(np.abs(stereo[:, 0].astype(np.int32) * 2 - stereo[:, 1])) <= 1
        (start, end), = archive.ranges
        assert start < archive.trigger < end and len(stereo) - end >= TRIAL_TAIL

        # A payload captured during the trial can't outlive its authorization window.
        expired = ArchiveProbe(expire_on_close=True)
        _, captured, _ = run(template, None, left, right, expired)
        assert captured is None and expired.outcome == 'accepted'

        np.save(template, vector)
        # Expiry in pre-roll, while opening a clip or at its end must never
        # upgrade a trial buffer, even for a matching speaker.
        with patch.object(engine, 'embedding', wraps=engine.embedding) as embedding:
            probe = ArchiveProbe()
            recorder = Recorder(left, right)
            read_block = recorder.stdout.read

            def expire_on_read(size):
                block = read_block(size)
                probe.active = False
                return block

            with patch.object(recorder.stdout, 'read', side_effect=expire_on_read):
                actions, captured, _ = run(template, engine, left, right, probe, recorder=recorder)
            assert captured is None and ('interrupt',) not in actions
            actions, captured, _ = run(template, engine, left, right, ArchiveProbe(expire_on_open=True))
            assert ('interrupt',) not in actions and captured is None
            failed = start_trial(Path(directory) / 'trial')
            with patch('capture_trial.write_metadata', side_effect=OSError('synthetic write failure')):
                _, captured, _ = run(template, engine, left, right, failed)
            assert captured is None and failed.failed
            embedding.assert_not_called()
        _, captured, _ = run(template, engine, left, right, failed)
        assert captured[1]['verified'] is True

        quiet_archive = ArchiveProbe()
        actions, captured, stop_at = run(template, None, left, np.zeros_like(right), quiet_archive)
        assert ('duck', True) not in actions and captured is None and not stop_at
        assert not quiet_archive.pcm
    print('双声道确认、右声道回声拒绝、旁人拒绝、本人停播和保留句尾均通过。')
    print('试录跳过声纹、双声道留白、到期恢复门槛及安静时不落盘均通过。')
