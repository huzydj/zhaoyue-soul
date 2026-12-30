"""B2. Real VAD and room client with synthetic speech, null audio and mock HTTP."""
import base64
import contextlib
import io
import importlib.util
import json
import os
import tempfile
import threading
import time
import unittest
import uuid
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import numpy as np

import assistant
import barge_in
import wake
import rpc
from test_assistant import AvatarProbe, FixtureMic, Response
from test_session_audio import Mic
from test_wake import read
from session_audio import PERIOD, SessionAudio
from wake import BASE, RATE, Engine, Trial


def proof(mode='wake'):
    return dict(mode=mode, verified=True, score=.70, threshold=.50)


class Array:
    def __init__(self, samples, silent=None):
        stereo = np.column_stack([samples, samples]).astype('<i2')
        if silent is not None:
            stereo[:, silent] = 0
        self.raw = io.BytesIO(stereo.tobytes())
        self.ready = threading.Event()
        self.closed = threading.Event()
        self.valid = True
        self.stdout = self
        self.cursor = 0

    def retained(self, sample):
        return self.valid and 0 <= sample <= self.cursor

    def open(self, channels, start):
        assert channels == 2 and start == 0
        return self

    def read(self, size):
        assert self.ready.wait(3)
        result = self.raw.read(size)
        self.cursor += len(result)//4
        if not result:
            self.closed.wait(3)
        return result

    def poll(self):
        return 0 if self.closed.is_set() else None

    def wait(self, timeout=None):
        return 0

    def skip_to_live(self):
        self.raw.seek(0, 2)

    def close(self):
        self.closed.set()

    terminate = kill = close


class Transport:
    def __init__(self, array, trigger, reply, allow, fail_device):
        self.array, self.trigger, self.reply, self.allow = array, trigger, reply, allow
        self.fail_device = fail_device
        self.held = threading.Event()
        self.events, self.puts = [], []

    def __enter__(self):
        return self

    def __exit__(self, *args):
        pass

    def observe(self, event, *args, **kwargs):
        self.events.append(event)
        if event == 'wait_hold':
            self.held.set()

    def start(self, phase):
        if phase == self.trigger:
            self.array.ready.set()
            assert self.held.wait(4)

    def post(self, _, **options):
        if not self.puts:
            self.start('asr')
            return Response(200, {'text':'讲个故事'})
        assert self.events.count('verified') == 1
        self.events.append('second_asr')
        if self.fail_device:
            self.array.valid = False
        return Response(200, {'text': self.reply})

    def put(self, url, *, json, **kwargs):
        self.start('put')
        self.puts.append((url, json))
        if len(self.puts) == 1:
            return Response(202, {'status': 'waiting'})
        assert 'terminal' in self.events
        return Response(200, {'status':'completed', 'answer':''})

    def get(self, url, **options):
        parent = self.puts[0][0]
        if url == parent + '?supplement=1':
            self.events.append('terminal')
            return Response(200, {'status':'completed', 'canSupplement':self.allow})
        assert url == parent + '/voice/stream'
        response = Response(200)
        response.headers['Content-Type'] = 'application/x-ndjson'

        def lines(chunk_size=None):
            self.start('accepted')
            yield json.dumps(dict(type='text', text='从前有只猫。', final=True))
            self.start('caption')
            if self.trigger != 'text_only':
                yield json.dumps(dict(type='audio', pcm=base64.b64encode(bytes(960)).decode()))
            self.start('text_only')
            yield json.dumps(dict(type='done'))

        response.iter_lines = lines
        return response


