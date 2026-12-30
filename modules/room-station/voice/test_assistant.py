"""Replay fixed synthetic audio through the foreground assistant. Default is entirely offline."""
import argparse
import base64
import contextlib
import io
import json
import os
import re
import tempfile
import threading
import time
import uuid
import wave
from pathlib import Path
from unittest.mock import patch

import numpy as np
import requests

import assistant
import rpc
from avatar_feedback import IDLE, RoomAvatar
from test_wake import read
from wake import BASE, RATE, Engine, Trial

QUESTION = '那你再夸一句，我还想听。'


class FixtureMic:
    def __init__(self, audio):
        self.stdout = io.BytesIO((audio * 32767).astype('<i2').tobytes())

    def terminate(self):
        pass

    def poll(self):
        return 0

    def wait(self):
        return 0


class AvatarProbe:
    def __init__(self):
        self.states = []
        self.mouth = []
        self.captions = []

    def set_state(self, state):
        self.states.append(state)

    def speaking(self, playing):
        self.states.append('speaking' if playing else 'stopped')

    def set_mouth(self, value):
        self.mouth.append(value)

    def set_caption(self, speaker, text, mood=None):
        self.captions.append((speaker, text, mood))


class Response(contextlib.nullcontext):
    def __init__(self, status, body=None, audio=b''):
        super().__init__(self)
        self.status_code = status
        self.body = body
        self.content = audio
        self.closed = False
        self.headers = {'Content-Type': 'audio/mpeg'} if audio else {}

    def __exit__(self, *exc):
        self.closed = True
        return super().__exit__(*exc)

    def json(self):
        return self.body


class BridgeProbe(contextlib.nullcontext):
    def __init__(self, avatar, tts_status=200, scenario='stream'):
        super().__init__(self)
        self.avatar = avatar
        self.tts_status = tts_status
        self.submitted = None
        self.voice_auth = None
        self.scenario = scenario
        self.calls = []

    def post(self, url, *, headers, data, **options):
        assert url == 'http://127.0.0.1:17743/v1/room/voice/transcriptions'
        assert headers['Content-Type'] == 'audio/wav'
        with wave.open(io.BytesIO(data)) as wav:
            assert (wav.getframerate(), wav.getsampwidth(), wav.getnchannels()) == (16000, 2, 1)
            assert wav.getnframes() > RATE
        self.calls.append('stt')
        return Response(200, {'text': QUESTION})

    def put(self, url, *, json, **options):
        assert self.avatar.captions[-1] == ('user', QUESTION, None)
        assert self.submitted is None and json['text'] == QUESTION and url.startswith(rpc.base_url)
        uuid.UUID(url.removeprefix(rpc.base_url))
        self.submitted = url
        self.voice_auth = json.get('voiceAuth')
        self.calls.append('put')
        raise requests.Timeout('模拟登记成功、回执途中断开')

    def get(self, url, **options):
        if url == self.submitted:
            self.calls.append('get')
            if len(self.calls) == 3:
                return Response(202, {'status': 'waiting'})
            if self.scenario == 'disconnect':
                assert self.avatar.states[-1] == 'stopped' and self.avatar.captions[-1] == ('assistant', '', None)
                assert self.stream_response.closed
            return Response(200, {'status': 'completed', 'answer': '[语音]【语气：俏皮】听到了。'})
        if url == self.submitted + '/voice/stream':
            assert options['stream'] and self.calls == ['stt', 'put', 'get']
            self.calls.append('stream')
            response = self.stream_response = Response(200)
            response.headers['Content-Type'] = 'application/x-ndjson'
            def lines(*, chunk_size):
                assert chunk_size is None
                if self.scenario == 'unsupported':
                    yield json.dumps({'type': 'error', 'code': 'stream_unsupported'}).encode()
                    return
                yield json.dumps({'type': 'text', 'text': '【语', 'final': False}).encode()
                assert self.avatar.captions[-1] == ('user', QUESTION, None)
                yield json.dumps({'type': 'text', 'text': '[语音]【语气：俏皮】听到', 'final': False}).encode()
                assert self.avatar.captions[-1] == ('assistant', '听到', 'playful')
                if self.scenario == 'quit_before_audio':
                    raise KeyboardInterrupt
                pcm = np.full(2400, 32000, '<i2').tobytes()
                frame = json.dumps({'type': 'audio', 'pcm': base64.b64encode(pcm).decode('ascii')}).encode()
                yield frame
                # The very first audio reached the ALSA writer while the stream was open.
                assert self.avatar.states[-1] == 'speaking'
                if self.scenario == 'disconnect':
                    return
                if self.scenario == 'quit':
                    raise KeyboardInterrupt
                yield json.dumps({'type': 'text', 'text': '[语音]【语气：俏皮】听到了。', 'final': True}).encode()
                yield frame
                yield json.dumps({'type': 'done'}).encode()
            response.iter_lines = lines
            return response
        assert url == self.submitted + '/voice'
        assert self.avatar.captions[-1] == ('assistant', '听到了。', 'playful')
        self.calls.append('tts')
        if self.tts_status != 200:
            return Response(self.tts_status, {'code': 'synthesis_failed'})
        return Response(200, audio=(BASE / 'wake-fixtures/zhaoyue-wake-sample-1.mp3').read_bytes())


