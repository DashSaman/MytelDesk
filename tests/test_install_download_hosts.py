"""The installer downloads runtime files from two hosts only; this suite opens no network connection."""
import hashlib
import importlib.util
import io
from pathlib import Path
import tempfile
import unittest
from unittest import mock

spec = importlib.util.spec_from_file_location(
    'install_download_fixture', Path(__file__).resolve().parents[1] / 'installer/install.py')
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

PIN = hashlib.sha256(b'runtime-bytes').hexdigest()
NODE = 'https://nodejs.org/dist/v24.22.3/node-v24.22.3-linux-x64.tar.xz'
WHEEL = 'https://files.pythonhosted.org/packages/aa/numpy-1.0-py3-none-any.whl'
REFUSED = [
    'http://nodejs.org/dist/a.tar.xz', 'https://127.0.0.1/a.tar.xz', 'https://localhost/a.tar.xz',
    'https://169.254.169.254/latest/meta', 'https://nodejs.org.evil.example/dist/a.tar.xz',
    'https://nodejs.org:8443/dist/a.tar.xz', 'https://user@nodejs.org/dist/a.tar.xz',
    'https://files.pythonhosted.org@evil.example/packages/a.whl', 'ftp://nodejs.org/a.tar.xz',
    'https://nodejs.org/dist/a.tar.xz?mirror=1', 'https://nodejs.org/dist/a.tar.xz#fragment',
    'https://nodejs.org/dist/a b.tar.xz', 'file:///etc/hosts', 'https://[', 'https:///a.tar.xz', '', None,
]


class Response(io.BytesIO):
    def __init__(self, url, body):
        io.BytesIO.__init__(self, body)
        self.url = url

    def geturl(self):
        return self.url


class RuntimeDownloadHostTests(unittest.TestCase):
    def test_only_the_two_runtime_hosts_over_https_are_accepted(self):
        self.assertEqual(mod.runtime_download_host(NODE), 'nodejs.org')
        self.assertEqual(mod.runtime_download_host(WHEEL), 'files.pythonhosted.org')

    def test_other_hosts_schemes_ports_and_credentials_are_refused(self):
        for url in REFUSED:
            with self.subTest(url=url):
                self.assertIsNone(mod.runtime_download_host(url))


class FetchVerifiedTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='myteldesk-download-')
        self.addCleanup(self.temp.cleanup)
        self.target = Path(self.temp.name) / 'runtime.tar.xz'

    def test_a_pinned_download_from_a_runtime_host_is_written(self):
        with mock.patch.object(mod, 'urlopen', return_value=Response(NODE, b'runtime-bytes')) as opened:
            mod.fetch_verified(NODE, self.target, PIN)
        opened.assert_called_once_with(NODE, timeout=60)
        self.assertEqual(self.target.read_bytes(), b'runtime-bytes')

    def test_a_redirect_to_another_host_is_refused_and_writes_nothing(self):
        with mock.patch.object(mod, 'urlopen', return_value=Response('https://evil.example/runtime.tar.xz', b'redirected')):
            with self.assertRaises(RuntimeError):
                mod.fetch_verified(NODE, self.target, PIN)
        self.assertFalse(self.target.exists())

    def test_a_download_that_leaves_the_runtime_hosts_never_opens_a_connection(self):
        for url in REFUSED:
            with self.subTest(url=url):
                with mock.patch.object(mod, 'urlopen', side_effect=AssertionError('network forbidden')) as opened:
                    with self.assertRaises(ValueError):
                        mod.fetch_verified(url, self.target, PIN)
                opened.assert_not_called()
        self.assertFalse(self.target.exists())

    def test_a_checksum_mismatch_removes_the_file(self):
        with mock.patch.object(mod, 'urlopen', return_value=Response(NODE, b'other-bytes')):
            with self.assertRaises(RuntimeError):
                mod.fetch_verified(NODE, self.target, '0' * 64)
        self.assertFalse(self.target.exists())

    def test_an_unpinned_checksum_is_refused_before_any_download(self):
        with mock.patch.object(mod, 'urlopen', side_effect=AssertionError('network forbidden')) as opened:
            for expected in ['', 'abc', 'g' * 64, None]:
                with self.subTest(expected=expected):
                    with self.assertRaises(ValueError):
                        mod.fetch_verified(NODE, self.target, expected)
        opened.assert_not_called()
        self.assertFalse(self.target.exists())


if __name__ == '__main__':
    unittest.main()
