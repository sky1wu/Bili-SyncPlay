import base64
import hashlib
import io
import json
import unittest
from http.client import HTTPSConnection
from unittest.mock import patch
from urllib.parse import parse_qs
from zipfile import ZipFile

import providers
import stores
from release import REPO, DeliveryError, Release, latest, numbers

from packages import CHROME_ID, FIREFOX_ID, firefox_source, package

TAG = "v1.4.0"
SHA = "a" * 40
RELEASE = Release(TAG, SHA, [])
CHROME = dict(
    publisherId="example", clientId="client", clientSecret="client-key", refreshToken="refresh"
)
EDGE = dict(productId="sample", clientId="client", apiKey="key")
AMO = dict(issuer="author", secret="test-only")


def zip_bytes(entries):
    buf = io.BytesIO()
    with ZipFile(buf, "w") as z:
        for key, value in entries.items():
            z.writestr(key, value)
    return buf.getvalue()


def serve(archive, target="chrome", digest=None):
    return Release(
        TAG,
        SHA,
        [
            {
                "name": "bili-syncplay-extension-v1.4.0-" + target + ".zip",
                "state": "uploaded",
                "size": len(archive),
                "digest": digest or "sha256:" + hashlib.sha256(archive).hexdigest(),
            }
        ],
    )


