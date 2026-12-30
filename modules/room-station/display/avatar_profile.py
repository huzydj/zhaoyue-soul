"""Load only the model's presentation controls, never the full instance JSON."""

import json
import math
import re

from avatar_moods import MOOD_HINTS

_FIELDS = {"version", "moods", "phases", "accents", "tail", "mouthMax", "speechNod", "idleBreath", "maskSize", "desktop"}
_PHASES = {"idle", "listening", "retry", "thinking", "speaking"}


def _parameter(name):
    return isinstance(name, str) and re.fullmatch(r"[A-Za-z][A-Za-z0-9_.-]{0,95}", name)


def _number(value):
    return type(value) in (int, float) and math.isfinite(value)


def load_profile(settings):
    path = settings.path(settings.display.get("avatarProfile"))
    if not path:
        return None
    data = json.loads(path.read_text(encoding="utf-8-sig"))
    if (not isinstance(data, dict) or type(data.get("version")) is not int or data["version"] != 1
            or not data.keys() <= _FIELDS):
        raise ValueError("Expected an avatarProfile v1 file with presentation controls only")
    # One profile can accompany the model on both displays. Do not publish
    # the optional desktop crop or change the room framing.
    crop = data.pop("desktop", {})
    limits = {"zoom": (.65, 4), "x": (-.5, .5), "y": (-1, 1)}
    if not isinstance(crop, dict) or any(
            key not in limits or not _number(value) or not limits[key][0] <= value <= limits[key][1]
            for key, value in crop.items()):
        raise ValueError("Invalid avatarProfile.desktop crop")
    for section, names in (("moods", MOOD_HINTS.keys()), ("phases", _PHASES)):
        poses = data.get(section, {})
        if not isinstance(poses, dict) or not poses.keys() <= names:
            raise ValueError(f"Invalid avatarProfile.{section}")
        for name, offsets in poses.items():
            if not isinstance(offsets, dict) or not all(_parameter(key) and _number(value)
                                                       for key, value in offsets.items()):
                raise ValueError(f"Invalid avatarProfile.{section}.{name} parameter offsets")
            poses[name] = {key: value for key, value in offsets.items() if abs(value) <= 10}
    accents = data.get("accents", {})
    cues = set(MOOD_HINTS) | {"listening", "retry", "thinking"}
    if not isinstance(accents, dict) or not accents.keys() <= cues:
        raise ValueError("Invalid avatarProfile.accents")
    for name, clip in accents.items():
        if (not isinstance(clip, dict) or clip.keys() != {"duration", "tracks"}
                or not _number(clip["duration"]) or not 0 < clip["duration"] <= 5):
            raise ValueError(f"Invalid avatarProfile.accents.{name} clip")
        tracks = clip["tracks"]
        if (not isinstance(tracks, dict) or not 1 <= len(tracks) <= 16
                or not all(_parameter(key) and isinstance(track, list) and 2 <= len(track) <= 151
                           and all(_number(v) and abs(v) <= 10 for v in track)
                           for key, track in tracks.items())):
            raise ValueError(f"Invalid avatarProfile.accents.{name} tracks")
    tail = data.get("tail", [])
    if not isinstance(tail, list) or not all(map(_parameter, tail)) or len(set(tail)) != len(tail):
        raise ValueError("Expected a list of distinct parameter IDs in avatarProfile.tail")
    for key, maximum in (("mouthMax", 1), ("speechNod", 2)):
        if key in data and not (_number(data[key]) and 0 <= data[key] <= maximum):
            raise ValueError(f"Expected avatarProfile.{key} between 0 and {maximum}")
    if not isinstance(data.get("idleBreath", True), bool) or data.get("maskSize", 256) not in (256, 512, 1024, 2048):
        raise ValueError("Invalid avatarProfile.idleBreath or maskSize")
    return data
