import importlib.machinery
import io
import json
import subprocess
import sys
import tempfile
import types
import unittest
from contextlib import ExitStack, redirect_stdout
from pathlib import Path
from unittest.mock import patch

loader = importlib.machinery.SourceFileLoader('game_helper', 'deploy/vpnbot-game-helper')
helper = types.ModuleType(loader.name)
loader.exec_module(helper)


class RestoreRulesTest(unittest.TestCase):
    def test_activity_only_reports_registered_user_slots(self):
        with tempfile.TemporaryDirectory() as directory, patch.object(helper, 'BASE', Path(directory)), patch.object(helper, 'run') as run:
            run.return_value.stdout = "abc\t123\nadmin\t170\nunused\t0\n"
            for slot, key in [(0, "admin"), (1, "abc"), (2, "gone"), (3, "unused")]:
                helper.state_path(slot).write_text('{"public_key":"' + key + '","profile":"secret"}')
            self.assertEqual(helper.activity(), {"1": 123, "3": 0})

    @patch.object(helper, 'NEW_ENTRY', False)
    def test_restore_adds_missing_admin_route_without_changing_user_states(self):
        with tempfile.TemporaryDirectory() as directory, \
             patch.object(helper, 'BASE', Path(directory)), \
             patch.object(helper, 'CONF') as conf, \
             patch.object(helper, 'profiles', return_value=[]), \
             patch.object(helper, 'has_rule', return_value=False), \
             patch.object(helper, 'run') as run, \
             patch.object(sys, 'argv', ['vpnbot-game-helper', 'restore']):
            conf.read_text.return_value = "AllowedIPs = 10.219.0.2/32\n"
            helper.main()
        run.assert_called_once_with('ip', 'rule', 'add', 'pref', '11999',
                                    'from', '10.219.0.2/32', 'lookup', '23003')

    @patch.object(helper, 'NEW_ENTRY', False)
    def test_move_installs_forwarding_and_nat_before_routing(self):
        with patch.object(helper, 'run') as run:
            run.return_value.stdout = "12002: from 10.219.0.4 lookup 23001\n"
            run.return_value.returncode = 1
            helper.add_rules('10.219.0.4')
            applied = [c.args for c in run.call_args_list if '-I' in c.args or 'add' in c.args]
            self.assertEqual(len(applied), 4)
            self.assertTrue(all('wge3' in rule for rule in applied[:3]))
            self.assertIn('SNAT', applied[0])
            self.assertEqual(applied[-1][-1], '23003')
            run.return_value.stdout = "11999: from 10.219.0.4 lookup 23003\n"
            run.return_value.returncode = 0
            run.reset_mock()
            helper.add_rules('10.219.0.4')
            self.assertFalse(any('-I' in c.args or 'add' in c.args for c in run.call_args_list))

    @patch.object(helper, 'NEW_ENTRY', True)
    def test_new_entry_keeps_its_own_subnet_policy(self):
        self.assertEqual(helper.rule_commands("10.220.0.3"), [])

    @patch.object(helper, 'NEW_ENTRY', False)
    def test_restore_does_not_duplicate_existing_admin_route(self):
        with tempfile.TemporaryDirectory() as directory, \
             patch.object(helper, 'BASE', Path(directory)), \
             patch.object(helper, 'CONF') as conf, \
             patch.object(helper, 'profiles', return_value=[]), \
             patch.object(helper, 'has_rule', return_value=True), \
             patch.object(helper, 'run') as run, \
             patch.object(sys, 'argv', ['vpnbot-game-helper', 'restore']):
            conf.read_text.return_value = "AllowedIPs = 10.219.0.2/32\n"
            helper.main()
        run.assert_not_called()


