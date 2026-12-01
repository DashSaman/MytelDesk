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
