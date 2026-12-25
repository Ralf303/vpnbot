"""Run with python -B tests/transit-recovery.test.py, including on Windows."""
import importlib.util
import json
from pathlib import Path
import subprocess as sp
import tempfile
import unittest
from unittest.mock import patch

DEPLOY = Path(__file__).resolve().parents[1] / "deploy"
SCRIPT = DEPLOY / "transit" / "recover.py"
spec = importlib.util.spec_from_file_location("recovery", SCRIPT)
recovery = importlib.util.module_from_spec(spec)
spec.loader.exec_module(recovery)


class TransitTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.good = self.root / "game.port"
        self.pending = self.root / "game.json"
        self.ports = [51043, 51047, 51763]
        self.dev = "wg-game-de"
        self.current = self.ports[0]
        self.rx = 1
        self.ops = []
        self.now = 300.0
        self.answers = False
        for mock in [
            patch.object(recovery, "received", lambda dev: self.rx),
            patch.object(recovery, "probe", lambda dev, target: self.answers),
            patch.object(recovery, "listen_port", lambda dev: self.current),
            patch.object(recovery, "wg", self.set_port),
            patch.object(recovery.time, "monotonic", lambda: self.now),
        ]:
            mock.start()
            self.addCleanup(mock.stop)

    def set_port(self, *args):
        self.assertEqual(args[:3], ("set", self.dev, "listen-port"))
        self.current = int(args[3])
        self.assertIn(self.current, self.ports)
        self.ops.append(self.current)

    def run_checks(self, count=1):
        for _ in range(count):
            recovery.monitor(self.dev, "10.243.86.2", self.ports, self.current, self.good, self.pending)

    def test_quiet_link_and_recovery(self):
        self.answers = True
        self.run_checks()
        self.answers = False
        self.run_checks(2)
        self.assertEqual(self.ops, [])
        self.run_checks()
        self.assertEqual(self.ops, [51047])
        self.assertEqual(json.loads(self.good.read_text()), 51043)
        self.answers = True
        self.run_checks()
        self.assertEqual(json.loads(self.good.read_text()), 51047)
        self.assertFalse(self.pending.exists())

    def test_rx_growth_resets_failures_even_without_echo(self):
        for _ in range(5):
            self.rx += 5
            self.run_checks()
        self.assertFalse(self.ops)
        self.assertFalse(self.good.exists())

    def test_pause_between_rounds_does_not_delay_detection_of_replies(self):
        self.run_checks(10)
        self.assertEqual(self.ops, [51047, 51763, 51043])
        self.now += recovery.ROUND_PAUSE - 1
        self.run_checks(3)
        self.assertEqual(len(self.ops), 3)
        self.answers = True
        self.run_checks()
        self.assertFalse(self.pending.exists())
        self.assertEqual(json.loads(self.good.read_text()), 51043)

    def test_probe_tool_error_is_not_an_outage(self):
        with patch.object(recovery, "probe", side_effect=sp.TimeoutExpired("ping", 4)):
            with self.assertRaises(sp.TimeoutExpired):
                self.run_checks()
        self.assertFalse(self.pending.exists())
        self.assertFalse(self.ops)

    def test_invalid_or_overlapping_config_is_rejected(self):
        path = self.root / "config"
        links = recovery.load_links(SCRIPT.with_name("links.json"))
        for key, bad in [("ports", [51143, 51043]), ("ports", [51043, 51822]),
                         ("interface", "wg-game-v2"), ("target", "1.1.1.1")]:
            path.write_text(json.dumps({"tunnels": [{**links[0], key: bad}, links[1]]}))
            with self.assertRaises(ValueError):
                recovery.load_links(path)

    def test_reserved_ports(self):
        links = recovery.load_links(SCRIPT.with_name("links.json"))
        settings = (DEPLOY / "shared-game/90-vpnbot-memory.conf").read_text()
        reserved = set()
        for item in settings.split("net.ipv4.ip_local_reserved_ports = ")[1].strip().split(","):
            ports = list(map(int, item.split("-")))
            reserved.update(range(ports[0], ports[-1]+1))
        self.assertTrue(all(set(t["ports"]) <= reserved for t in links))
        self.assertIn("ListenPort = " + str(links[0]["ports"][0]),
                      (DEPLOY / "shared-game/game-transit.conf").read_text())


if __name__ == "__main__":
    unittest.main()
