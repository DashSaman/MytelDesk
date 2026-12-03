"""MytelDesk standalone installer. Python 3.6+, standard library only.

Code is immutable and root-owned; the service runs as the PBX asterisk user.
The installer owns one database/account, AMI include, Apache prefix and unit, and one block in
chan_sip's custom file that leaves the SIP WebSocket to PJSIP (a chan_sip reload, not a restart).
The installer itself never restarts Asterisk: a run that loads the PJSIP WebSocket transport into an
Asterisk it had run in before only asks Asterisk to restart once no call is up (`core restart when
convenient`). It does not rewrite trunks or replace the PBX runtime.
"""
import argparse
import base64
import hashlib
import http.client
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import signal
import socket
import ssl
import stat
import subprocess
import sys
import tarfile
import tempfile
import time
from urllib.request import urlopen
from urllib.parse import urlsplit

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent))
from host import detect_platform, read_key_values, render_apache, render_legacy_apache, render_systemd, validate_public_url, missing_grants
from host import http_server_bound, transport_protocols, ami_write_classes
from host import module_show_status, websocket_disabled_block, without_websocket_disabled_block, chan_sip_websocket_phone_count, chan_sip_jitter_warning
from vad import ensure_vad, doctor_vad
from recording import prepare as prepare_recording_module, from_intent as recording_from_intent, apply_native as apply_native_recording, for_restore as recording_for_restore

ROOT = Path('/opt/myteldesk')
CONFIG = Path('/etc/myteldesk')
DATA = Path('/var/lib/myteldesk')
UNIT = Path('/etc/systemd/system/myteldesk.service')
PROXY = Path('/etc/httpd/conf.d/myteldesk.conf')
AMI = Path('/etc/asterisk/manager_myteldesk.conf')
ENV = CONFIG / 'myteldesk.env'
STATE = CONFIG / 'installation.json'
# The port render_apache() proxies /MytellDesk/sip-ws to.
ASTERISK_HTTP_PORT = 8088
# The 1.1.0-era layout that `install --adopt-legacy` upgrades in place.
LEGACY_SERVICE = 'mytellpbx-opdesk'
LEGACY_UNIT = Path('/etc/systemd/system/mytellpbx-opdesk.service')
LEGACY_ENV = Path('/etc/mytellpbx/opdesk.env')
HTTPD_CONF = Path('/etc/httpd/conf.d')
LEGACY_KEEP = ('JWT_SECRET', 'OPDESK_BRIDGE_PW', 'PORT', 'OPDESK_BIND_HOST', 'ASTERISK_RECORDING_ROOT_DIR', 'CORS_ALLOWED_ORIGINS', 'SETTINGS_ENCRYPTION_KEY_FILE')
# The two marker lines of the Desk's block in /etc/asterisk/pjsip_custom.conf, and the comment
# line in front of every sidecar group of that block.
SIDECAR_BEGIN = b'; BEGIN MytellDesk browser sidecar (do not edit inside this block)'
SIDECAR_END = b'; END MytellDesk browser sidecar'
SIDECAR_HEADING = re.compile(rb'^; ([0-9]{1,16})w$')
# The PJSIP module that serves the SIP WebSocket the browser phone registers over, and chan_sip, the
# old SIP driver Issabel 5 loads beside it: with websocket_enabled=yes (the line Issabel writes) it
# registers the same `sip` sub-protocol, and whichever module is loaded first keeps it.
PJSIP_WEBSOCKET_MODULE = 'res_pjsip_transport_websocket'
CHAN_SIP_MODULE = 'chan_sip'
# The note on the journal entry of a run that moved the SIP WebSocket from chan_sip to PJSIP. Undoing such a
# run gives the WebSocket back (the transport is unloaded, chan_sip is reloaded). Undoing a run that only wrote
# the block for the next Asterisk start restores the file and changes nothing live.
WEBSOCKET_TAKEOVER = 'chan_sip gave the SIP WebSocket to PJSIP in this run'
# The chan_sip files a peer with a WebSocket transport can be written in, besides Issabel's sip table.
CHAN_SIP_CUSTOM_FILES = ('sip_custom.conf', 'sip_additional.conf', 'sip_custom_post.conf', 'sip_registrations_custom.conf')
# `sip reload` only sets the flag the monitor thread of chan_sip reads, and the console command returns at
# once; that thread releases the `sip` sub-protocol at the end of the reload. The transport is loaded again
# until chan_sip has let go of it: at most this often, with this pause in seconds between two attempts.
WEBSOCKET_LOAD_ATTEMPTS = 30
WEBSOCKET_LOAD_PAUSE = 2.0
# chan_sip is not reloaded under a live call when the line gets free in time: Asterisk opens its SIP socket
# afresh for the reload. At most this many seconds are waited, looking at the channel count this often.
QUIET_LINE_COMMAND = 'core show channels count'
QUIET_LINE_SECONDS = 60
QUIET_LINE_PAUSE = 5


def digest(path):
    h = hashlib.sha256()
    with open(str(path), 'rb') as source:
        for block in iter(lambda: source.read(1024 * 1024), b''):
            h.update(block)
    return h.hexdigest()


def relative_name(name):
    if not isinstance(name, str) or not name or '\\' in name or ':' in name or '\x00' in name:
        raise ValueError('Invalid archive path')
    p = PurePosixPath(name)
    if p.is_absolute() or '..' in p.parts or name.startswith('./'):
        raise ValueError('Unsafe archive path')
    return p


def verify_bundle(bundle):
    bundle = Path(bundle)
    manifest = json.loads((bundle / 'manifest.json').read_text(encoding='utf-8'))
    if manifest.get('schema') != 1 or not re.fullmatch(r'[0-9]+\.[0-9]+\.[0-9]+', manifest.get('version', '')):
        raise ValueError('Unsupported release manifest')
    if not re.fullmatch(r'[0-9a-f]{40}', manifest.get('source_tree', '')):
        raise ValueError('Invalid source tree')
    files = manifest.get('files')
    if not isinstance(files, dict) or not files:
        raise ValueError('Empty release manifest')
    actual = set()
    for item in bundle.rglob('*'):
        if item.is_symlink():
            raise ValueError('Release symlink refused')
        if item.is_file():
            actual.add(item.relative_to(bundle).as_posix())
    if actual != set(files) | {'manifest.json'}:
        raise ValueError('Release contains missing or unlisted files')
    for name, info in files.items():
        relative_name(name)
        item = bundle / name
        if not isinstance(info, dict) or item.stat().st_size != info.get('bytes') or digest(item) != info.get('sha256'):
            raise ValueError('Release checksum mismatch')
    if (bundle / 'SOURCE_TREE').read_text(encoding='ascii').strip() != manifest['source_tree']:
        raise ValueError('Source tree mismatch')
    return manifest


def safe_extract(archive, destination):
    destination = Path(destination)
    if destination.exists():
        raise ValueError('Extraction destination already exists')
    with tarfile.open(str(archive), 'r:*') as source:
        members = source.getmembers()
        if len(members) > 100000 or sum(max(0, m.size) for m in members) > 2 * 1024 ** 3:
            raise ValueError('Archive exceeds release limits')
        names = set()
        for member in members:
            name = str(relative_name(member.name.rstrip('/')))
            if name in names or not (member.isdir() or member.isfile()):
                raise ValueError('Archive duplicate, link or special file refused')
            names.add(name)
        destination.mkdir(mode=0o700)
        for member in members:
            target = destination / member.name
            if member.isdir():
                target.mkdir(parents=True, exist_ok=True)
            else:
                target.parent.mkdir(parents=True, exist_ok=True)
                with source.extractfile(member) as inp, open(str(target), 'xb') as out:
                    shutil.copyfileobj(inp, out)
                target.chmod(0o755 if member.mode & 0o111 else 0o644)


def include_pattern(filename):
    # The name is validated here, before it can become part of a regular expression or a
    # config line. #include and the optional-include directive in both of its spellings,
    # #try include and #tryinclude; quotes optional, the /etc/asterisk/ prefix optional.
    # "try" and "include" are two words: #(?:try)?include never matched #try include.
    if not re.fullmatch(r'[A-Za-z0-9_-]+\.conf', filename):
        raise ValueError('Invalid include filename')
    return r'^\s*#(?:try\s*)?include\s+["\']?(?:/etc/asterisk/)?' + re.escape(filename) + r'["\']?\s*(?:;.*)?$'


def has_include(text, filename):
    return bool(re.search(include_pattern(filename), text, re.M))


def include_config(text, filename):
    if has_include(text, filename):
        return text
    return text + ('' if not text or text.endswith('\n') else '\n') + '#include ' + filename + '\n'


def render_env(values):
    lines = []
    for key, value in sorted(values.items()):
        if not re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]*', key) or not re.fullmatch(r'[A-Za-z0-9_./:@,+%=?\[\]-]*', str(value)):
            raise ValueError('Environment value requires unsupported quoting')
        lines.append(key + '=' + str(value))
    return '\n'.join(lines) + '\n'


def database_sql(password, reset=False):
    """The installer's own database and account. `reset` is for an install after `myteldesk uninstall`: the account was
    retained and may hold a password the environment file no longer has, so it gets the file's password again."""
    if not re.fullmatch(r'[A-Za-z0-9_-]{32,128}', password):
        raise ValueError('Invalid generated database secret')
    lines = ['CREATE DATABASE IF NOT EXISTS `myteldesk` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;']
    for host in ('localhost', '127.0.0.1'):
        who = "'myteldesk'@'{}'".format(host)
        lines.append("CREATE USER IF NOT EXISTS {} IDENTIFIED BY '{}';".format(who, password))
        if reset: lines.append("ALTER USER IF EXISTS {} IDENTIFIED BY '{}';".format(who, password))
        lines.extend(['GRANT ALL PRIVILEGES ON `myteldesk`.* TO ' + who + ';',
                      'GRANT SELECT, INSERT, UPDATE, DELETE ON `asterisk`.* TO ' + who + ';',
                      'GRANT SELECT ON `asteriskcdrdb`.* TO ' + who + ';'])
    return '\n'.join(lines) + '\n'


def new_env_values(public_url):
    """The environment of a first install: a new secret for every secret, the domain and the origin of the public URL."""
    return dict(OS='Linux', PBX='Issabel', DB_HOST='127.0.0.1', DB_PORT='3306', DB_USER='myteldesk',
                DB_PASSWORD=random_secret(), DB_NAME='asterisk', DB_CDR='asteriskcdrdb', DB_OpDesk='myteldesk',
                AMI_HOST='127.0.0.1', AMI_PORT='5038', AMI_USERNAME='myteldesk', AMI_SECRET=random_secret(), AMI_CONTEXT='ext-local',
                PORT='8765', OPDESK_BIND_HOST='127.0.0.1', OPDESK_BASE_PATH='/MytellDesk/',
                OPDESK_DOMAIN=public_url.split('/')[2], CORS_ALLOWED_ORIGINS=public_url.split('/MytellDesk/')[0],
                JWT_SECRET=random_secret(), OPDESK_BRIDGE_PW=random_secret(), MYTELDESK_DIRECT_PBX='1',
                OPDESK_ADMIN_INIT_HASH_FILE=str(DATA / 'bootstrap-admin.hash'),
                SETTINGS_ENCRYPTION_KEY_FILE=str(DATA / 'secrets/settings.key'),
                ASTERISK_RECORDING_ROOT_DIR='/var/spool/asterisk/monitor')


def run(argv, input_text=None, env=None, timeout=180, check=True):
    # Capture output because upstream commands can echo SQL or credentials on error.
    result = subprocess.run(argv, input=input_text, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                            universal_newlines=True, env=env, timeout=timeout)
    if check and result.returncode:
        raise RuntimeError('{} failed (exit {}); no credentials printed'.format(Path(argv[0]).name, result.returncode))
    return result


def atomic(path, data, mode=0o600, uid=0, gid=0):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.is_symlink():
        raise ValueError('Refusing to replace a configuration symlink')
    fd, tmp = tempfile.mkstemp(prefix='.myteldesk-', dir=str(path.parent))
    try:
        with os.fdopen(fd, 'wb') as out:
            out.write(data.encode('utf-8') if isinstance(data, str) else data)
            out.flush(); os.fsync(out.fileno())
        os.chmod(tmp, mode); os.chown(tmp, uid, gid)
        os.replace(tmp, str(path))
    finally:
        if os.path.exists(tmp): os.unlink(tmp)


def read_state():
    if not STATE.exists(): return None
    if STATE.is_symlink() or STATE.stat().st_uid != 0 or STATE.stat().st_mode & 0o077:
        raise RuntimeError('Installation ownership file must be root-private')
    state = json.loads(STATE.read_text(encoding='utf-8'))
    if state.get('owner') != 'MytelDesk' or state.get('schema') != 1:
        raise RuntimeError('Unrecognized installation state')
    return state


def save_state(state):
    atomic(STATE, json.dumps(state, indent=2) + '\n')


class Transaction:
    def __init__(self):
        parent = CONFIG / 'backups'; parent.mkdir(parents=True, mode=0o700, exist_ok=True)
        self.directory = Path(tempfile.mkdtemp(prefix=time.strftime('%Y%m%d-%H%M%S-'), dir=str(parent)))
        self.entries = []

    def write(self, path, data, mode=0o644, uid=0, gid=0, note=None):
        path = Path(path)
        if path.is_symlink(): raise ValueError('Configuration symlink refused')
        entry = {'path': str(path), 'before': None}
        if path.exists():
            info = path.stat(); backup = self.directory / str(len(self.entries))
            shutil.copyfile(str(path), str(backup)); backup.chmod(0o600)
            entry.update(before=str(backup), mode=stat.S_IMODE(info.st_mode), uid=info.st_uid, gid=info.st_gid)
        content = data.encode('utf-8') if isinstance(data, str) else data
        entry['after'] = hashlib.sha256(content).hexdigest()
        # Why the file was written. Only a path that undoes more than files reads it back (undo_pjsip_websocket).
        if note is not None: entry['note'] = note
        self.entries.append(entry)
        # Journal before replacing the target, so termination can be recovered.
        atomic(self.directory / 'journal.json', json.dumps(self.entries, indent=2))
        atomic(path, content, mode, uid, gid)

    def rollback(self):
        restore_entries(self.entries)


def restore_entries(entries):
    planned = []
    for item in reversed(entries):
        path = Path(item['path'])
        if path.is_symlink():
            raise RuntimeError('Configuration changed since install; automatic restore stopped')
        if not path.exists() and not item['before']: continue
        if not path.is_file():
            raise RuntimeError('Configuration changed since install; automatic restore stopped')
        current = digest(path)
        if current != item['after'] and (not item['before'] or current != digest(Path(item['before']))):
            raise RuntimeError('Configuration changed since install; automatic restore stopped')
        planned.append((path, item))
    # Validate the complete transaction before changing any entry. A shared-file
    # conflict must not leave a half-restored service or remove unrelated files.
    for path, item in planned:
        if item['before']:
            if digest(path) == digest(Path(item['before'])):
                os.chmod(str(path), item['mode']); os.chown(str(path), item['uid'], item['gid'])
            else:
                atomic(path, Path(item['before']).read_bytes(), item['mode'], item['uid'], item['gid'])
        else:
            path.unlink()


def restore_current(target):
    link = ROOT / 'current'
    if link.exists() and not link.is_symlink(): raise RuntimeError('Current release pointer is not installer-owned')
    temp = ROOT / '.current-restore'
    if temp.is_symlink(): temp.unlink()
    if target:
        temp.symlink_to(target); os.replace(str(temp), str(link))
    elif link.is_symlink(): link.unlink()


