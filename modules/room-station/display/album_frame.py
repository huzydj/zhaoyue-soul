"""Read just the current, explicitly exported album slide on the local display."""

import hashlib
import json
import os
import re
import stat
import time
from contextlib import ExitStack, contextmanager
from pathlib import Path

FRAME_HEADER = "X-Album-Frame"
PHOTO = re.compile(r"[a-f0-9]{64}\.jpg")


def _same_origin(request):
    # A same-origin fetch includes this custom header. In particular, a plain
    # cross-origin image tag or top-level navigation must never show a slide.
    headers = request.headers
    host = f"127.0.0.1:{request.server.server_port}"
    origin = "http://" + host
    site = headers.get_all("Sec-Fetch-Site", [])
    origins = headers.get_all("Origin", [])
    refs = headers.get_all("Referer", [])
    keys = headers.get_all(FRAME_HEADER, [])
    return (request.client_address[0] == "127.0.0.1"
            and headers.get_all("Host") == [host]
            and site in ([], ["same-origin"])
            and origins in ([], [origin])
            and (not refs or len(refs) == 1 and refs[0].startswith(origin + "/"))
            and bool(site or origins or refs)
            and len(keys) == 1 and re.fullmatch(r"current|[a-f0-9]{64}", keys[0]) is not None)


@contextmanager
def _export_directory(state):
    # Match the Linux display's private 0700 directory and 0600 files. Do not
    # fall back to direct paths on platforms lacking descriptor-relative opens.
    if os.open not in os.supports_dir_fd or not hasattr(os, "O_NOFOLLOW"):
        raise ValueError
    state = Path(os.path.abspath(state))
    if state.resolve(strict=True) != state:
        raise ValueError
    with ExitStack() as stack:
        parent = None
        for name in (state, "fish-soul", "album-frame"):
            parent = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
            stack.callback(os.close, parent)
        info = os.fstat(parent)
        if info.st_mode & 0o077 or info.st_uid != os.geteuid():
            raise ValueError
        yield parent


@contextmanager
def _file(directory, name, limit):
    fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
    try:
        info = os.fstat(fd)
        if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_mode & 0o077
                or info.st_uid != os.geteuid() or not 0 < info.st_size <= limit):
            raise ValueError
        with os.fdopen(fd, "rb", closefd=False) as stream:
            yield stream, info
    finally:
        os.close(fd)


def _valid_jpeg(data):
    # The export writer produces small metadata-free baseline JPEGs. Check the
    # dimensions before sending the file to Chromium, which does final decoding.
    if not data.startswith(b"\xff\xd8") or not data.endswith(b"\xff\xd9"):
        return False
    offset, sized = 2, False
    while offset + 4 < len(data):
        marker = data[offset:offset + 2]
        size = int.from_bytes(data[offset + 2:offset + 4], "big")
        if size < 2 or offset + 2 + size > len(data) - 2:
            return False
        if marker == b"\xff\xc0":
            dimensions = [int.from_bytes(data[offset + n:offset + n + 2], "big") for n in (5, 7)]
            if sized or size < 11 or not all(0 < n <= 1920 for n in dimensions):
                return False
            sized = True
        elif marker == b"\xff\xda":
            return sized and size >= 8 and offset + 2 + size < len(data) - 2
        elif marker not in (b"\xff\xdb", b"\xff\xc4"):
            return False
        offset += size + 2
    return False


def _slide(state, previous):
    with _export_directory(state) as directory:
        with _file(directory, "index.json", 16384) as (stream, index):
            selection = json.loads(stream.read(index.st_size))
        if not isinstance(selection, dict):
            raise ValueError
        interval, names = selection.get("intervalSeconds"), selection.get("images")
        if (type(selection.get("version")) is not int or selection["version"] != 1
                or selection.get("enabled") is not True
                or type(interval) is not int or not 10 <= interval <= 3600
                or not isinstance(names, list) or not 1 <= len(names) <= 100
                or not all(isinstance(name, str) and PHOTO.fullmatch(name) for name in names)
                or len(set(names)) != len(names)):
            raise ValueError
        # The client cannot choose a path or a slide. A new selection restarts
        # at the most recently starred photo. Restarting the kiosk preserves its place.
        name = names[int(max(0, time.time() - index.st_mtime) // interval) % len(names)]
        with _file(directory, name, 8 * 1024 * 1024) as (stream, info):
            key = hashlib.sha256(f"{name}:{info.st_ino}:{info.st_ctime_ns}".encode()).hexdigest()
            data = b""
            if previous != key:
                data = stream.read(info.st_size)
                if len(data) != info.st_size or not _valid_jpeg(data):
                    raise ValueError
        # Selection is atomically replaced on opt-out and on every edit.
        if not os.path.samestat(index, os.stat("index.json", dir_fd=directory, follow_symlinks=False)):
            raise ValueError
        return key, data


def serve_album_frame(request, state_dir):
    """200 = new JPEG, 204 with same key = unchanged, bare 204 = hide."""
    key, data = None, b""
    if not _same_origin(request):
        status = 403
    elif request.path != "/album-frame":
        status = 404
    else:
        try:
            key, data = _slide(state_dir, request.headers[FRAME_HEADER])
        except (OSError, ValueError, RuntimeError):
            pass  # Missing, disabled, withdrawn or damaged slides all fail closed.
        status = 200 if data else 204
    # Avoid a log entry for each periodic, local availability check.
    request.send_response_only(status)
    request.send_header("Cache-Control", "private, no-store")
    request.send_header("Cross-Origin-Resource-Policy", "same-origin")
    request.send_header("X-Content-Type-Options", "nosniff")
    if key:
        request.send_header(FRAME_HEADER, key)
    if data:
        request.send_header("Content-Type", "image/jpeg")
    if status != 204:
        request.send_header("Content-Length", str(len(data)))
    request.end_headers()
    if data:
        request.wfile.write(data)
