"""The browser sidecar cleanup of uninstall and rollback: text rules, the file, the Asterisk database.

The backend's removeSidecar, run as root by the installer: the Desk's block leaves
/etc/asterisk/pjsip_custom.conf with everything outside the two marker lines byte for byte, PJSIP
is reloaded only when something was removed, and the astdb device keys of every extension the
block named are released. Host commands run against fakes; the file is real, in a temporary tree.
"""
import importlib.util
import io
import os
from pathlib import Path
import sys
import tempfile
import unittest
from types import SimpleNamespace
from unittest import mock

spec = importlib.util.spec_from_file_location('install_sidecar_cleanup', Path(__file__).resolve().parents[1] / 'installer/install.py')
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

BEGIN = b'; BEGIN MytellDesk browser sidecar (do not edit inside this block)'
END = b'; END MytellDesk browser sidecar'
FOREIGN_HEAD = b'# written by hand\n[101]\ntype=endpoint\ncontext=from-internal\n'
FOREIGN_TAIL = b'[operator-endpoint]\ntype=endpoint\n'


def group(extension):
    """One sidecar group as the Desk renders it: the comment line, then the endpoint, auth and aor."""
    name = extension.encode('ascii')
    return (b'; ' + name + b'w\n[' + name + b'w]\ntype=endpoint\ntransport=transport-wss\ncontext=from-internal\n'
            b'media_encryption=dtls\nauth=' + name + b'w\naors=' + name + b'w\n\n'
            b'[' + name + b'w](auth)\ntype=auth\nauth_type=userpass\npassword=not-a-real-secret\nusername=' + name + b'w\n\n'
            b'[' + name + b'w](aor)\ntype=aor\nmax_contacts=1\n')


def block(*extensions):
    return BEGIN + b'\n' + b''.join(group(extension) for extension in extensions) + END + b'\n'


