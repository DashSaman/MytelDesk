"""The SIP WebSocket moves from chan_sip to PJSIP: the installer against an isolated filesystem and a fake Asterisk.

On Issabel 5 both chan_sip (websocket_enabled=yes, the line Issabel writes) and res_pjsip_transport_websocket
register the `sip` sub-protocol, and the browser phone, whose endpoint is a PJSIP one, only registers when
PJSIP has it. The fake Asterisk keeps the module table, chan_sip's configuration (read from the files of the
fixture tree at every reload, as chan_sip does) and the owner of the sub-protocol, so every test proves the
end state and not only the commands. No host command, database or network is reached.
"""
import contextlib
import importlib.util
import io
import json
import os
from pathlib import Path
import re
import stat
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest import mock

spec = importlib.util.spec_from_file_location('install_sip_websocket', Path(__file__).resolve().parents[1] / 'installer/install.py')
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

PJSIP = 'res_pjsip_transport_websocket'
SHOW = 'module show like ' + PJSIP + '.so'
SHOW_CHAN_SIP = 'module show like chan_sip.so'
LOAD = 'module load ' + PJSIP + '.so'
UNLOAD = 'module unload ' + PJSIP + '.so'
SIP_RELOAD = 'sip reload'
COUNT = 'core show channels count'
UPTIME = 'core show uptime'
RESTART = 'core restart when convenient'
CANCEL = 'core cancel shutdown'
PHONES_SQL = "SELECT s.id, s.data FROM asterisk.sip s LEFT JOIN asterisk.devices d ON d.id = s.id WHERE (d.id IS NULL OR d.tech = 'sip') AND s.keyword = 'transport';"
MODULE_HEADER = 'Module                         Description                              Use Count    Status      Support Level\n'
BEGIN = '; BEGIN MytellDesk browser phone (PJSIP serves the SIP WebSocket; do not edit inside this block)'
END = '; END MytellDesk browser phone'
BLOCK = BEGIN + '\nwebsocket_enabled=no\n' + END + '\n'
FOREIGN = '# written by hand\nallowguest=no\n'
PROMISE = 'No Asterisk restart or test call was performed. Use myteldesk doctor for diagnostics.'
AGAIN = ('Installed again on the database, the users and the secrets the uninstall retained; '
         'the database as it was before is backed up under /etc/myteldesk/backups.')
MOVED = 'PJSIP now serves the SIP WebSocket (chan_sip had it; websocket_enabled=no added to /etc/asterisk/sip_general_custom.conf)'
DURABLE = ('PJSIP already serves the SIP WebSocket; websocket_enabled=no was added to /etc/asterisk/sip_general_custom.conf, '
           'so the next Asterisk restart keeps it with PJSIP. Nothing was loaded or reloaded for the WebSocket.')
# What a removal says on a host where this installation never moved the WebSocket: the block goes, nothing live changes.
UNTOUCHED = ("Removed the Desk's chan_sip block from /etc/asterisk/sip_general_custom.conf; this installation never handed the SIP "
             "WebSocket to PJSIP, so nothing was unloaded or reloaded and PJSIP keeps serving it.")
HEALTHY = 'Already installed and healthy. URL: https://pbx.example/MytellDesk/'
# A run of the same release checks the release, the private runtime and the voice analysis before it answers.
CHECKS = ['[1/10] Verifying MytelDesk release and PBX prerequisites',
          '[2/10] Installing checksum-pinned private Node runtime',
          '[3/10] Provisioning and verifying automatic CPU voice analysis']
RELOADED = 'chan_sip was reloaded to hand the WebSocket to PJSIP: a configuration reload, not a restart; its phones stayed registered.'
REMOVED = ("Removed the Desk's chan_sip block from /etc/asterisk/sip_general_custom.conf; the PJSIP WebSocket transport was unloaded "
           "and chan_sip reloaded, so chan_sip serves the SIP WebSocket again.")
# Issabel's chan_sip layout: the generated general settings first, the operator's custom file after them.
CHAN_SIP_FILES = {
    '/etc/asterisk/sip.conf': '[general]\n#include sip_general_additional.conf\n#include sip_general_custom.conf\n'
                              '#include sip_additional.conf\n#include sip_custom.conf\n#include sip_custom_post.conf\n'
                              '#include sip_registrations_custom.conf\n#include sip_registrations.conf\n',
    '/etc/asterisk/sip_general_additional.conf': '; written by Issabel\nwebsocket_enabled=yes\n',
}


def bytes_of(text):
    """The file content the fixture writes: LF on every platform, as on the PBX."""
    return text.encode('utf-8')


def pending_warning(output):
    """True when the doctor's output warns that Asterisk has not restarted since the Desk asked it to."""
    return any(line.startswith('WARN: sip_websocket_server \u2014 Asterisk has not restarted since ') for line in output.splitlines())


def pointer_is_symlink(path):
    """The Windows fixture has no symlinks: its fake release pointer is a plain file named current.

    It answers is_symlink() like the symlink it stands for, for the length of one installer call.
    """
    return path.name == 'current' and path.exists()


class FakeAsterisk:
    """The part of Asterisk the installer meets here: the module table, chan_sip's configuration, the `sip` sub-protocol."""

    def __init__(self, asterisk_dir):
        self.directory = asterisk_dir
        self.modules = {}             # resource name -> what the module table says
        self.owner = None             # 'chan_sip' or 'pjsip': who registered the `sip` sub-protocol
        self.chan_sip_websocket = False   # chan_sip's websocket_enabled as it loaded it
        self.transport_rows = ''      # the answer to the transport query of Issabel's sip table
        self.fail = set()             # console commands that fail
        self.decline = False          # the transport cannot start, whatever chan_sip does
        self.reloads = []             # sip_general_custom.conf as it was at every `sip reload`
        self.settings = None          # what `sip show settings` prints; a console line that is not a jitter setting when None
        self.reload_after = None      # a number: console commands that pass before chan_sip's monitor thread carries a `sip reload` out
        self.pending = None           # a `sip reload` the monitor thread has not carried out yet
        self.channel_script = []      # active channels `core show channels count` answers, in order; 0 once the list is used up
        self.uptime = 'System uptime: 2 weeks, 1 day, 18 hours, 5 minutes, 23 seconds\n'   # what `core show uptime` says
        self.restarts = 0             # how often Asterisk was asked to restart when convenient
        self.cancels = 0              # how often that request was cancelled

    def chan_sip_serves(self):
        """The owner's host: chan_sip won the WebSocket; the transport is loaded, but declined, so not running."""
        self.modules = {PJSIP + '.so': 'Not Running', 'chan_sip.so': 'Running'}
        self.owner, self.chan_sip_websocket = 'chan_sip', True

    def pjsip_serves(self, chan_sip=True):
        """A host where PJSIP registered first: chan_sip's attempt is ignored and the block is not needed."""
        self.modules = {PJSIP + '.so': 'Running'}
        if chan_sip: self.modules['chan_sip.so'] = 'Running'
        self.owner, self.chan_sip_websocket = 'pjsip', False

    def nothing_serves(self):
        """chan_sip is not loaded and the transport is loaded, but declined."""
        self.modules = {PJSIP + '.so': 'Not Running'}
        self.owner, self.chan_sip_websocket = None, False

    def custom(self):
        path = self.directory / 'sip_general_custom.conf'
        return path.read_bytes().decode('utf-8', 'replace') if path.is_file() else None

    def websocket_enabled(self):
        """websocket_enabled as chan_sip's files state it: the include that comes later wins."""
        value = 'no'
        for name in ('sip_general_additional.conf', 'sip_general_custom.conf'):
            path = self.directory / name
            text = path.read_bytes().decode('utf-8', 'replace') if path.is_file() else ''
            for line in text.splitlines():
                found = re.match(r'\s*websocket_enabled\s*=\s*(\S+)', line)
                if found: value = found.group(1).lower()
        return value == 'yes'

    def answer(self, command):
        """(stdout, exit code) of `asterisk -rx <command>`."""
        # The monitor thread of chan_sip carries an asked-for reload out while other console commands come in.
        if self.pending is not None:
            if self.pending > 0: self.pending -= 1
            else: self.pending = None; self.reload_chan_sip()
        if command in self.fail: return 'fixture: the command failed\n', 1
        if command.startswith('module show like '):
            pattern = command[len('module show like '):]
            names = sorted(name for name in self.modules if pattern in name)
            table = ''.join('{:<30} {:<40} {:<8} {:<11} core\n'.format(name, 'Fixture module description', 0, self.modules[name]) for name in names)
            return MODULE_HEADER + table + '{} modules loaded\n'.format(len(names)), 0
        if command == LOAD:
            # Another module holds the sub-protocol: the transport declines and stays in the table, not running.
            if self.decline or self.owner == 'chan_sip':
                if PJSIP + '.so' in self.modules: self.modules[PJSIP + '.so'] = 'Not Running'
                return '', 0
            self.modules[PJSIP + '.so'], self.owner = 'Running', 'pjsip'
            return '', 0
        if command == UNLOAD:
            self.modules.pop(PJSIP + '.so', None)
            if self.owner == 'pjsip': self.owner = None
            return '', 0
        if command == SIP_RELOAD:
            self.reloads.append(self.custom())
            if 'chan_sip.so' not in self.modules:
                return "No such command 'sip reload' (type 'core show help sip reload' for other possible commands)\n", 1
            if self.reload_after is None: return self.reload_chan_sip()
            # `sip reload` only sets a flag; the monitor thread of chan_sip reloads some console commands later.
            self.pending = self.reload_after
            return '', 0
        if command == COUNT:
            channels = self.channel_script.pop(0) if self.channel_script else 0
            return '{} active channels\n{} active calls\n'.format(channels, channels), 0
        if command == UPTIME: return self.uptime, 0
        if command == RESTART:
            self.restarts += 1
            return 'Waiting for inactivity to perform restart', 0
        if command == CANCEL:
            self.cancels += 1
            return 'Restart cancelled', 0
        if command == 'sip show settings':
            return self.settings or 'Manager (AMI): Yes', 0
        return 'Manager (AMI): Yes', 0

    def reload_chan_sip(self):
        """What the monitor thread of chan_sip does for a reload: takes or releases the `sip` sub-protocol as its files say."""
        enabled = self.websocket_enabled()
        if enabled and not self.chan_sip_websocket:
            # chan_sip registers the sub-protocol unless another module holds it; then the error is ignored.
            if self.owner != 'pjsip': self.owner = 'chan_sip'
            self.chan_sip_websocket = True
        elif not enabled and self.chan_sip_websocket:
            if self.owner == 'chan_sip': self.owner = None
            self.chan_sip_websocket = False
        return '', 0


