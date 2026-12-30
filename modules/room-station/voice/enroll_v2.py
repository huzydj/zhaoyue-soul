"""Build ERes2NetV2-w24s4ep4 base templates from local labeled audio & record natural scenarios."""
import argparse
import hashlib
import json
import os
import re
import subprocess
import sys
import tempfile
import time
import wave
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
import sherpa_onnx as so

import sv_client
import wake_words
from wake import BLOCK, MODELS, RATE, VAD_WINDOW, additional_profile, load_profile, open_microphone, unit

from room_settings import capture_device, ROOM_ARRAY, V2_TEMPLATE as V2_MAIN

V2_DIR = V2_MAIN.parent

SCENARIOS = {
    'A': {
        'slot': 3,
        'title': '场景 A · 桌前日常瞎聊',
        'posture': '按平时的坐姿，用正常音量说话，不用凑近麦克风，也不用背稿。',
        'prompts': [
            '「{name}，屋里感觉有点闷啊，现在房间里温度湿度多少来着？」',
            '「对了，帮我设个提醒，过二十分钟叫我起来喝口水活动一下。」',
            '「唉，折腾半天总算弄完了，今天真有点累，先歇会儿不管那些了。」',
            '「行，那就先这么定吧，你刚才那个想法我觉得挺靠谱的。」',
        ],
    },
    'B': {
        'slot': 4,
        'title': '场景 B · 靠椅背 / 远一点 / 犯困轻声',
        'posture': '身体往后靠、稍微歪着头或离桌远半步（模拟刷手机、刚醒没开嗓、晚上犯困），声音放轻、语速懒散一点说。',
        'prompts': [
            '「{name}，现在几点了啊，我怎么感觉刚才差点睡过去了。」',
            '「唔，声音稍微小一点点吧，我现在有点犯困不想听太吵的。」',
            '「先别念那些长的了，随便换个轻松点的话题跟我聊两句就行。」',
            '「嗯，行吧，我知道了，待会儿有事我再叫你。」',
        ],
    },
}


def _template_vector(vector: np.ndarray) -> np.ndarray:
    vec = np.asarray(vector, dtype=np.float32)
    if vec.shape != (sv_client.EMBED_DIM,) or not np.isfinite(vec).all():
        raise ValueError('声纹维度或数值无效，保留原模板')
    vec = unit(vec)
    if not .99 <= np.linalg.norm(vec) <= 1.01:
        raise ValueError('无法归一化声纹，保留原模板')
    return vec


def _atomic_save_npy(path: Path, vector: np.ndarray) -> str:
    vec = _template_vector(vector)
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    os.chmod(path.parent, 0o700)
    fd, tmp_name = tempfile.mkstemp(prefix='.sv-', dir=path.parent)
    try:
        os.chmod(tmp_name, 0o600)
        with os.fdopen(fd, 'wb') as f:
            np.save(f, vec)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp_name, path)
    except Exception:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _load_meta() -> dict:
    meta_path = V2_DIR / 'meta.json'
    if meta_path.is_file():
        try:
            return json.loads(meta_path.read_text(encoding='utf-8'))
        except (OSError, ValueError):
            pass
    return {'model': 'eres2netv2-w24s4ep4', 'channel': 'left', 'slots': {}}


def _save_meta(meta: dict) -> None:
    V2_DIR.mkdir(mode=0o700, parents=True, exist_ok=True)
    meta['updated_at'] = datetime.now(timezone.utc).isoformat(timespec='seconds')
    meta_path = V2_DIR / 'meta.json'
    fd, tmp_name = tempfile.mkstemp(prefix='.meta-', dir=V2_DIR)
    try:
        os.chmod(tmp_name, 0o600)
        with os.fdopen(fd, 'w', encoding='utf-8') as f:
            json.dump(meta, f, ensure_ascii=False, indent=2)
            f.write('\n')
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp_name, meta_path)
    except Exception:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise


def _load_existing_profiles() -> list[tuple[str, np.ndarray]]:
    found = []
    candidates = [('main', V2_MAIN)] + [(f'slot-{s}', additional_profile(V2_MAIN, s)) for s in (1, 2, 3, 4)]
    for label, p in candidates:
        if p.is_file():
            try:
                found.append((label, load_profile(p, (sv_client.EMBED_DIM,))))
            except (OSError, ValueError, EOFError):
                continue
    return found


