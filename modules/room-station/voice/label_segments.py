"""Offline segmentation for an existing room trial. No scoring or enrollment."""
import argparse
import base64
import io
import json
import os
import subprocess
import wave
from collections import Counter
from datetime import datetime
from pathlib import Path

from review_capture import check_event, private_write


FFMPEG = os.environ.get('ZHAOYUE_FFMPEG_BIN') or os.environ.get('FFMPEG_PATH') or 'ffmpeg'


def data_url(data):
    return "data:audio/wav;base64," + base64.b64encode(data).decode("ascii")


def encode_preview(wav: bytes) -> str:
    """One self-contained, two-channel-capable preview per event. Never used for scoring."""
    try:
        result = subprocess.run([
            str(FFMPEG), '-nostdin', '-v', 'error', '-f', 'wav', '-i', 'pipe:0',
            '-map_metadata', '-1', '-fflags', '+bitexact', '-flags:a', '+bitexact',
            '-c:a', 'libopus', '-b:a', '32k', '-vbr', 'constrained', '-f', 'ogg', 'pipe:1'
        ], input=wav, capture_output=True, check=True, timeout=30)
        if result.stdout.startswith(b'OggS'):
            return 'data:audio/ogg;base64,' + base64.b64encode(result.stdout).decode('ascii')
    except (OSError, subprocess.SubprocessError):
        pass
    return data_url(wav)


def render(template, payload):
    data = json.dumps(payload, ensure_ascii=False, separators=(',', ':')).replace('<', '\\u003c')
    if template.count('@@DATA@@') != 1:
        raise ValueError('标注页模板异常')
    return template.replace('@@DATA@@', data).encode()


def generate(session, portable=False):
    session = session.expanduser().resolve(strict=True)
    out = session / 'labels-v2'
    clips = out / 'clips'
    for p in [out, clips]:
        if p.is_symlink():
            raise ValueError('标注目录不能是链接')
        p.mkdir(mode=0o700, exist_ok=True)
        p.chmod(0o700)
    template = Path(__file__).with_suffix('.html').read_text(encoding='utf8')
    rows = []
    for num, event in enumerate(sorted(session.glob('event-*')), 1):
        check_event(event)
        meta = json.loads((event / 'event.json').read_text(encoding='utf8'))
        with wave.open(str(event / 'audio.wav'), 'rb') as audio:
            rate, size = audio.getframerate(), audio.getnframes()
            channels = audio.getnchannels()
            if (audio.getsampwidth() != 2 or rate != 16000 or channels not in (1, 2)
                    or size != meta['frames'] or channels != meta['channels'] or rate != meta['sample_rate']
                    or not 0 < size <= rate * 46 or not 0 <= meta['trigger_sample'] <= size):
                raise ValueError(f'音频与事件不一致 #{num}')
            raw = audio.readframes(size)
            if len(raw) != size * 2 * channels:
                raise ValueError(f'音频不完整 #{num}')
        ranges = meta['speech_ranges']
        if any(a[1] > b[0] for a, b in zip(ranges, ranges[1:])):
            raise ValueError(f'语音范围重叠或无序 #{num}')
        mode = meta['mode']
        moment = datetime.fromisoformat(meta['trigger_time']).astimezone()
        trigger = meta['trigger_sample']
        if not ranges:
            # A wake-name-only or false activation may have no completed VAD segment.
            ranges = [(max(0, trigger-2*rate), min(size, trigger+2*rate))]
        if len(ranges) > 26:
            raise ValueError('请单独复核含过多语音片段的事件')
        for index, (start, end) in enumerate(ranges):
            if not 0 <= start < end <= size:
                raise ValueError(f'语音范围无效 #{num}')
            kind = 'vad' if meta['speech_ranges'] else 'trigger'
            if kind == 'vad' and meta['outcome'] not in ('accepted', 'speech_captured'):
                kind = 'incomplete'
            # Never mix channels or apply gain. Both voices and echo references remain auditable.
            lo, hi = max(0, start-4000), min(size, end+4000)
            if index:
                lo = max(lo, min(start, (start + ranges[index-1][1]) // 2))
            if index+1 < len(ranges):
                hi = min(hi, max(end, (end + ranges[index+1][0]) // 2))
            buf = io.BytesIO()
            with wave.open(buf, 'wb') as snippet:
                snippet.setparams((channels, 2, rate, 0, 'NONE', 'not compressed'))
                snippet.writeframes(raw[lo*channels*2:hi*channels*2])
            cid = f'{num:03d}' + chr(97 + index)
            private_write(clips / (cid+'.wav'), buf.getvalue())
            rows.append(dict(id=cid, event=event.name, mode=mode, wake=meta.get('wake_word') or '',
                             url=f'clips/{cid}.wav', full=f'../{event.name}/audio.wav',
                             start=start/rate, end=end/rate, duration=size/rate,
                             clipStart=lo/rate, clipEnd=hi/rate, kind=kind,
                             priority=0 if mode == 'barge' or kind != 'vad' else 1,
                             time=moment.strftime('%m-%d %H:%M:%S')))
    if not rows:
        raise ValueError('目录中没有录音')
    payload = dict(trial=session.name, clips=rows)
    tracks = {}
    for row in rows:
        if row['event'] not in tracks:
            tracks[row['event']] = encode_preview((out / row['full']).read_bytes())
    private_write(out / 'index.html', render(template, dict(payload, tracks=tracks)))
    # Same trial and full manifest so a subset cannot discard progress on other cards.
    priority = {r['event']: tracks[r['event']] for r in rows if r['priority'] == 0}
    if priority and len(priority) < len(tracks):
        private_write(out / 'quick.html', render(template, dict(payload, tracks=priority, quick=True)))
    private_write(out / 'segments.json', json.dumps(payload, ensure_ascii=False, indent=2).encode())
    if portable:
        for row in rows:
            row['url'] = data_url((out / row['url']).read_bytes())
            row['full'] = data_url((out / row['full']).read_bytes())
        private_write(out / 'portable.html', render(template, payload))
    return out, rows


if __name__ == '__main__':
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('session', type=Path)
    parser.add_argument('--portable', action='store_true', help='另生成自含音频的本地单文件')
    args = parser.parse_args()
    dest, rows = generate(args.session, args.portable)
    print(dest, len(rows), dict(Counter(r['kind'] for r in rows)),
          'priority', sum(not r['priority'] for r in rows))
