"""Read the room's configured spoken names without loading any audio models."""
import os
import unicodedata
from room_settings import SETTINGS

KEYWORDS = SETTINGS.keywords(os.environ)
WAKE_NAMES = tuple(
    line.rsplit('@', 1)[1].strip()
    for line in KEYWORDS.read_text(encoding='utf-8').splitlines()
    if '@' in line and not line.lstrip().startswith('#')
)


def spoken_key(text):
    return ''.join(char for char in text
                   if not char.isspace() and not unicodedata.category(char).startswith('P')).replace('玥', '月')


WAKE_KEYS = frozenset(map(spoken_key, WAKE_NAMES))


def wake_names_text(names=None):
    """Format the configured wake names for user-facing prompts."""
    names = WAKE_NAMES if names is None else names
    return '、'.join(f'「{name}」' for name in names)