def recover_pending(state):
    directory = Path(state['pending_journal']).parent
    journal = directory / 'journal.json'
    # A pending legacy adoption returns to the 1.1.0-era unit from its own record; it has no
    # previous installer-owned state to put back.
    legacy = state.get('pending_legacy')
    previous = None if legacy else json.loads((directory / 'previous-state.json').read_text())
    recording = recording_from_intent(state['pending_recording'], run) if state.get('pending_recording') else None
    if recording and not recording.started:
        if journal.exists() and json.loads(journal.read_text()):
            raise RuntimeError('Untouched recording intent unexpectedly contains configuration writes; inspect private journal')
        recording.untouched()
        if legacy:
            # Nothing of the running Desk was touched: the record is all that has to go.
            STATE.unlink()
            print('Recovered the untouched legacy adoption preflight; the previous Desk unit was never stopped.')
            return None
        save_state(previous)
        print('Recovered untouched module preflight; existing PBX pending changes were not applied.')
        return previous
    run(['systemctl', 'stop', 'myteldesk'], check=False)
    # The new unit must not come back after a reboot beside the previous one.
    if legacy: run(['systemctl', 'disable', 'myteldesk'], check=False)
    # The Desk is stopped. A 1.1.0-era Desk knows no browser sidecar endpoints: they go before it
    # serves again, and a failure of that never stops the recovery.
    if legacy and not release_has_sidecars(legacy.get('version')): remove_browser_sidecars()
    if recording: recording.before_restore()
    entries = json.loads(journal.read_text()) if journal.exists() else []
    restore_entries(entries)
    # The manager is reloaded only when the adoption wrote its AMI account: the account then
    # disappears from Asterisk together with its file.
    if legacy and any(entry['path'] == str(AMI) for entry in entries):
        run(['asterisk', '-rx', 'manager reload'], check=False)
    # A run that was interrupted after it moved the SIP WebSocket from chan_sip to PJSIP is undone as a whole:
    # the block is out of the file again, so the transport goes and chan_sip registers the WebSocket.
    undo_pjsip_websocket(entries)
    if recording:
        recording.after_restore()
        apply_native_when_quiet(recording.release, run)
    restore_current(state.get('pending_current'))
    if legacy:
        restore_legacy(legacy)
        # The 1.1.0-era unit serves again and nothing of the installer remains: the host is a
        # legacy host again, so the next install needs --adopt-legacy as before the adoption.
        STATE.unlink()
        print('Recovered the interrupted legacy adoption; the previous Desk unit is running again. Database data retained; backups in ' + str(directory))
        return None
    save_state(previous)
    run(['systemctl', 'daemon-reload'])
    run(['asterisk', '-rx', 'manager reload'], check=False)
    run(['httpd', '-t']); run(['systemctl', 'reload', 'httpd'])
    if previous.get('status') == 'ready': run(['systemctl', 'start', 'myteldesk']); wait_health()
    else: run(['systemctl', 'disable', 'myteldesk'], check=False)
    print('Recovered the interrupted configuration transaction; application data and secrets retained.')
    return previous


def root_owned(path):
    path = Path(path)
    if path.is_symlink() or (path.exists() and (path.stat().st_uid != 0 or path.stat().st_mode & 0o022)):
        raise RuntimeError('Installer code/config path must be root-owned and not group/world writable')


def check_managed_files(state):
    if not state.get('owned_hashes'):
        raise RuntimeError('Managed configuration inventory is missing')
    for name, expected in state['owned_hashes'].items():
        path = Path(name)
        # Environment is operator configuration. Upgrades merge its current
        # values; transaction/rollback journals still guard concurrent changes.
        if path == ENV:
            continue
        # So is chan_sip's custom file: the installer only ever appends its own block to what is there.
        if path == sip_general_custom():
            continue
        if path.is_symlink() or not path.is_file() or digest(path) != expected:
            raise RuntimeError('Managed configuration changed; reconcile shared include/service/proxy changes before upgrading')


def mysql(sql, password, database=None):
    environ = dict(os.environ); environ['MYSQL_PWD'] = password
    argv = ['mysql', '--batch', '--skip-column-names', '--user=root']
    if database: argv.append('--database=' + database)
    return run(argv, sql, env=environ, timeout=120).stdout.strip()


def root_database_password():
    for file in ('/etc/issabel.conf', '/etc/amportal.conf'):
        if Path(file).is_file():
            values = read_key_values(file)
            for key in ('mysqlrootpwd', 'MYSQL_ROOT_PASSWORD', 'AMPDBPASS'):
                if values.get(key):
                    try:
                        mysql('SELECT 1;', values[key])
                        return values[key]
                    except RuntimeError: pass
    try:
        mysql('SELECT 1;', '')
        return ''
    except RuntimeError:
        raise RuntimeError('Cannot authenticate local MariaDB root using native PBX configuration')


def desk_grants(values):
    # The Desk account's password reaches the mysql client only through its
    # environment, never the command line; the client's error text is not surfaced.
    environ = dict(os.environ); environ['MYSQL_PWD'] = values['DB_PASSWORD']
    argv = ['mysql', '--batch', '--skip-column-names', '--user=' + values['DB_USER'],
            '--host=' + values.get('DB_HOST', '127.0.0.1'), '--port=' + values.get('DB_PORT', '3306')]
    result = run(argv, 'SHOW GRANTS FOR CURRENT_USER();', env=environ, timeout=60, check=False)
    if result.returncode:
        raise RuntimeError('cannot connect as the Desk database account {} (exit {}); check DB_USER, DB_PASSWORD, DB_HOST and DB_PORT in the Desk environment'.format(
            values['DB_USER'], result.returncode))
    return result.stdout


def check_db_grants(values):
    # INST-02: proven with the Desk's own account, exactly as the backend connects.
    missing = missing_grants(desk_grants(values))
    if missing:
        # Named in the order of the installer's own GRANT statement, as the operator writes it.
        lacking = [name for name in ('SELECT', 'INSERT', 'UPDATE', 'DELETE') if name in missing]
        raise RuntimeError('Desk database account {} lacks {} on the asterisk schema'.format(values['DB_USER'], ', '.join(lacking)))


def check_webrtc_http():
    # Read-only: Asterisk's HTTP server must serve the port the SIP WebSocket proxy targets.
    result = run(['asterisk', '-rx', 'http show status'], check=False)
    if result.returncode:
        raise RuntimeError('asterisk -rx "http show status" failed (exit {})'.format(result.returncode))
    reason = http_server_bound(result.stdout, ASTERISK_HTTP_PORT)
    if reason:
        raise RuntimeError(reason)


def check_webrtc_transport():
    # Read-only: the browser phone registers over a PJSIP transport of protocol ws or wss.
    # The configuration file answers first; the live Asterisk listing is the fallback.
    path = Path('/etc/asterisk/pjsip_transport_additional.conf')
    protocols = transport_protocols(path.read_text(errors='replace') if path.is_file() else '')
    if 'ws' in protocols or 'wss' in protocols:
        return None
    result = run(['asterisk', '-rx', 'pjsip show transports'], check=False)
    if result.returncode:
        raise RuntimeError('asterisk -rx "pjsip show transports" failed (exit {})'.format(result.returncode))
    protocols = transport_protocols(result.stdout)
    if not protocols:
        raise RuntimeError('no PJSIP transport was found; the browser phone needs a WebSocket transport (protocol=ws or wss)')
    if 'ws' not in protocols and 'wss' not in protocols:
        raise RuntimeError('PJSIP has no WebSocket transport (found: {}); the browser phone cannot register'.format(', '.join(sorted(set(protocols)))))
    return 'the WebSocket transport is not in /etc/asterisk/pjsip_transport_additional.conf; the live transports from Asterisk were used'


def check_sip_ws_upgrade(public_url):
    # Opens the browser's own path (Apache on 127.0.0.1:443 -> Asterisk /ws) with the public
    # Host and closes it without sending SIP. Passes only on the 101 Switching Protocols answer.
    key = base64.b64encode(os.urandom(16)).decode('ascii')
    request = ('GET /MytellDesk/sip-ws HTTP/1.1\r\nHost: {}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n'
               'Sec-WebSocket-Key: {}\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Protocol: sip\r\n\r\n').format(urlsplit(public_url).netloc, key)
    received = b''
    try:
        with socket.create_connection(('127.0.0.1', 443), timeout=10) as plain:
            # The same loopback-only exception to certificate validation as verify_proxy.
            with ssl._create_unverified_context().wrap_socket(plain) as secure:
                secure.sendall(request.encode('ascii'))
                while b'\r\n' not in received and len(received) <= 8192:
                    block = secure.recv(1024)
                    if not block: break
                    received += block
    except OSError as error:
        raise RuntimeError('SIP WebSocket upgrade through the HTTPS proxy failed: ' + str(error))
    # The status line is echoed for the operator; a peer that never ends its line stays bounded.
    line = received.split(b'\r\n', 1)[0].decode('ascii', 'replace')[:200]
    if not re.match(r'^HTTP/1\.1 101(?:\s|$)', line):
        raise RuntimeError('SIP WebSocket upgrade through the HTTPS proxy answered {} instead of HTTP/1.1 101'.format(line or 'nothing'))


def check_dtls_certificate(password, database='myteldesk'):
    # Read-only: the DTLS certificates of the active Desk extensions must exist and be
    # readable by the asterisk user, the identity the backend runs under. The paths come
    # from the PBX database, so only absolute paths are ever probed.
    extensions = [row.strip() for row in mysql("SELECT extension FROM users WHERE is_active=1 AND extension IS NOT NULL AND extension<>'';", password, database).splitlines()
                  if re.fullmatch(r'[0-9]+', row.strip())]
    certificates = set()
    if extensions:
        # One keyword per row; only extension numbers reach the statement, already digits.
        ids = ','.join("'" + extension + "'" for extension in extensions)
        certificates = {row.strip() for row in mysql("SELECT data FROM asterisk.sip WHERE keyword='dtls_cert_file' AND id IN (" + ids + ");", password).splitlines()
                        if row.strip()}
    warning = None
    if not certificates:
        # No Desk extension names a certificate: the calls use Asterisk's own default.
        certificates = {'/etc/asterisk/keys/asterisk.pem'}
        warning = 'no active Desk extension sets dtls_cert_file; the Asterisk default certificate was checked'
    for path in sorted(certificates):
        if not path.startswith('/'):
            raise RuntimeError('DTLS certificate path {} of a Desk extension is not absolute'.format(path))
        if not Path(path).is_file():
            raise RuntimeError('DTLS certificate {} does not exist'.format(path))
        # test -r answers for the real asterisk identity; run as root it would always pass.
        if run(['runuser', '-u', 'asterisk', '--', 'test', '-r', path], check=False).returncode:
            raise RuntimeError('DTLS certificate {} is not readable by the asterisk user'.format(path))
    return warning


def check_pjsip_custom_writable():
    # Read-only: the Desk appends browser sidecar endpoints to pjsip_custom.conf, which
    # Asterisk loads only while pjsip.conf includes it. Nothing is written here; test -w
    # answers for the real asterisk identity (owner or group of the file), never for root.
    # The probed path is the literal one, so the operator sees it in the message and the command.
    target, main = '/etc/asterisk/pjsip_custom.conf', '/etc/asterisk/pjsip.conf'
    if not Path(target).is_file():
        raise RuntimeError('/etc/asterisk/pjsip_custom.conf does not exist; browser sidecar endpoints cannot be added')
    if not Path(main).is_file() or not has_include(Path(main).read_text(errors='replace'), 'pjsip_custom.conf'):
        raise RuntimeError('/etc/asterisk/pjsip.conf does not include pjsip_custom.conf; browser sidecar endpoints would not be loaded')
    if run(['runuser', '-u', 'asterisk', '--', 'test', '-w', target], check=False).returncode:
        raise RuntimeError('/etc/asterisk/pjsip_custom.conf is not writable by the asterisk user')


def check_ami_pjsip_reload(values):
    # Read-only: after writing the sidecar endpoints the Desk reloads PJSIP over AMI, which
    # needs the command write class. Only permissions are read here; nothing is reloaded,
    # no AMI connection is opened and the secret is not used.
    name = values.get('AMI_USERNAME')
    # The name becomes part of an asterisk -rx command line: a plain account name or nothing.
    if not isinstance(name, str) or not re.fullmatch(r'[A-Za-z0-9_-]{1,64}', name):
        raise RuntimeError('AMI_USERNAME in the Desk environment is not a plain AMI account name')
    settings = run(['asterisk', '-rx', 'manager show settings'], check=False)
    if settings.returncode or not ami_enabled(settings.stdout):
        raise RuntimeError('Asterisk AMI is not enabled for the local manager')
    user = run(['asterisk', '-rx', 'manager show user ' + name], check=False)
    if user.returncode or 'There is no manager called' in user.stdout:
        raise RuntimeError('AMI account {} is not configured in Asterisk'.format(name))
    classes = ami_write_classes(user.stdout)
    if 'command' not in classes and 'all' not in classes:
        raise RuntimeError('AMI account {} lacks the command write class needed to reload PJSIP (write perm: {})'.format(name, ', '.join(classes) or 'none'))


# The only hosts the installer downloads runtime files from: the private Node runtime and the
# checksum-pinned Python wheels of the VAD environment.
RUNTIME_DOWNLOAD_HOSTS = ('nodejs.org', 'files.pythonhosted.org')


def runtime_download_host(url):
    """Return the HTTPS host of a runtime download, or None for anything else."""
    if not isinstance(url, str) or any(c.isspace() for c in url):
        return None
    try:
        parts = urlsplit(url)
    except ValueError:
        return None
    # Exact netloc: no user information, no port, no other spelling of the host.
    if parts.scheme != 'https' or parts.netloc not in RUNTIME_DOWNLOAD_HOSTS or parts.query or parts.fragment:
        return None
    return parts.netloc


def fetch_verified(url, path, expected):
    if not isinstance(expected, str) or not re.fullmatch('[0-9a-f]{64}', expected):
        raise ValueError('Invalid runtime download')
    host = runtime_download_host(url)
    if host is None:
        raise ValueError('Invalid runtime download')
    h = hashlib.sha256()
    with urlopen(url, timeout=60) as response:
        # A redirect must not move the download to another host.
        if runtime_download_host(response.geturl()) != host:
            raise RuntimeError('Runtime download was redirected to another host')
        with open(str(path), 'xb') as out:
            while True:
                block = response.read(1024 * 1024)
                if not block: break
                h.update(block); out.write(block)
    if h.hexdigest() != expected:
        path.unlink()
        raise RuntimeError('Runtime checksum mismatch')