def check_renderer(tmp):
    runtime = Path(tmp) / 'zhaoyue-lite'
    runtime.mkdir()
    (runtime / 'url').write_text('http://127.0.0.1:12345')
    updates = []
    sent = threading.Condition()
    online = threading.Event()
    online.set()
    disconnected = threading.Event()

    def post(self, port, action, value):
        if not online.is_set():
            disconnected.set()
            return False
        with sent:
            updates.append((action, value))
            sent.notify_all()
        return True

    with patch.dict(os.environ, XDG_RUNTIME_DIR=tmp), patch.object(RoomAvatar, '_post', post), \
         patch('avatar_feedback.RENEW_SECONDS', .10):
        avatar = RoomAvatar()
        try:
            avatar.set_state('listening')
            avatar.set_caption('user', QUESTION)
            avatar.set_caption('assistant', '听到了。', 'playful')
            avatar.speaking(True)
            speaking = ('dialogue', {'phase': 'speaking', 'speaker': 'assistant', 'text': '听到了。', 'mood': 'playful'})
            with sent:
                assert sent.wait_for(lambda: speaking in updates, 2)
            for value in range(18):
                avatar.set_mouth(value / 20)
                time.sleep(.01)
            with sent:
                assert sent.wait_for(lambda: updates.count(speaking) >= 2, 1)
            avatar.set_caption('assistant', '')
            with sent:
                assert sent.wait_for(lambda: updates[-1] == ('dialogue', {'phase': 'speaking', 'speaker': None, 'text': ''}), 2)
            avatar.set_caption('assistant', '最终字幕', 'shy')
            with sent:
                assert sent.wait_for(lambda: updates[-1] == (
                    'dialogue', {'phase': 'speaking', 'speaker': 'assistant', 'text': '最终字幕', 'mood': 'shy'}), 2)
            avatar.speaking(False)
            with sent:
                assert sent.wait_for(lambda: updates[-1] == ('mouth', None), 1)
            online.clear()
            avatar.set_caption('user', '断线期间的上一句')
            assert disconnected.wait(1)
            avatar.set_caption('assistant', '现在的回复')
            online.set()
            current = ('dialogue', {'phase': 'thinking', 'speaker': 'assistant', 'text': '现在的回复'})
            with sent:
                assert sent.wait_for(lambda: current in updates, 2)
        finally:
            avatar.close()
    phases = [v['phase'] for action, v in updates if action == 'dialogue']
    assert phases[:5] == ['idle', 'listening', 'thinking', 'thinking', 'speaking']
    assert all(v['text'] != '断线期间的上一句' for action, v in updates if action == 'dialogue')
    assert updates[-1] == ('dialogue', IDLE)