class IdentityTests(unittest.TestCase):
    def test_exact_stable_release_only(self):
        for tag in (
            "main",
            "v1.4",
            "v1.4.0-rc.0",
            "v1.4.00",
            "v0.0.0",
            "v1.2.65536",
            "v1.2.3\nx=y",
        ):
            with self.subTest(tag=tag), self.assertRaises(DeliveryError):
                numbers(tag)
        workflow = dict(
            event="push",
            conclusion="success",
            head_branch=TAG,
            head_repository={"full_name": REPO},
            path=".github/workflows/release.yml",
        )

        def plan(**updates):
            return stores.plan({"workflow_run": {**workflow, **updates}}, False, "", "", "")

        self.assertEqual(plan(), (TAG, "automatic", ["chrome", "edge", "firefox"]))
        for bad in (
            dict(event="pull_request"),
            dict(event="workflow_dispatch"),
            dict(conclusion="failure"),
            dict(head_repository={"full_name": "fork/other"}),
            dict(path="untrusted"),
            dict(head_branch="main"),
        ):
            with self.assertRaises(DeliveryError):
                plan(**bad)
        with self.assertRaises(DeliveryError):
            stores.plan({}, True, TAG, "all", "retry")

    def test_release_must_be_current_stable_and_reachable_from_main(self):
        def resolve(*, draft=False, pre=False, root=SHA, tag=TAG, expected=SHA):
            fixture = [
                dict(tag_name=TAG, draft=draft, prerelease=pre, published_at="now", assets=[]),
                {"object": {"type": "commit", "sha": SHA}},
                {"merge_base_commit": {"sha": root}},
            ]
            with patch("release.github", side_effect=fixture):
                return latest(expected_tag=tag, expected_sha=expected)

        self.assertEqual(resolve(), RELEASE)
        for args in (
            dict(draft=True),
            dict(pre=True),
            dict(root="f" * 40),
            dict(tag="v1.3.7"),
            dict(expected="b" * 40),
        ):
            with self.assertRaises(DeliveryError):
                resolve(**args)

    def test_zip_integrity_and_target_version_before_any_upload(self):
        for version in ("1.3.7", "1.4.0"):
            archive = zip_bytes(
                {"manifest.json": json.dumps({"version": version, "manifest_version": 3})}
            )
            with patch("packages.download", return_value=archive):
                with self.assertRaisesRegex(DeliveryError, "integrity"):
                    package(serve(archive, digest="wrong"), "chrome")
                if version != "1.4.0":
                    with self.assertRaisesRegex(DeliveryError, "version"):
                        package(serve(archive), "chrome")

    def test_edge_removes_only_the_chrome_key(self):
        key = b"sample-public-id"
        m = {
            "version": "1.4.0",
            "manifest_version": 3,
            "background": {"service_worker": "background.js"},
        }
        archive = zip_bytes(
            {
                "manifest.json": json.dumps({**m, "key": base64.b64encode(key).decode()}),
                "background.js": b"same",
            }
        )
        with patch("packages.download", return_value=archive):
            with self.assertRaisesRegex(DeliveryError, "wrong Chrome"):
                package(serve(archive), "chrome")
            item = "".join(chr(97 + int(n, 16)) for n in hashlib.sha256(key).hexdigest()[:32])
            with patch("packages.CHROME_ID", item):
                self.assertEqual(package(serve(archive), "chrome")[0], archive)
                edge, _ = package(serve(archive), "edge")
        with ZipFile(io.BytesIO(edge)) as z:
            self.assertEqual(json.loads(z.read("manifest.json")), m)
            self.assertEqual(z.read("background.js"), b"same")

    def test_review_source_is_attached_to_the_same_commit(self):
        raw = zip_bytes(
            {"background.js": 'var DEFAULT_SERVER_URL = true ? "wss://example.invalid/" : x;'}
        )
        pristine = zip_bytes({"package.json": '{"version":"1.4.0"}'})
        with patch("packages.subprocess.check_output", return_value=pristine) as archive:
            source = firefox_source(RELEASE, raw)
            self.assertEqual(archive.call_args.args[0][-1], SHA)
        with ZipFile(io.BytesIO(source)) as z:
            guide = z.read("BUILD-FIREFOX.md").decode()
            self.assertIn("wss://example.invalid/", guide)
            self.assertIn("npm ci", guide)
            self.assertIn(SHA, guide)

    def test_no_credentials_during_preview_and_no_duplicate_submissions(self):
        with patch("stores.package", return_value=(b"zip", "id")), patch("stores.github") as gh:
            self.assertIn("verified", stores.submit("edge", "verify", RELEASE, "token", ""))
            self.assertIn("skipped", stores.submit("edge", "automatic", RELEASE, "token", ""))
            with self.assertRaises(DeliveryError):
                stores.submit("edge", "submit", RELEASE, "token", "{}")
            gh.assert_not_called()
            for state in ("success", "error", "pending", None):
                gh.side_effect = [
                    [dict(task="submit-edge", id=1, sha=SHA)],
                    [{"state": state}] if state else [],
                ]
                if state == "success":
                    self.assertEqual(
                        stores.submit("edge", "retry", RELEASE, "token", json.dumps(EDGE)),
                        "already submitted",
                    )
                else:
                    with self.assertRaisesRegex(DeliveryError, "unresolved"):
                        stores.submit("edge", "automatic", RELEASE, "token", json.dumps(EDGE))

    def test_interruption_and_success_get_distinct_receipts(self):
        for failed in (True, False):
            events = []

            def mock(path, *args, **kwargs):
                if path.startswith("/deployments?"):
                    return []
                if path == "/deployments":
                    events.append("record")
                    return {"sha": SHA, "id": 3}
                events.append(kwargs["body"]["state"])

            def deliver(*args):
                events.append("send")
                if failed:
                    raise DeliveryError("request uncertain")
                return "submitted"

            with (
                patch("stores.package", return_value=(b"zip", "digest")),
                patch("stores.github", side_effect=mock),
                patch.dict(stores.STORES, {"edge": (deliver, tuple(EDGE))}),
            ):
                if failed:
                    with self.assertRaises(DeliveryError):
                        stores.submit("edge", "submit", RELEASE, "token", json.dumps(EDGE))
                else:
                    self.assertEqual(
                        stores.submit("edge", "automatic", RELEASE, "token", json.dumps(EDGE)),
                        "submitted",
                    )
                self.assertEqual(events, ["record", "send", "error" if failed else "success"])


