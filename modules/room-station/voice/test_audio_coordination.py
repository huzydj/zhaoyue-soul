"""Real loopback HTTP bridge and Unix socket, simulated desktop and wake reader."""
import http.client
import json
import os
from pathlib import Path
import subprocess
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import desktop_ptt

DESKTOP = Path(__file__).resolve().parents[2] / 'desktop-companion'
BRIDGE = """
import { Bridge, serverFor } from './bridge.mjs';
import { RoomPtt } from './ptt.mjs';
import { Companion } from './companion/service.mjs';
const bridge = new Bridge(':memory:', () => 'owner', () => {}, {});
const companion = new Companion({
  roomPtt: new RoomPtt(process.argv[1]), context: () => ({seed:'test'}), infer: () => ''
});
const server = serverFor(bridge, 'desktop', null, companion, 'room');
server.listen(0, '127.0.0.1', () => console.log(server.address().port));
process.stdin.resume();
process.stdin.once('end', async () => {
  await companion.close();
  server.closeAllConnections();
  server.close();
  bridge.close();
});
"""


class AudioCoordinationTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        with patch.object(desktop_ptt.SETTINGS, 'runtime_dir', Path(tmp.name)):
            room = desktop_ptt.start(SimpleNamespace())
        self.addCleanup(room.server_close)
        self.addCleanup(room.shutdown)
        self.now = 10
        self.reader = object()
        self.gate = room.gate
        self.gate.clock = lambda: self.now
        self.gate.idle(self.reader)
        child = subprocess.Popen(
            ['node', '--input-type=module', '-e', BRIDGE, room.server_address],
            cwd=DESKTOP, env={'PATH': os.environ['PATH'], 'DSH_HOME': tmp.name, 'HOME': tmp.name},
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)

        def close():
            child.stdin.close()
            try:
                child.wait(timeout=4)
            finally:
                if child.poll() is None:
                    child.kill()
                    child.wait()
                child.stdout.close()

        self.addCleanup(close)
        self.port = int(child.stdout.readline())

    def post(self, path, data, expected=200):
        client = http.client.HTTPConnection('127.0.0.1', self.port, timeout=3)
        try:
            client.request('POST', '/v1/' + path, json.dumps(data),
                           {'Authorization':'Bearer desktop', 'Content-Type':'application/json'})
            response = client.getresponse()
            body = json.loads(response.read())
            self.assertEqual(response.status, expected, body)
            return body
        finally:
            client.close()

    def audio(self, op, key, expected=200):
        result = self.post('voice/audio/'+op, {'id':key*32}, expected)
        if expected == 200:
            self.assertTrue(result['coordinated'])

    def muted(self):
        return self.gate.step(self.reader, 1280)[1]

    def test_mic_wake_and_physical_playback_have_one_owner(self):
        self.audio('capture', '1')  # no sharing session
        self.assertTrue(self.muted())
        self.audio('stop', '1')
        self.muted()                # discard the partial recording block
        self.assertFalse(self.muted())
        session = self.post('companion/start', {'minutes':15})['id']
        self.assertFalse(self.muted())
        self.assertTrue(self.gate.claim_wake(self.gate.epoch))
        self.audio('capture', '2', 409)
        self.audio('play', '3', 409)
        self.gate.idle(self.reader)

        self.audio('play', '4')
        self.assertTrue(self.muted())
        self.post('companion/'+session+'/stop', {'remember':False})
        self.now += 2
        self.audio('ping', '4')    # actual speaker queue has not drained yet
        self.now += 2
        self.assertTrue(self.muted())
        self.audio('stop', '4')
        self.assertTrue(self.muted())
        self.now += .5
        self.muted()
        self.assertFalse(self.muted())
        self.audio('play', '5')
        self.audio('cancel', '4')  # late completion from old playback
        self.audio('ping', '5')
        self.audio('cancel', '5')
        self.assertTrue(self.muted())

        self.audio('play', '6')
        self.now += 3              # Windows disconnected, missing stop
        self.assertTrue(self.muted())
        self.audio('ping', '6', 409)
        self.now += .5
        self.muted()
        self.assertFalse(self.muted())
        self.assertTrue(self.gate.claim_wake(self.gate.epoch))
