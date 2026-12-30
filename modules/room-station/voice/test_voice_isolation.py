"""Offline ownership checks. External services, model imports and microphone are mocked."""
import contextlib
import io
import os
import socket
import stat
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import MagicMock, call, patch

# Load the actual CLI and socket lifecycle without installing the GPU/ALSA stack.
with patch.dict(sys.modules, {name: MagicMock() for name in (
        'numpy', 'sherpa_onnx', 'wake', 'sv_client', 'torch', 'torchaudio',
        'torchaudio.compliance', 'torchaudio.compliance.kaldi', 'funasr.models.eres2net.model')}):
    import enroll_v2
    import sv_server


class ListenerTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.address = Path(directory.name) / 'service.sock'

    def test_existing_listener_survives_duplicate_start_before_model_load(self):
        with sv_server._listener(self.address), patch.object(sv_server, 'ERes2NetV2Engine') as model:
            bound = self.address.lstat()
            self.assertEqual(stat.S_IMODE(bound.st_mode), 0o600)
            with self.assertRaisesRegex(RuntimeError, 'already running'):
                sv_server.serve(self.address, 'unused', 'cpu')
            model.assert_not_called()
            self.assertTrue(os.path.samestat(bound, self.address.lstat()))
        self.assertFalse(self.address.exists())

    def test_regular_file_and_links_are_never_replaced(self):
        self.address.write_bytes(b'fixture')
        with self.assertRaises(FileExistsError), sv_server._listener(self.address):
            self.fail()
        self.assertEqual(self.address.read_bytes(), b'fixture')
        link = self.address.with_name('link.sock')
        for target in (self.address, self.address.with_name('missing')):
            link.symlink_to(target)
            with self.assertRaises(FileExistsError), sv_server._listener(link):
                self.fail()
            self.assertTrue(link.is_symlink())
            link.unlink()

    def test_stale_socket_recovered_and_failed_initialization_cleans_up(self):
        with socket.socket(socket.AF_UNIX) as stale:
            stale.bind(str(self.address))
        with patch.object(sv_server, 'ERes2NetV2Engine', side_effect=RuntimeError('model failed')):
            with self.assertRaisesRegex(RuntimeError, 'model failed'):
                sv_server.serve(self.address, 'unused', 'cpu')
        self.assertFalse(self.address.exists())

    def test_shutdown_does_not_unlink_another_process_socket(self):
        with socket.socket(socket.AF_UNIX) as replacement:
            with sv_server._listener(self.address):
                self.address.unlink()
                replacement.bind(str(self.address))
                replacement.listen()
                owner = self.address.lstat()
            self.assertTrue(os.path.samestat(owner, self.address.lstat()))


class EnrollmentTest(unittest.TestCase):
    def invoke(self, args=(), *, active=True, fail_stop=False):
        result = subprocess.CompletedProcess([], 0 if active else 3)
        with (patch.object(sys, 'argv', ['enroll_v2.py', '--socket', 'mock.sock', 'record', *args]),
              patch.object(sys.stdin, 'isatty', return_value=True),
              patch.object(enroll_v2.sv_client, 'wait_ready', return_value={'model': 'mock', 'device': 'cpu'}),
              patch.object(enroll_v2.sv_client, 'RemoteSpeakerExtractor'),
              patch.object(enroll_v2, '_load_existing_profiles', return_value=[]),
              patch.object(enroll_v2, '_capture_one_utterance', side_effect=AssertionError('no microphone')),
              patch('builtins.input', return_value='q'), patch('time.sleep'),
              contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()),
              patch('subprocess.run', return_value=result) as run):
            if fail_stop:
                run.side_effect = [result, subprocess.CalledProcessError(1, 'stop')]
                with self.assertRaises(subprocess.CalledProcessError):
                    enroll_v2.main()
            else:
                enroll_v2.main()
        return run.call_args_list

    def test_default_and_legacy_opt_out_never_control_a_service(self):
        self.assertEqual(self.invoke(), [])
        self.assertEqual(self.invoke(['--no-service-pause']), [])

    def test_explicit_unit_is_restored_only_when_our_stop_succeeded(self):
        unit = 'candidate-voice@room.service'
        args = ['--pause-service', unit]
        expected = [
            call(['systemctl', '--user', 'is-active', '--quiet', unit], check=False),
            call(['systemctl', '--user', 'stop', unit], check=True),
            call(['systemctl', '--user', 'start', unit], check=True),
        ]
        self.assertEqual(self.invoke(args), expected)
        self.assertEqual(self.invoke(args, active=False), expected[:1])
        self.assertEqual(self.invoke(args, fail_stop=True), expected[:2])

    def test_reject_patterns_paths_and_other_unit_types(self):
        for unit in ('../unsafe.service', 'wild*.service', '-a.service', 'x.target', 'a b.service', 'x@.service'):
            with self.subTest(unit=unit), self.assertRaises(SystemExit):
                self.invoke(['--pause-service', unit])


if __name__ == '__main__':
    unittest.main()
