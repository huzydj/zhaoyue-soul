"""Configuration shared by the standalone voice and display entry points."""

import hashlib
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parent


class RoomConfig:
    def __init__(self, env):
        explicit = env.get('ZHAOYUE_CONFIG', '').strip()
        source = Path(explicit).expanduser().resolve() if explicit else ROOT / 'config.json'
        config = json.loads(source.read_text(encoding='utf-8')) if explicit or source.exists() else {}
        self.base = source.parent
        room = config.get('room', {} if explicit else config)
        self.voice = room.get('voice', {})
        self.display = room.get('display', {})
        state = env.get('DSH_HOME', '').strip()
        self.state_dir = (Path(state).expanduser().resolve() if state else
                          self.path(config.get('stateDir'), (self.base if explicit else ROOT.parents[1]) / 'state'))
        # Keep PTT and display discovery private to this state, including on a shared host.
        self.runtime_dir = self.state_dir / 'room-run' if explicit else None
        bridge = config.get('bridge', {})
        host = env.get('ZHAOYUE_BRIDGE_HOST') or bridge.get('host', '127.0.0.1')
        if host not in ('localhost', '127.0.0.1'):
            raise ValueError('bridge.host must be 127.0.0.1 or localhost')
        port = int(env['ZHAOYUE_BRIDGE_PORT']) if env.get('ZHAOYUE_BRIDGE_PORT') else bridge.get('port', 17743)
        if type(port) is not int or not 1 <= port <= 65535:
            raise ValueError('bridge.port must be an integer in 1..65535')
        self.bridge_url = f'http://127.0.0.1:{port}'

    def path(self, value, default=None):
        # Keep the final component intact for callers that reject symlinks.
        return self.base / Path(value).expanduser() if value else default

    def keywords(self, env):
        if env.get('ZHAOYUE_WAKE_KEYWORDS'):
            return Path(env['ZHAOYUE_WAKE_KEYWORDS']).expanduser()
        if self.voice.get('keywordsFile'):
            return self.path(self.voice['keywordsFile'])
        models = self.path(self.voice.get('modelsDir'), ROOT / 'voice/wake-models')
        if self.voice.get('modelsDir') and (models / 'keywords.txt').is_file():
            return models / 'keywords.txt'
        for candidate in (ROOT / 'voice/keywords.txt', models / 'keywords.txt'):
            if candidate.is_file():
                return candidate
        return ROOT / 'voice/keywords.example.txt'

    def template(self, backend):
        verification = self.voice.get('speakerVerification', {})
        directory = Path.home() / '.local/share/zhaoyue-room'
        if backend == 'eres2netv2':
            directory /= 'eres2netv2'
        if backend == verification.get('backend', 'campplus'):
            return self.path(verification.get('templateFile'), directory / 'owner.npy')
        return directory / 'owner.npy'

    def capture_trial_root(self, backend=None):
        backend = backend or self.voice.get('speakerVerification', {}).get('backend', 'campplus')
        if backend not in ('campplus', 'eres2netv2'):
            raise ValueError('unknown speaker verification backend')
        template = self.template(backend)
        if self.runtime_dir is None:
            # Preserve standalone installations and their local trial management.
            return template.parent / 'capture-trial'
        # A trial is consent for this instance and this particular template only.
        identity = hashlib.sha256(str(template).encode('utf-8')).hexdigest()[:24]
        return self.state_dir / 'capture-trial' / f'{backend}-{identity}'