class SidecarBlockTextTests(unittest.TestCase):
    """without_sidecar_block(): the text rule of the backend's removeSidecarConf, on bytes."""

    def test_the_block_and_one_blank_line_in_front_go_and_everything_else_stays_byte_for_byte(self):
        data = FOREIGN_HEAD + b'\n' + block('1', '6002') + FOREIGN_TAIL
        cleaned, extensions = mod.without_sidecar_block(data)
        self.assertEqual(cleaned, FOREIGN_HEAD + FOREIGN_TAIL)
        self.assertEqual(extensions, ['1', '6002'])
        # Only one blank line goes with the block, never two.
        data = FOREIGN_HEAD + b'\n\n' + block('1') + FOREIGN_TAIL
        self.assertEqual(mod.without_sidecar_block(data), (FOREIGN_HEAD + b'\n' + FOREIGN_TAIL, ['1']))

    def test_a_block_without_a_blank_line_in_front_takes_nothing_with_it(self):
        data = FOREIGN_HEAD + block('1') + FOREIGN_TAIL
        self.assertEqual(mod.without_sidecar_block(data), (FOREIGN_HEAD + FOREIGN_TAIL, ['1']))

    def test_a_begin_without_an_end_is_no_block_and_stays(self):
        data = FOREIGN_HEAD + b'\n' + BEGIN + b'\n' + group('1')
        self.assertEqual(mod.without_sidecar_block(data), (data, []))

    def test_an_end_without_a_begin_stays(self):
        data = FOREIGN_HEAD + END + b'\n' + FOREIGN_TAIL
        self.assertEqual(mod.without_sidecar_block(data), (data, []))

    def test_the_block_runs_to_the_first_end_after_the_closest_begin(self):
        # A stray BEGIN somewhere in front of the block is foreign content and stays where it is.
        stray = BEGIN + b'\n# the operator kept a copy of the marker line\n'
        data = FOREIGN_HEAD + stray + b'\n' + block('1') + FOREIGN_TAIL
        self.assertEqual(mod.without_sidecar_block(data), (FOREIGN_HEAD + stray + FOREIGN_TAIL, ['1']))
        # A stray END in front of the BEGIN is foreign content too.
        data = FOREIGN_HEAD + END + b'\n' + block('1') + FOREIGN_TAIL
        self.assertEqual(mod.without_sidecar_block(data), (FOREIGN_HEAD + END + b'\n' + FOREIGN_TAIL, ['1']))

    def test_two_begin_lines_make_one_block_from_the_second(self):
        data = FOREIGN_HEAD + BEGIN + b'\n' + block('1') + FOREIGN_TAIL
        self.assertEqual(mod.without_sidecar_block(data), (FOREIGN_HEAD + BEGIN + b'\n' + FOREIGN_TAIL, ['1']))

    def test_two_blocks_both_go(self):
        data = FOREIGN_HEAD + b'\n' + block('1') + b'# between\n\n' + block('2', '1') + FOREIGN_TAIL
        self.assertEqual(mod.without_sidecar_block(data), (FOREIGN_HEAD + b'# between\n' + FOREIGN_TAIL, ['1', '2']))

    def test_a_block_at_the_end_without_a_final_newline(self):
        data = FOREIGN_HEAD + b'\n' + block('1').rstrip(b'\n')
        self.assertEqual(mod.without_sidecar_block(data), (FOREIGN_HEAD, ['1']))

    def test_empty_and_block_only_texts(self):
        self.assertEqual(mod.without_sidecar_block(b''), (b'', []))
        self.assertEqual(mod.without_sidecar_block(block('1')), (b'', ['1']))

    def test_only_the_comment_lines_inside_the_block_name_an_extension(self):
        # A comment line of that shape outside the block is foreign content.
        outside = b'; 9w\n[9w]\ntype=endpoint\n'
        data = outside + b'\n' + block('1') + FOREIGN_TAIL
        self.assertEqual(mod.without_sidecar_block(data), (outside + FOREIGN_TAIL, ['1']))
        # Inside the block only `; <digits>w` names one; anything else is part of the group.
        data = FOREIGN_HEAD + b'\n' + BEGIN + b'\n; 1w\n; 2 w\n; a3w\n;4w\n; 55w extra\n' + END + b'\n' + FOREIGN_TAIL
        self.assertEqual(mod.without_sidecar_block(data), (FOREIGN_HEAD + FOREIGN_TAIL, ['1']))

    def test_a_marker_line_is_matched_as_a_whole_line_only(self):
        # Trailing text or leading blanks make a line that merely looks like a marker foreign.
        for lookalike_begin, lookalike_end in ((BEGIN + b' ', END), (BEGIN, END + b' edited'), (b' ' + BEGIN, END),
                                               (b'#' + BEGIN[1:], END)):
            with self.subTest(begin=lookalike_begin, end=lookalike_end):
                data = FOREIGN_HEAD + b'\n' + lookalike_begin + b'\n' + group('1') + lookalike_end + b'\n' + FOREIGN_TAIL
                self.assertEqual(mod.without_sidecar_block(data), (data, []))

    def test_a_text_with_carriage_returns_loses_the_block_and_keeps_every_other_byte(self):
        crlf = lambda text: text.replace(b'\n', b'\r\n')
        data = crlf(FOREIGN_HEAD) + b'\r\n' + crlf(block('1')) + crlf(FOREIGN_TAIL)
        self.assertEqual(mod.without_sidecar_block(data), (crlf(FOREIGN_HEAD) + crlf(FOREIGN_TAIL), ['1']))

    def test_the_rule_never_rewrites_what_it_keeps(self):
        # Odd but legal bytes outside the block survive exactly: tabs, CRLF lines, a last line without newline.
        odd = b'\t[101]\r\ntype=endpoint\r\n; kept\r\n'
        data = odd + b'\n' + block('1') + b'[102]\ntype=endpoint'
        self.assertEqual(mod.without_sidecar_block(data), (odd + b'[102]\ntype=endpoint', ['1']))