def check_duplex_pause():
    pcm = np.full(1920, 12000, '<i2').tobytes()
    with patch.dict(os.environ, ROOM_SPEAKER='null'):
        # Finish a pending capture even when the last reply block was already drained.
        avatar = AvatarProbe()
        speaker = assistant.Speaker(avatar, on_started=lambda: None)
        drained = threading.Event()
        verified = threading.Event()

        def confirm_after_drain():
            if drained.wait(2) and speaker.process.poll() is not None and speaker.playing:
                speaker.set_hold(True)
                speaker.interrupt()
                verified.set()

        def mouth(value):
            if value == 0:
                drained.set()

        worker = threading.Thread(target=confirm_after_drain)
        with patch.object(avatar, 'set_mouth', mouth), patch.object(assistant, 'CANDIDATE_TIMEOUT', 1):
            with speaker:
                speaker.write_stereo(pcm)
                speaker.set_duck(True)
                worker.start()
        worker.join(3)
        assert verified.is_set() and speaker.cut.is_set() and not worker.is_alive()
        assert avatar.states == ['speaking', 'stopped']

        # A stuck detector cannot indefinitely stall audio or spin on the null sink.
        avatar = AvatarProbe()
        with patch.object(assistant, 'CANDIDATE_TIMEOUT', .080), assistant.Speaker(
                avatar, on_started=lambda: None) as speaker:
            speaker.write_stereo(pcm)
            with patch.object(speaker, '_write_block', wraps=speaker._write_block) as write:
                speaker.set_duck(True)
                speaker.set_hold(True)
                speaker.write_stereo(pcm)
            assert not speaker.ducked.is_set() and not speaker.cut.is_set()
            assert write.call_count <= 6 and avatar.mouth[-1] == avatar.mouth[0] > 0

        # A stream error must bypass the ordinary drain/verification wait.
        with contextlib.suppress(KeyboardInterrupt):
            with assistant.Speaker(AvatarProbe(), on_started=lambda: None) as speaker:
                speaker.write_stereo(pcm)
                speaker.set_hold(True)
                raise KeyboardInterrupt
        assert speaker.process.poll() is not None and not speaker._held


