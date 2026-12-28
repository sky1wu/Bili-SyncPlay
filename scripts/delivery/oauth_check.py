"""Independent Chrome refresh check for the read-only workflow job."""

import json
import subprocess

from release import DeliveryError, require


def curl_exchange(url, fields, errors):
    # curl reads the fields from a pipe. Neither command-line arguments nor
    # the child environment contain the secret or the runner credentials.
    lines = []
    for name, value in fields.items():
        require(value.isascii() and value.isprintable(), "invalid OAuth form field")
        lines.append("data-urlencode = " + json.dumps(f"{name}={value}"))
    try:
        response = subprocess.run(
            [
                "/usr/bin/curl",
                "--disable",
                "--silent",
                "--proto",
                "=https",
                "--max-time",
                "25",
                "--max-filesize",
                "65536",
                "--write-out",
                r"\n%{response_code}",
                "--config",
                "-",
                url,
            ],
            input=("\n".join(lines) + "\n").encode("ascii"),
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            timeout=30,
            env={},
        )
        require(response.returncode == 0, "Chrome OAuth check transport error")
        body, sep, status = response.stdout.rpartition(b"\n")
        require(
            sep and len(body) <= 65536 and len(status) == 3 and status.isdigit(),
            "invalid OAuth check response",
        )
        code = int(status)
        if code != 200:
            message = f"Chrome OAuth check HTTP {code}"
            try:
                error = json.loads(body)
                hint = errors.get(error.get("error"))
                if error.get("error") == "invalid_grant" and error.get("error_description") in (
                    "Token has been expired or revoked.",
                    "Token has been revoked.",
                ):
                    hint = "refresh token expired or revoked"
                if error.get("error_subtype") == "invalid_rapt":
                    hint = "Google reauthentication required"
                if hint:
                    message += " (" + hint + ")"
            except (ValueError, AttributeError, TypeError):
                pass
            raise DeliveryError(message)
        token = json.loads(body)["access_token"]
        require(
            isinstance(token, str) and token and not any(c.isspace() for c in token),
            "invalid OAuth access token",
        )
        return token
    except DeliveryError:
        raise
    except Exception:
        raise DeliveryError("Chrome OAuth check transport or response error") from None