def _build_acoustic_prototypes(arr: np.ndarray, meta_rows: list[tuple[str, str, float, float]]) -> list[tuple[str, np.ndarray, int]]:
    """Build 3 robust multi-utterance prototypes (no 1-sample outliers):
    0) Session-balanced global centroid across all confirmed sessions
    1) Clear / normal-level speech centroid (upper half by RMS)
    2) Quiet / far-field / short speech centroid (lower half by RMS or < 2.5s)
    """
    # 0: Equal weight per conversation session so one long chat does not dominate.
    by_sess: dict[str, list[np.ndarray]] = {}
    for vec, (_, sess, _, _) in zip(arr, meta_rows):
        by_sess.setdefault(sess, []).append(vec)
    sess_means = [unit(np.mean(vs, axis=0)) for vs in by_sess.values()]
    p_global = unit(np.mean(sess_means, axis=0))

    rmss = np.array([m[3] for m in meta_rows], dtype=np.float32)
    durs = np.array([m[2] for m in meta_rows], dtype=np.float32)
    med_rms = float(np.median(rmss))
    loud_idx = [i for i in range(len(arr)) if rmss[i] >= med_rms]
    quiet_short_idx = [i for i in range(len(arr)) if rmss[i] < med_rms or durs[i] < 2.5]
    p_loud = unit(arr[loud_idx].mean(axis=0)) if loud_idx else p_global
    p_quiet = unit(arr[quiet_short_idx].mean(axis=0)) if quiet_short_idx else p_global
    return [
        ('session-balanced-global', p_global, len(arr)),
        ('clear-normal-speech', p_loud, len(loud_idx)),
        ('quiet-far-short-speech', p_quiet, len(quiet_short_idx)),
    ]


def _read_clips(path: Path):
    if path.is_symlink() or not path.is_file():
        raise FileNotFoundError(f'未找到本地标注文件 {path}，可用 --labels 指定导出的 JSON')
    data = json.loads(path.read_text(encoding='utf-8'))
    if not isinstance(data, dict) or not isinstance(data.get('clips'), list):
        raise ValueError('标注文件缺少片段列表')
    rows = {}
    for row in data['clips']:
        sid = row.get('id') if isinstance(row, dict) else None
        if not isinstance(sid, str) or not sid or sid in rows:
            raise ValueError('片段编号缺失或重复')
        rows[sid] = row
    return data, rows


def _labeled_segments(trial_dir: Path, labels: Path | None):
    folder = trial_dir / 'labels-v2'
    if folder.is_symlink():
        raise ValueError('标注目录不能是链接')
    manifest, segments = _read_clips(folder / 'segments.json')
    export, annotations = _read_clips(labels.expanduser() if labels else folder / 'labels-owner-v2-doubletalk.json')
    # Only the original in-trial file may use the older id-only format.
    legacy = labels is None and 'version' not in export
    if not legacy and export.get('version') != 2:
        raise ValueError('需要标注页导出的 v2 JSON')
    if any(doc.get('trial', trial_dir.name if legacy else None) != trial_dir.name for doc in (manifest, export)):
        raise ValueError('标注与试录编号不匹配')
    if not segments or segments.keys() != annotations.keys():
        raise ValueError('片段编号不匹配或标注未完成，请标完全部片段再导出')

    selected = []
    for sid, row in sorted(segments.items()):
        lab, event = annotations[sid], row.get('event')
        if (not isinstance(event, str) or not re.fullmatch(r'event-[a-zA-Z0-9.-]+', event)
                or lab.get('event', event if legacy else None) != event):
            raise ValueError(f'片段 {sid} 与录音事件不匹配')
        ident = lab.get('label')
        if ident not in ('self', 'other', 'playback', 'silence', 'mixed', 'uncertain'):
            raise ValueError(f'片段 {sid} 缺少有效标注')
        start = lab.get('start', row.get('start') if legacy else None)
        end = lab.get('end', row.get('end') if legacy else None)
        duration = row.get('duration', 46)  # Same upper bound as label_segments.generate.
        lo, hi = row.get('clipStart', 0), row.get('clipEnd', duration)
        if not (all(type(v) in (int, float) for v in (lo, start, end, hi, duration))
                and 0 <= lo <= start < end <= hi <= duration <= 46):
            raise ValueError(f'片段 {sid} 起止点无效或超出切片')
        if row.get('kind') != 'vad' or ident in ('mixed', 'uncertain'):
            continue
        first, last = round(start * RATE), round(end * RATE)
        if last - first >= int((.80 if ident == 'self' else .40) * RATE):
            selected.append((row, ident, first, last))
    if not any(ident == 'self' for _, ident, _, _ in selected):
        raise ValueError('没有至少 0.80 秒的完整本人语音，保留原模板')
    return selected


