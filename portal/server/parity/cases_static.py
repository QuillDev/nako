"""The web app's files and the app downloads: `/{path}`, `/android/nako.apk`, `/desktop/{file}`.

Both servers serve one made-up web root, and each side's release folders get the same files with
the same mtime, so a file's stat (ETag, Last-Modified) is the same on both. Paths go out exactly as written here: the
client doesn't clean `..`, `%2e` or backslashes, so each server sees what a browser could send.
"""

import email.utils
import gzip
import hashlib
import json
import os
import shutil

import aiohttp
from harness import KNOWN_DIFFERENCES, ORIGIN, compare_http
from yarl import URL

BIG = 3 * 1024 * 1024 + 7
# One fixed mtime with nanoseconds, so ETags carry a fraction and Last-Modified rounds up.
MTIME = 1_700_000_000_123_456_789
WHOLE = 1_700_000_000
STATIC = {}


def build(h):
    """The web root both servers serve (named in harness.py), and the same release files in each side's folders."""
    web = h.a.root.parent / "web"
    outside = h.a.root.parent / "outside"
    for folder in (web / "assets", web / "docs", web / "docs.d", web / "nako", outside):
        folder.mkdir(parents=True, exist_ok=True)
    files = {
        "index.html": b"<!doctype html><title>made-up app</title>\n",
        "assets/app-1a2b3c.js": b"console.log('made up');\n",
        "assets/app-1a2b3c.css": b"body{color:red}\n" * 50,
        "theme.js": b"/* theme */\n",
        "early.js": b"/* early */\n",
        "sw.js": b"self.addEventListener('fetch', () => {});\n",
        "manifest.webmanifest": b'{"name": "made up"}\n',
        "favicon.png": b"\x89PNG\r\n\x1a\n" + bytes(64),
        "nako/sticker.webp": b"RIFF\x00\x00\x00\x00WEBP",
        "empty.txt": b"",
        "big.bin": bytes(range(256)) * (BIG // 256) + b"x" * (BIG % 256),
        "my file \u00e9\u2603.txt": b"unicode name\n",
        "data.xyz": b"unknown extension\n",
        "notes.MD": b"# upper-case extension\n",
        "bundle.tgz": b"\x1f\x8b fake",
        "archive.tar.gz": b"\x1f\x8b fake",
        "noext": b"no extension\n",
        ".env": b"SECRET=made-up\n",
        "docs/readme.txt": b"inside a folder\n",
        "a\\..\\b.txt": b"a file named with backslashes\n",
        "x%41.txt": b"percent in the name\n",
        "script.js": b"plain\n",
        "script.js.gz": gzip.compress(b"plain\n", mtime=0),
        "script.js.br": b"fake brotli\n",
        "style.css": b"only gzip\n",
        "style.css.gz": gzip.compress(b"only gzip\n", mtime=0),
    }
    for name, data in files.items():
        (web / name).write_bytes(data)
    (outside / "secret.txt").write_bytes(b"outside the web root\n")
    (outside / "secret").write_bytes(b"outside, no extension\n")
    (web / "escape.txt").symlink_to(outside / "secret.txt")
    (web / "escape").symlink_to(outside / "secret")
    (web / "escape-dir").symlink_to(outside, target_is_directory=True)
    (web / "inside.txt").symlink_to(web / "docs" / "readme.txt")
    (web / "loop.txt").symlink_to(web / "loop.txt")
    (web / "dangling.txt").symlink_to(h.a.root.parent / "nothing-here")
    os.mkfifo(web / "pipe.txt")
    locked = web / "locked.txt"
    locked.write_bytes(b"no read permission\n")
    locked.chmod(0)
    # A compressed sibling that isn't a regular file: a symlink to one, and a folder.
    (web / "linked.js").write_bytes(b"linked plain\n")
    (web / "linked.js.gz").symlink_to(web / "script.js.gz")
    (web / "folder.js").write_bytes(b"folder plain\n")
    (web / "folder.js.gz").mkdir()
    for path in web.rglob("*"):
        if not path.is_symlink() and path.name != "pipe.txt":
            os.utime(path, ns=(MTIME, MTIME))
    # A whole-second mtime, so If-Modified-Since can name it exactly.
    (web / "whole.js").write_bytes(b"whole second\n")
    os.utime(web / "whole.js", ns=(WHOLE * 10**9, WHOLE * 10**9))
    apk = bytes(range(256)) * 40
    for side in (h.a, h.b):
        for kind in ("android", "desktop"):
            shutil.rmtree(side.root / kind, ignore_errors=True)
            (side.root / kind).mkdir()
        (side.root / "android" / "nako.apk").write_bytes(apk)
        for name in ("nako-1.2.3.AppImage", "nako-setup.exe", "nako-mac.tar.gz", "nako-other.AppImage"):
            (side.root / "desktop" / name).write_bytes(name.encode() * 10)
        for path in (*(side.root / "android").iterdir(), *(side.root / "desktop").iterdir()):
            os.utime(path, ns=(MTIME, MTIME))
    STATIC.update(web=web, outside=outside, apk=apk)


def write_both(h, kind, name, data):
    """A release manifest written alike on both sides."""
    for side in (h.a, h.b):
        path = side.root / kind / name
        (path.write_bytes if isinstance(data, bytes) else path.write_text)(data)


def android_manifest(**change):
    apk = STATIC["apk"]
    data = {"versionCode": 7, "versionName": "1.2.3", "sha256": hashlib.sha256(apk).hexdigest(), "sizeBytes": len(apk), **change}
    return json.dumps({k: v for k, v in data.items() if v is not ...})


def desktop_manifest(version="1.2.3", **platforms):
    def entry(name):
        return {"file": name, "signature": "sig", "sizeBytes": len(name.encode() * 10)}
    base = {"linux-x86_64": entry("nako-1.2.3.AppImage"), "windows-x86_64": entry("nako-setup.exe"), "darwin-aarch64": entry("nako-mac.tar.gz")}
    return json.dumps({"version": version, "platforms": {**base, **platforms}})


class Static:
    def __init__(self, h):
        self.h = h

    async def raw(self, side, method, path, headers):
        url = URL(side.url + path, encoded=True)
        try:
            async with self.h.http.request(method, url, headers=headers) as response:
                return response.status, response.raw_headers, await response.read()
        except aiohttp.ServerDisconnectedError:
            # aiohttp drops the connection with no answer when FileResponse raises after the handler returned.
            return "disconnected", (), b""

    async def same(self, name, path, *, method="GET", cookie=False, origin=None, extra=None):
        headers = self.h.headers(cookie=cookie, origin=origin, extra=extra)
        answers = [await self.raw(side, method, path, headers) for side in (self.h.a, self.h.b)]
        case = f"{method} {name}"
        self.h.result(case, compare_http(*answers, native=self.h.native(method, path.split("?")[0]), method=method))
        if case in KNOWN_DIFFERENCES:
            # A known difference is only allowed while both answers stay inside the web root.
            inside = {path.read_bytes() for path in STATIC["web"].rglob("*") if path.is_file() and os.access(path, os.R_OK)}
            outside = [side for side, (_, _, body) in zip(("python", "front"), answers, strict=True) if body and body not in inside and body != b"404: Not Found"]
            self.h.result(f"{case}: both answers from inside the web root", [f"{side} served a file from outside the web root" for side in outside])
        return answers

    async def both(self, name, path, **options):
        """GET and HEAD of the same request."""
        for method in ("GET", "HEAD"):
            await self.same(name, path, method=method, **options)


def etag(path):
    st = path.stat()
    return f'"{st.st_mtime_ns:x}-{st.st_size:x}"'


async def named_routes_win(s):
    """With the catch-all native, a native /api route and a forwarded one still answer as themselves (JSON, not the app page)."""
    for name, path in (("native", "/api/providers"), ("forwarded", "/api/me")):
        answers = await s.same(f"a {name} /api route beside the catch-all", path, cookie=True)
        types = [{k.decode().lower(): v.decode() for k, v in headers}.get("content-type", "") for _, headers, _ in answers]
        s.h.result(f"GET a {name} /api route answers JSON, not the app page", [] if all(t.startswith("application/json") for t in types) else [f"content types: {types}"])


async def run(h):
    build(h)
    s = Static(h)
    await named_routes_win(s)
    await web_files(s)
    await traversal(s)
    await conditionals(s)
    await ranges(s)
    await downloads(s)


async def web_files(s):
    """Each kind of file the app serves: its type, length, cache rule, and the app page fallback."""
    paths = {
        "the app page": "/",
        "index.html": "/index.html",
        "a hashed asset (immutable)": "/assets/app-1a2b3c.js",
        "a hashed stylesheet": "/assets/app-1a2b3c.css",
        "a head script (theme.js)": "/theme.js",
        "a head script (early.js)": "/early.js",
        "the service worker": "/sw.js",
        "the manifest": "/manifest.webmanifest",
        "the icon": "/favicon.png",
        "a file in a subfolder": "/nako/sticker.webp",
        "an empty file": "/empty.txt",
        f"a {BIG} byte file": "/big.bin",
        "a name with spaces and unicode": "/my%20file%20%C3%A9%E2%98%83.txt",
        "an unknown extension": "/data.xyz",
        "an upper-case extension": "/notes.MD",
        "a .tgz (suffix map)": "/bundle.tgz",
        "a .tar.gz": "/archive.tar.gz",
        "a file with no extension": "/noext",
        "an unknown route without a dot (app page)": "/settings/profile",
        "an unknown file with a dot (404)": "/missing.js",
        "an unknown asset (404)": "/assets/missing-123.js",
        "a query string": "/assets/app-1a2b3c.js?v=1",
        "theme.js in a subfolder (no-cache)": "/docs/../nako/../theme.js",
        "a percent-encoded letter": "/%61ssets/app-1a2b3c.js",
        "%2F inside the path": "/assets%2Fapp-1a2b3c.js",
        "%2F in a desktop-looking path": "/desktop%2Fnako-setup.exe",
        "%25 in the name": "/x%2541.txt",
        "invalid UTF-8 escape": "/%ff.txt",
        "invalid UTF-8 escape, no dot": "/%ff",
        "a truncated UTF-8 escape": "/%e2%98.txt",
        "an /api path no route names": "/api/no-such-thing",
    }
    for name, path in paths.items():
        await s.both(name, path)
    await s.same("signed in, the app page", "/", cookie=True)
    for name, extra in {
        "gzip accepted: the .gz sibling": {"Accept-Encoding": "gzip"},
        "br and gzip accepted: the .br sibling": {"Accept-Encoding": "gzip, br"},
        "upper-case GZIP accepted": {"Accept-Encoding": "GZIP"},
        "identity only": {"Accept-Encoding": "identity"},
    }.items():
        await s.both(f"/script.js, {name}", "/script.js", extra=extra)
    await s.both("/style.css, br accepted but only a .gz sibling", "/style.css", extra={"Accept-Encoding": "br"})
    await s.both("/linked.js, gzip accepted, the .gz a symlink", "/linked.js", extra={"Accept-Encoding": "gzip"})
    await s.both("/folder.js, gzip accepted, the .gz a folder", "/folder.js", extra={"Accept-Encoding": "gzip"})
    await s.both("/style.css, gzip accepted", "/style.css", extra={"Accept-Encoding": "gzip"})
    await s.both("the app page, gzip accepted (no sibling)", "/", extra={"Accept-Encoding": "gzip"})
    for method in ("POST", "PUT", "DELETE", "OPTIONS", "PATCH"):
        await s.same(f"/index.html ({method}, same origin)", "/index.html", method=method, origin=ORIGIN)
    await s.same("/index.html (POST, bad origin)", "/index.html", method="POST", origin="https://elsewhere.example.test")
    await s.same("/index.html (POST, no Origin)", "/index.html", method="POST")


async def traversal(s):
    """Every way out of the web root: each answers as Python answers it."""
    web = STATIC["web"]
    paths = {
        "..": "/../../../etc/passwd",
        ".. to a file with a dot": "/../../../etc/hostname.txt",
        ".. that comes back in": "/docs/../index.html",
        ".. out and back in": f"/../../../..{web}/theme.js",
        ".. after a file name with a dot": "/index.html/..",
        ".. after a folder with a dot": "/docs.d/..",
        "a trailing dot segment": "/index.html/.",
        "encoded %2e%2e": "/%2e%2e/%2e%2e/etc/passwd",
        "encoded %2E%2E with a dot name": "/%2E%2E/%2E%2E/etc/hostname.txt",
        "mixed .%2e": "/.%2e/.%2e/etc/passwd",
        "encoded slash ..%2f": "/..%2f..%2fetc%2fpasswd",
        "double-encoded %252e%252e": "/%252e%252e/%252e%252e/etc/passwd",
        "double-encoded with a dot name": "/%252e%252e/secret.txt",
        "a backslash file that exists": "/a%5C..%5Cb.txt",
        "raw backslashes": "/docs\\..\\index.html",
        "raw backslashes, no dot": "/docs\\..\\noext",
        "encoded backslashes": "/%5c..%5c..%5cetc%5cpasswd",
        "a NUL": "/index%00.html",
        "a NUL, no dot": "/index%00",
        "a NUL after ..": "/../x%00",
        "an absolute path": "//etc/passwd",
        "an absolute path with a dot": "//etc/hostname.txt",
        "an absolute path into the web root": f"/{web}/theme.js",
        "an absolute path to the outside file": f"/{STATIC['outside']}/secret.txt",
        "a symlink out of the web root": "/escape.txt",
        "a symlink out, no dot": "/escape",
        "a folder symlinked out": "/escape-dir/secret.txt",
        "a symlink that stays inside": "/inside.txt",
        "a symlink loop": "/loop.txt",
        "a dangling symlink": "/dangling.txt",
        "a directory": "/docs",
        "a directory with a trailing slash": "/docs/",
        "a directory with a dot": "/docs.d",
        "the assets directory": "/assets",
        "a dotfile": "/.env",
        "a named pipe": "/pipe.txt",
        "a file with no read permission": "/locked.txt",
        "a long path": "/" + "a" * 5000,
        "a long name with a dot": "/" + "a" * 300 + ".js",
    }
    for name, path in paths.items():
        await s.both(f"traversal: {name}", path)


async def conditionals(s):
    """If-None-Match, If-Modified-Since, If-Match, If-Unmodified-Since and If-Range."""
    web = STATIC["web"]
    tag = etag(web / "assets" / "app-1a2b3c.js")
    mtime = (web / "assets" / "app-1a2b3c.js").stat().st_mtime
    at = email.utils.formatdate(int(mtime), usegmt=True)
    after = email.utils.formatdate(int(mtime) + 1, usegmt=True)
    before = email.utils.formatdate(int(mtime) - 1, usegmt=True)
    path = "/assets/app-1a2b3c.js"
    cases = {
        "If-None-Match, the ETag": {"If-None-Match": tag},
        "If-None-Match, weak form": {"If-None-Match": "W/" + tag},
        "If-None-Match, *": {"If-None-Match": "*"},
        "If-None-Match, in a list": {"If-None-Match": f'"other", {tag}'},
        "If-None-Match, another tag": {"If-None-Match": '"other"'},
        "If-None-Match, unquoted": {"If-None-Match": tag.strip('"')},
        "If-None-Match, garbage before the tag": {"If-None-Match": f"x, {tag}"},
        "If-None-Match, garbage after the tag": {"If-None-Match": f"{tag}, x"},
        "If-None-Match, empty": {"If-None-Match": ""},
        "If-Modified-Since, the mtime second": {"If-Modified-Since": at},
        "If-Modified-Since, a second later": {"If-Modified-Since": after},
        "If-Modified-Since, a second earlier": {"If-Modified-Since": before},
        "If-Modified-Since, RFC 850 form": {"If-Modified-Since": "Wednesday, 15-Nov-23 00:00:00 GMT"},
        "If-Modified-Since, asctime form": {"If-Modified-Since": "Wed Nov 15 00:00:00 2023"},
        "If-Modified-Since, two-digit year": {"If-Modified-Since": "Wed, 15 Nov 99 00:00:00 GMT"},
        "If-Modified-Since, a zone offset": {"If-Modified-Since": "Wed, 15 Nov 2023 00:00:00 +0500"},
        "If-Modified-Since, malformed": {"If-Modified-Since": "yesterday"},
        "If-Modified-Since, 31 February": {"If-Modified-Since": "Fri, 31 Feb 2023 00:00:00 GMT"},
        "If-Modified-Since, year 9999": {"If-Modified-Since": "Fri, 31 Dec 9999 23:59:59 GMT"},
        "If-Modified-Since, year 10000": {"If-Modified-Since": "Fri, 01 Jan 10000 00:00:00 GMT"},
        "If-Modified-Since, hour 24": {"If-Modified-Since": "Wed, 15 Nov 2023 24:00:00 GMT"},
        "If-Modified-Since, a year past a C int": {"If-Modified-Since": "Wed, 15 Nov 2147483648 00:00:00 GMT"},
        "If-Modified-Since, a year one under a C int": {"If-Modified-Since": "Wed, 15 Nov 2147483647 00:00:00 GMT"},
        "If-None-Match wins over If-Modified-Since": {"If-None-Match": '"other"', "If-Modified-Since": after},
        "both matching": {"If-None-Match": tag, "If-Modified-Since": after},
        "If-Match, the ETag": {"If-Match": tag},
        "If-Match, another tag": {"If-Match": '"other"'},
        "If-Match, weak form": {"If-Match": "W/" + tag},
        "If-Match, *": {"If-Match": "*"},
        "If-Unmodified-Since, earlier": {"If-Unmodified-Since": before},
        "If-Unmodified-Since, later": {"If-Unmodified-Since": after},
        "If-Unmodified-Since with a matching If-Match": {"If-Match": tag, "If-Unmodified-Since": before},
        "If-Range, later date": {"Range": "bytes=0-3", "If-Range": after},
        "If-Range, earlier date": {"Range": "bytes=0-3", "If-Range": before},
        "If-Range, an ETag (not a date)": {"Range": "bytes=0-3", "If-Range": tag},
    }
    for name, extra in cases.items():
        await s.both(f"conditional: {name}", path, extra=extra)
    exact = email.utils.formatdate(WHOLE, usegmt=True)
    await s.both("conditional: If-Modified-Since exactly the mtime", "/whole.js", extra={"If-Modified-Since": exact})
    await s.both("conditional: If-Modified-Since a second before the mtime", "/whole.js", extra={"If-Modified-Since": email.utils.formatdate(WHOLE - 1, usegmt=True)})
    await s.both("conditional: If-Modified-Since 31 February after the mtime", path, extra={"If-Modified-Since": "Thu, 31 Feb 2030 00:00:00 GMT"})
    await s.both("conditional: If-Modified-Since 30 April after the mtime", path, extra={"If-Modified-Since": "Tue, 30 Apr 2030 00:00:00 GMT"})
    await s.both("conditional: If-Modified-Since 31 April after the mtime", path, extra={"If-Modified-Since": "Wed, 31 Apr 2030 00:00:00 GMT"})
    await s.both("conditional: If-None-Match on the app fallback", "/settings", extra={"If-None-Match": etag(web / "index.html")})
    await s.both("conditional: If-None-Match on the service worker", "/sw.js", extra={"If-None-Match": etag(web / "sw.js")})


async def ranges(s):
    """Range requests on a 4,096-byte-plus file, an empty file and the big file."""
    path = "/assets/app-1a2b3c.css"
    size = (STATIC["web"] / "assets" / "app-1a2b3c.css").stat().st_size
    cases = {
        "single": "bytes=0-9",
        "single in the middle": "bytes=100-199",
        "the last byte": f"bytes={size - 1}-{size - 1}",
        "end one under the size": f"bytes=0-{size - 2}",
        "end at the size": f"bytes=0-{size - 1}",
        "end over the size": f"bytes=0-{size}",
        "start at the size (416)": f"bytes={size}-",
        "start one under the size": f"bytes={size - 1}-",
        "start over the size": f"bytes={size + 1}-{size + 5}",
        "open-ended": "bytes=10-",
        "suffix": "bytes=-10",
        "suffix of the whole size": f"bytes=-{size}",
        "suffix over the size": f"bytes=-{size + 1}",
        "suffix of zero": "bytes=-0",
        "multi": "bytes=0-1,3-4",
        "start after end": "bytes=5-4",
        "start equal to end": "bytes=5-5",
        "no numbers": "bytes=-",
        "another unit": "items=0-1",
        "upper-case unit": "BYTES=0-1",
        "spaces": "bytes= 0-1",
        "negative start": "bytes=--1",
        "garbage": "nonsense",
        "empty": "",
        "a huge start": "bytes=99999999999999999999999-",
        "a huge end": "bytes=0-99999999999999999999999",
        "over 4,300 digits": "bytes=" + "1" * 4301 + "-",
        "a start of 4,300 digits": "bytes=" + "0" * 4299 + "5-",
        "a start of 4,301 digits": "bytes=" + "0" * 4300 + "5-",
        "an end of 4,300 digits": "bytes=0-" + "0" * 4299 + "5",
        "an end of 4,301 digits": "bytes=0-" + "0" * 4300 + "5",
        "non-ASCII digits": "bytes=\u0661-\u0662",
    }
    for name, value in cases.items():
        await s.both(f"range: {name}", path, extra={"Range": value})
    await s.both("range: on an empty file", "/empty.txt", extra={"Range": "bytes=0-"})
    await s.both("range: suffix on an empty file", "/empty.txt", extra={"Range": "bytes=-5"})
    await s.both("range: the tail of the big file", "/big.bin", extra={"Range": f"bytes={BIG - 1000}-"})
    await s.both("range: the middle of the big file", "/big.bin", extra={"Range": "bytes=1000000-2000000"})
    await s.both("range: on the gzip sibling", "/script.js", extra={"Range": "bytes=0-3", "Accept-Encoding": "gzip"})
    await s.both("range: on the app fallback", "/settings", extra={"Range": "bytes=0-3"})


async def downloads(s):
    """The Android APK and desktop files: signed in only, and only what the release manifest lists."""
    h = s.h
    android = h.a.root / "android"
    await s.both("apk: no manifest", "/android/nako.apk", cookie=True)
    write_both(h, "android", "android-release.json", android_manifest())
    await s.both("apk: published", "/android/nako.apk", cookie=True)
    await s.both("apk: signed out", "/android/nako.apk")
    await s.both("apk: a login that isn't ours", "/android/nako.apk", extra={"Cookie": "__Host-portal=not-a-login"})
    await s.both("apk: the plain-HTTP cookie name", "/android/nako.apk", extra={"Cookie": f"portal={s.h.login}"})
    await s.both("apk: the cookie twice, ours last", "/android/nako.apk", extra={"Cookie": f"__Host-portal=x; __Host-portal={s.h.login}"})
    await s.both("apk: the cookie twice, ours first", "/android/nako.apk", extra={"Cookie": f"__Host-portal={s.h.login}; __Host-portal=x"})
    await s.both("apk: the cookie quoted", "/android/nako.apk", extra={"Cookie": f'__Host-portal="{s.h.login}"'})
    await s.both("apk: range", "/android/nako.apk", cookie=True, extra={"Range": "bytes=0-99"})
    await s.both("apk: If-None-Match", "/android/nako.apk", cookie=True, extra={"If-None-Match": etag(android / "nako.apk")})
    await s.same("apk: POST (no such route)", "/android/nako.apk", method="POST", cookie=True, origin=ORIGIN)
    size = len(STATIC["apk"])
    refusals = {
        "not JSON": "{",
        "a list": "[]",
        "versionCode missing": android_manifest(versionCode=...),
        "versionName missing": android_manifest(versionName=...),
        "sha256 missing": android_manifest(sha256=...),
        "sizeBytes missing": android_manifest(sizeBytes=...),
        "versionCode 0": android_manifest(versionCode=0),
        "versionCode 1": android_manifest(versionCode=1),
        "versionCode -1": android_manifest(versionCode=-1),
        "versionCode a string": android_manifest(versionCode="7"),
        "versionCode a float": android_manifest(versionCode=7.0),
        "versionCode true": android_manifest(versionCode=True),
        "versionName empty": android_manifest(versionName=""),
        "versionName a number": android_manifest(versionName=1),
        "sha256 upper-case": android_manifest(sha256="A" * 64),
        "sha256 63 characters": android_manifest(sha256="a" * 63),
        "sha256 65 characters": android_manifest(sha256="a" * 65),
        "sha256 not a string": android_manifest(sha256=5),
        "sizeBytes one under": android_manifest(sizeBytes=size - 1),
        "sizeBytes one over": android_manifest(sizeBytes=size + 1),
        "sizeBytes a float": android_manifest(sizeBytes=float(size)),
        "sizeBytes a string": android_manifest(sizeBytes=str(size)),
        "invalid UTF-8": b'{"versionCode": 7, "x": "\xff"}',
    }
    for name, text in refusals.items():
        write_both(h, "android", "android-release.json", text)
        await s.same(f"apk refused: {name}", "/android/nako.apk", cookie=True)
    write_both(h, "android", "android-release.json", android_manifest())
    for side in (h.a, h.b):
        (side.root / "android" / "nako.apk").rename(side.root / "android" / "moved.apk")
    await s.same("apk refused: the APK missing", "/android/nako.apk", cookie=True)
    for side in (h.a, h.b):
        (side.root / "android" / "moved.apk").rename(side.root / "android" / "nako.apk")

    await s.both("desktop: no manifest", "/desktop/nako-setup.exe", cookie=True)
    write_both(h, "desktop", "desktop-release.json", desktop_manifest())
    for name in ("nako-1.2.3.AppImage", "nako-setup.exe", "nako-mac.tar.gz"):
        await s.both(f"desktop: {name}", f"/desktop/{name}", cookie=True)
    await s.both("desktop: signed out", "/desktop/nako-setup.exe")
    await s.both("desktop: a file the manifest doesn't list", "/desktop/nako-other.AppImage", cookie=True)
    await s.both("desktop: the manifest itself", "/desktop/desktop-release.json", cookie=True)
    await s.both("desktop: ..", "/desktop/..", cookie=True)
    await s.both("desktop: encoded ..", "/desktop/%2e%2e", cookie=True)
    await s.both("desktop: encoded slash", "/desktop/..%2fandroid%2fnako.apk", cookie=True)
    await s.both("desktop: no file name", "/desktop/", cookie=True)
    await s.both("desktop: a range", "/desktop/nako-setup.exe", cookie=True, extra={"Range": "bytes=-5"})
    other = {"file": "nako-other.AppImage", "signature": "sig", "sizeBytes": len(b"nako-other.AppImage" * 10)}
    refusals = {
        "not JSON": "{",
        "version missing": json.dumps({"platforms": {}}),
        "platforms missing": json.dumps({"version": "1.2.3"}),
        "version 1.2": desktop_manifest(version="1.2"),
        "version 1.2.3.4": desktop_manifest(version="1.2.3.4"),
        "version v1.2.3": desktop_manifest(version="v1.2.3"),
        "version with a trailing newline": desktop_manifest(version="1.2.3\n"),
        "version with Arabic-Indic digits": desktop_manifest(version="\u0661.\u0662.\u0663"),
        "version a number": json.dumps({"version": 1, "platforms": {}}),
        "platforms a list": json.dumps({"version": "1.2.3", "platforms": []}),
        "platforms empty": json.dumps({"version": "1.2.3", "platforms": {}}),
        "an unknown platform lists the file": desktop_manifest(**{"linux-riscv": other}),
        "a platform with a newline lists the file": desktop_manifest(**{"linux-aarch64\n": other}),
        "a platform entry that's a list": desktop_manifest(**{"linux-aarch64": [other]}),
        "a second platform lists the file": desktop_manifest(**{"linux-aarch64": other}),
        "a file name not nako*": desktop_manifest(**{"linux-aarch64": {**other, "file": "other.AppImage"}}),
        "a file name with a path": desktop_manifest(**{"linux-aarch64": {**other, "file": "../desktop/nako-other.AppImage"}}),
        "an empty signature": desktop_manifest(**{"linux-aarch64": {**other, "signature": ""}}),
        "sizeBytes one under": desktop_manifest(**{"linux-aarch64": {**other, "sizeBytes": other["sizeBytes"] - 1}}),
        "sizeBytes one over": desktop_manifest(**{"linux-aarch64": {**other, "sizeBytes": other["sizeBytes"] + 1}}),
        "sizeBytes a float": desktop_manifest(**{"linux-aarch64": {**other, "sizeBytes": float(other["sizeBytes"])}}),
        "sizeBytes true": desktop_manifest(**{"linux-aarch64": {**other, "sizeBytes": True}}),
    }
    for name, text in refusals.items():
        write_both(h, "desktop", "desktop-release.json", text)
        await s.same(f"desktop, nako-other.AppImage: {name}", "/desktop/nako-other.AppImage", cookie=True)
        await s.same(f"desktop, nako-setup.exe: {name}", "/desktop/nako-setup.exe", cookie=True)
    write_both(h, "desktop", "desktop-release.json", desktop_manifest())
