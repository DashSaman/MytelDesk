"""Doctor checks against fake host commands; no PBX, database or network access."""
import importlib.util
import io
import os
from pathlib import Path
import re
import tempfile
from types import SimpleNamespace
import unittest
from unittest import mock

spec = importlib.util.spec_from_file_location('install_doctor_checks', Path(__file__).resolve().parents[1] / 'installer/install.py')
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

SUFFICIENT = 'GRANT SELECT, INSERT, UPDATE, DELETE ON `asterisk`.* TO `myteldesk`@`localhost`\n'
TRANSPORT_FILE = '/etc/asterisk/pjsip_transport_additional.conf'
HTTP_ENABLED = 'HTTP Server Status:\nPrefix: /asterisk\nServer Enabled and Bound to 0.0.0.0:8088\n'
TRANSPORT_HEADER = ('Transport:  <TransportId........>  <Type>  <cos>  <tos>  <BindAddress>\n'
                    '==========================================================================================\n')
PLAIN_TRANSPORTS = TRANSPORT_HEADER + (' Transport:  transport-udp            udp        0      0  0.0.0.0:5060\n'
                                       ' Transport:  transport-tcp            tcp        0      0  0.0.0.0:5060\n')
WEBSOCKET_TRANSPORT = TRANSPORT_HEADER + ' Transport:  transport-ws             ws         0      0  0.0.0.0:8088\n'
HANDSHAKE = (b'GET /MytellDesk/sip-ws HTTP/1.1\r\nHost: pbx.example\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n'
             b'Sec-WebSocket-Key: AAAAAAAAAAAAAAAAAAAAAA==\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Protocol: sip\r\n\r\n')
PUBLIC_URL = 'https://pbx.example/MytellDesk/'
CERTIFICATE = '/etc/asterisk/keys/asterisk.pem'
USERS_SQL = "SELECT extension FROM users WHERE is_active=1 AND extension IS NOT NULL AND extension<>'';"


class FakeSocket:
    """What the check may do to a socket. Leaving a with-block closes it, as with a real socket.

    There is deliberately no send(): a handshake goes out through sendall() and nothing
    else may be written, so any other attempt fails the test.
    """

    def __init__(self, blocks=()):
        self.blocks, self.sent, self.reads, self.closed = list(blocks), [], 0, 0

    def __enter__(self):
        return self

    def __exit__(self, *_exception):
        self.close()

    def sendall(self, data):
        self.sent.append(data)

    def recv(self, _size):
        self.reads += 1
        block = self.blocks.pop(0)
        if isinstance(block, Exception): raise block
        return block

    def close(self):
        self.closed += 1


class FakeHost(unittest.TestCase):
    """Every installer command is a Mock; a real child process fails the test."""

    def setUp(self):
        self.run = self.start_patch(mod, 'run', return_value=SimpleNamespace(returncode=0, stdout='', stderr=''))
        self.start_patch(mod.subprocess, 'run', side_effect=AssertionError('host commands forbidden'))
        self.temp = tempfile.TemporaryDirectory(prefix='myteldesk-doctor-')
        self.addCleanup(self.temp.cleanup)
        self.host = Path(self.temp.name)

    def start_patch(self, target, name, **kwargs):
        patcher = mock.patch.object(target, name, **kwargs)
        result = patcher.start()
        self.addCleanup(patcher.stop)
        return result

    def translate(self):
        """Map /etc/asterisk/... into the temporary tree, like the lifecycle fixture does."""
        real_path, base = Path, self.host
        def translated(value):
            if isinstance(value, real_path): return value
            text = os.fspath(value)
            if text.startswith('/etc/asterisk/'): return base / text.lstrip('/')
            return real_path(value)
        self.start_patch(mod, 'Path', new=translated)

    def write_host(self, name, text):
        """Create /etc/asterisk/<name> in the temporary tree and return its path."""
        path = self.host / 'etc/asterisk' / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding='utf-8')
        return path


class GrantCheckTests(FakeHost):
    values = {'DB_USER': 'myteldesk', 'DB_PASSWORD': 'd' * 48}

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


