"""Generate a private, offline review page beside a room capture session."""

import argparse
import json
import os
import re
import sys
import tempfile
import wave
from pathlib import Path
from urllib.parse import quote


TEMPLATE = Path(__file__).with_name('review_capture.html')


def private_write(path, content):
    if path.is_symlink():
        raise ValueError("链接不能作为输出文件")
    f = tempfile.NamedTemporaryFile(dir=path.parent, delete=False)
    tmp = Path(f.name)
    try:
        with f:
            f.write(content)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)
    finally:
        tmp.unlink(missing_ok=True)


def check_event(event):
    if (not re.fullmatch(r'event-[a-zA-Z0-9.-]+', event.name) or event.is_symlink() or
            any((event / f).is_symlink() for f in ('event.json', 'audio.wav'))):
        raise ValueError('不支持的事件路径')


def load_clips(session):
    clips = []
    for event in sorted(session.glob('event-*')):
        try:
            check_event(event)
            metadata = json.loads((event / 'event.json').read_text(encoding='utf-8'))
            if not isinstance(metadata, dict):
                raise ValueError('invalid event metadata')
            with wave.open(str(event / 'audio.wav'), 'rb') as audio:
                rate = audio.getframerate()
                duration = audio.getnframes() / rate
            if duration <= 0:
                raise ValueError('empty event audio')
            clips.append({
                'id': event.name,
                'url': f'{quote(event.name, safe="")}/audio.wav',
                'duration': duration,
                'mode': metadata.get('mode'),
                'wake_word': metadata.get('wake_word'),
                'trigger_time': metadata.get('trigger_time'),
                'trigger': metadata.get('trigger_sample', 0) / rate,
            })
        except (OSError, ValueError, TypeError, EOFError, wave.Error):
            print(f'跳过无法读取的录音 {event.name}', file=sys.stderr)
    return clips


def generate(session):
    session = session.expanduser().resolve(strict=True)
    if not session.is_dir():
        raise ValueError('请选择试录目录')
    clips = load_clips(session)
    payload = json.dumps({'trial': session.name, 'clips': clips}, ensure_ascii=False).replace('<', '\\u003c')
    html = TEMPLATE.read_text(encoding='utf-8').replace('@@CLIPS_JSON@@', payload, 1)
    output = session / 'review.html'
    private_write(output, html.encode('utf-8'))
    return output, len(clips)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('session', type=Path, help='试录批次目录')
    args = parser.parse_args()
    try:
        output, count = generate(args.session)
    except (OSError, ValueError) as error:
        parser.exit(1, f'生成回听页失败 · {error}\n')
    print(f'{output} · {count} 段录音')


if __name__ == '__main__':
    main()