def offline_fetcher(root, manifest_sha256, expected_uid=0):
    """Resolve only checksum-pinned Node/wheels; offline never tries the network."""
    root = Path(root)
    if not root.is_absolute() or root.resolve() != root.absolute():
        raise ValueError('Offline media root must be canonical and contain no links')
    def trusted(path, directory=False):
        info = path.lstat()
        if not (stat.S_ISDIR(info.st_mode) if directory else stat.S_ISREG(info.st_mode)):
            raise ValueError('Offline media link or special file refused')
        if os.name == 'posix' and (info.st_uid != expected_uid or info.st_mode & 0o022):
            raise ValueError('Offline media must be root-owned and not writable by others')
        return info
    trusted(root, True)
    manifest = root / 'manifest.json'; info = trusted(manifest)
    if not 0 < info.st_size <= 32 * 1024 * 1024: raise ValueError('Offline manifest is oversized')
    raw = manifest.read_bytes()
    if (not re.fullmatch('[0-9a-f]{64}', str(manifest_sha256))
            or hashlib.sha256(raw).hexdigest() != manifest_sha256):
        raise ValueError('Offline manifest checksum mismatch')
    value = json.loads(raw.decode('utf-8'))
    if (type(value.get('schema')) is not int or value['schema'] != 1
            or value.get('owner') != 'MyTellPBX' or value.get('platform') != 'rocky8.10-x86_64'
            or not isinstance(value.get('files'), dict) or not isinstance(value.get('wheels'), list)):
        raise ValueError('Unknown offline media profile')
    assets = {}
    for name in [value.get('node')] + value['wheels']:
        relative_name(name)
        if name not in value['files'] or Path(name).name in assets: raise ValueError('Missing or duplicate offline runtime asset')
        record = value['files'][name]
        if (not isinstance(record, dict) or type(record.get('bytes')) is not int
                or not 0 < record['bytes'] <= 512 * 1024 * 1024
                or not re.fullmatch('[0-9a-f]{64}', str(record.get('sha256')))):
            raise ValueError('Invalid offline runtime pin')
        assets[Path(name).name] = (name, record)
    def fetch(url, destination, expected):
        name = urlsplit(url).path.rsplit('/', 1)[-1]
        if name not in assets: raise ValueError('Pinned asset is absent from offline media')
        relative, record = assets[name]
        if record['sha256'] != expected: raise ValueError('Offline asset differs from release pin')
        source = root / relative
        if source.resolve() != source.absolute(): raise ValueError('Offline asset path contains a link')
        for parent in source.parents:
            if parent == root: break
            trusted(parent, True)
        before = trusted(source)
        if before.st_size != record['bytes']: raise ValueError('Offline asset size mismatch')
        def identity(meta):
            return (meta.st_dev, meta.st_ino, meta.st_size, meta.st_mode, meta.st_uid,
                    meta.st_gid, meta.st_mtime_ns, meta.st_ctime_ns if os.name == 'posix' else None)
        fd = os.open(str(source), os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0))
        with os.fdopen(fd, 'rb') as stream:
            if identity(os.fstat(stream.fileno())) != identity(before): raise ValueError('Offline asset changed')
            data = stream.read(record['bytes'] + 1)
            if (len(data) != record['bytes'] or hashlib.sha256(data).hexdigest() != expected
                    or identity(os.fstat(stream.fileno())) != identity(before)
                    or identity(source.lstat()) != identity(before)):
                raise ValueError('Offline asset checksum or identity mismatch')
        with open(str(destination), 'xb') as output: output.write(data)
    return fetch


def ensure_runtime(bundle, fetch=None):
    fetch = fetch or fetch_verified
    pin = json.loads((bundle / 'installer/runtime.json').read_text())
    name = 'node-' + pin['version'] + '-linux-x64'
    runtime = ROOT / 'runtime' / name
    for path in (ROOT, runtime.parent, runtime, runtime / 'bin', runtime / 'bin/node'):
        root_owned(path)
    if not (runtime / 'bin/node').is_file():
        runtime.parent.mkdir(parents=True, exist_ok=True)
        runtime.parent.chmod(0o755)
        with tempfile.TemporaryDirectory(prefix='myteldesk-node-') as tmp:
            archive = Path(tmp) / 'node.tar.xz'
            fetch('https://nodejs.org/dist/' + pin['version'] + '/' + name + '.tar.xz', archive, pin['sha256'])
            # Official Node includes symlinks. Use tar after checksum verification;
            # extract into private temp then move only the expected top-level dir.
            run(['tar', '--no-same-owner', '--no-same-permissions', '-xJf', str(archive), '-C', tmp])
            unpacked = Path(tmp) / name
            for item in [unpacked] + list(unpacked.rglob('*')):
                if item.is_symlink(): continue
                os.chown(str(item), 0, 0)
                item.chmod(0o755 if item.is_dir() or item.stat().st_mode & 0o111 else 0o644)
            shutil.move(str(Path(tmp) / name), str(runtime))
    version = run([str(runtime / 'bin/node'), '--version']).stdout.strip()
    if version != pin['version']:
        raise RuntimeError('Installed private Node version differs from release pin')
    return runtime / 'bin/node'


def progress(number, message, total=10):
    print('[{}/{}] {}'.format(number, total, message), flush=True)


def emit(text, stream=None):
    # Doctor lines carry an em dash; Python 3.6 under a C locale must not abort the run.
    try:
        print(text, file=stream, flush=True)
    except UnicodeEncodeError:
        print(text.encode('ascii', 'replace').decode('ascii'), file=stream, flush=True)


def ami_enabled(output):
    return bool(re.search(r'^\s*(?:Manager \(AMI\)|Enabled):\s*Yes\s*$', output, re.I | re.M))


def default_url():
    # No outbound network probe: prefer the address used by the SSH session.
    candidate = os.environ.get('SSH_CONNECTION', '').split()
    if len(candidate) == 4: address = candidate[2]
    else:
        addresses = run(['hostname', '-I']).stdout.split()
        address = next((ip for ip in addresses if ':' not in ip), socket.getfqdn())
    return validate_public_url('https://' + address)


def verify_app(password, release, database='myteldesk'):
    tables = re.findall(r'^\s*CREATE TABLE IF NOT EXISTS\s+`?([A-Za-z0-9_]+)', (release / 'backend/schema.sql').read_text(), re.M)
    if not tables: raise RuntimeError('Application schema has no recognized table definitions')
    present = set(mysql('SHOW TABLES;', password, database).splitlines())
    if set(tables) - present:
        raise RuntimeError('Application database migration incomplete')
    if int(mysql('SELECT COUNT(*) FROM users WHERE is_active=1 AND role=\'admin\';', password, database) or 0) < 1:
        raise RuntimeError('Application has no active administrator')


def backup_database(password, directory, database='myteldesk'):
    environ = dict(os.environ); environ['MYSQL_PWD'] = password
    # Only the owned application schema. Call history/PBX databases are untouched.
    result = run(['mysqldump', '--user=root', '--single-transaction', '--routines', '--events', str(database)], env=environ)
    atomic(directory / (str(database) + '.sql'), result.stdout)


def wait_health(timeout=300):
    started = time.time()
    deadline = started + timeout
    last_progress = started
    while time.time() < deadline:
        try:
            with urlopen('http://127.0.0.1:8765/health', timeout=3) as response:
                result = json.loads(response.read().decode('utf-8'))
            if result.get('status') == 'ok' and result.get('ami_connected') is True:
                return result
        except Exception: pass
        now = time.time()
        if now - last_progress >= 15:
            print('Waiting for backend/database startup and local AMI: {}s elapsed (limit {}s)'.format(int(now-started), timeout), flush=True)
            last_progress = now
        time.sleep(2)
    raise RuntimeError('Backend/AMI did not become ready; inspect journalctl -u myteldesk')


def verify_proxy(public_url):
    # This exception to certificate validation is restricted to local Issabel's
    # existing self-signed HTTPS listener. Downloads always use verified HTTPS.
    authority = urlsplit(public_url).netloc
    for route, expected in (('/MytellDesk/health', 200), ('/MytellDesk/', 200)):
        connection = http.client.HTTPSConnection('127.0.0.1', 443, timeout=10, context=ssl._create_unverified_context())
        try:
            connection.request('GET', route, headers={'Host': authority})
            response = connection.getresponse(); body = response.read()
            if response.status != expected:
                raise RuntimeError('PBX HTTPS product proxy returned an unexpected status')
            if route.endswith('/health'):
                if json.loads(body.decode('utf-8')).get('ami_connected') is not True:
                    raise RuntimeError('HTTPS product health response was not the backend')
            else:
                if b'/MytellDesk/assets/' not in body:
                    raise RuntimeError('HTTPS product page does not reference release assets')
                assets = re.findall(rb'(?:src|href)="(/MytellDesk/assets/[^"<>]+)"', body)
                if not assets: raise RuntimeError('Product assets missing')
        finally: connection.close()
    connection = http.client.HTTPSConnection('127.0.0.1', 443, timeout=10, context=ssl._create_unverified_context())
    try:
        connection.request('GET', assets[0].decode('ascii'), headers={'Host': authority})
        response = connection.getresponse()
        if response.status != 200 or not response.read(64): raise RuntimeError('HTTPS product asset unavailable')
    finally: connection.close()


def wait_proxy_after_reload(public_url, timeout=60):
    # A graceful Apache reload returns before all workers serve the new proxy.
    # Retain every strict check; only activation gets a short convergence budget.
    started = time.monotonic()
    deadline = started + timeout
    last_progress = started
    while time.monotonic() < deadline:
        try:
            verify_proxy(public_url)
            return
        except (OSError, ValueError, RuntimeError, http.client.HTTPException):
            pass
        now = time.monotonic()
        if now >= deadline: break
        if now - last_progress >= 15:
            try:
                print('Waiting for Apache product proxy: {}s elapsed (limit {}s)'.format(int(now-started), timeout), flush=True)
            except (OSError, ValueError): pass
            last_progress = now
        time.sleep(min(2, deadline-now))
    raise RuntimeError('Apache product proxy did not become ready; inspect Apache configuration')


# The installer's fixed AMI account name, and the ExecStart line of a 1.1.0-era unit.
AMI_ACCOUNT = 'myteldesk'
LEGACY_EXEC_START = re.compile(r'^ExecStart=[@\-+:!]*(\S+)\s+/opt/myteldesk/releases/([A-Za-z0-9._-]+)/backend/dist/main\.js\s*$', re.M)
LEGACY_RELEASE_NAME = re.compile(r'([0-9]+\.[0-9]+\.[0-9]+)(?:-([0-9a-f]{12}))?')


def install_release(bundle, manifest):
    release = ROOT / 'releases' / (manifest['version'] + '-' + manifest['source_tree'][:12])
    release.parent.mkdir(exist_ok=True)
    release.parent.chmod(0o755)
    root_owned(release.parent); root_owned(release)
    if release.exists(): verify_bundle(release)
    else:
        shutil.copytree(str(bundle), str(release))
        for item in release.rglob('*'):
            if item.is_file(): item.chmod(0o755 if item.stat().st_mode & 0o111 else 0o644)
            elif item.is_dir(): item.chmod(0o755)
        release.chmod(0o755)
    return release


def ensure_settings_key(account, group):
    secret_dir = DATA / 'secrets'; secret_dir.mkdir(mode=0o750, exist_ok=True)
    os.chown(str(secret_dir), account.pw_uid, group.gr_gid)
    if not (secret_dir / 'settings.key').exists():
        atomic(secret_dir / 'settings.key', base64.urlsafe_b64encode(os.urandom(32)) + b'\n', 0o600, account.pw_uid, group.gr_gid)
    return secret_dir / 'settings.key'


def activate_current(release):
    link = ROOT / '.current-next'
    if link.is_symlink(): link.unlink()
    link.symlink_to(release); os.replace(str(link), str(ROOT / 'current'))


def command_wrapper():
    return '#!/bin/sh\nexec ' + sys.executable + ' -B /opt/myteldesk/current/installer/install.py "$@"\n'


def service_unit(node, release):
    # Keep system tools available without changing system-wide Node or shell profiles.
    unit = render_systemd(str(node), str(release), str(ENV))
    return unit.replace('Environment=NODE_ENV=production\n', 'Environment=NODE_ENV=production\nEnvironment=PATH=' + str(node.parent) + ':/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin\n')


def configure_ami(transaction, values, account, group, parent=None):
    # The installer's one AMI account, in its own include file, loopback only. The include
    # line goes into `parent`: by default the custom manager file when the main file
    # includes it, else the main file. An adopted 1.1.0-era installation names manager.conf
    # itself, so the file that holds the legacy account is never written.
    manager = Path('/etc/asterisk/manager.conf')
    custom = Path('/etc/asterisk/manager_custom.conf')
    include_parent = parent or (custom if has_include(manager.read_text(), 'manager_custom.conf') else manager)
    parent_text = include_parent.read_text() if include_parent.exists() else ''
    # An unrelated account with our name is never overwritten.
    for conf in Path('/etc/asterisk').glob('manager*.conf'):
        if conf != AMI and re.search(r'^\s*\[' + AMI_ACCOUNT + r'\]\s*$', conf.read_text(errors='replace'), re.M | re.I):
            raise RuntimeError('AMI account name collides with existing PBX configuration')
    ami = '[' + AMI_ACCOUNT + ']\nsecret=' + values['AMI_SECRET'] + '\ndeny=0.0.0.0/0.0.0.0\npermit=127.0.0.1/255.255.255.255\n'
    ami += 'read=system,call,log,verbose,command,agent,user,config,dtmf,reporting,cdr,dialplan\nwrite=system,call,agent,user,config,command,originate\nwritetimeout=5000\n'
    transaction.write(AMI, ami, 0o640, account.pw_uid, group.gr_gid)
    oldinfo = include_parent.stat() if include_parent.exists() else None
    transaction.write(include_parent, include_config(parent_text, AMI.name), stat.S_IMODE(oldinfo.st_mode) if oldinfo else 0o644,
                      oldinfo.st_uid if oldinfo else account.pw_uid, oldinfo.st_gid if oldinfo else group.gr_gid)
    run(['asterisk', '-rx', 'manager reload'])


def random_secret():
    return base64.urlsafe_b64encode(os.urandom(36)).decode('ascii').rstrip('=')


def sql_literal(value):
    """A single-quoted SQL string literal; backslashes and single quotes doubled."""
    return "'" + str(value).replace('\\', '\\\\').replace("'", "''") + "'"


def desk_account_hosts(user, password):
    """The host rows of an existing Desk database account, exactly as MariaDB lists them."""
    return [line for line in mysql('SELECT Host FROM mysql.user WHERE User=' + sql_literal(user) + ';', password).splitlines() if line]


def legacy_release(unit_text):
    """Release directory, version and Node binary named by the ExecStart of the 1.1.0-era unit."""
    match = LEGACY_EXEC_START.search(unit_text)
    if not match:
        raise RuntimeError('The legacy unit does not start a release from /opt/myteldesk/releases/<version-tree>/backend/dist/main.js')
    release = ROOT / 'releases' / match.group(2)
    found = LEGACY_RELEASE_NAME.fullmatch(match.group(2))
    if not found or not (release / 'backend/dist/main.js').is_file():
        raise RuntimeError('Legacy release directory {} is not a complete release'.format(release))
    return {'release': str(release), 'version': found.group(1), 'node': match.group(1)}


def check_legacy_account():
    """The environment of the 1.1.0-era Desk, checked for the database account it names; raises before anything changes.

    The account name reaches SQL; the schema name reaches mysqldump/mysql argv and a backup
    file name. Plain identifiers only.
    """
    old = read_key_values(LEGACY_ENV)
    for key in ('DB_USER', 'DB_PASSWORD', 'DB_OpDesk'):
        if not old.get(key):
            raise RuntimeError('Legacy environment /etc/mytellpbx/opdesk.env does not define ' + key)
    for key, pattern in (('DB_USER', r'[A-Za-z0-9_]{1,32}'), ('DB_OpDesk', r'[A-Za-z0-9_]{1,64}')):
        if not re.fullmatch(pattern, old[key]):
            raise RuntimeError('Legacy database account or schema name in /etc/mytellpbx/opdesk.env needs unsupported SQL quoting')
    return old