class WebRTCCheckTests(FakeHost):
    def write_transports(self, text):
        path = self.host / 'etc/asterisk/pjsip_transport_additional.conf'
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)

    def test_http_check_passes_when_enabled_on_the_websocket_port(self):
        self.run.return_value = SimpleNamespace(returncode=0, stdout=HTTP_ENABLED, stderr='')
        self.assertIsNone(mod.check_webrtc_http())
        self.run.assert_called_once_with(['asterisk', '-rx', 'http show status'], check=False)

    def test_http_check_fails_when_disabled_or_unbound(self):
        for stdout, reason in (('HTTP Server Status:\nPrefix: /asterisk\nServer Disabled\n', 'disabled'),
                               ('HTTP Server Status:\nPrefix: /asterisk\nServer Enabled and Bound to 0.0.0.0:8089\n', '127.0.0.1:8088'),
                               ('', 'unrecognized')):
            with self.subTest(stdout=stdout):
                self.run.return_value = SimpleNamespace(returncode=0, stdout=stdout, stderr='')
                with self.assertRaisesRegex(RuntimeError, reason):
                    mod.check_webrtc_http()

    def test_http_check_reports_a_failed_command(self):
        self.run.return_value = SimpleNamespace(returncode=1, stdout='', stderr='Unable to connect to remote asterisk')
        with self.assertRaisesRegex(RuntimeError, 'http show status.*exit 1'):
            mod.check_webrtc_http()

    def test_transport_check_passes_from_the_configuration_file_without_a_command(self):
        self.translate()
        self.write_transports('[transport-wss]\ntype=transport\nprotocol=wss\nbind=0.0.0.0\n')
        self.assertIsNone(mod.check_webrtc_transport())
        mod.run.assert_not_called()

    def test_transport_check_falls_back_to_live_transports_and_warns(self):
        self.translate()
        self.run.return_value = SimpleNamespace(returncode=0, stdout=WEBSOCKET_TRANSPORT, stderr='')
        # No file at all, then a file without a WebSocket transport: both ask Asterisk.
        for case in ('no configuration file', 'file without a WebSocket transport'):
            with self.subTest(case=case):
                self.run.reset_mock()
                if case.startswith('file'): self.write_transports('[transport-udp]\ntype=transport\nprotocol=udp\nbind=0.0.0.0:5060\n')
                warning = mod.check_webrtc_transport()
                self.assertIn('not in ' + TRANSPORT_FILE, warning)
                mod.run.assert_called_once_with(['asterisk', '-rx', 'pjsip show transports'], check=False)

    def test_transport_check_fails_without_a_websocket_transport(self):
        self.translate()
        # Neither the file nor Asterisk names a WebSocket transport.
        self.write_transports('[transport-udp]\ntype=transport\nprotocol=udp\nbind=0.0.0.0:5060\n')
        with self.subTest(case='only plain transports'):
            self.run.return_value = SimpleNamespace(returncode=0, stdout=PLAIN_TRANSPORTS, stderr='')
            with self.assertRaisesRegex(RuntimeError, 'no WebSocket transport \\(found: tcp, udp\\)'):
                mod.check_webrtc_transport()
        with self.subTest(case='nothing listed'):
            self.run.return_value = SimpleNamespace(returncode=0, stdout='', stderr='')
            with self.assertRaisesRegex(RuntimeError, 'no PJSIP transport was found'):
                mod.check_webrtc_transport()
        with self.subTest(case='the command fails'):
            self.run.return_value = SimpleNamespace(returncode=1, stdout='', stderr='Unable to connect to remote asterisk')
            with self.assertRaisesRegex(RuntimeError, 'pjsip show transports.*exit 1'):
                mod.check_webrtc_transport()

    def sockets(self, blocks=()):
        """The loopback TCP socket and its TLS wrapper; the wrapper's recv() yields the blocks."""
        plain, secure, context = FakeSocket(), FakeSocket(blocks), mock.MagicMock()
        context.wrap_socket.return_value = secure
        self.start_patch(mod.socket, 'create_connection', return_value=plain)
        self.start_patch(mod.ssl, '_create_unverified_context', return_value=context)
        self.start_patch(mod.os, 'urandom', return_value=b'\x00' * 16)
        return plain, secure

    def test_sip_ws_upgrade_sends_the_handshake_and_passes_only_on_101(self):
        plain, secure = self.sockets([b'HTTP/1.1 101 Switching Protocols\r\n', b'\r\n'])
        self.assertIsNone(mod.check_sip_ws_upgrade(PUBLIC_URL))
        mod.socket.create_connection.assert_called_once_with(('127.0.0.1', 443), timeout=10)
        mod.ssl._create_unverified_context.return_value.wrap_socket.assert_called_once_with(plain)
        # Exactly one handshake with the public Host and the random key, and nothing else:
        # the status line ends the read, and no SIP ever crosses the socket.
        self.assertEqual(secure.sent, [HANDSHAKE])
        self.assertEqual((secure.reads, plain.sent), (1, []))
        self.assertEqual((secure.closed, plain.closed), (1, 1))
        for blocks, status in (([b'HTTP/1.1 404 Not Found\r\n'], 'HTTP/1.1 404 Not Found'),
                               ([b'HTTP/1.0 101 x\r\n'], 'HTTP/1.0 101 x'),
                               ([b''], 'nothing')):
            with self.subTest(status=status):
                plain, secure = self.sockets(blocks)
                with self.assertRaisesRegex(RuntimeError, 'instead of HTTP/1\\.1 101') as raised:
                    mod.check_sip_ws_upgrade(PUBLIC_URL)
                self.assertIn('answered ' + status, str(raised.exception))
                self.assertEqual(secure.sent, [HANDSHAKE])
                self.assertEqual((secure.closed, plain.closed), (1, 1))
        # The wrapped socket fails, then the connection itself: both are closed and reported.
        plain, secure = self.sockets([OSError('refused')])
        with self.assertRaisesRegex(RuntimeError, 'failed: refused'):
            mod.check_sip_ws_upgrade(PUBLIC_URL)
        self.assertEqual((secure.closed, plain.closed), (1, 1))
        plain, secure = self.sockets([OSError('refused')])
        mod.socket.create_connection.side_effect = OSError('refused')
        with self.assertRaisesRegex(RuntimeError, 'failed: refused'):
            mod.check_sip_ws_upgrade(PUBLIC_URL)
        mod.ssl._create_unverified_context.return_value.wrap_socket.assert_not_called()

    def test_sip_ws_upgrade_read_is_bounded_when_the_peer_never_ends_its_line(self):
        plain, secure = self.sockets([b'x' * 1024] * 50)
        with self.assertRaisesRegex(RuntimeError, 'instead of HTTP/1\\.1 101') as raised:
            mod.check_sip_ws_upgrade(PUBLIC_URL)
        # At most 8192 bytes are read (eight blocks, then the one that exceeds the limit).
        self.assertLessEqual(secure.reads, 9)
        self.assertLess(len(str(raised.exception)), 400)
        self.assertEqual(secure.sent, [HANDSHAKE])
        self.assertEqual(secure.closed, 1)

    def test_sip_ws_upgrade_addresses_the_public_host_and_port_of_the_url(self):
        plain, secure = self.sockets([b'HTTP/1.1 101 Switching Protocols\r\n'])
        mod.check_sip_ws_upgrade('https://pbx.example:8443/MytellDesk/')
        # Always the loopback listener; the public authority travels in the Host header only.
        mod.socket.create_connection.assert_called_once_with(('127.0.0.1', 443), timeout=10)
        self.assertEqual(secure.sent, [HANDSHAKE.replace(b'Host: pbx.example\r\n', b'Host: pbx.example:8443\r\n')])


