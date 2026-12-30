"""Legacy local web demo requiring a separately supplied live/ UI. Use assistant.py for the station."""
import base64, json, mimetypes, os, re, secrets, signal, subprocess, tempfile, threading
from http.server import BaseHTTPRequestHandler,ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse
import rpc
from room_settings import TEMPLATE
from wake import Engine, RATE, Trial, open_microphone
import numpy as np

here=Path(__file__).resolve().parent
live=here/'live'
port=17753
origin=f'http://127.0.0.1:{port}'
lock=threading.Lock()
recording=None
busy=False
health={}
assets={'/':'index.html','/room.js':'room.js','/core.js':'live2dcubismcore.min.js','/pixi.js':'node_modules/pixi.js/dist/browser/pixi.min.js','/cubism.js':'node_modules/pixi-live2d-display/dist/cubism4.min.js'}
def answer(raw, proof):
    heard, reply, audio, notice = rpc.voice_turn(raw, voice_auth=proof)
    clips = [base64.b64encode(audio).decode()] if audio else []
    return {'heard': heard, 'reply': reply, 'audio': clips, 'notice': notice}

def action(path):
    global recording,busy
    if path.startswith('/wake/'):
        op=path.split('/')[-1]
        with lock:
            if op=='status':return trial.status()
            if op=='off':trial.stop();return {}
            if op=='forget':trial.forget();return {}
            if recording or busy:raise ValueError('麦克风正忙')
            if op in ('wake','follow','enroll'):
                trial.begin(op);return {}
            if op!='confirm':raise ValueError('未知操作')
            raw,proof=trial.take_with_auth()
            busy=True
        try:return answer(raw,proof)
        finally:
            with lock:busy=False
    if path=='/start':
        with lock:
            if busy or trial.status()['active']: raise RuntimeError('正在处理上一句')
            if recording:
                if recording[0].poll() is None: raise RuntimeError('正在录音')
                recording[1].close(); recording=None
            f=tempfile.TemporaryFile(dir='/dev/shm')
            proc=open_microphone(stdout=f, duration=30)
            recording=proc,f
        return {}
    if path in ('/stop','/discard'):
        with lock:
            if not recording: raise RuntimeError('尚未开麦')
            proc,f=recording;recording=None;busy=True
        try:
            if proc.poll() is None: proc.send_signal(signal.SIGINT)
            proc.wait(timeout=4)
            with f:
                f.seek(0);raw=f.read()
            if path=='/discard':return {}
            # A button press confirms intent to speak, not the speaker's identity.
            samples = np.frombuffer(raw, dtype='<i2').astype(np.float32) / 32768
            if len(samples) < int(1.25 * RATE):
                raise ValueError('请再说长一点')
            manual = Trial(trial.template)
            manual.finish('wake', Engine().embedding(samples), samples)
            if not manual.pending:
                raise ValueError('未确认主人声纹')
            return answer(*manual.take_with_auth())
        finally:
            with lock:busy=False
    if path=='/demo':return {'audio':[base64.b64encode((rpc.root/'expressive-voice/D.mp3').read_bytes()).decode()]}
    raise ValueError('未知操作')
class Handler(BaseHTTPRequestHandler):
    def log_message(self,*args):pass
    def send_data(self,status,data,kind='application/json'):
        if not isinstance(data,bytes):data=json.dumps(data,ensure_ascii=False).encode()
        self.send_response(status);self.send_header('Content-Type',kind);self.send_header('Content-Length',str(len(data)));self.send_header('Cache-Control','no-store');self.end_headers();self.wfile.write(data)
    def do_GET(self):
        if self.headers.get('Host')!=f'127.0.0.1:{port}':return self.send_error(403)
        path=urlparse(self.path).path
        if path in assets:f=live/assets[path]
        elif path.startswith('/model/') and re.fullmatch(r'[\w.-]+',path[7:]):f=live/'model'/path[7:]
        else:return self.send_error(404)
        if not f.is_file():return self.send_error(404)
        self.send_data(200,f.read_bytes(),mimetypes.guess_type(f.name)[0] or 'application/octet-stream')
    def do_POST(self):
        if self.headers.get('Host')!=f'127.0.0.1:{port}' or self.headers.get('Origin')!=origin or not secrets.compare_digest(self.headers.get('X-Room-Key',''),key):return self.send_error(403)
        try:
            if self.path=='/health':
                size=int(self.headers.get('Content-Length','0'))
                if not 0<size<=1500:raise ValueError('无效状态')
                health.update(json.loads(self.rfile.read(size)))
                (runtime/'zhaoyue-room-health.json').write_text(json.dumps(health))
                return self.send_data(200,{})
            self.send_data(200,action(self.path))
        except Exception as e:self.send_data(400,{'error':str(e)[:160]})
if __name__ == '__main__':
    if not (live / 'index.html').is_file():
        raise SystemExit('Legacy UI missing. Run display/run.py and voice/assistant.py instead.')
    runtime = Path(os.environ['XDG_RUNTIME_DIR'])
    key = (runtime / 'zhaoyue-room.key').read_text().strip()
    if len(key) < 32:
        raise SystemExit('Invalid legacy room key')
    trial = Trial(TEMPLATE)
    ThreadingHTTPServer(('127.0.0.1',port),Handler).serve_forever()
