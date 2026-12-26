"""Configuration parsing is independent of X11 and the host's default settings."""
from contextlib import redirect_stderr
import io
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from settings import parse_args


class ConfigTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        env = patch.dict(os.environ, XDG_CONFIG_HOME=tmp.name)
        env.start()
        self.addCleanup(env.stop)
        self.path = Path(tmp.name) / "xshare/config.toml"
        self.path.parent.mkdir()

    def test_precedence(self):
        self.assertEqual(parse_args(["service"]).port, 8765)
        self.path.write_text("""
[server]
port = 8989
proxy_origins = ["https://a.example:8765", "https://b.example"]
pam_origin = "https://b.example"
[stream]
allow_control = false
window = "0X1234"
audio = false
clipboard = false
microphone = false
camera = false
fps = 15
height = 720
""")
        self.assertEqual(parse_args([]).port, 8765)
        self.assertIsNone(parse_args([]).pam_origin)
        args = parse_args(["service"])
        self.assertEqual(args.pam_origin, "https://b.example")
        self.assertEqual(args.port, 8989)
        self.assertEqual(args.proxy_origins, ["https://a.example:8765", "https://b.example"])
        self.assertEqual((args.fps, args.height, args.window), (15, 720, "0x1234"))
        args = parse_args(["--config", str(self.path), "--port", "9876", "--software"])
        self.assertEqual(args.port, 9876)
        self.assertTrue(args.view_only and args.no_audio and args.software)
        self.assertTrue(args.no_clipboard)
        self.assertTrue(args.no_microphone and args.no_camera)
        self.assertFalse(parse_args([]).no_microphone or parse_args([]).no_camera)
        self.assertTrue(parse_args(["--no-microphone"]).no_microphone)
        self.assertTrue(parse_args(["--no-camera"]).no_camera)
        self.assertTrue(parse_args(["--no-clipboard"]).no_clipboard)
        self.assertFalse(parse_args([]).no_clipboard)

    def test_reject_invalid_settings(self):
        for value in [
            '[server]\nbind = "0.0.0.0"', '[server]\nbind = "bogus"', '[server]\ncert = "/a"',
            '[server]\nport = true', '[server]\nport = 99999', '[stream]\nheight = 1',
            '[stream]\nfps = 25', '[stream]\nallow_control = "false"', '[stream]\nallow_controls = false',
            '[auth]\nmode = "none"', '[stream]\nwindow = "invalid"', '[server',
            '[server]\npam_origin = true', '[server]\npam_origin = "https://a.example"',
            '[server]\nproxy_origins = ["https://a.example"]\npam_origin = "https://b.example"',
            '[server]\nbind = "10.0.0.2"\ncert = "/a"\nkey = "/b"\nproxy_origins = ["https://a"]',
        ] + [f'[server]\nproxy_origins = [{host}]' for host in [
            '1', '"http://bad"', '"https://*.example"', '"https://a/b"', '"https://x:123456"',
            '"https://a/"', '"https://bad@a"', '"https://a#x"', '"https://a?q"']]:
            self.path.write_text(value)
            with self.subTest(value=value), redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
                parse_args(["service"])
        with redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
            parse_args(["--config", "missing.toml"])


if __name__ == "__main__":
    unittest.main()