CERTIFICATES_SQL = "SELECT data FROM asterisk.sip WHERE keyword='dtls_cert_file' AND id IN ({});"


class DtlsCheckTests(FakeHost):
    """The DTLS certificates the active Desk extensions rely on, probed as the asterisk user."""

    def setUp(self):
        FakeHost.setUp(self)
        self.translate()
        self.mysql = self.start_patch(mod, 'mysql', side_effect=['1\n6002\n', CERTIFICATE + '\n'])

    def write_certificate(self, name='keys/asterisk.pem'):
        return self.write_host(name, 'fixture certificate\n')

    def test_certificate_check_passes_when_every_certificate_is_readable_by_asterisk(self):
        self.write_certificate()
        self.assertIsNone(mod.check_dtls_certificate('root-secret'))
        self.assertEqual([call[0] for call in mod.mysql.call_args_list], [
            # The users table is the Desk's own database; the certificate rows live in asterisk.sip,
            # so that query names no database.
            (USERS_SQL, 'root-secret', 'myteldesk'),
            ("SELECT data FROM asterisk.sip WHERE keyword='dtls_cert_file' AND id IN ('1','6002');", 'root-secret')])
        # Both extensions name one certificate: one probe, as the asterisk user, never as root.
        self.run.assert_called_once_with(['runuser', '-u', 'asterisk', '--', 'test', '-r', CERTIFICATE], check=False)

    def test_certificate_check_fails_when_asterisk_cannot_read(self):
        self.write_certificate()
        self.run.return_value = SimpleNamespace(returncode=1, stdout='', stderr='Permission denied')
        with self.assertRaisesRegex(RuntimeError, re.escape(CERTIFICATE) + ' is not readable by the asterisk user'):
            mod.check_dtls_certificate('root-secret')
        self.run.assert_called_once_with(['runuser', '-u', 'asterisk', '--', 'test', '-r', CERTIFICATE], check=False)

    def test_certificate_check_fails_when_the_file_is_missing(self):
        # Nothing in the tree: the existence test answers before any command runs.
        with self.assertRaisesRegex(RuntimeError, 'DTLS certificate ' + re.escape(CERTIFICATE) + ' does not exist'):
            mod.check_dtls_certificate('root-secret')
        mod.run.assert_not_called()

    def test_certificate_check_fails_on_a_relative_path(self):
        # A value from the PBX database that is not absolute never reaches the command line.
        self.write_certificate()
        self.mysql.side_effect = ['1\n', 'asterisk.pem\n']
        with self.assertRaisesRegex(RuntimeError, r'DTLS certificate path asterisk\.pem of a Desk extension is not absolute'):
            mod.check_dtls_certificate('root-secret')
        mod.run.assert_not_called()

    def test_certificate_check_checks_the_default_and_warns_when_no_extension_sets_one(self):
        self.write_certificate()
        self.mysql.side_effect = ['1\n', '']
        warning = mod.check_dtls_certificate('root-secret')
        self.assertIn('no active Desk extension sets dtls_cert_file', warning)
        self.run.assert_called_once_with(['runuser', '-u', 'asterisk', '--', 'test', '-r', CERTIFICATE], check=False)

    def test_certificate_check_without_an_active_extension_checks_the_default_only(self):
        self.write_certificate()
        self.mysql.side_effect = ['']
        warning = mod.check_dtls_certificate('root-secret')
        self.assertIn('no active Desk extension sets dtls_cert_file', warning)
        # No active extension: the PBX table is not even asked.
        self.assertEqual(mod.mysql.call_count, 1)
        self.run.assert_called_once_with(['runuser', '-u', 'asterisk', '--', 'test', '-r', CERTIFICATE], check=False)

    def test_certificate_check_uses_the_desk_database_name(self):
        self.write_certificate()
        self.mysql.side_effect = ['6002\n', CERTIFICATE + '\n']
        self.assertIsNone(mod.check_dtls_certificate('root-secret', database='OpDesk'))
        self.assertEqual([call[0] for call in mod.mysql.call_args_list], [
            (USERS_SQL, 'root-secret', 'OpDesk'),
            (CERTIFICATES_SQL.format("'6002'"), 'root-secret')])

    def test_certificate_check_ignores_non_numeric_extensions(self):
        # "admin" is a Desk sign-in name without a number; it never enters the SQL statement.
        self.write_certificate()
        self.mysql.side_effect = ['1\nadmin\n', CERTIFICATE + '\n']
        self.assertIsNone(mod.check_dtls_certificate('root-secret'))
        self.assertEqual(mod.mysql.call_args_list[1][0], (CERTIFICATES_SQL.format("'1'"), 'root-secret'))

    def test_certificate_check_probes_each_distinct_certificate_once_in_a_fixed_order(self):
        other = '/etc/asterisk/keys/desk-6002.pem'
        self.write_certificate(); self.write_certificate('keys/desk-6002.pem')
        self.mysql.side_effect = ['1\n6002\n', '\n'.join([other, CERTIFICATE, other]) + '\n']
        self.assertIsNone(mod.check_dtls_certificate('root-secret'))
        self.assertEqual([call[0][0] for call in self.run.call_args_list], [
            ['runuser', '-u', 'asterisk', '--', 'test', '-r', CERTIFICATE],
            ['runuser', '-u', 'asterisk', '--', 'test', '-r', other]])
        self.assertEqual([call[1] for call in self.run.call_args_list], [{'check': False}] * 2)

    def test_certificate_check_names_the_certificate_that_asterisk_cannot_read(self):
        other = '/etc/asterisk/keys/desk-6002.pem'
        self.write_certificate(); self.write_certificate('keys/desk-6002.pem')
        self.mysql.side_effect = ['1\n6002\n', '\n'.join([other, CERTIFICATE]) + '\n']
        self.run.side_effect = lambda argv, **_kwargs: SimpleNamespace(returncode=int(argv[-1] == other), stdout='', stderr='')
        with self.assertRaisesRegex(RuntimeError, re.escape(other) + ' is not readable by the asterisk user') as raised:
            mod.check_dtls_certificate('root-secret')
        # The reason names the file, never the database password.
        self.assertNotIn('root-secret', str(raised.exception))
        self.assertEqual(self.run.call_count, 2)


