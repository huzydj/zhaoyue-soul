"""Only synthetic samples. No live microphone or live bridge."""
import base64
import json
import os
import socket
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import patch
from pathlib import Path

import numpy as np

import desktop_ptt
from desktop_ptt import DesktopPTT, LOOKBACK_SECONDS, PLAYBACK_TAIL
from session_audio import SessionAudio, PERIOD
from test_session_audio import Mic
from wake import BLOCK, RATE, Trial

PLAY, KEY, OTHER = '1'*32, '2'*32, '3'*32


class TestPTT(unittest.TestCase):
    def setUp(self):
        self.time = 0
        self.gate = DesktopPTT(lambda: self.time)
        self.mic = Mic()
        self.audio = SessionAudio(channel_mode='left')
        with patch('session_audio.open_microphone', return_value=self.mic):
            self.r = self.audio.open()
        self.addCleanup(self.audio.close)
        self.epoch = self.gate.idle(self.r)
        self.cmd = self.gate.command

    def push(self, value, n=1):
        for _ in range(n):
            self.mic.feed(np.tile([value, -value], (BLOCK,1)).astype('<i2').tobytes())
            self.r.read(BLOCK*4)
            _, skip = self.gate.step(self.r, BLOCK)
        return skip

    def test_preroll_wrap_and_release(self):
        self.assertFalse(self.push(10))
        self.assertFalse(self.push(50, 24))
        self.assertTrue(self.cmd('start',KEY)['ok'])
        self.assertTrue(self.push(100, 30))
        self.assertFalse(self.cmd('stop',OTHER)['ok'])
        reply = self.cmd('stop',KEY)
        self.assertEqual(base64.b64decode(reply['pcm']),
                         np.repeat([50,100],[int(LOOKBACK_SECONDS*RATE),30*BLOCK]).astype('<i2').tobytes())
        self.assertFalse(self.push(20))
        self.assertFalse(self.gate.claim_wake(self.epoch))
        self.assertFalse(self.cmd('start', KEY)['ok'])
        self.assertFalse(self.push(30))
        self.assertTrue(self.gate.claim_wake(self.gate.epoch))
        self.assertFalse(self.mic.stopped)

    def test_disconnect_busy_and_cancel(self):
        self.assertTrue(self.gate.claim_wake(self.epoch))
        self.assertEqual(self.cmd('start',KEY)['status'],409)
        self.assertEqual(self.cmd('audio_play',KEY)['status'],409)
        self.assertEqual(self.cmd('audio_capture',KEY)['status'],409)
        self.gate.idle(self.r)
        self.cmd('cancel',OTHER)
        self.assertFalse(self.cmd('start',OTHER)['ok'])
        self.assertTrue(self.cmd('start',KEY)['ok'])
        self.time += 2
        self.assertTrue(self.cmd('ping',KEY)['ok'])
        self.time += 3
        self.assertTrue(self.push(10))
        self.assertIsNone(self.gate.key)
        self.assertFalse(self.gate.buf)
        self.assertFalse(self.push(10))
        self.assertFalse(self.cmd('stop',KEY)['ok'])

    def test_audio_ownership_blocks_stale_wake_and_other_device(self):
        self.assertTrue(self.cmd('audio_capture', KEY)['ok'])
        self.assertTrue(self.push(123))
        self.assertFalse(self.gate.claim_wake(self.epoch))
        self.assertFalse(self.gate.buf)    # desktop-local recording does not collect room PCM
        self.assertFalse(self.cmd('start', OTHER)['ok'])
        self.assertFalse(self.cmd('stop', KEY)['ok'])
        self.assertTrue(self.cmd('audio_stop', KEY)['ok'])
        self.assertTrue(self.cmd('audio_play', PLAY)['ok'])
        self.assertTrue(self.cmd('audio_cancel', KEY)['ok'])
        self.assertFalse(self.cmd('audio_play', KEY)['ok'])
        self.cmd('cancel', PLAY)           # PTT cancel cannot end desktop playback
        self.assertTrue(self.push(55))
        self.time += 2
        self.assertTrue(self.cmd('audio_ping', PLAY)['ok'])
        self.time += 2
        self.assertTrue(self.push(90))
        self.assertEqual(self.gate.phase, 'audio_play')
        self.assertTrue(self.cmd('audio_stop', PLAY)['ok'])
        self.assertFalse(self.cmd('audio_ping', PLAY)['ok'])
        self.assertTrue(self.push(15))
        self.assertFalse(self.cmd('start', OTHER)['ok'])
        self.time += PLAYBACK_TAIL
        self.assertTrue(self.push(15))
        self.assertFalse(self.push(51))
        self.assertTrue(self.cmd('start', OTHER)['ok'])
        self.push(80)
        self.assertFalse(self.cmd('audio_ping', OTHER)['ok'])
        self.cmd('audio_stop', OTHER)      # cannot cancel room PTT or access PCM
        reply = self.cmd('stop', OTHER)
        self.assertEqual(base64.b64decode(reply['pcm']),
                         np.repeat([51,80], BLOCK).astype('<i2').tobytes())
        self.gate.leave(self.r)
        self.assertIsNone(self.gate.reader)

    def test_failed_playback_and_reader_restart_discard_buffered_audio(self):
        self.cmd('audio_play', PLAY)
        self.gate.leave(self.r)
        self.gate.idle(self.r)
        self.assertTrue(self.push(999))
        self.time += desktop_ptt.LEASE
        self.assertTrue(self.push(999))
        self.assertFalse(self.cmd('audio_ping', PLAY)['ok'])
        self.assertIsNone(self.gate.key)
        # Simulate extra frames accumulated while wake was processing.
        target = self.audio.cursor + BLOCK * 4
        self.mic.feed(b'\0' * (BLOCK * 4 * 4))
        with self.audio._changed:
            self.assertTrue(self.audio._changed.wait_for(lambda: self.audio.cursor == target, timeout=2))
        self.time += PLAYBACK_TAIL + .01
        for _ in range(4):
            self.r.read(BLOCK*4)
            self.assertTrue(self.gate.step(self.r, BLOCK)[1])
        self.assertFalse(self.push(10))
        self.assertTrue(self.gate.claim_wake(self.gate.epoch))

    def test_mono_wake_blocks_echo_and_resets_keyword_stream(self):
        from unittest.mock import MagicMock
        # This reader has no cursor, ring buffer or secondary channel.
        trial = Trial(Path('unused'))
        trial.engine = MagicMock()
        trial.desktop_ptt = self.gate
        self.gate.leave(self.r)
        reader = MagicMock(spec=['poll', 'wait', 'stdout', 'terminate'])
        self.assertFalse(hasattr(reader, 'cursor'))
        seen = []
        def detect(stream, samples):
            seen.append((stream, round(float(samples[0] * 32768))))
            if len(seen) == 1:
                # The desktop won while keyword detection was in progress.
                self.assertTrue(self.cmd('audio_play', PLAY)['ok'])
            return 'wake'
        def frames(size):
            index = reader.stdout.read.call_count
            if index == 3:
                self.cmd('audio_stop', PLAY)
            if index == 4:
                self.time += PLAYBACK_TAIL + .1
            return np.full(BLOCK, index, dtype='<i2').tobytes() if index <= 5 else b''
        trial.engine.kws.create_stream.side_effect = object
        trial.engine.detect.side_effect = detect
        reader.stdout.read.side_effect = frames
        with patch('wake.open_microphone', return_value=reader), patch('wake.create_vad'), patch('wake.probe') as observed:
            trial.begin('wake')
            trial.worker.join(2)
            self.assertFalse(trial.worker.is_alive())
        self.assertEqual([sample for _,sample in seen], [1,5], trial.state)
        self.assertIsNot(seen[0][0], seen[1][0])
        self.assertEqual(sum(c.args[0]=='wake' for c in observed.call_args_list), 1)
        self.assertIsNone(self.gate.reader)
        self.assertFalse(self.cmd('audio_capture', KEY)['ok'])

    def test_serve_starts_coordination_without_wait_supplements_or_array(self):
        import assistant
        with (tempfile.TemporaryDirectory() as tmp,
              patch.object(desktop_ptt.SETTINGS, 'runtime_dir', Path(tmp)),
              patch.dict(os.environ, ROOM_MIC='synthetic', ROOM_B2_WAIT='0', ROOM_BRAIN2B='0'),
              patch.dict(assistant.VERIFICATION, backend='campplus'),
              patch('sys.argv', ['assistant.py', 'serve', '--no-barge-in']),
              patch('signal.signal'), patch('assistant.check_foreground'),
              patch('capture_trial.CaptureTrial.load', return_value=None),
              patch('avatar_feedback.RoomAvatar'), patch('assistant.listen') as listen):
            assistant.main()
            trial = listen.call_args.args[0]
            self.assertFalse(trial.array_wake)
            self.assertIsNone(trial.session_audio)
            self.assertIsInstance(trial.desktop_ptt, DesktopPTT)
            self.assertFalse((Path(tmp) / 'zhaoyue-ptt.sock').exists())

    def test_socket(self):
        with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ, XDG_RUNTIME_DIR=tmp):
            trial = SimpleNamespace()
            srv = desktop_ptt.start(trial)
            with self.assertRaisesRegex(RuntimeError, 'already running'):
                desktop_ptt.start(SimpleNamespace())
            def call(op, key):
                with socket.socket(socket.AF_UNIX) as sock:
                    sock.settimeout(2)
                    sock.connect(srv.server_address)
                    sock.sendall(json.dumps(dict(op=op,id=key)).encode()+b'\n')
                    return json.loads(sock.makefile('rb').readline())
            try:
                self.assertEqual(os.stat(srv.server_address).st_mode & 0o777,0o600)
                self.gate=trial.desktop_ptt
                self.gate.idle(self.r)
                self.assertTrue(call('start', KEY)['ok'])
                self.push(100,5)
                self.assertEqual(len(base64.b64decode(call('stop', KEY)['pcm'])),BLOCK*10)
                self.assertTrue(call('audio_play', PLAY)['ok'])
                self.assertEqual(call('audio_cancel', PLAY), {'ok':True})
            finally:
                srv.shutdown()
                srv.server_close()

    def test_real_wake_suppressed_then_resumed(self):
        from wake import BASE, MODELS, Engine
        from test_wake import read
        sample = BASE.parent / 'voice-comparison/d.mp3'
        kw = BASE / 'wake-fixtures/zhaoyue-wake-sample-1.mp3'
        if not sample.is_file() or not kw.is_file() or not MODELS.is_dir():
            self.skipTest('optional local wake-models and voice audio fixtures not installed')
        speech = read(sample)
        keyword = read(kw)
        silence = np.zeros(RATE, np.float32)
        wave = np.concatenate([silence,keyword,silence,speech,silence,silence])
        stream = (wave*32767).astype('<i2').repeat(2).tobytes()
        # The same phrase is fed twice on a single reader, without changing the hardware.
        data = memoryview(stream+stream)
        self.gate.leave(self.r)
        self.r.close()
        engine = Engine(array_wake=True)
        with tempfile.TemporaryDirectory() as tmp:
            trial = Trial(Path(tmp)/'test.npy', array_wake=True, match_threshold=.50)
            np.save(trial.template, engine.embedding(speech))
            trial.session_audio, trial.engine, trial.desktop_ptt = self.audio, engine, self.gate
            original = self.audio._read
            released = False
            def supply(reader, frames):
                nonlocal data, released
                if len(data) == 2 * len(stream):
                    self.assertTrue(self.cmd('audio_play', PLAY)['ok'])
                if not released and len(data) <= len(stream):
                    released = True
                    self.cmd('audio_stop', PLAY)
                    self.time += PLAYBACK_TAIL + .01
                count = frames*4
                self.assertGreaterEqual(len(data),count)
                self.mic.feed(data[:count].tobytes())
                data = data[count:]
                return original(reader, frames)
            with patch.object(self.audio, '_read', side_effect=supply), patch('wake.probe') as observed:
                trial.begin('wake')
                trial.worker.join(12)
            self.assertTrue(released)
            self.assertFalse(trial.worker.is_alive())
            self.assertIsNotNone(trial.pending,trial.state)
            self.assertEqual(sum(c.args[0]=='wake' for c in observed.call_args_list),1)
            self.assertFalse(self.mic.stopped)
            trial.stop()