class ProviderTests(unittest.TestCase):
    def test_chrome_waits_for_async_upload_and_requests_public_review(self):
        state = {"itemId": CHROME_ID}
        responses = [
            ({"access_token": "fixture"}, {}),
            (state, {}),
            ({**state, "uploadState": "IN_PROGRESS"}, {}),
            ({**state, "lastAsyncUploadState": "IN_PROGRESS"}, {}),
            ({**state, "lastAsyncUploadState": "SUCCEEDED"}, {}),
            ({**state, "state": "PENDING_REVIEW"}, {}),
        ]
        with (
            patch("providers.request", side_effect=responses) as req,
            patch("providers.time.sleep"),
        ):
            self.assertEqual(providers.chrome(CHROME, "1.4.0", b"zip"), "submitted")
        calls = req.call_args_list
        self.assertEqual([c.args[0] for c in calls], ["POST", "GET", "POST", "GET", "GET", "POST"])
        self.assertIn("/upload/v2/", calls[2].args[1])
        self.assertTrue(calls[4].args[1].endswith(":fetchStatus"))
        self.assertEqual(calls[-1].kwargs["data"], {"publishType": "DEFAULT_PUBLISH"})

    def test_chrome_rejects_pending_draft_or_unexpected_version(self):
        state = {"itemId": CHROME_ID}
        for pre, upload in [
            ({"submittedItemRevisionStatus": {"state": "PENDING_REVIEW"}}, None),
            ({}, {"uploadState": "SUCCEEDED", "crxVersion": "1.3.7"}),
            ({}, {"uploadState": "FAILED"}),
        ]:
            responses = [({"access_token": "x"}, {}), ({**state, **pre}, {})]
            if upload:
                responses.append(({**state, **upload}, {}))
            with (
                patch("providers.request", side_effect=responses) as req,
                self.assertRaises(DeliveryError),
            ):
                providers.chrome(CHROME, "1.4.0", b"zip")
            self.assertEqual(req.call_count, len(responses))

    def test_edge_keeps_polling_on_the_vendor_host_and_polls_both_operations(self):
        responses = [
            ({}, {"Location": "https://example.invalid/leak/upload-id"}),
            ({"id": "upload-id", "status": "InProgress"}, {}),
            ({"id": "upload-id", "status": "Succeeded"}, {}),
            ({}, {"Location": "submit-id"}),
            ({"id": "submit-id", "status": "Succeeded"}, {}),
        ]
        with (
            patch("providers.request", side_effect=responses) as req,
            patch("providers.time.sleep"),
        ):
            self.assertEqual(providers.edge(EDGE, "1.4.0", b"zip"), "submitted")
        calls = req.call_args_list
        self.assertTrue(
            all(
                c.args[1].startswith("https://api.addons.microsoftedge.microsoft.com/v1/")
                for c in calls
            )
        )
        self.assertIn("/draft/package/operations/upload-id", calls[2].args[1])
        self.assertTrue(calls[-1].args[1].endswith("submissions/operations/submit-id"))
        self.assertEqual(calls[0].kwargs["headers"]["X-ClientID"], EDGE["clientId"])
        self.assertEqual(calls[0].kwargs["headers"]["Authorization"], "ApiKey " + EDGE["apiKey"])

    def test_edge_rejection_never_submits(self):
        responses = [({}, {"Location": "op"}), ({"id": "op", "status": "Failed"}, {})]
        with (
            patch("providers.request", side_effect=responses) as req,
            self.assertRaises(DeliveryError),
        ):
            providers.edge(EDGE, "1.4.0", b"zip")
        self.assertEqual(req.call_count, 2)

    def test_firefox_does_not_record_rejected_or_disabled_versions_as_success(self):
        for status, disabled, ok in (
            ("disabled", False, False),
            ("public", True, False),
            ("unreviewed", False, True),
            ("public", False, True),
        ):
            prev = {
                "version": "1.4.0",
                "channel": "listed",
                "file": {"status": status},
                "is_disabled": disabled,
            }
            responses = [({"guid": FIREFOX_ID, "id": 11}, {}), (prev, {})]
            with patch("providers.request", side_effect=responses) as req:
                if ok:
                    self.assertEqual(
                        providers.firefox(AMO, "1.4.0", b"zip", b"source"), "already submitted"
                    )
                else:
                    with self.assertRaises(DeliveryError):
                        providers.firefox(AMO, "1.4.0", b"zip", b"source")
                self.assertEqual(req.call_count, 2)

    def test_firefox_validates_then_submits_source_in_same_request(self):
        for valid in (False, True):
            responses = [
                ({"guid": FIREFOX_ID, "id": 11}, {}),
                (None, {}),
                ({"uuid": "foo"}, {}),
                ({"processed": False}, {}),
                (
                    {
                        "processed": True,
                        "channel": "listed",
                        "uuid": "foo",
                        "valid": valid,
                        "version": "1.4.0",
                    },
                    {},
                ),
                ({"channel": "listed", "version": "1.4.0"}, {}),
            ]
            with (
                patch("providers.request", side_effect=responses) as req,
                patch("providers.time.sleep"),
            ):
                if not valid:
                    with self.assertRaises(DeliveryError):
                        providers.firefox(AMO, "1.4.0", b"extension", b"review-source")
                    self.assertEqual(req.call_count, 5)
                    continue
                self.assertEqual(
                    providers.firefox(AMO, "1.4.0", b"extension", b"review-source"), "submitted"
                )
            calls = req.call_args_list
            self.assertIn(b"listed", calls[2].kwargs["data"])
            self.assertIn(b"review-source", calls[-1].kwargs["data"])
            self.assertIn(b'name="upload"', calls[-1].kwargs["data"])
            self.assertEqual(len({c.kwargs["headers"]["Authorization"] for c in calls}), len(calls))

    def test_poll_is_bounded(self):
        with patch("providers.time.sleep") as sleep, self.assertRaises(DeliveryError):
            providers.poll(lambda: None, tries=3)
        self.assertEqual(sleep.call_count, 2)