MANAGER_SETTINGS = 'Global Settings:\n----------------\n  Manager (AMI):             Yes    \n  Web Manager (AMI/HTTP):    No\n'
MANAGER_USER = ('          username: mytellpbx_opdesk\n'
                '            secret: <Set>\n'
                '               ACL: yes\n'
                '         read perm: system,call,log,verbose,command,agent,user,config,dtmf,reporting,cdr,dialplan\n'
                '        write perm: system,call,agent,user,config,command,originate\n'
                '   displayconnects: no\n'
                'allowmultiplelogin: yes\n'
                '         Variables:\n')
WRITE_CLASSES = 'system,call,agent,user,config,command,originate'
CUSTOM_FILE = '/etc/asterisk/pjsip_custom.conf'


class SidecarCheckTests(FakeHost):
    """The sidecar provisioning needs: a writable and loaded pjsip_custom.conf, and the AMI command class."""

    def setUp(self):
        FakeHost.setUp(self)
        self.translate()
        self.values = {'AMI_USERNAME': 'mytellpbx_opdesk', 'AMI_SECRET': 's' * 48}

    def asterisk(self, settings=MANAGER_SETTINGS, user=MANAGER_USER, exit_code=0):
        """The two read-only console answers; any other command fails the test."""
        def command(argv, *args, **kwargs):
            self.assertEqual(argv[:2], ['asterisk', '-rx'], argv)
            text = {'manager show settings': settings, 'manager show user ' + self.values['AMI_USERNAME']: user}[argv[2]]
            return SimpleNamespace(returncode=exit_code, stdout=text, stderr='')
        self.run.side_effect = command

    def test_has_include_recognises_the_issabel_forms(self):
        self.assertTrue(mod.has_include('[general]\n#include pjsip_custom.conf\n', 'pjsip_custom.conf'))
        self.assertTrue(mod.has_include('#try include "/etc/asterisk/pjsip_custom.conf"', 'pjsip_custom.conf'))
        # The optional-include directive in its glued spelling, and a comment that merely looks like it.
        self.assertTrue(mod.has_include('#tryinclude pjsip_custom.conf\n', 'pjsip_custom.conf'))
        for text in ('#include pjsip_custom_post.conf', ';#include pjsip_custom.conf', '#try include pjsip_custom_post.conf'):
            with self.subTest(text=text):
                self.assertFalse(mod.has_include(text, 'pjsip_custom.conf'))
        with self.assertRaises(ValueError):
            mod.has_include('#include pjsip_custom.conf', '../pjsip_custom.conf')

    def test_custom_file_check_passes_when_included_and_writable(self):
        self.write_host('pjsip_custom.conf', '; custom\n')
        self.write_host('pjsip.conf', '[general]\n#include pjsip_additional.conf\n#try include pjsip_custom.conf\n')
        self.assertIsNone(mod.check_pjsip_custom_writable())
        # One read-only probe as the asterisk user: the identity that owns, or belongs to the group of,
        # an asterisk:asterisk 0640 file. Run as root, test -w would answer for the wrong user.
        self.run.assert_called_once_with(['runuser', '-u', 'asterisk', '--', 'test', '-w', CUSTOM_FILE], check=False)

    def test_custom_file_check_fails_when_missing_not_included_or_read_only(self):
        main = self.write_host('pjsip.conf', '[general]\n#include pjsip_additional.conf\n#include pjsip_custom_post.conf\n')
        without = '/etc/asterisk/pjsip.conf does not include pjsip_custom.conf; browser sidecar endpoints would not be loaded'
        for case, reason in (('missing', '/etc/asterisk/pjsip_custom.conf does not exist; browser sidecar endpoints cannot be added'),
                             ('no pjsip.conf', without),
                             ('not included', without),
                             ('read-only', '/etc/asterisk/pjsip_custom.conf is not writable by the asterisk user')):
            with self.subTest(case=case):
                # From the second case on the custom file exists; only what the case names is wrong.
                if case == 'no pjsip.conf': main.unlink()
                if case != 'missing': self.write_host('pjsip_custom.conf', '; custom\n')
                if case == 'not included': main = self.write_host('pjsip.conf', '[general]\n#include pjsip_custom_post.conf\n')
                if case == 'read-only':
                    self.write_host('pjsip.conf', '[general]\n#include pjsip_additional.conf\n#try include pjsip_custom.conf\n')
                    self.run.return_value = SimpleNamespace(returncode=1, stdout='', stderr='')
                with self.assertRaisesRegex(RuntimeError, re.escape(reason)):
                    mod.check_pjsip_custom_writable()
                if case == 'read-only':
                    self.run.assert_called_once_with(['runuser', '-u', 'asterisk', '--', 'test', '-w', CUSTOM_FILE], check=False)
                else:
                    # The files alone answer: no command runs for a file that cannot hold the sidecar endpoints.
                    mod.run.assert_not_called()

    def test_ami_check_passes_with_the_command_write_class(self):
        self.asterisk()
        self.assertIsNone(mod.check_ami_pjsip_reload(self.values))
        # The account is the one named in the Desk environment; nothing is reloaded, the secret is not used.
        self.assertEqual([call[0][0] for call in self.run.call_args_list], [
            ['asterisk', '-rx', 'manager show settings'], ['asterisk', '-rx', 'manager show user mytellpbx_opdesk']])
        self.assertEqual([call[1] for call in self.run.call_args_list], [{'check': False}] * 2)
        for call in self.run.call_args_list:
            for element in call[0][0]:
                self.assertNotIn('reload', element)
                self.assertNotIn(self.values['AMI_SECRET'], element)

    def test_ami_check_passes_with_the_all_write_class(self):
        self.asterisk(user=MANAGER_USER.replace('write perm: ' + WRITE_CLASSES, 'write perm: all'))
        self.assertIsNone(mod.check_ami_pjsip_reload(self.values))

    def test_ami_check_fails_without_the_command_class(self):
        # command is in the read perm line of this listing: only the write classes decide.
        self.asterisk(user=MANAGER_USER.replace('write perm: ' + WRITE_CLASSES, 'write perm: system,call,agent,user'))
        with self.assertRaisesRegex(RuntimeError, 'AMI account mytellpbx_opdesk lacks the command write class needed to reload PJSIP '
                                                r'\(write perm: system, call, agent, user\)') as raised:
            mod.check_ami_pjsip_reload(self.values)
        self.assertNotIn(self.values['AMI_SECRET'], str(raised.exception))
        self.assertEqual(self.run.call_count, 2)

    def test_ami_check_fails_for_an_unknown_account_or_a_disabled_manager(self):
        self.asterisk(user='There is no manager called mytellpbx_opdesk\n')
        with self.subTest(case='unknown account'), self.assertRaisesRegex(RuntimeError, 'AMI account mytellpbx_opdesk is not configured in Asterisk'):
            mod.check_ami_pjsip_reload(self.values)
        for case, settings, exit_code in (('disabled manager', MANAGER_SETTINGS.replace('Yes', 'No'), 0),
                                          ('the console does not answer', '', 1)):
            with self.subTest(case=case):
                self.run.reset_mock()
                self.asterisk(settings=settings, exit_code=exit_code)
                with self.assertRaisesRegex(RuntimeError, 'Asterisk AMI is not enabled for the local manager'):
                    mod.check_ami_pjsip_reload(self.values)
                # The settings alone answer: the account is never looked up.
                self.assertEqual([call[0][0] for call in self.run.call_args_list], [['asterisk', '-rx', 'manager show settings']])

    def test_ami_check_refuses_an_account_name_that_is_not_a_plain_name(self):
        # The name becomes part of an asterisk -rx command line: anything but a plain name is refused,
        # unread and unechoed, before any command runs.
        self.asterisk()
        for name in ('x\nreload', '', 'desk account', 'a;reload', 'x' * 65, 'ünicode'):
            with self.subTest(name=name), self.assertRaisesRegex(RuntimeError, r'^AMI_USERNAME in the Desk environment is not a plain AMI account name$'):
                mod.check_ami_pjsip_reload(dict(self.values, AMI_USERNAME=name))
            mod.run.assert_not_called()
        with self.subTest(case='no AMI_USERNAME at all'), self.assertRaisesRegex(RuntimeError, '^AMI_USERNAME in the Desk environment is not a plain AMI account name$'):
            mod.check_ami_pjsip_reload({'AMI_SECRET': 's' * 48})
        mod.run.assert_not_called()