class SidecarRuleTests(unittest.TestCase):
    """The pure helpers behind the Asterisk database steps and the version gate."""

    def test_device_list_without_the_sidecar(self):
        without = mod.device_list_without_sidecar
        self.assertEqual(without('1&1w', '1'), '1')
        self.assertEqual(without('1&1w&9', '1'), '1&9')
        self.assertEqual(without('1w&1', '1'), '1')
        self.assertEqual(without('1&2&1w&1w', '1'), '1&2')
        self.assertEqual(without(' 1 & 1w ', '1'), '1')
        # An empty result answers the extension itself, so its own device is never lost.
        self.assertEqual(without('1w', '1'), '1'); self.assertEqual(without(' 1w ', '1'), '1')
        # Nothing to write when the list does not carry this extension's sidecar.
        self.assertEqual(without('1&2w', '1'), None)
        self.assertEqual(without('1', '1'), None); self.assertEqual(without('', '1'), None); self.assertEqual(without('&', '1'), None)
        # Another extension's sidecar entry is somebody else's and stays.
        self.assertEqual(without('1&2w&1w', '1'), '1&2w')

    def test_the_value_of_a_database_get_answer(self):
        self.assertEqual(mod.asterisk_db_value('Value: 1&1w\n'), '1&1w')
        self.assertEqual(mod.asterisk_db_value('Value:1\n'), '1')
        # A key that does not exist, or an answer that is not a value: nothing is written.
        self.assertEqual(mod.asterisk_db_value('Database entry not found.\n'), None)
        self.assertEqual(mod.asterisk_db_value('Unable to get AMPUSER/1/device\n'), None)
        self.assertEqual(mod.asterisk_db_value(''), None)

    def test_releases_that_own_the_sidecar_endpoints(self):
        # 1.2.0 introduced the sidecar endpoints; going back to anything earlier removes them.
        has = mod.release_has_sidecars
        for version in ('1.2.0', '1.2.1', '1.10.0', '2.0.0', '1.2.0-rc1'):
            with self.subTest(version=version): self.assertTrue(has(version))
        # An unknown version removes them: the cleanup is a no-op without the block.
        for version in ('1.1.0', '1.1.4', '1.1.99', '0.9.9', None, '', 'latest', 'v1.2.0'):
            with self.subTest(version=version): self.assertFalse(has(version))


