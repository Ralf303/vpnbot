import base64
import importlib.machinery
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import types
import unittest
from contextlib import ExitStack, redirect_stdout
from unittest.mock import patch


loader = importlib.machinery.SourceFileLoader("shared_game", "deploy/vpnbot-game-helper")
helper = types.ModuleType(loader.name)
loader.exec_module(helper)


def key(number):
    return base64.b64encode(bytes([number]) * 32).decode()


class SharedGameProfileTest(unittest.TestCase):
    def setUp(self):
        stack = ExitStack()
        self.addCleanup(stack.close)
        base = Path(stack.enter_context(tempfile.TemporaryDirectory()))
        self.direct = base / "direct.json"
        stack.enter_context(patch.multiple(helper, BASE=base, DIRECT=self.direct, NEW_ENTRY=True,
                                          ENTRY=base / "endpoint", SERVER_PUB=base / "pub", CONF=base / "conf"))
        helper.ENTRY.write_text("81.177.26.78:443\n")
        helper.SERVER_PUB.write_text(key(2))
        helper.CONF.write_text("[Interface]\n")
        self.policy = {"public_key": key(3), "endpoint": "48.102.248.112:443",
                       "routes": ["3.123.213.191/32", "10.253.3.1/32"]}
        self.base = ("[Interface]\nPrivateKey = " + key(1) + "\nAddress = 10.220.0.3/32\n"
                     "DNS = 1.1.1.1, 9.9.9.9\nMTU = 1360\n\n[Peer]\nPublicKey = " + key(2) +
                     "\nEndpoint = 81.177.26.78:443\nAllowedIPs = 0.0.0.0/0\nPersistentKeepalive = 25\n")
        self.write()
        # Allow this suite to run without root privileges.
        stack.enter_context(patch.object(os, "fstat", side_effect=self.stat_as_root))

    fstat = staticmethod(os.fstat)

    def stat_as_root(self, fd):
        return types.SimpleNamespace(st_mode=self.fstat(fd).st_mode, st_uid=0)

    def write(self, **overrides):
        self.direct.write_text(json.dumps({**self.policy, **overrides}))
        self.direct.chmod(0o600)

    def test_only_appends_one_peer_to_supported_profiles(self):
        for original in [self.base, self.base.replace(":443", ":51820"),
                         self.base.replace("0.0.0.0/0", "0.0.0.0/1, 128.0.0.0/1")]:
            expected = (original + "\n[Peer]\nPublicKey = " + key(3) +
                        "\nEndpoint = 48.102.248.112:443\nAllowedIPs = 3.123.213.191/32, 10.253.3.1/32\n")
            self.assertEqual(helper.download_profile(original), expected)
            self.assertEqual(helper.download_profile(expected), expected)
        with patch.object(helper, "NEW_ENTRY", False):
            self.assertEqual(helper.download_profile(self.base), self.base)

    def test_unsafe_policy(self):
        for route in ["10.0.0.1/32", "224.1.1.1/32", "0.0.0.0/0", "::1/128", "3.123.213.191",
                      "1.1.1.1/32", "9.9.9.9/32", "151.101.195.52/32", "81.177.26.78/32",
                      "48.102.248.112/32", "3.1.2.3/32\n[Peer]", None, {}]:
            self.write(routes=["3.123.213.191/32", route])
            self.assertEqual(helper.download_profile(self.base), self.base)
        for bad in [{"public_key": value} for value in [key(0), key(1), key(2), "", key(3) + "\n", 1]] + [
                {"endpoint": "48.102.248.112:53"}, {"private_key": key(5)}, {"routes": []},
                {"routes": [f"3.1.2.{i}/32" for i in range(201)]}]:
            self.write(**bad)
            self.assertEqual(helper.download_profile(self.base), self.base)

    def test_untrusted_or_missing_policy(self):
        with patch.object(os, "fstat", return_value=types.SimpleNamespace(st_uid=42, st_mode=0o100600)):
            self.assertEqual(helper.download_profile(self.base), self.base)
        self.direct.chmod(0o666)
        self.assertEqual(helper.download_profile(self.base), self.base)
        self.direct.chmod(0o600)
        real = self.direct.rename(self.direct.with_suffix(".source"))
        self.direct.symlink_to(real)
        self.assertEqual(helper.download_profile(self.base), self.base)
        self.direct.unlink()
        self.assertEqual(helper.download_profile(self.base), self.base)
        for contents in [b"{}", b"{broken", b"\xff", b" " * 16385]:
            self.direct.write_bytes(contents)
            self.assertEqual(helper.download_profile(self.base), self.base)

    def test_issuance_and_redownload_do_not_save_second_peer(self):
        def fake_run(*args, **kwargs):
            return types.SimpleNamespace(returncode=0, stdout=key(1 if args[1] == "genkey" else 4))

        with patch.object(os, "geteuid", return_value=0), patch.object(helper, "run", side_effect=fake_run):
            for action in ["enable", "get", "enable"]:
                with patch.object(sys, "argv", ["helper", action, "17"]), redirect_stdout(io.StringIO()) as out:
                    helper.main()
                self.assertEqual(out.getvalue(), helper.download_profile(self.base))
                self.assertEqual(json.loads(helper.state_path(17).read_text())["profile"], self.base)
                self.assertNotIn(key(3), helper.CONF.read_text())


if __name__ == "__main__":
    unittest.main()