def legacy_evidence(public_url):
    """Read-only proof that this host runs a complete 1.1.0-era Desk that can be adopted.

    Raises before anything changes. Returns (legacy, old, public_url): `legacy` is the
    JSON-serializable record of the old installation, `old` its environment values.
    """
    if STATE.exists():
        raise RuntimeError('This host is already owned by the installer ({}); it upgrades the normal way and --adopt-legacy does not apply'.format(STATE))
    # Files of this installer without its state file: a previous attempt stopped halfway.
    for path in (UNIT, PROXY, AMI, ENV, Path('/usr/local/sbin/myteldesk')):
        if path.exists() or path.is_symlink():
            raise RuntimeError('A previous installation attempt left {} behind; inspect it and the backups under /etc/myteldesk/backups before adopting again'.format(path))
    for path in (LEGACY_UNIT, LEGACY_ENV):
        if not path.is_file():
            raise RuntimeError('Legacy adoption needs the 1.1.0-era file ' + str(path))
        root_owned(path)
    unit_text = LEGACY_UNIT.read_text()
    if '/opt/myteldesk/releases/' not in unit_text:
        raise RuntimeError('Legacy adoption needs a unit that runs a release under /opt/myteldesk/releases/')
    legacy = legacy_release(unit_text)
    old = check_legacy_account()
    origin = old.get('CORS_ALLOWED_ORIGINS', '')
    if ',' in origin:
        raise RuntimeError('The legacy environment does not name a single CORS origin, so the public URL of this Desk cannot be verified; leave one origin in CORS_ALLOWED_ORIGINS before adopting')
    if not public_url and not origin:
        raise RuntimeError('Pass --public-url: the legacy environment does not name a single CORS origin')
    public_url = validate_public_url(public_url or origin)
    if origin and public_url != validate_public_url(origin):
        raise RuntimeError('The public URL of a legacy installation is fixed by its CORS origin; change CORS_ALLOWED_ORIGINS in the legacy environment first')
    for path in (Path('/opt/opdesk'), Path('/opt/OpDesk')):
        if path.exists():
            emit('WARN: legacy pre-release ' + str(path) + ' is present and was left untouched')
    proxies = sorted(conf for conf in HTTPD_CONF.glob('*.conf') if '/MytellDesk' in conf.read_text(errors='replace'))
    if not proxies:
        raise RuntimeError('Legacy adoption needs the 1.1.0-era Apache configuration that serves /MytellDesk under /etc/httpd/conf.d')
    renamed = {}
    for conf in proxies:
        root_owned(conf)
        target = conf.with_name(conf.name + '.adopted')
        if target.exists() or target.is_symlink():
            raise RuntimeError('A previous adoption left {} behind; inspect /etc/httpd/conf.d and the backups under /etc/myteldesk/backups before adopting again'.format(target))
        renamed[str(conf)] = str(target)
    info, env_info = LEGACY_UNIT.stat(), LEGACY_ENV.stat()
    enabled = run(['systemctl', 'is-enabled', '--quiet', LEGACY_SERVICE], check=False).returncode == 0
    legacy.update(unit=str(LEGACY_UNIT), env=str(LEGACY_ENV), proxies=[str(conf) for conf in proxies], renamed=renamed, enabled=enabled,
                  unit_mode=stat.S_IMODE(info.st_mode), unit_uid=info.st_uid, unit_gid=info.st_gid,
                  env_mode=stat.S_IMODE(env_info.st_mode), env_uid=env_info.st_uid, env_gid=env_info.st_gid)
    return legacy, old, public_url


def legacy_backups(transaction, legacy):
    # Copies of the unit, the environment and every Apache file, mode 0600 inside the
    # private transaction directory. The originals stay in place until the transaction
    # replaces or renames them, and legacy.json holds all a later return needs.
    legacy = dict(legacy)
    unit_backup = transaction.directory / ('legacy-' + Path(legacy['unit']).name)
    env_backup = transaction.directory / ('legacy-' + Path(legacy['env']).name)
    conf_backups = [transaction.directory / ('legacy-httpd-' + Path(source).name) for source in legacy['proxies']]
    for source, target in [(legacy['unit'], unit_backup), (legacy['env'], env_backup)] + list(zip(legacy['proxies'], conf_backups)):
        atomic(target, Path(source).read_bytes())
    legacy.update(unit_backup=str(unit_backup), env_backup=str(env_backup), conf_backups=[str(target) for target in conf_backups])
    atomic(transaction.directory / 'legacy.json', json.dumps(legacy, indent=2) + '\n')
    return legacy


def legacy_database_sql(values, hosts):
    """The asterisk write grant for an existing Desk database account, one per host row.

    Only the grant of a current install the account may lack: never CREATE USER, never a
    password, never a statement that names the Desk schema or creates a database. A plain
    GRANT cannot create the account either.
    """
    user = values['DB_USER']
    if not isinstance(user, str) or not re.fullmatch(r'[A-Za-z0-9_]{1,32}', user):
        raise ValueError('Legacy database account name needs unsupported SQL quoting')
    lines = ['GRANT SELECT, INSERT, UPDATE, DELETE ON `asterisk`.* TO \'{}\'@{};'.format(user, sql_literal(host)) for host in hosts if host]
    if not lines:
        raise ValueError('Legacy adoption needs an existing host of the Desk database account')
    return '\n'.join(lines) + '\n'


def legacy_env_values(old, public_url, vad_environment):
    """The environment of the adopted Desk, built from the 1.1.0-era environment file.

    Keeps the legacy database credentials and AMI endpoint, the secrets and the encryption
    key decision, and sets the keys of a current install. The AMI account is the installer's
    standard one, which the adoption creates with a new secret: the legacy account lacks the
    classes the browser sidecar needs. render_env validates every value before anything is written.
    """
    values = {key: value for key, value in old.items()
              if (key.startswith(('DB_', 'AMI_', 'SETTINGS_ENCRYPTION_KEY')) and key not in ('AMI_USERNAME', 'AMI_SECRET')) or key in LEGACY_KEEP}
    values['CORS_ALLOWED_ORIGINS'] = public_url.split('/MytellDesk/')[0]
    defaults = dict(DB_HOST='127.0.0.1', DB_PORT='3306', DB_NAME='asterisk', DB_CDR='asteriskcdrdb', AMI_HOST='127.0.0.1', AMI_PORT='5038',
                    AMI_CONTEXT='ext-local', PORT='8765', OPDESK_BIND_HOST='127.0.0.1', ASTERISK_RECORDING_ROOT_DIR='/var/spool/asterisk/monitor')
    for key, value in defaults.items():
        if not values.get(key): values[key] = value
    for key in ('JWT_SECRET', 'OPDESK_BRIDGE_PW'):
        if not values.get(key): values[key] = random_secret()
    values.update(AMI_USERNAME=AMI_ACCOUNT, AMI_SECRET=random_secret())
    if not values.get('SETTINGS_ENCRYPTION_KEY') and not values.get('SETTINGS_ENCRYPTION_KEY_FILE'):
        # The default key file of the 1.1.0-era backend keeps the stored secrets readable.
        legacy_key = '/opt/OpDesk/secrets/settings_encryption.key'
        values['SETTINGS_ENCRYPTION_KEY_FILE'] = legacy_key if Path(legacy_key).is_file() else str(DATA / 'secrets/settings.key')
    values.update(OPDESK_BASE_PATH='/MytellDesk/', OPDESK_DOMAIN=public_url.split('/')[2], MYTELDESK_DIRECT_PBX='1', OS='Linux', PBX='Issabel',
                  OPDESK_ADMIN_INIT_HASH_FILE=str(DATA / 'bootstrap-admin.hash'))
    values.update(vad_environment)
    render_env(values)
    return values


def adopted_env_values(public_url, vad_environment):
    """The environment of an adopted Desk that is installed again after its uninstall, from the 1.1.0-era file again.

    The adoption wrote /etc/myteldesk/myteldesk.env through its transaction, so the uninstall took it with the
    rest; /etc/mytellpbx/opdesk.env stayed. The database the uninstall retained is the 1.1.0-era account's,
    reached through that file, so the environment is built from it as the adoption built it.
    """
    if not LEGACY_ENV.is_file():
        raise RuntimeError('The uninstalled Desk kept the database account of the 1.1.0-era Desk, and its environment file went with the uninstall; restore /etc/mytellpbx/opdesk.env before installing again')
    return legacy_env_values(check_legacy_account(), public_url, vad_environment)


def restore_legacy(legacy):
    """Put the 1.1.0-era files back and start the previous unit again."""
    for source, target in legacy['renamed'].items():
        if os.path.isfile(target): os.replace(target, source)
        if not os.path.exists(source):
            raise RuntimeError('The 1.1.0-era Apache configuration ' + source + ' could not be restored; copy it from ' + str(Path(legacy['unit_backup']).parent))
    if not LEGACY_ENV.is_file() or LEGACY_ENV.read_bytes() != Path(legacy['env_backup']).read_bytes():
        atomic(LEGACY_ENV, Path(legacy['env_backup']).read_bytes(), legacy['env_mode'], legacy['env_uid'], legacy['env_gid'])
    atomic(LEGACY_UNIT, Path(legacy['unit_backup']).read_bytes(), legacy['unit_mode'], legacy['unit_uid'], legacy['unit_gid'])
    run(['systemctl', 'daemon-reload'], check=False)
    run(['httpd', '-t'])
    run(['systemctl', 'reload', 'httpd'])
    if legacy['enabled']:
        run(['systemctl', 'enable', LEGACY_SERVICE], check=False)
    # A unit that was never stopped keeps running untouched; a stopped one is started.
    if run(['systemctl', 'is-active', '--quiet', LEGACY_SERVICE], check=False).returncode != 0:
        run(['systemctl', 'start', LEGACY_SERVICE])
    wait_health()


def return_to_legacy(legacy, entries, recording, previous_current, websocket_taken=False):
    # The automatic return of a failed adoption: the installer's own files go, the
    # 1.1.0-era unit, environment and Apache configuration come back and the previous unit
    # serves again. Mirrors the rollback of a failed install.
    run(['systemctl', 'stop', 'myteldesk'], check=False)
    run(['systemctl', 'disable', 'myteldesk'], check=False)
    # The Desk is stopped. A 1.1.0-era Desk knows no browser sidecar endpoints: they go before it
    # serves again, and a failure of that never stops the return.
    if not release_has_sidecars(legacy.get('version')): remove_browser_sidecars()
    recording.before_restore()
    restore_entries(entries)
    # The manager is reloaded only when the adoption wrote its AMI account: the account
    # then disappears from Asterisk together with its file.
    if any(entry['path'] == str(AMI) for entry in entries):
        run(['asterisk', '-rx', 'manager reload'], check=False)
    # The SIP WebSocket is what it was before the adoption, the file first.
    undo_pjsip_websocket(entries, websocket_taken)
    recording.after_restore()
    apply_native_when_quiet(recording.release, run)
    restore_current(previous_current)
    restore_legacy(legacy)


def adopt_legacy(bundle, manifest, platform, fetch, offline, public_url=None):
    """Upgrade a 1.1.0-era Desk in place: `install --adopt-legacy` (INST-03).

    Nothing the running Desk depends on changes before the evidence is complete, the
    backups exist, the release and its runtime are in place and the existing database
    account has, and has proven, the write grant on `asterisk`. The account keeps its name,
    password and schema. A failure after the first change returns to the previous unit.
    """
    import pwd, grp
    account = pwd.getpwnam('asterisk'); group = grp.getgrnam('asterisk')
    progress(1, 'Verifying the 1.1.0-era Desk and PBX prerequisites', total=7)
    legacy, old, public_url = legacy_evidence(public_url)
    password = root_database_password()
    user, database = old['DB_USER'], old['DB_OpDesk']
    hosts = desk_account_hosts(user, password)
    if not hosts:
        raise RuntimeError('The Desk database account {} named by the legacy environment does not exist; nothing changed'.format(user))
    for directory, mode in ((ROOT, 0o755), (CONFIG, 0o700), (DATA, 0o750)):
        if directory != DATA: root_owned(directory)
        directory.mkdir(parents=True, exist_ok=True); directory.chmod(mode)
    os.chown(str(DATA), account.pw_uid, group.gr_gid)
    progress(2, 'Backing up the previous unit, environment, Apache configuration and Desk database', total=7)
    transaction = Transaction()
    legacy = legacy_backups(transaction, legacy)
    backup_database(password, transaction.directory, database)
    # From here to the grants only files below /opt/myteldesk, /etc/myteldesk/backups and
    # /var/lib/myteldesk are added: nothing the running unit reads has changed.
    progress(3, 'Installing the release, private Node runtime and CPU voice analysis', total=7)
    node = ensure_runtime(bundle, fetch=fetch) if offline else ensure_runtime(bundle)
    release = install_release(bundle, manifest)
    vad_environment = ensure_vad(release, ROOT / 'runtime/vad', run, fetch, service_user='asterisk', offline=offline)
    if set(vad_environment) != {'VAD_PYTHON', 'VAD_MODEL_PATH', 'VAD_MODEL_SHA256'}:
        raise RuntimeError('VAD provisioner returned incomplete environment configuration')
    recording = prepare_recording_module(release, run, None)
    values = legacy_env_values(old, public_url, vad_environment)
    if values['SETTINGS_ENCRYPTION_KEY_FILE'] == str(DATA / 'secrets/settings.key'): ensure_settings_key(account, group)
    progress(4, 'Granting the existing Desk database account write access to PBX settings', total=7)
    mysql(legacy_database_sql(values, hosts), password)
    # INST-02 gate: proven with the account's own login before the transaction starts, so
    # a failure here leaves only backups, the new release and the grants on the host.
    check_db_grants(values)
    previous_current = os.readlink(str(ROOT / 'current')) if (ROOT / 'current').is_symlink() else None
    # The crash-recovery record, before the first change. install() runs recover_pending() before
    # anything else when it finds a pending journal, so the next run, with or without the flag,
    # repairs the host.
    pending = dict(owner='MytelDesk', schema=1, status='preparing', public_url=public_url, platform=platform,
                   pending_journal=str(transaction.directory / 'journal.json'), pending_current=previous_current,
                   pending_recording=recording.intent, pending_legacy=legacy)
    save_state(pending)
    websocket_taken, ran_before, restart_asked = False, False, False
    try:
        def recording_started():
            # The record must say that writes began before the first one does, or a crash right
            # after it would read as an untouched preflight over written files.
            pending['pending_recording'] = recording.intent
            save_state(pending)
        recording.activate(transaction, recording_started)
        transaction.write(ENV, render_env(values), 0o640, 0, group.gr_gid)
        progress(5, 'Writing the Desk environment, unit and Apache proxy', total=7)
        transaction.write(Path('/usr/local/sbin/myteldesk'), command_wrapper(), 0o755)
        transaction.write(UNIT, service_unit(node, release))
        run(['systemctl', 'disable', '--now', LEGACY_SERVICE]); LEGACY_UNIT.unlink()
        for source, target in legacy['renamed'].items(): os.rename(source, target)
        transaction.write(PROXY, render_apache() + render_legacy_apache())
        run(['httpd', '-t']); run(['systemctl', 'daemon-reload'])
        # The installer's standard AMI account, written once the previous unit no longer
        # runs. Its include comes from manager.conf itself, so the file of the legacy
        # account stays as it is; the legacy account keeps serving the legacy unit.
        configure_ami(transaction, values, account, group, parent=Path('/etc/asterisk/manager.conf'))
        # An adopted Desk has the browser phone too: its host may keep the SIP WebSocket with chan_sip.
        websocket_taken, ran_before = ensure_pjsip_websocket(transaction, password)
        progress(6, 'Starting MytelDesk and checking database/AMI readiness', total=7)
        run(['systemctl', 'enable', 'myteldesk']); run(['systemctl', 'restart', 'myteldesk']); wait_health()
        verify_app(password, release, database)
        doctor_vad(release, values, run, service_user='asterisk'); apply_native_when_quiet(release, run); recording.doctor()
        progress(7, 'Activating Apache configuration', total=7)
        run(['systemctl', 'reload', 'httpd']); wait_proxy_after_reload(public_url); activate_current(release)
        state = dict(owner='MytelDesk', schema=1, status='ready', version=manifest['version'], tree=manifest['source_tree'], release=str(release), node=str(node),
                     public_url=public_url, platform=platform, last_journal=str(transaction.directory / 'journal.json'), recording_module=recording.record,
                     owned_hashes={entry['path']: entry['after'] for entry in transaction.entries},
                     adopted_from={'unit': legacy['unit'], 'env': legacy['env'], 'release': legacy['release']},
                     previous={'legacy': legacy, 'release': legacy['release'], 'node': legacy['node'], 'version': legacy['version']})
        # The Desk owns the WebSocket switch for as long as its block is in chan_sip's custom file, as after install().
        if websocket_disabled_block(sip_general_custom_text()) is None: state['sip_websocket'] = 'pjsip'
        restart_asked = note_loaded_transport(websocket_taken, ran_before, state)
        note_created_custom_file(transaction, state)
        state['uninstall_journal'] = state['last_journal']; save_state(state)
    except BaseException as error:
        if recording.started:
            try:
                return_to_legacy(legacy, transaction.entries, recording, previous_current, websocket_taken)
            except Exception as restore_error:
                # The record stays: the next run recovers the host from it.
                raise RuntimeError('Legacy adoption failed ({}); the automatic return to the previous unit failed too ({}); restore it from {}'.format(error, restore_error, transaction.directory))
        # The host is as it was before this attempt: nothing is left to recover.
        STATE.unlink()
        raise
    emit('Legacy Desk adopted. URL: ' + public_url)
    emit('Previous release kept: ' + legacy['release'] + '; myteldesk rollback returns to the previous unit. Backups: ' + str(transaction.directory))
    emit('Database account {} keeps its name, password and schema and may now write PBX settings; the previous AMI account is untouched.'.format(user))
    print_closing_lines(restart_asked)


