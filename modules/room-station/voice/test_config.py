"""Offline configuration tests. No audio, model, network or provider required."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

from room_settings import RoomConfig


class ConfigTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.directory = Path(temp.name)
        self.file = self.directory / 'private.json'
        self.env = {'ZHAOYUE_CONFIG': str(self.file)}
        self.config = {
            'stateDir': 'state',
            'bridge': {'host': 'localhost', 'port': 17431},
            'room': {'voice': {
                'captureDevice': 'mic', 'playbackDevice': 'speaker',
                'modelsDir': 'models',
                'speakerVerification': {'backend': 'eres2netv2', 'templateFile': 'voice/owner.npy'},
                'brain2b': {'enabled': True, 'socketPath': 'intent.sock'},
            }},
        }

    def load(self, **env):
        self.file.write_text(json.dumps(self.config))
        return RoomConfig({**self.env, **env})

    def test_paths_are_relative_to_the_file_and_templates_keep_their_backend(self):
        cfg = self.load()
        self.assertEqual(cfg.state_dir, self.directory / 'state')
        self.assertEqual(cfg.bridge_url, 'http://127.0.0.1:17431')
        self.assertEqual(cfg.template('eres2netv2'), self.directory / 'voice/owner.npy')
        self.assertNotEqual(cfg.template('campplus'), cfg.template('eres2netv2'))
        override = self.load(DSH_HOME=str(self.directory), ZHAOYUE_BRIDGE_PORT='17744')
        self.assertEqual(override.state_dir, self.directory)
        self.assertEqual(override.bridge_url, 'http://127.0.0.1:17744')

    def test_instance_defaults_match_dsh_without_a_state_dir(self):
        self.config = {}
        self.assertEqual(self.load().state_dir, self.directory / 'state')
        self.assertEqual(self.load().runtime_dir, self.directory / 'state/room-run')

    def test_missing_file_and_bad_bridge_fail_closed(self):
        with self.assertRaises(FileNotFoundError):
            RoomConfig(self.env)
        for bridge in [{'host': '0.0.0.0'}, {'host': 'example.test'}, {'port': 0},
                       {'port': True}, {'port': 70000}]:
            with self.subTest(bridge=bridge), self.assertRaises(ValueError):
                self.config['bridge'] = bridge
                self.load()

    def test_example_contains_only_sherpa_keyword_records(self):
        # Sherpa interprets a leading # as a numeric threshold, even on a comment line.
        example = Path(__file__).with_name('keywords.example.txt')
        lines = example.read_text(encoding='utf-8').splitlines()
        self.assertTrue(lines)
        for line in lines:
            self.assertRegex(line, r'^[^#@]+ @\S+$')

    def test_imports_use_private_devices_models_keywords_and_socket(self):
        models = self.directory / 'models'
        models.mkdir()
        (models / 'keywords.txt').write_text('x ī @小溪\n', encoding='utf-8')
        cfg = self.load()
        self.assertEqual(cfg.keywords({}), models / 'keywords.txt')
        source = """
import brain2b, room_settings as room, wake_words
assert (room.CAPTURE_DEVICE, room.SPEAKER) == ('mic', 'speaker')
assert room.MODELS == room.SETTINGS.base / 'models'
assert wake_words.WAKE_NAMES == ('小溪',)
assert brain2b.default_socket_path() == room.SETTINGS.base / 'intent.sock'
"""
        subprocess.run([sys.executable, '-B', '-c', source], cwd=Path(__file__).parent,
                       env={**self.env, 'HOME': str(self.directory), 'PATH': os.environ['PATH']}, check=True)
        self.config['room']['voice']['keywordsFile'] = 'custom.txt'
        self.assertEqual(self.load().keywords({}), self.directory / 'custom.txt')
        self.assertEqual(cfg.keywords({'ZHAOYUE_WAKE_KEYWORDS': '/tmp/override'}), Path('/tmp/override'))

    def test_trial_roots_follow_instance_backend_and_selected_voiceprint(self):
        from capture_trial import CaptureTrial, start_trial
        first = self.load()
        primary = first.capture_trial_root()
        self.assertTrue(primary.is_relative_to(first.state_dir))
        self.assertEqual(primary, first.capture_trial_root('eres2netv2'))
        self.assertNotEqual(primary, first.capture_trial_root('campplus'))
        trial = start_trial(primary)
        self.assertTrue(CaptureTrial.load(primary).active)
        other = self.load(DSH_HOME=str(self.directory / 'other-instance'))
        self.assertIsNone(CaptureTrial.load(other.capture_trial_root()))
        self.config['room']['voice']['speakerVerification']['templateFile'] = 'voice/another.npy'
        self.assertIsNone(CaptureTrial.load(self.load().capture_trial_root()))
        trial.stop()
        self.assertFalse(CaptureTrial.load(primary).active)
        standalone = RoomConfig({})
        self.assertEqual(standalone.capture_trial_root(), standalone.template('campplus').parent / 'capture-trial')

    def test_trial_manager_and_voice_client_share_the_configured_root(self):
        self.load()
        source = """
import capture_trial, room_settings
assert capture_trial.DEFAULT_ROOT == room_settings.SETTINGS.capture_trial_root('eres2netv2')
assert capture_trial.DEFAULT_ROOT.is_relative_to(room_settings.SETTINGS.state_dir)
"""
        subprocess.run([sys.executable, '-B', '-c', source], cwd=Path(__file__).parent,
                       env={**self.env, 'HOME': str(self.directory), 'PATH': os.environ['PATH']}, check=True)

    def test_playback_levels_and_device_names_reject_invalid_types_and_clipping(self):
        from room_settings import playback_levels, device_name
        self.assertEqual(playback_levels({}), (.12, .2, .25))
        self.assertEqual(playback_levels({'arrayPlaybackGain': 0, 'playbackGain': .5, 'duckRatio': 1}), (0, .5, 1))
        for field in ('arrayPlaybackGain', 'playbackGain', 'duckRatio'):
            for invalid in (-.01, 1.01, True, '0.3', None, float('nan')):
                with self.subTest(field=field, invalid=invalid), self.assertRaises(ValueError):
                    playback_levels({field: invalid})
        for invalid in ('', '   ', False, 0, 'mic\0', None):
            with self.subTest(device=invalid), self.assertRaises(ValueError):
                device_name(invalid)
