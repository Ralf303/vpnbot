import base64
import importlib.util
import pathlib
import time
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("leases", pathlib.Path(__file__).resolve().parents[1] / "deploy/shared-game/leases.py")
leases = importlib.util.module_from_spec(spec)
spec.loader.exec_module(leases)


def key(i):
    return base64.b64encode(bytes([i]) * 32).decode()


class LeaseTest(unittest.TestCase):
    def test_roundtrip(self):
        for p in ({}, {3: key(1), 4: key(2)}, {i: key(i) for i in range(3, 255)}):
            stamp, peers = leases.unpack(leases.pack(p), 0)
            self.assertEqual(p, peers)
            self.assertGreater(stamp, 0)

    def test_bad_snapshot(self):
        valid = leases.pack({4: key(5)})
        for data in [valid[:-1], valid + b'x', leases.pack({1: key(1)}),
                     leases.pack({3: key(1), 4: key(1)}), valid[:4] + bytes(8) + valid[12:]]:
            with self.assertRaises(ValueError):
                leases.unpack(data, 0)
        with self.assertRaises(ValueError):
            leases.unpack(valid, time.time_ns())

    def test_revoke_and_replace(self):
        old = {3: key(1), 4: key(4)}
        new = {3: key(2)}
        with patch.object(leases, "inventory", side_effect=[old, new]), patch.object(leases, "run") as run:
            leases.authorize(new)
            update, refresh = run.call_args_list
            self.assertEqual(update.args, ("wg", "set", "wg-game-fast", "peer", key(1), "remove",
                                           "peer", key(4), "remove", "peer", key(2), "allowed-ips", "10.220.0.3/32"))
            self.assertNotIn("10.220.0.4", refresh.kwargs["data"])
            self.assertIn("10.220.0.3 timeout 35s", refresh.kwargs["data"])

    def test_reject_partial_update(self):
        with patch.object(leases, "inventory", return_value={}), patch.object(leases, "run") as run:
            with self.assertRaises(RuntimeError):
                leases.authorize({3: key(2)})
            self.assertEqual(run.call_count, 1)

    def test_inventory(self):
        for text in [key(1) + " 10.221.0.4/32", key(2) + " 10.220.0.0/24", "bad 10.220.0.4/32"]:
            with patch.object(leases, "run", return_value=text):
                with self.assertRaises(ValueError):
                    leases.inventory("wg-game-v2")


if __name__ == "__main__":
    unittest.main()
