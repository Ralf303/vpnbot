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
        run.assert_called_once_with('ip', 'rule', 'add', 'pref', '12002',
                                    'from', '10.219.0.2/32', 'lookup', '23001')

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