class SidecarHostTests(unittest.TestCase):
    """The file and the Asterisk CLI, against a temporary /etc/asterisk and a fake asterisk."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix='myteldesk-sidecar-')
        self.addCleanup(self.tmp.cleanup)
        self.home = Path(self.tmp.name)
        real_path = Path

        def translated(value):
            if isinstance(value, real_path): return value
            text = os.fspath(value)
            if text.startswith('/etc/'): return self.home / text.lstrip('/')
            return real_path(value)
        self.conf = translated('/etc/asterisk/pjsip_custom.conf')
        self.conf.parent.mkdir(parents=True)
        self.calls = []; self.db = {}; self.failing = set()

        def command(argv, *args, **kwargs):
            self.calls.append(argv)
            text, code = '', 0
            if argv[:2] == ['asterisk', '-rx']:
                if argv[2].startswith('database get '):
                    text = self.db.get(argv[2][len('database get '):], 'Database entry not found.\n')
                if argv[2] in self.failing: code = 1
            return SimpleNamespace(stdout=text, returncode=code, stderr='')
        patches = [mock.patch.object(mod, 'Path', side_effect=translated), mock.patch.object(mod, 'run', side_effect=command),
                   mock.patch.object(mod.os, 'chown', create=True),
                   mock.patch.dict(sys.modules, {'pwd': SimpleNamespace(getpwnam=lambda _: SimpleNamespace(pw_uid=990)),
                                                 'grp': SimpleNamespace(getgrnam=lambda _: SimpleNamespace(gr_gid=991))})]
        for patch in patches: patch.start(); self.addCleanup(patch.stop)

    def write(self, data):
        self.conf.write_bytes(data); return data

    def cleanup(self):
        output = io.StringIO()
        with mock.patch('sys.stdout', output):
            result = mod.remove_browser_sidecars()
        return result, output.getvalue()

    def asterisk(self):
        return [argv[2] for argv in self.calls if argv[:2] == ['asterisk', '-rx']]

    def test_without_a_block_nothing_is_read_written_or_run(self):
        self.assertEqual(mod.cleanup_browser_sidecars(), (False, [], []))
        self.assertEqual(self.calls, [])
        self.write(FOREIGN_HEAD + b'; 1w\n' + FOREIGN_TAIL)
        self.assertEqual(mod.cleanup_browser_sidecars(), (False, [], []))
        self.assertEqual(self.calls, []); self.assertEqual(self.conf.read_bytes(), FOREIGN_HEAD + b'; 1w\n' + FOREIGN_TAIL)

    def test_the_block_goes_from_the_file_as_asterisk_and_pjsip_is_reloaded_once(self):
        self.write(FOREIGN_HEAD + b'\n' + block('1', '6002') + FOREIGN_TAIL)
        with mock.patch.object(mod, 'atomic', wraps=mod.atomic) as atomic:
            self.assertEqual(mod.cleanup_browser_sidecars(), (True, ['1', '6002'], []))
        # Atomic: one replace with the kept bytes, as asterisk:asterisk 0640.
        atomic.assert_called_once_with(self.conf, FOREIGN_HEAD + FOREIGN_TAIL, 0o640, 990, 991)
        self.assertEqual(self.conf.read_bytes(), FOREIGN_HEAD + FOREIGN_TAIL)
        self.assertEqual(self.asterisk()[0], 'pjsip reload')
        self.assertEqual(self.asterisk().count('pjsip reload'), 1)
        self.assertEqual(sorted(item.name for item in self.conf.parent.iterdir()), ['pjsip_custom.conf'])

    def test_every_extension_loses_its_device_keys_and_keeps_its_other_devices(self):
        self.write(block('1', '2', '3', '4'))
        self.db = {'AMPUSER 1/device': 'Value: 1&1w\n', 'AMPUSER 2/device': 'Value: 1&2&2w\n',
                   'AMPUSER 4/device': 'Value: 4w\n'}
        self.assertEqual(mod.cleanup_browser_sidecars(), (True, ['1', '2', '3', '4'], []))
        self.assertEqual(self.asterisk(), [
            'pjsip reload',
            'database deltree DEVICE 1w', 'database get AMPUSER 1/device', 'database put AMPUSER 1/device 1',
            'database deltree DEVICE 2w', 'database get AMPUSER 2/device', 'database put AMPUSER 2/device 1&2',
            # Extension 3 has no device list: nothing is written for it.
            'database deltree DEVICE 3w', 'database get AMPUSER 3/device',
            'database deltree DEVICE 4w', 'database get AMPUSER 4/device', 'database put AMPUSER 4/device 4'])

    def test_a_device_list_that_does_not_carry_the_sidecar_is_left_alone(self):
        self.write(block('1'))
        self.db = {'AMPUSER 1/device': 'Value: 1\n'}
        self.assertEqual(mod.cleanup_browser_sidecars(), (True, ['1'], []))
        self.assertNotIn('database put AMPUSER 1/device 1', self.asterisk())
        self.assertIn('database deltree DEVICE 1w', self.asterisk())

    def test_a_failed_reload_is_reported_and_the_device_keys_are_still_released(self):
        self.write(block('1')); self.db = {'AMPUSER 1/device': 'Value: 1&1w\n'}; self.failing = {'pjsip reload'}
        removed, extensions, problems = mod.cleanup_browser_sidecars()
        self.assertEqual((removed, extensions), (True, ['1']))
        self.assertEqual(len(problems), 1); self.assertRegex(problems[0], 'PJSIP was not reloaded.*pjsip reload.*exit 1')
        self.assertEqual(self.conf.read_bytes(), b'')
        self.assertIn('database put AMPUSER 1/device 1', self.asterisk())

    def test_one_failed_extension_does_not_stop_the_others_and_is_named(self):
        self.write(block('1', '2', '3')); self.db = {key: 'Value: ' + key[8] + '&' + key[8] + 'w\n' for key in ('AMPUSER 1/device', 'AMPUSER 2/device', 'AMPUSER 3/device')}
        self.failing = {'database put AMPUSER 2/device 2', 'database deltree DEVICE 3w'}
        removed, extensions, problems = mod.cleanup_browser_sidecars()
        self.assertEqual((removed, extensions), (True, ['1', '2', '3']))
        self.assertEqual(len(problems), 2)
        self.assertRegex(problems[0], 'extension 2w were not released.*database put AMPUSER 2/device 2')
        self.assertRegex(problems[1], 'extension 3w were not released.*database deltree DEVICE 3w')
        self.assertIn('database put AMPUSER 1/device 1', self.asterisk())

    def test_a_device_list_the_cli_would_cut_short_is_not_written(self):
        # The Asterisk CLI takes the value as one word; a list with a space in it is reported, never rewritten.
        self.write(block('1')); self.db = {'AMPUSER 1/device': 'Value: 1&1w&desk 9\n'}
        removed, extensions, problems = mod.cleanup_browser_sidecars()
        self.assertEqual((removed, extensions), (True, ['1']))
        self.assertEqual(len(problems), 1); self.assertIn('device list of extension 1', problems[0])
        self.assertFalse([item for item in self.asterisk() if item.startswith('database put')])
        # The sidecar's own device keys still go.
        self.assertIn('database deltree DEVICE 1w', self.asterisk())

    def test_a_file_that_is_a_symlink_is_refused_and_left_alone(self):
        # Answered is_symlink() for this one path, so the rule is proven on every platform.
        self.write(block('1'))
        with mock.patch.object(Path, 'is_symlink', lambda path: path == self.conf):
            removed, extensions, problems = mod.cleanup_browser_sidecars()
        self.assertEqual((removed, extensions), (False, []))
        self.assertEqual(len(problems), 1); self.assertIn('symlink', problems[0])
        self.assertEqual(self.conf.read_bytes(), block('1'))
        self.assertEqual(self.calls, [])

    def test_an_unreadable_file_leaves_the_old_file_as_it_is(self):
        self.write(block('1'))
        with mock.patch.object(Path, 'read_bytes', side_effect=OSError('fixture read failure')):
            removed, extensions, problems = mod.cleanup_browser_sidecars()
        self.assertEqual((removed, extensions), (False, []))
        self.assertEqual(len(problems), 1); self.assertIn('fixture read failure', problems[0])
        self.assertEqual(self.conf.read_bytes(), block('1')); self.assertEqual(self.calls, [])

    def test_a_failed_replace_leaves_the_old_file_as_it_is(self):
        self.write(block('1'))
        with mock.patch.object(mod, 'atomic', side_effect=OSError('fixture replace failure')):
            removed, extensions, problems = mod.cleanup_browser_sidecars()
        self.assertEqual((removed, extensions), (False, []))
        self.assertIn('fixture replace failure', problems[0])
        self.assertEqual(self.conf.read_bytes(), block('1')); self.assertEqual(self.calls, [])

    def test_the_report_names_what_was_removed_and_what_failed(self):
        self.write(block('1', '2')); self.db = {'AMPUSER 1/device': 'Value: 1&1w\n'}; self.failing = {'database put AMPUSER 1/device 1'}
        ok, output = self.cleanup()
        self.assertFalse(ok)
        self.assertIn('Removed the browser sidecar endpoints of 1w, 2w from /etc/asterisk/pjsip_custom.conf.', output)
        self.assertEqual(output.count('WARN: '), 1); self.assertIn('1w', output.split('WARN: ')[1])
        self.assertNotIn('not-a-real-secret', output)
        # Nothing to remove is not a warning.
        self.calls.clear(); self.write(FOREIGN_HEAD)
        ok, output = self.cleanup()
        self.assertTrue(ok); self.assertEqual(output, '')

    def test_a_block_without_a_named_extension_still_goes_and_is_reloaded(self):
        self.write(FOREIGN_HEAD + b'\n' + BEGIN + b'\n; edited by hand\n' + END + b'\n' + FOREIGN_TAIL)
        ok, output = self.cleanup()
        self.assertTrue(ok)
        self.assertEqual(self.conf.read_bytes(), FOREIGN_HEAD + FOREIGN_TAIL)
        self.assertEqual(self.asterisk(), ['pjsip reload'])
        self.assertIn('Removed the browser sidecar block', output)


if __name__ == '__main__':
    unittest.main()
