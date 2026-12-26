"""Network-free tests. Run with python -B tests/awg-members.test.py."""
import base64
from contextlib import redirect_stdout
import importlib.util
import io
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch


ROOT = Path(__file__).resolve().parents[1] / "deploy" / "awg-public"


def load(name):
    spec = importlib.util.spec_from_file_location(name, ROOT / (name + ".py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


control = load("control")
with patch.object(sys, "path", sys.path.copy()), patch.dict(
    sys.modules, {"control": control, "fcntl": Mock(), "resource": Mock()}
):
    members = load("members")


def key(n):
    return base64.b64encode(bytes([n]) * 32).decode()


OWNER = bytes([1] * 32).hex()
OWNER_IP = "10.247.26.2/32"
OTHER = bytes([3] * 32).hex()


class MembersTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        for item in (
            patch.object(control, "p", root),
            patch.object(control, "uapi", side_effect=self.uapi),
            patch.object(members, "STATE", root / "state"),
            patch.object(members, "sync_dir"),
            patch.object(members, "run", side_effect=self.run_tool),
        ):
            item.start()
            self.addCleanup(item.stop)
        members.STATE.mkdir()
        (root / "client.pub").write_text(key(1))
        (root / "server.pub").write_text(key(2))
        (root / "settings").write_text("\n".join(
            f"{k.lower()}={i}" for i, k in enumerate(members.OPTS, 1)))
        self.peers = {OWNER: OWNER_IP}
        self.port = 443
        self.generated = 0
        self.writes = []

    def run_tool(self, *args, data=b""):
        if args == ("/usr/bin/wg", "genkey"):
            self.generated += 1
            return (key(10 + self.generated) + "\n").encode()
        if args == ("/usr/bin/wg", "pubkey"):
            return (key(50 + base64.b64decode(data)[0]) + "\n").encode()
        if args == ("/usr/sbin/ip", "address", "replace", "10.247.27.1/24", "dev", "awg-pilot"):
            return b""
        if args == (control.nft, "-f", "-"):
            self.rules = data.decode().splitlines()
            return b""
        self.assertEqual(args[:-1], (control.nft, "-a", "list", "chain", "inet", "vpn_exit"))
        self.assertIn(args[-1], ("input", "forward", "nat"))
        return (f'comment "{control.marker}" # handle 42\n'
                f'comment "{members.MARK}" # handle 17\n').encode()

    def uapi(self, message):
        if message == "get=1":
            lines = ["private_key=secret", f"listen_port={self.port}"]
            for pub, addr in self.peers.items():
                n = int(pub[:2], 16)
                lines.extend([f"public_key={pub}", f"allowed_ip={addr}",
                              f"last_handshake_time_sec={100+n}", f"tx_bytes={n}", f"rx_bytes={n+10}"])
            return lines + ["errno=0"]
        operation, peer, change = message.splitlines()
        self.assertEqual(operation, "set=1")
        self.assertRegex(peer, r"^public_key=[0-9a-f]{64}$")
        pub = peer.split("=")[1]
        self.assertNotIn(pub, (OWNER, OTHER))
        self.writes.append(message)
        if change == "remove=true":
            del self.peers[pub]
        else:
            self.assertRegex(change, r"^allowed_ip=10\.247\.27\.\d+/32$")
            self.peers[pub] = change.split("=")[1]
        return ["errno=0"]

    def test_remote_commands_and_slot_boundaries(self):
        for op in ("enable", "get", "suspend", "resume", "disable"):
            for slot in (1, 999999999):
                self.assertEqual(members.parse(f"{op} {slot}\n"), (op, slot))
            for bad in ("0", "01", "-1", "+1", "1000000000", "1.0", " 1", "../1"):
                with self.assertRaises(ValueError):
                    members.parse(f"{op} {bad}\n")
        for op in ("inventory", "activity"):
            self.assertEqual(members.parse(f"{op} 0\n"), (op, 0))
            with self.assertRaises(ValueError):
                members.parse(f"{op} 1\n")
        for request in ("restore 0\n", "restore 1\n", "setup 1\n", "stop 1\n",
                        "get 1", "get 1\r\n", "get 1\ndisable 2\n", "get 1\n\n"):
            with self.assertRaises(ValueError):
                members.parse(request)
        for slot in (0, -1, True, 1.0, "1", 1000000000):
            with self.assertRaises(ValueError):
                members.state_path(slot)

    def test_issuance_and_retrieval_are_per_slot(self):
        self.peers[OTHER] = "10.247.27.2/32"
        with self.assertRaises(ValueError):
            members.dispatch("get", 9)
        first = members.dispatch("enable", 9)
        second = members.dispatch("enable", 41)
        for slot, config, num in ((9, first, 3), (41, second, 4)):
            self.assertIn(f"Address = 10.247.27.{num}/32\n", config)
            self.assertIn(f"PublicKey = {key(2)}\n", config)
            self.assertIn("Endpoint = 48.102.248.112:443\n", config)
            self.assertIn("MTU = 1280\n", config)
            for op in ("enable", "get"):
                self.assertEqual(members.dispatch(op, slot), config)
        self.assertIn("PrivateKey = " + key(11), first)
        self.assertIn("PrivateKey = " + key(12), second)
        self.assertEqual(self.generated, 2)
        self.assertEqual(len(self.writes), 2)
        self.assertEqual(json.loads(members.dispatch("activity", 0)), {"9": 161, "41": 162})

    def test_pause_restart_resume_delete(self):
        first = members.dispatch("enable", 7)
        members.dispatch("suspend", 7)
        for op in ("get", "enable"):
            with self.assertRaises(ValueError):
                members.dispatch(op, 7)
        second = members.dispatch("enable", 8)
        self.assertIn("Address = 10.247.27.3/32", second)
        self.peers = {OWNER: OWNER_IP}
        members.dispatch("restore", 0)
        self.assertCountEqual(self.peers.values(), [OWNER_IP, "10.247.27.3/32"])
        self.assertEqual(members.dispatch("get", 8), second)
        inventory = json.loads(members.dispatch("inventory", 0))
        self.assertEqual(inventory["capacity"], 252)
        self.assertCountEqual(inventory["profiles"], [
            {"slot": 7, "active": False, "suspended": True},
            {"slot": 8, "active": True, "suspended": False}])
        self.assertEqual(json.loads(members.dispatch("activity", 0)), {"7": 0, "8": 162})
        self.assertEqual(self.rules[:3], [
            f"delete rule inet vpn_exit {chain} handle 17" for chain in ("input", "forward", "nat")])
        self.assertEqual(len(self.rules), 7)
        for rule in self.rules[3:]:
            self.assertIn("10.247.27.0/24", rule)
            self.assertIn(members.MARK, rule)
            self.assertNotIn("10.247.26.", rule)
        members.dispatch("resume", 7)
        self.assertEqual(members.dispatch("get", 7), first)
        members.dispatch("disable", 7)
        self.assertFalse(members.state_path(7).exists())
        for op in ("disable", "suspend", "resume"):
            self.assertEqual(members.dispatch(op, 7), "")
        members.dispatch("restore", 0)
        self.assertCountEqual(self.peers.values(), [OWNER_IP, "10.247.27.3/32"])
        with self.assertRaises(ValueError):
            members.dispatch("get", 7)
        self.assertEqual(members.dispatch("get", 8), second)

    def test_protected_keys_and_address_conflicts_fail_closed(self):
        members.dispatch("enable", 4)
        row = members.load_all()[4]
        self.writes.clear()
        for public in (key(1), key(2)):
            members.commit(dict(row, public=public))
            with self.assertRaises(ValueError):
                members.dispatch("disable", 4)
        members.commit(row)
        self.peers[members.rawkey(row["public"])] = "10.247.27.88/32"
        with self.assertRaises(ValueError):
            members.dispatch("suspend", 4)
        self.peers = {OWNER: OWNER_IP, OTHER: members.address(row)}
        with self.assertRaises(ValueError):
            members.dispatch("resume", 4)
        self.assertEqual(self.writes, [])

    def test_status_only_reports_owner_between_unrelated_peers(self):
        self.peers = {OTHER: "10.247.27.5/32", OWNER: OWNER_IP}
        members.dispatch("enable", 25)
        with redirect_stdout(io.StringIO()) as output:
            control.status()
        self.assertEqual(output.getvalue().splitlines(), [
            "one verified client", "listen_port=443", "allowed_ip=" + OWNER_IP,
            "last_handshake_time_sec=101", "tx_bytes=1", "rx_bytes=11"])

    def test_wrong_owner_address_or_port_blocks_monitor_and_writes(self):
        for self.port, addr in ((444, OWNER_IP), (443, "10.247.27.2/32")):
            self.peers = {OWNER: addr, OTHER: OWNER_IP}
            with self.assertRaises(ValueError):
                control.status()
            with self.assertRaises(ValueError):
                members.dispatch("enable", 8)
        self.assertEqual(self.writes, [])
        self.assertEqual(members.load_all(), {})


if __name__ == "__main__":
    unittest.main()