class FakeSocket:
    """Capture the actual HTTP request bytes, without a network connection."""

    def __init__(self, status, reason, body):
        self.data = bytearray()
        self.response = (
            f"HTTP/1.1 {status} {reason}\r\nContent-Length: {len(body)}\r\n\r\n".encode() + body
        )

    def sendall(self, data):
        self.data.extend(data)

    def makefile(self, *args):
        return io.BytesIO(self.response)

    def close(self):
        pass

    def connection(self):
        conn = HTTPSConnection("example.invalid")
        conn.sock = self
        return conn


class CredentialErrorTests(unittest.TestCase):
    def failure(self, publish, status, reason, body):
        sock = FakeSocket(status, reason, body)
        with (
            patch("release.HTTPSConnection", return_value=sock.connection()) as connect,
            self.assertRaises(DeliveryError) as error,
        ):
            publish()
        self.assertEqual(connect.call_count, 1)
        return str(error.exception)

    def test_chrome_oauth_distinguishes_grant_and_client_without_echoing_error_details(self):
        for code, expected in (
            ("invalid_grant", "refresh grant rejected"),
            ("invalid_client", "OAuth client rejected"),
        ):
            body = json.dumps({"error": code, "error_description": "private value"}).encode()
            message = self.failure(
                lambda: providers.chrome(CHROME, "1.4.0", b"zip"), 400, "Bad Request", body
            )
            self.assertEqual(message, "Chrome OAuth HTTP 400 (" + expected + ")")

    def test_edge_handles_empty_body_and_prints_only_a_known_category(self):
        for reason, body, expected in (
            ("Client ID is Invalid", b"", " (client ID rejected)"),
            (
                "Forbidden",
                b'{"error":{"code":"InvalidApiKey","message":"private"}}',
                " (API key rejected)",
            ),
            ("private", b'{"error":"private"}', ""),
            ("Forbidden", b"private", ""),
        ):
            message = self.failure(lambda: providers.edge(EDGE, "1.4.0", b"zip"), 403, reason, body)
            self.assertEqual(message, "Edge upload HTTP 403" + expected)

    def test_wire_headers_and_form_values_survive_transport(self):
        edge = FakeSocket(403, "Forbidden", b"")
        chrome = FakeSocket(400, "Bad Request", b"")
        with patch(
            "release.HTTPSConnection", side_effect=[edge.connection(), chrome.connection()]
        ) as connect:
            with self.assertRaises(DeliveryError):
                providers.edge(EDGE, "1.4.1", b"pkg")
            with self.assertRaises(DeliveryError):
                providers.chrome({**CHROME, "refreshToken": "1//fixture+%&=/"}, "1.4.1", b"pkg")
        self.assertEqual(
            [call.args[0] for call in connect.call_args_list],
            ["api.addons.microsoftedge.microsoft.com", "oauth2.googleapis.com"],
        )
        self.assertIn(b"\r\nX-ClientID: client\r\n", edge.data)
        self.assertIn(b"\r\nAuthorization: ApiKey key\r\n", edge.data)
        self.assertIn(b"POST /v1/products/sample/submissions/draft/package HTTP/1.1", edge.data)
        form = parse_qs(chrome.data.split(b"\r\n\r\n", 1)[1].decode(), strict_parsing=True)
        self.assertEqual(
            form,
            {
                "refresh_token": ["1//fixture+%&=/"],
                "client_id": ["client"],
                "client_secret": ["client-key"],
                "grant_type": ["refresh_token"],
            },
        )

    def test_checks_do_not_publish_or_write_receipts(self):
        self.assertEqual(stores.plan({}, True, TAG, "chrome", "check"), (TAG, "check", ["chrome"]))
        credentials = {**CHROME, "clientId": "test.apps.googleusercontent.com"}
        edge = {**EDGE, "productId": "00000000-0000-0000-0000-000000000001"}
        with (
            patch("stores.curl_exchange", return_value="mock") as exchange,
            patch("providers.request", return_value=({"itemId": CHROME_ID}, {})) as calls,
            patch("stores.github") as gh,
            patch("stores.package") as pack,
        ):
            self.assertIn(
                "verified", stores.submit("chrome", "check", RELEASE, "", json.dumps(credentials))
            )
            self.assertIn("format", stores.submit("edge", "check", RELEASE, "", json.dumps(edge)))
            exchange.assert_called_once()
            self.assertEqual(exchange.call_args.args[0], "https://oauth2.googleapis.com/token")
            calls.assert_called_once()
            self.assertEqual(calls.call_args.args[0], "GET")
            self.assertTrue(calls.call_args.args[1].endswith(":fetchStatus"))
            gh.assert_not_called()
            pack.assert_not_called()
        for store, auth in [
            ("chrome", {**credentials, "refreshToken": "ya29.fake"}),
            ("edge", {**edge, "clientId": edge["productId"]}),
            ("edge", {**edge, "clientId": "client "}),
        ]:
            with (
                self.subTest(store=store),
                patch("providers.request") as api,
                self.assertRaises(DeliveryError),
            ):
                stores.submit(store, "check", RELEASE, "", json.dumps(auth))
            api.assert_not_called()

    def test_redirect_can_never_receive_credentials(self):
        sock = FakeSocket(302, "Found", b"")
        sock.response = sock.response.replace(
            b"Content-Length", b"Location: https://example.invalid/moved\r\nContent-Length"
        )
        with (
            patch("release.HTTPSConnection", return_value=sock.connection()) as connect,
            self.assertRaisesRegex(DeliveryError, "HTTP 302"),
        ):
            providers.chrome(CHROME, "1.4.1", b"pkg")
        self.assertEqual(connect.call_count, 1)


