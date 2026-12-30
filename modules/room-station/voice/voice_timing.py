"""Read local B2/B3/B4 timings. No device, bridge, transcript or credential access."""
import argparse
from collections import defaultdict
import json
import os
import re
import stat
from statistics import median


KEY = re.compile('[a-f0-9]{12}')
CLIENT = set('''endpoint verified asr_start asr_end bridge_submit bridge_accepted first_text
first_pcm player_write failed wait_open wait_ready speech_span wait_hold wait_commit wait_resume wait_skip
wait_expired barge_resume barge_stop warm_start warm_resident warm_ready warm_failed'''.split())
SERVER = {'room_' + event for event in '''put claim step request attempt text speakable
tts_connect tts_ready pcm complete failed context recall_start recall_parallel recall_skip
recall_done embed_ok embed_timeout embed_unavailable vector search rerank rerank_fallback
pre_step pre_step_done'''.split()}


def private_data(directory, name):
    try:
        fd = os.open('zhaoyue-' + name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
        with os.fdopen(fd, 'rb') as file:
            info = os.fstat(fd)
            if (stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid() and info.st_nlink == 1
                    and stat.S_IMODE(info.st_mode) == 0o600 and info.st_size <= 8 * 1024 * 1024):
                return file.read(info.st_size)
    except FileNotFoundError:
        return b''
    except OSError:
        pass
    print('已忽略不可读、过大或权限不符的统计文件。')
    return b''


def parse(raw):
    try:
        row = json.loads(raw)
        if isinstance(row, dict):
            return row
    except (ValueError, RecursionError):
        pass
    return {}


def number(value, limit=120000):
    return value if type(value) is int and 0 <= value <= limit else None


def read_events(raw, server=False):
    groups = defaultdict(dict)
    for line in raw.splitlines():
        row = parse(line) if len(line) <= 512 else {}
        key = row.get('request' if server else 'turn')
        event, at = row.get('event'), number(row.get('mono_ns'), 2**63 - 1)
        if (not isinstance(key, str) or not KEY.fullmatch(key) or at is None or
                not isinstance(event, str) or event not in (SERVER if server else CLIENT)):
            continue
        group = groups[key]
        # Repeated wake attempts share a turn. Only the last endpoint belongs
        # to the verified phrase. The first displayed text and PCM stay fixed.
        if event not in group or event in ('endpoint', 'speech_span'):
            group[event] = at / 1e6
            group[event + '_ms'] = number(row.get('lag_ms'))
        for field, marker in [('request', 'bridge_accepted'), ('parent', 'wait_hold')]:
            value = row.get(field)
            if marker == event and isinstance(value, str) and KEY.fullmatch(value):
                group[field] = value
        if event in ('bridge_accepted', 'room_put'):
            group['bindings'] = group.get('bindings', 0) + 1
    return groups


def linked(client, server, last):
    bindings, holds = defaultdict(list), defaultdict(list)
    for turn, events in client.items():
        if 'request' in events:
            bindings[events['request']].append(turn)
        if 'parent' in events:
            holds[events['parent']].append(events)
    rows = []
    for request, turns in bindings.items():
        if len(turns) != 1:
            continue
        turn = turns[0]
        c, s = client[turn], server.get(request, {})
        if (c.get('bindings') == s.get('bindings') == 1 and
                c.get('bridge_submit', 0) <= s['room_put'] <= c['bridge_accepted']):
            rows.append((c, s, holds[turn]))
    return sorted(rows, key=lambda row: row[0]['bridge_accepted'])[-last:]


def interval(events, start, end):
    if start in events and end in events and events[end] >= events[start]:
        return events[start], events[end]


def duration(events, start, end):
    span = interval(events, start, end)
    return span[1] - span[0] if span else None


def metrics(c, s, holds):
    if c.get('endpoint_ms') is not None:
        c = dict(c, tail=c['endpoint'] - c['endpoint_ms'])
    recall = interval(s, 'room_recall_start', 'room_recall_done')
    step = interval(s, 'room_pre_step', 'room_pre_step_done')
    overlap = None
    if recall and step:
        overlap = max(0, min(recall[1], step[1]) - max(recall[0], step[0]))
    def lag(*events):
        return next((s.get('room_' + name + '_ms') for name in events if 'room_' + name in s), None)
    def count(*events):
        return sum(any(name in h for name in events) for h in holds)
    return {
        '声尾至首段文字': duration(c, 'tail', 'first_text'),
        '声尾至播放器写入': duration(c, 'tail', 'player_write'),
        '本句语音区间': c.get('speech_span_ms'),
        '断句': c.get('endpoint_ms'),
        '验声': duration(c, 'endpoint', 'verified'),
        '转写': duration(c, 'asr_start', 'asr_end'),
        '受理至首段文字': duration(c, 'bridge_accepted', 'first_text'),
        '首段文字至写入': duration(c, 'first_text', 'player_write'),
        '首块音频到达至写入': duration(c, 'first_pcm', 'player_write'),
        '入桥至领取': duration(s, 'room_put', 'room_claim'),
        '领取至首步': duration(s, 'room_claim', 'room_step'),
        '首步至请求钩子': duration(s, 'room_step', 'room_request'),
        '请求钩子至尝试': duration(s, 'room_request', 'room_attempt'),
        '首次尝试至首个文字块': duration(s, 'room_attempt', 'room_text'),
        '文字块至可播句': duration(s, 'room_text', 'room_speakable'),
        '可播句至首块音频': duration(s, 'room_speakable', 'room_pcm'),
        '合成连接': duration(s, 'room_tts_connect', 'room_tts_ready'),
        '初次构建上下文': lag('context'),
        '后台预热（含检查）': c.get('warm_ready_ms'),
        '召回': duration(s, 'room_recall_start', 'room_recall_done'),
        '向量请求': lag('embed_ok', 'embed_timeout', 'embed_unavailable'),
        '向量排序': lag('vector'),
        '本地检索': lag('search'),
        '重排': lag('rerank', 'rerank_fallback'),
        '步骤前钩子': duration(s, 'room_pre_step', 'room_pre_step_done'),
        '召回与步骤前钩子重叠': overlap,
        '等待期监听开启（次）': int('wait_open' in c),
        '等待检测准备': duration(c, 'wait_open', 'wait_ready'),
        '等待期候选（次）': len(holds),
        '补充确认（次）': count('wait_commit'),
        '原回复恢复（次）': count('wait_resume', 'barge_resume'),
    }


def summarize(rows):
    if not rows:
        print('B2/B4 暂无可关联的本机记录。')
        return
    print('B2/B4 按轮次从早到晚，单位毫秒。各区间可重叠，不相加。缺值不计入中位数。')
    values = []
    for i, (client, server, holds) in enumerate(rows, 1):
        mode = ('并行' if 'room_recall_parallel' in server else '串行' if 'room_recall_start' in server
                else '跳过' if 'room_recall_skip' in server else '未知')
        flags = [label for event, label in [('room_embed_timeout', '向量超时'), ('room_embed_unavailable', '向量不可用'),
                                             ('room_rerank_fallback', '重排降级'), ('room_failed', '服务失败')] if event in server]
        if 'failed' in client:
            flags.append('客户端失败')
        if 'warm_ready' in client:
            flags.append('预热完成' if client['warm_ready'] <= server.get('room_recall_start', float('inf'))
                         else '预热晚于召回开始')
        elif 'warm_failed' in client:
            flags.append('预热失败')
        elif 'warm_resident' in client:
            flags.append('向量模型已驻留')
        print(f'第 {i} 轮　召回{mode}', *flags)
        values.append(metrics(client, server, holds))
    print(''.join(f'{n:7}' for n in range(1, len(rows)+1)), ' 中位数  样本  阶段')
    for name in values[0]:
        items = [v[name] for v in values]
        valid = [x for x in items if x is not None]
        cells = ''.join('      -' if v is None else f'{v:7.0f}' for v in items)
        mid = f'{median(valid):7.1f}' if valid else '      -'
        print(cells, mid, f'{len(valid):4}', name)


def shadow(data):
    labels = dict(playbacks='播报', candidates='候选', eligible='可比较', compared='已比较',
                  would_hold='预计暂停', late='迟到', skipped='跳过')
    if any(number(data.get(k), 2**31) is None for k in labels):
        print('B3 暂无有效统计。')
        return
    print('B3 本进程累计（独立于所选轮次）', *(f'{v} {data[k]}' for k, v in labels.items()))
    recent = data.get('recent')
    if isinstance(recent, list):
        predicted = [r for r in recent[-64:] if isinstance(r, dict) and r.get('result') == 'would_hold']
        rejected = sum(r.get('outcome') in ('short', 'rejected') for r in predicted)
        print(f'最近缓存中预计暂停 {len(predicted)}，其中句末未通过 {rejected}。')
        earlier = [r['hold_ms'] - r['test_ms'] for r in predicted
                   if number(r.get('hold_ms')) is not None and number(r.get('test_ms')) is not None]
        if earlier:
            print(f'候选相对原暂停的音频帧提前量中位数 {median(earlier):.1f} 毫秒，样本 {len(earlier)}。')


def main():
    parser = argparse.ArgumentParser(description='只读汇总本机房间语音耗时')
    parser.add_argument('--last', default=6, type=int, help='最近 1–100 个可关联请求，默认 6')
    args = parser.parse_args()
    if not 1 <= args.last <= 100:
        parser.error('范围为 1–100')
    runtime = os.environ.get('XDG_RUNTIME_DIR', '')
    try:
        if not os.path.isabs(runtime):
            raise OSError
        directory = os.open(runtime, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            info = os.fstat(directory)
            if info.st_uid != os.getuid() or info.st_mode & 0o077:
                raise OSError
            client = read_events(private_data(directory, 'b-probe.jsonl'))
            server = read_events(private_data(directory, 'b-server.jsonl'), server=True)
            summarize(linked(client, server, args.last))
            shadow(parse(private_data(directory, 'b3-shadow.json')))
        finally:
            os.close(directory)
    except OSError:
        print('本机运行目录不可用或权限不符。')
        return 1
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
