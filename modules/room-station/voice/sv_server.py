"""Local GPU speaker-embedding daemon over a private 0600 Unix domain socket.

Loads 3D-Speaker ERes2NetV2-w24s4ep4 (iic/speech_eres2netv2w24s4ep4_sv_zh-cn_16k-common)
into PyTorch CUDA so room-hdmi stays decoupled from PyTorch while getting ~33 ms GPU
speaker embeddings with zero TCP ports.
"""
import argparse
import json
import os
import signal
import socket
import socketserver
import stat
import struct
import threading
from contextlib import contextmanager
from pathlib import Path

from room_settings import SETTINGS, VERIFICATION
import numpy as np
import torch
import torchaudio.compliance.kaldi as Kaldi
from funasr.models.eres2net.model import ERes2NetV2SV

RATE = 16000
EMBED_DIM = 192
MIN_SAMPLES = int(0.35 * RATE)
MAX_SAMPLES = 30 * RATE
MAX_BYTES = MAX_SAMPLES * 4
DEFAULT_MODEL_DIR = (
    Path.home()
    / '.cache/modelscope/models/iic--speech_eres2netv2w24s4ep4_sv_zh-cn_16k-common/snapshots/master'
)
MODEL_NAME = 'eres2netv2-w24s4ep4'


def default_socket_path():
    if VERIFICATION.get('socketPath'):
        return SETTINGS.path(VERIFICATION['socketPath'])
    runtime = os.environ.get('XDG_RUNTIME_DIR', '')
    if not os.path.isabs(runtime):
        raise RuntimeError('XDG_RUNTIME_DIR is not set to an absolute path')
    return Path(runtime) / 'zhaoyue-sv.sock'


def recv_exact(conn, size):
    buf = bytearray()
    while len(buf) < size:
        chunk = conn.recv(size - len(buf))
        if not chunk:
            raise EOFError('unexpected EOF on sv socket')
        buf.extend(chunk)
    return bytes(buf)


def send_frame(conn, status, payload):
    header = struct.pack('<BI', status, len(payload))
    conn.sendall(header)
    if payload:
        conn.sendall(payload)


class ERes2NetV2Engine:
    def __init__(self, model_dir, device='cuda'):
        model_dir = Path(model_dir)
        ckpt = model_dir / 'pretrained_eres2netv2w24s4ep4.ckpt'
        if not ckpt.is_file():
            raise FileNotFoundError(f'ERes2NetV2 checkpoint not found: {ckpt}')
        if device == 'cuda' and not torch.cuda.is_available():
            raise RuntimeError('CUDA requested for zhaoyue-sv but torch.cuda is unavailable')
        self.device = torch.device(device)
        self.model = ERes2NetV2SV(
            feat_dim=80, embedding_size=EMBED_DIM, m_channels=64,
            baseWidth=24, scale=4, expansion=4,
        )
        state = torch.load(str(ckpt), map_location='cpu')
        if 'state_dict' in state:
            state = state['state_dict']
        self.model.model.load_state_dict(state, strict=True)
        self.model.eval().to(self.device)
        self._lock = threading.Lock()
        self._warmup()

    def _warmup(self):
        rng = np.random.default_rng(0)
        dummy = (rng.standard_normal(RATE) * 0.05).astype(np.float32)
        for _ in range(2):
            self.embed(dummy)
        if self.device.type == 'cuda':
            torch.cuda.synchronize(self.device)

    def embed(self, samples):
        samples = np.ascontiguousarray(samples, dtype=np.float32)
        if samples.ndim != 1 or len(samples) < MIN_SAMPLES:
            raise ValueError('声音太短，请说一整句')
        if len(samples) > MAX_SAMPLES:
            raise ValueError('音频超出 30 秒上限')
        if not np.isfinite(samples).all():
            raise ValueError('音频包含无效采样值')
        waveform = torch.from_numpy(samples).unsqueeze(0)
        feat = Kaldi.fbank(waveform, num_mel_bins=80, sample_frequency=RATE, dither=0.0)
        feat = feat - feat.mean(dim=0, keepdim=True)
        with self._lock, torch.no_grad():
            tensor = feat.unsqueeze(0).to(self.device, non_blocking=False)
            vec = self.model(tensor).squeeze(0).detach().cpu().numpy().astype(np.float32, copy=False)
            del tensor
            if self.device.type == 'cuda' and len(samples) > 4 * RATE:
                torch.cuda.empty_cache()
        norm = float(np.linalg.norm(vec))
        if not np.isfinite(norm) or norm < 1e-9 or not np.isfinite(vec).all():
            raise ValueError('声纹向量计算异常')
        return (vec / norm).astype('<f4', copy=False)


