"""Local 2B GPU voice-intent router over a private Unix domain socket.

Provides fail-open semantic routing for room voice using Qwen3.5-2B-Q8_0 (llama-server Vulkan):
1) Hard silent mute fast-path (0 ms, no LLM reply)
2) Natural farewell detection (~80 ms: let the assistant reply, then close the follow-up mic)
3) Dangling half-sentence detection (~80 ms: pause briefly to merge user's continuation)
4) Waiting-period backchannel filtering (~80 ms: ignore pure '嗯嗯/哈哈/原来如此' without interrupting)
"""
import http.client
import json
import os
import re
import socket
import stat
from pathlib import Path
from room_settings import SETTINGS, BRAIN

from wake_words import WAKE_KEYS, spoken_key

DEFAULT_TIMEOUT = 0.90

HARD_MUTE_PHRASES = frozenset((
    '先这样', '先这样吧', '今天就先这样', '今天就先这样吧',
    '结束对话', '结束聊天', '停止对话',
    '聊到这里', '聊到这里吧', '聊到这', '聊到这儿', '聊到这儿吧', '聊到这吧',
    '今天就聊到这里', '今天就聊到这里吧', '我们先聊到这里', '我们先聊到这里吧',
    '闭麦', '闭麦吧', '先闭麦', '先闭麦吧', '关麦', '关麦吧',
    '退下', '退下吧', '不用回我了', '不用回复了', '别听了', '先别听了',
))

_MUTE_PREFIX_RE = re.compile(r'^(?:好的|好了|好|行了|行|那就|那|嗯|没事了?|先不聊了?)+')
_BLOCK_END_RE = re.compile(
    r'[?？吗呢]|多少|几点|怎么|为什么|啥意思|什么意思|提醒|闹钟|日程|查一下|搜一下|帮我|但是|不过|然后|还有'
)
_DANGLING_STUBS = frozenset((
    '帮我查一下', '帮我记一下', '帮我算一下', '帮我搜一下', '帮我看一下',
    '我想问一下', '我想问你一个', '我想让你帮我', '我的意思是', '对了帮我查一下',
    '那个帮我查一下', '帮我记一下等会儿', '等一下我想想', '等一下我想想啊',
))

_END_SYS = (
    '判断用户这句话是不是在道别或表示本次对话到此结束。只输出一个词：结束 或 正常。'
    '结束=说晚安、拜拜、退下、先这样、没事了要去忙/去睡/出门，不需要再继续追问；'
    '正常=提问、请求帮忙、下指令、吐槽感叹、聊日常、讨论“晚安/结束”的字面含义，或任何拿不准的情况。'
)
_END_SHOTS = (
    ('晚安，我要睡了', '结束'),
    ('没事了，我去忙了', '结束'),
    ('拜拜明天见', '结束'),
    ('今天好累啊', '正常'),
    ('声音调小一点', '正常'),
    ('“晚安”用英文怎么说', '正常'),
    ('先这样定，然后帮我查天气', '正常'),
    ('帮我定个明天八点的闹钟', '正常'),
)

_HALF_SYS = (
    '判断语音转写出来的这句话是不是卡在半路没说完的残句。只输出一个词：半句 或 完整。'
    '半句=明显缺宾语或主句，停在“帮我查一下”“我想问一个”“如果…的话”“我的意思是”“关于那个”等悬空处；'
    '完整=意思已经完整，能直接听懂并回答，包括祈使句、短问句、短回答。只要能听懂就输出完整。'
)
_HALF_SHOTS = (
    ('帮我查一下明天的天气', '完整'),
    ('明天早点叫我起床', '完整'),
    ('声音小一点吧', '完整'),
    ('现在几点了', '完整'),
    ('换一只橘猫当主角', '完整'),
    ('那个，帮我查一下', '半句'),
    ('如果明天不下雨的话', '半句'),
    ('我想问你一个', '半句'),
    ('对了，刚才你说的那个', '半句'),
    ('我的意思是', '半句'),
)

_SUPP_SYS = (
    '判断用户在等待回复时随口说的一句是纯附和还是有新意思。只输出一个词：附和 或 实质。'
    '附和=点头应和、笑声、感叹、夸赞、让对方继续说，不含新问题或修改；'
    '实质=提出新要求、改口纠正、换话题、追问或要求停下/调音量。'
)
_SUPP_SHOTS = (
    ('嗯嗯懂了', '附和'),
    ('哈哈笑死我了', '附和'),
    ('没事你继续说', '附和'),
    ('行你接着讲吧', '附和'),
    ('哦原来如此', '附和'),
    ('等一下', '实质'),
    ('不对，我说的是明天', '实质'),
    ('顺便帮我查下温度', '实质'),
    ('主角换成橘猫', '实质'),
)


def default_socket_path():
    explicit = os.environ.get('ROOM_BRAIN2B_SOCKET', '').strip()
    if explicit:
        return Path(explicit)
    if BRAIN.get('socketPath'):
        return SETTINGS.path(BRAIN['socketPath'])
    runtime = os.environ.get('XDG_RUNTIME_DIR', '')
    if os.path.isabs(runtime):
        return Path(runtime) / 'zhaoyue-brain2b.sock'
    return None


def _check_private_socket(path):
    path = Path(path)
    info = path.lstat()
    if not stat.S_ISSOCK(info.st_mode):
        raise OSError(f'小脑路径不是 Unix 套接字: {path}')
    if info.st_uid != os.getuid() or (info.st_mode & 0o077):
        raise PermissionError(f'小脑套接字权限不安全: {path}')
    return str(path)


