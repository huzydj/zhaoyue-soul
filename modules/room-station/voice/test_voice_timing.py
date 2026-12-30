"""Synthetic timing rows in a disposable private directory. No live probes."""
import contextlib
import io
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import voice_timing as timing


class ReportTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.directory = Path(tmp.name)
        self.client, self.server, self.b3 = (self.directory / ('zhaoyue-' + suffix)
                                            for suffix in ('b-probe.jsonl', 'b-server.jsonl', 'b3-shadow.json'))
        for path in (self.client, self.server, self.b3):
            path.touch(mode=0o600)

    def append(self, path, **row):
        with path.open('a', encoding='utf-8') as out:
            print(json.dumps(dict(row, unsafe='PRIVATE_STRING', score=.87654)), file=out)

    def request(self, n, played=True):
        turn, req = f'f{n:011x}', f'a{n:011x}'
        def clock(ms):
            return (n * 10000 + ms) * 1000000
        for event, at in [('endpoint', 50), ('endpoint', 500), ('verified', 550), ('bridge_submit', 690),
                          ('bridge_accepted', 710), ('first_text', 2000), ('first_text', 2100)]:
            self.append(self.client, turn=turn, event=event, mono_ns=clock(at), request=req, lag_ms=500)
        if played:
            self.append(self.client, turn=turn, event='player_write', mono_ns=clock(2100 + n*100))
        for event, at in [('put', 700), ('claim', 720), ('recall_start', 760), ('pre_step', 800),
                          ('recall_parallel', 780), ('embed_ok', 895), ('recall_done', 950),
                          ('pre_step_done', 1030), ('step', 1050), ('complete', 2200)]:
            self.append(self.server, request=req, event='room_' + event, mono_ns=clock(at), lag_ms=123)
        return turn, req

    def report(self, last=6, code=0):
        out = io.StringIO()
        with patch.dict(os.environ, XDG_RUNTIME_DIR=str(self.directory)), \
                patch('sys.argv', ['voice_timing.py', '--last', str(last)]), contextlib.redirect_stdout(out):
            self.assertEqual(timing.main(), code)
        report = out.getvalue()
        for private in ('PRIVATE_STRING', '0.87654', self.directory.name, 'f0000000', 'a0000000'):
            self.assertNotIn(private, report)
        return report

    def test_only_last_distinct_joined_rows_and_median(self):
        for n in (1, 3, 2):
            self.request(n)
        self.append(self.client, turn='bbbbbbbbbbbb', request='dddddddddddd',
                    event='bridge_accepted', mono_ns=9999999999999)
        report = self.report(2)
        self.assertNotIn('第 3 轮', report)
        def get(name):
            return next(line.split()[:-1] for line in report.splitlines() if line.endswith(name))
        self.assertEqual(get('声尾至播放器写入'), ['2300', '2400', '2350.0', '2'])
        self.assertEqual(get('声尾至首段文字'), ['2000', '2000', '2000.0', '2'])
        self.assertEqual(get('召回与步骤前钩子重叠'), ['150', '150', '150.0', '2'])
        self.assertEqual(get('向量请求'), ['123', '123', '123.0', '2'])

    def test_partial_data_and_wait_resolution(self):
        turn, _ = self.request(1, played=False)
        for event, ms in [('speech_span', 213), ('speech_span', 1325), ('wait_open', 540), ('wait_ready', 597)]:
            self.append(self.client, event=event, turn=turn, mono_ns=ms*1000000, lag_ms=ms)
        for i, event in enumerate(('wait_hold', 'wait_skip', 'wait_resume', 'barge_resume')):
            self.append(self.client, event=event, turn='cccccccccccc', parent=turn, mono_ns=11_000_000_000+i)
        self.append(self.b3, playbacks=3, candidates=2, eligible=1, compared=1, would_hold=1, late=0,
                    skipped=0, recent=[dict(result='would_hold', outcome='verified', test_ms=1768, hold_ms=2536)])
        report = self.report()
        self.assertRegex(report, r'-\s+-\s+0 声尾至播放器写入')
        self.assertRegex(report, r'1\s+1\.0\s+1 原回复恢复')
        self.assertRegex(report, r'1325\s+1325\.0\s+1 本句语音区间')
        self.assertRegex(report, r'57\s+57\.0\s+1 等待检测准备')
        self.assertIn('预计暂停 1', report)
        self.assertIn('768.0 毫秒', report)

    def test_warmup_is_separate_from_room_timings(self):
        turn, _ = self.request(1)
        self.append(self.client, event='warm_ready', turn=turn, mono_ns=11_250_000_000, lag_ms=2701)
        report = self.report()
        self.assertIn('预热晚于召回开始', report)
        self.assertRegex(report, r'2701\s+2701\.0\s+1 后台预热')
        self.assertRegex(report, r'2200\s+2200\.0\s+1 声尾至播放器写入')

    def test_ambiguous_or_corrupt_data(self):
        _, req = self.request(1)
        self.append(self.client, request=req, turn='eeeeeeeeeeee', event='bridge_accepted', mono_ns=10**12)
        for path in (self.server, self.client, self.b3):
            with path.open('ab') as out:
                out.write(b'\xffPRIVATE_STRING\n{"event": [],"turn":true}\n')
        self.assertIn('暂无可关联', self.report())
        self.assertIn('暂无有效统计', self.report())

    def test_private_permissions_and_symlink(self):
        self.request(1)
        self.client.chmod(0o644)
        self.assertIn('权限不符', self.report())
        self.client.chmod(0o600)
        target = self.server.rename(self.directory / 'PRIVATE_STRING')
        self.server.symlink_to(target)
        self.assertIn('暂无可关联', self.report())
        self.directory.chmod(0o750)
        self.assertIn('运行目录不可用', self.report(code=1))


if __name__ == '__main__':
    unittest.main()