class EdgeOperationTests(unittest.TestCase):
    @staticmethod
    def accepted(operation):
        sock = FakeSocket(202, "Accepted", b"")
        sock.response = sock.response.replace(
            b"Content-Length:", b"Location: " + operation.encode() + b"\r\nContent-Length:"
        )
        return sock

    @staticmethod
    def done(operation, status="Succeeded"):
        return FakeSocket(200, "OK", json.dumps({"id": operation, "status": status}).encode())

    def test_both_operations_poll_accepted_status_without_replaying_writes(self):
        responses = [
            self.accepted("upload"),
            FakeSocket(202, "Accepted", b""),
            FakeSocket(202, "Accepted", b"processing"),
            self.done("upload", "InProgress"),
            self.done("upload"),
            self.accepted("publish"),
            FakeSocket(202, "Accepted", b'{"id":"publish","status":"InProgress"}'),
            self.done("publish"),
        ]
        with (
            patch("release.HTTPSConnection", side_effect=[r.connection() for r in responses]),
            patch("providers.time.sleep") as wait,
        ):
            self.assertEqual(providers.edge(EDGE, "1.4.1", b"zip"), "submitted")
        self.assertEqual(wait.call_count, 4)
        calls = [bytes(r.data).split(b" ", 2)[:2] for r in responses]
        self.assertEqual(
            [method for method, path in calls],
            [b"POST", b"GET", b"GET", b"GET", b"GET", b"POST", b"GET", b"GET"],
        )
        for _, path in calls[1:5]:
            self.assertTrue(path.endswith(b"/draft/package/operations/upload"))
        for _, path in calls[6:]:
            self.assertTrue(path.endswith(b"/submissions/operations/publish"))

    def test_accepted_never_substitutes_for_a_confirmed_result(self):
        for final in [
            self.done("other"),
            self.done("upload", "Failed"),
            FakeSocket(200, "OK", b""),
        ]:
            replies = [
                self.accepted("upload"),
                FakeSocket(202, "Accepted", b'{"id":"upload","status":"Succeeded"}'),
                final,
            ]
            with (
                patch(
                    "release.HTTPSConnection", side_effect=[r.connection() for r in replies]
                ) as connections,
                patch("providers.time.sleep"),
                self.assertRaises(DeliveryError),
            ):
                providers.edge(EDGE, "1.4.1", b"zip")
            self.assertEqual(connections.call_count, 3)

    def test_persistent_accepted_has_a_finite_wait(self):
        responses = [
            self.accepted("upload"),
            *[FakeSocket(202, "Accepted", b"") for _ in range(60)],
        ]
        with (
            patch("release.HTTPSConnection", side_effect=[r.connection() for r in responses]),
            patch("providers.time.sleep") as wait,
            self.assertRaisesRegex(DeliveryError, "still pending"),
        ):
            providers.edge(EDGE, "1.4.1", b"zip")
        self.assertEqual(wait.call_count, 59)
        self.assertTrue(all(bytes(r.data).startswith(b"GET ") for r in responses[1:]))


