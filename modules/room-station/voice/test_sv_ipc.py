"""Offline unit tests for the local Unix-socket speaker-embedding IPC client."""
import json
import os
import socketserver
import struct
import tempfile
import threading
import unittest
from unittest.mock import patch
from pathlib import Path

import numpy as np

import sv_client


class _FakeSVServer(socketserver.ThreadingMixIn, socketserver.UnixStreamServer):
    daemon_threads = True

    def __init__(self, address, handler_cls, embed_fn):
        self.embed_fn = embed_fn
        self.calls = 0
        super().__init__(address, handler_cls)


class _FakeHandler(socketserver.BaseRequestHandler):
    def handle(self):
        conn = self.request
        while True:
            hdr = b''
            while len(hdr) < 4:
                chunk = conn.recv(4 - len(hdr))
                if not chunk:
                    return
                hdr += chunk
            (length,) = struct.unpack('<I', hdr)
            if length == 0:
                body = json.dumps({'ok': True, 'model': 'fake-sv', 'dim': 192, 'device': 'cpu'}).encode()
                conn.sendall(struct.pack('<BI', 0, len(body)) + body)
                continue
            buf = bytearray()
            while len(buf) < length:
                chunk = conn.recv(length - len(buf))
                if not chunk:
                    return
                buf.extend(chunk)
            self.server.calls += 1
            samples = np.frombuffer(buf, dtype='<f4')
            try:
                vec = self.server.embed_fn(samples)
                body = np.asarray(vec, dtype='<f4').tobytes()
                conn.sendall(struct.pack('<BI', 0, len(body)) + body)
            except ValueError as exc:
                msg = str(exc).encode('utf-8')
                conn.sendall(struct.pack('<BI', 1, len(msg)) + msg)


class SVClientTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.sock = Path(self.tmp.name) / 'sv.sock'
        self.vec = np.zeros(192, dtype=np.float32)
        self.vec[0] = 0.6
        self.vec[1] = 0.8
        old = os.umask(0o077)
        try:
            self.server = _FakeSVServer(str(self.sock), _FakeHandler, lambda s: self.vec)
            os.chmod(self.sock, 0o600)
        finally:
            os.umask(old)
        self.thread = threading.Thread(target=self.server.serve_forever, kwargs={'poll_interval': 0.05}, daemon=True)
        self.thread.start()
        self.addCleanup(self._stop_server)

    def _stop_server(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=2)

    def test_health_and_embedding_roundtrip(self):
        info = sv_client.health(self.sock)
        self.assertEqual(info['ok'], True)
        self.assertEqual(info['dim'], 192)
        client = sv_client.RemoteSpeakerExtractor(self.sock)
        self.addCleanup(client.close)
        samples = np.ones(sv_client.RATE, dtype=np.float32) * 0.1
        out1 = client.embedding(samples)
        out2 = client.embedding(samples)
        self.assertEqual(out1.shape, (192,))
        self.assertAlmostEqual(float(np.linalg.norm(out1)), 1.0, places=5)
        np.testing.assert_allclose(out1, self.vec, atol=1e-5)
        np.testing.assert_allclose(out2, self.vec, atol=1e-5)
        self.assertEqual(self.server.calls, 2)

    def test_rejects_short_audio_locally(self):
        client = sv_client.RemoteSpeakerExtractor(self.sock)
        self.addCleanup(client.close)
        with self.assertRaises(ValueError):
            client.embedding(np.zeros(1000, dtype=np.float32))
        self.assertEqual(self.server.calls, 0)

    def test_model_identity_and_frame_limits(self):
        with self.assertRaisesRegex(RuntimeError, '模型'):
            sv_client.wait_ready(self.sock, timeout=0)
        client = sv_client.RemoteSpeakerExtractor(self.sock)
        self.addCleanup(client.close)
        with self.assertRaises(ValueError):
            client.embedding(np.full(sv_client.RATE, np.nan, np.float32))
        self.assertEqual(self.server.calls, 0)
        with patch.object(client, '_ensure_conn_locked'), \
                patch.object(sv_client, '_recv_exact', return_value=struct.pack('<BI', 0, 2**32-1)) as recv:
            with self.assertRaises(RuntimeError):
                client.embedding(np.zeros(sv_client.RATE, np.float32))
            self.assertEqual(recv.call_count, 1)

    def test_rejects_insecure_socket_permissions(self):
        os.chmod(self.sock, 0o644)
        with self.assertRaises(PermissionError):
            sv_client.health(self.sock)
        os.chmod(self.sock, 0o600)

    def test_reconnects_after_server_restart(self):
        client = sv_client.RemoteSpeakerExtractor(self.sock)
        self.addCleanup(client.close)
        samples = np.ones(sv_client.RATE, dtype=np.float32) * 0.1
        client.embedding(samples)
        # Close and recreate server on the same socket path.
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=2)
        self.sock.unlink()
        old = os.umask(0o077)
        try:
            self.server = _FakeSVServer(str(self.sock), _FakeHandler, lambda s: self.vec)
            os.chmod(self.sock, 0o600)
        finally:
            os.umask(old)
        self.thread = threading.Thread(target=self.server.serve_forever, kwargs={'poll_interval': 0.05}, daemon=True)
        self.thread.start()
        out = client.embedding(samples)
        np.testing.assert_allclose(out, self.vec, atol=1e-5)


