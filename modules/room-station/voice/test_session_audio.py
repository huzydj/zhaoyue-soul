"""B2. Synthetic PCM, local model fixtures, no sound device or network."""
import queue
import tempfile
import threading
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import numpy as np

from session_audio import CAPACITY, PERIOD, SessionAudio
from test_wake import onset_match, read
from wake import BASE, BLOCK, MODELS, RATE, VAD_WINDOW, Engine, Trial


class OverlapTest(unittest.TestCase):
    def test_quiet_first_syllable_not_displaced_by_a_louder_vowel(self):
        first = np.array([.001, -.001, .002, .003])
        audio = np.concatenate((np.zeros(10), first, np.zeros(3), [.5, -.5, .9, .1]))
        pos, score = onset_match(audio, first)
        self.assertEqual(pos, 10)
        self.assertGreater(score, .99)

    def test_only_uninterrupted_digital_silence_can_shorten_playback_lookback(self):
        from barge_in import LOOKBACK, WINDOW, playback_window
        near = WINDOW * 40
        offset = near + WINDOW
        lead = WINDOW * LOOKBACK
        history = [np.zeros(WINDOW, np.float32) for _ in range(LOOKBACK + 1)]
        self.assertEqual(playback_window(0, near, offset, history, []), (near, 0))
        history[3][2] = 1 / 32768
        self.assertEqual(playback_window(0, near, offset, history, []), (near - lead + 3 * WINDOW, 0))
        self.assertEqual(playback_window(0, near, offset, history[3:], []), (near - lead, 0))
        self.assertEqual(playback_window(near - lead, near, offset, history, []), (0, lead))

    def test_short_playback_is_removed_even_when_only_in_transcription_pre_roll(self):
        from barge_in import LOOKBACK, WINDOW, playback_window
        lead = LOOKBACK * WINDOW
        near = 4 * lead
        history = [np.zeros(WINDOW, np.float32) for _ in range(4 * LOOKBACK)]
        history[-1][4] = .3
        # The same onset delayed by one block must retain its full lead.
        delayed = [np.zeros(WINDOW, np.float32) for _ in range(3)]
        delayed[-2][4] = .3
        self.assertEqual(playback_window(near - WINDOW, near, near + WINDOW, history, delayed), (0, lead))
        # Right VAD started 256 ms early, then the two channels agree.
        start = near - 8 * WINDOW
        self.assertEqual(playback_window(start, near, near + WINDOW, history, history), (8 * WINDOW, 0))
        # Right VAD started late. Keep all near speech preceding it, including
        # a quiet syllable before the left VAD start.
        history[-3][1] = 1 / 32768
        self.assertEqual(playback_window(near + WINDOW, near, near + WINDOW, history, history), (0, 3 * WINDOW))


class Mic:
    def __init__(self):
        self.stdout = self
        self.blocks = queue.Queue()
        self.closed = self.stopped = False

    def feed(self, data):
        for offset in range(0, len(data), PERIOD * 4):
            self.blocks.put(data[offset:offset + PERIOD * 4])

    def read(self, size):
        assert size == PERIOD * 4
        return self.blocks.get(timeout=5)

    def poll(self):
        return 0 if self.stopped else None

    def terminate(self):
        self.stopped = True
        self.blocks.put(b'')

    def wait(self, timeout=None):
        assert self.stopped
        return 0

    def close(self):
        self.closed = True