PJSIP_MODULE = 'res_pjsip_transport_websocket'
PJSIP_SHOW = ['asterisk', '-rx', 'module show like ' + PJSIP_MODULE + '.so']
CHAN_SIP_SHOW = ['asterisk', '-rx', 'module show like chan_sip.so']
CHAN_SIP_MESSAGE = ('chan_sip (the old SIP driver) serves the SIP WebSocket; the browser phone cannot register. '
                    'Run the MytelDesk installer again: it hands the WebSocket to PJSIP')
NOT_LOADED_MESSAGE = 'res_pjsip_transport_websocket is not loaded; the browser phone cannot register over the WebSocket'


def module_table(*rows):
    """`module show like` output: the header, one row per (module, status), and the count line."""
    header = 'Module                         Description                              Use Count    Status      Support Level\n'
    return (header + ''.join('{:<30} {:<40} {:<8} {:<11} core\n'.format(name, 'Fixture module description', 0, status) for name, status in rows)
            + '{} modules loaded\n'.format(len(rows)))


class SipWebsocketServerCheckTests(FakeHost):
    """The SIP WebSocket must be served by PJSIP's transport: a 101 on the path does not tell which module answered."""

    def asterisk(self, *rows):
        """`module show like <pattern>` answers with the rows whose module name contains the pattern; anything else fails the test."""
        def command(argv, *args, **kwargs):
            self.assertEqual(argv[:2], ['asterisk', '-rx'], argv)
            self.assertTrue(argv[2].startswith('module show like '), argv)
            pattern = argv[2][len('module show like '):]
            return SimpleNamespace(returncode=0, stdout=module_table(*[row for row in rows if pattern in row[0]]), stderr='')
        self.run.side_effect = command

    def test_a_running_transport_passes_with_one_look_at_the_module_table(self):
        self.asterisk((PJSIP_MODULE + '.so', 'Running'), ('chan_sip.so', 'Running'))
        self.assertIsNone(mod.check_sip_websocket_server())
        self.run.assert_called_once_with(PJSIP_SHOW, check=False)

    def test_chan_sip_with_the_websocket_is_named_and_the_operator_sent_to_the_installer(self):
        # The owner's host: the transport is loaded but declined (not running) while chan_sip runs.
        self.asterisk((PJSIP_MODULE + '.so', 'Not Running'), ('chan_sip.so', 'Running'))
        with self.assertRaises(RuntimeError) as raised:
            mod.check_sip_websocket_server()
        self.assertEqual(str(raised.exception), CHAN_SIP_MESSAGE)
        self.assertEqual([call[0][0] for call in self.run.call_args_list], [PJSIP_SHOW, CHAN_SIP_SHOW])
        self.assertEqual([call[1] for call in self.run.call_args_list], [{'check': False}] * 2)

    def test_a_transport_that_is_not_in_the_table_is_reported_as_not_loaded(self):
        # chan_sip is not loaded either: nothing serves the WebSocket, declined or absent.
        for rows in ((), ((PJSIP_MODULE + '.so', 'Not Running'),), (('res_pjsip.so', 'Running'),)):
            with self.subTest(rows=rows):
                self.run.reset_mock(); self.asterisk(*rows)
                with self.assertRaises(RuntimeError) as raised:
                    mod.check_sip_websocket_server()
                self.assertEqual(str(raised.exception), NOT_LOADED_MESSAGE)
                self.assertEqual([call[0][0] for call in self.run.call_args_list], [PJSIP_SHOW, CHAN_SIP_SHOW])

    def test_a_console_that_does_not_answer_fails_the_check(self):
        self.run.return_value = SimpleNamespace(returncode=1, stdout='', stderr='Unable to connect to remote asterisk')
        with self.assertRaisesRegex(RuntimeError, 'module show like ' + PJSIP_MODULE + r'\.so.*exit 1'):
            mod.check_sip_websocket_server()
        self.assertEqual(self.run.call_count, 1)


