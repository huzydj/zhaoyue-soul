"""Authenticated room-only requests to the local companion bridge."""
import base64
import io
import json
import os
import re
import socket
import stat
import threading
import time
import uuid
import wave
from contextlib import contextmanager, nullcontext
from dataclasses import dataclass
from pathlib import Path

import requests
from room_settings import SETTINGS
from avatar_moods import MOOD_HINTS
from wake_words import WAKE_KEYS, spoken_key

root = Path(__file__).resolve().parent.parent
base_url = SETTINGS.bridge_url + '/v1/room/requests/'
poll_interval = 0.3
ROOM_MATCH_FLOOR = .50
ROOM_FOLLOW_FLOOR = .40
END_PHRASES = frozenset((
    '先这样', '先这样吧', '今天就先这样吧', '结束对话', '结束聊天',
    '聊到这里', '聊到这里吧', '今天就聊到这里吧', '我们先聊到这里吧',
))

_PROBE_EVENTS = frozenset("""
wake wake_feedback follow_open endpoint short verified rejected timeout asr_start asr_end wake_only exit
bridge_submit bridge_accepted first_text first_pcm mp3_ready player_write player_done
duck unduck barge_trim barge_hold barge_resume barge_stop player_cut player_cut_done duplex_unavailable failed
wait_open wait_ready wait_hold wait_commit wait_resume wait_skip wait_expired speech_span
warm_start warm_resident warm_ready warm_failed
""".split())


