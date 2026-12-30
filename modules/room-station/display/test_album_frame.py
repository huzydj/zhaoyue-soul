"""Exercise the HDMI consumer with in-memory HTTP requests and temporary exports."""

import json
import os
import tempfile
import unittest
from http.client import HTTPMessage, HTTPResponse
from http.server import BaseHTTPRequestHandler
from io import BytesIO
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from album_frame import FRAME_HEADER, serve_album_frame

HOST = "127.0.0.1:12525"
ORIGIN = "http://" + HOST
A, B = ("a" * 64 + ".jpg", "b" * 64 + ".jpg")
# A solid 8 x 8 square from the same metadata-free JPEG encoder as the exporter.
JPEG = bytes.fromhex(
    "ffd8ffdb0043000403030303020403030304040405060a06060505060c0809070a0e0c0f0e0e0c0d0d0f1116130f10"
    "15110d0d131a131517181919190f121b1d1b181d16181918ffdb0043010404040605060b06060b18100d1018181818"
    "18181818181818181818181818181818181818181818181818181818181818181818181818181818181818181818"
    "ffc00011080008000803012200021101031101ffc4001500010100000000000000000000000000000008ffc4001410"
    "0100000000000000000000000000000000ffc4001501010100000000000000000000000000000406ffc40014110100"
    "000000000000000000000000000000ffda000c03010002110311003f00aa00157cffd9")
OTHER = JPEG.replace(b"\x04\x03\x03", b"\x03\x03\x03", 1)


def private(path, data):
    path.write_bytes(data)
    path.chmod(0o600)
    return path