def build_base(trial_dir: Path, sock_path: Path, labels: Path | None = None):
    trial_dir = trial_dir.expanduser().resolve(strict=True)
    selected = _labeled_segments(trial_dir, labels)

    info = sv_client.wait_ready(sock_path, timeout=20)
    print(f'已连接 GPU 声纹服务：{info["model"]} ({info["device"]})', flush=True)
    extractor = sv_client.RemoteSpeakerExtractor(sock_path)

    owner_embs, owner_meta, neg_embs = [], [], []
    try:
        for s, ident, i0, i1 in selected:
            wav_path = trial_dir / s['event'] / 'audio.wav'
            if wav_path.parent.is_symlink() or wav_path.is_symlink():
                raise ValueError('试录事件或录音不能是链接')
            with wave.open(str(wav_path), 'rb') as w:
                ch = w.getnchannels()
                frames = w.getnframes()
                if (ch not in (1, 2) or w.getframerate() != RATE or w.getsampwidth() != 2 or i1 > frames
                        or ('duration' in s and round(s['duration'] * RATE) != frames)):
                    raise ValueError(f'片段 {s["id"]} 与原录音不匹配')
                w.setpos(i0)
                raw = w.readframes(i1 - i0)
            if len(raw) != (i1 - i0) * ch * 2:
                raise ValueError(f'片段 {s["id"]} 录音不完整')
            # Use the left hardware-AEC beam on stereo recordings.
            clip = np.frombuffer(raw, '<i2')[::ch].astype(np.float32) / 32768.0
            dur = (i1 - i0) / RATE
            rms = float(20 * np.log10(max(float(np.sqrt(np.mean(clip ** 2))), 1e-9)))
            vec = extractor.embedding(clip)
            if ident == 'self':
                owner_embs.append(vec)
                owner_meta.append((s['id'], s['time'][:9], dur, rms))
            else:
                neg_embs.append(vec)
    finally:
        extractor.close()

    arr = np.stack(owner_embs)
    protos = _build_acoustic_prototypes(arr, owner_meta)
    meta = _load_meta()
    slot_paths = [V2_MAIN, additional_profile(V2_MAIN, 1), additional_profile(V2_MAIN, 2)]
    # Validate all centroids before replacing even the first voiceprint.
    centers = [_template_vector(center) for _, center, _ in protos]
    for idx, (path, (desc, center, count)) in enumerate(zip(slot_paths, protos)):
        digest = _atomic_save_npy(path, center)
        key = 'main' if idx == 0 else f'profile-{idx}'
        meta['slots'][key] = {
            'file': path.name,
            'source': f'local-trial-{desc}',
            'samples': count,
            'sha256': digest,
        }
        print(f'写入底座模板 {path.name:20} · {desc:24} · 覆盖 {count:2d} 段 · sha256={digest[:12]}', flush=True)
    _save_meta(meta)

    # Strict leave-one-session-out sanity verification on the extracted embeddings.
    sessions = sorted(set(x[1] for x in owner_meta))
    loso_scores = []
    for sess in sessions:
        tr_idx = [i for i, m in enumerate(owner_meta) if m[1] != sess]
        if not tr_idx:
            continue
        te_idx = [i for i, m in enumerate(owner_meta) if m[1] == sess]
        tr_protos = [c for _, c, _ in _build_acoustic_prototypes(arr[tr_idx], [owner_meta[i] for i in tr_idx])]
        for i in te_idx:
            loso_scores.append(max(float(arr[i] @ c) for c in tr_protos))
    neg_scores = [max(float(v @ c) for c in centers) for v in neg_embs]
    print(f'\n离线跨时段留一复核（n={len(owner_meta)} 完整本人句，{len(neg_scores)} 真实负例）：')
    if loso_scores:
        print(f'  本人中位={np.median(loso_scores):.3f}  P10={np.percentile(loso_scores, 10):.3f}  最低={min(loso_scores):.3f}  ≥0.50: {sum(s>=0.5 for s in loso_scores)}/{len(loso_scores)}  ≥0.60: {sum(s>=0.6 for s in loso_scores)}/{len(loso_scores)}')
    else:
        print('  仅一个本人时段，跳过跨时段复核。')
    if neg_scores:
        gap = f'  隔离带={min(loso_scores)-max(neg_scores):+.3f}' if loso_scores else ''
        print(f'  真实负例最高={max(neg_scores):.3f}  中位={np.median(neg_scores):.3f}{gap}')
    else:
        print('  暂无有效负例，无法评估误接受情况。')


