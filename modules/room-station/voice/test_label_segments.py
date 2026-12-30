"""Synthetic PCM only. No live trial, enrollment, model, or browser required."""
import base64
import io
import json
import os
import stat
import struct
import time
import tempfile
import unittest
import wave
from pathlib import Path
from unittest.mock import patch
from datetime import datetime

import label_segments as labels
import review_capture as review


RATE = 16000


@unittest.skipUnless(os.name == 'posix', 'room trials use POSIX file permissions and links')
class LabelSegmentsTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.session = self.root / 'trial-synthetic'
        self.session.mkdir()
        # Keep the fixture independent of the actual UI and its release date.
        template = self.root / 'label_segments.html'
        template.write_text('@@DATA@@', encoding='utf8')
        source = patch.object(labels, '__file__', str(template.with_suffix('.py')))
        source.start()
        self.addCleanup(source.stop)

    def event(self, name='event-A', *, frames=16000, channels=1, ranges=None,
              session=None, **fields):
        folder = (session or self.session) / name
        folder.mkdir(exist_ok=True)
        meta = dict(mode='follow', sample_rate=RATE, channels=channels, frames=frames,
                    speech_ranges=[[100, 8000]] if ranges is None else ranges,
                    audio='audio.wav', outcome='speech_captured', trigger_sample=frames // 2,
                    trigger_time='2026-12-09T16:01:02.321+00:00')
        meta.update(fields)
        (folder / 'event.json').write_text(json.dumps(meta), encoding='utf8')
        # Distinct samples across both channels expose mixing and off-by-one cuts.
        samples = (i % 32767 for i in range(frames))
        pcm = (b''.join(struct.pack('<hh', i, -i - 1) for i in samples) if channels == 2
               else b''.join(struct.pack('<h', i) for i in samples))
        with wave.open(str(folder / 'audio.wav'), 'wb') as wav:
            wav.setparams((channels, 2, RATE, 0, 'NONE', 'not compressed'))
            wav.writeframes(pcm)
        return folder, pcm

    def check_clip(self, out, row, pcm, channels, start, end, lo, hi):
        self.assertEqual([round(row[k] * RATE) for k in ('start', 'end', 'clipStart', 'clipEnd')],
                         [start, end, lo, hi])
        self.assertEqual(round(row['duration'] * RATE), len(pcm) // (2 * channels))
        self.assertEqual(row['url'], 'clips/' + row['id'] + '.wav')
        with wave.open(str(out / row['url']), 'rb') as wav:
            self.assertEqual((wav.getnchannels(), wav.getsampwidth(), wav.getframerate()),
                             (channels, 2, RATE))
            self.assertEqual(wav.getnframes(), hi - lo)
            self.assertEqual(wav.readframes(hi - lo), pcm[lo * channels * 2:hi * channels * 2])

    def test_stereo_alignment_and_midpoint_between_adjacent_segments(self):
        _, pcm = self.event(frames=25600, channels=2, mode='barge', outcome='accepted',
                            ranges=[[5010, 7701], [8800, 9600], [23000, 25000]])
        out, rows = labels.generate(self.session)
        self.assertEqual([r['id'] for r in rows], ['001a', '001b', '001c'])
        self.assertTrue(all(r['kind'] == 'vad' and r['priority'] == 0 for r in rows))
        self.assertEqual(rows[0]['time'], datetime.fromisoformat('2026-12-09T16:01:02+00:00').astimezone().strftime('%m-%d %H:%M:%S'))
        self.check_clip(out, rows[0], pcm, 2, 5010, 7701, 1010, 8250)
        self.check_clip(out, rows[1], pcm, 2, 8800, 9600, 8250, 13600)
        self.check_clip(out, rows[2], pcm, 2, 23000, 25000, 19000, 25600)

    def test_no_vad_near_trigger_and_incomplete_speech(self):
        self.event('event-D', mode='wake', outcome='no_complete_speech')
        _, center = self.event('event-B', frames=128000, ranges=[], trigger_sample=64000)
        _, edge = self.event('event-A', frames=64000, ranges=[], trigger_sample=0)
        self.event('event-C')
        out, rows = labels.generate(self.session)
        self.assertEqual([(r['kind'], r['priority']) for r in rows],
                         [('trigger', 0), ('trigger', 0), ('vad', 1), ('incomplete', 0)])
        self.check_clip(out, rows[0], edge, 1, 0, 32000, 0, 36000)
        self.check_clip(out, rows[1], center, 1, 32000, 96000, 28000, 100000)

    def test_private_outputs_safe_template_and_portable_audio(self):
        folder, _ = self.event(mode='wake', wake_word='</script><script>fixture</script>',
                               transcript='private-test-text', speaker_id='private-test-id',
                               score='private-test-score', audio='../../outside.wav')
        out = self.session / 'labels-v2'
        (out / 'clips').mkdir(parents=True)
        for p in (out, out / 'clips'):
            p.chmod(0o755)
        labels.generate(self.session, portable=True)
        for p in [out, *out.rglob('*')]:
            self.assertEqual(stat.S_IMODE(p.stat().st_mode), 0o700 if p.is_dir() else 0o600)
        manifest = json.loads((out / 'segments.json').read_text())
        page = json.loads((out / 'index.html').read_text())
        tracks = page.pop('tracks')
        self.assertEqual(page, manifest)
        row, = manifest['clips']
        self.assertEqual(row['full'], '../event-A/audio.wav')
        self.assertEqual(set(tracks), {row['event']})
        header, encoded = tracks[row['event']].split(',', 1)
        audio = base64.b64decode(encoded, validate=True)
        if header == 'data:audio/ogg;base64':
            self.assertTrue(audio.startswith(b'OggS'))
        else:
            self.assertEqual(header, 'data:audio/wav;base64')
            self.assertEqual(audio, (folder / 'audio.wav').read_bytes())
        for name in ('index.html', 'portable.html', 'segments.json'):
            text = (out / name).read_text()
            for private in (str(self.root), 'private-test-text', 'private-test-id',
                            'private-test-score', 'outside.wav'):
                self.assertNotIn(private, text)
            if name.endswith('.html'):
                self.assertNotIn('<', text)
        portable = json.loads((out / 'portable.html').read_text())
        self.assertNotIn('tracks', portable)
        embedded, = portable['clips']
        for field, original in [('url', out / row['url']), ('full', folder / 'audio.wav')]:
            header, encoded = embedded[field].split(',', 1)
            self.assertEqual(header, 'data:audio/wav;base64')
            self.assertEqual(base64.b64decode(encoded, validate=True), original.read_bytes())

    def test_preview_embeds_each_event_once_even_with_multiple_clips(self):
        first, _ = self.event('event-A', ranges=[[30, 900], [2000, 3000], [3100, 3500]])
        second, _ = self.event('event-B', channels=2)
        with patch.object(labels, 'encode_preview', wraps=labels.encode_preview) as encode:
            out, _ = labels.generate(self.session)
        self.assertEqual(encode.call_count, 2)
        self.assertEqual([call.args[0] for call in encode.call_args_list],
                         [(folder / 'audio.wav').read_bytes() for folder in (first, second)])
        page = json.loads((out / 'index.html').read_text())
        self.assertEqual(set(page['tracks']), {'event-A', 'event-B'})
        self.assertEqual([c['event'] for c in page['clips']], ['event-A'] * 3 + ['event-B'])
        self.assertTrue(all(c['url'] == f"clips/{c['id']}.wav" and
                            c['full'] == f"../{c['event']}/audio.wav" for c in page['clips']))

    def test_missing_encoder_embeds_unmodified_playable_wav(self):
        folder, pcm = self.event(channels=2, frames=19000)
        original = (folder / 'audio.wav').read_bytes()
        with patch.object(labels, 'FFMPEG', self.root / 'missing-encoder'):
            out, _ = labels.generate(self.session)
        page = json.loads((out / 'index.html').read_text())
        header, encoded = page['tracks'][folder.name].split(',', 1)
        self.assertEqual(header, 'data:audio/wav;base64')
        decoded = base64.b64decode(encoded, validate=True)
        self.assertEqual(decoded, original)
        with wave.open(io.BytesIO(decoded), 'rb') as wav:
            self.assertEqual((wav.getframerate(), wav.getsampwidth(), wav.getnchannels()),
                             (RATE, 2, 2))
            self.assertEqual(wav.getnframes(), 19000)
            self.assertEqual(wav.readframes(19000), pcm)

    def test_quick_page_keeps_full_progress_manifest_but_only_priority_audio(self):
        self.event('event-A')
        self.event('event-B', mode='barge', ranges=[[300, 600], [800, 1200]])
        self.event('event-C', mode='wake', ranges=[])
        out, _ = labels.generate(self.session)
        quick = json.loads((out / 'quick.html').read_text())
        page = json.loads((out / 'index.html').read_text())
        self.assertTrue(quick.pop('quick'))
        self.assertEqual(quick.pop('tracks'),
                         {key: page['tracks'][key] for key in ('event-B', 'event-C')})
        self.assertEqual(quick, json.loads((out / 'segments.json').read_text()))
        self.assertEqual(len(quick['clips']), 4)
        self.assertEqual(stat.S_IMODE((out / 'quick.html').stat().st_mode), 0o600)

    def test_repeat_is_deterministic_and_preserves_sources(self):
        folder, _ = self.event()
        sources = {p: p.read_bytes() for p in folder.iterdir()}
        out, rows = labels.generate(self.session)
        self.assertFalse((out / 'portable.html').exists())
        generated = {p: p.read_bytes() for p in out.rglob('*') if p.is_file()}
        self.assertEqual(labels.generate(self.session), (out, rows))
        self.assertEqual(generated, {p: p.read_bytes() for p in out.rglob('*') if p.is_file()})
        self.assertEqual(sources, {p: p.read_bytes() for p in folder.iterdir()})

    def test_failed_write_preserves_previous_file_and_removes_temporary_copy(self):
        target = self.session / 'segments.json'
        labels.private_write(target, b'previous')
        with patch.object(labels.os, 'replace', side_effect=OSError('synthetic failure')):
            with self.assertRaises(OSError):
                labels.private_write(target, b'partial')
        self.assertEqual(target.read_bytes(), b'previous')
        self.assertEqual(list(self.session.iterdir()), [target])

    def test_segment_id_limit(self):
        spans = [[100 * n, 100 * n + 70] for n in range(27)]
        self.event(ranges=spans[:26])
        _, rows = labels.generate(self.session)
        self.assertEqual(rows[-1]['id'], '001z')
        self.event(ranges=spans)
        with self.assertRaises(ValueError):
            labels.generate(self.session)

    def test_no_events_invalid_ranges_and_mismatched_source(self):
        with self.assertRaises(ValueError):
            labels.generate(self.session)
        folder, _ = self.event()
        path = folder / 'event.json'
        meta = json.loads(path.read_text())
        for change in [dict(speech_ranges=[[-1, 10]]), dict(speech_ranges=[[10, 10]]),
                       dict(speech_ranges=[[10, 16001]]), dict(speech_ranges=[[1, 8], [4, 10]]),
                       dict(speech_ranges=[[5, 10], [1, 3]]),
                       dict(frames=16001), dict(channels=2), dict(sample_rate=8000),
                       dict(trigger_sample=16001)]:
            with self.subTest(change=change), self.assertRaises(ValueError):
                path.write_text(json.dumps({**meta, **change}))
                labels.generate(self.session)
        path.write_text(json.dumps(meta))
        wav = folder / 'audio.wav'
        wav.write_bytes(wav.read_bytes()[:-2])
        with self.assertRaises(ValueError):
            labels.generate(self.session)

    def test_reject_path_injection_and_input_symlinks(self):
        self.event('event-..%2foutside')
        with self.assertRaises(ValueError):
            labels.generate(self.session)
        original, _ = self.event()
        for name in ('', 'event.json', 'audio.wav'):
            with self.subTest(name=name):
                session = self.root / ('source-' + name)
                session.mkdir()
                event = session / 'event-B'
                if name:
                    self.event('event-B', session=session)
                    (event / name).unlink()
                (event / name).symlink_to(original / name)
                with self.assertRaises(ValueError):
                    labels.generate(session)

    def test_reject_output_symlinks_without_changing_target(self):
        for name in ('', 'clips', 'clips/001a.wav', 'index.html', 'quick.html',
                     'segments.json', 'portable.html'):
            with self.subTest(name=name):
                session = self.root / ('dest-' + name.replace('/', '-'))
                session.mkdir()
                self.event(session=session)
                if name == 'quick.html':
                    self.event('event-B', session=session, mode='barge')
                link = session / 'labels-v2' / name
                link.parent.mkdir(parents=True, exist_ok=True)
                target = session.parent / (session.name + '-outside')
                if name in ('', 'clips'):
                    target.mkdir()
                else:
                    target.write_bytes(b'unchanged')
                link.symlink_to(target)
                with self.assertRaises(ValueError):
                    labels.generate(session, portable=True)
                self.assertTrue(link.is_symlink())
                if target.is_dir():
                    self.assertEqual(list(target.iterdir()), [])
                else:
                    self.assertEqual(target.read_bytes(), b'unchanged')

    def test_reject_missing_or_duplicate_data_placeholder(self):
        for template in ('empty', '@@DATA@@@@DATA@@'):
            with self.assertRaises(ValueError):
                labels.render(template, {})


@unittest.skipUnless(os.name == 'posix', 'room trials use POSIX recording and locking')
class OfflineReviewTest(unittest.TestCase):
    def test_real_capture_format_round_trip_without_a_device(self):
        from capture_trial import CaptureTrial
        with tempfile.TemporaryDirectory() as directory:
            folder = Path(directory)
            trial = CaptureTrial(folder, time.time() - 1, time.time() + 60)
            event = trial.open('wake', 1, bytes(2 * RATE), trigger_sample=4000,
                               wake_word='</script><script>fixture</script>')
            event.mark_speech(1000, 15000)
            event.close('speech_captured')
            trial.stop()
            wav, = folder.glob('event-*/audio.wav')
            before = wav.read_bytes()
            page, count = review.generate(folder)
            self.assertEqual(count, 1)
            self.assertEqual(stat.S_IMODE(page.stat().st_mode), 0o600)
            contents = page.read_text(encoding='utf8')
            self.assertNotIn('<script>fixture', contents)
            self.assertNotIn(str(folder), contents)
            self.assertIn(wav.relative_to(folder).as_posix(), contents)
            out, rows = labels.generate(folder)
            self.assertEqual(rows[0]['kind'], 'vad')
            self.assertEqual(rows[0]['event'], wav.parent.name)
            full = (out / 'index.html').read_text(encoding='utf8')
            self.assertNotIn('<script>fixture', full)
            self.assertNotIn('@@DATA@@', full)
            self.assertIn('data:audio/', full)
            self.assertEqual(wav.read_bytes(), before)

    def test_review_skips_unreadable_and_linked_events(self):
        with tempfile.TemporaryDirectory() as directory:
            folder = Path(directory)
            src = folder / 'event-safe'
            src.mkdir()
            (src / 'event.json').write_text('{}')
            with wave.open(str(src / 'audio.wav'), 'wb') as audio:
                audio.setparams((1, 2, RATE, 0, 'NONE', ''))
                audio.writeframes(bytes(2 * RATE))
            (folder / 'event-bad').mkdir()
            (folder / 'event-link').symlink_to(src)
            with patch.object(review.sys, 'stderr', io.StringIO()):
                page, count = review.generate(folder)
            self.assertEqual(count, 1)
            self.assertNotIn('event-link', page.read_text(encoding='utf8'))
            page.unlink()
            page.symlink_to(src / 'event.json')
            with self.assertRaises(ValueError), patch.object(review.sys, 'stderr', io.StringIO()):
                review.generate(folder)
            self.assertEqual((src / 'event.json').read_text(), '{}')


if __name__ == '__main__':
    unittest.main()
