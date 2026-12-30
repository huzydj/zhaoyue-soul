"""Exercise intentional room stream cancellation on a real loopback socket."""
import json
import tempfile
from pathlib import Path
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from unittest.mock import patch

import requests

import rpc


class StalledStream(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'

    def log_message(self, *_):
        pass

    def do_GET(self):
        self.server.paths.append(self.path)
        if not self.path.endswith('/voice/stream'):
            self.send_error(500)
            return
        self.send_response(200)
        self.send_header('Content-Type', 'application/x-ndjson')
        self.send_header('Transfer-Encoding', 'chunked')
        if self.server.explicit_close:
            self.send_header('Connection', 'close')
        self.end_headers()
        event = json.dumps({'type': 'audio', 'pcm': 'AAAA'}).encode() + b'\n'
        self.wfile.write(f'{len(event):x}\r\n'.encode() + event + b'\r\n')
        self.wfile.flush()
        # Stall with a valid partial response. The test must return before this
        # timeout and the server should see the subscriber close its connection.
        self.connection.settimeout(3)
        try:
            if not self.connection.recv(1):
                self.server.disconnected.set()
        except TimeoutError:
            pass
        self.close_connection = True


class CancellationTest(unittest.TestCase):
    def test_only_assistant_directions_drive_room_moods(self):
        for cue, mood in (("开心", "happy"), ("俏皮", "playful"), ("轻声温柔", "warm"), ("轻声，害羞", "shy"),
                          ("惊讶", "surprised"), ("悲伤", "sad"), ("生气", "angry"), ("困倦", "sleepy"),
                          ("认真", "focused")):
            with self.subTest(cue=cue):
                self.assertEqual(rpc.spoken_reply(f"【语气：{cue}】收到。"), ("收到。", mood))
                self.assertEqual(rpc.spoken_reply(f'<cot text="{cue}">收到。</cot>'), ("收到。", mood))
        self.assertEqual(rpc.spoken_reply("开心，睡觉吧。"), ("开心，睡觉吧。", None))
        self.assertEqual(rpc.spoken_reply("【语气：生气】[沉默]"), ("", None))
        self.assertEqual(rpc.preview_reply("【语气：生气"), ("", None))

    def test_receipt_keeps_server_detail_and_uses_neutral_fallbacks(self):
        session = unittest.mock.Mock()
        response = session.get.return_value
        response.status_code = 200
        for detail, expected in [('', '本轮未能完成回复'), ('模型暂不可用', '模型暂不可用')]:
            response.json.return_value = {'status': 'failed', 'error': detail}
            with self.assertRaisesRegex(RuntimeError, '^' + expected + '$'):
                rpc.receipt(session, 'request')
        with self.assertRaisesRegex(RuntimeError, '^本轮等待超时$'):
            rpc.receipt(session, 'request', timeout_sec=0)

    def test_cancel_unblocks_body_read(self):
        for explicit_close in (False, True):
            with self.subTest(explicit_close=explicit_close), ThreadingHTTPServer(
                ('127.0.0.1', 0), StalledStream,
            ) as server:
                server.paths = []
                server.disconnected = threading.Event()
                server.explicit_close = explicit_close
                thread = threading.Thread(target=server.serve_forever, kwargs={'poll_interval': .02}, daemon=True)
                thread.start()
                first_audio = threading.Event()
                token = rpc.StreamCancellation()

                def interrupt():
                    if first_audio.wait(2):
                        # Let the streaming thread enter its next blocking read.
                        time.sleep(.10)
                        token.cancel()
                        token.cancel()

                interrupter = threading.Thread(target=interrupt, daemon=True)
                interrupter.start()
                try:
                    with requests.Session() as session:
                        session.trust_env = False
                        started = time.monotonic()
                        with self.assertRaises(rpc.VoiceInterrupted):
                            rpc.streamed_reply(
                                session, f'http://127.0.0.1:{server.server_port}/requests/1',
                                {'status': 'waiting'}, None, lambda _: first_audio.set(),
                                cancellation=token,
                            )
                        self.assertLess(time.monotonic() - started, 1.5)
                    self.assertTrue(token.cancelled)
                    self.assertTrue(server.disconnected.wait(1))
                    self.assertEqual(server.paths, ['/requests/1/voice/stream'])
                finally:
                    interrupter.join(2)
                    server.shutdown()
                    thread.join(1)

    def test_pre_cancel_does_not_connect(self):
        token = rpc.StreamCancellation()
        token.cancel()
        with patch('rpc.client') as client, self.assertRaises(rpc.VoiceInterrupted):
            rpc.voice_turn(b'\0\0', cancellation=token)
        client.assert_not_called()

    def test_unverified_never_opens_client(self):
        for proof in (None, {}, dict(verified=True, score=.59, threshold=.20, mode='wake'),
                      dict(verified=True, score=.42, threshold=.39, mode='follow'),
                      dict(verified=True, score=.399, threshold=.40, mode='follow'),
                      dict(verified=True, score=.499, threshold=.5, mode='barge'),
                      dict(verified=True, score=.61, threshold=.499, mode='barge'),
                      dict(verified=True, score=.60, threshold=.65, mode='barge')):
            with patch('rpc.client') as factory:
                with self.assertRaises(ValueError):
                    rpc.voice_turn(b'00', voice_auth=proof)
                with self.assertRaises(ValueError):
                    rpc.room_reply('test', voice_auth=proof)
                factory.assert_not_called()

    def test_current_turn_floor_includes_barge(self):
        for mode in ('wake', 'follow', 'barge'):
            rpc.require_verified(dict(verified=True, score=.50, threshold=.50, mode=mode))
        rpc.require_verified(dict(verified=True, score=.40, threshold=.40, mode='follow'))
        rpc.require_verified(dict(verified=True, score=.45, threshold=.40, mode='follow'))

    def test_exit_phrase_is_not_submitted(self):
        with patch('rpc.client') as factory:
            session = factory.return_value.__enter__.return_value
            response = session.post.return_value
            response.status_code = 200
            response.json.return_value = {'text': '<|zh|> 你好，小汐，先这样吧。 '}
            with self.assertRaises(rpc.ConversationEnded) as ended:
                rpc.voice_turn(b'\0\0', end_phrases=rpc.END_PHRASES,
                               voice_auth=dict(verified=True, mode='follow', score=.8, threshold=.5))
            self.assertEqual(ended.exception.heard, '你好，小汐，先这样吧。')
            session.put.assert_not_called()

    def test_exit_matches_only_the_whole_utterance(self):
        for text in ('先这样', '结束对话！', '小汐小汐，结束聊天。', '你好， 小汐。聊到这里吧。', '小汐，先这样吧。'):
            self.assertTrue(rpc.ends_conversation(text, rpc.END_PHRASES), text)
        for text in ('我先这样设置，结束对话吧', '“结束对话”是什么意思？', '先这样，但是还有一个问题'):
            self.assertFalse(rpc.ends_conversation(text, rpc.END_PHRASES), text)
        self.assertFalse(rpc.ends_conversation('先这样', ()))

    def test_wake_names_alone_are_not_submitted(self):
        for name in ('小汐', '你好小汐', '小汐小汐', '小汐，小汐。', '你好，小汐。'):
            with self.subTest(name=name), patch('rpc.client') as factory:
                session = factory.return_value.__enter__.return_value
                response = session.post.return_value
                response.status_code = 200
                response.json.return_value = {'text': name}
                show = unittest.mock.Mock()
                with self.assertRaises(rpc.WakeNameOnly):
                    rpc.voice_turn(b'\0\0', on_caption=show, ignore_wake_name=True,
                                   voice_auth=dict(verified=True, mode='wake', score=.8, threshold=.5))
                session.put.assert_not_called()
                show.assert_not_called()


class RoomCredentialTest(unittest.TestCase):
    def test_room_credential_in_state_dir(self):
        with tempfile.TemporaryDirectory() as temp, patch.object(rpc.SETTINGS, 'state_dir', Path(temp)):
            path = Path(temp) / 'room-voice.token'
            (Path(temp) / 'desktop-pet.token').write_text('d' * 48)
            with self.assertRaises(RuntimeError):
                rpc.token()
            path.write_text('r' * 48)
            path.chmod(0o644)
            with self.assertRaises(RuntimeError):
                rpc.token()
            path.chmod(0o600)
            with rpc.client() as session:
                self.assertFalse(session.trust_env)
                self.assertEqual(session.headers['Authorization'], 'Bearer ' + 'r' * 48)
            path.rename(Path(temp) / 'real')
            path.symlink_to('real')
            with self.assertRaises(RuntimeError):
                rpc.token()


if __name__ == '__main__':
    unittest.main()