class _UnixSVServer(socketserver.ThreadingMixIn, socketserver.UnixStreamServer):
    daemon_threads = True


class _SVHandler(socketserver.BaseRequestHandler):
    def handle(self):
        conn = self.request
        conn.settimeout(15.0)
        try:
            while True:
                try:
                    header = recv_exact(conn, 4)
                except EOFError:
                    return
                (length,) = struct.unpack('<I', header)
                if length == 0:
                    info = json.dumps({
                        'ok': True,
                        'model': MODEL_NAME,
                        'dim': EMBED_DIM,
                        'device': str(self.server.engine.device),
                    }, separators=(',', ':')).encode('utf-8')
                    send_frame(conn, 0, info)
                    continue
                if length > MAX_BYTES or (length % 4) != 0:
                    send_frame(conn, 1, '无效的音频帧长度'.encode('utf-8'))
                    return
                raw = recv_exact(conn, length)
                samples = np.frombuffer(raw, dtype='<f4')
                try:
                    vec = self.server.engine.embed(samples)
                except ValueError as exc:
                    send_frame(conn, 1, str(exc)[:160].encode('utf-8'))
                    continue
                send_frame(conn, 0, vec.tobytes())
        except (OSError, TimeoutError):
            return


def _remove_own_socket(path, bound):
    try:
        current = path.lstat()
        if stat.S_ISSOCK(current.st_mode) and os.path.samestat(current, bound):
            path.unlink()
    except FileNotFoundError:
        pass


@contextmanager
def _listener(path):
    path = Path(path)
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    try:
        previous = path.lstat()
    except FileNotFoundError:
        previous = None
    if previous is not None:
        if not stat.S_ISSOCK(previous.st_mode) or previous.st_uid != os.getuid():
            raise FileExistsError('Speaker socket path is already in use')
        # Only a refused connection indicates a stale listener. A timeout, a
        # permission error or a successful connection leaves the path alone.
        with socket.socket(socket.AF_UNIX) as probe:
            probe.settimeout(.5)
            try:
                probe.connect(str(path))
            except ConnectionRefusedError:
                _remove_own_socket(path, previous)
            else:
                raise RuntimeError('Speaker verification is already running')

    # A Unix socket starts with mode 0777. Set 0600 at bind time to avoid a
    # subsequent chmod on a path that may already belong to another process.
    old_umask = os.umask(0o177)
    try:
        server = _UnixSVServer(str(path), _SVHandler)
    finally:
        os.umask(old_umask)
    with server:
        bound = path.lstat()
        try:
            yield server
        finally:
            _remove_own_socket(path, bound)


def serve(sock_path, model_dir, device):
    with _listener(sock_path) as server:
        engine = server.engine = ERes2NetV2Engine(model_dir=model_dir, device=device)

        def _handle_stop(signum, frame):
            threading.Thread(target=server.shutdown, daemon=True).start()

        signal.signal(signal.SIGTERM, _handle_stop)
        signal.signal(signal.SIGINT, _handle_stop)

        vram = ''
        if engine.device.type == 'cuda':
            alloc = torch.cuda.memory_allocated(engine.device) // 1048576
            resv = torch.cuda.memory_reserved(engine.device) // 1048576
            vram = f' VRAM={alloc}MiB(reserved {resv}MiB)'
        print(f'zhaoyue-sv ready: {MODEL_NAME} on {engine.device}{vram} sock={sock_path}', flush=True)
        server.serve_forever(poll_interval=0.25)
    print('zhaoyue-sv stopped.', flush=True)


def main():
    parser = argparse.ArgumentParser(description='Zhaoyue GPU Speaker Verification Daemon')
    parser.add_argument('--socket', type=Path, default=None, help='Unix domain socket path')
    parser.add_argument(
        '--model-dir', type=Path,
        default=Path(os.environ.get('SV_MODEL_DIR', str(SETTINGS.path(VERIFICATION.get('modelDir'), DEFAULT_MODEL_DIR)))),
        help='Directory containing pretrained_eres2netv2w24s4ep4.ckpt',
    )
    parser.add_argument(
        '--device', default=os.environ.get('SV_DEVICE', 'cuda'),
        choices=('cuda', 'cpu'),
    )
    args = parser.parse_args()
    sock = args.socket or Path(os.environ.get('ROOM_SV_SOCKET') or default_socket_path())
    serve(sock, args.model_dir, args.device)


if __name__ == '__main__':
    main()
