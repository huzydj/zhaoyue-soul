"""Exercise the actual local models with public and synthetic audio, never owner audio."""
import subprocess
import tempfile
import wave
from pathlib import Path

import numpy as np
from wake_words import WAKE_NAMES
from wake import ASR_LEAD_WINDOWS, BASE, BLOCK, Engine, MODELS, RATE, Trial, VAD_WINDOW, additional_profile, asr_lead

def read(path):
    with tempfile.TemporaryDirectory() as tmp:
        wav=Path(tmp)/'input.wav'
        subprocess.run(['mpv','--no-config','--really-quiet','--no-video','--ao=pcm','--ao-pcm-file='+str(wav),'--audio-samplerate=16000','--audio-channels=mono','--audio-format=s16',str(path)],check=True)
        with wave.open(str(wav)) as f:return np.frombuffer(f.readframes(f.getnframes()),'<i2').astype(np.float32)/32768

def onset_match(interval, leading):
    """Find a quiet onset even if the preceding wake word or next vowel is louder."""
    audio = np.asarray(interval, np.float64)
    sample = np.asarray(leading, np.float64)
    assert len(audio) >= len(sample) and np.linalg.norm(sample) > 0
    dots = np.correlate(audio, sample)
    power = np.correlate(audio ** 2, np.ones(len(sample)))
    scores = dots / (np.linalg.norm(sample) * np.sqrt(np.maximum(power, 1e-14)))
    pos = np.argmax(scores)
    return pos, scores[pos]