# `adopt` selects `install --adopt-legacy`; the parameter cannot carry the flag's own
# name, because it would shadow the adopt_legacy() function it dispatches to.
def install(bundle, public_url=None, offline_media=None, offline_manifest_sha256=None, adopt=False):
    if bool(offline_media) != bool(offline_manifest_sha256):
        raise ValueError('Offline media root and manifest checksum are required together')
    fetch = offline_fetcher(offline_media, offline_manifest_sha256) if offline_media else fetch_verified
    progress(1, 'Verifying MytelDesk release and PBX prerequisites')
    manifest = verify_bundle(bundle)
    platform = detect_platform(Path('/etc/os-release').read_text(), run(['asterisk', '-V']).stdout, os.uname().machine)
    if not Path('/etc/issabel.conf').exists() or not Path('/etc/asterisk').is_dir():
        raise RuntimeError('This installer requires an existing supported PBX')
    import pwd, grp
    account = pwd.getpwnam('asterisk'); group = grp.getgrnam('asterisk')
    for name in ('httpd', 'mariadb', 'asterisk'):
        run(['systemctl', 'is-active', '--quiet', name])
    run(['httpd', '-t'])
    modules = run(['httpd', '-M']).stdout
    for name in ('proxy_module', 'proxy_http_module', 'proxy_wstunnel_module'):
        if name not in modules: raise RuntimeError('Apache module missing: ' + name)
    ami_settings = run(['asterisk', '-rx', 'manager show settings']).stdout
    if not ami_enabled(ami_settings):
        raise RuntimeError('Enable local Asterisk AMI in the PBX first; its global listener is not changed automatically')
    state = read_state()
    if state and state.get('pending_journal'):
        state = recover_pending(state)
    if state and state.get('status') == 'ready':
        check_managed_files(state)
    if adopt:
        # An installation already owned by the installer is refused by legacy_evidence().
        return adopt_legacy(bundle, manifest, platform, fetch, bool(offline_media), public_url)
    # A Desk that was uninstalled keeps its database with its users, its secrets and its data (uninstall() says so,
    # and the README says to run the install command to install again). That install is a first one on top of what
    # was retained: nothing of the removed release is recovered, and no previous release is kept for a rollback. What
    # the install cannot make again is carried over: the public URL (the settings of the database keep it), the
    # account of an adopted Desk, and the Asterisk the WebSocket transport last ran in.
    again = bool(state and state.get('status') == 'removed')
    if again:
        state = dict(owner='MytelDesk', schema=1, status='preparing', public_url=state.get('public_url'), platform=platform, retained_database=True,
                     **{key: state[key] for key in ('adopted_from', 'sip_websocket_loaded_in') if key in state})
    if not state:
        for path in (Path('/opt/opdesk'), Path('/opt/OpDesk'), ROOT, CONFIG, DATA, UNIT, PROXY, AMI, ENV, Path('/usr/local/sbin/myteldesk')):
            if path.exists(): raise RuntimeError('Existing Desk installation/configuration detected; no settings changed. See migration documentation or run install --adopt-legacy for a 1.1.0-era Desk installation.')
    if not state or again:
        # What a first install and an install after an uninstall share: the Desk's port and URL must be free.
        with socket.socket() as probe:
            if probe.connect_ex(('127.0.0.1', 8765)) == 0: raise RuntimeError('Backend port 8765 is already occupied')
        for conf in Path('/etc/httpd/conf.d').glob('*.conf'):
            if '/MytellDesk' in conf.read_text(errors='replace'): raise RuntimeError('Product URL already owned by another Apache configuration')
    password = root_database_password()
    # The database and the account of a retained Desk are the installer's own: they are no collision.
    if not state or (state.get('status') == 'preparing' and not state.get('retained_database')):
        collisions = mysql("SELECT User FROM mysql.user WHERE User='myteldesk'; SHOW DATABASES LIKE 'myteldesk';", password)
        if collisions: raise RuntimeError('Database/account myteldesk already exists without installer ownership; refusing to reset it')
    for directory, mode in ((ROOT, 0o755), (CONFIG, 0o700), (DATA, 0o750)):
        if directory != DATA: root_owned(directory)
        directory.mkdir(parents=True, exist_ok=True); directory.chmod(mode)
    os.chown(str(DATA), account.pw_uid, group.gr_gid)
    public_url = validate_public_url(public_url) if public_url else (state.get('public_url') if state else default_url())
    if state and public_url != state.get('public_url'):
        raise RuntimeError('Changing the public URL requires an explicit configuration migration; existing CORS/SIP settings were preserved')
    if state and state.get('status') not in ('preparing', 'prepared', 'ready'):
        raise RuntimeError('Installation state requires manual recovery; retained identities will not be reset')
    if not state:
        # Establish ownership before any network-dependent runtime download. A
        # failed first attempt can then resume without deleting trusted files.
        state = dict(owner='MytelDesk', schema=1, status='preparing', public_url=public_url, platform=platform)
        save_state(state)
    progress(2, 'Installing checksum-pinned private Node runtime')
    node = ensure_runtime(bundle, fetch=fetch) if offline_media else ensure_runtime(bundle)
    release = install_release(bundle, manifest)
    progress(3, 'Provisioning and verifying automatic CPU voice analysis')
    if offline_media:
        vad_environment = ensure_vad(release, ROOT / 'runtime/vad', run, fetch, service_user='asterisk', offline=True)
    else:
        vad_environment = ensure_vad(release, ROOT / 'runtime/vad', run, fetch_verified, service_user='asterisk')
    if set(vad_environment) != {'VAD_PYTHON', 'VAD_MODEL_PATH', 'VAD_MODEL_SHA256'}:
        raise RuntimeError('VAD provisioner returned incomplete environment configuration')
    recording = prepare_recording_module(release, run, state.get('recording_module'))
    if state and state.get('version') == manifest['version'] and state.get('tree') == manifest['source_tree'] and state.get('status') == 'ready':
        existing_values = read_key_values(ENV)
        if all(existing_values.get(key) == value for key, value in vad_environment.items()):
            check_db_grants(existing_values)
            doctor_vad(release, existing_values, run, service_user='asterisk')
            recording.doctor()
            wait_health(20); verify_app(password, release, existing_values.get('DB_OpDesk', 'myteldesk')); verify_proxy(public_url)
            # The same release can still have to make PJSIP the server of the SIP WebSocket (the doctor says so);
            # it is done before the host is called healthy.
            ensure_pjsip_websocket_standalone(state, password)
            print('Already installed and healthy. URL: ' + public_url)
            return
    progress(4, 'Preparing dedicated secrets and database grants')
    admin_password = None
    if state.get('status') != 'preparing':
        values = read_key_values(ENV)
    elif state.get('retained_database'):
        # The database of the uninstalled Desk is still there, with its administrator and operators. Its secrets
        # are read from the environment file when that is still there too, and only what is missing is generated.
        # No initial administrator is written: the backend creates one, from that hash, into an empty users table only.
        if ENV.exists():
            values = new_env_values(public_url)
            values.update(read_key_values(ENV))
        elif state.get('adopted_from'):
            values = adopted_env_values(public_url, vad_environment)
        else:
            values = new_env_values(public_url)
        values.update(vad_environment)
        atomic(ENV, render_env(values), 0o640, 0, group.gr_gid)
        ensure_settings_key(account, group)
        state['status'] = 'prepared'
        save_state(state)
    else:
        admin_password = random_secret()
        initial_admin = CONFIG / 'initial-admin.txt'
        if initial_admin.exists():
            password_line = next((line for line in initial_admin.read_text().splitlines() if line.startswith('Password: ')), None)
            if not password_line:
                raise RuntimeError('Initial administrator record is incomplete; restore its private backup')
            admin_password = password_line.split(': ', 1)[1]
        values = read_key_values(ENV) if ENV.exists() else new_env_values(public_url)
        values.update(vad_environment)
        atomic(ENV, render_env(values), 0o640, 0, group.gr_gid)
        # EnvironmentFile is read by systemd, directory remains root-private.
        hash_script = "const fs=require('fs'),b=require('bcryptjs');process.stdout.write(b.hashSync(fs.readFileSync(0,'utf8'),12));"
        admin_hash = run([str(node), '-e', hash_script], admin_password, env=dict(os.environ, NODE_PATH=str(release / 'backend/node_modules'))).stdout
        atomic(DATA / 'bootstrap-admin.hash', admin_hash + '\n', 0o600, account.pw_uid, group.gr_gid)
        ensure_settings_key(account, group)
        atomic(initial_admin, 'URL: ' + public_url + '\nUsername: admin\nPassword: ' + admin_password + '\n')
        state['status'] = 'prepared'
        save_state(state)
    # An adopted installation keeps the account and schema it was installed with: the
    # grants go to the host rows of that account, and no myteldesk account or database is
    # ever created here.
    adopted = bool(state.get('adopted_from'))
    if adopted:
        mysql(legacy_database_sql(values, desk_account_hosts(values['DB_USER'], password)), password)
    else:
        mysql(database_sql(values['DB_PASSWORD'], bool(state.get('retained_database'))), password)
    # INST-02 gate: the grants were just applied and no transaction has started,
    # so a failure here changes no service and needs no rollback.
    check_db_grants(values)
    transaction = Transaction()
    previous = dict(state)
    # An install after an uninstall starts a new release on the retained database: like an upgrade, it backs that up first.
    if previous.get('status') == 'ready' or previous.get('retained_database'):
        backup_database(password, transaction.directory, values.get('DB_OpDesk', 'myteldesk'))
    was_active = run(['systemctl', 'is-active', '--quiet', 'myteldesk'], check=False).returncode == 0
    previous_current = os.readlink(str(ROOT / 'current')) if (ROOT / 'current').is_symlink() else None
    atomic(transaction.directory / 'previous-state.json', json.dumps(previous))
    state.update(pending_journal=str(transaction.directory / 'journal.json'), pending_current=previous_current,
                 pending_recording=recording.intent)
    save_state(state)
    websocket_taken, ran_before, restart_asked = False, False, False
    try:
        def recording_started():
            state['pending_recording'] = recording.intent
            save_state(state)
        recording.activate(transaction, recording_started)
        values.update(vad_environment)
        if read_key_values(ENV) != values:
            transaction.write(ENV, render_env(values), 0o640, 0, group.gr_gid)
        progress(5, 'Adding isolated loopback-only AMI account')
        # An adopted installation includes the account from manager.conf itself, as adopt_legacy() did.
        configure_ami(transaction, values, account, group, parent=Path('/etc/asterisk/manager.conf') if adopted else None)
        progress(6, 'Making PJSIP the server of the SIP WebSocket')
        websocket_taken, ran_before = ensure_pjsip_websocket(transaction, password)
        progress(7, 'Configuring unprivileged service and scoped Apache proxy')
        transaction.write(UNIT, service_unit(node, release))
        # An adopted host keeps serving the routes of its 1.1.0-era Apache file.
        transaction.write(PROXY, render_apache() + (render_legacy_apache() if adopted else ''))
        transaction.write(Path('/usr/local/sbin/myteldesk'), command_wrapper(), 0o755)
        run(['httpd', '-t'])
        # SELinux state and firewall policy stay owned by the PBX administrator.
        # Default Issabel policy permits proxying; enforcing hosts must authorize it.
        run(['systemctl', 'daemon-reload'])
        progress(8, 'Starting MytelDesk and checking database/AMI readiness')
        run(['systemctl', 'enable', 'myteldesk'])
        run(['systemctl', 'restart', 'myteldesk'])
        # A cold first boot can spend several minutes loading Node modules and
        # creating the application schema on slow storage. Existing ready
        # deployments keep their normal activation/rollback time budget.
        if previous.get('status') == 'ready': wait_health()
        else: wait_health(timeout=900)
        verify_app(password, release, values.get('DB_OpDesk', 'myteldesk'))
        doctor_vad(release, values, run, service_user='asterisk')
        apply_native_when_quiet(release, run)
        recording.doctor()
        progress(9, 'Activating Apache configuration')
        run(['systemctl', 'reload', 'httpd'])
        wait_proxy_after_reload(public_url)
        activate_current(release)
        if previous.get('status') == 'ready':
            state['previous'] = {k: previous[k] for k in ('version', 'tree', 'release', 'node', 'recording_module') if k in previous}
        state.update(status='ready', version=manifest['version'], tree=manifest['source_tree'], release=str(release), node=str(node), public_url=public_url,
                     last_journal=str(transaction.directory / 'journal.json'), recording_module=recording.record)
        # The Desk owns the WebSocket switch for as long as its block is in chan_sip's custom file: read, not guessed.
        if websocket_disabled_block(sip_general_custom_text()) is None:
            state['sip_websocket'] = 'pjsip'
        else:
            state.pop('sip_websocket', None)
        if not state.get('uninstall_journal'):
            state['uninstall_journal'] = state['last_journal']
        state['owned_hashes'] = {entry['path']: entry['after'] for entry in transaction.entries}
        state.pop('pending_journal', None); state.pop('pending_current', None); state.pop('pending_recording', None)
        restart_asked = note_loaded_transport(websocket_taken, ran_before, state)
        note_created_custom_file(transaction, state)
        save_state(state)
    except BaseException:
        if not recording.started:
            save_state(previous)
            raise
        run(['systemctl', 'stop', 'myteldesk'], check=False)
        recording.before_restore()
        transaction.rollback()
        recording.after_restore()
        # The SIP WebSocket is what it was before the run, the file first: chan_sip gets it back when this
        # run moved it to PJSIP, or the transport goes when this run only loaded it.
        undo_pjsip_websocket(transaction.entries, websocket_taken)
        apply_native_when_quiet(release, run)
        restore_current(previous_current)
        save_state(previous)
        run(['systemctl', 'daemon-reload'], check=False)
        run(['asterisk', '-rx', 'manager reload'], check=False)
        run(['systemctl', 'reload', 'httpd'], check=False)
        if was_active: run(['systemctl', 'start', 'myteldesk'], check=False)
        else: run(['systemctl', 'disable', 'myteldesk'], check=False)
        raise
    progress(10, 'Installation verified: backend, database, Asterisk AMI and CPU voice analysis')
    print('URL: ' + public_url)
    if admin_password:
        print('Administrator credentials: /etc/myteldesk/initial-admin.txt (root only). Read once and store securely.')
    # Only the run that installed again finds its own state from before it: a later upgrade finds a ready one.
    if previous.get('status') == 'prepared' and previous.get('retained_database'):
        emit('Installed again on the database, the users and the secrets the uninstall retained; the database as it was before is backed up under /etc/myteldesk/backups.')
    print_closing_lines(restart_asked)


