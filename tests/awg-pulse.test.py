"""Local, network-free tests. Run with python -B tests/awg-pulse.test.py."""
import base64
import hashlib
import hmac
import importlib.util
import json
import os
from pathlib import Path
import socket
import stat
import subprocess
import tempfile
import unittest
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[1] / "deploy" / "awg-pilot"
SPEC = importlib.util.spec_from_file_location("pulse", ROOT / "pulse.py")
pulse = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(pulse)

NOW = 1_800_000_000
PUBLIC = bytes(range(32))
PEER = hashlib.sha256(PUBLIC).digest()
KEY = b"\x00" + b"k" * 30 + b"\n"
STATUS = b"one verified client\nlisten_port=443\nallowed_ip=10.247.26.2/32\n"


class PulseTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        for item in (
            patch.object(pulse, "CONF", root),
            patch.object(pulse, "PUBLIC", root / "client.pub"),
            patch.object(pulse, "STATE", root / "state" / "activity.json"),
            patch.object(pulse.time, "time", return_value=NOW),
            patch.object(socket, "SO_BINDTODEVICE", 25, create=True),
        ):
            item.start()
            self.addCleanup(item.stop)
        pulse.STATE.parent.mkdir()
        pulse.PUBLIC.write_bytes(base64.b64encode(PUBLIC) + b"\n")
        (root / "pulse.key").write_bytes(KEY)
        (root / "client.sha256").write_text(PEER.hex() + "\n")
        sockets = patch.object(socket, "socket")
        self.factory = sockets.start()
        self.addCleanup(sockets.stop)
        self.sock = self.factory.return_value.__enter__.return_value
        command = patch.object(pulse.subprocess, "run")
        self.run = command.start()
        self.addCleanup(command.stop)
        self.run.return_value.stdout = STATUS + b"last_handshake_time_sec=1799999998\ntx_bytes=12345\n"

    def test_sender_status_and_private_bind(self):
        pulse.send_once(*pulse.credentials())
        self.assertEqual(self.run.call_args.args[0],
                         ["/usr/bin/python3", "-I", "/opt/awg-pilot/control.py", "status"])
        self.assertTrue(self.run.call_args.kwargs["check"])
        self.sock.setsockopt.assert_called_once_with(socket.SOL_SOCKET, socket.SO_BINDTODEVICE, b"wg-exit\0")
        self.sock.bind.assert_called_once_with(("10.243.87.2", 0))
        data, target = self.sock.sendto.call_args.args
        self.assertEqual(target, ("10.243.87.1", 49672))
        self.assertEqual(data, pulse.packet(KEY, PEER, NOW, NOW - 2))
        self.assertEqual(len(data), 84)
        self.assertNotIn(PUBLIC, data)
        self.assertNotIn(b"tx_bytes", data)

    def test_no_packet_for_invalid_status_key_or_interface(self):
        for body in (b"", STATUS, STATUS + b"last_handshake_time_sec=-1",
                     STATUS + b"last_handshake_time_sec=1800000001",
                     STATUS + b"last_handshake_time_sec=0\n" * 2):
            self.run.return_value.stdout = body
            with self.assertRaises(ValueError):
                pulse.send_once(KEY, PEER)
        self.run.side_effect = subprocess.TimeoutExpired("status", 8)
        with self.assertRaises(subprocess.TimeoutExpired):
            pulse.send_once(KEY, PEER)
        self.run.side_effect = None
        self.run.return_value.stdout = STATUS + b"last_handshake_time_sec=0"
        self.sock.setsockopt.side_effect = OSError("no device")
        with self.assertRaises(OSError):
            pulse.send_once(KEY, PEER)
        pulse.PUBLIC.write_bytes(base64.b64encode(bytes(32)))
        with self.assertRaises(ValueError):
            pulse.send_once(KEY, PEER)
        (pulse.CONF / "pulse.key").write_bytes(KEY[:-1])
        with self.assertRaises(ValueError):
            pulse.credentials()
        self.sock.sendto.assert_not_called()

    def test_reject_bad_frames(self):
        good = pulse.packet(KEY, PEER, NOW, 0)
        def altered(magic, handshake):
            body = pulse.FRAME.pack(magic, PEER, NOW, handshake)
            return body + hmac.digest(KEY, body, "sha256")
        for data in (b"", good[:-1], good + b"x", good[:-1] + bytes([good[-1] ^ 1]),
                     pulse.packet(b"m" * 32, PEER, NOW, 0),
                     pulse.packet(KEY, bytes(32), NOW, 0),
                     pulse.packet(KEY, PEER, NOW - 91, 0),
                     pulse.packet(KEY, PEER, NOW + 6, 0),
                     altered(b"AWG2", 0), altered(b"AWG1", NOW + 1)):
            self.assertIsNone(pulse.verify(data, pulse.SOURCE, KEY, PEER, NOW, 0))
        self.assertIsNone(pulse.verify(good, "127.0.0.1", KEY, PEER, NOW, 0))
        self.assertIsNone(pulse.verify(good, pulse.SOURCE, KEY, PEER, NOW, NOW))
        self.assertEqual(pulse.verify(good, pulse.SOURCE, KEY, PEER, NOW, 0),
                         {"peer": PEER.hex(), "observedAt": NOW, "handshakeAt": 0})

    def test_receive_and_ignore_delayed_packets_even_after_restart(self):
        addr = ("10.243.87.2", 13337)
        good = pulse.packet(KEY, PEER, NOW, NOW - 10)
        past = pulse.packet(KEY, PEER, NOW - 1, 0)
        self.sock.recvfrom.side_effect = [(good, addr), (past, addr), socket.timeout()]
        with self.assertRaises(socket.timeout):
            pulse.receive(KEY, PEER)
        self.sock.setsockopt.assert_called_once_with(socket.SOL_SOCKET, socket.SO_BINDTODEVICE, b"wg-msk-out\0")
        self.sock.bind.assert_called_once_with(("10.243.87.1", 49672))
        self.sock.recvfrom.assert_called_with(85)
        self.assertEqual(list(pulse.STATE.parent.iterdir()), [pulse.STATE])
        self.assertEqual(json.loads(pulse.STATE.read_bytes()),
                         {"peer": PEER.hex(), "observedAt": NOW, "handshakeAt": NOW - 10})
        if os.name == "posix":
            self.assertEqual(stat.S_IMODE(pulse.STATE.stat().st_mode), 0o644)
        self.sock.recvfrom.side_effect = [(past, addr), (good, addr), socket.timeout()]
        with patch.object(pulse, "publish") as put, self.assertRaises(socket.timeout):
            pulse.receive(KEY, PEER)
        put.assert_not_called()

    def test_failed_replace_preserves_previous_reading(self):
        pulse.STATE.write_bytes(b"previous")
        with patch.object(os, "replace", side_effect=OSError()), self.assertRaises(OSError):
            pulse.publish({"peer": PEER.hex(), "observedAt": NOW, "handshakeAt": 0})
        self.assertEqual(pulse.STATE.read_bytes(), b"previous")
        self.assertEqual(list(pulse.STATE.parent.iterdir()), [pulse.STATE])


if __name__ == "__main__":
    unittest.main()
