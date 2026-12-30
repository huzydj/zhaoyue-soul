"""Settings used when running the voice scripts directly."""
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from room_config import ROOT, RoomConfig

SETTINGS = RoomConfig(os.environ)
VOICE = SETTINGS.voice
VERIFICATION = VOICE.get('speakerVerification', {})
BRAIN = VOICE.get('brain2b', {})


def device_name(value):
    if not isinstance(value, str) or not value.strip() or '\0' in value:
        raise ValueError('Expected a nonempty ALSA device name')
    return value


def playback_levels(voice):
    levels = (voice.get('arrayPlaybackGain', .12), voice.get('playbackGain', .20), voice.get('duckRatio', .25))
    if any(type(level) not in (int, float) or not 0 <= level <= 1 for level in levels):
        raise ValueError('arrayPlaybackGain, playbackGain and duckRatio must be numbers in 0..1')
    return levels


CAPTURE_DEVICE = device_name(VOICE.get('captureDevice', 'default'))
SPEAKER = device_name(VOICE.get('playbackDevice', 'default'))
ROOM_ARRAY = device_name(VOICE.get('arrayDevice', 'plughw:CARD=Array,DEV=0'))
MODELS = SETTINGS.path(VOICE.get('modelsDir'), ROOT / 'voice/wake-models')
TEMPLATE = SETTINGS.template('campplus')
V2_TEMPLATE = SETTINGS.template('eres2netv2')


def enabled(env_name, configured):
    return os.environ.get(env_name, '1' if configured is True else '0') == '1'


def capture_device():
    return device_name(os.environ.get('ROOM_MIC', CAPTURE_DEVICE))


def playback_device():
    return device_name(os.environ.get('ROOM_SPEAKER', SPEAKER))