def _capture_one_utterance(device: str, timeout_sec: float = 20.0) -> tuple[np.ndarray, float]:
    cfg = so.VadModelConfig()
    cfg.silero_vad.model = str(MODELS / 'silero_vad.onnx')
    cfg.silero_vad.min_speech_duration = 0.25
    cfg.silero_vad.min_silence_duration = 0.75
    cfg.sample_rate = RATE
    cfg.num_threads = 1
    vad = so.VoiceActivityDetector(cfg, buffer_size_in_seconds=25)

    old_mic = os.environ.get('ROOM_MIC')
    os.environ['ROOM_MIC'] = device
    stereo = device == ROOM_ARRAY
    channels = 2 if stereo else 1
    rec = open_microphone(channels=channels)
    try:
        carry = np.empty(0, dtype=np.float32)
        started = time.monotonic()
        while time.monotonic() - started < timeout_sec:
            raw = rec.stdout.read(2 * BLOCK * channels)
            if len(raw) != 2 * BLOCK * channels:
                raise RuntimeError('麦克风采集意外中断')
            x = np.frombuffer(raw, '<i2').astype(np.float32) / 32768.0
            if stereo:
                x = x.reshape(-1, 2)[:, 0].copy()  # Left hardware-AEC beam
            carry = np.concatenate((carry, x))
            while len(carry) >= VAD_WINDOW:
                win, carry = carry[:VAD_WINDOW], carry[VAD_WINDOW:]
                vad.accept_waveform(win)
            while not vad.empty():
                seg = vad.front
                samples = np.array(seg.samples, dtype=np.float32)
                vad.pop()
                dur = len(samples) / RATE
                if dur < 1.0:
                    print(f'  （检测到 {dur:.2f}s 短声，继续等你完整说完…）', flush=True)
                    continue
                return samples, dur
        raise TimeoutError('等待说话超时，请重试本句')
    finally:
        if old_mic is None:
            os.environ.pop('ROOM_MIC', None)
        else:
            os.environ['ROOM_MIC'] = old_mic
        if rec.poll() is None:
            rec.terminate()
        rec.wait(timeout=2)
        rec.stdout.close()


def service_unit(value):
    if len(value) > 255 or not re.fullmatch(r'[A-Za-z0-9_][A-Za-z0-9_:.-]*(?:@[A-Za-z0-9_:.-]+)?\.service', value):
        raise argparse.ArgumentTypeError('请指定完整的用户服务单元名，例如 my-room.service')
    return value


def record_scenarios(which: str, sock_path: Path, device: str, pause_service: str | None = None):
    if not sys.stdin.isatty():
        raise RuntimeError('请在交互终端中运行录入（例如 SSH 加 -t）')
    info = sv_client.wait_ready(sock_path, timeout=20)
    print(f'已连接 GPU 声纹服务：{info["model"]} ({info["device"]}) · 麦：{device}（左路 AEC）\n', flush=True)

    base_profiles = _load_existing_profiles()
    name = min(filter(None, wake_words.WAKE_NAMES), key=len, default='你好')
    keys = ('A', 'B') if which == 'both' else (which,)
    paused = False
    extractor = sv_client.RemoteSpeakerExtractor(sock_path)
    try:
        if pause_service and subprocess.run(
                ['systemctl', '--user', 'is-active', '--quiet', pause_service], check=False).returncode == 0:
            print(f'先临时暂停 {pause_service} 以释放麦克风（录完自动恢复）…', flush=True)
            subprocess.run(['systemctl', '--user', 'stop', pause_service], check=True)
            paused = True
            time.sleep(0.5)
        for key in keys:
            spec = SCENARIOS[key]
            print('=' * 60)
            print(f'{spec["title"]}（写入槽位 owner-profile-{spec["slot"]}.npy）')
            print(f'说明：{spec["posture"]}')
            print('=' * 60)
            vectors = []
            for idx, prompt in enumerate(spec['prompts'], 1):
                while True:
                    print(f'\n[{key} {idx}/{len(spec["prompts"])}] 建议说法：{prompt.format(name=name)}')
                    ans = input('按回车开始说（说完停顿一下；输入 q 取消）：').strip().lower()
                    if ans == 'q':
                        print('已取消本次录入，未改动未完成槽位。')
                        return
                    print('  正在听… 请说话', flush=True)
                    try:
                        samples, dur = _capture_one_utterance(device)
                        rms = 20 * np.log10(max(float(np.sqrt(np.mean(samples ** 2))), 1e-9))
                        vec = extractor.embedding(samples)
                    except (TimeoutError, RuntimeError, ValueError) as exc:
                        print(f'  ⚠ {exc}，请再试一次。')
                        continue
                    base_msg = ''
                    if base_profiles:
                        best_base = max(float(vec @ p) for _, p in base_profiles)
                        base_msg = f' · 与已有底座相似度 {best_base:.2f}'
                    peer_msg = ''
                    if vectors:
                        peer = float(vec @ unit(np.mean(vectors, axis=0)))
                        peer_msg = f' · 组内一致 {peer:.2f}'
                        if peer < 0.48:
                            print(f'  ⚠ 录到 {dur:.2f}s（{rms:.1f} dBFS）{base_msg}{peer_msg}，与本组前几句差异偏大，建议重说这句。')
                            retry = input('  回车重录本句，输入 y 强行保留：').strip().lower()
                            if retry != 'y':
                                continue
                    print(f'  ✅ 已采集 {dur:.2f}s（{rms:.1f} dBFS）{base_msg}{peer_msg}')
                    vectors.append(vec)
                    break
            target = additional_profile(V2_MAIN, spec['slot'])
            digest = _atomic_save_npy(target, np.mean(vectors, axis=0))
            meta = _load_meta()
            meta['slots'][f'profile-{spec["slot"]}'] = {
                'file': target.name,
                'source': f'scenario-{key}',
                'title': spec['title'],
                'samples': len(vectors),
                'sha256': digest,
            }
            _save_meta(meta)
            base_profiles = _load_existing_profiles()
            print(f'\n🎉 {spec["title"]} 已原子写入 {target}（原始录音未落盘）！\n', flush=True)
    finally:
        try:
            extractor.close()
        finally:
            if paused:
                print(f'正在恢复启动 {pause_service}…', flush=True)
                subprocess.run(['systemctl', '--user', 'start', pause_service], check=True)