class ChromeSubmissionTests(unittest.TestCase):
    def test_chrome_rpc_error_reason_takes_precedence_and_never_echoes_metadata(self):
        scenarios = [
            (
                "PUBLISHER_CONDITION_NOT_MET",
                "NO_TWO_FACTOR_AUTH",
                "publisher requires two-step verification",
            ),
            ("PUBLISHER_CONDITION_NOT_MET", "private", "publisher action required"),
            ("INVALID_PACKAGE", "private", "invalid package"),
            ("NOT_UPDATEABLE", "private", "item cannot be updated"),
            ("private", "private", "store precondition not met"),
        ]
        for reason, condition, expected in scenarios:
            info = {
                "@type": "type.googleapis.com/google.rpc.ErrorInfo",
                "reason": reason,
                "metadata": {"publisherId": "private"},
            }
            problem = {
                "@type": "type.googleapis.com/google.rpc.PreconditionFailure",
                "violations": [{"type": condition, "description": "private"}],
            }
            failure = {
                "error": {
                    "code": 400,
                    "status": "FAILED_PRECONDITION",
                    "message": "private",
                    "details": [info, problem],
                }
            }
            upload = {"itemId": CHROME_ID, "crxVersion": "1.4.1", "uploadState": "SUCCEEDED"}
            sockets = [
                FakeSocket(200, "OK", json.dumps(upload).encode()),
                FakeSocket(400, "private", json.dumps(failure).encode()),
            ]
            with (
                self.subTest(reason=reason),
                patch("providers.chrome_access", return_value=({}, "/item", {})),
                patch(
                    "release.HTTPSConnection", side_effect=[s.connection() for s in sockets]
                ) as connect,
                self.assertRaises(DeliveryError) as err,
            ):
                providers.chrome(CHROME, "1.4.1", b"zip")
            self.assertEqual(str(err.exception), f"Chrome submit HTTP 400 ({expected})")
            self.assertEqual(connect.call_count, 2)
            self.assertTrue(sockets[1].data.startswith(b"POST /item:publish "))

    def test_read_only_check_and_submit_agree_about_existing_review(self):
        auth = {**CHROME, "clientId": "sample.apps.googleusercontent.com"}
        state = {
            "itemId": CHROME_ID,
            "submittedItemRevisionStatus": {
                "state": "PENDING_REVIEW",
                "distributionChannels": [{"crxVersion": "1.4.0"}],
            },
        }
        with (
            patch("stores.curl_exchange", return_value="fake"),
            patch("providers.request", return_value=(state, {})) as read,
            patch("stores.github") as receipt,
        ):
            result = stores.submit("chrome", "check", RELEASE, "token", json.dumps(auth))
            self.assertIn("in review", result)
            self.assertEqual(read.call_count, 1)
            self.assertEqual(read.call_args.args[0], "GET")
            receipt.assert_not_called()
        with (
            patch("providers.chrome_access", return_value=({}, "/item", state)),
            patch("providers.request") as write,
        ):
            self.assertEqual(providers.chrome(auth, "1.4.0", b"zip"), "already submitted")
            with self.assertRaisesRegex(DeliveryError, "pending"):
                providers.chrome(auth, "1.4.1", b"zip")
            write.assert_not_called()