class SessionTest(unittest.TestCase):
    def setUp(self):
        self.mic, self.audio = Mic(), SessionAudio()
        opener = patch('session_audio.open_microphone', return_value=self.mic)
        self.opener = opener.start()
        self.addCleanup(opener.stop)
        self.addCleanup(self.audio.close)

    def publish(self, data):
        target = self.audio.cursor + len(data) // 4
        self.mic.feed(data)
        with self.audio._changed:
            self.assertTrue(self.audio._changed.wait_for(lambda: self.audio.cursor == target, timeout=2))

    def test_single_reader_handoff_and_mono(self):
        frames = np.arange(BLOCK * 2, dtype='<i2').tobytes()
        first = self.audio.open()
        with self.assertRaises(OSError):
            self.audio.open()
        self.publish(frames)
        self.assertEqual(first.stdout.read(BLOCK * 4), frames)
        first.terminate()
        self.assertEqual(first.wait(timeout=.1), 0)
        second = self.audio.open(start=first.cursor - VAD_WINDOW)
        first.close()
        self.assertEqual(second.read(VAD_WINDOW * 4), frames[-VAD_WINDOW * 4:])
        second.close()
        third = self.audio.open(channels=1, start=second.cursor)
        stereo = np.array([[100, 0], [-11, 0], [0, 11], [0, -11], [32767, 32767],
                           [-32768, -32768], [32767, -32768], [12, 11]], '<i2')
        self.publish(stereo.tobytes() * (PERIOD // len(stereo)))
        self.assertEqual(np.frombuffer(third.read(len(stereo)*2), '<i2').tolist(),
                         [50, -6, 5, -6, 32767, -32768, -1, 11])
        self.assertEqual(third.cursor, BLOCK + len(stereo))
        self.assertFalse(self.mic.stopped)
        self.opener.assert_called_once_with(channels=2, fail_on_xrun=True)

    def test_continuous_idle_and_wrapped_reads(self):
        reader = self.audio.open()
        # Exercise 10 minutes of simulated idle sample time in 80 ms KWS blocks.
        for i in range(RATE * 600 // BLOCK):
            data = i.to_bytes(4, 'little') * BLOCK
            self.mic.feed(data)
            self.assertEqual(reader.read(BLOCK * 4), data)
        self.assertEqual(reader.cursor, RATE * 600)
        self.assertEqual(len(self.audio._ring), 128000)
        reader.close()
        fresh = self.audio.open(start=reader.cursor - 117)
        more = b'abcd' * BLOCK
        self.publish(more)
        self.assertEqual(fresh.read(VAD_WINDOW * 4), data[-468:] + more[:(VAD_WINDOW-117)*4])
        self.assertEqual(self.opener.call_count, 1)

    def test_gap_fails_closed_and_drop_is_explicit(self):
        reader = self.audio.open()
        self.publish(b'abcd' * (CAPACITY + PERIOD))
        with self.assertRaises(OSError):
            reader.read(BLOCK * 4)
        reader.close()
        with self.assertRaises(OSError):
            self.audio.open(start=0)
        current = self.audio.open(start=PERIOD)
        cursor = current.skip_to_live()
        self.assertEqual(cursor, CAPACITY + PERIOD)
        self.publish(b'next' * BLOCK)
        self.assertEqual(current.read(BLOCK * 4), b'next' * BLOCK)
        current.close()
        with self.assertRaises(OSError):
            current.skip_to_live()
        with self.assertRaises(OSError):
            self.audio.open(start=PERIOD)

    def test_failed_source_reopen_does_not_reuse_audio(self):
        old = self.audio.open()
        self.mic.feed(b'bad')
        with self.assertRaises(OSError):
            old.read(BLOCK * 4)
        old.close()
        with self.assertRaises(OSError):
            self.audio.open(start=old.cursor)
        prior, self.mic = self.mic, Mic()
        self.opener.return_value = self.mic
        new = self.audio.open()
        self.assertTrue(prior.closed)
        self.assertGreater(new.cursor, old.cursor)
        self.publish(b'test' * BLOCK)
        self.assertEqual(new.read(BLOCK*4), b'test' * BLOCK)
        new.close()
        with self.assertRaises(OSError):
            self.audio.open(start=old.cursor)
        self.audio.close()
        self.assertFalse(any(self.audio._ring))

    def test_stop_unblocks_wait_and_discards_audio(self):
        reader = self.audio.open()
        self.publish(b'abcd' * PERIOD)
        result = []
        worker = threading.Thread(target=lambda: result.append(reader.read(BLOCK * 4)))
        worker.start()
        self.audio.close()
        worker.join(timeout=1)
        self.assertEqual(result, [b''])
        self.assertTrue(self.mic.stopped and self.mic.closed)
        self.assertEqual(reader.poll(), 0)
        self.assertFalse(any(self.audio._ring))

    def test_stalled_mic_has_a_deadline(self):
        reader = self.audio.open()
        with patch('session_audio.READ_TIMEOUT', 0), self.assertRaises(OSError):
            reader.read(4)
        with self.assertRaises(OSError):
            reader.skip_to_live()

    def test_trial_handoff_runs_real_wake_and_follow(self):
        sample = BASE.parent / 'voice-comparison/d.mp3'
        kw = BASE / 'wake-fixtures/zhaoyue-wake-sample-1.mp3'
        if not sample.is_file() or not kw.is_file() or not (MODELS / 'silero_vad.onnx').is_file():
            self.skipTest('optional local wake-models and voice audio fixtures not installed')
        quiet = np.zeros(RATE, np.float32)
        speech = read(sample)
        keyword = read(kw)
        engine = Engine(array_wake=True)
        audio = self.audio
        mic = self.mic
        original_read = audio._read
        with tempfile.TemporaryDirectory() as tmp:
            trial = Trial(Path(tmp) / 'test.npy', array_wake=True, match_threshold=.50)
            trial.session_audio, trial.engine = audio, engine
            np.save(trial.template, engine.embedding(speech))
            for mode in ('wake', 'follow'):
                parts = [quiet, keyword, quiet, speech, quiet, quiet] if mode == 'wake' else [speech, quiet, quiet]
                raw = (np.concatenate(parts) * 32767).astype('<i2').repeat(2).tobytes()
                remaining = memoryview(raw)
                # Only post an ALSA period as needed, keeping the model test deterministic.
                def supply(reader, frames):
                    nonlocal remaining
                    missing = reader.cursor + frames - audio.cursor
                    if missing > 0:
                        count = ((missing + PERIOD - 1) // PERIOD) * PERIOD * 4
                        self.assertGreaterEqual(len(remaining), count)
                        mic.feed(remaining[:count].tobytes())
                        remaining = remaining[count:]
                    return original_read(reader, frames)
                with patch.object(audio, '_read', side_effect=supply), patch('wake.probe') as observed:
                    trial.begin(mode)
                    trial.worker.join(timeout=10)
                self.assertFalse(trial.worker.is_alive())
                self.assertIsNotNone(trial.pending, trial.state)
                self.assertEqual(trial.take_with_auth()[1]['mode'], mode)
                lag = next(c.kwargs['lag_ms'] for c in observed.call_args_list if c.args[0] == 'endpoint')
                self.assertLessEqual(abs(audio.cursor - trial.next_sample - lag * RATE / 1000), PERIOD + RATE/1000)
            self.assertEqual(self.opener.call_count, 1)
            trial.stop()
            self.assertIsNone(trial.next_sample)
            self.assertTrue(mic.closed)

    def test_collection_switch_rejects_pending_proof(self):
        trial = Trial(Path('unused'), array_wake=True, capture_trial=SimpleNamespace(active=False))
        trial.session_audio = self.audio
        reader = self.audio.open()
        trial.next_sample = reader.cursor
        trial._queue(np.zeros(32), None, {'verified': True})
        trial.capture_trial.active = True
        with self.assertRaises(ValueError):
            trial.take_with_auth()
        self.assertIsNone(trial.next_sample)
        self.assertTrue(self.mic.closed)

    def test_source_exit_revokes_unclaimed_audio(self):
        trial = Trial(Path('unused'), array_wake=True)
        trial.session_audio = self.audio
        reader = self.audio.open()
        trial.next_sample = reader.cursor
        self.publish(b'abcd' * PERIOD)
        reader.close()
        trial._queue(np.zeros(32), None, {'verified': True})
        self.mic.feed(b'bad')
        with self.audio._changed:
            self.assertTrue(self.audio._changed.wait_for(lambda: self.audio._broken, timeout=2))
        with self.assertRaises(ValueError):
            trial.take_with_auth()
        self.assertIsNone(trial.next_sample)
        self.assertIsNone(trial.pending)
        self.assertTrue(self.mic.closed)

    def test_expired_follow_must_rewake(self):
        if not (MODELS / 'silero_vad.onnx').is_file():
            self.skipTest('optional silero_vad.onnx not installed in the configured models directory')
        trial = Trial(Path('unused'), array_wake=True)
        trial.engine = SimpleNamespace(kws=SimpleNamespace(create_stream=lambda: None))
        trial.session_audio = self.audio
        reader = self.audio.open()
        trial.next_sample = reader.cursor
        reader.close()
        self.publish(b'late' * (CAPACITY + PERIOD))
        trial.begin('follow')
        trial.worker.join(timeout=2)
        self.assertFalse(trial.worker.is_alive())
        self.assertTrue(trial.state.startswith('本轮等待结束'), trial.state)
        self.assertIsNone(trial.next_sample)
        self.assertIsNone(trial.pending)
        self.assertTrue(self.mic.closed)


if __name__ == '__main__':
    unittest.main()
