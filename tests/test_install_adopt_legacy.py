"""Legacy (1.1.0-era) adoption against an isolated filesystem and fake commands."""
import contextlib
import importlib.util
import io
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import sys
import tempfile
import unittest
from types import SimpleNamespace
from unittest import mock

spec = importlib.util.spec_from_file_location('install_adopt_legacy', Path(__file__).resolve().parents[1] / 'installer/install.py')
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
REAL_RENDER_APACHE = mod.render_apache
REAL_RENDER_ENV = mod.render_env

LEGACY_RELEASE = '1.1.0-59c96ab9ad25'
LEGACY_RUNTIME = '/opt/myteldesk/runtime/node-v24.22.3-linux-x64'
LEGACY_VALUES = {'MYTELDESK_DIRECT_PBX': '1', 'PBX': 'Issabel', 'OS': 'rocky', 'DB_OpDesk': 'OpDesk', 'DB_USER': 'opdesk',
                 'DB_PASSWORD': 'legacy-database-secret', 'DB_HOST': '127.0.0.1', 'AMI_USERNAME': 'mytellpbx_opdesk',
                 'AMI_SECRET': 'legacy-ami-secret', 'PORT': '8765', 'OPDESK_BIND_HOST': '127.0.0.1',
                 'CORS_ALLOWED_ORIGINS': 'https://pbx.example'}
LEGACY_UNIT_TEXT = (
    '[Unit]\nDescription=OpDesk\n[Service]\nUser=asterisk\nEnvironmentFile=/etc/mytellpbx/opdesk.env\n'
    'NoNewPrivileges=yes\nExecStart=' + LEGACY_RUNTIME + '/bin/node /opt/myteldesk/releases/' + LEGACY_RELEASE + '/backend/dist/main.js\n'
    '[Install]\nWantedBy=multi-user.target\n')
LEGACY_PROXY_TEXT = 'ProxyPass "/MytellDesk/" "http://127.0.0.1:8765/"\nProxyPassReverse "/MytellDesk/" "http://127.0.0.1:8765/"\n'
OTHER_PROXY_TEXT = b'ProxyPass "/other/" "http://127.0.0.1:9/"\n'
MANAGER_TEXT = '[general]\nenabled=yes\n#include manager_custom.conf\n'
# The 1.1.0-era AMI account of the owner's server: `command`, but neither `config` nor `user`.
LEGACY_MANAGER_TEXT = (
    '; keep native manager accounts\n[mytellpbx_opdesk]\nsecret=legacy-ami-secret\ndeny=0.0.0.0/0.0.0.0\n'
    'permit=127.0.0.1/255.255.255.255\nread=system,call,agent,reporting,cdr,dialplan\n'
    'write=system,call,agent,originate,command\n')
LEGACY_REDIRECT = 'RedirectMatch 301 "^/opdesk(/.*)?$" "/MytellDesk$1"'
# The browser sidecar block of a 1.2.x Desk in /etc/asterisk/pjsip_custom.conf, with foreign text around it.
FOREIGN_HEAD = b'# written by hand\n[101]\ntype=endpoint\ncontext=from-internal\n'
FOREIGN_TAIL = b'[operator-endpoint]\ntype=endpoint\n'
# The module table of the healthy host this fixture stands for: PJSIP serves the SIP WebSocket and chan_sip is
# not loaded, so nothing competes for it. chan_sip_host() switches a test to a host that loads chan_sip too.
PJSIP_MODULE = 'res_pjsip_transport_websocket'
MODULE_HEADER = 'Module                         Description                              Use Count    Status      Support Level\n'
DESCRIPTIONS = {PJSIP_MODULE + '.so': 'PJSIP WebSocket Transport Support', 'chan_sip.so': 'Session Initiation Protocol (SIP)'}
MODULES = {PJSIP_MODULE + '.so': 'Running'}
# Issabel's chan_sip layout: the generated general settings first, the operator's custom file after them, and
# the Desk's block as ensure_pjsip_websocket() appends it to that file.
SIP_CONF = '[general]\n#include sip_general_additional.conf\n#include sip_general_custom.conf\n#include sip_additional.conf\n'
SIP_GENERAL_FOREIGN = '# written by hand\nallowguest=no\n'
WS_BLOCK = ('; BEGIN MytellDesk browser phone (PJSIP serves the SIP WebSocket; do not edit inside this block)\n'
            'websocket_enabled=no\n; END MytellDesk browser phone\n')


def module_show(pattern, modules):
    """What the fake Asterisk answers to `module show like <pattern>` for the modules it has loaded."""
    names = sorted(name for name in modules if pattern in name)
    return MODULE_HEADER + ''.join('{:<30} {:<40} {:<8} {:<11} core\n'.format(name, DESCRIPTIONS[name], 0, modules[name]) for name in names) \
        + '{} modules loaded\n'.format(len(names))


def sidecar_block(*extensions):
    out = b'; BEGIN MytellDesk browser sidecar (do not edit inside this block)\n'
    for extension in extensions:
        name = extension.encode('ascii')
        out += b'; ' + name + b'w\n[' + name + b'w]\ntype=endpoint\nauth=' + name + b'w\naors=' + name + b'w\n\n'
        out += b'[' + name + b'w](auth)\ntype=auth\npassword=not-a-real-secret\n\n[' + name + b'w](aor)\ntype=aor\n'
    return out + b'; END MytellDesk browser sidecar\n'
SERVICE_CHANGES = (['systemctl', 'disable'], ['systemctl', 'enable'], ['systemctl', 'restart'], ['systemctl', 'start'], ['systemctl', 'stop'])


def fake_pointer_is_symlink(path):
    """The Windows fixture has no symlinks: its fake release pointer is a plain file named current.

    It answers is_symlink() like the symlink it stands for, for the length of one installer call.
    """
    return path.name == 'current' and path.exists()


class AdoptLegacyTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix='myteldesk-adopt-')
        self.addCleanup(self.tmp.cleanup)
        self.home = Path(self.tmp.name)
        self.host, self.root, self.config, self.data = self.home / 'host', self.home / 'app', self.home / 'config', self.home / 'data'
        self.bundle = self.home / 'bundle'
        (self.bundle / 'backend').mkdir(parents=True)
        (self.bundle / 'backend/schema.sql').write_text('CREATE TABLE IF NOT EXISTS users (id INT);')
        self.manifest = {'schema': 1, 'version': '1.2.0', 'source_tree': 'b' * 40}
        self.vad = {'VAD_PYTHON': '/opt/myteldesk/runtime/vad/ready/bin/python', 'VAD_MODEL_PATH': '/opt/myteldesk/runtime/vad/model.onnx', 'VAD_MODEL_SHA256': 'b' * 64}
        self.legacy_values = dict(LEGACY_VALUES)
        self.real_render_apache = mod.render_apache
        real_path = Path

        def translated(value):
            if isinstance(value, real_path): return value
            text = os.fspath(value)
            if text.startswith(('/etc/', '/opt/opdesk', '/opt/OpDesk', '/usr/local/sbin/', '/run/')):
                return self.host / text.lstrip('/')
            return real_path(value)
        self.path = translated
        self.unit = self.path('/etc/systemd/system/myteldesk.service')
        self.proxy = self.path('/etc/httpd/conf.d/myteldesk.conf')
        self.ami = self.path('/etc/asterisk/manager_myteldesk.conf')
        self.wrapper = self.path('/usr/local/sbin/myteldesk')
        self.manager, self.custom = self.path('/etc/asterisk/manager.conf'), self.path('/etc/asterisk/manager_custom.conf')
        self.legacy_unit = self.path('/etc/systemd/system/mytellpbx-opdesk.service')
        self.legacy_env = self.path('/etc/mytellpbx/opdesk.env')
        self.legacy_proxy = self.path('/etc/httpd/conf.d/mytellpbx-opdesk.conf')
        self.other_proxy = self.path('/etc/httpd/conf.d/other-product.conf')
        self.env, self.state_file = self.config / 'myteldesk.env', self.config / 'installation.json'
        self.legacy_main = self.root / 'releases' / LEGACY_RELEASE / 'backend/dist/main.js'
        self.legacy_node = self.root / 'runtime' / 'node-v24.22.3-linux-x64/bin/node'
        for name, text in [('/etc/os-release', 'ID=rocky\nVERSION_ID=8.10\n'), ('/etc/issabel.conf', 'mysqlrootpwd=fake\n'),
                           ('/etc/asterisk/manager.conf', MANAGER_TEXT), ('/etc/asterisk/manager_custom.conf', LEGACY_MANAGER_TEXT)]:
            p = translated(name); p.parent.mkdir(parents=True, exist_ok=True); p.write_bytes(text.encode('utf-8'))
        translated('/etc/httpd/conf.d').mkdir(parents=True)
        self.write_legacy_tree()
        # Service state the fake systemctl keeps, so is-active answers like the real one.
        self.calls = []; self.active = {'httpd', 'mariadb', 'asterisk', 'mytellpbx-opdesk'}; self.enabled = {'httpd', 'mariadb', 'asterisk', 'mytellpbx-opdesk'}
        self.httpd_tests = []; self.fail_httpd_test_at = None

        def command(argv, *args, **kwargs):
            self.calls.append(argv)
            text, code = '', 0
            if argv[:2] == ['asterisk', '-V']: text = 'Asterisk 20.12.0'
            elif argv[:2] == ['httpd', '-M']: text = 'proxy_module\nproxy_http_module\nproxy_wstunnel_module'
            elif argv[:2] == ['asterisk', '-rx']:
                text = 'Manager (AMI): Yes'
                if argv[2].startswith('module show like '): text = module_show(argv[2][len('module show like '):], self.modules)
                if argv[2].startswith('database get '): text = self.asterisk_db.get(argv[2][len('database get '):], 'Database entry not found.\n')
                # Loading the transport starts it and unloading it takes it out of the table; chan_sip's reload prints nothing.
                if argv[2] == 'module load ' + PJSIP_MODULE + '.so': self.modules[PJSIP_MODULE + '.so'] = 'Running'
                if argv[2] == 'module unload ' + PJSIP_MODULE + '.so': self.modules.pop(PJSIP_MODULE + '.so', None)
                if argv[2] in self.asterisk_fail: code = 1
            elif '-e' in argv: text = '$2b$12$' + 'x' * 53
            elif argv[:2] == ['httpd', '-t']:
                self.httpd_tests.append(argv)
                if self.fail_httpd_test_at == len(self.httpd_tests): code = 1
            elif argv[0] == 'systemctl':
                names = [word for word in argv[2:] if not word.startswith('--')]
                if argv[1] == 'disable': self.enabled.difference_update(names)
                if argv[1] == 'stop' or '--now' in argv: self.active.difference_update(names)
                if argv[1] == 'enable': self.enabled.update(names)
                if argv[1] in ('start', 'restart'): self.active.update(names)
                if argv[1] == 'is-active': code = 0 if names[0] in self.active else 3
                if argv[1] == 'is-enabled': code = 0 if names[0] in self.enabled else 1
            return SimpleNamespace(stdout=text, returncode=code, stderr='')

        self.sql = []; self.grant_sql = []; self.hosts = 'localhost\n'
        # What the fake `asterisk -rx` answers for `database get`, which of its commands fail, and its module table.
        self.asterisk_db = {}; self.asterisk_fail = set(); self.modules = dict(MODULES)
        # What the sip table answers when the installer looks for chan_sip phones on a WebSocket.
        self.transport_rows = ''

        def database(sql, password, name=None):
            self.sql.append(sql)
            # Only the adoption's own host query lists the host rows of the legacy account;
            # the collision query of a fresh install finds nothing.
            if sql.startswith('SELECT Host FROM mysql.user WHERE User='): return self.hosts
            # The transport rows of Issabel's sip table are read, never written: they are no grant.
            if sql.startswith('SELECT s.id, s.data FROM asterisk.sip s LEFT JOIN asterisk.devices d ON'): return self.transport_rows
            self.grant_sql.append(sql); return ''

        def node(_bundle):
            p = self.root / 'runtime/node/bin/node'; p.parent.mkdir(parents=True, exist_ok=True); p.write_text('fake-node'); return p
        patches = [mock.patch.object(mod, 'Path', side_effect=translated), mock.patch.object(mod, 'ROOT', self.root),
                   mock.patch.object(mod, 'CONFIG', self.config), mock.patch.object(mod, 'DATA', self.data),
                   mock.patch.object(mod, 'UNIT', self.unit), mock.patch.object(mod, 'PROXY', self.proxy), mock.patch.object(mod, 'AMI', self.ami),
                   mock.patch.object(mod, 'ENV', self.env), mock.patch.object(mod, 'STATE', self.state_file),
                   mock.patch.object(mod, 'LEGACY_UNIT', self.legacy_unit), mock.patch.object(mod, 'LEGACY_ENV', self.legacy_env),
                   mock.patch.object(mod, 'HTTPD_CONF', self.path('/etc/httpd/conf.d')),
                   mock.patch.object(mod, 'verify_bundle', return_value=self.manifest), mock.patch.object(mod, 'root_owned'),
                   mock.patch.object(mod, 'ensure_runtime', side_effect=node), mock.patch.object(mod, 'run', side_effect=command),
                   mock.patch.object(mod, 'mysql', side_effect=database), mock.patch.object(mod, 'root_database_password', return_value='fake'),
                   mock.patch.object(mod, 'wait_health', return_value={'status': 'ok', 'ami_connected': True}),
                   mock.patch.object(mod, 'verify_app'), mock.patch.object(mod, 'verify_proxy'), mock.patch.object(mod, 'backup_database'),
                   mock.patch.object(mod, 'render_systemd', return_value='[Service]\nUser=asterisk\n'),
                   mock.patch.object(mod, 'render_apache', return_value='# own prefix only\n'),
                   # A Windows data path cannot pass the real render_env(); the adoption test replaces it when needed.
                   mock.patch.object(mod, 'render_env', side_effect=lambda d: ''.join(k + '=' + str(v) + '\n' for k, v in sorted(d.items()))),
                   mock.patch.object(mod, 'read_state', side_effect=lambda: json.loads(self.state_file.read_text()) if self.state_file.exists() else None),
                   mock.patch.object(mod.os, 'chown', create=True),
                   mock.patch.object(mod.os, 'uname', return_value=SimpleNamespace(machine='x86_64'), create=True),
                   mock.patch.dict(sys.modules, {'pwd': SimpleNamespace(getpwnam=lambda _: SimpleNamespace(pw_uid=1000)),
                                                 'grp': SimpleNamespace(getgrnam=lambda _: SimpleNamespace(gr_gid=1000))})]
        if os.name == 'nt': patches.append(mock.patch.object(Path, 'symlink_to', lambda p, target, *a, **k: p.write_text(str(target))))
        for patch in patches: patch.start(); self.addCleanup(patch.stop)
        # Every doctor check is its own function; none of them reaches the host here.
        self.checks = {}
        for name in ('check_webrtc_http', 'check_webrtc_transport', 'check_sip_ws_upgrade', 'check_dtls_certificate',
                     'check_pjsip_custom_writable', 'check_ami_pjsip_reload', 'check_db_grants'):
            patch = mock.patch.object(mod, name, return_value=None, create=True)
            self.checks[name] = patch.start(); self.addCleanup(patch.stop)
        provision_patch = mock.patch.object(mod, 'ensure_vad', return_value=self.vad, create=True)
        self.provision = provision_patch.start(); self.addCleanup(provision_patch.stop)
        doctor_patch = mock.patch.object(mod, 'doctor_vad', return_value={'status': 'ok', 'engine': 'silero'}, create=True)
        self.doctor = doctor_patch.start(); self.addCleanup(doctor_patch.stop)
        self.recording = SimpleNamespace(record={'schema': 1, 'fixture': 'owned-module'}, intent={'fixture': 'module-intent'}, release='<fixture-release>',
                                         started=False, activate=mock.Mock(), doctor=mock.Mock(), before_restore=mock.Mock(),
                                         after_restore=mock.Mock(), remove=mock.Mock(), untouched=mock.Mock())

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

    def write_legacy_tree(self):
        # The 1.1.0-era layout: release and runtime under /opt/myteldesk, unit, environment and Apache file.
        self.root.mkdir(exist_ok=True)
        self.legacy_main.parent.mkdir(parents=True, exist_ok=True); self.legacy_main.write_bytes(b'legacy backend entry\n')
        self.legacy_node.parent.mkdir(parents=True, exist_ok=True); self.legacy_node.write_bytes(b'legacy-node')
        for path in (self.legacy_unit, self.legacy_env, self.legacy_proxy, self.other_proxy): path.parent.mkdir(parents=True, exist_ok=True)
        self.legacy_unit.write_bytes(LEGACY_UNIT_TEXT.encode('utf-8'))
        self.legacy_env.write_bytes(''.join(key + '=' + value + '\n' for key, value in self.legacy_values.items()).encode('utf-8'))
        self.legacy_proxy.write_bytes(LEGACY_PROXY_TEXT.encode('utf-8'))
        self.other_proxy.write_bytes(OTHER_PROXY_TEXT)
        self.legacy_bytes = {path: path.read_bytes() for path in (self.legacy_unit, self.legacy_env, self.legacy_proxy, self.other_proxy)}

    def reset(self, **env_changes):
        # A complete 1.1.0-era tree again, as setUp left it, with the given environment
        # changes (None removes a key); nothing of a previous adoption remains.
        for path in (self.config, self.data): shutil.rmtree(path, ignore_errors=True)
        for path in (self.unit, self.proxy, self.ami, self.wrapper, self.legacy_proxy.with_name('mytellpbx-opdesk.conf.adopted')):
            if path.exists(): path.unlink()
        self.calls.clear(); self.sql.clear(); self.grant_sql.clear()
        self.asterisk_db = {}; self.asterisk_fail = set()
        self.modules = dict(MODULES); self.transport_rows = ''
        # Call counters of the previous run do not leak into the next one.
        for double in (mod.backup_database, mod.verify_app, mod.verify_proxy, mod.apply_native_recording, self.recording.activate,
                       self.recording.doctor, self.recording.before_restore, self.recording.after_restore):
            double.reset_mock()
        self.recording.started = False
        self.active = {'httpd', 'mariadb', 'asterisk', 'mytellpbx-opdesk'}; self.enabled = {'httpd', 'mariadb', 'asterisk', 'mytellpbx-opdesk'}
        self.legacy_values = dict(LEGACY_VALUES)
        for key, value in env_changes.items():
            if value is None: self.legacy_values.pop(key, None)
            else: self.legacy_values[key] = value
        self.write_legacy_tree()

    def chan_sip_host(self, transport='Not Running'):
        """A host that loads chan_sip beside PJSIP, as Issabel 5 does; `transport` is what the module table says
        about the WebSocket transport. Returns /etc/asterisk/sip_general_custom.conf, inside Issabel's layout."""
        self.modules = {PJSIP_MODULE + '.so': transport, 'chan_sip.so': 'Running'}
        for name, text in (('/etc/asterisk/sip.conf', SIP_CONF), ('/etc/asterisk/sip_general_additional.conf', 'websocket_enabled=yes\n'),
                           ('/etc/asterisk/sip_general_custom.conf', SIP_GENERAL_FOREIGN)):
            path = self.path(name); path.parent.mkdir(parents=True, exist_ok=True); path.write_bytes(text.encode('utf-8'))
        return self.path('/etc/asterisk/sip_general_custom.conf')

    def adopt(self, public_url='https://pbx.example'):
        output = io.StringIO()
        try:
            with mock.patch('sys.stdout', output):
                mod.install(self.bundle, public_url, adopt=True)
        finally:
            self.output = output.getvalue()
        return self.output

    def install(self, public_url='https://pbx.example'):
        # A run without the flag, exactly as the operator types it on an adopted host.
        output = io.StringIO()
        with mock.patch('sys.stdout', output):
            mod.install(self.bundle, public_url)
        return output.getvalue()

    def position(self, prefix):
        return next(index for index, argv in enumerate(self.calls) if argv[:len(prefix)] == prefix)

    def state(self):
        return json.loads(self.state_file.read_text())

    def assert_legacy_untouched(self):
        for path, content in self.legacy_bytes.items(): self.assertEqual(path.read_bytes(), content, str(path))
        self.assertEqual(self.legacy_main.read_bytes(), b'legacy backend entry\n')
        self.assertFalse(self.legacy_proxy.with_name('mytellpbx-opdesk.conf.adopted').exists())

    def assert_no_service_change(self):
        # The read-only is-active/is-enabled probes of the preflight and the evidence are allowed.
        self.assertFalse([argv for argv in self.calls if argv[:2] in SERVICE_CHANGES], self.calls)

    def test_adopt_legacy_upgrades_in_place_in_order_and_keeps_the_legacy_data(self):
        mod.render_apache.side_effect = self.real_render_apache
        checked_at = []

        def grants_hold(values):
            # Applied as root first, then proven with the account's own login.
            self.assertEqual((values['DB_USER'], values['DB_PASSWORD']), ('opdesk', 'legacy-database-secret'))
            self.assertTrue(self.grant_sql)
            checked_at.append(len(self.calls))
        self.checks['check_db_grants'].side_effect = grants_hold
        self.adopt()
        # Order: grants proven, old unit stopped, manager reloaded, new unit enabled and started, Apache activated.
        enable_new = self.position(['systemctl', 'enable', 'myteldesk'])
        stop_old = self.position(['systemctl', 'disable', '--now', 'mytellpbx-opdesk'])
        # The call count at check time is the index of the next recorded call: the stop of
        # the old unit is the first command after the gate.
        self.assertLessEqual(checked_at[0], stop_old)
        self.assertLess(stop_old, self.position(['asterisk', '-rx', 'manager reload']))
        self.assertLess(self.position(['asterisk', '-rx', 'manager reload']), enable_new)
        self.assertLess(enable_new, self.position(['systemctl', 'restart', 'myteldesk']))
        self.assertLess(self.position(['systemctl', 'restart', 'myteldesk']), self.position(['systemctl', 'reload', 'httpd']))
        self.assertFalse(self.legacy_unit.exists())
        # Apache: the old file renamed, an unrelated file untouched, the new file with both blocks.
        adopted = self.legacy_proxy.with_name('mytellpbx-opdesk.conf.adopted')
        self.assertEqual(adopted.read_bytes(), LEGACY_PROXY_TEXT.encode('utf-8')); self.assertFalse(self.legacy_proxy.exists())
        self.assertEqual(self.other_proxy.read_bytes(), OTHER_PROXY_TEXT)
        proxy = self.proxy.read_text()
        self.assertTrue(proxy.startswith(self.real_render_apache()), proxy)
        self.assertIn(LEGACY_REDIRECT, proxy)
        self.assertIn('ProxyPass "/sip-ws" "ws://127.0.0.1:8088/ws"', proxy)
        # Environment: the legacy database credentials, endpoint and origin; the keys of a current install.
        values = mod.read_key_values(self.env)
        for key in ('DB_USER', 'DB_PASSWORD', 'DB_HOST', 'DB_OpDesk', 'PORT', 'OPDESK_BIND_HOST', 'CORS_ALLOWED_ORIGINS'):
            self.assertEqual(values[key], self.legacy_values[key], key)
        self.assertEqual((values['OS'], values['PBX'], values['MYTELDESK_DIRECT_PBX'], values['OPDESK_BASE_PATH'], values['OPDESK_DOMAIN']),
                         ('Linux', 'Issabel', '1', '/MytellDesk/', 'pbx.example'))
        self.assertTrue(values['OPDESK_ADMIN_INIT_HASH_FILE'].endswith('bootstrap-admin.hash'))
        for key, value in self.vad.items(): self.assertEqual(values[key], value)
        for key in ('JWT_SECRET', 'OPDESK_BRIDGE_PW'):
            self.assertEqual(len(values[key]), 48, key)
        # The installer's standard AMI account, with a new secret; the legacy pair stays in the legacy file.
        self.assertEqual(values['AMI_USERNAME'], 'myteldesk')
        self.assertEqual(len(values['AMI_SECRET']), 48); self.assertNotEqual(values['AMI_SECRET'], 'legacy-ami-secret')
        self.assertEqual(self.ami.read_text().splitlines()[:2], ['[myteldesk]', 'secret=' + values['AMI_SECRET']])
        self.assertEqual(self.ami.read_text(),
                         '[myteldesk]\nsecret=' + values['AMI_SECRET'] + '\ndeny=0.0.0.0/0.0.0.0\npermit=127.0.0.1/255.255.255.255\n'
                         'read=system,call,log,verbose,command,agent,user,config,dtmf,reporting,cdr,dialplan\n'
                         'write=system,call,agent,user,config,command,originate\nwritetimeout=5000\n')
        # The include comes from manager.conf itself; the file of the legacy account is byte-identical.
        self.assertEqual(self.manager.read_bytes(), (MANAGER_TEXT + '#include manager_myteldesk.conf\n').encode('utf-8'))
        self.assertEqual(self.custom.read_bytes(), LEGACY_MANAGER_TEXT.encode('utf-8'))
        self.assertIn(['asterisk', '-rx', 'manager reload'], self.calls)
        self.assertEqual(self.unit.read_bytes(), b'[Service]\nUser=asterisk\n')
        self.assertEqual(self.wrapper.read_bytes(), ('#!/bin/sh\nexec ' + sys.executable + ' -B /opt/myteldesk/current/installer/install.py "$@"\n').encode('utf-8'))
        # The previous installation is kept: environment file, release, runtime.
        self.assertEqual(self.legacy_env.read_bytes(), self.legacy_bytes[self.legacy_env])
        self.assertEqual(self.legacy_main.read_bytes(), b'legacy backend entry\n')
        self.assertEqual(self.legacy_node.read_bytes(), b'legacy-node')
        release = self.root / 'releases' / ('1.2.0-' + 'b' * 12)
        current = self.root / 'current'
        self.assertEqual(os.readlink(str(current)) if current.is_symlink() else current.read_text(), str(release))
        # State: an installer-owned installation that remembers where it came from.
        state = self.state()
        self.assertEqual(state['status'], 'ready'); self.assertEqual(state['version'], '1.2.0'); self.assertEqual(state['tree'], 'b' * 40)
        self.assertEqual(state['adopted_from'], {'unit': str(self.legacy_unit), 'env': str(self.legacy_env),
                                                 'release': str(self.root / 'releases' / LEGACY_RELEASE)})
        self.assertEqual(state['previous']['version'], '1.1.0'); self.assertTrue(state['previous']['legacy']['enabled'])
        self.assertEqual(state['public_url'], 'https://pbx.example/MytellDesk/')
        # Backups of everything the adoption replaces or renames, private, inside the transaction directory.
        journal = Path(state['last_journal']).parent
        self.assertEqual((journal / 'legacy-mytellpbx-opdesk.service').read_bytes(), LEGACY_UNIT_TEXT.encode('utf-8'))
        self.assertEqual((journal / 'legacy-opdesk.env').read_bytes(), self.legacy_bytes[self.legacy_env])
        self.assertEqual((journal / 'legacy-httpd-mytellpbx-opdesk.conf').read_bytes(), LEGACY_PROXY_TEXT.encode('utf-8'))
        self.assertTrue((journal / 'legacy.json').is_file())
        entries = json.loads(Path(state['last_journal']).read_text())
        self.assertEqual({entry['path'] for entry in entries},
                         {str(path) for path in (self.env, self.wrapper, self.ami, self.manager, self.unit, self.proxy)})
        parent = next(entry for entry in entries if entry['path'] == str(self.manager))
        self.assertEqual(Path(parent['before']).read_bytes(), MANAGER_TEXT.encode('utf-8'))
        # Grants: only the asterisk write grant, for the host row that exists.
        self.assertEqual(self.grant_sql, ["GRANT SELECT, INSERT, UPDATE, DELETE ON `asterisk`.* TO 'opdesk'@'localhost';\n"])
        self.assertEqual(self.sql[0], "SELECT Host FROM mysql.user WHERE User='opdesk';")
        mod.backup_database.assert_called_once_with('fake', mock.ANY, 'OpDesk')
        mod.verify_app.assert_called_once_with('fake', mock.ANY, 'OpDesk')
        mod.wait_health.assert_called_once_with()
        self.assertIn('Legacy Desk adopted. URL: https://pbx.example/MytellDesk/', self.output)
        self.assertIn('[7/7]', self.output)
        self.assertNotIn('legacy-database-secret', self.output); self.assertNotIn('legacy-ami-secret', self.output)
        self.assertNotIn(values['AMI_SECRET'], self.output); self.assertNotIn(values['DB_PASSWORD'], self.output)

    def test_adoption_grants_the_asterisk_write_on_every_existing_host_of_the_account(self):
        # The owner's account is opdesk@127.0.0.1; a second host row gets the same single grant.
        self.hosts = 'localhost\n127.0.0.1\n'
        self.adopt()
        grant = 'GRANT SELECT, INSERT, UPDATE, DELETE ON `asterisk`.* TO '
        self.assertEqual(self.grant_sql, [grant + "'opdesk'@'localhost';\n" + grant + "'opdesk'@'127.0.0.1';\n"])
        self.assertEqual(self.sql[0], "SELECT Host FROM mysql.user WHERE User='opdesk';")

    def test_adoption_stops_before_any_change_when_the_account_does_not_exist(self):
        self.hosts = ''
        with self.assertRaisesRegex(RuntimeError, 'account opdesk named by the legacy environment does not exist'):
            self.adopt()
        self.assertEqual(self.grant_sql, []); self.assertEqual(len(self.sql), 1)
        self.assertFalse(self.config.exists()); self.assertFalse(self.data.exists()); self.assertFalse(self.state_file.exists())
        self.assert_legacy_untouched(); self.assert_no_service_change()
        self.assertFalse(self.recording.started); mod.backup_database.assert_not_called()
        self.assertNotIn('Legacy Desk adopted.', self.output)

    def test_legacy_layout_without_the_flag_is_still_refused_and_names_the_flag(self):
        with self.assertRaisesRegex(RuntimeError, 'adopt-legacy'):
            self.install()
        mod.mysql.assert_not_called()
        self.assertFalse(self.state_file.exists()); self.assertFalse(self.env.exists())
        self.assert_legacy_untouched(); self.assertFalse(self.config.exists())
        self.assert_no_service_change()

    def test_adopt_legacy_returns_to_the_previous_unit_when_the_new_one_is_unhealthy(self):
        mod.wait_health.side_effect = [RuntimeError('Backend/AMI did not become ready'), {'status': 'ok', 'ami_connected': True}]
        with self.assertRaisesRegex(RuntimeError, 'Backend/AMI did not become ready'):
            self.adopt()
        self.assert_legacy_untouched()
        for path in (self.env, self.unit, self.proxy, self.wrapper, self.ami, self.state_file, self.root / 'current'):
            self.assertFalse(path.exists(), str(path))
        self.assertEqual(self.manager.read_bytes(), MANAGER_TEXT.encode('utf-8'))
        self.assertEqual(self.custom.read_bytes(), LEGACY_MANAGER_TEXT.encode('utf-8'))
        self.assertEqual(self.legacy_node.read_bytes(), b'legacy-node')
        for argv in (['systemctl', 'disable', 'myteldesk'], ['systemctl', 'enable', 'mytellpbx-opdesk'],
                     ['systemctl', 'start', 'mytellpbx-opdesk'], ['asterisk', '-rx', 'manager reload'], ['httpd', '-t'],
                     ['systemctl', 'reload', 'httpd']):
            self.assertIn(argv, self.calls)
        self.assertNotIn(['systemctl', 'restart', 'mytellpbx-opdesk'], self.calls)
        # The manager was reloaded once for the new account and once to drop it again.
        self.assertEqual(self.calls.count(['asterisk', '-rx', 'manager reload']), 2)
        self.recording.before_restore.assert_called_once_with(); self.recording.after_restore.assert_called_once_with()
        mod.apply_native_recording.assert_called_once()
        self.assertNotIn('Legacy Desk adopted.', self.output)

    def test_return_leaves_a_previous_unit_that_was_never_stopped_running(self):
        # The failure comes before the old unit was stopped and before the manager was
        # reloaded: the previous unit keeps running, and nothing of it changes.
        with mock.patch.object(mod, 'service_unit', side_effect=RuntimeError('unit render failed')):
            with self.assertRaisesRegex(RuntimeError, 'unit render failed'):
                self.adopt()
        self.assert_legacy_untouched()
        for path in (self.env, self.wrapper, self.ami, self.unit, self.proxy, self.state_file):
            self.assertFalse(path.exists(), str(path))
        self.assertEqual(self.manager.read_bytes(), MANAGER_TEXT.encode('utf-8'))
        self.assertNotIn(['asterisk', '-rx', 'manager reload'], self.calls)
        self.assertNotIn(['systemctl', 'disable', '--now', 'mytellpbx-opdesk'], self.calls)
        self.assertNotIn(['systemctl', 'start', 'mytellpbx-opdesk'], self.calls)
        self.assertNotIn(['systemctl', 'restart', 'mytellpbx-opdesk'], self.calls)
        self.recording.before_restore.assert_called_once_with(); self.recording.after_restore.assert_called_once_with()

    def test_adoption_failure_before_the_first_change_touches_nothing(self):
        self.provision.side_effect = RuntimeError('VAD probe failed')
        with self.assertRaisesRegex(RuntimeError, 'VAD probe failed'):
            self.adopt()
        self.assert_no_service_change()
        self.assert_legacy_untouched()
        for path in (self.env, self.unit, self.proxy, self.ami, self.state_file):
            self.assertFalse(path.exists(), str(path))
        self.assertEqual(self.manager.read_bytes(), MANAGER_TEXT.encode('utf-8'))
        self.assertEqual(self.grant_sql, [])
        self.assertFalse(self.recording.started)

    # ---- Task 2: evidence strictness and the environment, grant and URL rules ----

    def test_adopt_legacy_refuses_on_incomplete_evidence_without_changes(self):
        def drop(path): return lambda: path.unlink()

        def other_root():
            self.legacy_unit.write_bytes(LEGACY_UNIT_TEXT.replace('/opt/myteldesk/releases/', '/opt/other/releases/').encode('utf-8'))

        def other_entry():
            self.legacy_unit.write_bytes(LEGACY_UNIT_TEXT.replace(
                'ExecStart=' + LEGACY_RUNTIME + '/bin/node /opt/myteldesk/releases/' + LEGACY_RELEASE + '/backend/dist/main.js',
                '# /opt/myteldesk/releases/ was the old root\nExecStart=/usr/bin/node /opt/other/main.js').encode('utf-8'))

        def unversioned_release():
            other = self.root / 'releases/latest/backend/dist/main.js'
            other.parent.mkdir(parents=True, exist_ok=True); other.write_bytes(b'x')
            self.legacy_unit.write_bytes(LEGACY_UNIT_TEXT.replace(LEGACY_RELEASE, 'latest').encode('utf-8'))

        def without(key): return lambda: self.reset(**{key: None})

        def with_value(key, value): return lambda: self.reset(**{key: value})

        def state_file():
            self.config.mkdir(); self.state_file.write_text(json.dumps({'owner': 'MytelDesk', 'schema': 1, 'status': 'preparing'}))

        def leftover(path):
            return lambda: (path.parent.mkdir(parents=True, exist_ok=True), path.write_bytes(b'leftover'))
        adopted = self.legacy_proxy.with_name('mytellpbx-opdesk.conf.adopted')
        cases = [
            ('unit file removed', drop(self.legacy_unit), 'mytellpbx-opdesk.service'),
            ('unit runs a release elsewhere', other_root, 'releases/'),
            ('unit does not start the release entry', other_entry, 'does not start a release'),
            ('legacy release has no main.js', drop(self.legacy_main), 'not a complete release'),
            ('legacy release is not a version tree', unversioned_release, 'not a complete release'),
            ('environment file removed', drop(self.legacy_env), 'opdesk.env'),
            ('DB_USER missing', without('DB_USER'), 'DB_USER'),
            ('DB_PASSWORD missing', without('DB_PASSWORD'), 'DB_PASSWORD'),
            ('DB_OpDesk missing', without('DB_OpDesk'), 'DB_OpDesk'),
            ('account name needs SQL quoting', with_value('DB_USER', 'op desk'), 'unsupported SQL quoting'),
            ('schema name needs SQL quoting', with_value('DB_OpDesk', 'Op`Desk'), 'unsupported SQL quoting'),
            ('already owned by the installer', state_file, 'already owned by the installer'),
            ('Apache configuration missing', drop(self.legacy_proxy), 'Apache configuration'),
            ('earlier adoption left .adopted behind', leftover(adopted), 'previous adoption'),
            ('earlier install left a unit behind', leftover(self.unit), 'previous installation attempt'),
            ('earlier install left a proxy behind', leftover(self.proxy), 'previous installation attempt'),
            ('earlier install left an AMI file behind', leftover(self.ami), 'previous installation attempt'),
            ('earlier install left an environment behind', leftover(self.env), 'previous installation attempt'),
            ('earlier install left the wrapper behind', leftover(self.wrapper), 'previous installation attempt'),
        ]
        legacy_files = (self.legacy_unit, self.legacy_env, self.legacy_proxy, self.other_proxy, self.legacy_main, self.manager, self.custom)
        for name, arrange, fragment in cases:
            with self.subTest(case=name):
                self.reset(); arrange()
                kept = {path: path.read_bytes() for path in legacy_files if path.exists()}
                with self.assertRaisesRegex(RuntimeError, fragment):
                    self.adopt()
                self.assert_no_service_change()
                self.assertEqual((self.sql, self.grant_sql), ([], []))
                self.assertFalse(self.data.exists())
                # One case creates the environment file itself, as the leftover it is about.
                if name != 'earlier install left an environment behind': self.assertFalse(self.env.exists())
                # Two cases create that directory themselves, to place the file they are about.
                if name not in ('already owned by the installer', 'earlier install left an environment behind'):
                    self.assertFalse(self.config.exists())
                mod.backup_database.assert_not_called(); self.assertFalse(self.recording.started)
                self.assertEqual({path: path.read_bytes() for path in kept}, kept)
                self.assertNotIn('Legacy Desk adopted.', self.output)

    def test_evidence_passes_every_legacy_file_through_root_owned(self):
        # T-07-12: the unit, the environment and the Apache file are checked before their
        # content is trusted, and a refusal there stops the adoption before any change.
        asked = []
        mod.root_owned.side_effect = lambda path: asked.append(Path(path))
        self.adopt()
        trusted = [str(self.legacy_unit), str(self.legacy_env), str(self.legacy_proxy)]
        self.assertEqual([str(path) for path in asked if str(path) in trusted], trusted)
        self.reset(); asked.clear()

        def refuse_environment(path):
            asked.append(Path(path))
            if Path(path) == self.legacy_env: raise RuntimeError('Installer code/config path must be root-owned and not group/world writable')
        mod.root_owned.side_effect = refuse_environment
        with self.assertRaisesRegex(RuntimeError, 'root-owned'): self.adopt()
        self.assertEqual(asked, [self.legacy_unit, self.legacy_env])
        self.assertEqual((self.sql, self.grant_sql), ([], []))
        self.assertFalse(self.config.exists()); self.assertFalse(self.data.exists())
        self.assert_no_service_change()

    def test_adopt_legacy_tolerates_stale_opdesk_directories_with_a_warning(self):
        stale = [self.path('/opt/opdesk'), self.path('/opt/OpDesk')]
        # One directory on a case-insensitive filesystem; two WARN lines either way.
        for path in stale: path.mkdir(parents=True, exist_ok=True)
        self.adopt()
        self.assertEqual(self.output.count('WARN: legacy pre-release'), 2)
        self.assertIn('WARN: legacy pre-release ' + str(stale[0]) + ' is present and was left untouched', self.output)
        for path in stale:
            self.assertTrue(path.is_dir(), str(path)); self.assertEqual(list(path.iterdir()), [])
        self.assertEqual(self.state()['status'], 'ready')

    def test_adopt_legacy_derives_the_public_url_and_refuses_another(self):
        # Without --public-url the single CORS origin of the legacy environment decides.
        self.adopt(public_url=None)
        self.assertEqual(self.state()['public_url'], 'https://pbx.example/MytellDesk/')
        self.assertEqual(mod.read_key_values(self.env)['OPDESK_DOMAIN'], 'pbx.example')
        self.assertEqual(mod.read_key_values(self.env)['CORS_ALLOWED_ORIGINS'], 'https://pbx.example')
        # Another URL is refused before anything changes: the origin of a legacy Desk is fixed.
        self.reset()
        with self.assertRaisesRegex(RuntimeError, 'fixed by its CORS origin'): self.adopt('https://other.example')
        self.assertEqual((self.sql, self.grant_sql), ([], [])); self.assertFalse(self.config.exists())
        # Several origins, or none: the environment does not name a single origin.
        for origin, url in (('https://a.example,https://b.example', None), ('https://a.example,https://b.example', 'https://a.example'),
                            (None, None)):
            with self.subTest(origin=origin, url=url):
                self.reset(CORS_ALLOWED_ORIGINS=origin)
                with self.assertRaisesRegex(RuntimeError, 'single CORS origin'): self.adopt(url)
                self.assertEqual((self.sql, self.grant_sql), ([], [])); self.assertFalse(self.config.exists())
        # Without an origin the operator passes the URL.
        self.reset(CORS_ALLOWED_ORIGINS=None)
        self.adopt()
        self.assertEqual(self.state()['public_url'], 'https://pbx.example/MytellDesk/')
        # The same origin written differently is the same origin.
        self.reset(CORS_ALLOWED_ORIGINS='https://PBX.example/')
        self.adopt()
        self.assertEqual(self.state()['public_url'], 'https://pbx.example/MytellDesk/')
        self.assertEqual(mod.read_key_values(self.env)['CORS_ALLOWED_ORIGINS'], 'https://pbx.example')

    def test_legacy_grants_touch_only_the_asterisk_schema_of_the_existing_account(self):
        # Pure function. The owner's account: opdesk@127.0.0.1, with read-only access to asterisk.
        values = {'DB_USER': 'opdesk', 'DB_PASSWORD': 'legacy-database-secret', 'DB_OpDesk': 'OpDesk'}
        sql = mod.legacy_database_sql(values, ['127.0.0.1'])
        self.assertEqual(sql, "GRANT SELECT, INSERT, UPDATE, DELETE ON `asterisk`.* TO 'opdesk'@'127.0.0.1';\n")
        for forbidden in ('CREATE DATABASE', 'CREATE USER', 'IDENTIFIED BY', 'ALTER USER', 'DROP ', 'ON *.*', 'FLUSH',
                          'legacy-database-secret', 'OpDesk', 'asteriskcdrdb'):
            self.assertNotIn(forbidden, sql)
        # Two host rows: two statements, in the order MariaDB listed them.
        sql = mod.legacy_database_sql(values, ['localhost', '127.0.0.1'])
        self.assertEqual(sql.count('GRANT SELECT, INSERT, UPDATE, DELETE ON `asterisk`.* TO '), 2)
        self.assertEqual(sql.splitlines()[1], "GRANT SELECT, INSERT, UPDATE, DELETE ON `asterisk`.* TO 'opdesk'@'127.0.0.1';")
        # A hostile host value is a literal, never SQL (T-07-11).
        sql = mod.legacy_database_sql(values, ["evil'host", 'a\\b'])
        self.assertEqual(sql, "GRANT SELECT, INSERT, UPDATE, DELETE ON `asterisk`.* TO 'opdesk'@'evil''host';\n"
                              "GRANT SELECT, INSERT, UPDATE, DELETE ON `asterisk`.* TO 'opdesk'@'a\\\\b';\n")
        self.assertEqual(mod.sql_literal("it's"), "'it''s'"); self.assertEqual(mod.sql_literal('a\\b'), "'a\\\\b'")
        for user in ('evil user', "op' desk", 'op`desk', '', 'op\ndesk'):
            with self.subTest(user=user), self.assertRaises(ValueError):
                mod.legacy_database_sql(dict(values, DB_USER=user), ['localhost'])
        for hosts in ([], [''], ['', None]):
            with self.subTest(hosts=hosts), self.assertRaises(ValueError):
                mod.legacy_database_sql(values, hosts)

    def test_legacy_env_keeps_credentials_sets_current_keys_and_generates_only_what_is_missing(self):
        # Pure function.
        public_url = 'https://pbx.example/MytellDesk/'
        old = dict(self.legacy_values, JWT_SECRET='kept-jwt', OPDESK_BRIDGE_PW='kept-bridge', SETTINGS_ENCRYPTION_KEY_FILE='/srv/keys/settings.key')
        values = mod.legacy_env_values(old, public_url, self.vad)
        # Secrets and the encryption key decision of the old file are kept.
        self.assertEqual((values['JWT_SECRET'], values['OPDESK_BRIDGE_PW'], values['SETTINGS_ENCRYPTION_KEY_FILE']),
                         ('kept-jwt', 'kept-bridge', '/srv/keys/settings.key'))
        self.assertEqual((values['OS'], values['PBX'], values['MYTELDESK_DIRECT_PBX'], values['OPDESK_BASE_PATH'], values['OPDESK_DOMAIN']),
                         ('Linux', 'Issabel', '1', '/MytellDesk/', 'pbx.example'))
        self.assertEqual((values['DB_NAME'], values['DB_CDR'], values['AMI_CONTEXT']), ('asterisk', 'asteriskcdrdb', 'ext-local'))
        for key, value in self.vad.items(): self.assertEqual(values[key], value)
        # The database account, its password, the schema, the endpoint and the origin are the legacy ones.
        for key in ('DB_USER', 'DB_PASSWORD', 'DB_HOST', 'DB_OpDesk', 'PORT', 'OPDESK_BIND_HOST', 'CORS_ALLOWED_ORIGINS'):
            self.assertEqual(values[key], self.legacy_values[key], key)
        # The installer's standard AMI account with a new secret; the legacy pair is not carried.
        self.assertEqual(values['AMI_USERNAME'], 'myteldesk')
        self.assertEqual(len(values['AMI_SECRET']), 48); self.assertNotEqual(values['AMI_SECRET'], 'legacy-ami-secret')
        # Without secrets they are generated, and an unknown key of an old environment is not carried.
        first = mod.legacy_env_values(dict(self.legacy_values, OPERATOR_CHOICE='keep'), public_url, self.vad)
        for key in ('JWT_SECRET', 'OPDESK_BRIDGE_PW'):
            self.assertRegex(first[key], r'^[A-Za-z0-9_-]{48}$')
        self.assertNotIn('OPERATOR_CHOICE', first)
        self.assertNotEqual(first['AMI_SECRET'], values['AMI_SECRET'])
        # render_env() validated exactly the mapping that is returned.
        self.assertIs(mod.render_env.call_args[0][0], first)
        # Encryption key decision: the 1.1.0-era default key file, else the current install's path.
        self.assertEqual(first['SETTINGS_ENCRYPTION_KEY_FILE'], str(self.data / 'secrets/settings.key'))
        legacy_key = self.path('/opt/OpDesk/secrets/settings_encryption.key')
        legacy_key.parent.mkdir(parents=True, exist_ok=True); legacy_key.write_bytes(b'key')
        self.assertEqual(mod.legacy_env_values(self.legacy_values, public_url, self.vad)['SETTINGS_ENCRYPTION_KEY_FILE'],
                         '/opt/OpDesk/secrets/settings_encryption.key')
        inline = mod.legacy_env_values(dict(self.legacy_values, SETTINGS_ENCRYPTION_KEY='inline-key'), public_url, self.vad)
        self.assertEqual(inline['SETTINGS_ENCRYPTION_KEY'], 'inline-key'); self.assertNotIn('SETTINGS_ENCRYPTION_KEY_FILE', inline)
        # An old value that needs quoting is refused by the real render_env, once, before anything is written.
        with mock.patch.object(mod, 'DATA', PurePosixPath('/var/lib/myteldesk')), mock.patch.object(mod, 'render_env', REAL_RENDER_ENV):
            clean = mod.legacy_env_values(self.legacy_values, public_url, self.vad)
            self.assertEqual(clean['OPDESK_ADMIN_INIT_HASH_FILE'], '/var/lib/myteldesk/bootstrap-admin.hash')
            with self.assertRaisesRegex(ValueError, 'unsupported quoting'):
                mod.legacy_env_values(dict(self.legacy_values, JWT_SECRET='bad"secret'), public_url, self.vad)

    # ---- Task 3: an adopted host behaves like an installer-owned host ----

    def test_adopt_legacy_stops_before_the_transaction_when_grants_do_not_hold(self):
        self.checks['check_db_grants'].side_effect = RuntimeError('Desk database account opdesk lacks INSERT, UPDATE, DELETE on the asterisk schema')
        with self.assertRaisesRegex(RuntimeError, 'lacks INSERT, UPDATE, DELETE'): self.adopt()
        # The grants were applied as root, then the account's own login could not prove them.
        self.assertTrue(self.grant_sql)
        self.assert_no_service_change(); self.assert_legacy_untouched()
        for path in (self.env, self.unit, self.proxy, self.state_file): self.assertFalse(path.exists(), str(path))
        self.assertFalse(self.recording.started)
        self.assertEqual(self.manager.read_bytes(), MANAGER_TEXT.encode('utf-8'))
        self.assertNotIn('Legacy Desk adopted.', self.output)

    def test_adopted_installation_is_upgraded_the_normal_way_and_is_a_no_op_for_the_same_release(self):
        self.adopt()
        self.checks['check_db_grants'].reset_mock()
        output = self.install()
        self.assertIn('Already installed and healthy. URL: https://pbx.example/MytellDesk/', output)
        self.assertEqual(self.checks['check_db_grants'].call_args[0][0]['DB_USER'], 'opdesk')
        self.assertEqual(sum(1 for argv in self.calls if argv == ['systemctl', 'disable', '--now', 'mytellpbx-opdesk']), 1)
        mod.wait_health.assert_called_with(20)
        self.assertEqual(self.grant_sql, ["GRANT SELECT, INSERT, UPDATE, DELETE ON `asterisk`.* TO 'opdesk'@'localhost';\n"])

    def test_later_upgrade_of_an_adopted_installation_keeps_the_legacy_account_and_database(self):
        mod.render_apache.side_effect = self.real_render_apache
        self.adopt()
        self.grant_sql.clear(); self.checks['check_db_grants'].reset_mock()
        mod.verify_bundle.return_value = {'schema': 1, 'version': '1.2.1', 'source_tree': 'c' * 40}
        self.install()
        # Only the asterisk grant, for the account that exists: no myteldesk account, no database.
        self.assertEqual(len(self.grant_sql), 1)
        for sql in self.grant_sql:
            self.assertIn("'opdesk'@'localhost'", sql)
            for forbidden in ("'myteldesk'@", 'CREATE DATABASE', 'CREATE USER', 'myteldesk'):
                self.assertNotIn(forbidden, sql)
        self.assertEqual(self.checks['check_db_grants'].call_args[0][0]['DB_USER'], 'opdesk')
        mod.backup_database.assert_called_with('fake', mock.ANY, 'OpDesk')
        state = self.state()
        self.assertEqual((state['version'], state['tree']), ('1.2.1', 'c' * 40))
        self.assertEqual(state['previous']['version'], '1.2.0'); self.assertNotIn('legacy', state['previous'])
        # The host stays an adopted one: the memory of where it came from survives the upgrade.
        self.assertEqual(state['adopted_from'], {'unit': str(self.legacy_unit), 'env': str(self.legacy_env),
                                                 'release': str(self.root / 'releases' / LEGACY_RELEASE)})
        # The legacy Apache routes and the single include in manager.conf survive the upgrade.
        proxy = self.proxy.read_text()
        self.assertTrue(proxy.startswith(self.real_render_apache()), proxy); self.assertIn(LEGACY_REDIRECT, proxy)
        self.assertEqual(proxy, self.real_render_apache() + mod.render_legacy_apache())
        self.assertEqual(self.manager.read_text().count('#include manager_myteldesk.conf'), 1)
        self.assertEqual(self.custom.read_bytes(), LEGACY_MANAGER_TEXT.encode('utf-8'))
        self.assertFalse(self.legacy_unit.exists()); self.assertEqual(self.legacy_env.read_bytes(), self.legacy_bytes[self.legacy_env])
        self.assertEqual(self.legacy_proxy.with_name('mytellpbx-opdesk.conf.adopted').read_bytes(), LEGACY_PROXY_TEXT.encode('utf-8'))

    def test_doctor_passes_on_an_adopted_installation_with_the_legacy_database_name(self):
        self.adopt()
        self.checks['check_db_grants'].reset_mock(); mod.verify_app.reset_mock()
        output = io.StringIO()
        with mock.patch('sys.stdout', output): mod.doctor()
        mod.verify_app.assert_called_with('fake', mock.ANY, 'OpDesk')
        self.checks['check_db_grants'].assert_called_with(mock.ANY)
        self.assertEqual(self.checks['check_db_grants'].call_args[0][0]['DB_PASSWORD'], 'legacy-database-secret')
        # The AMI check reads the account of the adopted environment: the installer's standard one.
        self.assertEqual(self.checks['check_ami_pjsip_reload'].call_args[0][0]['AMI_USERNAME'], 'myteldesk')
        self.assertEqual(re.findall(r'^OK: ([a-z_]+)$', output.getvalue(), re.M),
                         ['service', 'health', 'database', 'schema', 'httpd', 'proxy', 'vad', 'recording', 'webrtc_http', 'webrtc_transport',
                          'sip_websocket_server', 'chan_sip_jitterbuffer', 'sip_ws_upgrade', 'dtls_certificate', 'pjsip_custom_writable', 'ami_pjsip_reload', 'db_grants'])
        self.assertNotIn('legacy-database-secret', output.getvalue())

    # ---- Plan 07-04 Task 1: myteldesk rollback after an adoption ----

    def rollback(self):
        # restore_current() unlinks a symlink; on Windows the fake pointer answers like one.
        output = io.StringIO()
        patches = [mock.patch('sys.stdout', output)]
        if os.name == 'nt': patches.append(mock.patch.object(Path, 'is_symlink', fake_pointer_is_symlink))
        with contextlib.ExitStack() as stack:
            for patch in patches: stack.enter_context(patch)
            mod.rollback()
        return output.getvalue()

    def test_rollback_returns_to_the_previous_unit_after_an_adoption(self):
        self.adopt()
        journal = Path(self.state()['last_journal']).parent
        self.calls.clear()
        output = self.rollback()
        # The 1.1.0-era installation is back byte for byte, and nothing of the installer remains.
        self.assert_legacy_untouched()
        for path in (self.env, self.unit, self.proxy, self.wrapper, self.ami, self.state_file, self.root / 'current'):
            self.assertFalse(path.exists(), str(path))
        self.assertEqual(self.manager.read_bytes(), MANAGER_TEXT.encode('utf-8'))
        self.assertEqual(self.custom.read_bytes(), LEGACY_MANAGER_TEXT.encode('utf-8'))
        self.assertEqual(self.legacy_node.read_bytes(), b'legacy-node')
        for argv in (['systemctl', 'stop', 'myteldesk'], ['systemctl', 'disable', 'myteldesk'],
                     ['systemctl', 'enable', 'mytellpbx-opdesk'], ['systemctl', 'start', 'mytellpbx-opdesk']):
            self.assertIn(argv, self.calls)
        # The new unit is stopped before the previous one is enabled or started, and never started again.
        self.assertLess(self.position(['systemctl', 'stop', 'myteldesk']), self.position(['systemctl', 'enable', 'mytellpbx-opdesk']))
        self.assertNotIn(['systemctl', 'start', 'myteldesk'], self.calls)
        self.assertNotIn('myteldesk', self.active); self.assertIn('mytellpbx-opdesk', self.active)
        # The manager account of the adoption left Asterisk with its file.
        self.assertEqual(self.calls.count(['asterisk', '-rx', 'manager reload']), 1)
        self.assertEqual(mod.apply_native_recording.call_count, 2)  # the adoption and the rollback
        self.recording.before_restore.assert_called_once_with(); self.recording.after_restore.assert_called_once_with()
        self.assertIn('Previous Desk unit restored and healthy. Database data retained; adoption backups are in ' + str(journal), output)
        # The record of the 1.1.0-era installation stays on disk, private, with its copies.
        self.assertEqual(json.loads((journal / 'legacy.json').read_text())['unit'], str(self.legacy_unit))
        self.assertEqual((journal / 'legacy-mytellpbx-opdesk.service').read_bytes(), LEGACY_UNIT_TEXT.encode('utf-8'))
        self.assertEqual((journal / 'legacy-opdesk.env').read_bytes(), self.legacy_bytes[self.legacy_env])
        for secret in ('legacy-database-secret', 'legacy-ami-secret'):
            self.assertNotIn(secret, output)

    def test_after_a_rollback_the_host_is_a_legacy_host_again(self):
        # The installer no longer owns the host: the next install needs the flag again, and a new
        # adoption with it works.
        self.adopt()
        self.rollback()
        self.calls.clear()
        with self.assertRaisesRegex(RuntimeError, 'adopt-legacy'):
            self.install()
        self.assert_legacy_untouched(); self.assert_no_service_change()
        self.adopt()
        self.assertEqual(self.state()['status'], 'ready')
        self.assertEqual(self.state()['previous']['version'], '1.1.0')

    def test_rollback_after_a_later_upgrade_does_not_return_to_the_legacy_unit(self):
        self.adopt()
        mod.verify_bundle.return_value = {'schema': 1, 'version': '1.2.1', 'source_tree': 'c' * 40}
        self.install()  # a normal upgrade of the adopted installation
        self.calls.clear()
        state = self.state()
        self.assertEqual(state['version'], '1.2.1'); self.assertNotIn('legacy', state['previous'])
        self.rollback()
        self.assertNotIn(['systemctl', 'start', 'mytellpbx-opdesk'], self.calls)
        for argv in (['systemctl', 'disable', '--now', 'mytellpbx-opdesk'], ['systemctl', 'enable', 'mytellpbx-opdesk']):
            self.assertNotIn(argv, self.calls)
        self.assertIn(['systemctl', 'start', 'myteldesk'], self.calls)
        self.assertEqual(self.state()['version'], '1.2.0')
        self.assertTrue(self.unit.exists()); self.assertEqual(self.unit.read_bytes(), b'[Service]\nUser=asterisk\n')
        # The 1.1.0-era installation stays where the adoption left it.
        self.assertFalse(self.legacy_unit.exists())
        self.assertEqual(self.legacy_env.read_bytes(), self.legacy_bytes[self.legacy_env])
        self.assertEqual(self.legacy_proxy.with_name('mytellpbx-opdesk.conf.adopted').read_bytes(), LEGACY_PROXY_TEXT.encode('utf-8'))
        # One release back is all there is: the legacy unit is never the next step.
        with self.assertRaisesRegex(RuntimeError, 'No previous installed release'):
            mod.rollback()

    def test_rollback_after_an_adoption_stops_before_any_change_when_a_file_was_edited(self):
        # The journal entries are validated before the running service is stopped: an operator
        # edit to any installer file keeps the adopted Desk exactly as it is.
        self.adopt()
        self.calls.clear()
        self.proxy.write_bytes(b'operator edit\n')
        before = {path: path.read_bytes() for path in (self.unit, self.proxy, self.ami, self.env, self.manager, self.state_file)}
        # The error names the file that was edited.
        with self.assertRaisesRegex(RuntimeError, re.escape('Configuration edited since upgrade; automatic rollback stopped (' + str(self.proxy) + ')')):
            self.rollback()
        self.assertEqual({path: path.read_bytes() for path in before}, before)
        self.assert_no_service_change()
        self.assertFalse(self.legacy_unit.exists())
        self.assertEqual(self.legacy_proxy.with_name('mytellpbx-opdesk.conf.adopted').read_bytes(), LEGACY_PROXY_TEXT.encode('utf-8'))

    # ---- Plan 07-04 Task 2: an interrupted adoption is recovered by the next run ----

    def interrupted(self, writes=True):
        """The state of an adoption that was killed: its recovery record and what it had written.

        With writes it was killed after the environment was written, the previous unit file removed
        and its Apache file renamed, which the adoption does after it stopped and disabled the
        previous unit. Without writes it was killed before its first write.
        """
        legacy, old, url = mod.legacy_evidence('https://pbx.example')
        transaction = mod.Transaction()
        legacy = mod.legacy_backups(transaction, legacy)
        if writes:
            transaction.write(self.env, 'DB_PASSWORD=half-written\n')
            self.legacy_unit.unlink()
            os.rename(self.legacy_proxy, legacy['renamed'][str(self.legacy_proxy)])
            self.active.difference_update(['mytellpbx-opdesk']); self.enabled.difference_update(['mytellpbx-opdesk'])
        self.recording.started = writes
        self.recording.intent['started'] = writes
        state = dict(owner='MytelDesk', schema=1, status='preparing', public_url=url, platform={},
                     pending_journal=str(transaction.directory / 'journal.json'), pending_current=None,
                     pending_recording=self.recording.intent, pending_legacy=legacy)
        self.state_file.write_text(json.dumps(state))
        # From here on self.calls holds the recovering run alone.
        self.calls.clear(); self.sql.clear(); self.grant_sql.clear()
        return legacy, transaction

    def recover(self, adopt=False):
        # The next installer run, started the way the operator starts it: without the flag.
        # Its output is kept in self.output even when the run stops with an error.
        output = io.StringIO()
        patches = [mock.patch('sys.stdout', output)]
        if os.name == 'nt': patches.append(mock.patch.object(Path, 'is_symlink', fake_pointer_is_symlink))
        try:
            with contextlib.ExitStack() as stack:
                for patch in patches: stack.enter_context(patch)
                mod.install(self.bundle, 'https://pbx.example', adopt=adopt)
        finally:
            self.output = output.getvalue()
        return self.output

    def test_interrupted_adoption_is_recovered_on_the_next_run(self):
        legacy, transaction = self.interrupted()
        self.assertIs(json.loads(self.state_file.read_text())['pending_recording']['started'], True)
        with self.assertRaisesRegex(RuntimeError, 'adopt-legacy'):
            self.recover()
        output = self.output
        # The 1.1.0-era installation is back and runs; nothing of the installer remains.
        self.assert_legacy_untouched()
        for path in (self.env, self.unit, self.proxy, self.wrapper, self.ami, self.state_file, self.root / 'current'):
            self.assertFalse(path.exists(), str(path))
        self.assertEqual(self.manager.read_bytes(), MANAGER_TEXT.encode('utf-8'))
        for argv in (['systemctl', 'stop', 'myteldesk'], ['systemctl', 'disable', 'myteldesk'],
                     ['systemctl', 'enable', 'mytellpbx-opdesk'], ['systemctl', 'start', 'mytellpbx-opdesk']):
            self.assertIn(argv, self.calls)
        self.assertIn('mytellpbx-opdesk', self.active); self.assertNotIn('myteldesk', self.active | self.enabled)
        # No AMI account had been written, so the manager was not reloaded; no database was touched.
        self.assertNotIn(['asterisk', '-rx', 'manager reload'], self.calls)
        self.assertEqual((self.sql, self.grant_sql), ([], []))
        self.recording.before_restore.assert_called_once_with(); self.recording.after_restore.assert_called_once_with()
        self.recording.untouched.assert_not_called()
        self.assertIn('Recovered the interrupted legacy adoption; the previous Desk unit is running again. Database data retained; backups in '
                      + str(transaction.directory), output)
        for secret in ('legacy-database-secret', 'legacy-ami-secret', 'half-written'):
            self.assertNotIn(secret, output)

    def test_interrupted_adoption_before_its_first_write_only_drops_the_record(self):
        legacy, transaction = self.interrupted(writes=False)
        with self.assertRaisesRegex(RuntimeError, 'adopt-legacy'):
            self.recover()
        output = self.output
        self.recording.untouched.assert_called_once_with()
        self.recording.before_restore.assert_not_called(); self.recording.after_restore.assert_not_called()
        mod.apply_native_recording.assert_not_called()
        # The previous unit was never stopped, so no service is touched at all.
        self.assert_no_service_change()
        self.assertIn('mytellpbx-opdesk', self.active)
        self.assert_legacy_untouched()
        for path in (self.env, self.unit, self.proxy, self.ami, self.state_file): self.assertFalse(path.exists(), str(path))
        self.assertEqual(self.manager.read_bytes(), MANAGER_TEXT.encode('utf-8'))
        self.assertIn('Recovered the untouched legacy adoption preflight; the previous Desk unit was never stopped.', output)

    def test_the_next_run_with_the_flag_adopts_afresh_after_the_recovery(self):
        # With the record repaired and gone, the flagged run is simply a new adoption.
        self.interrupted()
        output = self.recover(adopt=True)
        self.assertIn('Recovered the interrupted legacy adoption', output)
        self.assertIn('Legacy Desk adopted. URL: https://pbx.example/MytellDesk/', output)
        state = self.state()
        self.assertEqual(state['status'], 'ready'); self.assertEqual(state['version'], '1.2.0')
        self.assertTrue(state['previous']['legacy']['enabled'])
        self.assertNotIn('pending_legacy', state)
        self.assertEqual(self.unit.read_bytes(), b'[Service]\nUser=asterisk\n')
        self.assertEqual(self.legacy_env.read_bytes(), self.legacy_bytes[self.legacy_env])

    def test_interrupted_adoption_that_had_written_the_ami_account_reloads_the_manager_once(self):
        legacy, transaction = self.interrupted()
        transaction.write(self.ami, '[myteldesk]\nsecret=new-ami-secret\n')
        transaction.write(self.manager, MANAGER_TEXT + '#include manager_myteldesk.conf\n')
        self.calls.clear()
        with self.assertRaisesRegex(RuntimeError, 'adopt-legacy'):
            self.recover()
        output = self.output
        self.assertFalse(self.ami.exists())
        self.assertEqual(self.manager.read_bytes(), MANAGER_TEXT.encode('utf-8'))
        self.assertEqual(self.custom.read_bytes(), LEGACY_MANAGER_TEXT.encode('utf-8'))
        # The account file is gone from disk, so the manager drops the account too.
        self.assertEqual(self.calls.count(['asterisk', '-rx', 'manager reload']), 1)
        self.assertLess(self.position(['asterisk', '-rx', 'manager reload']), self.position(['systemctl', 'start', 'mytellpbx-opdesk']))
        self.assertIn(['systemctl', 'start', 'mytellpbx-opdesk'], self.calls)
        self.assertNotIn('new-ami-secret', output)
        self.assertFalse(self.state_file.exists())

    def test_interrupted_adoption_after_its_pointer_was_activated_also_returns(self):
        # Killed between the last change (the current pointer) and the final state file.
        legacy, transaction = self.interrupted()
        for path in (self.unit, self.proxy, self.wrapper, self.ami): transaction.write(path, 'half-written\n')
        release = self.root / 'releases' / ('1.2.0-' + 'b' * 12); release.mkdir(parents=True)
        mod.activate_current(release)
        self.assertTrue((self.root / 'current').exists())
        with self.assertRaisesRegex(RuntimeError, 'adopt-legacy'):
            self.recover()
        output = self.output
        self.assertFalse((self.root / 'current').exists())
        for path in (self.env, self.unit, self.proxy, self.wrapper, self.ami, self.state_file): self.assertFalse(path.exists(), str(path))
        self.assert_legacy_untouched()
        self.assertIn('Recovered the interrupted legacy adoption', output)

    def test_failed_adoption_leaves_no_pending_record(self):
        mod.wait_health.side_effect = [RuntimeError('Backend/AMI did not become ready'), {'status': 'ok', 'ami_connected': True}]
        with self.assertRaisesRegex(RuntimeError, 'Backend/AMI did not become ready'):
            self.adopt()
        self.assertFalse(self.state_file.exists())
        self.assert_legacy_untouched()
        self.assertNotIn('Recovered', self.output)

    def test_failed_return_keeps_the_record_for_the_next_run(self):
        # The new unit is unhealthy and the previous one does not reach health either: the Desk is
        # down, so the record must survive for the next run.
        unhealthy = RuntimeError('Backend/AMI did not become ready')
        mod.wait_health.side_effect = [unhealthy, unhealthy]
        with self.assertRaisesRegex(RuntimeError, 'automatic return to the previous unit failed too'):
            self.adopt()
        state = self.state()
        self.assertEqual(state['status'], 'preparing')
        self.assertEqual(state['pending_legacy']['unit'], str(self.legacy_unit))
        self.assertIs(state['pending_recording']['started'], True)
        for secret in ('legacy-database-secret', 'legacy-ami-secret'): self.assertNotIn(secret, self.output)
        mod.wait_health.side_effect = None; self.calls.clear()
        with self.assertRaisesRegex(RuntimeError, 'adopt-legacy'):
            self.recover()
        output = self.output
        self.assertIn('Recovered the interrupted legacy adoption; the previous Desk unit is running again', output)
        self.assert_legacy_untouched()
        self.assertIn('mytellpbx-opdesk', self.active); self.assertNotIn('myteldesk', self.active | self.enabled)
        self.assertFalse(self.state_file.exists())

    def test_the_pending_record_precedes_the_first_write_and_says_when_writes_began(self):
        # The real module plan carries `started` from its read-only preflight on.
        self.recording.intent['started'] = False
        seen = {}

        def killed(transaction, on_begin=None):
            seen['before'] = self.state_file.read_text()
            self.recording.started = True; self.recording.intent['started'] = True
            on_begin()
            seen['begun'] = self.state_file.read_text()
            transaction.write(self.env, 'DB_PASSWORD=half-written\n')
            raise KeyboardInterrupt('killed after the first write')
        self.recording.activate.side_effect = killed
        with self.assertRaises(KeyboardInterrupt):
            self.adopt()
        first, begun = json.loads(seen['before']), json.loads(seen['begun'])
        self.assertEqual((first['owner'], first['schema'], first['status']), ('MytelDesk', 1, 'preparing'))
        self.assertEqual(first['public_url'], 'https://pbx.example/MytellDesk/')
        self.assertEqual(first['platform'], mod.detect_platform('ID=rocky\nVERSION_ID=8.10\n', 'Asterisk 20.12.0', 'x86_64'))
        self.assertEqual((first['pending_journal'], first['pending_current']), (begun['pending_journal'], None))
        self.assertEqual(Path(first['pending_journal']).name, 'journal.json')
        self.assertEqual(first['pending_legacy']['unit'], str(self.legacy_unit))
        self.assertTrue(Path(first['pending_legacy']['unit_backup']).is_file())
        # The record on disk says that writes began before the first one does.
        self.assertIs(first['pending_recording']['started'], False)
        self.assertIs(begun['pending_recording']['started'], True)
        for secret in ('legacy-database-secret', 'legacy-ami-secret'):
            self.assertNotIn(secret, seen['before'] + seen['begun'])
        # KeyboardInterrupt reaches the return, and the returned adoption drops its record.
        self.assert_legacy_untouched()
        for path in (self.env, self.unit, self.proxy, self.ami, self.state_file): self.assertFalse(path.exists(), str(path))

    # ---- Addition A: myteldesk uninstall removes the browser sidecars ----

    def sidecar_file(self, *extensions):
        # The block of a 1.2.x Desk in /etc/asterisk/pjsip_custom.conf, foreign text around it.
        conf = self.path('/etc/asterisk/pjsip_custom.conf')
        conf.write_bytes(FOREIGN_HEAD + b'\n' + sidecar_block(*extensions) + FOREIGN_TAIL)
        return conf

    def uninstall(self):
        output = io.StringIO()
        with mock.patch('sys.stdout', output):
            mod.uninstall()
        return output.getvalue()

    def assert_desk_uninstalled(self):
        for path in (self.unit, self.proxy, self.ami, self.wrapper): self.assertFalse(path.exists(), str(path))
        self.assertEqual(self.state()['status'], 'removed')

    def test_uninstall_removes_the_browser_sidecars_once_the_desk_is_stopped(self):
        self.adopt()
        conf = self.sidecar_file('1', '6002')
        self.asterisk_db = {'AMPUSER 1/device': 'Value: 1&1w\n', 'AMPUSER 6002/device': 'Value: 6002&6002w&9\n'}
        self.calls.clear(); self.sql.clear()
        output = self.uninstall()
        # Only the block left the file; the foreign text is byte for byte what it was.
        self.assertEqual(conf.read_bytes(), FOREIGN_HEAD + FOREIGN_TAIL)
        # After the Desk is stopped (nothing writes the block any more), before the previous unit's files go.
        stop = self.position(['systemctl', 'stop', 'myteldesk'])
        reload_at = self.position(['asterisk', '-rx', 'pjsip reload'])
        self.assertLess(stop, reload_at)
        self.assertLess(reload_at, self.position(['systemctl', 'disable', 'myteldesk']))
        self.assertLess(self.position(['asterisk', '-rx', 'database deltree DEVICE 1w']), self.position(['asterisk', '-rx', 'database deltree DEVICE 6002w']))
        for argv in (['asterisk', '-rx', 'database get AMPUSER 1/device'], ['asterisk', '-rx', 'database put AMPUSER 1/device 1'],
                     ['asterisk', '-rx', 'database get AMPUSER 6002/device'], ['asterisk', '-rx', 'database put AMPUSER 6002/device 6002&9']):
            self.assertIn(argv, self.calls)
        # Nothing of the cleanup goes through the database of the PBX: Issabel's tables are not touched.
        self.assertEqual(self.sql, [])
        self.assert_desk_uninstalled()
        self.assertIn('Removed the browser sidecar endpoints of 1w, 6002w from /etc/asterisk/pjsip_custom.conf.', output)
        self.assertIn('Service/proxy/AMI include removed.', output)
        self.assertNotIn('WARN: ', output)
        for secret in ('not-a-real-secret', 'legacy-database-secret', 'legacy-ami-secret'): self.assertNotIn(secret, output)

    def test_a_failed_sidecar_cleanup_is_reported_and_the_desk_is_still_uninstalled(self):
        self.adopt()
        conf = self.sidecar_file('1')
        self.asterisk_db = {'AMPUSER 1/device': 'Value: 1&1w\n'}
        self.asterisk_fail = {'pjsip reload'}
        self.calls.clear()
        output = self.uninstall()
        self.assertEqual(conf.read_bytes(), FOREIGN_HEAD + FOREIGN_TAIL)
        self.assertEqual(output.count('WARN: '), 1)
        self.assertIn('WARN: browser sidecar cleanup incomplete: PJSIP was not reloaded', output)
        self.assertIn('database put AMPUSER 1/device 1', [argv[2] for argv in self.calls if argv[:2] == ['asterisk', '-rx']])
        self.assert_desk_uninstalled()
        self.assertIn('Service/proxy/AMI include removed.', output)

    def test_uninstall_without_sidecars_runs_no_sidecar_command(self):
        self.adopt()
        self.calls.clear()
        output = self.uninstall()
        # The look at the line before Issabel's apply, and the manager reload that ends every uninstall.
        self.assertEqual([argv[2] for argv in self.calls if argv[:2] == ['asterisk', '-rx']], ['core show channels count', 'manager reload'])
        self.assertNotIn('WARN: ', output); self.assertNotIn('sidecar', output)
        self.assert_desk_uninstalled()

    # ---- The install command after myteldesk uninstall on an adopted Desk ----

    def test_the_install_command_installs_again_after_the_uninstall_of_an_adopted_desk(self):
        # The uninstall took the Desk's environment file with it (the adoption wrote it), not the 1.1.0-era one: the
        # account of the retained database is still named there, and the install builds the environment from it again.
        self.adopt()
        self.calls.clear(); self.sql.clear(); self.grant_sql.clear(); self.checks['check_db_grants'].reset_mock()
        self.uninstall()
        self.assertEqual(self.state()['status'], 'removed'); self.assertFalse(self.env.exists()); self.assertTrue(self.legacy_env.is_file())
        # Nothing of a 1.1.0-era Desk is adopted on top of the retained database: the record of it is the installer's.
        with self.assertRaisesRegex(RuntimeError, 'already owned by the installer'):
            self.adopt()
        self.assertEqual(self.state()['status'], 'removed'); self.assertEqual(self.sql, [])
        mod.verify_app.reset_mock(); mod.backup_database.reset_mock(); self.recording.started = False
        output = self.install()
        state = self.state()
        self.assertEqual((state['status'], state['version']), ('ready', '1.2.0')); self.assertNotIn('previous', state)
        self.assertIn('adopted_from', state)
        # The 1.1.0-era account and its database again: the asterisk grant only, no myteldesk account, and that
        # database backed up before the release starts on it.
        self.assertEqual(self.grant_sql, ["GRANT SELECT, INSERT, UPDATE, DELETE ON `asterisk`.* TO 'opdesk'@'localhost';\n"])
        self.assertEqual(self.checks['check_db_grants'].call_args[0][0]['DB_USER'], 'opdesk')
        mod.backup_database.assert_called_with('fake', mock.ANY, 'OpDesk'); mod.verify_app.assert_called_with('fake', mock.ANY, 'OpDesk')
        # The service files are there again, with the single include in manager.conf, the legacy account untouched and
        # the legacy routes served; no administrator was written over the one the database retained.
        self.assertEqual([path.exists() for path in (self.unit, self.proxy, self.ami, self.wrapper)], [True] * 4)
        self.assertEqual(self.manager.read_text().count('#include manager_myteldesk.conf'), 1)
        self.assertEqual(self.custom.read_bytes(), LEGACY_MANAGER_TEXT.encode('utf-8')); self.assertIn(LEGACY_REDIRECT, self.proxy.read_text())
        self.assertFalse((self.config / 'initial-admin.txt').exists())
        self.assertIn('Installed again on the database, the users and the secrets the uninstall retained', output)
        self.assertNotIn('Administrator credentials', output)

    # ---- Addition B: a rollback to a release without sidecars removes them ----

    def assert_sidecars_removed_before(self, later):
        # After the Desk is stopped, and before `later` (the previous unit starting).
        self.assertLess(self.position(['systemctl', 'stop', 'myteldesk']), self.position(['asterisk', '-rx', 'pjsip reload']))
        self.assertLess(self.position(['asterisk', '-rx', 'database put AMPUSER 1/device 1']), self.position(later))

    def test_rollback_after_an_adoption_removes_the_browser_sidecars_before_the_previous_unit_starts(self):
        self.adopt()
        conf = self.sidecar_file('1')
        self.asterisk_db = {'AMPUSER 1/device': 'Value: 1&1w\n'}
        self.calls.clear()
        output = self.rollback()
        self.assertEqual(conf.read_bytes(), FOREIGN_HEAD + FOREIGN_TAIL)
        self.assert_sidecars_removed_before(['systemctl', 'start', 'mytellpbx-opdesk'])
        self.assertIn('Removed the browser sidecar endpoints of 1w from /etc/asterisk/pjsip_custom.conf.', output)
        self.assertIn('Previous Desk unit restored and healthy.', output)
        self.assertNotIn('WARN: ', output)
        self.assert_legacy_untouched(); self.assertFalse(self.state_file.exists())

    def test_rollback_to_a_release_that_knows_the_sidecars_leaves_them(self):
        # 1.2.1 back to 1.2.0: that release owns the sidecar endpoints, so PJSIP is not reloaded.
        self.adopt()
        mod.verify_bundle.return_value = {'schema': 1, 'version': '1.2.1', 'source_tree': 'c' * 40}
        self.install()
        conf = self.sidecar_file('1')
        self.asterisk_db = {'AMPUSER 1/device': 'Value: 1&1w\n'}
        self.calls.clear()
        output = self.rollback()
        self.assertEqual(conf.read_bytes(), FOREIGN_HEAD + b'\n' + sidecar_block('1') + FOREIGN_TAIL)
        # No sidecar command; the one console command is the look at the line before Issabel's apply.
        self.assertEqual([argv[2] for argv in self.calls if argv[:2] == ['asterisk', '-rx']], ['core show channels count'])
        self.assertNotIn('sidecar', output)
        self.assertEqual(self.state()['version'], '1.2.0')

    def test_the_automatic_return_of_a_failed_adoption_removes_the_browser_sidecars(self):
        # The new Desk provisioned a sidecar before it failed its health check.
        conf = self.sidecar_file('1')
        self.asterisk_db = {'AMPUSER 1/device': 'Value: 1&1w\n'}
        mod.wait_health.side_effect = [RuntimeError('Backend/AMI did not become ready'), {'status': 'ok', 'ami_connected': True}]
        with self.assertRaisesRegex(RuntimeError, 'Backend/AMI did not become ready'):
            self.adopt()
        self.assertEqual(conf.read_bytes(), FOREIGN_HEAD + FOREIGN_TAIL)
        self.assert_sidecars_removed_before(['systemctl', 'start', 'mytellpbx-opdesk'])
        self.assertIn('Removed the browser sidecar endpoints of 1w', self.output)
        self.assert_legacy_untouched()

    def test_the_recovery_of_an_interrupted_adoption_removes_the_browser_sidecars(self):
        self.interrupted()
        conf = self.sidecar_file('1')
        self.asterisk_db = {'AMPUSER 1/device': 'Value: 1&1w\n'}
        self.calls.clear()
        with self.assertRaisesRegex(RuntimeError, 'adopt-legacy'):
            self.recover()
        self.assertEqual(conf.read_bytes(), FOREIGN_HEAD + FOREIGN_TAIL)
        self.assert_sidecars_removed_before(['systemctl', 'start', 'mytellpbx-opdesk'])
        self.assertIn('Removed the browser sidecar endpoints of 1w', self.output)
        self.assertIn('Recovered the interrupted legacy adoption', self.output)

    def test_a_failed_sidecar_cleanup_does_not_stop_the_rollback(self):
        # Getting the previous Desk back matters more than its leftovers.
        self.adopt()
        conf = self.sidecar_file('1')
        self.asterisk_fail = {'pjsip reload'}
        self.calls.clear()
        output = self.rollback()
        self.assertIn('WARN: browser sidecar cleanup incomplete: PJSIP was not reloaded', output)
        self.assertIn('Previous Desk unit restored and healthy.', output)
        self.assert_legacy_untouched(); self.assertFalse(self.state_file.exists())
        self.assertEqual(conf.read_bytes(), FOREIGN_HEAD + FOREIGN_TAIL)

    def test_fresh_install_recognises_the_try_include_spelling(self):
        # configure_ami() is shared by a fresh install and the adoption. Its include
        # detection is has_include(), so the optional-include spelling is recognised too.
        self.manager.write_bytes(b'[general]\nenabled=yes\n#try include manager_custom.conf\n')
        self.custom.unlink()
        shutil.rmtree(self.root)
        for path in (self.legacy_unit, self.legacy_env, self.legacy_proxy, self.other_proxy): path.unlink()
        self.install()
        self.assertEqual(self.custom.read_text(), '#include manager_myteldesk.conf\n')
        self.assertEqual(self.manager.read_bytes(), b'[general]\nenabled=yes\n#try include manager_custom.conf\n')
        self.assertEqual(self.ami.read_text().splitlines()[0], '[myteldesk]')
        self.assertEqual(self.state()['version'], '1.2.0')

    # ---- The SIP WebSocket of an adopted Desk: PJSIP has to serve it, as after a normal install ----

    def asterisk_commands(self):
        return [argv[2] for argv in self.calls if argv[:2] == ['asterisk', '-rx']]

    def websocket_commands(self):
        return [command for command in self.asterisk_commands() if command.startswith(('module load ', 'module unload ', 'sip reload'))]

    def backup_directories(self):
        return sorted(path.name for path in (self.config / 'backups').iterdir())

    def test_adoption_on_a_host_without_chan_sip_writes_no_block(self):
        self.adopt()
        self.assertFalse(self.path('/etc/asterisk/sip_general_custom.conf').exists())
        self.assertEqual(self.websocket_commands(), [])
        self.assertNotIn('sip_websocket', self.state())

    def test_adoption_on_a_chan_sip_host_moves_the_sip_websocket_to_pjsip(self):
        custom = self.chan_sip_host()
        self.adopt()
        self.assertEqual(custom.read_bytes(), (SIP_GENERAL_FOREIGN + WS_BLOCK).encode('utf-8'))
        commands = self.asterisk_commands()
        self.assertLess(commands.index('manager reload'), commands.index('sip reload'))
        self.assertLess(commands.index('sip reload'), commands.index('module load ' + PJSIP_MODULE + '.so'))
        self.assertEqual(self.modules[PJSIP_MODULE + '.so'], 'Running')
        # Looking for chan_sip phones on a WebSocket read the sip table; it changed no grant.
        self.assertEqual(self.grant_sql, ["GRANT SELECT, INSERT, UPDATE, DELETE ON `asterisk`.* TO 'opdesk'@'localhost';\n"])
        state = self.state()
        self.assertEqual((state['status'], state['sip_websocket']), ('ready', 'pjsip'))
        entries = json.loads(Path(state['last_journal']).read_text())
        self.assertEqual({entry['path'] for entry in entries},
                         {str(path) for path in (self.env, self.wrapper, self.ami, self.manager, self.unit, self.proxy, custom)})
        self.assertEqual(next(entry for entry in entries if entry['path'] == str(custom))['note'], mod.WEBSOCKET_TAKEOVER)
        # Still seven steps: the WebSocket lines are printed under the step that writes the AMI account.
        self.assertIn('[7/7]', self.output)
        self.assertIn('PJSIP now serves the SIP WebSocket (chan_sip had it; websocket_enabled=no added to /etc/asterisk/sip_general_custom.conf)', self.output.splitlines())
        self.assertNotIn('WARN: ', self.output)
        # The same release again: the transport runs and the block is there, so nothing at all happens.
        before, stamp, backups = custom.read_bytes(), custom.stat().st_mtime_ns, self.backup_directories()
        self.calls.clear(); output = self.install()
        self.assertIn('Already installed and healthy. URL: https://pbx.example/MytellDesk/', output)
        self.assertEqual(custom.read_bytes(), before); self.assertEqual(custom.stat().st_mtime_ns, stamp)
        self.assertEqual(self.websocket_commands(), []); self.assertEqual(self.backup_directories(), backups)
        self.assertNotIn('WARN: ', output); self.assertNotIn('PJSIP', output)

    def test_adoption_on_a_host_where_pjsip_already_serves_the_websocket_writes_the_block_once(self):
        custom = self.chan_sip_host(transport='Running')
        self.adopt()
        # PJSIP has the WebSocket now. The block only decides the next Asterisk start: nothing was reloaded or loaded.
        self.assertEqual(custom.read_bytes(), (SIP_GENERAL_FOREIGN + WS_BLOCK).encode('utf-8'))
        self.assertEqual(self.websocket_commands(), [])
        self.assertEqual(self.state()['sip_websocket'], 'pjsip')
        self.assertIn('PJSIP already serves the SIP WebSocket; websocket_enabled=no was added to /etc/asterisk/sip_general_custom.conf, '
                      'so the next Asterisk restart keeps it with PJSIP. Nothing was loaded or reloaded for the WebSocket.', self.output.splitlines())
        entries = json.loads(Path(self.state()['last_journal']).read_text())
        self.assertNotIn('note', next(entry for entry in entries if entry['path'] == str(custom)))
        # A second run writes nothing.
        before, stamp = custom.read_bytes(), custom.stat().st_mtime_ns
        self.calls.clear(); self.install()
        self.assertEqual(custom.read_bytes(), before); self.assertEqual(custom.stat().st_mtime_ns, stamp)
        self.assertEqual(self.websocket_commands(), [])

    def test_adoption_on_a_host_where_the_block_is_already_there_leaves_it_alone(self):
        custom = self.chan_sip_host(transport='Running')
        custom.write_bytes((SIP_GENERAL_FOREIGN + WS_BLOCK).encode('utf-8'))
        before, stamp = custom.read_bytes(), custom.stat().st_mtime_ns
        self.adopt()
        self.assertEqual(custom.read_bytes(), before); self.assertEqual(custom.stat().st_mtime_ns, stamp)
        self.assertEqual(self.websocket_commands(), [])
        entries = json.loads(Path(self.state()['last_journal']).read_text())
        self.assertNotIn(str(custom), [entry['path'] for entry in entries])
        self.assertEqual(self.state()['sip_websocket'], 'pjsip')

    def test_a_chan_sip_phone_on_a_websocket_keeps_the_adoption_from_writing_the_block(self):
        custom = self.chan_sip_host(transport='Running'); self.transport_rows = '6001\tws\n'
        self.adopt()
        self.assertEqual(custom.read_bytes(), SIP_GENERAL_FOREIGN.encode('utf-8'))
        self.assertEqual(self.websocket_commands(), [])
        self.assertIn('WARN: chan_sip WebSocket phones exist (1); websocket_enabled=no was not written, so the next Asterisk restart may give '
                      'the SIP WebSocket back to chan_sip. PJSIP serves it now.', self.output.splitlines())
        self.assertNotIn('sip_websocket', self.state()); self.assertEqual(self.state()['status'], 'ready')

    def test_a_failed_adoption_on_a_chan_sip_host_gives_chan_sip_the_websocket_back(self):
        custom = self.chan_sip_host()
        mod.wait_health.side_effect = [RuntimeError('Backend/AMI did not become ready'), {'status': 'ok', 'ami_connected': True}]
        with self.assertRaisesRegex(RuntimeError, 'Backend/AMI did not become ready'):
            self.adopt()
        self.assertEqual(custom.read_bytes(), SIP_GENERAL_FOREIGN.encode('utf-8'))
        commands = self.asterisk_commands()
        self.assertLess(commands.index('module load ' + PJSIP_MODULE + '.so'), commands.index('module unload ' + PJSIP_MODULE + '.so'))
        self.assertLess(commands.index('module unload ' + PJSIP_MODULE + '.so'), commands.index('sip reload', commands.index('sip reload') + 1))
        self.assertNotEqual(self.modules.get(PJSIP_MODULE + '.so'), 'Running')
        self.assertNotIn('WARN: ', self.output)
        self.assert_legacy_untouched()
        self.assertIn('mytellpbx-opdesk', self.active); self.assertNotIn('myteldesk', self.active | self.enabled)
        self.assertFalse(self.state_file.exists())

    def test_the_recovery_of_an_interrupted_adoption_on_a_chan_sip_host_gives_chan_sip_the_websocket_back(self):
        custom = self.chan_sip_host()
        legacy, transaction = self.interrupted()
        # What the interrupted adoption left: the block in the file and the WebSocket with PJSIP.
        transaction.write(custom, (SIP_GENERAL_FOREIGN + WS_BLOCK).encode('utf-8'), note=mod.WEBSOCKET_TAKEOVER)
        self.modules[PJSIP_MODULE + '.so'] = 'Running'
        with self.assertRaisesRegex(RuntimeError, 'adopt-legacy'):
            self.recover()
        self.assertEqual(custom.read_bytes(), SIP_GENERAL_FOREIGN.encode('utf-8'))
        commands = self.asterisk_commands()
        self.assertLess(commands.index('module unload ' + PJSIP_MODULE + '.so'), commands.index('sip reload'))
        self.assertNotIn(PJSIP_MODULE + '.so', self.modules)
        self.assertNotIn('WARN: ', self.output)


if __name__ == '__main__':
    unittest.main()
