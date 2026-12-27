"""Use the real compiled config loader, a synthetic /proc tree and loopback only."""

import json
import subprocess
import threading
import unittest
from contextlib import ExitStack
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from tempfile import TemporaryDirectory

HERE = Path(__file__).resolve().parent
ENTRY = HERE.parents[1] / "server/dist/index.js"


class LocalHandler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        auth = self.headers.get("Authorization")
        self.server.calls.append((self.path, auth))
        if self.path == "/metrics":
            data = b'bili_syncplay_connections 1\nbili_syncplay_build_info{version="1.4.0"} 1\n'
        else:
            status = {"/healthz": "healthy", "/readyz": "ready"}[self.path]
            data = json.dumps({"ok": True, "data": {"status": status}}).encode()
        self.send_response(200)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


class LiveConfigTests(unittest.TestCase):
    def test_effective_settings_and_local_credential_scope(self):
        with (
            TemporaryDirectory() as temp,
            HTTPServer(("127.0.0.1", 0), LocalHandler) as server,
            ExitStack() as cleanup,
        ):
            proc = Path(temp)
            port = str(server.server_port)
            (proc / "cwd").symlink_to(temp, target_is_directory=True)
            (proc / "cmdline").write_bytes(f"/usr/bin/node\0{ENTRY}\0".encode())
            config = {"security": {"allowMissingOriginInDev": True, "metricsToken": "from-file"}}
            for name, token in (
                ("server.config.json", "from-file"),
                ("custom.json", "from-custom"),
            ):
                config["security"]["metricsToken"] = token
                (proc / name).write_text(json.dumps(config), encoding="utf8")
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            cleanup.callback(thread.join, 3)
            cleanup.callback(server.shutdown)
            for settings, expected in (
                ("", "Bearer from-file"),
                ("BILI_SYNCPLAY_CONFIG=custom.json", "Bearer from-custom"),
                ("METRICS_TOKEN=  from-env  ", "Bearer from-env"),
                ("METRICS_TOKEN=", None),
            ):
                with self.subTest(settings=settings):
                    server.calls = []
                    (proc / "environ").write_bytes(f"PORT={port}\0{settings}\0".encode())
                    result = subprocess.run(
                        ["node", "--input-type=module", "-", str(proc), port, port],
                        input=(HERE / "live.mjs").read_text(encoding="utf8"),
                        capture_output=True,
                        timeout=15,
                        text=True,
                    )
                    self.assertEqual(result.returncode, 0, result.stderr)
                    self.assertIn("bili_syncplay_connections 1", result.stdout)
                    self.assertNotIn("from-", result.stdout + result.stderr)
                    self.assertEqual(
                        server.calls,
                        [("/healthz", None), ("/readyz", None), ("/metrics", expected)],
                    )