def replay(live):
    samples = read(BASE.parent / 'voice-comparison/d.mp3')
    keyword = read(BASE / 'wake-fixtures/zhaoyue-wake-sample-0.mp3')
    silence = np.zeros(RATE, np.float32)
    fixture = np.concatenate((silence, keyword, silence, samples, silence, silence))
    engine = Engine()
    with tempfile.TemporaryDirectory() as tmp:
        trial = Trial(Path(tmp) / 'synthetic.npy')
        trial.engine = engine
        avatar = AvatarProbe()
        try:
            assistant.listen(trial, avatar, deadline=time.monotonic() + 5, hands_free=True)
        except ValueError as exc:
            assert '声纹' in str(exc)
        else:
            raise AssertionError('无模板开启免按键')
        np.save(trial.template, engine.embedding(samples))
        bridge = BridgeProbe(avatar)
        original_receipt = rpc.receipt

        def marked_receipt(session, url, *, text=None, **kwargs):
            if text is not None:
                cleaned = re.sub(r'[^\u4e00-\u9fff]', '', text)
                if not re.fullmatch(r'[那哪]你再夸一?句[我还還想聽听]+', cleaned):
                    raise AssertionError(f'合成样本转写超出预期，尚未提交：{text!r}')
                text = f'（房间语音合成样本联调）识别到“{text}”。请仅回复“收到”，无需使用工具。'
            return original_receipt(session, url, text=text, **kwargs)

        played = []
        original_write = assistant.Speaker.write_stereo

        def checked_write(speaker, pcm):
            original_write(speaker, pcm)
            played.append(len(pcm))

        with contextlib.ExitStack() as stack:
            stack.enter_context(patch('wake.open_microphone', side_effect=lambda: FixtureMic(fixture)))
            if live:
                stack.enter_context(patch.object(rpc, 'receipt', marked_receipt))
                avatar = RoomAvatar()
                stack.callback(avatar.close)
            else:
                stack.enter_context(patch.object(rpc, 'client', return_value=bridge))
                stack.enter_context(patch.dict(os.environ, ROOM_SPEAKER='null', XDG_RUNTIME_DIR=tmp))
                marker = Path(tmp) / 'zhaoyue-b-probe.until'
                marker.touch(mode=0o600)
                marker.write_text(str(int(time.time()) + 300))
            stack.enter_context(patch.object(assistant.Speaker, 'write_stereo', checked_write))
            assistant.listen(trial, avatar, deadline=time.monotonic() + 30, hands_free=True, once=True)
        assert played and min(played) > 0, '待测回复未完成播放'
        if not live:
            rows = [json.loads(line) for line in (Path(tmp) / 'zhaoyue-b-probe.jsonl').read_text().splitlines()]
            assert [row['event'] for row in rows] == [
                'wake', 'endpoint', 'speech_span', 'verified', 'asr_start', 'asr_end', 'bridge_submit',
                'bridge_accepted', 'first_text', 'first_pcm', 'player_write', 'player_done']
            assert all(set(row) <= {'event', 'turn', 'mono_ns', 'lag_ms', 'request'} for row in rows)
            assert {row['turn'] for row in rows} == {trial.probe_turn.hex[:12]}
            assert all(a['mono_ns'] <= b['mono_ns'] for a, b in zip(rows, rows[1:]))
            assert rows[1]['lag_ms'] >= 0
            assert rows[2]['lag_ms'] >= 1250
            assert rows[6]['request'] == rows[7]['request'] == uuid.UUID(bridge.submitted.split('/')[-1]).hex[:12]
            assert bridge.calls == ['stt', 'put', 'get', 'stream']
            assert bridge.voice_auth['mode'] == 'wake' and bridge.voice_auth['verified'] is True
            assert bridge.voice_auth['score'] >= bridge.voice_auth['threshold']
            assert avatar.states[-4:] == ['thinking', 'speaking', 'stopped', 'idle']
            assert avatar.mouth and 0 < max(avatar.mouth) <= 1
            proof = bridge.voice_auth
            failed = BridgeProbe(avatar, tts_status=502)
            with patch.object(rpc, 'client', return_value=failed):
                heard, reply, audio, notice = rpc.voice_turn(np.zeros(RATE * 2, '<i2').tobytes(), voice_auth=proof, on_caption=avatar.set_caption)
            assert reply == '听到了。' and audio == b'' and '502' in notice
            assert avatar.captions[-2:] == [('user', QUESTION, None), ('assistant', reply, 'playful')]
            for scenario in ('unsupported', 'disconnect'):
                bridge = BridgeProbe(avatar, scenario=scenario)
                with patch.object(rpc, 'client', return_value=bridge), patch.dict(os.environ, ROOM_SPEAKER='null'):
                    with assistant.Speaker(avatar) as speaker:
                        heard, reply, audio, notice = rpc.voice_turn(np.zeros(RATE * 2, '<i2').tobytes(), voice_auth=proof,
                                                                    on_caption=avatar.set_caption, on_pcm=speaker.write_mono, stop_playback=speaker.stop)
                    assert reply == '听到了。'
                    if scenario == 'unsupported':
                        assert audio and not notice and bridge.calls[-2:] == ['get', 'tts']
                        assistant.play(audio, avatar)
                    else:
                        assert audio == b'' and '提前结束' in notice and 'tts' not in bridge.calls
            before_audio = BridgeProbe(avatar, scenario='quit_before_audio')
            fake_audio = np.zeros(RATE * 2, '<i2').tobytes()
            with (patch.object(rpc, 'client', return_value=before_audio),
                  patch.object(assistant, 'capture', return_value={'matched': True}),
                  patch.object(trial, 'take_with_auth', return_value=(fake_audio, proof)),
                  patch.object(assistant.subprocess, 'Popen', side_effect=AssertionError('取消后启动了播放设备'))):
                try:
                    assistant.listen(trial, avatar, hands_free=True, once=True, deadline=time.monotonic() + 2)
                except KeyboardInterrupt:
                    assert avatar.states[-1] == 'idle' and before_audio.stream_response.closed
                    assert before_audio.calls[-1] == 'stream'
                else:
                    raise AssertionError('首块前的退出信号被吞掉')
            bridge = BridgeProbe(avatar, scenario='quit')
            with patch.object(rpc, 'client', return_value=bridge), patch.dict(os.environ, ROOM_SPEAKER='null'):
                try:
                    with assistant.Speaker(avatar) as speaker:
                        rpc.voice_turn(np.zeros(RATE * 2, '<i2').tobytes(), voice_auth=proof,
                                       on_caption=avatar.set_caption, on_pcm=speaker.write_mono, stop_playback=speaker.stop)
                except KeyboardInterrupt:
                    assert speaker.process.poll() is not None and avatar.states[-1] == 'stopped'
                    assert bridge.calls[-1] == 'stream'
                else:
                    raise AssertionError('退出信号被吞掉')
            count = len(avatar.captions)
            assert rpc.spoken_reply('<cot text=害羞>我在。</cot>') == ('我在。', 'shy')
            assert rpc.spoken_reply('我说的【语气：生气】是标签。') == ('我说的【语气：生气】是标签。', None)
            assert rpc.spoken_reply('【语气：惊讶】[不回]') == ('', None)

            # A short deadline, an explicit rejection or a non-owner clip cannot contact the bridge.
            generated = iter([FixtureMic(fixture), FixtureMic(np.zeros(0, np.float32))])
            with patch('wake.open_microphone', side_effect=lambda: next(generated)), \
                 patch.object(rpc, 'client', side_effect=AssertionError('未经同意访问了桥')):
                try:
                    assistant.listen(trial, avatar, deadline=time.monotonic() + 12, approve=lambda _: False)
                except RuntimeError as exc:
                    assert '麦克风没有数据' in str(exc)
                assistant.listen(trial, avatar, hands_free=True, deadline=time.monotonic() - 1)
            np.save(trial.template, -engine.embedding(samples))
            generated = iter([FixtureMic(fixture), FixtureMic(np.zeros(0, np.float32))])
            with patch('wake.open_microphone', side_effect=lambda: next(generated)), \
                 patch.object(rpc, 'client', side_effect=AssertionError('其他声纹进入了房间会话')):
                try:
                    assistant.listen(trial, avatar, hands_free=True, deadline=time.monotonic() + 12)
                except RuntimeError as exc:
                    assert '麦克风没有数据' in str(exc)
            assert len(avatar.captions) == count
            check_renderer(tmp)
            check_duplex_pause()
        extremes = np.arange(-32768, 32768, dtype='<i2')
        # Odd network boundaries and signed extrema must produce identical 48 kHz stereo frames.
        blocks = []
        with assistant.Speaker(avatar) as speaker:
            speaker.write_stereo = lambda data: blocks.append(assistant.usb_pcm(data))
            raw = extremes.tobytes()
            for i in range(0, len(raw), 199):
                speaker.write_mono(raw[i:i+199])
        frames = np.concatenate(blocks).reshape(-1, 2)
        assert len(frames) == len(extremes) * 2
        assert np.array_equal(frames[:, 0], frames[:, 1])
        assert np.array_equal(frames[1::2, 0], assistant.usb_pcm(raw))
        assert frames.min() == -6553 and frames.max() == 6553
        limited = assistant.usb_pcm(extremes.tobytes())
        assert limited.min() == -6553 and limited.max() == 6553
        with patch.dict(os.environ, ROOM_SPEAKER=assistant.ROOM_ARRAY):
            array_speaker = assistant.Speaker(avatar)
        limited = assistant.usb_pcm(extremes.tobytes(), gain=array_speaker.gain)
        ducked = assistant.usb_pcm(extremes.tobytes(), gain=array_speaker.gain, ducked=True)
        assert limited.min() == -3932 and limited.max() == 3932
        assert ducked.min() == -983 and ducked.max() == 983


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--live', action='store_true', help='提交一条标记的合成测试到真实房间会话，经 FreeDSP 播报')
    args = parser.parse_args()
    replay(args.live)
    print('合成唤醒 → 房间请求 → FreeDSP 播放完成。' if args.live else '离线唤醒、增量字幕、首块 PCM 播放、断流去重、MP3 回退与 USB 分设备限幅通过。')