@unittest.skipUnless(os.open in os.supports_dir_fd and hasattr(os, "O_NOFOLLOW"), "Linux display")
class AlbumFrameTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.state = Path(temp.name).resolve()
        self.directory = self.state / "fish-soul" / "album-frame"
        self.directory.mkdir(parents=True, mode=0o700)
        self.index = self.directory / "index.json"
        self.photo = private(self.directory / A, JPEG)
        private(self.directory / B, OTHER)
        self.publish()

    def publish(self, **changes):
        data = {"version": 1, "enabled": True, "images": [A, B], "intervalSeconds": 10, **changes}
        private(self.directory / "new", json.dumps(data).encode()).replace(self.index)
        os.utime(self.index, (1000, 1000))

    def get(self, path="/album-frame", *, headers=None, previous="current", elapsed=0,
            addr="127.0.0.1", status=200):
        request = BaseHTTPRequestHandler.__new__(BaseHTTPRequestHandler)
        request.request_version = "HTTP/1.1"
        request.server = SimpleNamespace(server_port=12525)
        request.client_address = (addr, 32333)
        request.path = path
        request.headers = HTTPMessage()
        values = {"Host": HOST, "Sec-Fetch-Site": "same-origin", FRAME_HEADER: previous, **(headers or {})}
        for name, value in values.items():
            for item in value if isinstance(value, list) else [value]:
                request.headers[name] = item
        request.wfile = BytesIO()
        with patch("album_frame.time.time", return_value=1000 + elapsed):
            serve_album_frame(request, self.state)
        wire = request.wfile.getvalue()
        self.assertNotIn(str(self.state).encode(), wire)
        self.assertNotIn(A.encode(), wire)
        response = HTTPResponse(SimpleNamespace(makefile=lambda _mode: BytesIO(wire)))
        response.begin()
        self.assertEqual(response.status, status)
        self.assertEqual(response.getheader("Cache-Control"), "private, no-store")
        self.assertEqual(response.getheader("Cross-Origin-Resource-Policy"), "same-origin")
        self.assertEqual(response.getheader("X-Content-Type-Options"), "nosniff")
        self.assertIsNone(response.getheader("Access-Control-Allow-Origin"))
        data, key = response.read(), response.getheader(FRAME_HEADER)
        if status == 200:
            self.assertEqual(response.getheader("Content-Type"), "image/jpeg")
            self.assertEqual(int(response.getheader("Content-Length")), len(data))
            self.assertRegex(key, r"^[0-9a-f]{64}$")
        else:
            self.assertEqual(data, b"")
        return data, key

    def hidden(self, **args):
        self.assertEqual(self.get(status=204, **args), (b"", None))

    def test_rotation_and_revocation(self):
        data, key = self.get(headers={"Referer": ORIGIN + "/?kiosk", "Origin": ORIGIN})
        self.assertEqual(data, JPEG)
        self.assertEqual(self.get(elapsed=9, previous=key, status=204), (b"", key))
        data, second = self.get(elapsed=10, previous=key)
        self.assertNotEqual(key, second)
        self.assertEqual(data, OTHER)
        self.assertEqual(self.get(elapsed=20, previous=second), (JPEG, key))
        self.publish(images=[B])
        self.assertEqual(self.get(previous=key), (OTHER, second))
        self.publish(enabled=False)
        self.hidden(previous=second)
        self.index.unlink()
        self.hidden()

    def test_origin_host_and_path(self):
        self.get(headers={"Sec-Fetch-Site": [], "Referer": ORIGIN + "/"})
        self.get(headers={"Sec-Fetch-Site": [], "Origin": ORIGIN})
        for headers in ({"Host": "localhost:12525"}, {"Host": [HOST, "another"]},
                        {"Sec-Fetch-Site": "same-site"}, {"Sec-Fetch-Site": "none"},
                        {"Sec-Fetch-Site": []}, {"Referer": ORIGIN + ".invalid/"},
                        {"Origin": "null"}, {"Origin": [ORIGIN, "null"]},
                        {FRAME_HEADER: []}, {FRAME_HEADER: ["current", "current"]},
                        {FRAME_HEADER: "../private"}, {FRAME_HEADER: B}):
            with self.subTest(headers=headers):
                self.get(headers=headers, status=403)
        self.get(addr="192.0.2.1", status=403)
        for path in ("/album-frame/index.json", "/album-frame/" + B, "/album-frame?photo=" + B,
                     "/album-frame/../", "/album-frame%2fother"):
            self.get(path=path, status=404)

    def test_broken_or_unsafe_manifest(self):
        for changes in ({"images": []}, {"images": ["../" + A]}, {"images": [A, B, B]},
                        {"images": [A, 1]}, {"images": [A, ".hidden"]},
                        {"images": [f"{n:064x}.jpg" for n in range(101)]},
                        {"version": True}, {"enabled": 1}, {"intervalSeconds": 9},
                        {"intervalSeconds": 3601}, {"intervalSeconds": 12.5}):
            with self.subTest(changes=changes):
                self.publish(**changes)
                self.hidden()
        for raw in (b"{}", b"[", b"null", b"[]", b" " * 17000, b"[" * 3000):
            private(self.index, raw)
            self.hidden()

    def test_missing_or_damaged_slide(self):
        self.photo.unlink()
        self.hidden()
        for raw in (b"", b"<html>", JPEG[:-2], JPEG.replace(b"\x00\x08\x00\x08", b"\x00\x08\x08\x00"),
                    b"\xff\xd8\xff\xe1" + JPEG[4:]):
            private(self.photo, raw)
            self.hidden()
        with self.photo.open("ab") as file:
            file.truncate(8 * 1024 * 1024 + 1)
        self.hidden()

    def test_private_files_no_links(self):
        for target in (self.index, self.photo):
            target.chmod(0o644)
            self.hidden()
            target.chmod(0o600)
            other = self.state / "other"
            target.rename(other)
            target.symlink_to(other)
            self.hidden()
            target.unlink()
            target.hardlink_to(other)
            self.hidden()
            other.unlink()
            self.get()
        self.directory.chmod(0o755)
        self.hidden()
        self.directory.chmod(0o700)
        elsewhere = self.state / "other"
        self.directory.rename(elsewhere)
        self.directory.symlink_to(elsewhere, target_is_directory=True)
        self.hidden()

    def test_directory_and_fifo_instead_of_jpeg_do_not_leak_descriptors_or_block(self):
        self.photo.unlink()
        self.photo.mkdir(mode=0o700)
        descriptors = Path("/proc/self/fd")
        count = len(list(descriptors.iterdir())) if descriptors.is_dir() else None
        for _ in range(3):
            self.hidden()
        self.photo.rmdir()
        os.mkfifo(self.photo, 0o600)
        self.hidden()
        if count is not None:
            self.assertEqual(len(list(descriptors.iterdir())), count)

    def test_disabled_during_read_never_returns_previous_photo(self):
        def revoke(_data):
            self.publish(enabled=False)
            return True

        with patch("album_frame._valid_jpeg", side_effect=revoke):
            self.hidden()


if __name__ == "__main__":
    unittest.main()