def doctor():
    state = read_state()
    if not state or state.get('status') != 'ready': raise RuntimeError('No completed MytelDesk installation found')
    values = read_key_values(ENV)
    database = values.get('DB_OpDesk', 'myteldesk')
    failures = []

    def report(name, function, *args, **kwargs):
        # One line per check. Every check runs; each failure is named again at the end.
        try:
            result = function(*args, **kwargs)
        except Exception as error:
            failures.append(name + ' — ' + str(error))
            emit('FAIL: ' + name + ' — ' + str(error))
            return
        if isinstance(result, str) and result:
            emit('WARN: ' + name + ' — ' + result)
        else:
            emit('OK: ' + name)

    cache = {}

    def root_password():
        # Proves MariaDB root access and keeps the password in the closure. It returns
        # None on purpose: report() prints a returned string, and this one is a secret.
        if 'password' not in cache: cache['password'] = root_database_password()

    def application():
        root_password()
        verify_app(cache['password'], Path(state['release']), database)

    def certificates():
        root_password()
        check_dtls_certificate(cache['password'], database)

    def recording_doctor():
        if not state.get('recording_module'): raise RuntimeError('Native recording generation module ownership is missing; run the reviewed installer upgrade')
        prepare_recording_module(Path(state['release']),run,state['recording_module']).doctor()

    report('service', run, ['systemctl', 'is-active', '--quiet', 'myteldesk'])
    report('health', wait_health, 15)
    report('database', root_password)
    report('schema', application)
    report('httpd', run, ['httpd', '-t'])
    report('proxy', verify_proxy, state['public_url'])
    report('vad', doctor_vad, Path(state['release']), values, run, service_user='asterisk')
    report('recording', recording_doctor)
    report('webrtc_http', check_webrtc_http)
    report('webrtc_transport', check_webrtc_transport)
    report('sip_websocket_server', check_sip_websocket_server)
    report('chan_sip_jitterbuffer', check_chan_sip_jitterbuffer)
    report('sip_ws_upgrade', check_sip_ws_upgrade, state['public_url'])
    report('dtls_certificate', certificates)
    report('pjsip_custom_writable', check_pjsip_custom_writable)
    report('ami_pjsip_reload', check_ami_pjsip_reload, values)
    report('db_grants', check_db_grants, values)
    if failures:
        raise RuntimeError('{} doctor check(s) failed: '.format(len(failures)) + '; '.join(failures))
    emit('OK: service, local health, AMI, application schema, administrator, CPU voice analysis, WebSocket path, SIP WebSocket server, DTLS certificate, PJSIP sidecar access and database grants. ' + state['public_url'])


def release_has_sidecars(version):
    """True for a release that owns the browser sidecar endpoints (1.2.0 and later)."""
    found = re.match(r'^([0-9]+)\.([0-9]+)\.([0-9]+)', str(version or ''))
    # An unknown version answers False: removing sidecars is a no-op where there are none.
    return bool(found) and tuple(int(part) for part in found.groups()) >= (1, 2, 0)


def without_sidecar_block(data):
    """The file without the Desk's sidecar block, and the extensions the block named.

    A block runs from a BEGIN line to the first END line after it. A BEGIN without an END is no
    block and stays, and so does an END without a BEGIN. The BEGIN line through the END line go,
    with the newline after it and one blank line directly in front of the BEGIN line when there is
    one. Everything outside the block is returned byte for byte.
    """
    parts = data.split(b'\n')
    lines = [part + b'\n' for part in parts[:-1]] + ([parts[-1]] if parts[-1] else [])
    kept, extensions, begin = [], [], None
    for line in lines:
        body = line.rstrip(b'\r\n')
        if body == SIDECAR_BEGIN:
            begin = len(kept)
        elif body == SIDECAR_END and begin is not None:
            for item in kept[begin:]:
                heading = SIDECAR_HEADING.match(item.rstrip(b'\r\n'))
                if heading and heading.group(1).decode('ascii') not in extensions:
                    extensions.append(heading.group(1).decode('ascii'))
            del kept[begin:]
            if kept and not kept[-1].rstrip(b'\r\n'): del kept[-1]
            begin = None
            continue
        kept.append(line)
    return b''.join(kept), extensions


def remove_sidecar_block():
    """Take the Desk's block out of /etc/asterisk/pjsip_custom.conf.

    Returns (removed, extensions). Nothing is written when the file has no block. Only the block
    goes: the file is replaced atomically as asterisk:asterisk 0640, the identity the Desk writes
    it with, and stays as it was when that fails.
    """
    # The path is the literal one, so the operator sees it in the message and in the command.
    path = Path('/etc/asterisk/pjsip_custom.conf')
    if path.is_symlink():
        raise RuntimeError('/etc/asterisk/pjsip_custom.conf is a symlink and was not replaced')
    if not path.is_file(): return False, []
    original = path.read_bytes()
    cleaned, extensions = without_sidecar_block(original)
    if cleaned == original: return False, []
    import pwd, grp
    account = pwd.getpwnam('asterisk'); group = grp.getgrnam('asterisk')
    atomic(path, cleaned, 0o640, account.pw_uid, group.gr_gid)
    return True, extensions


def asterisk_cli(command):
    """One Asterisk CLI command as root; raises when Asterisk did not carry it out."""
    result = run(['asterisk', '-rx', command], check=False)
    if result.returncode:
        raise RuntimeError('"asterisk -rx \'{}\'" failed (exit {})'.format(command, result.returncode))
    return result.stdout


def asterisk_db_value(output):
    """The value `asterisk -rx "database get ..."` printed, or None when it printed none."""
    for line in output.splitlines():
        if line.startswith('Value:'): return line[len('Value:'):].strip()
    return None


def device_list_without_sidecar(value, extension):
    """The `&`-separated device list without the Desk's `{extension}w`; None when it has none.

    An empty result answers the extension itself, so the extension's own device is never lost.
    """
    items = [item.strip() for item in value.split('&')]
    items = [item for item in items if item]
    if extension + 'w' not in items: return None
    return '&'.join(item for item in items if item != extension + 'w') or extension


def release_sidecar_keys(extension):
    """The Asterisk database half of the backend's removeSidecar, for one extension."""
    asterisk_cli('database deltree DEVICE ' + extension + 'w')
    wanted = asterisk_db_value(asterisk_cli('database get AMPUSER ' + extension + '/device'))
    restored = device_list_without_sidecar(wanted, extension) if wanted is not None else None
    if restored is None: return
    # The CLI takes the value as one word: a list it would cut short is reported, never rewritten.
    if not re.fullmatch(r'[A-Za-z0-9_.-]+(?:&[A-Za-z0-9_.-]+)*', restored):
        raise RuntimeError('the device list of extension {} in the Asterisk database needs a manual look and was not rewritten'.format(extension))
    asterisk_cli('database put AMPUSER ' + extension + '/device ' + restored)


def cleanup_browser_sidecars():
    """Remove the browser sidecar endpoints the Desk left in the PBX; what became of it.

    The steps of the backend's removeSidecar, run as root: the Desk's block leaves
    /etc/asterisk/pjsip_custom.conf, PJSIP is reloaded only when something was removed, and every
    extension the block named has its Asterisk database keys released. Nothing in Issabel's tables
    is read or written. Returns (removed, extensions, problems): one failed step never stops the
    others, and `problems` names each of them. Run it with the Desk stopped, so that nothing
    writes the block while it is removed.
    """
    try:
        removed, extensions = remove_sidecar_block()
    except Exception as error:
        return False, [], ['the browser sidecar block in /etc/asterisk/pjsip_custom.conf was not removed (' + str(error) + ')']
    problems = []
    if removed:
        try:
            asterisk_cli('pjsip reload')
        except Exception as error:
            problems.append('PJSIP was not reloaded (' + str(error) + ')')
    for extension in extensions:
        try:
            release_sidecar_keys(extension)
        except Exception as error:
            problems.append('the Asterisk database keys of extension ' + extension + 'w were not released (' + str(error) + ')')
    return removed, extensions, problems


def remove_browser_sidecars():
    """cleanup_browser_sidecars() for a path that must go on: each problem is one WARN line."""
    removed, extensions, problems = cleanup_browser_sidecars()
    if removed:
        if extensions:
            emit('Removed the browser sidecar endpoints of ' + ', '.join(extension + 'w' for extension in extensions) + ' from /etc/asterisk/pjsip_custom.conf.')
        else:
            emit('Removed the browser sidecar block from /etc/asterisk/pjsip_custom.conf; it named no extension.')
    for problem in problems:
        emit('WARN: browser sidecar cleanup incomplete: ' + problem + '. Check /etc/asterisk/pjsip_custom.conf and the Asterisk database by hand.')
    return not problems


# ---- The SIP WebSocket: PJSIP serves it, chan_sip gives it up ----

def asterisk_module_status(module):
    """"running", "not-running" or "missing": what Asterisk's module table says about one module."""
    return module_show_status(asterisk_cli('module show like ' + module + '.so'), module)


def sip_general_custom():
    # Built here and not as a module constant, like the paths in configure_ami(): the tests map
    # /etc/asterisk into a tree of their own.
    return Path('/etc/asterisk/sip_general_custom.conf')


def sip_general_custom_text():
    """The content of /etc/asterisk/sip_general_custom.conf, '' when there is no file.

    Decoded with surrogateescape and encoded back the same way, so bytes that are not UTF-8 (an
    operator's comment in another encoding) survive the Desk's block byte for byte.
    """
    path = sip_general_custom()
    return (path.read_bytes() if path.is_file() else b'').decode('utf-8', 'surrogateescape')


def websocket_block_written(entries):
    """True when a transaction journal has an entry for the Desk's chan_sip block file: that run wrote the block."""
    return any(entry['path'] == str(sip_general_custom()) for entry in entries)


def websocket_taken_over(entries):
    """True when a transaction journal holds the block entry of a run that moved the SIP WebSocket from chan_sip to PJSIP."""
    return any(entry['path'] == str(sip_general_custom()) and entry.get('note') == WEBSOCKET_TAKEOVER for entry in entries)


def created_custom_file(entries):
    """True when a transaction journal holds the Desk's block entry for a file that was not there before: that run created chan_sip's custom file."""
    return any(entry['path'] == str(sip_general_custom()) and not entry['before'] for entry in entries)


def note_created_custom_file(transaction, state):
    """Keep in the state that this run created /etc/asterisk/sip_general_custom.conf for its block.

    uninstall() asks the journal of the first install whether the Desk created that file. A later run can
    create it too (a same-release rerun, an upgrade from a release that wrote no block), and that is not
    its journal: the state key says it for every run, so the removal takes the empty file away again.
    """
    if created_custom_file(transaction.entries):
        state['sip_websocket_file_created'] = True


def undo_pjsip_websocket(entries, taken=False):
    """After the files of a failed or undone run were restored, the SIP WebSocket is what it was before that run.

    A run that moved it from chan_sip to PJSIP (its block entry says so) gives it back: the transport is
    unloaded and chan_sip reloads; a command that fails is one WARN line, never an error. A run that only
    loaded the transport (`taken`) unloads it again: chan_sip is not loaded there, so nothing is reloaded.
    A run that only wrote the block for the next Asterisk start changed nothing live: its file is back, and
    that is all.
    """
    if websocket_taken_over(entries):
        warn_websocket_hand_back(restore_chan_sip_websocket())
    elif taken:
        run(['asterisk', '-rx', 'module unload ' + PJSIP_WEBSOCKET_MODULE + '.so'], check=False)


def count_chan_sip_websocket_phones(password):
    """How many chan_sip peers register over a WebSocket: chan_sip's devices in Issabel's sip table and chan_sip's own files.

    Issabel keeps the options of its PJSIP endpoints in the same sip table, so a `transport` row there
    belongs to chan_sip only when the device it names is a chan_sip device (asterisk.devices.tech) or no
    device at all: a trunk row has none.
    """
    rows = mysql("SELECT s.id, s.data FROM asterisk.sip s LEFT JOIN asterisk.devices d ON d.id = s.id WHERE (d.id IS NULL OR d.tech = 'sip') AND s.keyword = 'transport';", password)
    texts = []
    for name in CHAN_SIP_CUSTOM_FILES:
        path = Path('/etc/asterisk') / name
        if path.is_file(): texts.append(path.read_text(errors='replace'))
    return chan_sip_websocket_phone_count(rows, texts)


def write_websocket_block(transaction, content, note=None):
    """Put the Desk's chan_sip block into /etc/asterisk/sip_general_custom.conf through `transaction`.

    chan_sip reads the setting only through an include of that file. Without the include the block would be
    written for nothing, so nothing is written at all and the file is not created. The file keeps its mode
    and owner; one the Desk creates is asterisk:asterisk 0644, the identity of the AMI account file.
    `note` is kept with the journal entry (see WEBSOCKET_TAKEOVER).
    """
    path = sip_general_custom()
    main = Path('/etc/asterisk/sip.conf')
    if not main.is_file() or not has_include(main.read_text(errors='replace'), path.name):
        raise RuntimeError('/etc/asterisk/sip.conf does not include sip_general_custom.conf; chan_sip cannot be told to leave the SIP WebSocket to PJSIP')
    import pwd, grp
    account = pwd.getpwnam('asterisk'); group = grp.getgrnam('asterisk')
    oldinfo = path.stat() if path.exists() else None
    transaction.write(path, content.encode('utf-8', 'surrogateescape'), stat.S_IMODE(oldinfo.st_mode) if oldinfo else 0o644,
                      oldinfo.st_uid if oldinfo else account.pw_uid, oldinfo.st_gid if oldinfo else group.gr_gid, note)