class EnrollmentSafetyTest(unittest.TestCase):
    def _trial(self):
        import wave
        import enroll_v2 as enroll
        import label_segments

        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.trial = root / 'trial-synthetic'
        self.template = root / 'templates' / 'owner.npy'
        self.enterContext(patch.multiple(enroll, V2_MAIN=self.template, V2_DIR=self.template.parent))
        self.ready = self.enterContext(patch.object(sv_client, 'wait_ready', return_value={'model': 'test', 'device': 'test'}))
        self.extractor = self.enterContext(patch.object(sv_client, 'RemoteSpeakerExtractor')).return_value
        self.extractor.embedding.return_value = np.eye(1, sv_client.EMBED_DIM, dtype=np.float32)[0]
        self.output = self.enterContext(patch('builtins.print'))
        # Two independent tracks. A trimmed left channel must reach the extractor.
        left = np.arange(20000, dtype='<i2')
        for name in ('event-a', 'event-b'):
            folder = self.trial / name
            folder.mkdir(parents=True)
            (folder / 'event.json').write_text(json.dumps(dict(
                mode='follow', sample_rate=16000, channels=2, frames=len(left),
                trigger_sample=2000, trigger_time='2026-01-01T10:00:00+00:00',
                speech_ranges=[[2000, 18000]], outcome='speech_captured')))
            with wave.open(str(folder / 'audio.wav'), 'wb') as wav:
                wav.setparams((2, 2, 16000, 0, 'NONE', ''))
                wav.writeframes(np.column_stack((left, -left)).tobytes())
        with patch.object(label_segments, 'encode_preview', return_value='synthetic'):
            folder, rows = label_segments.generate(self.trial)
        self.legacy = folder / 'labels-owner-v2-doubletalk.json'
        self.export = root / f'labels-v2-{self.trial.name}.json'
        self.labels = dict(version=2, trial=self.trial.name, clips=[
            dict(id=row['id'], event=row['event'], label=label, start=.25, end=row['end'])
            for row, label in zip(rows, ('self', 'other'))])
        return enroll

    def test_build_base_uses_exported_labels_and_exact_left_channel_selection(self):
        enroll = self._trial()
        self.export.write_text(json.dumps(self.labels))
        self.legacy.write_text('not the requested file')
        with patch.object(enroll.sys, 'argv', ['enroll_v2.py', '--socket', 'stub', 'build-base',
                                              '--trial-dir', str(self.trial), '--labels', str(self.export)]):
            enroll.main()
        self.extractor.close.assert_called_once()
        self.assertEqual(self.extractor.embedding.call_count, 2)
        np.testing.assert_array_equal(self.extractor.embedding.call_args_list[0].args[0],
                                      np.arange(4000, 18000, dtype=np.float32) / 32768)
        self.assertEqual(len(enroll._load_existing_profiles()), 3)

    def test_default_legacy_file_does_not_discard_particular_clip_numbers(self):
        enroll = self._trial()
        manifest = self.legacy.with_name('segments.json')
        segments = json.loads(manifest.read_text())
        for row, key in zip(segments['clips'], ('005a', '059a')):
            row['id'] = key
        manifest.write_text(json.dumps(segments))
        self.legacy.write_text(json.dumps({'clips': [{'id': '005a', 'label': 'self'},
                                                     {'id': '059a', 'label': 'other'}]}))
        enroll.build_base(self.trial, Path('stub'))
        self.assertEqual(len(enroll._load_existing_profiles()), 3)
        self.assertIn('1 真实负例', str(self.output.call_args_list))

    def test_two_sessions_without_negatives_complete_enrollment(self):
        enroll = self._trial()
        manifest = self.legacy.with_name('segments.json')
        segments = json.loads(manifest.read_text())
        segments['clips'][1]['time'] = '01-03 12:00:00'
        manifest.write_text(json.dumps(segments))
        self.labels['clips'][1]['label'] = 'self'
        self.legacy.write_text(json.dumps(self.labels))
        enroll.build_base(self.trial, Path('stub'))
        self.assertEqual(len(enroll._load_existing_profiles()), 3)
        self.assertIn('0 真实负例', str(self.output.call_args_list))

    def test_invalid_or_unfinished_labels_never_replace_a_template(self):
        enroll = self._trial()
        enroll._atomic_save_npy(self.template, np.ones(sv_client.EMBED_DIM))
        previous = self.template.read_bytes()
        a, b = self.labels['clips']
        for change in (dict(version=1), dict(trial='different'), dict(clips=[a]), dict(clips=[a, a, b]),
                       dict(clips=[a, dict(b, id='missing')]), dict(clips=[dict(a, event=b['event']), b]),
                       dict(clips=[a, dict(b, label='')]), dict(clips=[dict(a, label='mixed'), b]),
                       dict(clips=[dict(a, end=.5), b]), dict(clips=[dict(a, start=-1), b]),
                       dict(clips=[dict(a, end=1.3), b]), dict(clips=[dict(a, end=float('nan')), b])):
            with self.subTest(change=change):
                self.legacy.write_text(json.dumps({**self.labels, **change}))
                with self.assertRaises(ValueError):
                    enroll.build_base(self.trial, Path('stub'))
                self.assertEqual(self.template.read_bytes(), previous)
                self.assertEqual(list(self.template.parent.iterdir()), [self.template])
        self.ready.assert_not_called()

    def test_explicit_exports_require_a_trial_and_matching_events(self):
        enroll = self._trial()
        for field in ('version', 'trial', 'event', 'start'):
            with self.subTest(missing=field):
                data = json.loads(json.dumps(self.labels))
                record = data if field in data else data['clips'][0]
                del record[field]
                self.export.write_text(json.dumps(data))
                with self.assertRaises(ValueError):
                    enroll.build_base(self.trial, Path('stub'), self.export)
        self.ready.assert_not_called()
        self.assertFalse(self.template.exists())

    def test_incomplete_speech_and_truncated_audio_are_not_owner_samples(self):
        enroll = self._trial()
        self.export.write_text(json.dumps(self.labels))
        manifest = self.legacy.with_name('segments.json')
        original = manifest.read_text()
        data = json.loads(original)
        data['clips'][0]['kind'] = 'incomplete'
        manifest.write_text(json.dumps(data))
        with self.assertRaises(ValueError):
            enroll.build_base(self.trial, Path('stub'), self.export)
        self.ready.assert_not_called()
        manifest.write_text(original)
        wav = self.trial / 'event-a' / 'audio.wav'
        wav.write_bytes(wav.read_bytes()[:-12000])
        with self.assertRaises(ValueError):
            enroll.build_base(self.trial, Path('stub'), self.export)
        self.extractor.embedding.assert_not_called()
        self.extractor.close.assert_called_once()
        self.assertFalse(self.template.exists())

    def test_check_all_three_centers_before_replacing_the_first_template(self):
        enroll = self._trial()
        self.export.write_text(json.dumps(self.labels))
        enroll._atomic_save_npy(self.template, np.ones(sv_client.EMBED_DIM))
        previous = self.template.read_bytes()
        vec = self.extractor.embedding.return_value
        centers = [('main', vec, 1), ('normal', vec, 1), ('quiet', vec * 0, 2)]
        with patch.object(enroll, '_build_acoustic_prototypes', return_value=centers), self.assertRaises(ValueError):
            enroll.build_base(self.trial, Path('stub'), self.export)
        self.assertEqual(list(self.template.parent.iterdir()), [self.template])
        self.assertEqual(self.template.read_bytes(), previous)

    def test_record_prompt_uses_the_configured_wake_name_in_both_scenarios(self):
        import enroll_v2 as enroll
        import wake_words
        for key in ('A', 'B'):
            with (self.subTest(key=key), patch.object(wake_words, 'WAKE_NAMES', ('测试唤醒',)),
                  patch.object(enroll.sys.stdin, 'isatty', return_value=True),
                  patch.object(sv_client, 'wait_ready', return_value={'model': 'test', 'device': 'test'}),
                  patch.object(sv_client, 'RemoteSpeakerExtractor'), patch.object(enroll, '_load_existing_profiles'),
                  patch('builtins.input', return_value='q'), patch('builtins.print') as output):
                enroll.record_scenarios(key, Path('stub'), 'test')
                self.assertIn('「测试唤醒，', str(output.call_args_list))

    def test_invalid_centroid_never_replaces_valid_enrollment(self):
        import enroll_v2 as enroll
        with tempfile.TemporaryDirectory() as tmp:
            tpl = Path(tmp) / 'owner.npy'
            ref = np.ones(sv_client.EMBED_DIM, dtype=np.float32)
            enroll._atomic_save_npy(tpl, ref)
            before = tpl.read_bytes()
            for invalid in (ref * 0., ref * np.nan, ref[:-1], ref.reshape(1, -1)):
                with self.subTest(shape=invalid.shape), self.assertRaises(ValueError):
                    enroll._atomic_save_npy(tpl, invalid)
                self.assertEqual(tpl.read_bytes(), before)
            self.assertEqual(tpl.stat().st_mode & 0o777, 0o600)
            self.assertAlmostEqual(float(np.linalg.norm(np.load(tpl))), 1., places=5)

    def test_interrupt_after_pause_restarts_the_previously_active_voice_service(self):
        import enroll_v2 as enroll
        unit = 'test-room-voice.service'
        with (patch.object(enroll.sys.stdin, 'isatty', return_value=True),
              patch.object(sv_client, 'wait_ready', return_value={'model': 'test', 'device': 'test'}),
              patch.object(sv_client, 'RemoteSpeakerExtractor'),
              patch.object(enroll, '_load_existing_profiles', return_value=[]),
              patch.object(enroll.subprocess, 'run', return_value=enroll.subprocess.CompletedProcess([], 0)) as run,
              patch.object(enroll.time, 'sleep', side_effect=KeyboardInterrupt),
              patch('builtins.print'), self.assertRaises(KeyboardInterrupt)):
            enroll.record_scenarios('A', Path('stub'), 'test', pause_service=unit)
        self.assertEqual([c.args[0][2:] for c in run.call_args_list],
                         [['is-active', '--quiet', unit], ['stop', unit], ['start', unit]])

    def test_status_and_runtime_reject_the_same_corrupt_profiles(self):
        import enroll_v2 as enroll
        with tempfile.TemporaryDirectory() as tmp:
            tpl = Path(tmp) / 'owner.npy'
            enroll._atomic_save_npy(tpl, np.ones(sv_client.EMBED_DIM))
            np.save(enroll.additional_profile(tpl, 1), np.ones(sv_client.EMBED_DIM))
            enroll.additional_profile(tpl, 2).symlink_to(tpl)
            with patch.object(enroll, 'V2_MAIN', tpl):
                self.assertEqual([name for name, _ in enroll._load_existing_profiles()], ['main'])