def show_status(sock_path: Path):
    try:
        info = sv_client.health(sock_path)
        print(f'GPU 声纹服务：在线 · {info}')
    except Exception as exc:
        print(f'GPU 声纹服务：未就绪 ({exc})')
    profs = _load_existing_profiles()
    print(f'模板目录：{V2_DIR}（共 {len(profs)} 组有效向量）')
    if profs:
        names = [n for n, _ in profs]
        print('      ' + ' '.join(f'{n:>7}' for n in names))
        for n1, v1 in profs:
            print(f'{n1:>6}' + ' '.join(f'{float(v1 @ v2):7.3f}' for _, v2 in profs))
    meta_path = V2_DIR / 'meta.json'
    if meta_path.is_file():
        print('\n元数据：')
        print(meta_path.read_text(encoding='utf-8').strip())


def main():
    parser = argparse.ArgumentParser(description='ERes2NetV2 声纹底座与自然场景录入工具')
    parser.add_argument('--socket', type=Path, default=None, help='GPU 声纹服务 Unix Socket')
    sub = parser.add_subparsers(dest='cmd', required=True)
    b = sub.add_parser('build-base', help='从本地已标注试录构建 3 个 ERes2NetV2 底座模板')
    b.add_argument('--trial-dir', type=Path, required=True)
    b.add_argument('--labels', type=Path, help='标注页完整导出的 labels-v2-<trial>.json，省略时使用试录目录下的原版标注文件')
    r = sub.add_parser('record', help='交互式录制两套「说人话」自然场景（写入组 3 / 组 4）')
    r.add_argument('--scenario', choices=('A', 'B', 'both'), default='both')
    r.add_argument('--mic', default=capture_device())
    pause = r.add_mutually_exclusive_group()
    pause.add_argument('--pause-service', type=service_unit, metavar='UNIT.service',
                       help='仅在录入期间暂停指定的活动用户服务，默认不操作任何服务')
    pause.add_argument('--no-service-pause', action='store_true', help=argparse.SUPPRESS)
    sub.add_parser('status', help='查看 GPU 声纹服务与当前 v2 模板状态')
    args = parser.parse_args()
    sock = args.socket or sv_client.default_socket_path()
    if sock is None:
        parser.error('无法确定声纹套接字，请传 --socket 或设置 XDG_RUNTIME_DIR')
    if args.cmd == 'build-base':
        build_base(args.trial_dir, sock, args.labels)
    elif args.cmd == 'record':
        record_scenarios(args.scenario, sock, args.mic, pause_service=args.pause_service)
    else:
        show_status(sock)


if __name__ == '__main__':
    main()
