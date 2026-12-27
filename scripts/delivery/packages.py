"""Prepare store inputs from a verified release, without running the tag's code."""

import base64
import hashlib
import io
import json
import re
import shlex
import subprocess
from pathlib import PurePosixPath
from urllib.parse import urlsplit
from urllib.request import urlopen
from zipfile import ZIP_DEFLATED, ZipFile

from release import REPO, DeliveryError, require

CHROME_ID = "lbmckljnginagfabglpfdepofoglfdkj"
FIREFOX_ID = "bili-syncplay@bilibili-tools.local"
LIMIT = 12 * 1024 * 1024


def download(url):
    # Public release redirects to GitHub's CDN. No auth headers on this request.
    try:
        with urlopen(url, timeout=40) as response:
            return response.read(LIMIT + 1)
    except Exception:
        raise DeliveryError("release download failed") from None


def package(release, store):
    firefox = store == "firefox"
    suffix = "firefox.zip" if firefox else "chrome.zip"
    name = f"bili-syncplay-extension-{release.tag}-{suffix}"
    assets = [a for a in release.assets if a["name"] == name and a["state"] == "uploaded"]
    require(len(assets) == 1, "missing or ambiguous release package")
    asset = assets[0]
    require(0 < asset["size"] <= LIMIT, "unexpected release package size")
    raw = download(f"https://github.com/{REPO}/releases/download/{release.tag}/{name}")
    digest = hashlib.sha256(raw).hexdigest()
    require(
        len(raw) == asset["size"] and asset["digest"] == "sha256:" + digest,
        "release package integrity check failed",
    )
    with ZipFile(io.BytesIO(raw)) as source:
        entries = source.infolist()
        require(
            len(entries) == len(set(source.namelist()))
            and sum(i.file_size for i in entries) <= LIMIT,
            "invalid ZIP entries",
        )
        for entry in entries:
            path = PurePosixPath(entry.filename)
            require(
                not path.is_absolute()
                and ".." not in path.parts
                and "\\" not in entry.filename
                and (entry.external_attr >> 28) != 10,
                "invalid ZIP path",
            )
        manifest = json.loads(source.read("manifest.json"))
        require(
            manifest["version"] == release.version and manifest["manifest_version"] == 3,
            "wrong extension version",
        )
        if firefox:
            require(
                "key" not in manifest
                and manifest["browser_specific_settings"]["gecko"]["id"] == FIREFOX_ID
                and manifest["background"]["scripts"] == ["background.js"],
                "wrong Firefox package",
            )
            return raw, digest
        key = base64.b64decode(manifest["key"], validate=True)
        item = "".join(chr(97 + int(c, 16)) for c in hashlib.sha256(key).hexdigest()[:32])
        require(
            item == CHROME_ID and manifest["background"]["service_worker"] == "background.js",
            "wrong Chrome package",
        )
        if store == "chrome":
            return raw, digest

        require(store == "edge", "unknown store")
        del manifest["key"]
        buf = io.BytesIO()
        with ZipFile(buf, "w", compression=ZIP_DEFLATED) as output:
            for entry in entries:
                content = source.read(entry)
                if entry.filename == "manifest.json":
                    content = json.dumps(manifest, indent=2, ensure_ascii=False).encode()
                output.writestr(entry, content)
        edge = buf.getvalue()
        return edge, hashlib.sha256(edge).hexdigest()


def firefox_source(release, archive):
    # The endpoint is already part of the public binary. Never include a
    # signing credential, checkout metadata, or an untracked working file.
    with ZipFile(io.BytesIO(archive)) as z:
        match = re.search(rb'var DEFAULT_SERVER_URL = true \? ("[^"]+") :', z.read("background.js"))
        require(match, "cannot reproduce Firefox build configuration")
        server = json.loads(match[1])
        parsed = urlsplit(server)
        require(
            parsed.scheme == "wss"
            and parsed.hostname
            and not parsed.username
            and not parsed.password,
            "missing public Firefox server URL",
        )
    data = subprocess.check_output(
        ["git", "archive", "--format=zip", release.sha], timeout=40, stderr=subprocess.DEVNULL
    )
    buf = io.BytesIO(data)
    with ZipFile(buf, "a", compression=ZIP_DEFLATED) as source:
        require(
            json.loads(source.read("package.json"))["version"] == release.version
            and "BUILD-FIREFOX.md" not in source.namelist(),
            "wrong Firefox source version",
        )
        guide = (
            f"# Reproduce Bili-SyncPlay {release.version}\n\n"
            f"Source commit `{release.sha}`. Run from this directory on Linux with Node.js 22.22+ and npm 10.\n\n"
            "```sh\nnpm ci\n"
            f"BILI_SYNCPLAY_DEFAULT_SERVER_URL={shlex.quote(server)} npm run build:extension:firefox\n"
            "```\n\nCompare the files in `extension/dist-firefox` with the unpacked Firefox ZIP.\n"
        )
        source.writestr("BUILD-FIREFOX.md", guide)
    return buf.getvalue()