class ChanSipJitterbufferCheckTests(FakeHost):
    """The jitter buffer of chan_sip is the administrator's setting: the doctor reads it and advises, nothing more."""

    # `sip show settings` on the owner's Asterisk 18: a fixed buffer of 20 ms, forced on every call.
    SIP_SETTINGS = ('  Jitterbuffer enabled:   Yes\n  Jitterbuffer forced:    Yes\n  Jitterbuffer max size:  20\n'
                    '  Jitterbuffer resync:    30\n  Jitterbuffer impl:      fixed\n  Jitterbuffer log:       Yes\n')
    ISSABEL_DEFAULTS = SIP_SETTINGS.replace('Yes', 'No').replace('max size:  20', 'max size:  200').replace('resync:    30', 'resync:  1000')

    def asterisk(self, rows, sip_settings=SIP_SETTINGS, console_fails=False):
        """`module show like` answers with the rows whose module name contains the pattern; `sip show settings` answers with the given text or fails."""
        def command(argv, *args, **kwargs):
            self.assertEqual(argv[:2], ['asterisk', '-rx'], argv)
            if argv[2] == 'sip show settings':
                if console_fails: return SimpleNamespace(returncode=1, stdout='', stderr='Unable to connect to remote asterisk')
                return SimpleNamespace(returncode=0, stdout=sip_settings, stderr='')
            self.assertTrue(argv[2].startswith('module show like '), argv)
            pattern = argv[2][len('module show like '):]
            return SimpleNamespace(returncode=0, stdout=module_table(*[row for row in rows if pattern in row[0]]), stderr='')
        self.run.side_effect = command

    def test_chan_sip_not_loaded_passes_without_reading_its_settings(self):
        self.asterisk(((PJSIP_MODULE + '.so', 'Running'),))
        self.assertIsNone(mod.check_chan_sip_jitterbuffer())
        self.assertEqual([call[0][0] for call in self.run.call_args_list], [CHAN_SIP_SHOW])

    def test_a_forced_fixed_buffer_without_room_is_named_with_its_values(self):
        self.asterisk((('chan_sip.so', 'Running'),))
        warning = mod.check_chan_sip_jitterbuffer()
        self.assertIn('chan_sip forces a fixed jitter buffer of 20 ms on every call', warning)
        self.assertIn('jbimpl=adaptive', warning)
        self.assertEqual([call[0][0] for call in self.run.call_args_list], [CHAN_SIP_SHOW, ['asterisk', '-rx', 'sip show settings']])
        # Read-only: the check is a warning to the administrator and never a failed check.
        self.assertIsInstance(warning, str)

    def test_the_issabel_defaults_and_an_adaptive_buffer_pass(self):
        for settings in (self.ISSABEL_DEFAULTS, self.SIP_SETTINGS.replace('impl:      fixed', 'impl:      adaptive'),
                         self.SIP_SETTINGS.replace('max size:  20', 'max size:  200'), self.SIP_SETTINGS.replace('forced:    Yes', 'forced:    No')):
            with self.subTest(settings=settings.splitlines()[2]):
                self.run.reset_mock(); self.asterisk((('chan_sip.so', 'Running'),), sip_settings=settings)
                self.assertIsNone(mod.check_chan_sip_jitterbuffer())

    def test_a_console_that_does_not_answer_warns_and_never_fails(self):
        self.asterisk((('chan_sip.so', 'Running'),), console_fails=True)
        self.assertRegex(mod.check_chan_sip_jitterbuffer(), r"not read: .*sip show settings.*exit 1")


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