def probe(event, turn, *, request=None, parent=None, lag_ms=None):
    """Best-effort local timings. Never serialize caller data or exceptions."""
    if event not in _PROBE_EVENTS or not isinstance(turn, uuid.UUID):
        return
    try:
        at = time.monotonic_ns()
        runtime = os.environ.get('XDG_RUNTIME_DIR', '')
        if not os.path.isabs(runtime):
            return
        uid = os.getuid()
        directory = os.open(runtime, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            owner = os.fstat(directory)
            if owner.st_uid != uid or owner.st_mode & 0o077:
                return

            def private(info):
                return (stat.S_ISREG(info.st_mode) and info.st_uid == uid and
                        info.st_nlink == 1 and stat.S_IMODE(info.st_mode) == 0o600)

            flags = os.O_NOFOLLOW | os.O_NONBLOCK
            marker = os.open('zhaoyue-b-probe.until', flags | os.O_RDONLY, dir_fd=directory)
            try:
                info = os.fstat(marker)
                if not private(info) or not 0 < info.st_size <= 32:
                    return
                value = os.read(marker, 33).strip()
                if not re.fullmatch(rb'\d{1,12}(?:\.\d{1,9})?', value):
                    return
                now, until = time.time(), float(value)
                if not (now < until <= min(now, info.st_mtime) + 3600):
                    return
            finally:
                os.close(marker)
            row = {'mono_ns': at, 'event': event, 'turn': turn.hex[:12]}
            if isinstance(request, uuid.UUID):
                row['request'] = request.hex[:12]
            if isinstance(parent, uuid.UUID):
                row['parent'] = parent.hex[:12]
            if type(lag_ms) is int and 0 <= lag_ms <= 120000:
                row['lag_ms'] = lag_ms
            output = os.open('zhaoyue-b-probe.jsonl', flags | os.O_APPEND | os.O_WRONLY | os.O_CREAT,
                             0o600, dir_fd=directory)
            try:
                if private(os.fstat(output)):
                    os.write(output, (json.dumps(row, separators=(',', ':')) + '\n').encode('ascii'))
            finally:
                os.close(output)
        finally:
            os.close(directory)
    except (OSError, ValueError, OverflowError):
        pass


class VoiceInterrupted(Exception):
    """The listener interrupted this reply's audio stream."""


class ConversationEnded(Exception):
    def __init__(self, heard):
        super().__init__(heard)
        self.heard = heard


class WakeNameOnly(Exception):
    """The verified speaker called the room assistant and is still waiting to speak."""


class IncompleteUtterance(Exception):
    """Local 2B router detected a cut-off half-sentence; wait briefly for continuation."""
    def __init__(self, heard, voice_auth):
        super().__init__(heard)
        self.heard = heard
        self.voice_auth = voice_auth


class StreamCancellation:
    """Wake a blocked stream read when the microphone thread interrupts playback."""

    def __init__(self):
        self._lock = threading.Lock()
        self._cancelled = False
        self._socket = None

    @property
    def cancelled(self):
        with self._lock:
            return self._cancelled

    def cancel(self):
        with self._lock:
            if self._cancelled:
                return
            self._cancelled = True
            if self._socket is not None:
                try:
                    # The response owner closes it after its blocked read returns.
                    # Response.close() here would contend for the buffered reader.
                    self._socket.shutdown(socket.SHUT_RDWR)
                except OSError:
                    pass

    def check(self):
        if self.cancelled:
            raise VoiceInterrupted()

    @contextmanager
    def bind(self, response):
        raw = getattr(response, 'raw', None)
        sock = getattr(getattr(raw, 'connection', None), 'sock', None)
        if sock is None:
            # With a Connection: close response, urllib3 may detach the socket from
            # HTTPConnection while the body is still using its socket-backed reader.
            body = getattr(raw, '_fp', None)
            reader = getattr(getattr(body, 'fp', None), 'raw', None)
            sock = getattr(reader, '_sock', None)
        with self._lock:
            self._socket = sock
        try:
            self.check()
            yield
        finally:
            with self._lock:
                self._socket = None


def ends_conversation(heard, phrases):
    if not phrases or '?' in heard or '？' in heard:
        return False
    text = spoken_key(heard)
    return text in phrases or any(text.startswith(name) and text[len(name):] in phrases for name in WAKE_KEYS)


def spoken_reply(raw):
    # Only explicit voice performance directions can choose an expression.
    body = re.sub(r'(?m)^[^\S\r\n]*\[语音\][^\S\r\n]*', '', str(raw or '')).strip()
    hints = []
    def _collect_dir(match):
        hints.append(match.group(1))
        return ''
    body = re.sub(r'(?m)^[^\S\r\n]*【语气[：:]([^】\n]*)(?:】|$)[^\S\r\n]*', _collect_dir, body)
    hints.extend(re.findall(r'<cot\s+text=([^<>\n]{1,40})>', body, re.I))
    text = re.sub(r'</?cot\b[^>]*(?:>|$)', '', body, flags=re.I).strip()
    if text in ('', '[不回]', '【不回】', '[沉默]', '【沉默】'):
        return '', None
    for hint in hints:
        for word in re.split(r"""[,，、;；\s"']+""", hint):
            for mood, names in MOOD_HINTS.items():
                if word in names:
                    return text, mood
    return text, None


def token():
    room = SETTINGS.state_dir / 'room-voice.token'
    try:
        mode = room.lstat().st_mode
    except FileNotFoundError as exc:
        raise RuntimeError('未配置独立房间接口凭据') from exc
    else:
        if not stat.S_ISREG(mode) or stat.S_IMODE(mode) != 0o600:
            raise RuntimeError('房间接口令牌需要是权限为 0600 的常规文件')
    try:
        value = room.read_text(encoding='utf-8').strip()
    except OSError as exc:
        raise RuntimeError('未找到房间接口凭据') from exc
    if len(value) < 32 or value.startswith('dpapi:'):
        raise RuntimeError('房间接口凭据无效')
    return value


def client():
    session = requests.Session()
    session.trust_env = False
    session.headers['Authorization'] = 'Bearer ' + token()
    return session


def check(response, expected):
    if response.status_code in expected:
        return
    try:
        body = response.json()
    except ValueError:
        body = {}
    detail = body.get('error') or body.get('code') if isinstance(body, dict) else None
    raise RuntimeError(f'房间接口 HTTP {response.status_code} · {str(detail or "请求失败")[:160]}')


def receipt(session, url, *, text=None, voice_auth=None, wait=False, timeout_sec=120, cancellation=None,
            valid_capture=None):
    """Ambiguous writes are reconciled with a GET using the same request ID."""
    deadline = time.monotonic() + timeout_sec
    put = text is not None
    while (remaining := deadline - time.monotonic()) > 0:
        if cancellation:
            cancellation.check()
        timeout = min(10, remaining)
        try:
            if put:
                if valid_capture is not None and not valid_capture():
                    raise ValueError('采音状态已变，请重新唤醒')
                put = False
                body = {'text': text}
                if voice_auth is not None:
                    body['voiceAuth'] = voice_auth
                response = session.put(url, json=body, timeout=timeout, allow_redirects=False)
            else:
                response = session.get(url, timeout=timeout, allow_redirects=False)
                if text is not None and response.status_code == 404 and response.json().get('code') == 'unknown_request':
                    put = True
                    time.sleep(min(poll_interval, remaining))
                    continue
        except (requests.ConnectionError, requests.Timeout):
            time.sleep(min(poll_interval, remaining))
            continue
        check(response, (200, 202))
        data = response.json()
        if data.get('status') == 'failed':
            raise RuntimeError(data.get('error') or '本轮未能完成回复')
        if not wait or data.get('status') == 'completed':
            return data
        time.sleep(min(poll_interval, remaining))
    raise RuntimeError('本轮等待超时')


def require_verified(voice_auth):
    if isinstance(voice_auth, dict) and voice_auth.get('verified') is True:
        mode = voice_auth.get('mode')
        threshold, score = voice_auth.get('threshold'), voice_auth.get('score')
        floor = ROOM_FOLLOW_FLOOR if mode == 'follow' else ROOM_MATCH_FLOOR
        if (mode in ('wake', 'follow', 'barge') and type(score) in (int, float)
                and type(threshold) in (int, float)
                and floor <= threshold <= score <= 1):
            return
    raise ValueError('未确认本句声纹，未提交到主人会话')


def room_reply(text, timeout_sec=120, *, request_id=None, voice_auth=None):
    require_verified(voice_auth)
    text = str(text or '').strip()
    if not text:
        raise ValueError('消息不能为空')
    url = base_url + str(request_id or uuid.uuid4())
    with client() as session:
        return str(receipt(session, url, text=text, voice_auth=voice_auth, wait=True, timeout_sec=timeout_sec).get('answer') or '').strip()


def preview_reply(raw):
    # A delta can split either a stage direction or a silence marker (including on later lines).
    value = str(raw or '').strip()
    if any(marker.startswith(value) for marker in ('[语音]', '[不回]', '【不回】', '[沉默]', '【沉默】')):
        return '', None
    value = re.sub(r'(?m)^[^\S\r\n]*\[语音\][^\S\r\n]*', '', value)
    if any(marker.startswith(value) for marker in ('【语气：', '【语气:', '[不回]', '【不回】', '[沉默]', '【沉默】')):
        return '', None
    # Hide incomplete line-leading [语音] or 【语气： prefix on the trailing line while streaming.
    value = re.sub(r'(?m)^[^\S\r\n]*(?:\[(?:语(?:音)?)?|【(?:语(?:气(?:[：:][^】\n]*)?)?)?)$', '', value)
    # Tags may end mid-token while rendering a snapshot.
    value = re.sub(r'<[^<>]*$', '', value)
    text, mood = spoken_reply(value)
    if any(marker.startswith(text) for marker in ('[不回]', '【不回】', '[沉默]', '【沉默】')):
        return '', None
    return text, mood


def reply_audio(session, url):
    response = session.get(url + '/voice', timeout=90, allow_redirects=False)
    check(response, (200,))
    if response.headers.get('Content-Type', '').split(';')[0] != 'audio/mpeg' or not response.content:
        raise ValueError('房间接口没有返回 MP3')
    return response.content


def streamed_reply(session, url, accepted, on_caption, on_pcm, stop_playback=None, cancellation=None, probe_turn=None):
    final = False
    answer = ''
    caption = None
    audio_started = False
    text_started = False
    fallback = False
    notice = ''
    try:
        if cancellation:
            cancellation.check()
        with (
            session.get(url + '/voice/stream', stream=True, timeout=(5, 185), allow_redirects=False) as response,
            cancellation.bind(response) if cancellation else nullcontext(),
        ):
            if response.status_code != 200:
                try:
                    code = response.json().get('code')
                except (ValueError, AttributeError):
                    code = None
                fallback = response.status_code in (404, 405, 501) or code == 'stream_unsupported'
                if not fallback:
                    check(response, (200,))
            if not fallback:
                if response.headers.get('Content-Type', '').split(';')[0] != 'application/x-ndjson':
                    raise ValueError('房间接口没有返回音频事件流')
                # The bridge flushes each NDJSON line as a separate HTTP chunk.
                for line in response.iter_lines(chunk_size=None):
                    if cancellation:
                        cancellation.check()
                    if not line:
                        continue
                    event = json.loads(line)
                    kind = event['type']
                    if kind == 'text':
                        final = event.get('final') is True
                        snapshot = spoken_reply(event['text']) if final else preview_reply(event['text'])
                        answer = snapshot[0]
                        if answer and not text_started:
                            text_started = True
                            probe('first_text', probe_turn)
                        if on_caption and snapshot != caption and (answer or caption):
                            on_caption('assistant', *snapshot)
                        caption = snapshot
                    elif kind == 'audio':
                        pcm = base64.b64decode(event['pcm'], validate=True)
                        if pcm:
                            if not audio_started:
                                probe('first_pcm', probe_turn)
                            audio_started = True
                            on_pcm(pcm)
                    elif kind == 'done':
                        if not final:
                            raise RuntimeError('房间语音流未交付最终回复')
                        return answer, b'', ''
                    elif kind == 'error':
                        if not audio_started and event.get('code') == 'stream_unsupported':
                            fallback = True
                            break
                        raise RuntimeError(event.get('error') or '房间语音流中断')
                else:
                    raise RuntimeError('房间语音流提前结束')
    except (requests.RequestException, RuntimeError, ValueError, KeyError, OSError) as exc:
        if cancellation:
            cancellation.check()
        notice = str(exc)
        if stop_playback:
            stop_playback()
        # Release a provisional subtitle before any potentially slow receipt recovery.
        if on_caption and caption and caption[0]:
            caption = caption if final else ('', None)
            on_caption('assistant', *caption)
    # Text survives a synthesis failure or an interrupted audio connection.
    if cancellation:
        cancellation.check()
    if not final:
        data = accepted if accepted.get('status') == 'completed' else receipt(
            session, url, wait=True, cancellation=cancellation)
        if cancellation:
            cancellation.check()
        snapshot = spoken_reply(str(data.get('answer') or ''))
        answer = snapshot[0]
        if on_caption and snapshot != caption and (answer or caption):
            on_caption('assistant', *snapshot)
    if fallback and answer:
        try:
            if cancellation:
                cancellation.check()
            audio = reply_audio(session, url)
            if cancellation:
                cancellation.check()
            probe('mp3_ready', probe_turn)
            return answer, audio, ''
        except (requests.RequestException, RuntimeError, ValueError) as exc:
            if cancellation:
                cancellation.check()
            notice = str(exc)
    return answer, b'', notice


def _transcribe(session, pcm, probe_turn, timeout=45):
    stream = io.BytesIO()
    with wave.open(stream, 'wb') as wav:
        wav.setparams((1, 2, 16000, 0, 'NONE', ''))
        wav.writeframes(pcm)
    room_base = base_url.removesuffix('requests/')
    probe('asr_start', probe_turn)
    response = session.post(room_base + 'voice/transcriptions', data=stream.getvalue(),
                            headers={'Content-Type': 'audio/wav'}, timeout=timeout, allow_redirects=False)
    check(response, (200,))
    heard = re.sub(r'<\|[^|]+\|>', '', response.json()['text']).strip()
    probe('asr_end', probe_turn)
    return heard


def transcribe_pcm(pcm, probe_turn=None, timeout=15):
    with client() as session:
        return _transcribe(session, pcm, probe_turn, timeout=timeout)


@dataclass(frozen=True)
class _Supplement:
    text: str
    after: str
    expires: float


def prepare_supplement(pcm, proof, turn, parent, active, *, brain_socket=None):
    """Keep old playback recoverable until an ordinary parent has completed."""
    require_verified(proof)
    if proof['mode'] != 'follow' or not isinstance(parent, uuid.UUID) or not active():
        return None
    with client() as session:
        previous = receipt(session, base_url + str(parent) + '?supplement=1', wait=True, timeout_sec=4)
        if previous.get('canSupplement') is not True or previous.get('lastTool') or not active():
            return None
        heard = _transcribe(session, pcm, turn, timeout=3)
        key = spoken_key(heard)
        if (not active() or not key or key in WAKE_KEYS or
                re.fullmatch(r'(?:嗯|哦|噢|啊|唔|喔|好|对|是|诶|哈哈|好的|对的|是的|知道了|继续说|你继续)+', key)):
            return None
        if re.search(r'提醒|闹钟|日程|叫我|定时|取消那条|改到.{0,8}[点时]', key):
            return None
        if brain_socket:
            import brain2b
            if brain2b.is_backchannel(heard, brain_socket) or not active():
                return None
        return (_Supplement(heard, str(parent), time.monotonic() + 10), dict(proof, after=str(parent)))


def voice_turn(pcm, *, voice_auth=None, on_caption=None, on_pcm=None, stop_playback=None,
               cancellation=None, end_phrases=(), ignore_wake_name=False, probe_turn=None, on_accepted=None,
               valid_capture=None, brain_socket=None, pre_transcribed=None, allow_continuation=False,
               turn_meta=None):
    """Use live PCM when a playback callback is present. The kiosk consumes MP3."""
    if cancellation:
        cancellation.check()
    require_verified(voice_auth)
    prepared = isinstance(pcm, _Supplement)
    if valid_capture is not None and not valid_capture():
        raise ValueError('采音状态已变，请重新唤醒')
    if prepared != ('after' in voice_auth) or (prepared and (
            voice_auth['mode'] != 'follow' or pcm.after != voice_auth['after'] or time.monotonic() >= pcm.expires)):
        raise ValueError('补充已过期，请再说一遍')
    with client() as session:
        if pre_transcribed is not None:
            heard = str(pre_transcribed).strip()
        else:
            heard = pcm.text if prepared else _transcribe(session, pcm, probe_turn)
        if valid_capture is not None and not valid_capture():
            raise ValueError('采音状态已变，请重新唤醒')
        if not heard:
            raise ValueError('没有听清')
        if ignore_wake_name and spoken_key(heard) in WAKE_KEYS:
            probe('wake_only', probe_turn)
            raise WakeNameOnly()
        if end_phrases:
            hard_end = ends_conversation(heard, end_phrases)
            if not hard_end and brain_socket:
                import brain2b
                hard_end = brain2b.is_hard_mute(heard)
            if hard_end:
                if on_caption:
                    on_caption('user', heard)
                probe('exit', probe_turn)
                raise ConversationEnded(heard)
        if brain_socket and not prepared:
            import brain2b
            deadline = time.monotonic() + brain2b.DEFAULT_TIMEOUT
            farewell = end_phrases and brain2b.is_farewell(heard, brain_socket, timeout=brain2b.DEFAULT_TIMEOUT)
            remaining = deadline - time.monotonic()
            incomplete = (not farewell and allow_continuation and remaining > 0
                          and brain2b.is_incomplete(heard, brain_socket, timeout=remaining))
            if cancellation:
                cancellation.check()
            if valid_capture is not None and not valid_capture():
                raise ValueError('采音状态已变，请重新唤醒')
            if farewell:
                if isinstance(turn_meta, dict):
                    turn_meta['close_after_reply'] = True
            elif incomplete:
                if on_caption:
                    on_caption('user', heard + '…')
                raise IncompleteUtterance(heard, voice_auth)
        if on_caption:
            on_caption('user', heard)
        request = uuid.uuid4()
        url = base_url + str(request)
        probe('bridge_submit', probe_turn, request=request)
        accepted = receipt(session, url, text=heard, voice_auth=voice_auth, wait=on_pcm is None,
                           cancellation=cancellation, valid_capture=valid_capture)
        if on_pcm is not None:
            probe('bridge_accepted', probe_turn, request=request)
            if on_accepted is not None:
                on_accepted(request)
            return (heard, *streamed_reply(session, url, accepted, on_caption, on_pcm, stop_playback,
                                           cancellation, probe_turn))
        answer, mood = spoken_reply(str(accepted.get('answer') or ''))
        if not answer:
            return heard, '', b'', ''
        if on_caption:
            on_caption('assistant', answer, mood)
        try:
            return heard, answer, reply_audio(session, url), ''
        except (requests.RequestException, RuntimeError, ValueError) as exc:
            return heard, answer, b'', str(exc)