class _UnixHTTP(http.client.HTTPConnection):
    def __init__(self, sock_path, timeout=DEFAULT_TIMEOUT):
        super().__init__('localhost', timeout=timeout)
        self._sock_path = sock_path

    def connect(self):
        sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        try:
            sock.settimeout(self.timeout)
            sock.connect(self._sock_path)
        except OSError:
            sock.close()
            raise
        self.sock = sock


def health(sock_path, timeout=1.5):
    target = _check_private_socket(sock_path)
    conn = _UnixHTTP(target, timeout=timeout)
    try:
        conn.request('GET', '/health')
        resp = conn.getresponse()
        body = resp.read(4096)
        if resp.status != 200:
            raise RuntimeError(f'HTTP {resp.status}')
        data = json.loads(body.decode('utf-8'))
        if not isinstance(data, dict) or data.get('status') != 'ok':
            raise RuntimeError('unexpected health status')
        return data
    except http.client.HTTPException as exc:
        raise RuntimeError('invalid health response') from exc
    finally:
        conn.close()


def _strip_wake_prefix(key: str) -> str:
    # Match a repeated wake name before its shorter prefix.
    for name in sorted(WAKE_KEYS, key=len, reverse=True):
        if key.startswith(name):
            return key[len(name):]
    return key


def is_hard_mute(text: str) -> bool:
    """Deterministic 0ms check for explicit silent-stop commands (no LLM reply)."""
    raw = str(text or '').strip()
    if not raw or len(raw) > 24 or _BLOCK_END_RE.search(raw):
        return False
    key = spoken_key(raw)
    if not key:
        return False
    candidates = {key}
    stripped = _strip_wake_prefix(key)
    candidates.add(stripped)
    for c in list(candidates):
        trimmed = _MUTE_PREFIX_RE.sub('', c)
        if trimmed:
            candidates.add(trimmed)
            candidates.add(_strip_wake_prefix(trimmed))
    return any(c in HARD_MUTE_PHRASES for c in candidates)


def _classify(sock_path, sys_prompt, shots, text, valid_labels, *, timeout=DEFAULT_TIMEOUT):
    if not sock_path:
        return None
    try:
        target = _check_private_socket(sock_path)
        messages = [{'role': 'system', 'content': sys_prompt}]
        for u, a in shots:
            messages.append({'role': 'user', 'content': u})
            messages.append({'role': 'assistant', 'content': a})
        messages.append({'role': 'user', 'content': text})
        payload = json.dumps({
            'model': 'brain2b',
            'messages': messages,
            'temperature': 0,
            'max_tokens': 4,
            'stream': False,
            'chat_template_kwargs': {'enable_thinking': False},
        }, ensure_ascii=False).encode('utf-8')
        conn = _UnixHTTP(target, timeout=timeout)
        try:
            conn.request('POST', '/v1/chat/completions', payload, {'Content-Type': 'application/json'})
            resp = conn.getresponse()
            body = resp.read(16384)
            if resp.status != 200:
                return None
            data = json.loads(body.decode('utf-8'))
            content = str(data['choices'][0]['message']['content']).strip()
            return content if content in valid_labels else None
        finally:
            conn.close()
    except (OSError, ValueError, TypeError, KeyError, IndexError, http.client.HTTPException):
        return None


def is_farewell(text: str, sock_path, *, timeout=DEFAULT_TIMEOUT) -> bool:
    """Detect natural goodbyes so the assistant can reply before closing follow-up."""
    raw = str(text or '').strip()
    key = spoken_key(raw)
    if not key or not (2 <= len(key) <= 32) or _BLOCK_END_RE.search(raw):
        return False
    return _classify(sock_path, _END_SYS, _END_SHOTS, raw, ('结束', '正常'), timeout=timeout) == '结束'


def is_incomplete(text: str, sock_path, *, timeout=DEFAULT_TIMEOUT) -> bool:
    """Detect obviously cut-off half-sentences so the room pauses briefly for continuation."""
    raw = str(text or '').strip()
    key = spoken_key(raw)
    if not key or not (3 <= len(key) <= 18):
        return False
    if raw.endswith(('?', '？', '!', '！')):
        return False
    stripped = _strip_wake_prefix(key)
    if key in _DANGLING_STUBS or stripped in _DANGLING_STUBS:
        return True
    return _classify(sock_path, _HALF_SYS, _HALF_SHOTS, raw, ('半句', '完整'), timeout=timeout) == '半句'


def is_backchannel(text: str, sock_path, *, timeout=DEFAULT_TIMEOUT) -> bool:
    """Detect pure acknowledgments during reply wait so playback is not interrupted."""
    raw = str(text or '').strip()
    key = spoken_key(raw)
    if (not key or len(key) > 16 or is_hard_mute(raw) or _BLOCK_END_RE.search(raw)
            or re.search(r'不对|不是|改成|改到|换成|停一下|等一下|别说|暂停|音量|声音|大声|小声', key)):
        return False
    return _classify(sock_path, _SUPP_SYS, _SUPP_SHOTS, raw, ('附和', '实质'), timeout=timeout) == '附和'


def warmup(sock_path, *, timeout=3.0) -> None:
    """Best-effort prefill of all three KV prompt slots in background on service start."""
    for fn, sample in (
        (is_farewell, '今天天气不错'),
        (is_incomplete, '今天天气不错'),
        (is_backchannel, '嗯嗯好的'),
    ):
        fn(sample, sock_path, timeout=timeout)