def load_pjsip_websocket(module, attempts=None, pause=None):
    """`module load` of the PJSIP WebSocket transport until it runs: the number of attempts it took.

    `sip reload` does not reload chan_sip: it only sets the flag the monitor thread of chan_sip reads,
    and the console command returns at once. The release of the `sip` sub-protocol is the last step of
    the reload that thread then carries out, so a transport loaded before that step declines without
    a line in the log (measured on the owner's host on 2026-12-03, where the first run of the installer
    stopped here). The load is repeated, with a pause between attempts, until the transport runs;
    Asterisk unloads a transport that declined and loads it afresh at every attempt.
    """
    attempts = WEBSOCKET_LOAD_ATTEMPTS if attempts is None else attempts
    pause = WEBSOCKET_LOAD_PAUSE if pause is None else pause
    for attempt in range(1, attempts + 1):
        asterisk_cli('module load ' + module + '.so')
        if asterisk_module_status(module) == 'running':
            return attempt
        if attempt < attempts: time.sleep(pause)
    raise RuntimeError('PJSIP could not take over the SIP WebSocket; chan_sip still serves it (websocket_enabled)')


def active_channel_count():
    """The number of active channels Asterisk reports, or None when it did not say (a console that does not answer says nothing here)."""
    try:
        found = re.search(r'(\d+)\s+active channel', asterisk_cli(QUIET_LINE_COMMAND))
    except RuntimeError:
        return None
    return int(found.group(1)) if found else None


def wait_for_quiet_line(seconds=None, pause=None):
    """(seconds waited, whether no call is up): waits, at most `seconds`, until Asterisk reports no active channel.

    A count Asterisk does not give counts as no call: the reload that follows reports a console that
    does not answer in its own words.
    """
    seconds = QUIET_LINE_SECONDS if seconds is None else seconds
    pause = QUIET_LINE_PAUSE if pause is None else pause
    waited, count = 0, active_channel_count()
    while count not in (0, None) and waited < seconds:
        time.sleep(pause); waited += pause
        count = active_channel_count()
    return waited, count in (0, None)


def wait_before_chan_sip_reload():
    """Wait for a free line before chan_sip is reloaded, and say what the wait came to.

    The hand-over and the hand-back reload chan_sip the same way: at once when no call is up, after
    the seconds spent waiting for a free line, or with one WARN line once the bound of the wait is past.
    """
    waited, quiet = wait_for_quiet_line()
    if waited and quiet:
        emit('chan_sip was not reloaded under a call: {} seconds were spent waiting for a free line.'.format(waited))
    elif not quiet:
        emit('WARN: calls were still up after {} seconds, so chan_sip is reloaded now: a configuration reload does not end a call, but Asterisk opens its SIP socket afresh.'.format(waited))


def apply_native_when_quiet(release, run):
    """The installer's Issabel apply (recording.apply_native) once no call is up.

    The recording module is a native Issabel module, so the end of every installer run is Issabel's own
    apply: it regenerates the configuration and reloads every module, chan_sip with its SIP socket among
    them, exactly what the Desk's backend no longer does under a call. The same bound as the hand-over
    in ensure_pjsip_websocket(): up to QUIET_LINE_SECONDS of waiting, then the apply with a WARN line,
    because the recording hooks are verified right after it (ModulePlan.doctor) and the run cannot end
    with the configuration unapplied.
    """
    waited, quiet = wait_for_quiet_line()
    if waited and quiet:
        emit('The PBX configuration was not applied under a call: {} seconds were spent waiting for a free line.'.format(waited))
    elif not quiet:
        emit('WARN: calls were still up after {} seconds, so the PBX configuration is applied now: Issabel\'s apply reloads every '
             'module, a configuration reload that ends no call, but chan_sip opens its SIP socket afresh.'.format(waited))
    apply_native_recording(release, run)


def ensure_pjsip_websocket(transaction, password):
    """Make PJSIP the server of the `sip` WebSocket the browser phone registers over (step 6 of install()).

    The browser phone's endpoint is a PJSIP one; when chan_sip serves the WebSocket instead, every REGISTER
    is answered 403 although the password is right. Returns True when this run changed the host live (the
    transport was loaded, or chan_sip was reloaded to hand the WebSocket over) and False when the WebSocket
    was PJSIP's before the run as it is after, whether or not the block was written for the next start.

    - chan_sip is not running: nothing competes for the WebSocket. The transport is only loaded when it
      does not run; with chan_sip gone the block would change nothing, so none is written.
    - chan_sip is running and the transport is not: chan_sip owns the WebSocket. chan_sip phones that
      register over it would lose their transport, so such a host is left as it is, with a warning.
      Otherwise the Desk's block (websocket_enabled=no) goes into /etc/asterisk/sip_general_custom.conf
      through `transaction`, `sip reload` makes chan_sip release the WebSocket (a configuration reload:
      its phones stay registered) and the transport is loaded, again if the reload has not run yet.
    - chan_sip is running and the transport is: PJSIP owns the WebSocket now, but whichever module is
      loaded first after the next Asterisk start owns it then. With no chan_sip phone on a WebSocket the
      block goes in the same way, so that start keeps it with PJSIP; nothing is reloaded, nothing is
      loaded, and the block only decides the next start.
    With the block in the file chan_sip never asks for the WebSocket again at start, so the state survives
    an Asterisk restart.

    Returns (the host was changed live, the transport had run in this Asterisk before). The first is True
    when the transport was loaded, or chan_sip was reloaded to hand the WebSocket over, and False when the
    WebSocket was PJSIP's before the run as it is after, whether or not the block was written for the next
    start. The second is websocket_ran_before(): a run that loaded the transport asks Asterisk to restart
    then (request_asterisk_restart()).
    """
    module = PJSIP_WEBSOCKET_MODULE
    status_before = asterisk_module_status(module)
    running = status_before == 'running'
    if asterisk_module_status(CHAN_SIP_MODULE) != 'running':
        if running:
            return False, False
        ran_before = websocket_ran_before(status_before, False)
        asterisk_cli('module load ' + module + '.so')
        if asterisk_module_status(module) != 'running':
            raise RuntimeError('res_pjsip_transport_websocket could not be loaded; the browser phone cannot register')
        emit('Loaded the PJSIP WebSocket transport')
        return True, ran_before
    # chan_sip is loaded. None means the block is already in the file.
    content = websocket_disabled_block(sip_general_custom_text())
    if running and content is None:
        return False, False
    phones = count_chan_sip_websocket_phones(password)
    if phones:
        if running:
            emit('WARN: chan_sip WebSocket phones exist ({}); websocket_enabled=no was not written, so the next Asterisk restart may give the SIP WebSocket back to chan_sip. PJSIP serves it now.'.format(phones))
        else:
            emit('WARN: chan_sip WebSocket phones exist ({}); the SIP WebSocket was left with chan_sip and the browser phone cannot register until they are moved to PJSIP'.format(phones))
        return False, False
    if content is not None:
        write_websocket_block(transaction, content, None if running else WEBSOCKET_TAKEOVER)
    if running:
        # Issabel's apply at the end of the run reloads the configuration; this says that none of it was for the WebSocket.
        emit('PJSIP already serves the SIP WebSocket; websocket_enabled=no was added to /etc/asterisk/sip_general_custom.conf, so the next Asterisk restart keeps it with PJSIP. Nothing was loaded or reloaded for the WebSocket.')
        return False, False
    # The order matters: chan_sip releases the `sip` sub-protocol first, then the transport takes it.
    wait_before_chan_sip_reload()
    asterisk_cli('sip reload')
    attempts = load_pjsip_websocket(module)
    emit('PJSIP now serves the SIP WebSocket (chan_sip had it; websocket_enabled=no {} /etc/asterisk/sip_general_custom.conf)'.format('added to' if content is not None else 'was already in'))
    # Said where it happened: the closing line of install() promises that Asterisk was not restarted, and
    # this reload is not a restart.
    emit('chan_sip was reloaded to hand the WebSocket to PJSIP: a configuration reload, not a restart; its phones stayed registered.')
    if attempts > 1:
        emit('chan_sip released the WebSocket only after its reload had run: the transport was loaded {} times and runs now.'.format(attempts))
    return True, websocket_ran_before(status_before, True)


# ---- Why a run that loads the WebSocket transport can need an Asterisk restart ----

ASTERISK_RESTART_COMMAND = 'core restart when convenient'
ASTERISK_CANCEL_COMMAND = 'core cancel shutdown'
RESTART_WHY = ('Asterisk will restart by itself as soon as no call is up. The PJSIP WebSocket transport had run in this '
               'Asterisk before this run loaded it, and until Asterisk has restarted no request reaches a browser phone: '
               'a call to a browser fails, while browsers register and call out now.')
RESTART_HOW = ('The transport registers its WebSocket type at every load and PJSIP answers the name with the first one '
               'registered. myteldesk doctor reports the state until the restart has happened. To stop it: '
               'asterisk -rx "core cancel shutdown".')
NO_TEST_CALL = 'No test call was performed. Use myteldesk doctor for diagnostics.'


def asterisk_start_epoch():
    """When the running Asterisk was started, in seconds since the epoch, from `core show uptime`; None when it did not say."""
    try:
        uptime = asterisk_cli('core show uptime')
    except RuntimeError:
        return None
    found = re.search(r'System uptime:\s*([^\n]*)', uptime)
    if not found:
        return None
    # Asterisk counts a year as 365 days and prints one from then on.
    units = {'year': 365 * 24 * 3600, 'week': 7 * 24 * 3600, 'day': 24 * 3600, 'hour': 3600, 'minute': 60, 'second': 1}
    seconds = sum(int(amount) * units[unit] for amount, unit in re.findall(r'(\d+)\s+(year|week|day|hour|minute|second)', found.group(1)))
    return int(time.time()) - seconds


def websocket_ran_before(status_before, chan_sip_running):
    """Whether the PJSIP WebSocket transport had run in the running Asterisk before this run loaded it.

    res_pjsip_transport_websocket registers its `ws` transport type every time it is loaded and never takes it
    back; PJSIP answers a transport name with the first type registered under it. A transport loaded a second
    time into one Asterisk therefore cannot send to a browser: on the owner's host (2026-12-03) every NOTIFY to a
    browser endpoint and every call to a browser failed with PJSIP_EUNSUPTRANSPORT while the browsers registered
    and called out, until Asterisk was restarted. `status_before` is what the module table said before the load:
    'not-running' means Asterisk had loaded the module at its start and it declined (chan_sip had the
    sub-protocol then), so it ran. 'missing' means it is not in the table: never loaded in this Asterisk, or
    unloaded since, which this Desk did when it handed the WebSocket back; the Asterisk the Desk last loaded
    the transport into is kept in the state (sip_websocket_loaded_in, its start time) for that case.
    `chan_sip_running`: Issabel loads the module at every Asterisk start, and with chan_sip loaded it declined
    there, because chan_sip had the sub-protocol. So with chan_sip loaded every load of this run is a second one,
    whatever the table says. (On the owner's test fleet the uninstall of an earlier build left the transport out
    of the table and no record in the state; the next install loaded it without asking for the restart, no call
    reached a browser, and nothing warned.)
    """
    if status_before != 'missing' or chan_sip_running:
        return True
    loaded_in = (read_state() or {}).get('sip_websocket_loaded_in')
    started = asterisk_start_epoch()
    return loaded_in is not None and started is not None and abs(loaded_in - started) < 5


def note_loaded_transport(taken, ran_before, state):
    """Keep in the state what a run that loaded the WebSocket transport has to remember; True when Asterisk is to be asked to restart.

    A run that loaded nothing leaves the state alone: a restart an earlier run asked Asterisk for is
    still wanted until Asterisk has restarted, and the doctor finds it in the state.
    """
    if not taken:
        return False
    state.pop('sip_websocket_restart', None)
    state['sip_websocket_loaded_in'] = asterisk_start_epoch()
    # This installation moved the WebSocket to PJSIP or loaded the transport itself: its removal gives the WebSocket
    # back to chan_sip. A run that only wrote the block changed nothing live, and a later removal touches nothing live.
    state['sip_websocket_taken_over'] = True
    if ran_before:
        # The moment of the request, for the doctor: it warns until Asterisk has started again after it.
        state['sip_websocket_restart'] = time.time()
    return ran_before


def request_asterisk_restart():
    """`core restart when convenient`: None when Asterisk took it, the reason of the console when it did not.

    The command ends no call: Asterisk restarts itself at a moment without channels.
    """
    try:
        asterisk_cli(ASTERISK_RESTART_COMMAND)
    except RuntimeError as error:
        return str(error)


def print_restart_report(failure):
    """The closing lines of a run that asked Asterisk to restart, or could not."""
    if failure is None:
        print(RESTART_WHY)
        print(RESTART_HOW)
    else:
        emit('WARN: Asterisk could not be asked to restart ({}). Until Asterisk has restarted no request reaches a browser phone; restart it when no call is up: asterisk -rx "{}"'.format(failure, ASTERISK_RESTART_COMMAND))
    print(NO_TEST_CALL)


def websocket_restart_pending():
    """The warning while Asterisk has not restarted since the Desk asked it to; None afterwards or when nothing was asked.

    Whether Asterisk restarted is read from its start time against the start time of the Asterisk the transport was
    loaded into (sip_websocket_loaded_in), not against the moment of the request: on a quiet host Asterisk carries the
    request out a second after it (measured on the owner's test fleet: 1.2 s), and a start within a few seconds of the
    request would else read as "not restarted" for as long as that Asterisk runs.
    """
    state = read_state() or {}
    requested = state.get('sip_websocket_restart')
    if not requested:
        return None
    started = asterisk_start_epoch()
    loaded_in = state.get('sip_websocket_loaded_in')
    if started is None:
        return None
    if loaded_in is not None:
        if started > loaded_in + 3: return None
    elif started > requested + 2:
        return None
    return ('Asterisk has not restarted since {}, when the PJSIP WebSocket transport was loaded into it; until it has, no request '
            'reaches a browser phone. It restarts by itself as soon as no call is up, or: asterisk -rx "{}"'
            .format(time.strftime('%Y-%m-%d %H:%M', time.localtime(requested)), ASTERISK_RESTART_COMMAND))


def ensure_pjsip_websocket_standalone(state, password):
    """ensure_pjsip_websocket() for a run that installs nothing: the same release is already healthy.

    The doctor answers "run the installer again" when chan_sip has the SIP WebSocket, so the same release
    must be able to move it to PJSIP too. The block goes through a transaction of its own; when nothing is
    written its empty directory goes again, so a run with nothing to do leaves no backup behind. The state
    key `sip_websocket` follows the block. A failure rolls the transaction back exactly like install() does,
    WebSocket included, and raises: the host is not called healthy then.
    """
    transaction = Transaction()
    taken, ran_before = False, False
    try:
        taken, ran_before = ensure_pjsip_websocket(transaction, password)
    except BaseException:
        transaction.rollback()
        undo_pjsip_websocket(transaction.entries, taken)
        raise
    if not transaction.entries:
        shutil.rmtree(str(transaction.directory), ignore_errors=True)
    owned = websocket_disabled_block(sip_general_custom_text()) is None
    restart_asked = note_loaded_transport(taken, ran_before, state)
    note_created_custom_file(transaction, state)
    # The state key follows the block, and a run that wrote the file keeps what it came to know about it.
    if owned != (state.get('sip_websocket') == 'pjsip') or taken or transaction.entries:
        if owned: state['sip_websocket'] = 'pjsip'
        else: state.pop('sip_websocket', None)
        save_state(state)
    if restart_asked:
        print_restart_report(request_asterisk_restart())
    else:
        warn_restart_still_pending()


