"""Doctor checks against fake host commands; no PBX, database or network access."""
import importlib.util
import io
from pathlib import Path
from types import SimpleNamespace
import unittest
from unittest import mock

spec = importlib.util.spec_from_file_location('install_doctor_checks', Path(__file__).resolve().parents[1] / 'installer/install.py')
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

SUFFICIENT = 'GRANT SELECT, INSERT, UPDATE, DELETE ON `asterisk`.* TO `myteldesk`@`localhost`\n'


class GrantCheckTests(unittest.TestCase):
    values = {'DB_USER': 'myteldesk', 'DB_PASSWORD': 'd' * 48}

    def setUp(self):
        self.run = self.start_patch(mod, 'run', return_value=SimpleNamespace(returncode=0, stdout='', stderr=''))
        self.start_patch(mod.subprocess, 'run', side_effect=AssertionError('host commands forbidden'))

    def start_patch(self, target, name, **kwargs):
        patcher = mock.patch.object(target, name, **kwargs)
        result = patcher.start()
        self.addCleanup(patcher.stop)
        return result

    def test_grant_check_logs_in_as_the_desk_account_with_the_password_off_the_command_line(self):
        self.run.return_value = SimpleNamespace(returncode=0, stdout=SUFFICIENT, stderr='')
        self.assertIsNone(mod.check_db_grants(self.values))
        argv, statement = self.run.call_args[0][:2]
        options = self.run.call_args[1]
        self.assertEqual(argv, ['mysql', '--batch', '--skip-column-names', '--user=myteldesk', '--host=127.0.0.1', '--port=3306'])
        self.assertEqual(statement, 'SHOW GRANTS FOR CURRENT_USER();')
        self.assertEqual(options['env']['MYSQL_PWD'], 'd' * 48)
        self.assertIs(options['check'], False)
        for element in argv + [statement]:
            self.assertNotIn(self.values['DB_PASSWORD'], element)

    def test_grant_check_fails_without_write_access(self):
        self.run.return_value = SimpleNamespace(returncode=0, stdout='GRANT SELECT ON `asterisk`.* TO `myteldesk`@`localhost`\n', stderr='')
        with self.assertRaisesRegex(RuntimeError, 'lacks INSERT, UPDATE, DELETE on the asterisk schema') as raised:
            mod.check_db_grants(self.values)
        self.assertNotIn(self.values['DB_PASSWORD'], str(raised.exception))

    def test_grant_check_reports_a_failed_login_without_the_password(self):
        self.run.return_value = SimpleNamespace(returncode=1, stdout='', stderr='ERROR 1045 Access denied')
        with self.assertRaisesRegex(RuntimeError, 'cannot connect as the Desk database account myteldesk \\(exit 1\\)') as raised:
            mod.check_db_grants(self.values)
        # The client's own error text and the password never reach the operator.
        self.assertNotIn(self.values['DB_PASSWORD'], str(raised.exception))
        self.assertNotIn('Access denied', str(raised.exception))

    def test_grant_check_uses_the_host_and_port_of_the_environment(self):
        self.run.return_value = SimpleNamespace(returncode=0, stdout=SUFFICIENT, stderr='')
        mod.check_db_grants(dict(self.values, DB_HOST='localhost', DB_PORT='3307'))
        self.assertEqual(self.run.call_args[0][0][-2:], ['--host=localhost', '--port=3307'])


class EmitTests(unittest.TestCase):
    """Doctor lines carry an em dash; an ASCII stdout (C locale) must not abort the run."""

    def line(self, encoding):
        buffer = io.BytesIO()
        # newline='\n' keeps Windows from translating the line ending; the test compares bytes.
        stream = io.TextIOWrapper(buffer, encoding=encoding, errors='strict', newline='\n')
        mod.emit('FAIL: db_grants \u2014 reason', stream)
        stream.flush()
        return buffer.getvalue()

    def test_em_dash_survives_a_utf8_stream(self):
        self.assertEqual(self.line('utf-8'), 'FAIL: db_grants \u2014 reason\n'.encode('utf-8'))

    def test_ascii_stream_receives_a_readable_line_instead_of_an_exception(self):
        self.assertEqual(self.line('ascii'), b'FAIL: db_grants ? reason\n')


if __name__ == '__main__':
    unittest.main()
