import importlib.machinery
import sys
import tempfile
import types
import unittest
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
             patch.object(helper, 'states', return_value=[]), \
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
             patch.object(helper, 'states', return_value=[]), \
             patch.object(helper, 'has_rule', return_value=True), \
             patch.object(helper, 'run') as run, \
             patch.object(sys, 'argv', ['vpnbot-game-helper', 'restore']):
            conf.read_text.return_value = "AllowedIPs = 10.219.0.2/32\n"
            helper.main()
        run.assert_not_called()


if __name__ == '__main__':
    unittest.main()
