"""Real installer orchestration against an isolated filesystem and fake commands."""
import importlib.util
import io
import json
import os
from pathlib import Path
import re
import tempfile
from types import SimpleNamespace
import sys
import unittest
from unittest import mock

spec=importlib.util.spec_from_file_location('install_vad_lifecycle',Path(__file__).resolve().parents[1]/'installer/install.py')
mod=importlib.util.module_from_spec(spec);spec.loader.exec_module(mod)
REAL_WAIT_HEALTH = mod.wait_health
REAL_VERIFY_PROXY = mod.verify_proxy
# The module table of the healthy host this fixture stands for: PJSIP serves the SIP WebSocket and chan_sip is
# not loaded, so nothing competes for it and the installer writes no block there. Hosts with chan_sip are the
# subject of test_install_sip_websocket.py.
MODULE_HEADER='Module                         Description                              Use Count    Status      Support Level\n'
MODULES=(('res_pjsip_transport_websocket.so','PJSIP WebSocket Transport Support','Running'),)


def module_show(pattern):
    """What the fake Asterisk answers to `module show like <pattern>`."""
    rows=[row for row in MODULES if pattern in row[0]]
    return MODULE_HEADER+''.join('{:<30} {:<40} {:<8} {:<11} core\n'.format(name,description,0,status) for name,description,status in rows)+'{} modules loaded\n'.format(len(rows))