class SipWebSocketFlow(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix='myteldesk-sip-websocket-'); self.addCleanup(self.tmp.cleanup)
        self.home = Path(self.tmp.name); self.host = self.home / 'host'; self.root = self.home / 'app'; self.config = self.home / 'config'; self.data = self.home / 'data'
        self.bundle = self.home / 'bundle'; (self.bundle / 'backend').mkdir(parents=True)
        (self.bundle / 'backend/schema.sql').write_text('CREATE TABLE IF NOT EXISTS users (id INT);')
        self.manifest = {'schema': 1, 'version': '1.2.1', 'source_tree': 'a' * 40}
        self.values = {'DB_PASSWORD': 'd' * 48, 'JWT_SECRET': 'j' * 48, 'AMI_SECRET': 'm' * 48, 'CUSTOM_SETTING': 'preserve'}
        self.vad = {'VAD_PYTHON': '/opt/myteldesk/runtime/vad/ready/bin/python', 'VAD_MODEL_PATH': '/opt/myteldesk/runtime/vad/model.onnx', 'VAD_MODEL_SHA256': 'b' * 64}
        real_path = Path

        def translated(value):
            if isinstance(value, real_path): return value
            text = os.fspath(value)
            if text.startswith(('/etc/', '/opt/opdesk', '/opt/OpDesk', '/usr/local/sbin/', '/run/')):
                return self.host / text.lstrip('/')
            return real_path(value)
        self.path = translated
        files = [('/etc/os-release', 'ID=rocky\nVERSION_ID=8.10\n'), ('/etc/issabel.conf', 'mysqlrootpwd=fake\n'),
                 ('/etc/asterisk/manager.conf', '[general]\nenabled=yes\n#include manager_custom.conf\n'),
                 ('/etc/asterisk/manager_custom.conf', '; keep native manager accounts\n')] + sorted(CHAN_SIP_FILES.items())
        for name, text in files:
            path = translated(name); path.parent.mkdir(parents=True, exist_ok=True); path.write_bytes(bytes_of(text))
        translated('/etc/httpd/conf.d').mkdir(parents=True)
        self.custom = translated('/etc/asterisk/sip_general_custom.conf'); self.custom.write_bytes(bytes_of(FOREIGN))
        self.unit = translated('/etc/systemd/system/myteldesk.service'); self.proxy = translated('/etc/httpd/conf.d/myteldesk.conf'); self.ami = translated('/etc/asterisk/manager_myteldesk.conf')
        self.env = self.config / 'myteldesk.env'; self.state_file = self.config / 'installation.json'
        self.calls = []; self.sql = []
        self.pbx = FakeAsterisk(translated('/etc/asterisk'))

        def command(argv, *args, **kwargs):
            self.calls.append(argv)
            text, code = '', 0
            if argv[:2] == ['asterisk', '-V']: text = 'Asterisk 18.23.1'
            elif argv[:2] == ['httpd', '-M']: text = 'proxy_module\nproxy_http_module\nproxy_wstunnel_module'
            elif argv[:2] == ['asterisk', '-rx']: text, code = self.pbx.answer(argv[2])
            elif '-e' in argv: text = '$2b$12$' + 'x' * 53
            return SimpleNamespace(stdout=text, returncode=code, stderr='')

        # The Desk database of the fixture has its tables and one active administrator: the application check reads it.
        self.desk_database = {'SHOW TABLES;': 'users\n', "SELECT COUNT(*) FROM users WHERE is_active=1 AND role='admin';": '1'}

        def database(sql, password, name=None):
            self.sql.append((sql, password))
            if sql == PHONES_SQL: return self.pbx.transport_rows
            return self.desk_database.get(sql, '')

        def node(_bundle):
            path = self.root / 'runtime/node/bin/node'; path.parent.mkdir(parents=True, exist_ok=True); path.write_text('fake-node'); return path
        self.real_verify_app = mod.verify_app
        patches = [mock.patch.object(mod, 'Path', side_effect=translated), mock.patch.object(mod, 'ROOT', self.root),
                   mock.patch.object(mod, 'CONFIG', self.config), mock.patch.object(mod, 'DATA', self.data),
                   mock.patch.object(mod, 'UNIT', self.unit), mock.patch.object(mod, 'PROXY', self.proxy), mock.patch.object(mod, 'AMI', self.ami),
                   mock.patch.object(mod, 'ENV', self.env), mock.patch.object(mod, 'STATE', self.state_file),
                   mock.patch.object(mod, 'verify_bundle', return_value=self.manifest), mock.patch.object(mod, 'root_owned'),
                   mock.patch.object(mod, 'ensure_runtime', side_effect=node), mock.patch.object(mod, 'run', side_effect=command),
                   mock.patch.object(mod, 'mysql', side_effect=database), mock.patch.object(mod, 'root_database_password', return_value='fake'),
                   mock.patch.object(mod, 'wait_health', return_value={'status': 'ok', 'ami_connected': True}),
                   mock.patch.object(mod, 'verify_app'), mock.patch.object(mod, 'verify_proxy'), mock.patch.object(mod, 'backup_database'),
                   mock.patch.object(mod, 'render_systemd', return_value='[Service]\nUser=asterisk\n'),
                   mock.patch.object(mod, 'render_apache', return_value='# own prefix only\n'),
                   mock.patch.object(mod, 'render_env', side_effect=lambda d: ''.join(k + '=' + str(v) + '\n' for k, v in sorted(d.items()))),
                   mock.patch.object(mod, 'read_state', side_effect=lambda: json.loads(self.state_file.read_text()) if self.state_file.exists() else None),
                   mock.patch.object(mod.os, 'chown', create=True),
                   mock.patch.object(mod.os, 'uname', return_value=SimpleNamespace(machine='x86_64'), create=True),
                   mock.patch.dict(sys.modules, {'pwd': SimpleNamespace(getpwnam=lambda _: SimpleNamespace(pw_uid=1000)),
                                                 'grp': SimpleNamespace(getgrnam=lambda _: SimpleNamespace(gr_gid=1000))})]
        if os.name == 'nt': patches.append(mock.patch.object(Path, 'symlink_to', lambda p, target, *a, **k: p.write_text(str(target))))
        for patch in patches: patch.start(); self.addCleanup(patch.stop)
        # Every doctor check but the new one is its own function; none of them reaches the host here.
        self.checks = {}
        for name in ('check_webrtc_http', 'check_webrtc_transport', 'check_sip_ws_upgrade', 'check_dtls_certificate', 'check_pjsip_custom_writable', 'check_ami_pjsip_reload', 'check_db_grants'):
            patch = mock.patch.object(mod, name, return_value=None, create=True)
            self.checks[name] = patch.start(); self.addCleanup(patch.stop)
        for name, value in [('ensure_vad', mock.Mock(return_value=self.vad)), ('doctor_vad', mock.Mock(return_value={'status': 'ok', 'engine': 'silero'}))]:
            patch = mock.patch.object(mod, name, value, create=True); patch.start(); self.addCleanup(patch.stop)
        self.recording = SimpleNamespace(record={'schema': 1, 'fixture': 'owned-module'}, intent={'fixture': 'module-intent'}, release='<fixture-release>',
                                         started=False, activate=mock.Mock(), doctor=mock.Mock(), before_restore=mock.Mock(), after_restore=mock.Mock(),
                                         remove=mock.Mock(), untouched=mock.Mock())

        def activate(_transaction, on_begin=None):
            self.recording.started = True
            self.recording.intent['started'] = True
            if on_begin: on_begin()
        self.recording.activate.side_effect = activate
        for name, value in [('prepare_recording_module', mock.Mock(return_value=self.recording)),
                            ('recording_from_intent', mock.Mock(return_value=self.recording)),
                            ('recording_for_restore', mock.Mock(return_value=self.recording)),
                            ('apply_native_recording', mock.Mock())]:
            patch = mock.patch.object(mod, name, value, create=True); patch.start(); self.addCleanup(patch.stop)
        # The transport is loaded again with a pause between attempts: no test waits, and four attempts are enough here.
        for patch in (mock.patch.object(mod.time, 'sleep', mock.Mock()), mock.patch.object(mod, 'WEBSOCKET_LOAD_ATTEMPTS', 4)):
            patch.start(); self.addCleanup(patch.stop)

    # ---- what the tests look at ----

    def put(self, text):
        self.custom.write_bytes(bytes_of(text))

    def text(self):
        return self.custom.read_bytes().decode('utf-8')

    @contextlib.contextmanager
    def written(self):
        """Every atomic write of the run, as calls of atomic() with (path, content, mode, uid, gid)."""
        with mock.patch.object(mod, 'atomic', wraps=mod.atomic) as atomic:
            yield atomic

    def block_writes(self, atomic):
        return [call for call in atomic.call_args_list if call[0][0] == self.custom]

    def run_install(self):
        """The installer's output; the error it stopped with, when it did, reaches the test."""
        output = io.StringIO()
        with mock.patch('sys.stdout', output):
            try: mod.install(self.bundle, 'https://pbx.example')
            except BaseException as error:
                error.output = output.getvalue()
                raise
        return output.getvalue()

    def run_uninstall(self):
        output = io.StringIO()
        with mock.patch('sys.stdout', output): mod.uninstall()
        return output.getvalue()

    def run_rollback(self):
        output = io.StringIO()
        with mock.patch('sys.stdout', output): mod.rollback()
        return output.getvalue()

    def run_doctor(self):
        """The doctor's output, and the error it ended with (None when every check passed)."""
        output, error = io.StringIO(), None
        with mock.patch('sys.stdout', output):
            try: mod.doctor()
            except RuntimeError as failure: error = failure
        return output.getvalue(), error

    def state(self):
        return json.loads(self.state_file.read_text())

    def env_values(self):
        """The Desk environment as the installer reads it back."""
        return mod.read_key_values(self.env)

    def asterisk(self):
        return [argv[2] for argv in self.calls if argv[:2] == ['asterisk', '-rx']]

    def position(self, argv):
        return next(index for index, call in enumerate(self.calls) if call == argv)

    def upgrade(self, version='1.2.2'):
        mod.verify_bundle.return_value = {'schema': 1, 'version': version, 'source_tree': 'c' * 40}

    def existing(self, version='1.2.0', tree='c' * 40):
        """An installed, running release that knows the browser phone: what an upgrade starts from."""
        self.config.mkdir(); self.root.mkdir(); self.data.mkdir()
        self.env.write_text(''.join(k + '=' + v + '\n' for k, v in self.values.items()))
        hashes = {}
        for path in [self.unit, self.proxy, self.ami, self.path('/usr/local/sbin/myteldesk')]:
            path.parent.mkdir(parents=True, exist_ok=True); path.write_text('original ' + path.name); hashes[str(path)] = mod.digest(path)
        release = self.root / 'releases/previous'; release.mkdir(parents=True)
        state = {'owner': 'MytelDesk', 'schema': 1, 'status': 'ready', 'version': version, 'tree': tree, 'release': str(release), 'node': '/private/node',
                 'public_url': 'https://pbx.example/MytellDesk/', 'owned_hashes': hashes}
        self.state_file.write_text(json.dumps(state)); return state

    def journal(self, key='last_journal'):
        return json.loads(Path(self.state()[key]).read_text())

    def backups(self):
        """The transaction directories the runs have left under /etc/myteldesk/backups."""
        parent = self.config / 'backups'
        return sorted(path.name for path in parent.iterdir()) if parent.is_dir() else []

    def ready_for_a_rerun(self):
        """An installed release that is the bundle's own, healthy: a run of the installer has nothing to install."""
        self.existing('1.2.1', 'a' * 40)
        with self.env.open('a') as stream:
            stream.write(''.join(key + '=' + value + '\n' for key, value in self.vad.items()))

    def no_websocket_report(self, output):
        """No line of the installer's report about the WebSocket: nothing was reloaded, loaded, written or warned."""
        return [line for line in output.splitlines() if line.startswith(('WARN', 'PJSIP now', 'PJSIP already', 'chan_sip was reloaded', 'Loaded the PJSIP'))]

    def pending_line(self):
        """The installer's WARN line about a restart an earlier run asked for and Asterisk has not carried out yet."""
        return ('WARN: Asterisk has not restarted since ' + mod.time.strftime('%Y-%m-%d %H:%M', mod.time.localtime(self.state()['sip_websocket_restart']))
                + ', when the PJSIP WebSocket transport was loaded into it; until it has, no request reaches a browser phone. It restarts by itself '
                'as soon as no call is up, or: asterisk -rx "core restart when convenient"')

    # ---- the install flow ----

    def test_the_steps_are_numbered_out_of_ten_and_the_run_ends_with_its_promise(self):
        self.pbx.chan_sip_serves()
        lines = self.run_install().splitlines()
        self.assertEqual(re.findall(r'^\[(\d+)/(\d+)\] (.+)$', '\n'.join(lines), re.M), [
            ('1', '10', 'Verifying MytelDesk release and PBX prerequisites'), ('2', '10', 'Installing checksum-pinned private Node runtime'),
            ('3', '10', 'Provisioning and verifying automatic CPU voice analysis'), ('4', '10', 'Preparing dedicated secrets and database grants'),
            ('5', '10', 'Adding isolated loopback-only AMI account'), ('6', '10', 'Making PJSIP the server of the SIP WebSocket'),
            ('7', '10', 'Configuring unprivileged service and scoped Apache proxy'), ('8', '10', 'Starting MytelDesk and checking database/AMI readiness'),
            ('9', '10', 'Activating Apache configuration'), ('10', '10', 'Installation verified: backend, database, Asterisk AMI and CPU voice analysis')])
        # The WebSocket step reports between its own step and the next; the closing lines stay as they were.
        self.assertEqual(lines[lines.index('[6/10] Making PJSIP the server of the SIP WebSocket') + 1:lines.index('[7/10] Configuring unprivileged service and scoped Apache proxy')],
                         [MOVED, RELOADED])
        # The closing lines: the verified step, the URL, the credentials of a first install, then the restart the
        # hand-over makes necessary (the transport had run in this Asterisk: it declined at its start) and its reasons.
        self.assertEqual(lines[-6:], ['[10/10] Installation verified: backend, database, Asterisk AMI and CPU voice analysis',
                                      'URL: https://pbx.example/MytellDesk/',
                                      'Administrator credentials: /etc/myteldesk/initial-admin.txt (root only). Read once and store securely.',
                                      mod.RESTART_WHY, mod.RESTART_HOW, mod.NO_TEST_CALL])
        # The request comes last, after everything was verified, and ends no call.
        self.assertEqual(self.asterisk()[-1:], [RESTART]); self.assertEqual(self.pbx.restarts, 1)

    def test_a_running_transport_with_chan_sip_loaded_gets_the_block_once_for_the_next_start(self):
        # PJSIP won the WebSocket this time and chan_sip failed to take the sub-protocol at load. The next
        # start loads whichever module comes first, so the block goes in; in memory nothing changes.
        self.pbx.pjsip_serves(); before = self.custom.stat()
        with self.written() as atomic:
            output = self.run_install()
        self.assertEqual(self.custom.read_bytes(), bytes_of(FOREIGN + BLOCK))
        self.assertEqual(self.block_writes(atomic)[0][0][1:], (bytes_of(FOREIGN + BLOCK), stat.S_IMODE(before.st_mode), before.st_uid, before.st_gid))
        # Two looks at the module table and one at the sip table; no reload, no load. The channel count is the
        # one look at the line before Issabel's apply at the end of the run.
        self.assertEqual(self.asterisk(), ['manager show settings', 'manager reload', SHOW, SHOW_CHAN_SIP, COUNT])
        self.assertEqual(self.pbx.reloads, [])
        self.assertEqual((self.pbx.modules, self.pbx.owner, self.pbx.chan_sip_websocket), ({PJSIP + '.so': 'Running', 'chan_sip.so': 'Running'}, 'pjsip', False))
        self.assertEqual(self.sql[-1], (PHONES_SQL, 'fake'))
        # A block that changed nothing live carries no takeover note; the state key follows the block.
        entry = next(entry for entry in self.journal() if entry['path'] == str(self.custom))
        self.assertNotIn('note', entry)
        self.assertEqual(self.state()['sip_websocket'], 'pjsip')
        self.assertIn(DURABLE, output.splitlines())
        for absent in ('WARN', 'PJSIP now serves', 'chan_sip was reloaded', 'Loaded the PJSIP'):
            self.assertNotIn(absent, output)
        # The same release again: the block is there, and nothing at all happens.
        self.calls.clear(); content, stamp, backups = self.custom.read_bytes(), self.custom.stat().st_mtime_ns, self.backups()
        output = self.run_install()
        self.assertEqual(self.custom.read_bytes(), content); self.assertEqual(self.custom.stat().st_mtime_ns, stamp)
        self.assertEqual(self.asterisk(), ['manager show settings', SHOW, SHOW_CHAN_SIP])
        self.assertNotIn(DURABLE, output); self.assertEqual(self.backups(), backups)

    def test_a_running_transport_with_the_block_already_there_does_nothing_at_all(self):
        self.put(FOREIGN + BLOCK); self.pbx.pjsip_serves()
        before, stamp = self.custom.read_bytes(), self.custom.stat().st_mtime_ns
        output = self.run_install()
        self.assertEqual(self.asterisk(), ['manager show settings', 'manager reload', SHOW, SHOW_CHAN_SIP, COUNT])
        self.assertEqual(self.custom.read_bytes(), before); self.assertEqual(self.custom.stat().st_mtime_ns, stamp)
        # The block answers before the sip table is asked.
        self.assertEqual([sql for sql, _ in self.sql if sql == PHONES_SQL], [])
        self.assertEqual(self.no_websocket_report(output), [])
        self.assertEqual(self.state()['sip_websocket'], 'pjsip')

    def test_a_running_transport_without_chan_sip_writes_nothing(self):
        # Nothing competes for the WebSocket once chan_sip is not loaded: a block would change nothing.
        self.pbx.pjsip_serves(chan_sip=False)
        output = self.run_install()
        self.assertEqual(self.asterisk(), ['manager show settings', 'manager reload', SHOW, SHOW_CHAN_SIP, COUNT])
        self.assertEqual(self.text(), FOREIGN)
        self.assertEqual([sql for sql, _ in self.sql if sql == PHONES_SQL], [])
        self.assertEqual(self.no_websocket_report(output), [])
        self.assertNotIn('sip_websocket', self.state())

    def test_a_chan_sip_phone_on_a_websocket_keeps_the_block_from_being_written_for_the_next_start(self):
        self.pbx.pjsip_serves(); self.pbx.transport_rows = '6001\tws\n'
        output = self.run_install()
        self.assertEqual(self.text(), FOREIGN)
        self.assertEqual(self.pbx.reloads, []); self.assertEqual(self.pbx.owner, 'pjsip')
        self.assertIn('WARN: chan_sip WebSocket phones exist (1); websocket_enabled=no was not written, so the next Asterisk restart may give '
                      'the SIP WebSocket back to chan_sip. PJSIP serves it now.', output.splitlines())
        self.assertNotIn('sip_websocket', self.state()); self.assertEqual(self.state()['status'], 'ready')

    def test_chan_sip_websocket_is_handed_to_pjsip(self):
        self.pbx.chan_sip_serves(); before = self.custom.stat()
        with self.written() as atomic:
            output = self.run_install()
        # The block is appended to what the file had, with the file's own mode and owner.
        self.assertEqual(self.custom.read_bytes(), bytes_of(FOREIGN + BLOCK))
        self.assertEqual(self.block_writes(atomic)[0][0][1:], (bytes_of(FOREIGN + BLOCK), stat.S_IMODE(before.st_mode), before.st_uid, before.st_gid))
        # The channel count is read first, then chan_sip was looked at, released the WebSocket, and the transport took it;
        # the Asterisk it was loaded into is read at the end of the run, after the one look at the line that precedes Issabel's
        # apply; the restart is asked for last.
        self.assertEqual(self.asterisk(), ['manager show settings', 'manager reload', SHOW, SHOW_CHAN_SIP, COUNT, SIP_RELOAD, LOAD, SHOW, COUNT, UPTIME, RESTART])
        self.assertEqual(self.pbx.reloads, [FOREIGN + BLOCK])
        self.assertEqual((self.pbx.modules, self.pbx.owner, self.pbx.chan_sip_websocket), ({PJSIP + '.so': 'Running', 'chan_sip.so': 'Running'}, 'pjsip', False))
        # chan_sip's phones were looked for in the table and in its files, through the installer's database access.
        self.assertEqual(self.sql[-1], (PHONES_SQL, 'fake')); self.assertEqual([sql for sql, _ in self.sql].count(PHONES_SQL), 1)
        # The state, the journal and the report of the run.
        state = self.state()
        self.assertEqual(state['sip_websocket'], 'pjsip'); self.assertEqual(state['status'], 'ready')
        self.assertEqual(state['owned_hashes'][str(self.custom)], mod.digest(self.custom))
        entry = next(entry for entry in self.journal() if entry['path'] == str(self.custom))
        self.assertEqual((Path(entry['before']).read_bytes(), entry['after']), (bytes_of(FOREIGN), mod.digest(self.custom)))
        self.assertEqual([line for line in output.splitlines() if line.startswith(('PJSIP now', 'chan_sip was'))], [MOVED, RELOADED])
        # The transport had declined at the start of this Asterisk (chan_sip had the sub-protocol), so it had run
        # before: the closing lines say why Asterisk is to restart, and the state keeps the moment of the request.
        self.assertIn(mod.NO_TEST_CALL, output.splitlines()); self.assertNotIn(PROMISE, output.splitlines())
        self.assertNotIn('WARN', output)
        self.assertIn('sip_websocket_restart', state); self.assertIn('sip_websocket_loaded_in', state)
        for secret in ('d' * 48, 'j' * 48, 'm' * 48): self.assertNotIn(secret, output)

    def test_a_file_without_a_final_newline_gets_one_in_front_of_the_block(self):
        self.custom.write_bytes(b'# written by hand\nallowguest=no'); self.pbx.chan_sip_serves()
        self.run_install()
        self.assertEqual(self.custom.read_bytes(), b'# written by hand\nallowguest=no\n' + bytes_of(BLOCK))
        self.run_uninstall()
        # The newline stays: the last line of the file is complete either way.
        self.assertEqual(self.custom.read_bytes(), b'# written by hand\nallowguest=no\n')

    def test_a_block_that_is_already_there_is_not_written_again(self):
        # The block is in the file, but chan_sip was never reloaded since and still has the WebSocket.
        self.put(FOREIGN + BLOCK); self.pbx.chan_sip_serves()
        with self.written() as atomic:
            output = self.run_install()
        self.assertEqual(self.block_writes(atomic), [])
        self.assertEqual(self.asterisk()[-8:], [SHOW_CHAN_SIP, COUNT, SIP_RELOAD, LOAD, SHOW, COUNT, UPTIME, RESTART])
        self.assertEqual((self.pbx.owner, self.pbx.chan_sip_websocket), ('pjsip', False))
        self.assertIn('PJSIP now serves the SIP WebSocket (chan_sip had it; websocket_enabled=no was already in /etc/asterisk/sip_general_custom.conf)', output.splitlines())
        self.assertEqual(self.state()['sip_websocket'], 'pjsip')

    def test_chan_sip_websocket_phones_stop_the_move(self):
        self.pbx.chan_sip_serves(); self.pbx.transport_rows = '6001\tws\n6002\tudp\n6003\tWSS\n'
        self.path('/etc/asterisk/sip_custom_post.conf').write_bytes(bytes_of('[ws-trunk]\ntype=peer\ntransport=wss\n'))
        self.path('/etc/asterisk/sip_custom.conf').write_bytes(bytes_of('; transport=ws is only a comment here\n[phone]\ntype=peer\ntransport=udp\n'))
        before = self.custom.read_bytes()
        output = self.run_install()
        # Three phones: two rows of the table and one line of a file. Nothing changed; the rest of the install went on.
        self.assertIn('WARN: chan_sip WebSocket phones exist (3); the SIP WebSocket was left with chan_sip and the browser phone cannot register until they are moved to PJSIP', output.splitlines())
        self.assertEqual(self.custom.read_bytes(), before)
        self.assertEqual(self.asterisk(), ['manager show settings', 'manager reload', SHOW, SHOW_CHAN_SIP, COUNT])
        self.assertEqual((self.pbx.modules[PJSIP + '.so'], self.pbx.owner, self.pbx.chan_sip_websocket), ('Not Running', 'chan_sip', True))
        self.assertNotIn('sip_websocket', self.state()); self.assertEqual(self.state()['status'], 'ready')
        self.assertNotIn(str(self.custom), [entry['path'] for entry in self.journal()])

    def test_sip_conf_without_the_include_refuses_before_writing(self):
        self.path('/etc/asterisk/sip.conf').write_bytes(bytes_of('[general]\n#include sip_general_additional.conf\n#include sip_custom_post.conf\n'))
        before = self.custom.read_bytes(); self.pbx.chan_sip_serves()
        with self.assertRaisesRegex(RuntimeError, re.escape('/etc/asterisk/sip.conf does not include sip_general_custom.conf; chan_sip cannot be told to leave the SIP WebSocket to PJSIP')):
            self.run_install()
        self.assertEqual(self.custom.read_bytes(), before)
        self.assertEqual([command for command in (SIP_RELOAD, LOAD) if command in self.asterisk()], [])
        self.assertEqual((self.pbx.owner, self.pbx.chan_sip_websocket), ('chan_sip', True))
        # Without sip.conf at all the answer is the same, and a file that does not exist is not created.
        self.path('/etc/asterisk/sip.conf').unlink(); self.custom.unlink(); self.calls.clear()
        with self.assertRaisesRegex(RuntimeError, 'does not include sip_general_custom.conf'):
            self.run_install()
        self.assertFalse(self.custom.exists()); self.assertEqual(self.pbx.reloads, [])

    def test_an_optional_include_is_enough_for_the_block(self):
        # The optional-include spelling loads the file as long as it is there.
        self.path('/etc/asterisk/sip.conf').write_bytes(bytes_of('[general]\n#try include "/etc/asterisk/sip_general_custom.conf"\n'))
        self.pbx.chan_sip_serves(); self.run_install()
        self.assertEqual(self.text(), FOREIGN + BLOCK); self.assertEqual(self.pbx.owner, 'pjsip')

    def test_a_failed_takeover_raises_and_rolls_everything_back(self):
        # The transport does not start however chan_sip is reloaded: the verification answers no.
        self.pbx.chan_sip_serves(); self.pbx.decline = True; before = self.custom.read_bytes()
        with self.assertRaisesRegex(RuntimeError, r'PJSIP could not take over the SIP WebSocket; chan_sip still serves it \(websocket_enabled\)'):
            self.run_install()
        self.assertEqual(self.custom.read_bytes(), before)
        commands = self.asterisk()
        self.assertLess(commands.index(LOAD), commands.index(UNLOAD))
        self.assertLess(commands.index(UNLOAD), commands.index(SIP_RELOAD, commands.index(SIP_RELOAD) + 1))
        # The file was restored before chan_sip was reloaded: that reload saw no block, so chan_sip has the WebSocket again.
        self.assertEqual(self.pbx.reloads, [FOREIGN + BLOCK, FOREIGN])
        self.assertNotEqual(self.pbx.modules.get(PJSIP + '.so'), 'Running')
        self.assertEqual((self.pbx.owner, self.pbx.chan_sip_websocket), ('chan_sip', True))
        state = self.state()
        self.assertEqual(state['status'], 'prepared'); self.assertNotIn('sip_websocket', state)

    def test_the_transport_is_loaded_again_until_chan_sip_has_carried_its_reload_out(self):
        # The owner's host, 2026-12-03: `sip reload` returns at once, and the monitor thread of chan_sip released
        # the sub-protocol about a second later. A transport loaded before that declines without a line in the log.
        self.pbx.chan_sip_serves(); self.pbx.reload_after = 4
        output = self.run_install()
        commands = self.asterisk()
        # Two loads declined while the reload was still pending, the third took the sub-protocol; nothing was unloaded.
        self.assertEqual(commands[commands.index(SIP_RELOAD):], [SIP_RELOAD, LOAD, SHOW, LOAD, SHOW, LOAD, SHOW, COUNT, UPTIME, RESTART])
        self.assertEqual((self.pbx.modules[PJSIP + '.so'], self.pbx.owner, self.pbx.chan_sip_websocket), ('Running', 'pjsip', False))
        self.assertEqual((mod.time.sleep.call_count, UNLOAD in commands), (2, False))
        self.assertIn('chan_sip released the WebSocket only after its reload had run: the transport was loaded 3 times and runs now.', output.splitlines())
        self.assertEqual((self.state()['sip_websocket'], self.state()['status']), ('pjsip', 'ready'))

    def test_a_chan_sip_that_never_releases_stops_the_install_after_the_last_attempt(self):
        self.pbx.chan_sip_serves(); self.pbx.reload_after = 10 ** 9; before = self.custom.read_bytes()
        with self.assertRaisesRegex(RuntimeError, r'PJSIP could not take over the SIP WebSocket; chan_sip still serves it \(websocket_enabled\)'):
            self.run_install()
        commands = self.asterisk()
        # Four loads (the bound of this fixture), a pause after each but the last; then the rollback gives chan_sip the WebSocket back.
        self.assertEqual(commands[:commands.index(UNLOAD)].count(LOAD), 4)
        self.assertEqual(mod.time.sleep.call_count, 3)
        self.assertEqual(self.custom.read_bytes(), before)
        self.assertEqual((self.pbx.owner, self.pbx.chan_sip_websocket), ('chan_sip', True))
        self.assertNotIn('sip_websocket', self.state()); self.assertEqual(self.state()['status'], 'prepared')

    def test_chan_sip_is_not_reloaded_under_a_live_call(self):
        # Two calls are up, then one for a while: the reload comes after the line is free, and nothing else waits.
        self.pbx.chan_sip_serves(); self.pbx.channel_script = [2, 1, 1, 0]
        output = self.run_install()
        commands = self.asterisk()
        self.assertEqual(commands[commands.index(SHOW_CHAN_SIP):commands.index(LOAD)], [SHOW_CHAN_SIP, COUNT, COUNT, COUNT, COUNT, SIP_RELOAD])
        self.assertEqual((self.pbx.owner, self.pbx.chan_sip_websocket), ('pjsip', False))
        self.assertIn('chan_sip was not reloaded under a call: 15 seconds were spent waiting for a free line.', output.splitlines())
        self.assertNotIn('WARN', output)

    def test_calls_that_do_not_end_do_not_stop_the_hand_over(self):
        self.pbx.chan_sip_serves(); self.pbx.channel_script = [1] * 50
        with mock.patch.object(mod, 'QUIET_LINE_SECONDS', 10): output = self.run_install()
        # The hand-over and Issabel's apply each wait their bound: three looks at the line apiece.
        self.assertEqual(self.asterisk().count(COUNT), 6)
        self.assertIn('WARN: calls were still up after 10 seconds, so chan_sip is reloaded now: a configuration reload does not end a call, but Asterisk opens its SIP socket afresh.', output.splitlines())
        self.assertIn("WARN: calls were still up after 10 seconds, so the PBX configuration is applied now: Issabel's apply reloads every module, a configuration "
                      'reload that ends no call, but chan_sip opens its SIP socket afresh.', output.splitlines())
        self.assertEqual(mod.apply_native_recording.call_count, 1)
        self.assertEqual((self.pbx.owner, self.state()['sip_websocket']), ('pjsip', 'pjsip'))

    def test_the_pbx_configuration_is_not_applied_under_a_live_call(self):
        # PJSIP serves the WebSocket already, so nothing of the hand-over waits; two calls are up, then one, then none:
        # Issabel's apply (it reloads every module) comes after the line is free, and the run says how long it waited.
        self.pbx.pjsip_serves(); self.pbx.channel_script = [2, 1, 0]
        looks = []
        mod.apply_native_recording.side_effect = lambda *args: looks.append(self.asterisk().count(COUNT))
        output = self.run_install()
        self.assertEqual(looks, [3]); self.assertEqual(mod.time.sleep.call_count, 2)
        self.assertIn('The PBX configuration was not applied under a call: 10 seconds were spent waiting for a free line.', output.splitlines())
        self.assertNotIn('WARN', output); self.assertEqual(self.state()['status'], 'ready')

    def test_a_failure_after_the_takeover_gives_chan_sip_the_websocket_back(self):
        self.pbx.chan_sip_serves(); before = self.custom.read_bytes()
        mod.wait_health.side_effect = RuntimeError('backend failed')
        with self.assertRaisesRegex(RuntimeError, 'backend failed'):
            self.run_install()
        self.assertEqual(self.custom.read_bytes(), before)
        self.assertEqual(self.pbx.reloads, [FOREIGN + BLOCK, FOREIGN])
        self.assertEqual((self.pbx.owner, self.pbx.chan_sip_websocket), ('chan_sip', True))
        self.assertEqual(self.state()['status'], 'prepared')

    def test_a_failure_after_the_block_was_written_for_the_next_start_only_restores_the_file(self):
        # PJSIP served the WebSocket before the run and still does: the transport stays, chan_sip is not reloaded.
        self.pbx.pjsip_serves()
        mod.wait_health.side_effect = RuntimeError('backend failed')
        with self.assertRaisesRegex(RuntimeError, 'backend failed') as raised:
            self.run_install()
        self.assertEqual(self.text(), FOREIGN)
        self.assertNotIn(UNLOAD, self.asterisk()); self.assertEqual(self.pbx.reloads, [])
        self.assertEqual((self.pbx.modules[PJSIP + '.so'], self.pbx.owner), ('Running', 'pjsip'))
        self.assertNotIn('WARN', raised.exception.output)
        self.assertEqual(self.state()['status'], 'prepared')

    def test_without_chan_sip_only_the_transport_is_loaded(self):
        # The transport is in the table, not running: Asterisk loaded it at its start and it declined, so it had run
        # before, and the restart is asked for as after a hand-over.
        self.pbx.nothing_serves(); before = self.custom.read_bytes()
        output = self.run_install()
        self.assertEqual(self.asterisk()[-7:], [SHOW, SHOW_CHAN_SIP, LOAD, SHOW, COUNT, UPTIME, RESTART])
        self.assertEqual((self.pbx.modules[PJSIP + '.so'], self.pbx.owner), ('Running', 'pjsip'))
        self.assertEqual(self.custom.read_bytes(), before)
        self.assertIn('Loaded the PJSIP WebSocket transport', output.splitlines())
        self.assertNotIn('sip_websocket', self.state()); self.assertIn('sip_websocket_restart', self.state())

    def test_on_a_chan_sip_host_every_load_needs_the_restart_however_the_module_table_looks(self):
        # chan_sip owns the WebSocket and the transport is not in the module table at all, as the uninstall of an earlier
        # build left it on the owner's test fleet. Issabel loads the module at every Asterisk start, where it declined
        # because chan_sip had the sub-protocol, so this load is a second one: the restart is asked for all the same. The
        # load without it left the browsers registering with no call reaching them, and nothing warned.
        self.pbx.modules = {'chan_sip.so': 'Running'}; self.pbx.owner, self.pbx.chan_sip_websocket = 'chan_sip', True
        output = self.run_install()
        self.assertEqual(self.pbx.owner, 'pjsip')
        self.assertEqual(self.asterisk()[-5:], [LOAD, SHOW, COUNT, UPTIME, RESTART])
        self.assertEqual(self.pbx.restarts, 1)
        self.assertNotIn(PROMISE, output.splitlines()); self.assertIn(mod.RESTART_WHY, output.splitlines())
        state = self.state()
        self.assertIn('sip_websocket_restart', state); self.assertIn('sip_websocket_loaded_in', state)
        self.assertEqual((mod.websocket_ran_before('not-running', True), mod.websocket_ran_before('missing', True)), (True, True))

    def test_without_chan_sip_a_transport_that_never_ran_in_this_asterisk_needs_no_restart(self):
        # chan_sip is not loaded and the transport is not in the module table: nothing loaded it at the start of this
        # Asterisk, so this run is its first load, PJSIP's first transport type is the one in use, and the promise stays.
        self.pbx.modules = {}; self.pbx.owner, self.pbx.chan_sip_websocket = None, False
        output = self.run_install()
        self.assertEqual(self.pbx.owner, 'pjsip')
        self.assertEqual(self.asterisk()[-7:], [SHOW, SHOW_CHAN_SIP, UPTIME, LOAD, SHOW, COUNT, UPTIME])
        self.assertEqual(self.pbx.restarts, 0)
        self.assertIn(PROMISE, output.splitlines())
        # The Asterisk it was loaded into is kept: a later load into the same Asterisk knows the module ran before.
        state = self.state()
        self.assertNotIn('sip_websocket_restart', state); self.assertIn('sip_websocket_loaded_in', state)
        self.assertEqual(mod.websocket_ran_before('not-running', False), True)
        self.assertEqual(mod.websocket_ran_before('missing', False), True)
        # Another Asterisk (it was restarted since): the module never ran in it.
        self.pbx.uptime = 'System uptime: 3 minutes, 2 seconds\n'
        self.assertEqual(mod.websocket_ran_before('missing', False), False)

    def test_an_asterisk_up_for_more_than_a_year_is_dated_in_years_too(self):
        # Asterisk counts a year as 365 days and prints one from then on. Read without the year, such an Asterisk seems
        # a year younger than it is.
        self.pbx.uptime = 'System uptime: 1 year, 18 weeks, 2 days, 3 hours, 5 minutes, 23 seconds\n'
        with mock.patch.object(mod.time, 'time', return_value=1700000000):
            self.assertEqual(mod.asterisk_start_epoch(), 1700000000 - (365 + 18 * 7 + 2) * 24 * 3600 - 3 * 3600 - 5 * 60 - 23)
        # A run that loaded the transport while Asterisk was younger than a year keeps its true start. A month later
        # Asterisk prints a year; the Desk handed the WebSocket back in between (the module is out of the table and
        # chan_sip has it again), and the next run loads it once more: into the same Asterisk, so the restart is asked
        # for. Read without the year, that Asterisk would seem to be another one, and none would be.
        import time as clock_module
        real_time, later = clock_module.time, {'seconds': 0}
        with mock.patch.object(mod.time, 'time', side_effect=lambda: real_time() + later['seconds']):
            self.pbx.chan_sip_serves(); self.pbx.uptime = 'System uptime: 48 weeks, 6 days, 3 hours, 5 minutes, 23 seconds\n'
            self.run_install(); self.assertEqual(self.pbx.restarts, 1)
            later['seconds'] = 30 * 24 * 3600; self.pbx.uptime = 'System uptime: 1 year, 1 week, 3 hours, 5 minutes, 23 seconds\n'
            self.pbx.modules = {'chan_sip.so': 'Running'}; self.pbx.owner, self.pbx.chan_sip_websocket = 'chan_sip', True
            self.upgrade(); output = self.run_install()
        self.assertEqual(self.pbx.restarts, 2); self.assertIn(mod.RESTART_WHY, output.splitlines())
        self.assertIn('sip_websocket_restart', self.state())

    def test_a_console_that_refuses_the_restart_gets_the_manual_command(self):
        self.pbx.chan_sip_serves(); self.pbx.fail = {RESTART}
        output = self.run_install()
        self.assertTrue(any(line.startswith('WARN: Asterisk could not be asked to restart') and line.endswith('asterisk -rx "core restart when convenient"') for line in output.splitlines()), output.splitlines()[-4:])
        self.assertIn(mod.NO_TEST_CALL, output.splitlines()); self.assertNotIn(PROMISE, output.splitlines())
        # The request stays recorded: the doctor keeps saying it until Asterisk has restarted.
        self.assertIn('sip_websocket_restart', self.state()); self.assertEqual(self.state()['status'], 'ready')

    def test_without_chan_sip_an_unloadable_transport_stops_the_install(self):
        self.pbx.nothing_serves(); self.pbx.decline = True; before = self.custom.read_bytes()
        with self.assertRaisesRegex(RuntimeError, 'res_pjsip_transport_websocket could not be loaded; the browser phone cannot register'):
            self.run_install()
        self.assertEqual(self.custom.read_bytes(), before)
        # Nothing live changed, so nothing is handed back: no chan_sip reload, no unload.
        self.assertNotIn(SIP_RELOAD, self.asterisk()); self.assertNotIn(UNLOAD, self.asterisk())

    def test_a_failure_after_loading_the_transport_unloads_it_again(self):
        self.pbx.nothing_serves()
        mod.wait_health.side_effect = RuntimeError('backend failed')
        with self.assertRaisesRegex(RuntimeError, 'backend failed') as raised:
            self.run_install()
        self.assertNotIn(PJSIP + '.so', self.pbx.modules)
        # chan_sip is not there to reload: the transport alone goes, and nothing is warned about a reload.
        self.assertIn(UNLOAD, self.asterisk()); self.assertNotIn(SIP_RELOAD, self.asterisk())
        self.assertNotIn('WARN', raised.exception.output)

    def test_a_failure_after_chan_sip_was_reloaded_once_unloads_the_transport_only(self):
        # The block was already in the file, so nothing of it is restored: chan_sip stays without the WebSocket, as the file says.
        self.put(FOREIGN + BLOCK); self.pbx.chan_sip_serves()
        mod.wait_health.side_effect = RuntimeError('backend failed')
        with self.assertRaisesRegex(RuntimeError, 'backend failed') as raised:
            self.run_install()
        self.assertEqual(self.text(), FOREIGN + BLOCK)
        # One reload only, the one of the takeover: the hand-back unloads the transport and reloads nothing.
        commands = self.asterisk()
        self.assertEqual(commands.count(SIP_RELOAD), 1); self.assertLess(commands.index(SIP_RELOAD), commands.index(UNLOAD))
        self.assertNotIn(PJSIP + '.so', self.pbx.modules); self.assertIsNone(self.pbx.owner)
        self.assertNotIn('WARN', raised.exception.output)
        self.assertEqual(self.state()['status'], 'prepared')

    def test_a_later_install_writes_nothing_and_uninstall_still_works_after_it(self):
        self.pbx.chan_sip_serves(); self.run_install()
        self.calls.clear(); before, stamp = self.custom.read_bytes(), self.custom.stat().st_mtime_ns
        self.upgrade(); output = self.run_install()
        # The transport runs: nothing is reloaded, written or loaded; the file was not even touched. The restart the first
        # run asked for is still waiting (Asterisk has not restarted), and the closing lines of this run say so.
        self.assertEqual(self.custom.read_bytes(), before); self.assertEqual(self.custom.stat().st_mtime_ns, stamp)
        self.assertEqual(self.asterisk(), ['manager show settings', 'manager reload', SHOW, SHOW_CHAN_SIP, COUNT, UPTIME])
        self.assertNotIn('WARN: calls were', output); self.assertNotIn('PJSIP now serves', output)
        self.assertEqual([line for line in output.splitlines() if line.startswith('WARN: ')], [self.pending_line()])
        self.assertEqual(output.splitlines()[-1], PROMISE)
        self.assertEqual(self.state()['sip_websocket'], 'pjsip')
        # The block is not in the journal of that upgrade: rolling the upgrade back leaves the WebSocket with PJSIP.
        self.assertNotIn(str(self.custom), [entry['path'] for entry in self.journal()])
        # Asterisk has not restarted since the first run asked it to: the upgrade kept the request, and so does its
        # rollback, which changed nothing live: the transport still needs that restart. Only the uninstall cancels it.
        self.assertIn('sip_websocket_restart', self.state()); self.assertIn('sip_websocket_taken_over', self.state())
        self.calls.clear(); self.run_rollback()
        self.assertNotIn(UNLOAD, self.asterisk()); self.assertNotIn(SIP_RELOAD, self.asterisk())
        self.assertEqual(self.asterisk(), [COUNT]); self.assertEqual(self.pbx.cancels, 0)
        self.assertEqual(self.custom.read_bytes(), before); self.assertEqual(self.pbx.owner, 'pjsip')
        self.assertEqual(self.state()['sip_websocket'], 'pjsip')
        self.assertIn('sip_websocket_restart', self.state()); self.assertIn('sip_websocket_taken_over', self.state())
        # Uninstall after all that: the file is no longer among the hashes of the latest install, and its block still
        # goes, with the WebSocket back to chan_sip: the first run of this installation moved it.
        self.calls.clear(); output = self.run_uninstall()
        self.assertEqual(self.asterisk().count(CANCEL), 1); self.assertEqual(self.pbx.cancels, 1)
        self.assertNotIn('sip_websocket_taken_over', self.state())
        self.assertEqual(self.custom.read_bytes(), bytes_of(FOREIGN))
        self.assertEqual(self.pbx.owner, 'chan_sip')
        self.assertIn(REMOVED, output.splitlines())
        self.assertNotIn('WARN', output); self.assertEqual(self.state()['status'], 'removed')

    def test_a_later_run_keeps_the_restart_an_earlier_run_asked_for(self):
        # Asterisk has not restarted since the first run asked it to. A later run that loads nothing must not make the
        # state forget the request: the doctor reads it there, and would call the WebSocket server healthy while no
        # request reaches a browser phone. The clock is moved by hand, as in the doctor's test.
        import time as clock_module
        real_time, later = clock_module.time, {'seconds': 0}
        with mock.patch.object(mod.time, 'time', side_effect=lambda: real_time() + later['seconds']):
            self.pbx.chan_sip_serves(); self.run_install()
            self.upgrade(); output = self.run_install()
            self.assertNotIn(mod.RESTART_WHY, output.splitlines()); self.assertEqual(self.pbx.restarts, 1)
            # This run asked for nothing, but its closing lines say that the earlier request is still waiting.
            self.assertEqual([line for line in output.splitlines() if line.startswith('WARN: ')], [self.pending_line()])
            self.assertIn('sip_websocket_restart', self.state())
            self.calls.clear(); output, error = self.run_doctor()
            self.assertIsNone(error); self.assertTrue(pending_warning(output), output)
            # The same release again, a run that installs nothing: the request stays recorded there too, and is still named.
            self.calls.clear(); output = self.run_install()
            lines = output.splitlines()
            self.assertEqual(lines[:len(CHECKS)], CHECKS); self.assertEqual(lines[len(CHECKS):-1], [self.pending_line()]); self.assertEqual(lines[-1], HEALTHY)
            self.assertEqual(self.pbx.restarts, 1)
            self.assertIn('sip_websocket_restart', self.state())
            # Asterisk has restarted since: nothing is pending any more, and the doctor is content.
            later['seconds'] = 600; self.pbx.uptime = 'System uptime: 1 minute, 37 seconds\n'
            output, error = self.run_doctor()
            self.assertIsNone(error); self.assertIn('OK: sip_websocket_server', output.splitlines()); self.assertFalse(pending_warning(output), output)

    def test_bytes_that_are_not_utf8_survive_the_block(self):
        raw = b'# caf\xe9 written by hand\nallowguest=no\n'
        self.custom.write_bytes(raw); self.pbx.chan_sip_serves()
        self.run_install()
        self.assertEqual(self.custom.read_bytes(), raw + bytes_of(BLOCK))
        self.run_uninstall()
        self.assertEqual(self.custom.read_bytes(), raw)

    def test_an_edited_custom_file_never_stops_a_later_install(self):
        self.pbx.chan_sip_serves(); self.run_install()
        # The operator adds a setting of their own in front of the Desk's block: the file is theirs, not a managed one.
        edited = FOREIGN + 'tcpenable=yes\n' + BLOCK
        self.put(edited)
        self.upgrade(); self.run_install()
        self.assertEqual(self.text(), edited); self.assertEqual(self.state()['version'], '1.2.2')

    # ---- the same release again: "Already installed and healthy" must still be able to move the WebSocket ----

    def test_a_same_release_rerun_on_a_chan_sip_host_moves_the_websocket_and_stays_healthy(self):
        # The doctor tells the operator to run the installer again: the release on the host is the one in hand.
        self.ready_for_a_rerun(); self.pbx.chan_sip_serves(); before = self.state()
        output = self.run_install()
        # The restart the hand-over makes necessary is asked for here too, before the host is called healthy.
        self.assertEqual(output.splitlines(), CHECKS + [MOVED, RELOADED, mod.RESTART_WHY, mod.RESTART_HOW, mod.NO_TEST_CALL, HEALTHY])
        self.assertEqual(self.text(), FOREIGN + BLOCK)
        self.assertEqual(self.asterisk(), ['manager show settings', SHOW, SHOW_CHAN_SIP, COUNT, SIP_RELOAD, LOAD, SHOW, UPTIME, RESTART])
        # The running Desk is not touched: no service is stopped, restarted or enabled, and the release is the same.
        changes = ('stop', 'restart', 'start', 'disable', 'enable')
        self.assertFalse([argv for argv in self.calls if argv[0] == 'systemctl' and argv[1] in changes], self.calls)
        self.assertEqual((self.pbx.owner, self.pbx.chan_sip_websocket), ('pjsip', False))
        mod.wait_health.assert_called_once_with(20)
        state = self.state()
        self.assertIn('sip_websocket_restart', state)
        for key in ('sip_websocket_restart', 'sip_websocket_loaded_in', 'sip_websocket_taken_over'): state.pop(key)
        self.assertEqual(state, dict(before, sip_websocket='pjsip'))

    def test_a_same_release_rerun_on_a_healthy_host_changes_nothing(self):
        self.ready_for_a_rerun(); self.pbx.pjsip_serves(); self.put(FOREIGN + BLOCK)
        state = self.state(); state['sip_websocket'] = 'pjsip'; self.state_file.write_text(json.dumps(state))
        before, stamp, backups, recorded = self.custom.read_bytes(), self.custom.stat().st_mtime_ns, self.backups(), self.state_file.read_bytes()
        output = self.run_install()
        self.assertEqual(output.splitlines(), CHECKS + [HEALTHY])
        self.assertEqual(self.asterisk(), ['manager show settings', SHOW, SHOW_CHAN_SIP])
        self.assertEqual(self.custom.read_bytes(), before); self.assertEqual(self.custom.stat().st_mtime_ns, stamp)
        self.assertEqual(self.pbx.reloads, []); self.assertEqual(self.pbx.owner, 'pjsip')
        # Nothing to roll back later either: the state is as it was and no backup directory is left behind.
        self.assertEqual(self.state_file.read_bytes(), recorded); self.assertEqual(self.backups(), backups)

    def test_a_same_release_rerun_makes_the_websocket_durable_when_pjsip_already_serves(self):
        self.ready_for_a_rerun(); self.pbx.pjsip_serves()
        output = self.run_install()
        self.assertEqual(output.splitlines(), CHECKS + [DURABLE, HEALTHY])
        self.assertEqual(self.text(), FOREIGN + BLOCK)
        self.assertEqual(self.asterisk(), ['manager show settings', SHOW, SHOW_CHAN_SIP])
        self.assertEqual((self.pbx.reloads, self.pbx.owner), ([], 'pjsip'))
        self.assertEqual(self.state()['sip_websocket'], 'pjsip')
        # Once is enough: the next run finds the block and does nothing at all.
        content, stamp = self.custom.read_bytes(), self.custom.stat().st_mtime_ns
        self.calls.clear(); output = self.run_install()
        self.assertEqual(self.custom.read_bytes(), content); self.assertEqual(self.custom.stat().st_mtime_ns, stamp)
        self.assertNotIn(DURABLE, output); self.assertIn(HEALTHY, output.splitlines())

    def test_a_failed_takeover_on_a_same_release_rerun_rolls_back_and_is_not_called_healthy(self):
        self.ready_for_a_rerun(); self.pbx.chan_sip_serves(); self.pbx.decline = True
        before, recorded = self.custom.read_bytes(), self.state_file.read_bytes()
        with self.assertRaisesRegex(RuntimeError, r'PJSIP could not take over the SIP WebSocket') as raised:
            self.run_install()
        self.assertNotIn('Already installed', raised.exception.output)
        self.assertEqual(self.custom.read_bytes(), before); self.assertEqual(self.state_file.read_bytes(), recorded)
        commands = self.asterisk()
        self.assertLess(commands.index(UNLOAD), commands.index(SIP_RELOAD, commands.index(SIP_RELOAD) + 1))
        self.assertEqual(self.pbx.reloads, [FOREIGN + BLOCK, FOREIGN])
        self.assertEqual((self.pbx.owner, self.pbx.chan_sip_websocket), ('chan_sip', True))
        # The Desk kept running throughout.
        self.assertFalse([argv for argv in self.calls if argv[0] == 'systemctl' and argv[1] in ('stop', 'restart', 'disable')], self.calls)

    def test_a_same_release_rerun_without_the_include_stops_instead_of_writing_for_nothing(self):
        self.ready_for_a_rerun(); self.pbx.pjsip_serves()
        self.path('/etc/asterisk/sip.conf').write_bytes(bytes_of('[general]\n#include sip_general_additional.conf\n'))
        before, recorded = self.custom.read_bytes(), self.state_file.read_bytes()
        with self.assertRaisesRegex(RuntimeError, re.escape('/etc/asterisk/sip.conf does not include sip_general_custom.conf; chan_sip cannot be told to leave the SIP WebSocket to PJSIP')) as raised:
            self.run_install()
        self.assertNotIn('Already installed', raised.exception.output)
        self.assertEqual(self.custom.read_bytes(), before); self.assertEqual(self.state_file.read_bytes(), recorded)
        self.assertEqual(self.pbx.owner, 'pjsip')

    # ---- a run that created chan_sip's custom file ----

    def installed_without_chan_sip(self):
        """An install on a host without chan_sip, before the file of its block was there: no block is written, no file created."""
        self.custom.unlink(); self.pbx.pjsip_serves(chan_sip=False); self.run_install()
        self.assertFalse(self.custom.exists()); self.assertNotIn('sip_websocket_file_created', self.state())

    def test_a_rerun_that_created_chan_sips_custom_file_is_undone_by_the_uninstall(self):
        # chan_sip was loaded since the install: a rerun of the same release writes the block and creates the file.
        # The journal of the first install knows nothing of that file, so the state says the Desk created it, and the
        # removal takes the file away instead of leaving an empty one behind.
        self.installed_without_chan_sip()
        self.pbx.pjsip_serves(); self.calls.clear()
        output = self.run_install()
        self.assertEqual((self.text(), self.state().get('sip_websocket_file_created')), (BLOCK, True))
        self.assertEqual(output.splitlines(), CHECKS + [DURABLE, HEALTHY])
        self.calls.clear(); self.run_uninstall()
        self.assertFalse(self.custom.exists()); self.assertEqual(self.state()['status'], 'removed')

    def test_a_rerun_on_an_existing_custom_file_leaves_the_operator_s_file_at_the_uninstall(self):
        self.pbx.pjsip_serves(chan_sip=False); self.run_install()
        self.assertEqual(self.text(), FOREIGN)
        self.pbx.pjsip_serves(); self.run_install()
        self.assertEqual((self.text(), self.state().get('sip_websocket_file_created')), (FOREIGN + BLOCK, None))
        self.run_uninstall()
        self.assertEqual(self.text(), FOREIGN); self.assertEqual(self.state()['status'], 'removed')

    def test_an_upgrade_that_created_chan_sips_custom_file_is_undone_by_the_rollback_and_the_uninstall(self):
        self.installed_without_chan_sip()
        self.pbx.pjsip_serves()
        self.upgrade(); self.run_install()
        self.assertEqual((self.text(), self.state().get('sip_websocket_file_created')), (BLOCK, True))
        # Rolled back, the upgrade takes the file it created with it: the key does not outlive the file.
        self.run_rollback()
        self.assertFalse(self.custom.exists()); self.assertNotIn('sip_websocket_file_created', self.state())
        self.run_install(); self.assertEqual(self.text(), BLOCK)
        self.calls.clear(); self.run_uninstall()
        self.assertFalse(self.custom.exists()); self.assertEqual(self.state()['status'], 'removed')

    # ---- the install command after myteldesk uninstall ----

    def service_files(self):
        return [self.unit, self.proxy, self.ami, self.path('/usr/local/sbin/myteldesk')]

    def test_the_install_command_installs_again_after_uninstall(self):
        # uninstall() keeps the database with its users, the secrets and the data, and the README says to run the install
        # command again. That install is a first one on top of what was retained: the same database, the same secrets,
        # the service files written afresh, and no previous release to roll back to.
        self.pbx.pjsip_serves(); self.run_install()
        first, environment = self.state(), self.env.read_bytes()
        # A first install creates the account and never resets a password.
        self.assertFalse([sql for sql, _ in self.sql if 'ALTER USER IF EXISTS' in sql], self.sql)
        administrator = {path: path.read_bytes() for path in (self.config / 'initial-admin.txt', self.data / 'bootstrap-admin.hash')}
        self.calls.clear(); self.run_uninstall()
        self.assertEqual([path.exists() for path in self.service_files()], [False] * 4)
        # The record of the retained database is the installer's: there is no 1.1.0-era Desk to adopt on top of it.
        with mock.patch('sys.stdout', io.StringIO()):
            with self.assertRaisesRegex(RuntimeError, 'already owned by the installer'):
                mod.install(self.bundle, 'https://pbx.example', adopt=True)
        self.assertEqual(self.state()['status'], 'removed')
        self.recording.started = False; mod.verify_app.reset_mock(); mod.backup_database.reset_mock(); self.calls.clear()
        # The application check is the installer's own: it reads the tables and the active administrator of the database.
        mod.verify_app.side_effect = self.real_verify_app
        output = self.run_install()
        state = self.state()
        self.assertEqual((state['status'], state['version'], state['tree']), ('ready', '1.2.1', 'a' * 40))
        mod.verify_app.assert_called_once_with('fake', Path(state['release']), 'myteldesk')
        # The installer's own database account gets the password of the environment file again: the uninstall retained
        # the account, and CREATE USER IF NOT EXISTS alone would keep whatever password it had.
        resets = [sql for sql, _ in self.sql if 'ALTER USER IF EXISTS' in sql]
        self.assertEqual(len(resets), 1)
        self.assertIn("ALTER USER IF EXISTS 'myteldesk'@'127.0.0.1' IDENTIFIED BY '" + self.env_values()['DB_PASSWORD'] + "';", resets[0])
        # The secrets are the ones the uninstall retained, character for character, and the administrator record of the
        # first install was not written again: the database kept its administrator.
        self.assertEqual(self.env.read_bytes(), environment)
        self.assertEqual({path: path.read_bytes() for path in administrator}, administrator)
        self.assertNotIn('Administrator credentials', output)
        # The AMI account with its retained secret, the unit, the proxy and the command are there again.
        self.assertEqual([path.exists() for path in self.service_files()], [True] * 4)
        self.assertIn('secret=' + self.env_values()['AMI_SECRET'] + '\n', self.ami.read_text())
        # Nothing of the removed release was recovered: no previous release, and the journal a later removal reads is
        # this install's own. The retained database was backed up before the new release started on it.
        self.assertNotIn('previous', state)
        self.assertEqual(state['uninstall_journal'], state['last_journal']); self.assertNotEqual(state['last_journal'], first['uninstall_journal'])
        mod.backup_database.assert_called_once_with('fake', mock.ANY, 'myteldesk')
        self.assertEqual(output.splitlines()[-2:], [AGAIN, PROMISE])
        # The doctor is content, and the same release again has nothing left to do.
        output, error = self.run_doctor()
        self.assertIsNone(error); self.assertIn('OK: sip_websocket_server', output.splitlines())
        self.calls.clear(); output = self.run_install()
        self.assertEqual(output.splitlines(), CHECKS + [HEALTHY]); self.assertNotIn('Installed again', output)

    def test_a_failed_install_after_uninstall_is_finished_by_the_next_run(self):
        self.pbx.pjsip_serves(); self.run_install(); self.run_uninstall()
        self.recording.started = False
        mod.wait_health.side_effect = RuntimeError('backend failed')
        # On Windows the fake release pointer is a plain file: it answers like the symlink it stands for.
        real_readlink = os.readlink

        def readlink(path, *args, **kwargs):
            return Path(path).read_text() if Path(path).name == 'current' else real_readlink(path, *args, **kwargs)
        patches = [mock.patch.object(Path, 'is_symlink', pointer_is_symlink), mock.patch.object(os, 'readlink', readlink)] if os.name == 'nt' else []
        with contextlib.ExitStack() as stack:
            for patch in patches: stack.enter_context(patch)
            with self.assertRaisesRegex(RuntimeError, 'backend failed'):
                self.run_install()
        # The host is as the uninstall left it; the state is that of a prepared install, which the next run finishes.
        self.assertEqual(self.state()['status'], 'prepared')
        self.assertEqual([path.exists() for path in self.service_files()], [False] * 4); self.assertEqual(self.text(), FOREIGN)
        mod.wait_health.side_effect = None; self.recording.started = False
        output = self.run_install()
        self.assertEqual((self.state()['status'], self.pbx.owner), ('ready', 'pjsip')); self.assertEqual(self.text(), FOREIGN + BLOCK)
        self.assertEqual(output.splitlines()[-2:], [AGAIN, PROMISE])

    def test_an_install_after_uninstall_generates_only_what_the_environment_file_lacks(self):
        self.pbx.pjsip_serves(); self.run_install(); self.run_uninstall()
        kept = self.env_values(); lost = kept.pop('OPDESK_BRIDGE_PW')
        self.env.write_text(''.join(key + '=' + value + '\n' for key, value in sorted(kept.items())))
        self.recording.started = False; self.run_install()
        after = self.env_values()
        self.assertEqual(self.state()['status'], 'ready')
        for key, value in kept.items(): self.assertEqual(after[key], value)
        self.assertTrue(after['OPDESK_BRIDGE_PW'] and after['OPDESK_BRIDGE_PW'] != lost)

    # ---- the doctor ----

    def test_doctor_names_the_server_of_the_sip_websocket(self):
        # The clock is moved by hand: ten minutes pass between the request and the restart the fake Asterisk has done.
        import time as clock_module
        real_time, later = clock_module.time, {'seconds': 0}
        with mock.patch.object(mod.time, 'time', side_effect=lambda: real_time() + later['seconds']):
            self.pbx.chan_sip_serves(); self.run_install()
            self.calls.clear(); output, error = self.run_doctor()
            lines = output.splitlines()
            self.assertIsNone(error)
            # The transport runs, but this Asterisk has not restarted since it was loaded: the check warns and says why.
            pending = next(line for line in lines if line.startswith('WARN: sip_websocket_server \u2014 Asterisk has not restarted since '))
            self.assertTrue(pending.endswith('It restarts by itself as soon as no call is up, or: asterisk -rx "core restart when convenient"'), pending)
            self.assertEqual(lines[lines.index('OK: webrtc_transport') + 1], pending)
            self.assertFalse([line for line in lines if line.startswith('FAIL:')], lines)
            self.assertIn('WebSocket path, SIP WebSocket server, DTLS certificate', lines[-1])
            # chan_sip runs on this host, so the doctor reads its jitter buffer as well: one warning to the administrator.
            self.assertEqual(self.asterisk(), [SHOW, UPTIME, SHOW_CHAN_SIP, 'sip show settings'])
            self.assertEqual(lines[lines.index(pending) + 1], 'OK: chan_sip_jitterbuffer')
            # After the restart Asterisk is young: the check is OK again, and the same doctor run still reads the jitter buffer.
            later['seconds'] = 600; self.pbx.uptime = 'System uptime: 1 minute, 37 seconds\n'
            self.calls.clear(); output, error = self.run_doctor()
            lines = output.splitlines()
            self.assertIsNone(error); self.assertIn('OK: sip_websocket_server', lines)
            self.assertFalse([line for line in lines if line.startswith('WARN: sip_websocket_server')], lines)
            # A quiet host: Asterisk carried the request out a second after it (the owner's test fleet: 1.2 s). An
            # Asterisk that young is a new one, not the one the transport was loaded into: the check is OK, not a warning
            # that would stay for as long as that Asterisk runs.
            later['seconds'] = 1; self.pbx.uptime = 'System uptime: 1 second\n'
            self.calls.clear(); output, error = self.run_doctor()
            lines = output.splitlines()
            self.assertIsNone(error); self.assertIn('OK: sip_websocket_server', lines)
            self.assertFalse([line for line in lines if line.startswith('WARN: sip_websocket_server')], lines)
        # The owner's values: a fixed buffer of 20 ms, forced on every call. A warning, never a failed check.
        self.pbx.settings = ('Jitterbuffer enabled:   Yes\nJitterbuffer forced:    Yes\nJitterbuffer max size:  20\n'
                             'Jitterbuffer impl:      fixed\n')
        self.calls.clear(); output, error = self.run_doctor()
        lines = output.splitlines()
        self.assertIsNone(error)
        self.assertTrue(any(line.startswith('WARN: chan_sip_jitterbuffer \u2014 chan_sip forces a fixed jitter buffer of 20 ms on every call') for line in lines), lines)
        self.assertFalse([line for line in lines if line.startswith('FAIL:')], lines)
        chan_sip_line = 'FAIL: sip_websocket_server \u2014 chan_sip (the old SIP driver) serves the SIP WebSocket; the browser phone cannot register. Run the MytelDesk installer again: it hands the WebSocket to PJSIP'
        not_loaded_line = 'FAIL: sip_websocket_server \u2014 res_pjsip_transport_websocket is not loaded; the browser phone cannot register over the WebSocket'
        # chan_sip has the WebSocket again and the transport is loaded but declined: the check says what to run.
        self.pbx.chan_sip_serves(); self.calls.clear()
        output, error = self.run_doctor()
        self.assertIn(chan_sip_line, output.splitlines())
        self.assertEqual(self.asterisk(), [SHOW, SHOW_CHAN_SIP, SHOW_CHAN_SIP, 'sip show settings'])
        self.assertRegex(str(error), r'1 doctor check\(s\) failed: sip_websocket_server \u2014 chan_sip \(the old SIP driver\) serves the SIP WebSocket')
        # The transport is not in the module table at all while chan_sip is loaded: Issabel writes websocket_enabled=yes, so chan_sip answers.
        self.pbx.chan_sip_serves(); self.pbx.modules.pop(PJSIP + '.so')
        output, error = self.run_doctor()
        self.assertIn(chan_sip_line, output.splitlines()); self.assertIsNotNone(error)
        # Without chan_sip nothing serves the WebSocket: loaded but declined, or not in the module table at all.
        for case in ('loaded but declined', 'not in the module table'):
            with self.subTest(case=case):
                self.pbx.nothing_serves()
                if case == 'not in the module table': self.pbx.modules.pop(PJSIP + '.so')
                self.calls.clear()
                output, error = self.run_doctor()
                # The jitter check looks at chan_sip's module row as well and reads no settings without it.
                self.assertIn(not_loaded_line, output.splitlines()); self.assertEqual(self.asterisk(), [SHOW, SHOW_CHAN_SIP, SHOW_CHAN_SIP])
                self.assertRegex(str(error), r'1 doctor check\(s\) failed: sip_websocket_server \u2014 res_pjsip_transport_websocket is not loaded')

    # ---- uninstall ----

    def test_uninstall_removes_the_block_and_hands_the_websocket_back(self):
        self.pbx.chan_sip_serves(); self.run_install(); self.assertEqual(self.state().get('sip_websocket_taken_over'), True)
        self.calls.clear(); before = self.custom.stat()
        with self.written() as atomic:
            output = self.run_uninstall()
        self.assertEqual(self.text(), FOREIGN)
        self.assertEqual(self.block_writes(atomic)[0][0][1:], (bytes_of(FOREIGN), stat.S_IMODE(before.st_mode), before.st_uid, before.st_gid))
        # With the Desk stopped, the transport goes first and chan_sip is reloaded after it, before the Desk is disabled.
        at = lambda command: self.position(['asterisk', '-rx', command])
        self.assertLess(self.position(['systemctl', 'stop', 'myteldesk']), at(SHOW))
        self.assertLess(at(UNLOAD), at(SIP_RELOAD))
        self.assertLess(at(SIP_RELOAD), self.position(['systemctl', 'disable', 'myteldesk']))
        self.assertEqual((self.pbx.modules, self.pbx.owner, self.pbx.chan_sip_websocket), ({'chan_sip.so': 'Running'}, 'chan_sip', True))
        self.assertEqual([line for line in output.splitlines() if 'chan_sip' in line or line.startswith('WARN')], [REMOVED])
        self.assertIn('Service/proxy/AMI include removed. Database, accounts, credentials, data and backups retained.', output)
        state = self.state()
        self.assertEqual(state['status'], 'removed'); self.assertNotIn('sip_websocket', state)
        # No restart is pending after the removal: the one the install asked Asterisk for is cancelled with the Desk
        # stopped, before the hand-back looks at the line, since a free line is what Asterisk restarts on.
        self.assertNotIn('sip_websocket_restart', state); self.assertEqual(self.pbx.cancels, 1)
        self.assertLess(self.position(['systemctl', 'stop', 'myteldesk']), at(CANCEL)); self.assertLess(at(CANCEL), at(UNLOAD))

    def test_uninstall_on_a_host_where_pjsip_always_served_touches_nothing_live(self):
        # PJSIP had the WebSocket before the Desk, which wrote its block for the next Asterisk start only and asked for
        # no restart. The removal takes that block out and leaves the host's own PJSIP WebSocket server alone: to
        # unload it would hand the WebSocket to chan_sip until Asterisk restarts.
        self.pbx.pjsip_serves(); output = self.run_install()
        self.assertIn(DURABLE, output.splitlines())
        self.assertNotIn('sip_websocket_restart', self.state()); self.assertNotIn('sip_websocket_taken_over', self.state())
        self.calls.clear(); output = self.run_uninstall()
        self.assertEqual(self.asterisk(), [SHOW, COUNT, 'manager reload'])
        self.assertEqual(self.text(), FOREIGN)
        self.assertEqual((self.pbx.modules, self.pbx.owner, self.pbx.chan_sip_websocket), ({PJSIP + '.so': 'Running', 'chan_sip.so': 'Running'}, 'pjsip', False))
        self.assertEqual([line for line in output.splitlines() if 'chan_sip' in line or line.startswith('WARN')], [UNTOUCHED])
        self.assertEqual(self.state()['status'], 'removed')

    def test_uninstall_after_a_rerun_that_moved_the_websocket_hands_it_back_to_chan_sip(self):
        # chan_sip phones on a WebSocket kept the first install from moving it, so it wrote no block. They were moved
        # to PJSIP since, and the doctor sends the operator back to the installer: that run moves the WebSocket, so the
        # removal of this installation gives it back, as after a takeover in the first install.
        self.pbx.chan_sip_serves(); self.pbx.transport_rows = '6001\tws\n'; self.run_install()
        self.assertEqual(self.text(), FOREIGN); self.assertNotIn('sip_websocket_taken_over', self.state())
        self.pbx.transport_rows = ''
        self.calls.clear(); self.run_install()
        self.assertEqual((self.state().get('sip_websocket_taken_over'), self.pbx.owner), (True, 'pjsip'))
        self.calls.clear(); output = self.run_uninstall()
        self.assertIn(REMOVED, output.splitlines()); self.assertEqual(self.pbx.owner, 'chan_sip')
        self.assertEqual(self.asterisk(), [CANCEL, SHOW, COUNT, UNLOAD, SIP_RELOAD, COUNT, 'manager reload'])
        self.assertNotIn('sip_websocket_taken_over', self.state())

    def test_uninstall_without_a_running_transport_hands_nothing_back(self):
        self.pbx.chan_sip_serves(); self.run_install()
        # Asterisk restarted without its WebSocket transport since: nothing of PJSIP holds the WebSocket. The request
        # of the install is in the state still, so it is cancelled, to no effect.
        self.pbx.modules.pop(PJSIP + '.so'); self.pbx.owner = None
        self.calls.clear(); output = self.run_uninstall()
        self.assertEqual(self.text(), FOREIGN)
        self.assertEqual(self.asterisk(), [CANCEL, SHOW, COUNT, 'manager reload'])
        self.assertIn("Removed the Desk's chan_sip block from /etc/asterisk/sip_general_custom.conf; the PJSIP WebSocket transport was not running, so nothing was handed back to chan_sip.", output.splitlines())
        self.assertEqual(self.state()['status'], 'removed')

    def test_a_failed_hand_back_is_a_warning_and_the_desk_is_still_uninstalled(self):
        self.pbx.chan_sip_serves(); self.run_install()
        self.pbx.fail = {SIP_RELOAD}; self.calls.clear()
        output = self.run_uninstall()
        self.assertEqual(self.text(), FOREIGN)
        self.assertIn(UNLOAD, self.asterisk())
        self.assertEqual([line for line in output.splitlines() if line.startswith('WARN')],
                         ['WARN: chan_sip WebSocket hand-back incomplete: "asterisk -rx \'sip reload\'" failed (exit 1). Check /etc/asterisk/sip_general_custom.conf and run "asterisk -rx \'module unload res_pjsip_transport_websocket.so\'" and then "asterisk -rx \'sip reload\'" by hand.'])
        self.assertIn(REMOVED, output)
        self.assertIn('Service/proxy/AMI include removed.', output); self.assertEqual(self.state()['status'], 'removed')

    def test_an_unreadable_file_is_reported_and_the_desk_is_still_uninstalled(self):
        self.pbx.chan_sip_serves(); self.run_install(); self.calls.clear()
        with mock.patch.object(mod, 'sip_general_custom_text', side_effect=OSError('fixture read failure')):
            output = self.run_uninstall()
        self.assertEqual([line for line in output.splitlines() if line.startswith('WARN')],
                         ['WARN: chan_sip WebSocket hand-back incomplete: the chan_sip WebSocket block in /etc/asterisk/sip_general_custom.conf was not removed (fixture read failure). Check /etc/asterisk/sip_general_custom.conf and run "asterisk -rx \'module unload res_pjsip_transport_websocket.so\'" and then "asterisk -rx \'sip reload\'" by hand.'])
        self.assertEqual(self.text(), FOREIGN + BLOCK)
        self.assertEqual(self.state()['status'], 'removed')

    def test_uninstall_without_the_block_touches_nothing(self):
        # PJSIP had the WebSocket before the Desk came and chan_sip is not loaded: there was never a block to own.
        self.pbx.pjsip_serves(chan_sip=False); self.run_install(); self.calls.clear()
        output = self.run_uninstall()
        self.assertEqual(self.text(), FOREIGN)
        self.assertEqual(self.asterisk(), [COUNT, 'manager reload'])
        self.assertNotIn('chan_sip', output); self.assertNotIn('WARN', output)
        self.assertEqual(self.pbx.owner, 'pjsip')

    def test_the_hand_back_waits_for_a_free_line(self):
        # Two calls are up when the block is out of the file, then one, then none: like the reload of the hand-over,
        # the one of the hand-back comes after the third look at the line, and the run says how long it waited.
        self.pbx.chan_sip_serves(); self.run_install()
        self.calls.clear(); self.pbx.channel_script = [2, 1, 0]
        output = self.run_uninstall()
        commands = self.asterisk()
        self.assertEqual(commands[:commands.index(SIP_RELOAD) + 1], [CANCEL, SHOW, COUNT, COUNT, COUNT, UNLOAD, SIP_RELOAD])
        self.assertEqual((self.pbx.owner, self.pbx.chan_sip_websocket), ('chan_sip', True))
        self.assertEqual(mod.time.sleep.call_count, 2)
        self.assertIn('chan_sip was not reloaded under a call: 10 seconds were spent waiting for a free line.', output.splitlines())
        self.assertNotIn('WARN', output); self.assertEqual(self.state()['status'], 'removed')

    def test_calls_that_do_not_end_do_not_stop_the_hand_back(self):
        self.pbx.chan_sip_serves(); self.run_install()
        self.calls.clear(); self.pbx.channel_script = [1] * 50
        with mock.patch.object(mod, 'QUIET_LINE_SECONDS', 10): output = self.run_uninstall()
        # The restart the install asked for is cancelled first, with the Desk stopped. Then the hand-back and Issabel's
        # apply each wait their bound, three looks at the line apiece: chan_sip is reloaded after all, and the line says so.
        self.assertEqual(self.asterisk(), [CANCEL, SHOW, COUNT, COUNT, COUNT, UNLOAD, SIP_RELOAD, COUNT, COUNT, COUNT, 'manager reload'])
        warned = ('WARN: calls were still up after 10 seconds, so chan_sip is reloaded now: a configuration reload does not end a call, '
                  'but Asterisk opens its SIP socket afresh.')
        self.assertEqual(output.splitlines().count(warned), 1)
        self.assertEqual((self.pbx.owner, self.pbx.chan_sip_websocket), ('chan_sip', True))
        self.assertEqual(self.state()['status'], 'removed')

    def test_uninstall_removes_a_file_the_desk_created(self):
        self.custom.unlink(); self.pbx.chan_sip_serves()
        with self.written() as atomic:
            self.run_install()
        self.assertEqual(self.text(), BLOCK)
        # Created as asterisk:asterisk 0644, the identity of the AMI account file.
        self.assertEqual(self.block_writes(atomic)[0][0][2:], (0o644, 1000, 1000))
        self.assertEqual(self.state()['sip_websocket'], 'pjsip')
        self.run_uninstall()
        self.assertFalse(self.custom.exists()); self.assertEqual(self.pbx.owner, 'chan_sip')

    def test_uninstall_keeps_what_the_operator_wrote_after_the_takeover(self):
        self.pbx.chan_sip_serves(); self.run_install()
        self.put(FOREIGN + BLOCK + 'tcpenable=yes\n')
        self.calls.clear(); output = self.run_uninstall()
        self.assertEqual(self.text(), FOREIGN + 'tcpenable=yes\n')
        self.assertNotIn('WARN', output); self.assertEqual(self.state()['status'], 'removed')

    # ---- rollback and recovery ----

    def test_rollback_of_the_upgrade_that_moved_the_websocket_gives_it_back_to_chan_sip(self):
        self.existing(); self.pbx.chan_sip_serves()
        self.run_install()
        self.assertEqual(self.state()['sip_websocket'], 'pjsip')
        self.assertEqual(self.state().get('sip_websocket_taken_over'), True)
        self.calls.clear(); output = self.run_rollback()
        self.assertEqual(self.text(), FOREIGN)
        # The restart the upgrade asked Asterisk for is cancelled first, once the files are back and before anything
        # waits for a free line, since a free line is what Asterisk restarts on. Issabel's apply looks at the line;
        # the hand-back looks again before it unloads the transport and reloads chan_sip.
        commands = self.asterisk()
        self.assertEqual(commands, [CANCEL, COUNT, COUNT, UNLOAD, SIP_RELOAD])
        self.assertEqual((self.pbx.modules, self.pbx.owner, self.pbx.chan_sip_websocket), ({'chan_sip.so': 'Running'}, 'chan_sip', True))
        self.assertEqual(self.pbx.reloads, [FOREIGN + BLOCK, FOREIGN])
        state = self.state()
        self.assertEqual(state['version'], '1.2.0'); self.assertNotIn('sip_websocket', state)
        # The restart the upgrade asked Asterisk for is not wanted any more: the request is cancelled.
        self.assertNotIn('sip_websocket_restart', state); self.assertEqual(commands.count(CANCEL), 1)
        # Nor does this installation hold the WebSocket any more: a later removal only takes the block out.
        self.assertNotIn('sip_websocket_taken_over', state)
        self.assertIn('Previous code/config restored and healthy.', output); self.assertNotIn('WARN', output)

    def test_the_rollback_of_an_upgrade_that_only_loaded_the_transport_keeps_the_restart(self):
        # chan_sip is not loaded, so the upgrade only loaded the transport, into an Asterisk it had run in before: the
        # restart is asked for. Its journal says nothing of that load, so the rollback leaves the transport where it is,
        # and the transport still needs the restart: the request is kept, and the doctor keeps warning.
        self.existing(); self.pbx.nothing_serves()
        output = self.run_install()
        self.assertIn(mod.RESTART_WHY, output.splitlines()); self.assertIn('sip_websocket_restart', self.state())
        self.calls.clear(); self.run_rollback()
        self.assertNotIn(CANCEL, self.asterisk()); self.assertEqual(self.pbx.cancels, 0)
        self.assertEqual(self.pbx.modules[PJSIP + '.so'], 'Running')
        self.assertIn('sip_websocket_restart', self.state()); self.assertEqual(self.state()['version'], '1.2.0')
        # The doctor's check of the WebSocket server still says so.
        warning = mod.check_sip_websocket_server()
        self.assertTrue(warning and warning.startswith('Asterisk has not restarted since '), warning)

    def test_a_rollback_that_finds_an_edited_file_names_it(self):
        self.existing(); self.pbx.pjsip_serves(); self.run_install()
        self.proxy.write_text('operator edit\n'); self.calls.clear()
        # The edit is found before anything is stopped or run: the error names the file, and Asterisk is not asked anything.
        with self.assertRaisesRegex(RuntimeError, re.escape('Configuration edited since upgrade; automatic rollback stopped (' + str(self.proxy) + ')')):
            self.run_rollback()
        self.assertEqual(self.asterisk(), []); self.assertEqual(self.state()['version'], '1.2.1')

    def test_rollback_of_an_upgrade_that_only_wrote_the_block_touches_nothing_live(self):
        # PJSIP served the WebSocket before the upgrade; the upgrade only wrote the block for the next start.
        self.existing(); self.pbx.pjsip_serves()
        self.run_install()
        self.assertEqual(self.state()['sip_websocket'], 'pjsip')
        self.calls.clear(); self.run_rollback()
        self.assertEqual(self.text(), FOREIGN)
        # The one console command is the look at the line before Issabel's apply: nothing of the WebSocket was touched.
        self.assertEqual(self.asterisk(), [COUNT])
        self.assertEqual((self.pbx.modules[PJSIP + '.so'], self.pbx.owner), ('Running', 'pjsip'))
        self.assertNotIn('sip_websocket', self.state()); self.assertEqual(self.state()['version'], '1.2.0')

    def test_the_recovery_of_an_interrupted_run_that_only_wrote_the_block_touches_nothing_live(self):
        previous = self.existing(); self.pbx.pjsip_serves()
        transaction = mod.Transaction(); transaction.write(self.custom, FOREIGN + BLOCK)
        directory = transaction.directory
        (directory / 'previous-state.json').write_text(json.dumps(previous))
        self.recording.started = True; self.recording.intent['started'] = True
        state = dict(previous, pending_journal=str(directory / 'journal.json'), pending_current=None, pending_recording=self.recording.intent)
        self.calls.clear()
        with mock.patch('sys.stdout', io.StringIO()):
            mod.recover_pending(state)
        self.assertEqual(self.text(), FOREIGN)
        self.assertNotIn(UNLOAD, self.asterisk()); self.assertNotIn(SIP_RELOAD, self.asterisk())
        self.assertEqual((self.pbx.modules[PJSIP + '.so'], self.pbx.owner), ('Running', 'pjsip'))

    def test_the_recovery_of_an_interrupted_run_gives_the_websocket_back_to_chan_sip(self):
        previous = self.existing(); self.pbx.chan_sip_serves()
        # What an upgrade killed right after its takeover left: the block in the file, noted as the takeover it
        # is, and the WebSocket with PJSIP.
        transaction = mod.Transaction(); transaction.write(self.custom, FOREIGN + BLOCK, note=mod.WEBSOCKET_TAKEOVER)
        self.pbx.answer(SIP_RELOAD); self.pbx.answer(LOAD)
        directory = transaction.directory
        (directory / 'previous-state.json').write_text(json.dumps(previous))
        self.recording.started = True; self.recording.intent['started'] = True
        state = dict(previous, pending_journal=str(directory / 'journal.json'), pending_current=None, pending_recording=self.recording.intent)
        self.calls.clear()
        with mock.patch('sys.stdout', io.StringIO()) as output:
            self.assertEqual(mod.recover_pending(state), previous)
        self.assertEqual(self.text(), FOREIGN)
        commands = self.asterisk()
        self.assertLess(commands.index(UNLOAD), commands.index(SIP_RELOAD))
        # The file was restored before chan_sip was reloaded: the reload of the hand-back saw no block.
        self.assertEqual(self.pbx.reloads, [FOREIGN + BLOCK, FOREIGN])
        self.assertEqual((self.pbx.owner, self.pbx.chan_sip_websocket), ('chan_sip', True))
        self.assertNotIn('WARN', output.getvalue()); self.assertIn('Recovered the interrupted configuration transaction', output.getvalue())

    def test_the_recovery_of_an_interrupted_run_without_the_block_runs_no_websocket_command(self):
        previous = self.existing(); self.pbx.pjsip_serves()
        transaction = mod.Transaction(); transaction.write(self.unit, 'half-written unit\n')
        directory = transaction.directory
        (directory / 'previous-state.json').write_text(json.dumps(previous))
        self.recording.started = True; self.recording.intent['started'] = True
        state = dict(previous, pending_journal=str(directory / 'journal.json'), pending_current=None, pending_recording=self.recording.intent)
        self.calls.clear()
        with mock.patch('sys.stdout', io.StringIO()):
            mod.recover_pending(state)
        self.assertNotIn(UNLOAD, self.asterisk()); self.assertNotIn(SIP_RELOAD, self.asterisk())


if __name__ == '__main__':
    unittest.main()
