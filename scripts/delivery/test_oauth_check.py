import json
import subprocess
import threading
import unittest
from contextlib import ExitStack
from http.server import BaseHTTPRequestHandler, HTTPServer
from unittest.mock import patch
from urllib.parse import parse_qs

import providers
from oauth_check import curl_exchange
from release import DeliveryError

URL = "https://oauth2.googleapis.com/token"
AUTH = {
    "clientId": "test.apps.googleusercontent.com",
    "clientSecret": 'test+"quoted"\\end',
    "refreshToken": "1//fixture+%&=/#",
    "publisherId": "publisher",
}


class FormHandler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        self.server.submitted.append(
            parse_qs(
                self.rfile.read(int(self.headers["Content-Length"])).decode(), strict_parsing=True
            )
        )
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b'{"access_token":"test-access"}')


class OAuthCheckTests(unittest.TestCase):
    def test_curl_transmits_the_exact_fields_with_no_secrets_in_arguments_or_environment(self):
        real_run = subprocess.run
        with HTTPServer(("127.0.0.1", 0), FormHandler) as server, ExitStack() as cleanup:
            server.submitted = []
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            cleanup.callback(thread.join, 3)
            cleanup.callback(server.shutdown)

            def loopback(args, **options):
                self.assertEqual(args[-1], URL)
                self.assertEqual(args[1], "--disable")
                self.assertIn("=https", args)
                self.assertNotIn("--location", args)
                self.assertEqual(options["env"], {})
                for value in AUTH.values():
                    self.assertNotIn(value, " ".join(args))
                # The fixture has no TLS listener. Redirect only this synthetic
                # invocation to loopback and keep curl's form encoding intact.
                return real_run(
                    ["=http" if arg == "=https" else arg for arg in args[:-1]]
                    + [f"http://127.0.0.1:{server.server_port}/token"],
                    **options,
                )

            with (
                patch("oauth_check.subprocess.run", side_effect=loopback) as run,
                patch("providers.chrome_status") as status,
            ):
                headers, _, _ = providers.chrome_access(AUTH, exchange=curl_exchange)
                self.assertEqual(headers, {"Authorization": "Bearer test-access"})
                run.assert_called_once()
                status.assert_called_once()
            self.assertEqual(
                server.submitted,
                [
                    {
                        "client_id": [AUTH["clientId"]],
                        "client_secret": [AUTH["clientSecret"]],
                        "refresh_token": [AUTH["refreshToken"]],
                        "grant_type": ["refresh_token"],
                    }
                ],
            )

    def test_only_known_errors_survive_and_there_is_no_retry(self):
        for details, expected in (
            (
                {"error": "invalid_grant", "error_description": "private"},
                " (refresh grant rejected)",
            ),
            (
                {
                    "error": "invalid_grant",
                    "error_description": "Token has been expired or revoked.",
                },
                " (refresh token expired or revoked)",
            ),
            (
                {"error": "invalid_grant", "error_subtype": "invalid_rapt"},
                " (Google reauthentication required)",
            ),
            ({"error": "private", "error_description": "private"}, ""),
        ):
            result = subprocess.CompletedProcess([], 0, json.dumps(details).encode() + b"\n400")
            with (
                patch("oauth_check.subprocess.run", return_value=result) as run,
                self.assertRaises(DeliveryError) as err,
            ):
                providers.chrome_access(AUTH, exchange=curl_exchange)
            self.assertEqual(str(err.exception), "Chrome OAuth check HTTP 400" + expected)
            run.assert_called_once()

    def test_invalid_secret_cannot_add_curl_configuration(self):
        with patch("oauth_check.subprocess.run") as run, self.assertRaises(DeliveryError):
            providers.chrome_access(
                {**AUTH, "clientSecret": "bad\nlocation"}, exchange=curl_exchange
            )
        run.assert_not_called()