def detect(kws,samples):
    stream=kws.kws.create_stream()
    result=[]
    x=np.pad(samples,(RATE//3,RATE))
    for i in range(0,len(x),BLOCK):
        word=kws.detect(stream,x[i:i+BLOCK])
        if word:
            result.append(word);kws.kws.reset_stream(stream)
    return result

if __name__=='__main__':
    engine=Engine()
    names = set(WAKE_NAMES)
    assert names, 'Configure at least one wake phrase before running the audio fixture test'
    greetings = {name for name in names if name.startswith('你好')}
    phrases = [names - greetings or names, greetings or names, set()]
    for i,allowed in enumerate(phrases):
        samples=read(BASE/'wake-fixtures'/f'zhaoyue-wake-sample-{i}.mp3')
        seen=detect(engine,samples)
        print(i,seen)
        assert bool(seen) == bool(allowed) and set(seen) <= allowed, seen
    public=sorted(next(MODELS.glob('sherpa-*')).glob('test_wavs/*.wav'))
    negatives=sum(bool(detect(engine,read(p))) for p in public)
    print('public false wakes',negatives,'of',len(public))
    assert negatives==0
    array_engine = Engine(array_wake=True)
    assert all(not detect(array_engine, read(p)) for p in public)
    with tempfile.TemporaryDirectory() as tmp:
        t=Trial(Path(tmp)/'test.npy')
        for label in ('a','b','c'):
            x=read(BASE.parent/'voice-comparison'/f'{label}.mp3')
            t.finish('enroll',engine.embedding(x),x)
        assert t.template.exists()
        for path in [BASE.parent/'voice-comparison/d.mp3',*public[:2]]:
            x=read(path)
            t.finish('wake',engine.embedding(x),x)
            print(path.name,t.state)
            if path.suffix=='.mp3':assert len(t.take())>100
            else:assert t.pending is None
        # Distinct profiles support different samples without modifying the main one.
        direction = np.load(t.template, allow_pickle=False)
        alternate = np.roll(direction, 1)
        alternate -= np.dot(alternate, direction) * direction
        alternate /= np.linalg.norm(alternate)
        test_pcm = np.zeros(RATE, dtype=np.float32)
        near_match = .53 * direction + np.sqrt(1 - .53**2) * alternate
        room_trial = Trial(t.template, match_threshold=.50)
        room_trial.finish('follow', near_match, test_pcm)
        pcm, auth = room_trial.take_with_auth()
        assert len(pcm) == 2 * RATE and auth['mode'] == 'follow' and auth['verified'] is True
        assert auth['threshold'] == .50 and abs(auth['score'] - .53) < 1e-4
        low_match = .23 * direction + np.sqrt(1 - .23**2) * alternate
        room_trial.finish('wake', low_match, test_pcm)
        assert room_trial.pending is None
        t.finish('follow', near_match, test_pcm)
        assert t.pending is None
        t.finish('wake', alternate, test_pcm)
        assert t.pending is None
        profile = additional_profile(t.template, 1)
        np.save(profile, alternate)
        t.finish('wake', alternate, test_pcm)
        assert '补录组 1' in t.state
        assert len(t.take()) == 2 * RATE
        t.finish('wake', direction, test_pcm)
        assert len(t.take()) == 2 * RATE
        expanded_profile = additional_profile(t.template, 4)
        profile.rename(expanded_profile)
        t.finish('wake', alternate, test_pcm)
        assert '补录组 4' in t.state and len(t.take()) == 2 * RATE
        t.finish('wake', -direction, test_pcm)
        assert t.pending is None
        t.forget()
        assert not t.template.exists() and not expanded_profile.exists()
    from unittest.mock import patch
    import io,time
    class FixtureMic:
        def __init__(self,samples):
            self.stdout=io.BytesIO((samples*32767).astype('<i2').tobytes())
        def terminate(self):pass
        def poll(self):return 0
        def wait(self):return 0
    x=read(BASE.parent/'voice-comparison/d.mp3')
    keyword=read(BASE/'wake-fixtures/zhaoyue-wake-sample-0.mp3')
    quiet=np.zeros(RATE,np.float32)
    with tempfile.TemporaryDirectory() as tmp:
        t=Trial(Path(tmp)/'unused.npy');t.engine=engine
        # The test uses a temporary synthetic reference; no write to the live enrollment directory.
        np.save(t.template,engine.embedding(x))
        fixture=np.concatenate((quiet,keyword,quiet,x,quiet,quiet))
        with patch('wake.subprocess.Popen',return_value=FixtureMic(fixture)):
            t.begin('wake');t.worker.join(15)
            assert not t.worker.is_alive()
            print('full microphone path:',t.state)
            assert t.pending is not None
            assert len(t.take())>RATE*2
        # A question beginning immediately after a wake word should retain its first syllable.
        def trim(audio):
            audible = np.flatnonzero(np.abs(audio) > .015)
            return audio[audible[0]:audible[-1] + 1]
        command = trim(x)
        for i in (0, 1):
            call = trim(read(BASE/'wake-fixtures'/f'zhaoyue-wake-sample-{i}.mp3'))
            fixture = np.concatenate((quiet, call, command, quiet, quiet))
            with patch('wake.open_microphone', return_value=FixtureMic(fixture)):
                t.begin('wake'); t.worker.join(15)
                assert t.pending is not None, (i, t.state)
                heard = np.frombuffer(t.take(), '<i2').astype(np.float32)
            # Locate the captured first 100ms of the question in the real VAD segment.
            first = command[:1600]
            # A repeated name can wake on its first pair of syllables.
            pos, similarity = onset_match(heard[:len(call)+len(first)], first)
            assert similarity > .85, (i, pos, similarity)
            only_wake = np.concatenate((quiet, call, quiet, quiet))
            with patch('wake.open_microphone', return_value=FixtureMic(only_wake)):
                t.begin('wake'); t.worker.join(15)
            assert t.pending is None

        # A non-matching first sentence must never be sent. A different second
        # sentence in the same wake window needs a complete independent match.
        t.retry_after_wake = True
        other = read(public[0])
        fixture = np.concatenate((quiet, keyword, quiet, other, quiet, x, quiet, quiet))
        checked = []
        def check(mode, vector, samples, **options):
            t_finish(mode, vector, samples, **options)
            checked.append(t.state)
        t_finish = t.finish
        with patch.object(t, 'finish', side_effect=check), patch('wake.open_microphone', return_value=FixtureMic(fixture)):
            t.begin('wake');t.worker.join(15)
        assert len(checked)==2 and checked[0].startswith('未确认主人') and checked[1].startswith('声音匹配'), checked
        assert len(t.take()) > RATE * 2
        print('leading syllable and same-wake independent verification passed')
        with patch('wake.subprocess.Popen',return_value=FixtureMic(quiet)):
            t.generation+=1;t.lease=time.monotonic()-10
            t.run(t.generation,'wake')
            assert '断开' in t.state
        short = command[:RATE]
        np.save(t.template, engine.embedding(short))
        with patch('wake.open_microphone', return_value=FixtureMic(np.concatenate((quiet, short, quiet, quiet)))):
            t.begin('follow'); t.worker.join(15)
        assert t.pending is not None, t.state
        assert RATE * 2 * .85 <= len(t.take()) < 2 * (RATE * 1.25 + ASR_LEAD_WINDOWS * VAD_WINDOW)
        # On this fixture Silero starts approximately 158 ms late when the
        # first syllable is soft. The transferred audio must still include it.
        soft_onset = command.copy()
        soft_onset[:int(RATE * .18)] *= .1
        np.save(t.template, engine.embedding(command))
        with patch('wake.open_microphone', return_value=FixtureMic(np.concatenate((quiet, soft_onset, quiet, quiet)))):
            t.begin('follow'); t.worker.join(15)
        pcm = np.frombuffer(t.take(), '<i2').astype(np.float64) / 32768
        leading = soft_onset[:1280]
        interval = pcm[:RATE//2]
        _, similarity = onset_match(interval, leading)
        assert similarity > .95
        retained = [np.arange(i, i + VAD_WINDOW) for i in range(0, 20 * VAD_WINDOW, VAD_WINDOW)]
        end = 20 * VAD_WINDOW
        onset = 9 * VAD_WINDOW + 20
        previous_end = 7 * VAD_WINDOW + 55
        assert np.array_equal(asr_lead(retained, end, onset, previous_end), np.arange(previous_end, onset))
        t.forget()
        # Opposite polarities cancel the wake word in the mono mix. The right
        # channel can still wake, and the question uses the same mono mix as before.
        t = Trial(Path(tmp)/'array.npy', array_wake=True)
        t.engine = array_engine
        np.save(t.template, array_engine.embedding(x))
        left = np.concatenate((quiet, -keyword, quiet, x, quiet, quiet))
        right = np.concatenate((quiet, keyword, quiet, x, quiet, quiet))
        fixture = np.column_stack((left, right))
        with patch('wake.open_microphone', return_value=FixtureMic(fixture)) as mic:
            t.begin('wake'); t.worker.join(15)
        mic.assert_called_once_with(channels=2)
        assert t.pending is not None
        accepted_pcm, accepted_auth = t.take_with_auth()
        assert len(accepted_pcm) > 2 * RATE
        # Without a shared stream, never let ALSA downmix right-channel echo into follow-up proof.
        solo = Trial(t.template, array_wake=True, prefer_left=True)
        solo.engine = array_engine
        signal = np.concatenate((quiet, x, quiet, quiet))
        for direction in (1, -1):
            stereo_follow = np.column_stack((signal, direction * signal))
            with patch('wake.open_microphone', return_value=FixtureMic(stereo_follow)) as mic:
                solo.begin('follow'); solo.worker.join(15)
            mic.assert_called_once_with(channels=2)
            pcm, auth = solo.take_with_auth()
            assert auth['mode'] == 'follow' and len(pcm) > 2 * RATE, solo.state
            if direction == 1:
                reference = pcm
            else:
                assert reference == pcm, 'right channel leaked into follow-up speech'
        # The mixed wake signal is silent on this fixture. Neither the name
        # nor the live-phrase preview is needed to accept the complete question.
        with patch.object(t, '_looks_like_owner', return_value=False) as preview, \
                patch('wake.open_microphone', return_value=FixtureMic(fixture)), patch('wake.probe') as probe:
            t.begin('wake'); t.worker.join(15)
        assert preview.call_count >= 2 and t.wake_word is None
        assert not any(c.args[0] == 'wake_feedback' for c in probe.call_args_list)
        assert t.take_with_auth() == (accepted_pcm, accepted_auth)
        with patch.object(t, '_looks_like_owner', side_effect=[False, True]), \
                patch('wake.open_microphone', return_value=FixtureMic(fixture)), patch('wake.probe') as probe:
            t.begin('wake'); t.worker.join(15)
        events = [c.args[0] for c in probe.call_args_list]
        assert events.index('wake') < events.index('wake_feedback') < events.index('verified')
        assert t.take_with_auth() == (accepted_pcm, accepted_auth)

        # A high name score is a display hint only. A different person's
        # question and follow-up fail independently and never create proof.
        guest = np.concatenate((quiet, keyword, quiet, other, quiet, quiet))
        with patch.object(t, '_looks_like_owner', return_value=True), \
                patch('wake.open_microphone', return_value=FixtureMic(np.column_stack((guest, guest)))):
            t.begin('wake'); t.worker.join(15)
        assert t.wake_word and t.pending is None and t.state.startswith('未确认主人'), t.state
        with patch('wake.open_microphone', return_value=FixtureMic(np.concatenate((quiet, other, quiet)))):
            t.begin('follow'); t.worker.join(15)
        assert t.pending is None and t.state.startswith('未确认主人'), t.state

        # An unconfirmed trigger must not create a hidden second attempt.
        t.retry_after_wake = True
        observed = []
        unrelated = np.concatenate((guest, x, quiet, quiet))
        mic = FixtureMic(np.column_stack((unrelated, unrelated)))
        read_block = mic.stdout.read
        def track(size):
            observed.append(t.state)
            return read_block(size)
        with patch.object(t, '_looks_like_owner', return_value=False), \
                patch('wake.open_microphone', return_value=mic), patch.object(mic.stdout, 'read', side_effect=track):
            t.begin('wake'); t.worker.join(15)
        assert set(observed) == {'等待唤醒'} and t.pending is None and t.wake_word is None
        assert t.state.startswith('未确认主人'), t.state
        # Advance time from the in-memory mic, without waiting or using a real device.
        from types import SimpleNamespace
        late = np.concatenate((quiet, keyword, np.tile(quiet, 9), x, quiet))
        mic = FixtureMic(np.column_stack((late, late)))
        def audio_clock():
            t.lease = mic.stdout.tell() / (RATE * 4)
            return t.lease
        with patch.object(t, '_looks_like_owner', return_value=False), \
                patch('wake.open_microphone', return_value=mic), \
                patch('wake.time', SimpleNamespace(monotonic=audio_clock)):
            t.begin('wake'); t.worker.join(15)
        assert t.state == '本轮等待结束' and t.pending is None, t.state
        t.forget()
        print('XVF3800 mixed and right-channel wake, quiet preview and independent authorization passed')
