"""Mirror room dialogue and playback level to the optional HDMI renderer."""

import http.client
import json
import os
import threading
import time
from collections import deque
from pathlib import Path
from urllib.parse import urlsplit
from room_settings import SETTINGS


IDLE = {"phase": "idle", "speaker": None, "text": ""}
RENEW_SECONDS = 4
MOUTH_INTERVAL = 1 / 25


class RoomAvatar:
    def __init__(self):
        runtime = os.environ.get("XDG_RUNTIME_DIR") or f"/run/user/{os.getuid()}"
        self.url_file = (SETTINGS.runtime_dir or Path(runtime) / "zhaoyue-lite") / "url"
        self.changed = threading.Condition()
        self.dialogue = IDLE
        # Keep consecutive role/phase changes ordered; mouth levels can coalesce.
        self.updates = deque([IDLE], maxlen=8)
        self.mouth = None
        self.closed = False
        self.connection = None
        self.used_at = 0.
        self.worker = threading.Thread(target=self._run, name="room-avatar", daemon=True)
        self.worker.start()

    def _update(self, dialogue):
        if self.dialogue != dialogue:
            self.dialogue = dialogue
            if (self.updates and self.updates[-1]["phase"] == dialogue["phase"]
                    and self.updates[-1]["speaker"] == dialogue["speaker"]):
                self.updates.pop()
            self.updates.append(dialogue)
        self.changed.notify()

    def set_state(self, state):
        with self.changed:
            self._update({"phase": state, "speaker": None, "text": ""})

    def set_caption(self, speaker, text, mood=None):
        text = text[:500]
        subtitle = {"phase": "thinking", "speaker": speaker if text.strip() else None, "text": text}
        if mood and subtitle["speaker"] == "assistant":
            subtitle["mood"] = mood
        with self.changed:
            if self.mouth is not None and speaker == "assistant":
                subtitle["phase"] = "speaking"
            self._update(subtitle)

    def speaking(self, active):
        with self.changed:
            self.mouth = 0.0 if active else None
            caption = self.dialogue if self.dialogue["speaker"] == "assistant" else IDLE
            self._update({**caption, "phase": "speaking"} if active else IDLE)

    def set_mouth(self, level):
        with self.changed:
            if self.mouth is not None:
                self.mouth = round(max(0.0, min(1.0, level)), 2)
                self.changed.notify()

    def close(self):
        with self.changed:
            if self.closed:
                return
            self.mouth, self.closed = None, True
            self.updates.clear()
            self._update(IDLE)
        self.worker.join(timeout=2)

    def _disconnect(self):
        if self.connection is not None:
            self.connection.close()
            self.connection = None

    def _post(self, port, action, value):
        # Connect only to the local renderer, even if a stale URL file is present.
        if self.connection is None or self.connection.port != port or time.monotonic() - self.used_at > 5:
            self._disconnect()
            self.connection = http.client.HTTPConnection("127.0.0.1", port, timeout=0.25)
        self.connection.request("POST", "/command", json.dumps({"action": action, "value": value}),
                                {"Content-Type": "application/json", "Connection": "keep-alive"})
        with self.connection.getresponse() as response:
            if len(response.read(1025)) > 1024:
                return False
            self.used_at = time.monotonic()
            return response.status == 202

    def _run(self):
        try:
            self._forward()
        finally:
            self._disconnect()

    def _forward(self):
        last_mouth = None
        mouth_at = 0.
        previous_port = None
        renew_at = time.monotonic() + RENEW_SECONDS
        while True:
            with self.changed:
                while not self.closed and not self.updates:
                    deadline = renew_at
                    if self.mouth != last_mouth:
                        deadline = min(deadline, 0 if self.mouth is None else mouth_at)
                    wait = deadline - time.monotonic()
                    if wait <= 0:
                        break
                    self.changed.wait(wait)
                updates = list(self.updates)
                self.updates.clear()
                dialogue, mouth = self.dialogue, self.mouth
                closing = self.closed
            try:
                url = urlsplit(self.url_file.read_text(encoding="ascii").strip())
                if url.scheme != "http" or url.hostname != "127.0.0.1" or not url.port:
                    raise ValueError("invalid renderer address")
                connected = previous_port != url.port
                previous_port = url.port
                renew = time.monotonic() >= renew_at
                if not updates and (connected or (renew and dialogue["phase"] != "idle")):
                    updates.append(dialogue)
                for update in updates:
                    if not self._post(url.port, "dialogue", update):
                        raise OSError("renderer unavailable")
                due = mouth is None or time.monotonic() >= mouth_at
                if connected or (due and (mouth != last_mouth or (renew and mouth is not None))):
                    if not self._post(url.port, "mouth", mouth):
                        raise OSError("renderer unavailable")
                    last_mouth = mouth
                    mouth_at = time.monotonic() + MOUTH_INTERVAL if mouth is not None else 0.
                if renew or updates:
                    renew_at = time.monotonic() + RENEW_SECONDS
            except (OSError, ValueError, http.client.HTTPException):
                self._disconnect()
                previous_port = None
                with self.changed:
                    if not self.closed:
                        self.changed.wait_for(lambda: self.closed, timeout=1)
                    # A disconnected renderer should receive only the live snapshot.
                    self.updates.clear()
                    self.updates.append(self.dialogue)
            if closing:
                return