def print_closing_lines(restart_asked):
    """The closing lines of a run about Asterisk: the restart this run asked for, or the request of an earlier run that
    Asterisk has not carried out yet (it had no free line), and the promise that this run restarted nothing itself."""
    if restart_asked:
        print_restart_report(request_asterisk_restart())
    else:
        warn_restart_still_pending()
        print('No Asterisk restart or test call was performed. Use myteldesk doctor for diagnostics.')


def warn_restart_still_pending():
    """One WARN line when a restart an earlier run asked for is still waiting: a run that loads nothing must not read as if nothing were."""
    pending = websocket_restart_pending()
    if pending: emit('WARN: ' + pending)


def restore_chan_sip_websocket():
    """The SIP WebSocket is chan_sip's again once the Desk's block left sip_general_custom.conf.

    The PJSIP WebSocket transport is unloaded first; then `sip reload` makes chan_sip re-read
    websocket_enabled=yes and register the `sip` sub-protocol PJSIP just released. The reload keeps the
    registrations of its phones, and like the one of the hand-over it comes only once no call is up,
    as far as the wait of wait_before_chan_sip_reload() goes. Nothing is raised: each command that
    failed comes back in the list.
    """
    wait_before_chan_sip_reload()
    problems = []
    for command in ('module unload ' + PJSIP_WEBSOCKET_MODULE + '.so', 'sip reload'):
        try:
            asterisk_cli(command)
        except Exception as error:
            problems.append(str(error))
    return problems


def warn_websocket_hand_back(problems):
    """One WARN line for every command that kept chan_sip from getting the SIP WebSocket back."""
    for problem in problems:
        emit('WARN: chan_sip was not given the SIP WebSocket back: ' + problem + '. chan_sip serves it again only after "asterisk -rx \'module unload '
             + PJSIP_WEBSOCKET_MODULE + '.so\'" and then "asterisk -rx \'sip reload\'" ran.')


def remove_websocket_switch(created=False, taken_over=False):
    """Take the Desk's chan_sip block out of /etc/asterisk/sip_general_custom.conf and give chan_sip the WebSocket back.

    Returns (removed, reloaded, running, problems). Nothing is written or run when the file has no block. Only
    the block goes: the file is replaced atomically and keeps its mode and owner; `created` (the journal or
    the state says the Desk created the file) removes the file when nothing else is left in it. The WebSocket
    goes back to chan_sip only when this installation moved it (`taken_over`: one of its runs loaded the
    transport, or handed the WebSocket over) and the PJSIP transport is running: that transport is unloaded
    and chan_sip reloaded, as restore_chan_sip_websocket() does, and `reloaded` says whether it was tried. A
    host where PJSIP served the WebSocket before the Desk keeps it: the block is all that goes there, and
    `running` says whether the transport is up.
    """
    path = sip_general_custom()
    if path.is_symlink():
        raise RuntimeError('/etc/asterisk/sip_general_custom.conf is a symlink and was not replaced')
    if not path.is_file(): return False, False, False, []
    cleaned = without_websocket_disabled_block(sip_general_custom_text())
    if cleaned is None: return False, False, False, []
    if not cleaned and created:
        path.unlink()
    else:
        # A file that was empty before the Desk stays, empty: it is the operator's.
        info = path.stat()
        atomic(path, cleaned.encode('utf-8', 'surrogateescape'), stat.S_IMODE(info.st_mode), info.st_uid, info.st_gid)
    problems, reloaded, running = [], False, False
    if asterisk_module_status(PJSIP_WEBSOCKET_MODULE) == 'running':
        # The module table cannot tell who loaded the transport (Issabel loads it at every start, and PJSIP may
        # have had the WebSocket before the Desk): only the state can, so a transport of the host's own stays.
        running = True
        if taken_over:
            reloaded = True
            problems = restore_chan_sip_websocket()
    return True, reloaded, running, problems


def remove_websocket_switch_reported(created=False, taken_over=False):
    """remove_websocket_switch() for uninstall(): what became of it is one line, each problem one WARN line."""
    try:
        removed, reloaded, running, problems = remove_websocket_switch(created, taken_over)
    except Exception as error:
        removed, reloaded, running, problems = False, False, False, ['the chan_sip WebSocket block in /etc/asterisk/sip_general_custom.conf was not removed (' + str(error) + ')']
    if removed:
        if reloaded:
            emit('Removed the Desk\'s chan_sip block from /etc/asterisk/sip_general_custom.conf; the PJSIP WebSocket transport was unloaded and chan_sip reloaded, so chan_sip serves the SIP WebSocket again.')
        elif running:
            emit('Removed the Desk\'s chan_sip block from /etc/asterisk/sip_general_custom.conf; this installation never handed the SIP WebSocket to PJSIP, '
                 'so nothing was unloaded or reloaded and PJSIP keeps serving it.')
        else:
            emit('Removed the Desk\'s chan_sip block from /etc/asterisk/sip_general_custom.conf; the PJSIP WebSocket transport was not running, so nothing was handed back to chan_sip.')
    for problem in problems:
        emit('WARN: chan_sip WebSocket hand-back incomplete: ' + problem + '. Check /etc/asterisk/sip_general_custom.conf and run "asterisk -rx \'module unload '
             + PJSIP_WEBSOCKET_MODULE + '.so\'" and then "asterisk -rx \'sip reload\'" by hand.')
    return not problems


def check_sip_websocket_server():
    # Read-only: the PJSIP WebSocket transport must be the module that serves the `sip` sub-protocol.
    # A 101 on the WebSocket path (check_sip_ws_upgrade) does not tell which module answered it.
    if asterisk_module_status(PJSIP_WEBSOCKET_MODULE) == 'running':
        # Running, but loaded into an Asterisk it had run in before? Then no request reaches a browser yet.
        return websocket_restart_pending()
    if asterisk_module_status(CHAN_SIP_MODULE) == 'running':
        raise RuntimeError('chan_sip (the old SIP driver) serves the SIP WebSocket; the browser phone cannot register. Run the MytelDesk installer again: it hands the WebSocket to PJSIP')
    raise RuntimeError('res_pjsip_transport_websocket is not loaded; the browser phone cannot register over the WebSocket')


def check_chan_sip_jitterbuffer():
    # Read-only: the jitter buffer of the old SIP driver is the administrator's setting, and a doctor that
    # looks for choppy audio names it when it is forced on every call, fixed and a few packets deep. A console
    # that does not answer is a warning here: this check advises and never keeps an installation from running.
    if asterisk_module_status(CHAN_SIP_MODULE) != 'running':
        return None
    try:
        return chan_sip_jitter_warning(asterisk_cli('sip show settings'))
    except RuntimeError as error:
        return 'not read: ' + str(error)


def uninstall():
    state = read_state()
    if not state: raise RuntimeError('No installer ownership record found')
    if state.get('status') != 'ready': raise RuntimeError('Installation is incomplete; inspect the saved journal first')
    # Only generated own files are removed. Shared include edits are restored from
    # the first journal only if nobody has edited them since installation.
    entries = json.loads(Path(state['uninstall_journal']).read_text())
    # The Desk's chan_sip block is the Desk's own part of a file the operator edits freely: it goes
    # below like the sidecar block, whatever else was written into that file since. Nothing of that
    # file is validated or restored from here; the journal of the first install only tells whether the
    # Desk created it, and the state key does for a later run that did (note_created_custom_file).
    block = str(sip_general_custom())
    created = bool(state.get('sip_websocket_file_created')) or created_custom_file(entries)
    entries = [entry for entry in entries if entry['path'] != block]
    # Updates replace generated files. Validate against the latest successful
    # install, then restore their original pre-install versions.
    for entry in entries:
        path = Path(entry['path'])
        if not path.is_file() or path.is_symlink() or digest(path) != state['owned_hashes'].get(str(path)):
            raise RuntimeError('Installed configuration edited outside installer; automatic removal stopped')
        entry['after'] = digest(path)
    recording = prepare_recording_module(Path(state['release']),run,state['recording_module']) if state.get('recording_module') else None
    run(['systemctl', 'stop', 'myteldesk'], check=False)
    # A restart an install asked Asterisk for is not wanted any more: the Desk is going, and its block with it.
    # It is cancelled before anything waits for a free line: a free line is what Asterisk restarts on, in the
    # middle of the removal.
    if state.pop('sip_websocket_restart', None):
        run(['asterisk', '-rx', ASTERISK_CANCEL_COMMAND], check=False)
    # With the Desk stopped nothing writes its sidecar block while it is removed. A failure here
    # is reported and does not stop the removal of the Desk itself.
    remove_browser_sidecars()
    # The Desk's chan_sip block goes the same way, and chan_sip gets the SIP WebSocket back where this installation moved it.
    remove_websocket_switch_reported(created, bool(state.get('sip_websocket_taken_over')))
    if recording: recording.remove()
    restore_entries(entries)
    if recording: apply_native_when_quiet(recording.release,run)
    run(['systemctl', 'disable', 'myteldesk'], check=False)
    run(['systemctl', 'daemon-reload'])
    run(['httpd', '-t']); run(['systemctl', 'reload', 'httpd'])
    run(['asterisk', '-rx', 'manager reload'])
    state['status'] = 'removed'; state.pop('sip_websocket', None)
    # sip_websocket_loaded_in stays: a later load of the transport into the same Asterisk has to know it ran before.
    state.pop('sip_websocket_taken_over', None); save_state(state)
    print('Service/proxy/AMI include removed. Database, accounts, credentials, data and backups retained.')


def rollback():
    state = read_state()
    if not state or state.get('status') != 'ready' or not state.get('previous') or not state.get('last_journal'):
        raise RuntimeError('No previous installed release is available')
    entries = json.loads(Path(state['last_journal']).read_text())
    # Validate everything before stopping the running service.
    for item in entries:
        path = Path(item['path'])
        if path.is_symlink() or not path.is_file() or digest(path) != item['after']:
            raise RuntimeError('Configuration edited since upgrade; automatic rollback stopped ({})'.format(path))
    if state['previous'].get('legacy'): return rollback_adoption(state, entries)
    recording = recording_for_restore(Path(state['release']),run,state['recording_module'],
                                       state['previous'].get('recording_module')) if state.get('recording_module') else None
    run(['systemctl', 'stop', 'myteldesk'])
    # The Desk is stopped. A release before 1.2.0 knows no browser sidecar endpoints: they go
    # before it starts, and a failure of that never stops the rollback.
    if not release_has_sidecars(state['previous'].get('version')): remove_browser_sidecars()
    if recording: recording.before_restore()
    restore_entries(entries)
    # The restart an upgrade asked Asterisk for is not wanted any more once that upgrade moved the SIP WebSocket to
    # PJSIP: the rollback gives it back to chan_sip below. It is cancelled before anything waits for a free line: a
    # free line is what Asterisk restarts on, in the middle of the rollback. A restart an earlier run asked for
    # stays: this upgrade changed nothing live, so the transport it loaded still needs it.
    moved = websocket_taken_over(entries)
    if moved and state.pop('sip_websocket_restart', None):
        run(['asterisk', '-rx', ASTERISK_CANCEL_COMMAND], check=False)
    if recording:
        recording.after_restore()
        apply_native_when_quiet(recording.release,run)
    # An upgrade that moved the SIP WebSocket to PJSIP is undone as a whole: its block is out of the file
    # again, so the transport goes and chan_sip registers the WebSocket as before the upgrade. An upgrade
    # that only wrote the block for the next start gets the file back and touches nothing live.
    undo_pjsip_websocket(entries)
    if websocket_block_written(entries):
        state.pop('sip_websocket', None)
    # The upgrade that moved the WebSocket gave it back above: this installation does not hold it any more.
    if moved: state.pop('sip_websocket_taken_over', None)
    # An upgrade that created chan_sip's custom file takes it with it (restore_entries above): so does the state.
    if created_custom_file(entries): state.pop('sip_websocket_file_created', None)
    run(['systemctl', 'daemon-reload']); run(['httpd', '-t'])
    run(['systemctl', 'start', 'myteldesk']); wait_health()
    run(['systemctl', 'reload', 'httpd'])
    previous = state.pop('previous')
    if 'recording_module' not in previous: state.pop('recording_module',None)
    state.update(previous); state['last_journal'] = None
    state['owned_hashes'] = {item['path']: digest(Path(item['path'])) for item in entries if Path(item['path']).exists()}
    link = ROOT / '.current-next'
    if link.is_symlink(): link.unlink()
    link.symlink_to(state['release']); os.replace(str(link), str(ROOT / 'current'))
    save_state(state)
    print('Previous code/config restored and healthy. Database data retained; private pre-upgrade SQL backup is available in /etc/myteldesk/backups.')


def rollback_adoption(state, entries):
    """`myteldesk rollback` of an adopted installation: back to the 1.1.0-era unit.

    The journal of an adoption never held the previous unit file or Apache file, so it restores
    only the installer's own files; the legacy record puts the previous unit, its Apache file and,
    should it differ, its environment back and starts the unit. The host is then in its pre-adoption
    layout again, so the ownership record goes with it: a later install needs --adopt-legacy again.
    `rollback()` has validated every journal entry against its recorded hash before coming here.
    """
    # The 1.1.0-era installation had no installer-owned native module, so there is none to put back.
    # A restart the adoption asked Asterisk for is not wanted any more: the WebSocket is chan_sip's again.
    if state.get('sip_websocket_restart'):
        run(['asterisk', '-rx', ASTERISK_CANCEL_COMMAND], check=False)
    recording = recording_for_restore(Path(state['release']), run, state['recording_module'], None) if state.get('recording_module') else None
    return_to_legacy(state['previous']['legacy'], entries, recording, None)
    STATE.unlink()
    print('Previous Desk unit restored and healthy. Database data retained; adoption backups are in ' + str(Path(state['last_journal']).parent))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', nargs='?', choices=('install', 'doctor', 'rollback', 'uninstall'), default='install')
    parser.add_argument('--bundle', type=Path, default=Path(__file__).resolve().parents[1])
    parser.add_argument('--public-url', help='HTTPS address of this PBX server')
    parser.add_argument('--offline-media', type=Path)
    parser.add_argument('--offline-manifest-sha256')
    parser.add_argument('--adopt-legacy', action='store_true', help='Upgrade a 1.1.0-era Desk installation (unit mytellpbx-opdesk) in place')
    args = parser.parse_args()
    if os.name != 'posix' or os.geteuid() != 0: raise RuntimeError('Run this installer as root on the PBX server')
    def terminated(_signum, _frame): raise KeyboardInterrupt('Installer interrupted; configuration transaction will be restored')
    signal.signal(signal.SIGTERM, terminated)
    import fcntl
    with open('/run/myteldesk-install.lock', 'w') as lock:
        try: fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError: raise RuntimeError('Another MytelDesk installer is running')
        if args.action == 'doctor': doctor()
        elif args.action == 'rollback': rollback()
        elif args.action == 'uninstall': uninstall()
        else: install(args.bundle.resolve(), args.public_url, args.offline_media, args.offline_manifest_sha256, args.adopt_legacy)


if __name__ == '__main__':
    try:
        main()
    except (Exception, KeyboardInterrupt) as error:
        emit('MytelDesk installation stopped: ' + str(error), sys.stderr)
        sys.exit(1)