class VadInstallLifecycle(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory(prefix='myteldesk-install-flow-');self.addCleanup(self.tmp.cleanup)
        self.home=Path(self.tmp.name);self.host=self.home/'host';self.root=self.home/'app';self.config=self.home/'config';self.data=self.home/'data'
        self.bundle=self.home/'bundle';(self.bundle/'backend').mkdir(parents=True)
        (self.bundle/'backend/schema.sql').write_text('CREATE TABLE IF NOT EXISTS users (id INT);')
        self.manifest={'schema':1,'version':'1.1.0','source_tree':'a'*40}
        self.values={'DB_PASSWORD':'d'*48,'JWT_SECRET':'j'*48,'AMI_SECRET':'m'*48,'CUSTOM_SETTING':'preserve'}
        self.vad={'VAD_PYTHON':'/opt/myteldesk/runtime/vad/ready/bin/python','VAD_MODEL_PATH':'/opt/myteldesk/runtime/vad/model.onnx','VAD_MODEL_SHA256':'b'*64}
        real_path=Path
        def translated(value):
            if isinstance(value,real_path):return value
            text=os.fspath(value)
            if text.startswith(('/etc/','/opt/opdesk','/opt/OpDesk','/usr/local/sbin/','/run/')):
                return self.host/text.lstrip('/')
            return real_path(value)
        self.path=translated
        for name,text in [('/etc/os-release','ID=rocky\nVERSION_ID=8.10\n'),('/etc/issabel.conf','mysqlrootpwd=fake\n'),('/etc/asterisk/manager.conf','[general]\nenabled=yes\n#include manager_custom.conf\n'),('/etc/asterisk/manager_custom.conf','; keep native manager accounts\n')]:
            p=translated(name);p.parent.mkdir(parents=True,exist_ok=True);p.write_text(text)
        translated('/etc/httpd/conf.d').mkdir(parents=True)
        self.unit=translated('/etc/systemd/system/myteldesk.service');self.proxy=translated('/etc/httpd/conf.d/myteldesk.conf');self.ami=translated('/etc/asterisk/manager_myteldesk.conf')
        self.env=self.config/'myteldesk.env';self.state_file=self.config/'installation.json'
        self.calls=[]
        def command(argv,*args,**kwargs):
            self.calls.append(argv)
            text=''
            if argv[:2]==['asterisk','-V']:text='Asterisk 20.12.0'
            elif argv[:2]==['httpd','-M']:text='proxy_module\nproxy_http_module\nproxy_wstunnel_module'
            elif argv[:2]==['asterisk','-rx']:
                text='Manager (AMI): Yes'
                if argv[2].startswith('module show like '):text=module_show(argv[2][len('module show like '):])
            elif '-e' in argv:text='$2b$12$'+'x'*53
            return SimpleNamespace(stdout=text,returncode=0,stderr='')
        def node(_bundle):
            p=self.root/'runtime/node/bin/node';p.parent.mkdir(parents=True,exist_ok=True);p.write_text('fake-node');return p
        patches=[mock.patch.object(mod,'Path',side_effect=translated),mock.patch.object(mod,'ROOT',self.root),mock.patch.object(mod,'CONFIG',self.config),mock.patch.object(mod,'DATA',self.data),mock.patch.object(mod,'UNIT',self.unit),mock.patch.object(mod,'PROXY',self.proxy),mock.patch.object(mod,'AMI',self.ami),mock.patch.object(mod,'ENV',self.env),mock.patch.object(mod,'STATE',self.state_file),mock.patch.object(mod,'verify_bundle',return_value=self.manifest),mock.patch.object(mod,'root_owned'),mock.patch.object(mod,'ensure_runtime',side_effect=node),mock.patch.object(mod,'run',side_effect=command),mock.patch.object(mod,'mysql',return_value=''),mock.patch.object(mod,'root_database_password',return_value='fake'),mock.patch.object(mod,'wait_health',return_value={'status':'ok','ami_connected':True}),mock.patch.object(mod,'verify_app'),mock.patch.object(mod,'verify_proxy'),mock.patch.object(mod,'backup_database'),mock.patch.object(mod,'render_systemd',return_value='[Service]\nUser=asterisk\n'),mock.patch.object(mod,'render_apache',return_value='# own prefix only\n'),mock.patch.object(mod,'render_env',side_effect=lambda d:''.join(k+'='+str(v)+'\n' for k,v in sorted(d.items()))),mock.patch.object(mod,'read_state',side_effect=lambda:json.loads(self.state_file.read_text()) if self.state_file.exists() else None),mock.patch.object(mod.os,'chown',create=True),mock.patch.object(mod.os,'uname',return_value=SimpleNamespace(machine='x86_64'),create=True),mock.patch.dict(sys.modules,{'pwd':SimpleNamespace(getpwnam=lambda _:SimpleNamespace(pw_uid=1000)),'grp':SimpleNamespace(getgrnam=lambda _:SimpleNamespace(gr_gid=1000))})]
        if os.name=='nt':patches.append(mock.patch.object(Path,'symlink_to',lambda p,target,*a,**k:p.write_text(str(target))))
        for patch in patches:patch.start();self.addCleanup(patch.stop)
        # Every doctor check is its own function; none of them reaches the host here.
        self.checks={}
        for name in ('check_webrtc_http','check_webrtc_transport','check_sip_ws_upgrade','check_dtls_certificate','check_pjsip_custom_writable','check_ami_pjsip_reload','check_db_grants'):
            patch=mock.patch.object(mod,name,return_value=None,create=True)
            self.checks[name]=patch.start();self.addCleanup(patch.stop)
        provision_patch=mock.patch.object(mod,'ensure_vad',return_value=self.vad,create=True)
        self.provision=provision_patch.start();self.addCleanup(provision_patch.stop)
        doctor_patch=mock.patch.object(mod,'doctor_vad',return_value={'status':'ok','engine':'silero'},create=True)
        self.doctor=doctor_patch.start();self.addCleanup(doctor_patch.stop)
        self.recording = SimpleNamespace(record={'schema':1,'fixture':'owned-module'},intent={'fixture':'module-intent'},release='<fixture-release>',
            started=False,activate=mock.Mock(),doctor=mock.Mock(),before_restore=mock.Mock(),after_restore=mock.Mock(),remove=mock.Mock(),untouched=mock.Mock())
        def activate(_transaction, on_begin=None):
            self.recording.started=True
            self.recording.intent['started']=True
            if on_begin: on_begin()
        self.recording.activate.side_effect=activate
        for name, value in [('prepare_recording_module',mock.Mock(return_value=self.recording)),
                            ('recording_from_intent',mock.Mock(return_value=self.recording)),
                            ('recording_for_restore',mock.Mock(return_value=self.recording)),
                            ('apply_native_recording',mock.Mock())]:
            patch=mock.patch.object(mod,name,value,create=True); patch.start(); self.addCleanup(patch.stop)

    def existing(self,version='1.0.0',tree='c'*40):
        self.config.mkdir();self.root.mkdir();self.data.mkdir()
        self.env.write_text(''.join(k+'='+v+'\n' for k,v in self.values.items()))
        hashes={}
        for p in [self.unit,self.proxy,self.ami,self.path('/usr/local/sbin/myteldesk')]:
            p.parent.mkdir(parents=True,exist_ok=True);p.write_text('original '+p.name);hashes[str(p)]=mod.digest(p)
        release=self.root/'releases/previous';release.mkdir(parents=True)
        state={'owner':'MytelDesk','schema':1,'status':'ready','version':version,'tree':tree,'release':str(release),'node':'/private/node','public_url':'https://pbx.example/MytellDesk/','owned_hashes':hashes}
        self.state_file.write_text(json.dumps(state));return state

    def test_fresh_install_automatically_provisions_vad(self):
        mod.install(self.bundle,'https://pbx.example')
        self.provision.assert_called_once()
        values=mod.read_key_values(self.env)
        for key,value in self.vad.items():self.assertEqual(values[key],value)
        self.assertNotIn('RECORDING_ENABLED',values)

    def test_recording_generation_module_is_activated_applied_and_live_checked(self):
        mod.install(self.bundle,'https://pbx.example')
        self.recording.activate.assert_called_once()
        mod.apply_native_recording.assert_called_once()
        self.recording.doctor.assert_called_once()
        self.assertEqual(json.loads(self.state_file.read_text())['recording_module'],self.recording.record)

    def test_recording_module_rollback_runs_on_failed_activation(self):
        mod.wait_health.side_effect=RuntimeError('synthetic activation failure')
        with self.assertRaisesRegex(RuntimeError,'synthetic activation failure'):mod.install(self.bundle,'https://pbx.example')
        self.recording.before_restore.assert_called_once()
        self.recording.after_restore.assert_called_once()

    def test_recording_prewrite_refusal_never_stops_service_or_applies_pending_changes(self):
        self.recording.activate.side_effect=RuntimeError('operator pending changes appeared')
        with self.assertRaisesRegex(RuntimeError,'operator pending changes'):mod.install(self.bundle,'https://pbx.example')
        mod.apply_native_recording.assert_not_called()
        self.recording.before_restore.assert_not_called()
        self.assertNotIn(['systemctl','stop','myteldesk'],self.calls)

    def test_untouched_recording_crash_recovery_does_not_apply_or_stop(self):
        previous=self.existing(); directory=self.config/'backups/untouched'; directory.mkdir(parents=True)
        (directory/'previous-state.json').write_text(json.dumps(previous))
        state=dict(previous,pending_journal=str(directory/'journal.json'),pending_recording=self.recording.intent)
        self.recording.started=False
        self.assertEqual(mod.recover_pending(state),previous)
        mod.apply_native_recording.assert_not_called(); self.recording.before_restore.assert_not_called()
        self.recording.untouched.assert_called_once(); self.assertEqual(self.calls,[])

    def install_with_real_health(self, ready_after):
        clock = [0]
        self.activation_values = None
        def response(*_args, **_kwargs):
            if self.activation_values is None:
                self.activation_values = mod.read_key_values(self.env)
            if ready_after is None or clock[0] < ready_after:
                raise OSError('synthetic cold storage startup')
            return io.BytesIO(b'{"status":"ok","ami_connected":true}')
        mod.wait_health.side_effect = REAL_WAIT_HEALTH
        with mock.patch.object(mod.time, 'time', side_effect=lambda: clock[0]), \
             mock.patch.object(mod.time, 'sleep', side_effect=lambda seconds: clock.__setitem__(0, clock[0] + seconds)), \
             mock.patch.object(mod, 'urlopen', side_effect=response), mock.patch('sys.stdout', io.StringIO()) as output:
            try:
                mod.install(self.bundle, 'https://pbx.example')
            finally:
                self.elapsed = clock[0]
                self.readiness_output = output.getvalue()

    def test_cold_activation_can_finish_after_the_old_300_second_deadline(self):
        failure = None
        try:
            self.install_with_real_health(360)
        except RuntimeError as error:
            failure = error
        self.assertIsNone(failure, 'Cold activation stopped before simulated readiness: ' + str(failure))
        self.assertEqual(self.elapsed, 360)
        self.assertEqual(json.loads(self.state_file.read_text())['status'], 'ready')
        mod.wait_health.assert_called_once_with(timeout=900)
        self.assertIn('elapsed (limit 900s)', self.readiness_output)

    def test_early_ready_activation_does_not_wait_for_the_new_budget(self):
        self.install_with_real_health(0)
        self.assertEqual(self.elapsed, 0)
        self.assertEqual(json.loads(self.state_file.read_text())['status'], 'ready')
        mod.wait_health.assert_called_once_with(timeout=900)
        self.assertNotIn('Waiting for backend', self.readiness_output)

    def test_failed_cold_activation_is_bounded_and_preserves_prepared_secrets(self):
        with self.assertRaisesRegex(RuntimeError, 'Backend/AMI did not become ready'):
            self.install_with_real_health(None)
        self.assertEqual(self.elapsed, 900)
        self.assertEqual(json.loads(self.state_file.read_text())['status'], 'prepared')
        after = mod.read_key_values(self.env)
        for key in ('DB_PASSWORD', 'JWT_SECRET', 'AMI_SECRET', 'OPDESK_BRIDGE_PW'):
            self.assertEqual(after[key], self.activation_values[key])
        self.assertFalse(self.unit.exists()); self.assertFalse(self.proxy.exists()); self.assertFalse(self.ami.exists())
        self.assertIn(['systemctl', 'stop', 'myteldesk'], self.calls)
        self.assertNotIn('Installation verified:', self.readiness_output)

    def test_upgrade_keeps_300_second_budget_and_rolls_back_on_late_readiness(self):
        self.existing(); before = self.env.read_bytes()
        with self.assertRaisesRegex(RuntimeError, 'Backend/AMI did not become ready'):
            self.install_with_real_health(360)
        self.assertEqual(self.elapsed, 300)
        self.assertEqual(self.env.read_bytes(), before)
        self.assertEqual(json.loads(self.state_file.read_text())['status'], 'ready')
        mod.wait_health.assert_called_once_with()

    def install_with_real_proxy(self, mode):
        clock = [0]; attempts = [0]; self.proxy_requests = []; self.activation_values = None
        owner = self
        class Connection:
            def __init__(self, host, port, **_kwargs):
                owner.assertEqual((host, port), ('127.0.0.1', 443))
            def request(self, method, route, headers=None):
                owner.assertEqual(method, 'GET'); owner.assertEqual(headers['Host'], 'pbx.example')
                self.route = route; owner.proxy_requests.append(route)
            def getresponse(self):
                status = 200
                if self.route == '/MytellDesk/health':
                    attempts[0] += 1
                    if owner.activation_values is None: owner.activation_values = mod.read_key_values(owner.env)
                    if mode == 'always-404' or mode == 'first-404' and attempts[0] == 1: status = 404
                    body = b'{"status":"ok","ami_connected":false}' if mode == 'bad-ami' else b'{"status":"ok","ami_connected":true}'
                elif self.route == '/MytellDesk/':
                    body = b'<html><script src="/MytellDesk/assets/fixture.js"></script></html>'
                else:
                    owner.assertEqual(self.route, '/MytellDesk/assets/fixture.js')
                    status = 404 if mode == 'bad-asset' else 200
                    body = b'window.fixture=true;'
                return SimpleNamespace(status=status, read=lambda size=None: body if size is None else body[:size])
            def close(self): pass
        mod.verify_proxy.side_effect = REAL_VERIFY_PROXY
        with mock.patch.object(mod.http.client, 'HTTPSConnection', Connection), \
             mock.patch.object(mod.time, 'monotonic', side_effect=lambda: clock[0]), \
             mock.patch.object(mod.time, 'sleep', side_effect=lambda seconds: clock.__setitem__(0, clock[0] + seconds)), \
             mock.patch('sys.stdout', io.StringIO()) as output:
            try:
                mod.install(self.bundle, 'https://pbx.example')
            finally:
                self.proxy_elapsed = clock[0]; self.proxy_progress = output.getvalue(); self.proxy_attempts = attempts[0]

    def test_activation_waits_for_apache_graceful_after_an_initial_404(self):
        failure = None
        try:
            self.install_with_real_proxy('first-404')
        except RuntimeError as error:
            failure = error
        self.assertIsNone(failure, 'Transient pre-graceful404 caused rollback: ' + str(failure))
        self.assertEqual(json.loads(self.state_file.read_text())['status'], 'ready')
        self.assertEqual(self.proxy_attempts, 2)
        self.assertEqual(self.proxy_elapsed, 2)
        self.assertIn('/MytellDesk/assets/fixture.js', self.proxy_requests)

    def test_persistent_proxy_route_ami_or_asset_failure_is_bounded_and_rolls_back(self):
        for mode in ['always-404', 'bad-ami', 'bad-asset']:
            with self.subTest(mode=mode):
                with self.assertRaises(RuntimeError): self.install_with_real_proxy(mode)
                self.assertEqual(self.proxy_elapsed, 60)
                self.assertGreater(self.proxy_attempts, 1)
                self.assertIn('elapsed (limit 60s)', self.proxy_progress)
                self.assertEqual(json.loads(self.state_file.read_text())['status'], 'prepared')
                values = mod.read_key_values(self.env)
                for key in ('DB_PASSWORD', 'JWT_SECRET', 'AMI_SECRET', 'OPDESK_BRIDGE_PW'):
                    self.assertEqual(values[key], self.activation_values[key])
                self.assertFalse(self.proxy.exists()); self.assertFalse(self.unit.exists()); self.assertFalse(self.ami.exists())
                self.assertNotIn('Installation verified:', self.proxy_progress)

    def test_doctor_proxy_failure_remains_immediate(self):
        self.existing(); mod.verify_proxy.side_effect = RuntimeError('bad existing proxy')
        with mock.patch.object(mod.time, 'sleep') as sleep:
            with self.assertRaisesRegex(RuntimeError, 'bad existing proxy'): mod.doctor()
        mod.verify_proxy.assert_called_once_with('https://pbx.example/MytellDesk/')
        sleep.assert_not_called()

    def test_same_ready_proxy_failure_remains_immediate(self):
        self.existing(version='1.1.0', tree='a'*40)
        with self.env.open('a') as stream:
            stream.write(''.join(key + '=' + value + '\n' for key, value in self.vad.items()))
        mod.verify_proxy.side_effect = RuntimeError('bad existing proxy')
        with mock.patch.object(mod.time, 'sleep') as sleep:
            with self.assertRaisesRegex(RuntimeError, 'bad existing proxy'): mod.install(self.bundle, 'https://pbx.example')
        mod.wait_health.assert_called_once_with(20)
        mod.verify_proxy.assert_called_once_with('https://pbx.example/MytellDesk/')
        sleep.assert_not_called()

    def test_fresh_download_failure_can_be_retried_without_manual_directory_deletion(self):
        self.provision.side_effect=[RuntimeError('temporary download failure'),self.vad]
        with self.assertRaisesRegex(RuntimeError,'temporary download failure'):mod.install(self.bundle,'https://pbx.example')
        self.assertFalse(self.env.exists())
        mod.install(self.bundle,'https://pbx.example')
        self.assertEqual(json.loads(self.state_file.read_text())['status'],'ready')

    def test_bootstrap_failure_preserves_already_generated_connection_secrets_on_retry(self):
        original_run=mod.run.side_effect
        attempts=[0]
        def fail_hash_once(argv,*args,**kwargs):
            if '-e' in argv and attempts[0]==0:
                attempts[0]+=1;raise RuntimeError('interrupted password hashing')
            return original_run(argv,*args,**kwargs)
        mod.run.side_effect=fail_hash_once
        with self.assertRaisesRegex(RuntimeError,'interrupted password hashing'):mod.install(self.bundle,'https://pbx.example')
        before=mod.read_key_values(self.env)
        mod.install(self.bundle,'https://pbx.example')
        after=mod.read_key_values(self.env)
        for key in ('DB_PASSWORD','JWT_SECRET','AMI_SECRET','OPDESK_BRIDGE_PW'):
            self.assertEqual(before[key],after[key])

    def test_upgrade_preserves_credentials_and_switches_vad_environment(self):
        self.existing();mod.install(self.bundle,'https://pbx.example')
        values=mod.read_key_values(self.env)
        for key,value in self.values.items():self.assertEqual(values[key],value)
        self.assertEqual(values['VAD_MODEL_SHA256'],self.vad['VAD_MODEL_SHA256'])
        state=json.loads(self.state_file.read_text());journal=json.loads(Path(state['last_journal']).read_text())
        self.assertIn(str(self.env),[entry['path'] for entry in journal])

    def test_operator_environment_changes_are_preserved_on_later_upgrade(self):
        state=self.existing();state['owned_hashes'][str(self.env)]=mod.digest(self.env)
        self.state_file.write_text(json.dumps(state))
        self.env.write_text(self.env.read_text()+'OPERATOR_CHOICE=keep_this\n')
        mod.install(self.bundle,'https://pbx.example')
        self.assertEqual(mod.read_key_values(self.env)['OPERATOR_CHOICE'],'keep_this')

    def test_unusable_vad_does_not_replace_the_active_environment(self):
        self.existing();before=self.env.read_bytes();self.provision.side_effect=RuntimeError('VAD probe failed')
        with self.assertRaisesRegex(RuntimeError,'VAD probe failed'):mod.install(self.bundle,'https://pbx.example')
        self.assertEqual(self.env.read_bytes(),before)
        self.assertFalse(any(argv[:2]==['systemctl','restart'] for argv in self.calls))

    def test_same_release_checks_vad_instead_of_hiding_missing_runtime(self):
        self.existing(version='1.1.0',tree='a'*40);self.doctor.side_effect=RuntimeError('VAD not ready')
        with self.assertRaisesRegex(RuntimeError,'VAD not ready'):mod.install(self.bundle,'https://pbx.example')

    def test_failed_backend_activation_restores_the_previous_environment(self):
        self.existing();before=self.env.read_bytes();mod.wait_health.side_effect=RuntimeError('backend failed')
        with self.assertRaisesRegex(RuntimeError,'backend failed'):mod.install(self.bundle,'https://pbx.example')
        self.assertEqual(self.env.read_bytes(),before)
        self.provision.assert_called_once()

    def test_doctor_requires_working_vad(self):
        self.existing();self.doctor.side_effect=RuntimeError('VAD not ready')
        with self.assertRaisesRegex(RuntimeError,'VAD not ready'):mod.doctor()

    GRANT_FAILURE='Desk database account myteldesk lacks INSERT, UPDATE, DELETE on the asterisk schema'

    def ready_for_doctor(self):
        state=self.existing();state['recording_module']=self.recording.record
        self.state_file.write_text(json.dumps(state))

    def test_install_stops_before_any_service_change_when_grants_do_not_hold(self):
        # A fresh install generates its own database password; read it from the environment.
        applied=[]
        def refuse(_values):
            applied.extend(call[0] for call in mod.mysql.call_args_list)
            raise RuntimeError(self.GRANT_FAILURE)
        self.checks['check_db_grants'].side_effect=refuse
        with mock.patch('sys.stdout', io.StringIO()) as output:
            with self.assertRaisesRegex(RuntimeError,self.GRANT_FAILURE):mod.install(self.bundle,'https://pbx.example')
        self.assertNotIn('Installation verified:',output.getvalue())
        self.assertFalse(any(argv[:2] in (['systemctl','enable'],['systemctl','restart']) for argv in self.calls))
        # The grants, applied as root, were already handed to MariaDB when the check ran.
        self.assertIn((mod.database_sql(mod.read_key_values(self.env)['DB_PASSWORD']),'fake'),applied)

    def test_reinstall_is_not_reported_healthy_when_grants_do_not_hold(self):
        self.existing(version='1.1.0',tree='a'*40)
        with self.env.open('a') as stream:
            stream.write(''.join(key + '=' + value + '\n' for key, value in self.vad.items()))
        self.checks['check_db_grants'].side_effect=RuntimeError(self.GRANT_FAILURE)
        with mock.patch('sys.stdout', io.StringIO()) as output:
            with self.assertRaisesRegex(RuntimeError,'lacks INSERT, UPDATE, DELETE'):mod.install(self.bundle,'https://pbx.example')
        self.assertNotIn('Already installed',output.getvalue())
        mod.wait_health.assert_not_called()

    def test_upgrade_stops_before_any_service_change_when_grants_do_not_hold(self):
        # An installed, running release: the gate must leave it and its files untouched.
        state=self.existing();before={p:p.read_bytes() for p in (self.unit,self.proxy,self.ami)}
        self.checks['check_db_grants'].side_effect=RuntimeError(self.GRANT_FAILURE)
        with mock.patch('sys.stdout', io.StringIO()) as output:
            with self.assertRaisesRegex(RuntimeError,self.GRANT_FAILURE):mod.install(self.bundle,'https://pbx.example')
        self.assertNotIn('Installation verified:',output.getvalue())
        self.assertFalse(any(argv[:2] in (['systemctl','enable'],['systemctl','restart'],['systemctl','stop']) for argv in self.calls))
        # No transaction was opened: no journal directory, no database backup, nothing replaced.
        self.assertFalse((self.config/'backups').exists())
        mod.backup_database.assert_not_called()
        self.assertEqual({p:p.read_bytes() for p in before},before)
        after=json.loads(self.state_file.read_text())
        self.assertEqual((after['status'],after['version']),(state['status'],state['version']))
        self.assertNotIn('pending_journal',after)

    def test_doctor_prints_one_ok_line_per_check_when_all_pass(self):
        self.ready_for_doctor()
        with mock.patch('sys.stdout', io.StringIO()) as output:mod.doctor()
        lines=output.getvalue().splitlines()
        self.assertEqual(re.findall(r'^OK: ([a-z_]+)$',output.getvalue(),re.M),
            ['service','health','database','schema','httpd','proxy','vad','recording','webrtc_http','webrtc_transport','sip_websocket_server','chan_sip_jitterbuffer','sip_ws_upgrade',
             'dtls_certificate','pjsip_custom_writable','ami_pjsip_reload','db_grants'])
        self.assertTrue(lines[-1].startswith('OK: service, local health'),lines[-1])
        # The summary names the server of the SIP WebSocket between the WebSocket path and the DTLS certificate.
        self.assertIn('WebSocket path, SIP WebSocket server, DTLS certificate',lines[-1])
        self.assertTrue(lines[-1].endswith(' https://pbx.example/MytellDesk/'),lines[-1])
        mod.verify_app.assert_called_once_with('fake',mock.ANY,'myteldesk')
        # The certificate check gets the root password proven once above and the Desk database name.
        self.checks['check_dtls_certificate'].assert_called_once_with('fake','myteldesk')
        self.checks['check_pjsip_custom_writable'].assert_called_once_with()

    def test_doctor_hands_the_checks_the_database_of_the_environment(self):
        # An adopted installation keeps its own database and AMI account names; nothing may
        # assume `myteldesk`. The AMI check receives the whole Desk environment, secret included.
        self.ready_for_doctor()
        with self.env.open('a') as stream: stream.write('DB_OpDesk=OpDesk\nAMI_USERNAME=mytellpbx_opdesk\n')
        with mock.patch('sys.stdout', io.StringIO()):mod.doctor()
        mod.verify_app.assert_called_once_with('fake',mock.ANY,'OpDesk')
        self.checks['check_dtls_certificate'].assert_called_once_with('fake','OpDesk')
        self.checks['check_ami_pjsip_reload'].assert_called_once_with(mod.read_key_values(self.env))
        self.assertEqual(self.checks['check_ami_pjsip_reload'].call_args[0][0]['AMI_USERNAME'],'mytellpbx_opdesk')

    def test_doctor_output_matches_the_readme_sample(self):
        # The guide documents a healthy run: it must stay exactly the run the doctor prints,
        # check names, order and summary line. Only the example address differs.
        self.ready_for_doctor()
        with mock.patch('sys.stdout', io.StringIO()) as output:mod.doctor()
        readme=(Path(__file__).resolve().parents[1]/'docs'/'guide.fa.md').read_text(encoding='utf-8')
        sample=[line for line in readme.splitlines() if line.startswith('OK: ')]
        actual=[line.replace('https://pbx.example/MytellDesk/','https://pbx.example.com/MytellDesk/') for line in output.getvalue().splitlines()]
        self.assertEqual(len(sample),18,sample)
        self.assertEqual(actual,sample)

    def test_doctor_never_prints_the_root_password(self):
        self.ready_for_doctor();mod.root_database_password.return_value='root-secret-fixture'
        with mock.patch('sys.stdout', io.StringIO()) as output:mod.doctor()
        self.assertNotIn('root-secret-fixture',output.getvalue())
        self.assertIn('OK: database',output.getvalue().splitlines())
        # Obtained once and reused by the schema check; never handed to the line printer.
        mod.root_database_password.assert_called_once()
        mod.verify_app.assert_called_once_with('root-secret-fixture',mock.ANY,'myteldesk')

    def test_doctor_warn_line_keeps_the_run_green(self):
        self.ready_for_doctor()
        self.checks['check_webrtc_transport'].return_value='the live transports from Asterisk were used'
        with mock.patch('sys.stdout', io.StringIO()) as output:mod.doctor()
        lines=output.getvalue().splitlines()
        self.assertIn('WARN: webrtc_transport \u2014 the live transports from Asterisk were used',lines)
        self.assertFalse(any(line.startswith('FAIL:') for line in lines),lines)

    def test_doctor_prints_each_failure_and_fails_on_a_broken_grant(self):
        self.ready_for_doctor()
        self.checks['check_db_grants'].side_effect=RuntimeError(self.GRANT_FAILURE)
        with mock.patch('sys.stdout', io.StringIO()) as output:
            with self.assertRaisesRegex(RuntimeError,r'1 doctor check\(s\) failed'):mod.doctor()
        # The separator is the em dash U+2014, exactly as the phase context specifies.
        self.assertIn('FAIL: db_grants \u2014 ' + self.GRANT_FAILURE,output.getvalue().splitlines())
        self.recording.doctor.assert_called_once()

    def test_rollback_to_a_release_without_sidecars_removes_them(self):
        # A normal installation (no adoption) upgraded from 1.0.0 and rolled back: the release it
        # returns to knows no browser sidecar endpoints, so they go before it starts.
        self.existing('1.0.0')
        conf=self.path('/etc/asterisk/pjsip_custom.conf'); conf.parent.mkdir(parents=True,exist_ok=True)
        foreign=b'# operator notes\n[101]\ntype=endpoint\n'; tail=b'[102]\ntype=endpoint\n'
        block=(b'\n; BEGIN MytellDesk browser sidecar (do not edit inside this block)\n; 1w\n[1w]\ntype=endpoint\n'
               b'; END MytellDesk browser sidecar\n')
        conf.write_bytes(foreign+block+tail)
        with mock.patch('sys.stdout',io.StringIO()):mod.install(self.bundle,'https://pbx.example')
        self.assertEqual(json.loads(self.state_file.read_text())['version'],'1.1.0')
        self.calls.clear()
        with mock.patch('sys.stdout',io.StringIO()) as output:mod.rollback()
        # Only the block and its blank line left the file.
        self.assertEqual(conf.read_bytes(),foreign+tail)
        at=lambda argv:next(i for i,a in enumerate(self.calls) if a==argv)
        self.assertLess(at(['systemctl','stop','myteldesk']),at(['asterisk','-rx','pjsip reload']))
        self.assertLess(at(['asterisk','-rx','pjsip reload']),at(['systemctl','start','myteldesk']))
        self.assertEqual([a[2] for a in self.calls if a[:2]==['asterisk','-rx']],['pjsip reload','database deltree DEVICE 1w','database get AMPUSER 1/device','core show channels count'])
        self.assertIn('Previous code/config restored and healthy.',output.getvalue())
        self.assertEqual(json.loads(self.state_file.read_text())['version'],'1.0.0')


if __name__=='__main__':unittest.main()
