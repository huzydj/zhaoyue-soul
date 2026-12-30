"""Offline unit and integration tests for the local 2B GPU voice-intent router."""
import contextlib
import http.server
import json
import os
import socketserver
import tempfile
import threading
import time
import unittest
import uuid
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import assistant
import brain2b
import rpc
from test_assistant import AvatarProbe


class _UnixHTTPServer(socketserver.ThreadingMixIn, socketserver.UnixStreamServer):
    daemon_threads = True


class _FakeBrain2BServer:
    def __init__(self, handler_fn, *, mode=0o600, delay=0.0):
        self._tmp = tempfile.TemporaryDirectory(prefix='b2b-')
        self.sock_path = Path(self._tmp.name) / 'brain2b.sock'
        self.requests = []
        self._handler_fn = handler_fn
        self._mode = mode
        self._delay = delay
        self._server = None
        self._thread = None

    def __enter__(self):
        parent = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, fmt, *args):
                pass

            def do_GET(self):
                if self.path == '/health':
                    body = b'{"status":"ok"}'
                    self.send_response(200)
                    self.send_header('Content-Type', 'application/json')
                    self.send_header('Content-Length', str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                    return
                self.send_response(404)
                self.end_headers()

            def do_POST(self):
                length = int(self.headers.get('Content-Length', '0'))
                payload = json.loads(self.rfile.read(length).decode('utf-8'))
                parent.requests.append(payload)
                if parent._delay:
                    time.sleep(parent._delay)
                label = parent._handler_fn(payload)
                body = json.dumps({
                    'choices': [{'message': {'content': label}}],
                }, ensure_ascii=False).encode('utf-8')
                try:
                    self.send_response(200)
                    self.send_header('Content-Type', 'application/json')
                    self.send_header('Content-Length', str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                except (BrokenPipeError, ConnectionResetError):
                    pass

        self._server = _UnixHTTPServer(str(self.sock_path), Handler)
        os.chmod(self.sock_path, self._mode)
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)
        self._thread.start()
        return self

    def __exit__(self, *exc):
        if self._server:
            self._server.shutdown()
            self._server.server_close()
        if self._thread:
            self._thread.join(timeout=2)
        self._tmp.cleanup()


class _FakeResponse(contextlib.nullcontext):
    def __init__(self, status, body):
        super().__init__(self)
        self.status_code = status
        self._body = body
        self.headers = {}

    def json(self):
        return self._body


class Brain2BUnitTest(unittest.TestCase):
    def test_hard_mute_deterministic_phrases(self):
        for text in (
            '先这样吧', '闭麦', '闭麦吧', '退下吧', '小汐闭麦', '小汐，先这样吧',
            '行了先这样吧', '好了没事了退下吧', '先别听了', '今天就聊到这里吧',
            '不用回我了', '关麦吧',
        ):
            with self.subTest(mute=text):
                self.assertTrue(brain2b.is_hard_mute(text))

        for text in (
            '', '晚安，我要睡了', '先这样定，然后帮我查天气', '闭麦是什么意思？',
            '退下吧但是先帮我定闹钟', '今天好累啊', '明天八点叫我',
        ):
            with self.subTest(keep=text):
                self.assertFalse(brain2b.is_hard_mute(text))

    def test_unexpected_json_shapes_fall_back_and_do_not_swallow_controls(self):
        with _FakeBrain2BServer(lambda _: '附和') as srv:
            for text in ('请停一下', '等一下', '不对我说的是周五', '把声音调小一点', '先闭麦吧', '明天几点了？'):
                self.assertFalse(brain2b.is_backchannel(text, srv.sock_path), text)
        with patch.object(brain2b, '_check_private_socket', return_value='fake'), \
                patch.object(brain2b, '_UnixHTTP') as client:
            resp = client.return_value.getresponse.return_value
            resp.status = 200
            for invalid in (b'null', b'[]', b'{"choices":null}', b'{"choices":[{"message":null}]}'):
                resp.read.return_value = invalid
                self.assertFalse(brain2b.is_farewell('今天很累', 'fake'))
                with self.assertRaises(RuntimeError):
                    brain2b.health('fake')

    def test_socket_roundtrip_permissions_and_fail_open(self):
        def route(payload):
            sys_msg = payload['messages'][0]['content']
            user_msg = payload['messages'][-1]['content']
            self.assertEqual(payload['temperature'], 0)
            self.assertEqual(payload['chat_template_kwargs'], {'enable_thinking': False})
            if '道别' in sys_msg:
                return '结束' if ('晚安' in user_msg or '拜拜' in user_msg) else '正常'
            if '残句' in sys_msg:
                return '半句' if '如果' in user_msg else '完整'
            if '纯附和' in sys_msg:
                return '附和' if '原来' in user_msg else '实质'
            return '未知'

        with _FakeBrain2BServer(route) as srv:
            self.assertEqual(brain2b.health(srv.sock_path), {'status': 'ok'})
            self.assertTrue(brain2b.is_farewell('晚安猫猫，我要睡了', srv.sock_path))
            self.assertFalse(brain2b.is_farewell('今天好累啊', srv.sock_path))
            # Question mark bypasses 2B call entirely.
            before = len(srv.requests)
            self.assertFalse(brain2b.is_farewell('晚安用英文怎么说？', srv.sock_path))
            self.assertEqual(len(srv.requests), before)

            # Known dangling stub bypasses 2B call at 0ms.
            self.assertTrue(brain2b.is_incomplete('那个，帮我查一下', srv.sock_path))
            self.assertEqual(len(srv.requests), before)
            self.assertTrue(brain2b.is_incomplete('如果明天不下雨的话', srv.sock_path))
            self.assertFalse(brain2b.is_incomplete('帮我查明天杭州天气', srv.sock_path))

            self.assertTrue(brain2b.is_backchannel('哦原来是这样啊', srv.sock_path))
            self.assertFalse(brain2b.is_backchannel('不对我说的是明天', srv.sock_path))

        # World-readable socket must be rejected (health raises, classifiers fail-open False).
        with _FakeBrain2BServer(route, mode=0o644) as insecure:
            with self.assertRaises(PermissionError):
                brain2b.health(insecure.sock_path)
            self.assertFalse(brain2b.is_farewell('晚安', insecure.sock_path))
            self.assertFalse(brain2b.is_incomplete('如果明天不下雨的话', insecure.sock_path))
            self.assertFalse(brain2b.is_backchannel('哦原来是这样', insecure.sock_path))

        # Timeout fails open cleanly.
        with _FakeBrain2BServer(route, delay=0.25) as slow:
            self.assertFalse(brain2b.is_farewell('晚安', slow.sock_path, timeout=0.05))
            self.assertFalse(brain2b.is_backchannel('哦原来如此', slow.sock_path, timeout=0.05))

        # Missing socket fails open cleanly.
        missing = Path('/tmp/nonexistent-zhaoyue-brain2b-test.sock')
        self.assertFalse(brain2b.is_farewell('晚安', missing))
        self.assertFalse(brain2b.is_backchannel('哦原来如此', missing))


class Brain2BIntegrationTest(unittest.TestCase):
    def test_mute_question_is_not_a_command(self):
        self.assertFalse(rpc.ends_conversation('先这样吧？', rpc.END_PHRASES))
        self.assertTrue(rpc.ends_conversation('先这样吧。', rpc.END_PHRASES))

    def test_routing_uses_one_deadline_and_rechecks_capture_before_caption(self):
        auth = dict(verified=True, mode='follow', threshold=.40, score=.65)
        with patch.object(rpc, 'client', return_value=contextlib.nullcontext()), \
                patch.object(brain2b, 'is_farewell', return_value=False), \
                patch.object(brain2b, 'is_incomplete', return_value=True) as half, \
                patch.object(rpc, 'receipt', return_value={'answer': ''}) as send, \
                patch.object(rpc.time, 'monotonic', side_effect=[1., 2.]):
            rpc.voice_turn(b'', voice_auth=auth, brain_socket='fake', allow_continuation=True,
                           pre_transcribed='今天下午', end_phrases=rpc.END_PHRASES)
            half.assert_not_called()
            send.assert_called_once()
        captions = []
        with patch.object(rpc, 'client', return_value=contextlib.nullcontext()), \
                patch.object(brain2b, 'is_farewell', return_value=False), \
                patch.object(brain2b, 'is_incomplete', return_value=True), \
                patch.object(rpc, 'receipt') as send:
            allowed = iter([True, True, False])
            with self.assertRaisesRegex(ValueError, '采音状态'):
                rpc.voice_turn(b'', voice_auth=auth, brain_socket='fake', allow_continuation=True,
                               valid_capture=lambda: next(allowed), on_caption=lambda *args: captions.append(args),
                               pre_transcribed='今天下午', end_phrases=rpc.END_PHRASES)
            send.assert_not_called()
            self.assertFalse(captions)

    def _make_router(self):
        def route(payload):
            sys_msg = payload['messages'][0]['content']
            user_msg = payload['messages'][-1]['content']
            if '道别' in sys_msg:
                return '结束' if ('晚安' in user_msg or '睡了' in user_msg) else '正常'
            if '残句' in sys_msg:
                return '半句' if ('如果' in user_msg or '帮我查一下' == user_msg) else '完整'
            if '纯附和' in sys_msg:
                return '附和' if ('原来如此' in user_msg or '原来是这样' in user_msg) else '实质'
            return '正常'
        return _FakeBrain2BServer(route)

    def test_prepare_supplement_filters_backchannel_and_keeps_substantive(self):
        proof = {'verified': True, 'mode': 'follow', 'threshold': 0.40, 'score': 0.68}
        parent = uuid.uuid4()
        turn = uuid.uuid4()

        class FakeSession(contextlib.nullcontext):
            def __init__(self, heard):
                super().__init__(self)
                self._heard = heard

            def get(self, url, **kwargs):
                return _FakeResponse(200, {'status': 'completed', 'canSupplement': True, 'lastTool': None})

            def post(self, url, **kwargs):
                return _FakeResponse(200, {'text': self._heard})

        with self._make_router() as srv:
            with patch.object(rpc, 'client', return_value=FakeSession('哦原来是这样啊')):
                result = rpc.prepare_supplement(b'\x00' * 3200, proof, turn, parent, lambda: True,
                                                brain_socket=srv.sock_path)
                self.assertIsNone(result)

            with patch.object(rpc, 'client', return_value=FakeSession('不对我说的是明天')):
                result = rpc.prepare_supplement(b'\x00' * 3200, proof, turn, parent, lambda: True,
                                                brain_socket=srv.sock_path)
                self.assertIsNotNone(result)
                supp, out_proof = result
                self.assertEqual(supp.text, '不对我说的是明天')
                self.assertEqual(out_proof['after'], str(parent))

    def test_hard_mute_and_warm_farewell_auto_close(self):
        submitted = []

        class FakeSession(contextlib.nullcontext):
            def __init__(self, transcripts):
                super().__init__(self)
                self._transcripts = transcripts

            def post(self, url, **kwargs):
                return _FakeResponse(200, {'text': next(self._transcripts)})

            def put(self, url, *, json, **kwargs):
                submitted.append(json)
                return _FakeResponse(200, {'status': 'completed', 'answer': '晚安呀，快去睡吧！'})

        with self._make_router() as srv:
            # 1) Hard mute raises ConversationEnded without calling bridge PUT.
            with patch.object(rpc, 'client', return_value=FakeSession(iter(['闭麦吧']))):
                with self.assertRaises(rpc.ConversationEnded):
                    rpc.voice_turn(b'\x00' * 3200,
                                   voice_auth={'verified': True, 'mode': 'follow', 'threshold': 0.40, 'score': 0.75},
                                   end_phrases=rpc.END_PHRASES, brain_socket=srv.sock_path)
            self.assertEqual(submitted, [])

            # 2) Warm farewell calls bridge, plays reply, and closes follow-up mic (next capture is 'wake').
            transcripts = iter(['晚安猫猫，我要睡了'])
            modes = []
            avatar = AvatarProbe()
            trial = SimpleNamespace(
                template=SimpleNamespace(is_file=lambda: True),
                stop=lambda: None,
                capture_trial=None,
                brain_socket=srv.sock_path,
                take_with_auth=lambda: (b'\x00' * 3200, {'verified': True, 'mode': 'wake', 'threshold': 0.50, 'score': 0.78}),
            )

            def fake_capture(_, mode, deadline, av, *, follow_seconds=None):
                modes.append((mode, follow_seconds))
                return {'matched': True} if len(modes) == 1 else None

            with patch.object(rpc, 'client', side_effect=lambda: FakeSession(transcripts)), \
                    patch.object(rpc, 'streamed_reply', return_value=('晚安呀，快去睡吧！', b'', '')), \
                    patch.object(assistant, 'capture', fake_capture), \
                    patch.dict(os.environ, ROOM_SPEAKER='null'):
                assistant.listen(trial, avatar, deadline=time.monotonic() + 5, hands_free=True,
                                 live=True, barge_in=False, log_dialogue=False)

            self.assertEqual(len(submitted), 1)
            self.assertEqual(submitted[0]['text'], '晚安猫猫，我要睡了')
            # Second capture immediately returned to 'wake' instead of staying in 'follow'!
            self.assertEqual(modes, [('wake', None), ('wake', None)])

    def test_incomplete_utterance_merges_with_conservative_auth(self):
        for auth2_score, expected_mode, expected_threshold in (
            (0.52, 'wake', 0.50),
            (0.45, 'follow', 0.40),
        ):
            with self.subTest(auth2_score=auth2_score):
                submitted = []
                transcripts = iter(['那个，帮我查一下', '明天杭州天气'])
                captures = []

                class FakeSession(contextlib.nullcontext):
                    def __init__(self):
                        super().__init__(self)

                    def post(self, url, **kwargs):
                        return _FakeResponse(200, {'text': next(transcripts)})

                    def put(self, url, *, json, **kwargs):
                        submitted.append(json)
                        return _FakeResponse(200, {'status': 'completed', 'answer': '明天多云转晴。'})

                audio_queue = iter([
                    (b'\x00' * 3200, {'verified': True, 'mode': 'wake', 'threshold': 0.50, 'score': 0.72}),
                    (b'\x01' * 3200, {'verified': True, 'mode': 'follow', 'threshold': 0.40, 'score': auth2_score}),
                ])
                trial = SimpleNamespace(
                    template=SimpleNamespace(is_file=lambda: True),
                    stop=lambda: None,
                    capture_trial=None,
                    brain_socket=None,
                    take_with_auth=lambda: next(audio_queue),
                )

                def fake_capture(_, mode, deadline, av, *, follow_seconds=None):
                    captures.append((mode, follow_seconds))
                    if len(captures) <= 2:
                        return {'matched': True}
                    return None

                with self._make_router() as srv:
                    trial.brain_socket = srv.sock_path
                    with patch.object(rpc, 'client', side_effect=lambda: FakeSession()), \
                            patch.object(rpc, 'streamed_reply', return_value=('明天多云转晴。', b'', '')), \
                            patch.object(assistant, 'capture', fake_capture), \
                            patch.dict(os.environ, ROOM_SPEAKER='null'):
                        assistant.listen(trial, AvatarProbe(), deadline=time.monotonic() + 5,
                                         hands_free=True, live=True, barge_in=False, log_dialogue=False)

                self.assertEqual(captures, [('wake', None), ('follow', 4.5), ('follow', None)])
                self.assertEqual(len(submitted), 1)
                self.assertEqual(submitted[0]['text'], '那个，帮我查一下，明天杭州天气')
                auth = submitted[0]['voiceAuth']
                rpc.require_verified(auth)
                self.assertEqual(auth['mode'], expected_mode)
                self.assertEqual(auth['threshold'], expected_threshold)
                self.assertAlmostEqual(auth['score'], auth2_score)
                # Both cases stay below reminder write floor 0.60 when continuation is weaker.
                self.assertLess(auth['score'], 0.60)

    def test_incomplete_utterance_timeout_submits_original_without_data_loss(self):
        submitted = []
        transcripts = iter(['如果明天不下雨的话'])
        captures = []

        class FakeSession(contextlib.nullcontext):
            def __init__(self):
                super().__init__(self)

            def post(self, url, **kwargs):
                return _FakeResponse(200, {'text': next(transcripts)})

            def put(self, url, *, json, **kwargs):
                submitted.append(json)
                return _FakeResponse(200, {'status': 'completed', 'answer': '嗯，你想干嘛呀？'})

        trial = SimpleNamespace(
            template=SimpleNamespace(is_file=lambda: True),
            stop=lambda: None,
            capture_trial=None,
            brain_socket=None,
            take_with_auth=lambda: (b'\x00' * 3200, {'verified': True, 'mode': 'wake', 'threshold': 0.50, 'score': 0.79}),
        )

        def fake_capture(_, mode, deadline, av, *, follow_seconds=None):
            captures.append((mode, follow_seconds))
            if len(captures) == 1:
                return {'matched': True}
            if len(captures) == 2:
                return {'matched': False, 'state': '本轮等待结束'}
            return None

        with self._make_router() as srv:
            trial.brain_socket = srv.sock_path
            with patch.object(rpc, 'client', side_effect=lambda: FakeSession()), \
                    patch.object(rpc, 'streamed_reply', return_value=('嗯，你想干嘛呀？', b'', '')), \
                    patch.object(assistant, 'capture', fake_capture), \
                    patch.dict(os.environ, ROOM_SPEAKER='null'):
                assistant.listen(trial, AvatarProbe(), deadline=time.monotonic() + 5,
                                 hands_free=True, live=True, barge_in=False, log_dialogue=False)

        self.assertEqual(captures, [('wake', None), ('follow', 4.5), ('follow', None)])
        self.assertEqual(len(submitted), 1)
        self.assertEqual(submitted[0]['text'], '如果明天不下雨的话')
        self.assertAlmostEqual(submitted[0]['voiceAuth']['score'], 0.79)

    def test_continuation_deadline_does_not_stop_the_room_daemon(self):
        auth = {'verified': True, 'mode': 'wake', 'threshold': .50, 'score': .79}
        trial = SimpleNamespace(template=SimpleNamespace(is_file=lambda: True), stop=lambda: None,
                                capture_trial=None, take_with_auth=lambda: (b'original', auth))
        for expired in (False, True):
            with self.subTest(outer_deadline_expired=expired):
                clock = [1.]
                modes = []
                def capture(_, mode, deadline, av, *, follow_seconds=None):
                    modes.append((mode, follow_seconds))
                    if len(modes) == 1:
                        return {'matched': True}
                    if len(modes) == 2:
                        self.assertEqual(deadline, 8. if expired else 19.)
                        clock[0] = deadline
                    return None
                with patch.object(assistant, 'capture', capture), \
                        patch.object(assistant, 'time', SimpleNamespace(monotonic=lambda: clock[0])), \
                        patch.object(assistant, 'speak_turn', side_effect=[
                            rpc.IncompleteUtterance('我刚才想说', auth), None]) as speak:
                    assistant.listen(trial, AvatarProbe(), deadline=8. if expired else float('inf'),
                                     hands_free=True, live=True, log_dialogue=False)
                self.assertEqual(speak.call_count, 1 if expired else 2)
                self.assertEqual(modes, [('wake', None), ('follow', 4.5)] + ([] if expired else [('follow', None)]))
                if not expired:
                    self.assertEqual(speak.call_args.args[2], (b'', auth))
                    self.assertEqual(speak.call_args.kwargs['pre_transcribed'], '我刚才想说')
                    self.assertFalse(speak.call_args.kwargs['allow_continuation'])

    def test_incomplete_utterance_cancelled_by_hard_mute(self):
        submitted = []
        transcripts = iter(['那个，帮我查一下', '先这样吧'])
        captures = []

        class FakeSession(contextlib.nullcontext):
            def __init__(self):
                super().__init__(self)

            def post(self, url, **kwargs):
                return _FakeResponse(200, {'text': next(transcripts)})

            def put(self, url, *, json, **kwargs):
                submitted.append(json)
                return _FakeResponse(200, {'status': 'completed', 'answer': '不应触发'})

        audio_queue = iter([
            (b'\x00' * 3200, {'verified': True, 'mode': 'wake', 'threshold': 0.50, 'score': 0.72}),
            (b'\x01' * 3200, {'verified': True, 'mode': 'follow', 'threshold': 0.40, 'score': 0.71}),
        ])
        trial = SimpleNamespace(
            template=SimpleNamespace(is_file=lambda: True),
            stop=lambda: None,
            capture_trial=None,
            brain_socket=None,
            take_with_auth=lambda: next(audio_queue),
        )

        def fake_capture(_, mode, deadline, av, *, follow_seconds=None):
            captures.append((mode, follow_seconds))
            return {'matched': True} if len(captures) <= 2 else None

        with self._make_router() as srv:
            trial.brain_socket = srv.sock_path
            with patch.object(rpc, 'client', side_effect=lambda: FakeSession()), \
                    patch.object(assistant, 'capture', fake_capture), \
                    patch.dict(os.environ, ROOM_SPEAKER='null'):
                assistant.listen(trial, AvatarProbe(), deadline=time.monotonic() + 5,
                                 hands_free=True, live=True, barge_in=False, log_dialogue=False)

        self.assertEqual(submitted, [])
        self.assertEqual(captures, [('wake', None), ('follow', 4.5), ('wake', None)])

    def test_warm_farewell_barge_in_does_not_close_followup(self):
        modes = []
        sent = []
        trial = SimpleNamespace(
            template=SimpleNamespace(is_file=lambda: True),
            stop=lambda: None,
            capture_trial=None,
            take_with_auth=lambda: (b'bye', {'verified': True, 'mode': 'wake', 'threshold': 0.50, 'score': 0.8}),
        )

        def fake_capture(_, mode, deadline, av, *, follow_seconds=None):
            modes.append(mode)
            return {'matched': True} if len(modes) == 1 else None

        def fake_speak(t, av, data, **kwargs):
            sent.append(data[0])
            if data[0] == b'bye':
                # Simulate barge-in during farewell playback: returns interrupted utterance.
                t._close_after_reply = True
                return (b'wait-one-more-thing', {'verified': True, 'mode': 'barge', 'threshold': 0.50, 'score': 0.75})
            return None

        with patch.object(assistant, 'capture', fake_capture), patch.object(assistant, 'speak_turn', fake_speak):
            assistant.listen(trial, AvatarProbe(), deadline=time.monotonic() + 5,
                             hands_free=True, live=True, barge_in=True, log_dialogue=False)

        self.assertEqual(sent, [b'bye', b'wait-one-more-thing'])
        # After barged-in follow-up finishes, room stays in 'follow' mode!
        self.assertEqual(modes, ['wake', 'follow'])


if __name__ == '__main__':
    unittest.main()