class VoiceDefaultsTest(unittest.TestCase):
    def test_enrollment_lists_spoken_keywords_not_the_display_label(self):
        with tempfile.TemporaryDirectory() as directory:
            trial = SimpleNamespace(template=Path(directory) / 'owner.npy', parts=[])

            def finish(*_):
                trial.template.touch()
                return {'enrolled': True}

            with (patch.object(assistant, 'WAKE_NAMES', ('你好小露', '小露小露')),
                  patch.object(assistant, 'capture', side_effect=finish), patch('builtins.input'),
                  patch('sys.stdout', new_callable=io.StringIO) as output):
                assistant.enroll(trial)
                self.assertIn('「你好小露」、「小露小露」', output.getvalue())

    def test_foreground_dialogue_uses_display_label_or_neutral_fallback(self):
        for display, expected in [({'assistantName': '晴天'}, '晴天'), ({}, '伙伴'), (False, '伙伴')]:
            with (self.subTest(display=display), patch.object(assistant.SETTINGS, 'display', display),
                  patch.object(assistant, 'Speaker'), patch.object(rpc, 'voice_turn', return_value=('早', '早安', b'', None)),
                  patch('sys.stdout', new_callable=io.StringIO) as output):
                assistant.speak_turn(SimpleNamespace(), AvatarProbe(), (b'', proof()), live=False,
                                     barge_in=False, playback=None, log_dialogue=True)
                self.assertIn(f'{expected}：早安', output.getvalue())

    def test_doctor_uses_the_serve_parser_before_opening_models(self):
        spec = importlib.util.spec_from_file_location('offline_check', BASE.parent / 'check.py')
        check = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(check)
        for voice, thresholds in [
                ({'arrayChannel': 'right'}, {}), ({'bargeIn': '0'}, {}), ({'waitForSupplement': 1}, {}),
                ({}, {'followSeconds': 4}), ({}, {'followSeconds': 30.5}), ({}, {'followSeconds': 31}),
                ({}, {'matchThreshold': .49}), ({}, {'followThreshold': .39}), ({}, {'followThreshold': True}),
                ({}, {'minWakeSec': .4}), ({}, {'minFollowSec': 3.1}), ({}, {'backend': 'unsupported'})]:
            with (self.subTest(voice=voice, thresholds=thresholds), patch.dict(assistant.VOICE, voice, clear=True),
                  patch.dict(assistant.VERIFICATION, thresholds, clear=True), patch('sys.stderr', io.StringIO()),
                  patch('wake.Engine') as engine, self.assertRaises(SystemExit) as result):
                check.voice()
            self.assertEqual(result.exception.code, 2)
            engine.assert_not_called()

    def test_array_interruption_and_supplements_require_a_shared_device_and_opt_in(self):
        both = dict(ROOM_MIC=assistant.ROOM_ARRAY, ROOM_SPEAKER=assistant.ROOM_ARRAY, ROOM_B2_WAIT='1')
        with (patch.dict(assistant.VOICE, {}, clear=True), patch.dict(assistant.VERIFICATION, {}, clear=True),
              patch.dict(os.environ, both)):
            self.assertTrue(assistant.parse_options(['serve']).barge_in)
            self.assertFalse(assistant.parse_options(['serve', '--no-barge-in']).barge_in)
            with patch.dict(assistant.VOICE, bargeIn=False):
                self.assertFalse(assistant.parse_options(['serve']).barge_in)
            with patch.dict(os.environ, ROOM_SPEAKER='other'):
                self.assertFalse(assistant.parse_options(['serve']).barge_in)
            with patch.dict(os.environ, ROOM_MIC='other'):
                self.assertFalse(assistant.parse_options(['serve']).barge_in)
            with patch.dict(assistant.VOICE, arrayChannel='left'):
                self.assertEqual(assistant.parse_options(['serve']).array_channel, 'left')

    def test_daemon_uses_the_selected_gpu_template_for_trial_consent(self):
        with (patch.dict(assistant.VERIFICATION, backend='eres2netv2'),
              patch.dict(os.environ, ROOM_SV_SOCKET='/synthetic/speaker.sock'),
              patch('sys.argv', ['assistant.py', 'serve']), patch('signal.signal'),
              patch('capture_trial.CaptureTrial.load', return_value=None) as load,
              patch.object(assistant, 'Trial', side_effect=StopIteration) as trial,
              self.assertRaises(StopIteration)):
            assistant.main()
        load.assert_called_once_with(assistant.SETTINGS.capture_trial_root('eres2netv2'))
        self.assertEqual(trial.call_args.args[0], assistant.V2_TEMPLATE)

    def test_custom_playback_gain_and_duck_ratio_scale_array_and_generic_output(self):
        with (patch.object(assistant, 'ARRAY_PLAYBACK_GAIN', .30), patch.object(assistant, 'DEFAULT_PLAYBACK_GAIN', .60),
              patch.object(assistant, 'DUCK_RATIO', .5)):
            pcm = np.array([1000, -1000], dtype='<i2').tobytes()
            for device, level in ((assistant.ROOM_ARRAY, 300), ('other', 600)):
                with patch.dict(os.environ, ROOM_SPEAKER=device):
                    gain = assistant.Speaker(None).gain
                self.assertEqual(assistant.usb_pcm(pcm, gain=gain).tolist(), [level, -level])
                self.assertEqual(assistant.usb_pcm(pcm, gain=gain, ducked=True).tolist(), [level//2, -level//2])

    def test_serve_passes_configured_voice_thresholds_and_cli_override_to_trial(self):
        settings = dict(matchThreshold=.56, followThreshold=.45, followSeconds=15,
                        minWakeSec=.90, minFollowSec=.55, backend='campplus')
        with (patch.dict(assistant.VERIFICATION, settings, clear=True),
              patch('sys.argv', ['assistant.py', 'serve', '--match-threshold', '0.60']),
              patch('signal.signal'), patch('capture_trial.CaptureTrial.load', return_value=None),
              patch.object(assistant, 'Trial', side_effect=StopIteration) as trial):
            with self.assertRaises(StopIteration):
                assistant.main()
        options = trial.call_args.kwargs
        self.assertEqual(options['match_threshold'], .60)
        self.assertEqual(options['follow_threshold'], .45)
        self.assertEqual(options['follow_seconds'], 15)
        self.assertEqual(options['min_wake_sec'], .90)
        self.assertEqual(options['min_follow_sec'], .55)


class ScriptedVad:
    """Deterministic VAD windows: contiguous loud blocks form one endpointed speech segment."""
    def __init__(self):
        self.total = 0
        self.start = None
        self.parts = []
        self.silence = 0
        self.ready = []

    def accept_waveform(self, window):
        self.total += len(window)
        if np.max(np.abs(window)) > .05:
            if self.start is None:
                self.start = self.total - len(window)
            self.parts.append(window)
            self.silence = 0
        elif self.start is not None:
            self.silence += 1
            if self.silence >= 3:
                self.ready.append((self.start, np.concatenate(self.parts)))
                self.start, self.parts, self.silence = None, [], 0

    def empty(self):
        return not self.ready

    @property
    def front(self):
        start, samples = self.ready[0]
        return SimpleNamespace(start=start, samples=samples)

    def pop(self):
        self.ready.pop(0)

    def is_speech_detected(self):
        return self.start is not None

    @property
    def current_segment(self):
        if self.start is None:
            return None
        return SimpleNamespace(start=self.start, samples=np.concatenate(self.parts))


class ShortProblemRetryTest(unittest.TestCase):
    def run_trial(self, mode, *blocks, quiet=False):
        # Zero blocks split utterances. A negative signal represents a different speaker.
        audio = np.concatenate([np.full(wake.BLOCK * abs(n or 4), np.sign(n) * .2, np.float32)
                                for n in (*blocks, 0)])
        mic = FixtureMic(np.repeat(audio, 2) if quiet else audio)
        seen = []
        read_block = mic.stdout.read

        def capture_state(size):
            if not seen or seen[-1] != trial.state:
                seen.append(trial.state)
            return read_block(size)

        def embedding(samples):
            return np.array([np.sign(np.mean(samples)), 0., 0., 0.], np.float32)

        mic.stdout.read = capture_state
        with tempfile.TemporaryDirectory() as tmp:
            trial = Trial(Path(tmp) / 'owner.npy', retry_after_wake=True, match_threshold=.50,
                          min_wake_sec=.90, min_follow_sec=.55, array_wake=quiet)
            trial.engine = SimpleNamespace(kws=SimpleNamespace(create_stream=object),
                                           detect=lambda *_: '测试唤醒', embedding=embedding)
            np.save(trial.template, embedding([1]))
            with patch('wake.create_vad', ScriptedVad), patch('wake.open_microphone', return_value=mic), \
                    patch('wake.probe'):
                trial.begin(mode)
                trial.worker.join(timeout=2)
                self.assertFalse(trial.worker.is_alive())
            return trial, seen

    def test_wake_short_straddling_hit_shows_retry_and_verifies_new_speech(self):
        trial, seen = self.run_trial('wake', 8, 0, 12)
        self.assertTrue(any(s.startswith(wake.REPEAT_PROMPT + ' · 这一句太短') for s in seen), seen)
        self.assertEqual(trial.take_with_auth()[1]['mode'], 'wake')

    def test_normal_follow_short_shows_retry_and_verifies_next_phrase(self):
        trial, seen = self.run_trial('follow', 6, 0, 12)
        self.assertTrue(any(s.startswith(wake.REPEAT_PROMPT + ' · 这一句太短') for s in seen), seen)
        self.assertEqual(trial.take_with_auth()[1]['mode'], 'follow')

    def test_follow_short_then_wrong_speaker_still_requires_owner(self):
        trial, seen = self.run_trial('follow', 6, 0, -10, 0, 12)
        self.assertTrue(any(s.startswith(wake.REPEAT_PROMPT + ' · 未确认主人') for s in seen), seen)
        self.assertEqual(trial.take_with_auth()[1]['mode'], 'follow')

    def test_unverified_quiet_wake_does_not_arm_a_retry_on_short_speech(self):
        trial, seen = self.run_trial('wake', 0, 6, 0, 14, quiet=True)
        self.assertFalse(any(s.startswith(wake.REPEAT_PROMPT) for s in seen), seen)
        self.assertIsNone(trial.pending)

    def test_repeated_short_speech_cannot_keep_a_turn_open(self):
        trial, _ = self.run_trial('follow', 6, 0, 5, 0, 12)
        self.assertIsNone(trial.pending)
        self.assertTrue(trial.state.startswith('这一句太短'), trial.state)

    def test_assistant_never_reopens_an_exhausted_follow_window(self):
        states = [
            {'matched': True, 'state': '声音匹配 · 确认后发送'},
            {'matched': False, 'state': '这一句太短，请再说长一点'},
            None,
        ]
        with tempfile.TemporaryDirectory() as tmp:
            template = Path(tmp) / 'owner.npy'
            template.write_bytes(b'synthetic')
            trial = SimpleNamespace(template=template, stop=lambda: None, capture_trial=None,
                                    take_with_auth=lambda: (b'\0\0', proof()))
            with patch.object(assistant, 'capture', side_effect=states) as capture, \
                    patch.object(assistant, 'speak_turn', return_value=None):
                assistant.listen(trial, AvatarProbe(), deadline=time.monotonic() + 30,
                                 hands_free=True, live=True)
            self.assertEqual([call.args[1] for call in capture.call_args_list], ['wake', 'follow', 'wake'])

    def test_expired_trial_is_not_reopened_on_a_later_restart(self):
        with tempfile.TemporaryDirectory() as tmp:
            template = Path(tmp) / 'owner.npy'
            template.write_bytes(b'synthetic')
            expired = SimpleNamespace(active=False, session_dir=Path(tmp))
            trial = SimpleNamespace(template=template, stop=lambda: None, capture_trial=expired)
            with patch.object(assistant, 'capture', return_value=None), patch('review_capture.generate') as generate:
                assistant.listen(trial, AvatarProbe(), deadline=time.monotonic() + 10, live=True)
            generate.assert_not_called()


class WakePromptTest(unittest.TestCase):
    def test_prompts_follow_configured_wake_names_without_fixed_person_name(self):
        names = ('测试唤醒', '备用称呼')
        with patch.object(assistant, 'WAKE_NAMES', names):
            with tempfile.TemporaryDirectory() as tmp:
                trial = SimpleNamespace(template=Path(tmp) / 'owner.npy', stop=lambda: None)
                trial.template.write_bytes(b'synthetic')
                avatar = SimpleNamespace(set_state=lambda *_: None)
                out = io.StringIO()
                with contextlib.redirect_stdout(out):
                    assistant.listen(trial, avatar, deadline=time.monotonic() - 1)
                prompt = out.getvalue()
                self.assertIn('「测试唤醒」', prompt)
                self.assertIn('「备用称呼」', prompt)
                self.assertNotIn('昭玥', prompt)
                trial.template.unlink()
                trial = SimpleNamespace(template=trial.template, parts=[], stop=lambda: None)
                def captured(*args, **kwargs):
                    trial.template.write_bytes(b'synthetic')
                    return {'enrolled': True, 'state': '声纹已注册'}
                out = io.StringIO()
                with patch('builtins.input', return_value=''), \
                        patch.object(assistant, 'capture', side_effect=captured), \
                        contextlib.redirect_stdout(out):
                    assistant.enroll(trial)
                prompt = out.getvalue()
                self.assertIn('「测试唤醒」', prompt)
                self.assertIn('「备用称呼」', prompt)
                self.assertNotIn('昭玥', prompt)


class WaitingTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        sample = BASE.parent / 'voice-comparison/d.mp3'
        if not sample.is_file() or not (BASE / 'wake-models').is_dir():
            raise unittest.SkipTest('optional local wake-models and voice audio fixtures not installed')
        cls.engine = Engine(array_wake=True)
        clip = read(sample)
        cls.vector = cls.engine.embedding(clip)
        cls.samples = (32767 * np.pad(clip, (RATE//2, RATE))).astype('<i2')

    def run_case(self, trigger='caption', reply='主角改成一只橘猫', allow=True,
                 owner=True, fail_device=False, silent=None):
        mic, avatar = Array(self.samples, silent), AvatarProbe()
        mock = Transport(mic, trigger, reply, allow, fail_device)
        with tempfile.TemporaryDirectory() as temp, patch('rpc.client', return_value=mock), \
                patch.dict(os.environ, ROOM_SPEAKER='null', ROOM_B3_SHADOW='0'), \
                patch('barge_in.open_duplex_capture', side_effect=AssertionError('second device')), \
                patch('barge_in.probe', mock.observe), patch('rpc.probe', mock.observe):
            trial = SimpleNamespace(template=Path(temp)/'profile.npy', engine=self.engine, next_sample=0,
                                    session_audio=mic, capture_trial=None, match_threshold=.50, probe_turn=uuid.uuid4())
            np.save(trial.template, self.vector if owner else -self.vector)
            captured = assistant.speak_turn(trial, avatar, (b'\0\0', proof()), live=True, barge_in=True,
                                            playback=None, log_dialogue=False)
            if captured:
                rpc.voice_turn(captured[0], voice_auth=captured[1])
            self.assertTrue(mic.closed.is_set())
            return mock, avatar

    def test_one_channel_during_silence(self):
        for silent in (0, 1):
            with self.subTest(silent=silent):
                mock, _ = self.run_case(silent=silent)
                self.assertEqual(mock.events.count('wait_commit'), 1)
                self.assertNotIn('player_write', mock.events)
                self.assertEqual(mock.puts[1][1]['voiceAuth']['mode'], 'follow')

    def test_continuous_wake_then_one_second_pause(self):
        # A single source, including the original VAD tail. Supply only the
        # requested ALSA periods to avoid any dependency on host CPU speed.
        mic, audio = Mic(), SessionAudio()
        self.addCleanup(audio.close)
        quiet = np.zeros(RATE, '<i2')
        keyword = (32767 * read(BASE/'wake-fixtures/zhaoyue-wake-sample-1.mp3')).astype('<i2')
        active = np.flatnonzero(np.abs(self.samples) > 500)
        speech = self.samples[active[0]:active[-1]+1]
        source = np.concatenate((quiet, keyword, quiet, speech, quiet, speech, quiet, quiet))
        stereo = source.repeat(2).tobytes()
        read_audio = audio._read

        def supply(reader, frames):
            cursor = audio.cursor
            missing = reader.cursor + frames - cursor
            if missing > 0:
                count = ((missing + PERIOD - 1) // PERIOD) * PERIOD
                mic.feed(stereo[4 * cursor:4 * (cursor + count)])
            return read_audio(reader, frames)

        mock = Transport(SimpleNamespace(ready=threading.Event()), 'caption', '把主角换成小狗', True, False)
        with tempfile.TemporaryDirectory() as folder, patch('rpc.client', return_value=mock), \
                patch.dict(os.environ, ROOM_SPEAKER='null', ROOM_B3_SHADOW='0'), \
                patch('session_audio.open_microphone', return_value=mic) as opened, \
                patch.object(audio, '_read', side_effect=supply), patch('barge_in.probe', mock.observe), \
                patch('wake.probe', mock.observe), patch('rpc.probe', mock.observe):
            trial = Trial(Path(folder)/'test.npy', array_wake=True, match_threshold=.50)
            trial.engine, trial.session_audio = self.engine, audio
            np.save(trial.template, self.vector)
            trial.begin('wake')
            trial.worker.join(10)
            self.assertIsNotNone(trial.pending, trial.state)
            self.assertEqual(mock.events.count('verified'), 1)
            mock.events.clear()
            captured = assistant.speak_turn(trial, AvatarProbe(), trial.take_with_auth(), live=True,
                                            barge_in=True, playback=None, log_dialogue=False)
            self.assertIsNotNone(captured)
            rpc.voice_turn(captured[0], voice_auth=captured[1])
            opened.assert_called_once()
            self.assertEqual(mock.events.count('verified'), 1)
            self.assertEqual(mock.events.count('wait_commit'), 1)
            self.assertNotIn('player_write', mock.events)
            self.assertEqual(len(mock.puts), 2)
            self.assertEqual(mock.puts[1][1]['voiceAuth']['after'], mock.puts[0][0].split('/')[-1])

    def test_playback_boundary_requires_both_channels(self):
        onset = int(np.flatnonzero(np.abs(self.samples) > 500)[0])
        for silent, transition in ((0, 'onset'), (1, 'onset'), (0, 'timeout'), (None, 'onset')):
            with self.subTest(silent=silent, transition=transition), tempfile.TemporaryDirectory() as folder:
                template = Path(folder)/'test.npy'
                np.save(template, self.vector)
                mic, events = Array(self.samples, silent), []
                monitor = barge_in.BargeIn(template, self.engine, on_duck=lambda _:None, on_hold=lambda _:None,
                                           on_interrupt=lambda:None, match_threshold=.50)
                monitor.playing.clear()
                monitor.session_audio, monitor.start_sample = mic, 0
                monitor.on_waiting = lambda *_: events.append('unexpected_supplement')

                def next_block(size):
                    block = mic.raw.read(size)
                    mic.cursor += len(block)//4
                    if ((transition == 'onset' and mic.cursor >= onset + int(.08 * RATE)) or
                            (transition == 'timeout' and 'wait_hold' in events)):
                        monitor.playing.set()
                    return block

                mic.read = next_block
                with patch.dict(os.environ, ROOM_B3_SHADOW='0'), \
                        patch('barge_in.probe', lambda name, *_a, **_k: events.append(name)), monitor:
                    self.assertTrue(monitor.finished.wait(4))
                    captured = monitor.take_with_auth()
                self.assertNotIn('unexpected_supplement', events)
                self.assertEqual('wait_hold' in events, transition == 'timeout')
                if silent is None:
                    self.assertEqual(captured[1]['mode'], 'barge')
                    self.assertIn('barge_stop', events)
                else:
                    self.assertIsNone(captured)
                    self.assertNotIn('duck', events)
                    self.assertNotIn('verified', events)

    def test_serialized_once_at_each_boundary(self):
        for trigger in ('asr', 'put', 'accepted', 'caption', 'text_only'):
            with self.subTest(trigger=trigger):
                mock, avatar = self.run_case(trigger)
                self.assertEqual(mock.events.count('wait_commit'), 1)
                self.assertEqual(mock.events.count('second_asr'), 1)
                self.assertNotIn('player_write', mock.events)
                self.assertNotIn('speaking', avatar.states)
                first, second = mock.puts
                self.assertNotEqual(first[0], second[0])
                self.assertEqual(first[1]['text'], '讲个故事')
                self.assertEqual(second[1]['text'], '主角改成一只橘猫')
                self.assertEqual(second[1]['voiceAuth']['mode'], 'follow')
                self.assertEqual(second[1]['voiceAuth']['after'], first[0].split('/')[-1])
                self.assertGreaterEqual(second[1]['voiceAuth']['score'], .50)
                if trigger == 'caption':
                    self.assertIn(('assistant','从前有只猫。',None), avatar.captions)

    def test_non_owner_acknowledgment_tool_and_device_failure(self):
        for opts in (dict(owner=False), dict(allow=False), dict(reply='嗯嗯。'),
                     dict(reply='提醒我吃饭'), dict(fail_device=True)):
            with self.subTest(**opts):
                mock, avatar = self.run_case(**opts)
                self.assertEqual(len(mock.puts), 1)
                self.assertNotIn('wait_commit', mock.events)
                self.assertEqual(mock.events.count('player_write'), 1)
                if not opts.get('owner', True) or not opts.get('allow', True):
                    self.assertNotIn('second_asr', mock.events)

    def test_expiry_and_device_loss(self):
        auth = dict(proof('follow'), after=str(uuid.uuid4()))
        with patch('rpc.client') as client:
            with self.assertRaises(ValueError):
                rpc.voice_turn(rpc._Supplement('已过期', auth['after'], time.monotonic()-1), voice_auth=auth)
            with self.assertRaises(ValueError):
                rpc.voice_turn(b'\0\0', voice_auth=proof(), valid_capture=lambda:False)
            client.assert_not_called()
            session = client.return_value.__enter__.return_value
            session.post.return_value = Response(200, {'text':'新的问题'})
            with self.assertRaises(ValueError):
                rpc.voice_turn(b'\0\0', voice_auth=proof(), valid_capture=iter([True,False]).__next__)
            session.put.assert_not_called()


if __name__ == '__main__':
    unittest.main()