class BedroomPolicyTest(unittest.TestCase):
    def test_invalid_profile_cannot_inflate_a_voice_score(self):
        from wake import Trial, additional_profile, unit
        from barge_in import owner_profiles
        with tempfile.TemporaryDirectory() as tmp:
            tpl = Path(tmp) / 'owner.npy'
            ref = unit([1., 0., 0., 0.])
            candidate = unit([0., 1., 0., 0.])
            np.save(tpl, ref)
            np.save(additional_profile(tpl, 1), candidate * 10)
            np.save(additional_profile(tpl, 2), candidate * np.nan)
            trial = Trial(tpl, match_threshold=.50)
            self.assertEqual(trial._profile_score(candidate), (0., None))
            self.assertEqual(len(owner_profiles(tpl)), 1)
            np.save(tpl, ref * np.nan)
            np.save(additional_profile(tpl, 1), candidate)
            with self.assertRaises(ValueError):
                trial._profile_score(candidate)
            with self.assertRaises(ValueError):
                owner_profiles(tpl)

    def test_profile_score_uses_true_maximum_across_all_slots(self):
        from wake import RATE, Trial, additional_profile, unit
        with tempfile.TemporaryDirectory() as tmp:
            tpl = Path(tmp) / 'owner.npy'
            main_v = unit([1.0, 0.0, 0.0, 0.0])
            slot3_v = unit([0.55, np.sqrt(1 - 0.55**2), 0.0, 0.0])
            np.save(tpl, main_v)
            np.save(additional_profile(tpl, 3), slot3_v)
            trial = Trial(tpl, match_threshold=.50)
            # Sample scores 0.55 against main (>=0.50), but 1.00 against slot 3.
            # Must return 1.00 (slot 3) so 0.60 reminder threshold is not falsely blocked.
            trial.finish('wake', slot3_v, np.zeros(RATE, dtype=np.float32))
            _, auth = trial.take_with_auth()
            self.assertGreater(auth['score'], 0.99)

    def test_follow_threshold_allows_040_and_disables_legacy_recheck(self):
        from wake import RATE, Trial, unit
        with tempfile.TemporaryDirectory() as tmp:
            tpl = Path(tmp) / 'owner.npy'
            np.save(tpl, unit([1.0, 0.0, 0.0, 0.0]))
            trial = Trial(tpl, array_wake=True, retry_after_wake=True,
                          match_threshold=.50, follow_threshold=.40,
                          min_wake_sec=.90, min_follow_sec=.55, follow_seconds=15)
            self.assertFalse(trial.follow_recheck)
            vec = unit([0.44, np.sqrt(1 - 0.44**2), 0.0, 0.0])
            pcm = np.zeros(RATE, dtype=np.float32)
            # Wake at 0.44 must still fail (>=0.50 required)
            trial.finish('wake', vec, pcm)
            self.assertIsNone(trial.pending)
            # Follow at 0.44 passes (>=0.40) and records threshold=0.40
            trial.finish('follow', vec, pcm)
            _, auth = trial.take_with_auth()
            self.assertEqual(auth['mode'], 'follow')
            self.assertEqual(auth['threshold'], .40)
            self.assertAlmostEqual(auth['score'], .44, places=4)
            import rpc
            rpc.require_verified(auth)

    def test_left_samples_extracts_channel_zero(self):
        from session_audio import left_samples
        stereo = np.array([[1000, -500], [2000, -1000], [-3000, 4000]], dtype='<i2')
        got = left_samples(stereo.tobytes())
        np.testing.assert_array_equal(got, np.array([1000, 2000, -3000], dtype='<i2'))

    def test_missing_left_history_does_not_authorize_right_channel_audio(self):
        from collections import deque
        from types import SimpleNamespace
        from barge_in import BargeIn, MAX_SPEECH_SECONDS, WINDOW
        from test_barge_in import Recorder
        from test_wake import read
        from wake import BASE, RATE, unit
        sample = BASE.parent / 'voice-comparison/d.mp3'
        if not sample.is_file():
            self.skipTest('optional local voice audio fixture not installed')
        speech = read(sample)
        quiet = np.zeros(RATE, np.float32)
        audio = np.concatenate((quiet, speech, quiet))
        target = unit([1.0, 0.0, 0.0, 0.0])
        history = (MAX_SPEECH_SECONDS + 4) * RATE // WINDOW
        calls = []
        ducks = []

        def drop_history(*, maxlen):
            return deque(maxlen=1 if maxlen == history else maxlen)

        def embed(samples):
            calls.append(len(samples))
            return target

        with tempfile.TemporaryDirectory() as tmp:
            tpl = Path(tmp) / 'owner.npy'
            np.save(tpl, target)
            with (patch('barge_in.open_duplex_capture', return_value=Recorder(audio, audio)),
                  patch('barge_in.deque', side_effect=drop_history)):
                with BargeIn(tpl, SimpleNamespace(embedding=embed),
                             on_duck=ducks.append, on_hold=lambda _: None,
                             on_interrupt=lambda: None, match_threshold=.50,
                             verify_channel='left') as mon:
                    self.assertTrue(mon.finished.wait(5))
                    self.assertFalse(mon.interrupted)
                    self.assertIsNone(mon.take_with_auth())
        self.assertIn(True, ducks)
        self.assertEqual(calls, [])

    def test_barge_in_left_channel_scores_left_not_right(self):
        from types import SimpleNamespace
        from unittest.mock import patch
        from barge_in import BargeIn
        from test_barge_in import Recorder
        from test_wake import read
        from wake import BASE, RATE, unit
        sample = BASE.parent / 'voice-comparison/d.mp3'
        if not sample.is_file():
            self.skipTest('optional local voice audio fixture not installed')
        speech = read(sample)
        quiet = np.zeros(RATE, np.float32)
        left = np.concatenate((quiet, speech, quiet))
        # Right has speech at half amplitude so VAD detects overlap, but its samples differ from left.
        right = np.concatenate((quiet, speech * 0.25, quiet))
        seen_rms = []
        target = unit([1.0, 0.0, 0.0, 0.0])

        def fake_embed(samples):
            rms = float(np.sqrt(np.mean(np.asarray(samples, np.float32) ** 2)))
            seen_rms.append(rms)
            return target if rms > 0.05 else unit([0.0, 1.0, 0.0, 0.0])

        with tempfile.TemporaryDirectory() as tmp:
            tpl = Path(tmp) / 'owner.npy'
            np.save(tpl, target)
            rec = Recorder(left, right)
            with patch('barge_in.open_duplex_capture', return_value=rec):
                with BargeIn(tpl, SimpleNamespace(embedding=fake_embed),
                             on_duck=lambda _: None, on_hold=lambda _: None,
                             on_interrupt=lambda: None, match_threshold=.50,
                             verify_channel='left') as mon:
                    self.assertTrue(mon.finished.wait(5))
                    captured = mon.take_with_auth()
            self.assertIsNotNone(captured)
            self.assertGreaterEqual(len(seen_rms), 1)
            self.assertTrue(all(r > 0.05 for r in seen_rms), seen_rms)


if __name__ == '__main__':
    unittest.main()
