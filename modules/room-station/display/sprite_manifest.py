"""PNG-only avatar manifests shared with the desktop client."""

import json
import re
import struct
from pathlib import Path

from avatar_moods import MOOD_HINTS

FACES = {"idle", "talk", "blink", "talkBlink"}
POSES = {"listening", "thinking", "retry"}
RESERVED = re.compile(r"^(?:con|prn|aux|nul|com[1-9]|lpt[1-9]) *\.", re.I)


def _names(manifest):
    if (not isinstance(manifest, dict) or type(manifest.get("version")) is not int or
            manifest["version"] != 1 or "idle" not in manifest or
            not manifest.keys() <= FACES | POSES | {"version", "moods"}):
        raise ValueError("PNG avatar requires version 1, idle and supported frame names")
    for key in (FACES | POSES) & manifest.keys():
        yield manifest[key]
    moods = manifest.get("moods", {})
    if not isinstance(moods, dict) or not moods.keys() <= MOOD_HINTS.keys():
        raise ValueError("Unsupported PNG avatar moods")
    for group in moods.values():
        if not isinstance(group, dict) or not group.keys() <= FACES:
            raise ValueError("Unsupported PNG avatar face")
        yield from group.values()


def read_sprite(path: Path):
    if (not path.name.lower().endswith(".sprite.json") or path.is_symlink() or
            not path.is_file() or path.stat().st_size > 65536):
        raise ValueError("Expected a local *.sprite.json up to 64 KiB")
    manifest = json.loads(path.read_text(encoding="utf-8-sig"))
    assets = {}
    seen = set()
    dimensions = None
    for name in _names(manifest):
        if (not isinstance(name, str) or not name.lower().endswith(".png") or
                name.startswith(".") or name != name.strip() or len(name.encode("utf-16-le")) > 256 or
                len(name.encode("utf-8")) > 255 or
                re.search(r'[\x00-\x1f\x7f\\/:*?"<>|#%]', name) or RESERVED.match(name)):
            raise ValueError("Expected a PNG filename in the avatar directory")
        url = "/model/" + name
        if url in assets:
            continue
        if name.lower() in seen:
            raise ValueError("PNG frame names cannot differ only by case")
        seen.add(name.lower())
        png = path.with_name(name)
        if png.is_symlink() or not png.is_file() or not 33 <= png.stat().st_size <= 16 * 1024 * 1024:
            raise ValueError("Expected a local PNG up to 16 MiB")
        with png.open("rb") as stream:
            header = stream.read(24)
        if header[:16] != b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR":
            raise ValueError("Expected PNG image data")
        width, height = struct.unpack(">II", header[16:])
        dimensions = dimensions or (width, height)
        if (dimensions != (width, height) or not 0 < width <= 4096 or not 0 < height <= 4096 or
                width * height * (len(assets) + 1) > 64_000_000):
            raise ValueError("PNG frames need the same canvas, up to 4096 per side and 64 MP in total")
        assets[url] = png
    return manifest, assets