class ProfileAccessTest(unittest.TestCase):
    def setUp(self):
        stack = ExitStack()
        self.addCleanup(stack.close)
        base = Path(stack.enter_context(tempfile.TemporaryDirectory()))
        self.conf = base / "wg-game-v2.conf"
        self.entry = base / "wg-game-v2.endpoint"
        self.entry.write_text("test.invalid:443\n")
        for field in ("BASE", "CONF", "ENTRY", "NEW_ENTRY", "SERVER_PUB", "INTERFACE"):
            stack.enter_context(patch.object(helper, field, {
                "BASE": base, "CONF": self.conf, "ENTRY": self.entry,
                "NEW_ENTRY": True, "SERVER_PUB": self.entry, "INTERFACE": "mock-game",
            }[field]))
        stack.enter_context(patch.object(helper.os, "geteuid", return_value=0))
        stack.enter_context(patch.object(helper, "run", side_effect=self.run_wg))
        self.live = {}
        self.conf.write_text("[Interface]\nListenPort = 9999\n")
        self.register(0, "admin", "10.220.0.3")
        self.register(2, "user", "10.220.0.4")
        self.register(20, "another", "10.220.0.5")
        self.initial = self.conf.read_text()
        self.profile = helper.state_path(2)

    def test_missing_endpoint_never_issues_a_legacy_profile(self):
        for configured in (False, True):
            self.entry.write_text("")
            with patch.object(helper, "NEW_ENTRY", configured), self.assertRaisesRegex(RuntimeError, "endpoint"):
                self.invoke("enable", 999999998)
            self.assertFalse(helper.state_path(999999998).exists())
            self.assertEqual(self.conf.read_text(), self.initial)

    def register(self, slot, public, address):
        helper.state_path(slot).write_text(json.dumps({
            "address": address, "public_key": public, "profile": "secret-" + public
        }))
        self.live[public] = address + "/32"
        self.conf.write_text(self.conf.read_text() + helper.peer_block(slot, address, public))

    def run_wg(self, *args, **kwargs):
        self.assertEqual(args[0], "wg")
        if args[1] == "show" and args[3] == "allowed-ips":
            result = "".join(f"{key}\t{addr}\n" for key, addr in self.live.items())
        elif args[1] == "show" and args[3] == "public-key":
            result = "server\n"
        elif args[1] == "set" and args[5] == "remove":
            self.live.pop(args[4], None)
            result = ""
        elif args[1] == "set" and args[5] == "allowed-ips":
            self.live[args[4]] = args[6]
            result = ""
        elif args[1] in ("genkey", "pubkey"):
            result = "newkey\n"
        else:
            self.fail(f"unexpected command: {args}")
        return types.SimpleNamespace(returncode=0, stdout=result)

    def invoke(self, action, slot=None):
        argv = ['helper', action] + ([str(slot)] if slot is not None else [])
        output = io.StringIO()
        with patch.object(sys, 'argv', argv), redirect_stdout(output):
            helper.main()
        return output.getvalue()

    def test_suspend_resume_same_profile_even_after_restore(self):
        original = json.loads(self.profile.read_text())
        for _ in range(2):
            self.assertEqual(self.invoke("suspend", 2), "")
            self.assertNotIn("user", self.live)
            self.assertEqual(self.conf.read_text(), self.initial.replace(
                helper.peer_block(2, original["address"], original["public_key"]), ""))
            self.assertEqual(json.loads(self.profile.read_text()), {**original, "suspended": True})
        for action in ("enable", "get"):
            with self.assertRaisesRegex(ValueError, "suspended"):
                self.invoke(action, 2)
        # A stale snapshot restored an expired peer. The periodic restore must close it again.
        self.conf.write_text(self.initial)
        self.live["user"] = "10.220.0.4/32"
        self.invoke("restore")
        self.assertNotIn("user", self.live)
        self.assertNotIn("PublicKey = user", self.conf.read_text())
        self.assertIn("10.220.0.6/32", self.invoke("enable", 999999999))
        for _ in range(2):
            self.assertEqual(self.invoke("resume", 2), "")
            self.assertEqual(self.invoke("get", 2), original["profile"])
            self.assertEqual(self.live["user"], "10.220.0.4/32")
            self.assertEqual(self.conf.read_text().count("PublicKey = user\n"), 1)
        self.assertEqual(self.live["admin"], "10.220.0.3/32")
        self.assertEqual(self.live["another"], "10.220.0.5/32")

    def test_inventory_lists_slots_only_and_checks_the_actual_peer_address(self):
        self.invoke("suspend", 2)
        self.live["another"] = "10.220.0.99/32"
        before = self.conf.read_text()
        self.assertEqual(json.loads(self.invoke("inventory", 0)), {
            "capacity": 252, "profiles": [
                {"slot": 0, "suspended": False, "active": True},
                {"slot": 2, "suspended": True, "active": False},
                {"slot": 20, "suspended": False, "active": False},
            ]})
        self.assertEqual(self.conf.read_text(), before)
        with patch.object(helper, "run", side_effect=RuntimeError("wg unavailable")), \
             self.assertRaises(RuntimeError):
            self.invoke("inventory", 0)

    def test_rejects_admin_unknown_or_invalid_slots(self):
        for action in ("suspend", "resume"):
            for bad in (0, 3, -1, 1000000000, "02", "1 0", None):
                with self.assertRaises(ValueError):
                    self.invoke(action, bad)
        with self.assertRaises(ValueError):
            self.invoke("inventory", 1)
        self.assertEqual(self.conf.read_text(), self.initial)
        self.assertFalse(helper.state_path(3).exists())

    def test_resume_rejects_address_conflict_and_rolls_back_on_failure(self):
        self.invoke("suspend", 2)
        self.live["conflict"] = "10.220.0.4/32"
        with self.assertRaisesRegex(ValueError, "conflict"):
            self.invoke("resume", 2)
        self.assertNotIn("user", self.live)
        del self.live["conflict"]
        write = helper.atomic_write
        def fail_commit(path, data):
            if path == self.profile:
                raise OSError("test failure")
            write(path, data)
        with patch.object(helper, "atomic_write", side_effect=fail_commit), self.assertRaises(OSError):
            self.invoke("resume", 2)
        self.assertNotIn("user", self.live)
        self.assertTrue(json.loads(self.profile.read_text())["suspended"])
        self.assertNotIn("PublicKey = user", self.conf.read_text())

    def test_refuses_to_edit_a_corrupt_peer_block(self):
        broken = self.initial.replace("# end-vpnbot-game-user 2\n", "")
        self.conf.write_text(broken)
        with self.assertRaisesRegex(ValueError, "unexpected gaming peer"):
            self.invoke("suspend", 2)
        self.assertEqual(self.conf.read_text(), broken)
        self.assertEqual(self.live["another"], "10.220.0.5/32")

    def test_entry_command_allowlist(self):
        prefix = "sudo /usr/local/sbin/vpnbot-game-helper "
        script = Path("deploy/openvpn-entry-ssh").read_text().replace(
            "exec /usr/local/sbin/vpnbot-game-helper ", "exec echo ")
        for command in ["inventory 0", "activity 0", "suspend 2", "resume 999999999", "get 0"]:
            result = subprocess.run(["bash", "-c", script], capture_output=True, text=True,
                                    env={"SSH_ORIGINAL_COMMAND": prefix + command}, check=True)
            self.assertEqual(result.stdout.strip(), command)
        for command in ["inventory 1", "suspend 0", "resume 0", "resume -1",
                        "resume 10;echo injected", "resume 012", "suspend 1000000000"]:
            result = subprocess.run(["bash", "-c", script], capture_output=True,
                                    env={"SSH_ORIGINAL_COMMAND": prefix + command})
            self.assertNotEqual(result.returncode, 0)
            self.assertEqual(result.stdout, b"")


if __name__ == '__main__':
    unittest.main()
