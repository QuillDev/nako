"""The owner's settings routes (routes/account.ts): passkeys, name, model picks, inbox, push, asset links.

Every request goes to both servers in the same order, so their portal.db copies move together.
Where a route's effect is only in the database (a push subscription), the rows are compared too.
"""

from __future__ import annotations

import base64
import json
import shutil
import sqlite3

from harness import HOST, Harness, Store, compare_http

ELSEWHERE = "https://elsewhere.example.test"
MOVED = f"http://{HOST}"
MONTH = 30 * 24 * 3600


def b64(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode()


def db(side):
    return sqlite3.connect(side.data / "portal.db")


def write(h, sql, rows=((),)):
    """The same fixture write on both sides' databases."""
    for side in (h.a, h.b):
        with db(side) as conn:
            conn.executemany(sql, rows)


def same_rows(h, name, sql):
    """The same stored rows on both sides."""
    found = []
    for side in (h.a, h.b):
        with db(side) as conn:
            found.append(conn.execute(sql).fetchall())
    h.result(name, [] if found[0] == found[1] else [f"rows: python {found[0]!r:.300} | front {found[1]!r:.300}"])


async def pair(h, name, method, path, cookies=None, **options):
    """One request per side, each with that side's own cookie (cookies: {side: token})."""
    answers = []
    for side in (h.a, h.b):
        headers = h.headers(cookie=cookies is None, **options.pop("header_options", {}))
        if cookies is not None:
            headers["Cookie"] = f"__Host-portal={cookies[side.name]}"
        answers.append(await h.call(side, method, path, headers=headers, **options))
    h.result(name, compare_http(*answers, native=h.native(method, path)))
    return answers


async def signed_out(h, method, path, **options):
    """Signed out, a stranger's cookie, the http cookie name, and (for writes) a bad and a moved origin."""
    await h.same(f"401 {method} {path} signed out", method, path, headers=h.headers(cookie=False), **options)
    await h.same(f"401 {method} {path} unknown login", method, path, headers=h.headers(cookie=False, extra={"Cookie": "__Host-portal=nope"}), **options)
    await h.same(f"401 {method} {path} with the http cookie name", method, path, headers=h.headers(cookie=False, extra={"Cookie": f"portal={h.login}"}), **options)
    if method == "POST":
        await h.same(f"403 {method} {path} bad origin", method, path, headers=h.headers(origin=ELSEWHERE), **options)
        await h.same(f"403 {method} {path} moved portal", method, path, headers=h.headers(origin=MOVED), **options)
        await h.same(f"403 {method} {path} no origin", method, path, headers=h.headers(origin=None), **options)
    else:
        await h.same(f"HEAD {path}", "HEAD", path, headers=h.headers(origin=None))
        await h.same(f"{method} {path} from another origin (reads aren't guarded)", method, path, headers=h.headers(origin=ELSEWHERE))


async def passkeys(h: Harness):
    # Earlier sign-ins stamped last_used_at at each server's own moment; pin them so lists compare.
    write(h, "UPDATE credentials SET last_used_at=1700000123.5 WHERE last_used_at IS NOT NULL")
    write(h, "UPDATE credentials SET last_used_at=1700000100 WHERE id=?", [(b"loose-passkey",)])
    await h.same("GET /api/passkeys", "GET", "/api/passkeys", headers=h.headers(origin=None))
    await signed_out(h, "GET", "/api/passkeys")
    cookies = {
        "quoted value": f'__Host-portal="{h.login}"',
        "among other cookies": f"a=1; __Host-portal={h.login}; b=2",
        "a later empty duplicate": f"__Host-portal={h.login}; __Host-portal=",
        "an earlier bad duplicate": f"__Host-portal=bad; __Host-portal={h.login}",
        "spaces around": f"  __Host-portal = {h.login} ;",
        "an invalid cookie before it": f"a b=c; __Host-portal={h.login}",
        "no value": "__Host-portal",
    }
    for name, value in cookies.items():
        await h.same(f"GET /api/passkeys cookie {name}", "GET", "/api/passkeys", headers=h.headers(cookie=False, origin=None, extra={"Cookie": value}))
    # Each check gets its own fresh login: a request renews the login it uses.
    for offset, name in ((MONTH - 60, "a login unused for 30 days less a minute"), (MONTH + 1, "a login unused past 30 days")):
        answers = []
        for side in (h.a, h.b):
            store = Store(side.data / "portal.db")
            token = store.start_login(h.key.credential_id)
            store.db.close()
            side.clock.write_text(str(offset))
            try:
                headers = h.headers(cookie=False, origin=None, extra={"Cookie": f"__Host-portal={token}"})
                answers.append(await h.call(side, "GET", "/api/passkeys", headers=headers))
            finally:
                side.clock.write_text("0")
        h.result(f"GET /api/passkeys {name}", compare_http(*answers, native=h.native("GET", "/api/passkeys")))


async def name(h: Harness):
    path = "/api/me/name"
    await signed_out(h, "POST", path, json={"name": "x"})
    cases = {
        "plain": {"name": "Robin"},
        "spaces squashed": {"name": "  Robin \t\n  of\u3000 Loxley  "},
        "39 characters": {"name": "a" * 39},
        "40 characters": {"name": "a" * 40},
        "41 characters": {"name": "a" * 41},
        "41 emoji": {"name": "\U0001f600" * 41},
        "cut after squashing": {"name": " ".join(["ab"] * 30)},
        "a number": {"name": 5},
        "a float": {"name": 1.0},
        "a big float": {"name": 1e300},
        "true": {"name": True},
        "false": {"name": False},
        "a list": {"name": [1, "a"]},
        "an object": {"name": {"a": None, "1": 2}},
        "null": {"name": None},
        "missing": {},
        "a lone surrogate": None,
    }
    for label, body in cases.items():
        data = b'{"name": "a\\ud800b"}' if body is None else None
        await h.same(f"POST {path} {label}", "POST", path, headers=h.headers(extra={"Content-Type": "application/json"}), **({"body": data} if data else {"json": body}))
        # Python's /api/me reads back what the front wrote.
        await h.same(f"GET /api/me after name {label}", "GET", "/api/me", headers=h.headers(origin=None))
    await h.same(f"500 POST {path} body a list", "POST", path, headers=h.headers(), json=["name"])
    await h.same(f"500 POST {path} body a string", "POST", path, headers=h.headers(), json="name")
    await h.same(f"400 POST {path} body not JSON", "POST", path, headers=h.headers(), body=b"{")
    await h.same(f"400 POST {path} empty body", "POST", path, headers=h.headers(), body=b"")


def preset(i, **change):
    return {"id": f"p{i}", "name": f"Preset {i}", "icon": "", "pick": {"provider": "acme", "model": "m1", "effort": "high", "speed": ""}, **change}


async def model_picks(h: Harness):
    picks, presets, favorites = "/api/model-picks", "/api/model-picks/presets", "/api/model-picks/favorites"
    await h.same(f"GET {picks} empty", "GET", picks, headers=h.headers(origin=None))
    await signed_out(h, "GET", picks)
    await signed_out(h, "POST", presets, json=preset(0))
    await signed_out(h, "POST", favorites, json={"provider": "acme", "model": "m1"})
    await signed_out(h, "POST", f"{presets}/p0/remove")

    good = {
        "plain": preset(1),
        "replaced by id": preset(1, name="Renamed", icon="\u2728"),
        "name padded": preset(2, name="  Padded  "),
        "name 40 characters": preset(3, name="n" * 40),
        "id 64 characters": preset(4, id="i" * 64),
        "icon 32 characters": preset(5, icon="i" * 32),
        "icon missing": {k: v for k, v in preset(6).items() if k != "icon"},
        "effort and speed missing": preset(7, pick={"provider": "acme", "model": "m1"}),
        "effort 40 characters": preset(8, pick={"provider": "acme", "model": "m1", "effort": "e" * 40, "speed": "s" * 40}),
        "provider 200 characters": preset(9, pick={"provider": "p" * 200, "model": "m" * 200}),
        "extra keys dropped": {**preset(10), "extra": 1, "pick": {**preset(10)["pick"], "extra": 2}},
        "id with a slash and unicode": preset(11, id="a/b \u00e9"),
        "astral name 40 characters": preset(12, name="\U0001f600" * 40),
    }
    bad = {
        "body a list": [preset(0)],
        "body null": None,
        "body a string": "x",
        "name missing": {k: v for k, v in preset(0).items() if k != "name"},
        "name not text": preset(0, name=5),
        "name blank": preset(0, name=" \t "),
        "name 41 characters": preset(0, name="n" * 41),
        "id missing": {k: v for k, v in preset(0).items() if k != "id"},
        "id blank": preset(0, id="  "),
        "id a number": preset(0, id=1),
        "id 65 characters": preset(0, id="i" * 65),
        "icon 33 characters": preset(0, icon="i" * 33),
        "icon null": preset(0, icon=None),
        "pick missing": {k: v for k, v in preset(0).items() if k != "pick"},
        "pick a list": preset(0, pick=["acme", "m1"]),
        "provider missing": preset(0, pick={"model": "m1"}),
        "provider blank": preset(0, pick={"provider": " ", "model": "m1"}),
        "provider 201 characters": preset(0, pick={"provider": "p" * 201, "model": "m1"}),
        "model 201 characters": preset(0, pick={"provider": "acme", "model": "m" * 201}),
        "model a number": preset(0, pick={"provider": "acme", "model": 1}),
        "effort 41 characters": preset(0, pick={"provider": "acme", "model": "m1", "effort": "e" * 41}),
        "effort null": preset(0, pick={"provider": "acme", "model": "m1", "effort": None}),
        "speed 41 characters": preset(0, pick={"provider": "acme", "model": "m1", "speed": "s" * 41}),
    }
    for label, body in good.items():
        await h.same(f"POST {presets} {label}", "POST", presets, headers=h.headers(), json=body)
    for label, body in bad.items():
        await h.same(f"400 POST {presets} {label}", "POST", presets, headers=h.headers(), json=body)
    await h.same(f"400 POST {presets} not JSON", "POST", presets, headers=h.headers(), body=b"{")
    await h.same(f"POST {presets} a float in a pick is refused", "POST", presets, headers=h.headers(extra={"Content-Type": "application/json"}), body=b'{"id": "f", "name": "f", "pick": {"provider": "acme", "model": 1.0}}')

    # Ids that only an exact unquote reaches: aiohttp keeps a bad UTF-8 escape as upper-case %XX.
    for body in (preset(20, id="%FF"), preset(21, id="a%b"), preset(22, id="\u00ff")):
        await h.same(f"POST {presets} id {body['id']!r}", "POST", presets, headers=h.headers(), json=body)
    for label, target in (("one", "p2"), ("unknown", "nope"), ("with an escaped slash", "a%2Fb%20%C3%A9"), ("bad UTF-8 escape", "%ff"), ("escaped percent", "a%25b")):
        await h.same(f"POST {presets}/{{id}}/remove {label}", "POST", f"{presets}/{target}/remove", headers=h.headers())

    # The 100-preset cap: fill to 99, then the 100th fits, the 101st doesn't, and replacing at 100 still works.
    count = len((await h.call(h.a, "GET", picks, headers=h.headers(origin=None)))[2].split(b'"pick"')) - 1
    for i in range(count, 99):
        for side in (h.a, h.b):
            await h.call(side, "POST", presets, headers=h.headers(), json=preset(100 + i))
    await h.same(f"GET {picks} with 99 presets", "GET", picks, headers=h.headers(origin=None))
    await h.same(f"POST {presets} the 100th", "POST", presets, headers=h.headers(), json=preset(900))
    await h.same(f"400 POST {presets} the 101st", "POST", presets, headers=h.headers(), json=preset(901))
    await h.same(f"POST {presets} replacing at 100", "POST", presets, headers=h.headers(), json=preset(900, name="Still fits"))

    route = {"provider": "acme", "model": "m1"}
    tuned = {**route, "effort": "low", "speed": "fast"}
    good = {
        "star": route,
        "star tuned": tuned,
        "star tuned, speed missing": {**route, "effort": "low"},
        "unstar": route,
        "unstar tuned, keys in another order": {"speed": "fast", "effort": "low", "model": "m1", "provider": "acme"},
        "star with an extra key dropped": {**route, "model": "m2", "extra": 1},
        "star with effort 40 characters": {**route, "effort": "e" * 40},
    }
    bad = {
        "body null": None,
        "body a list": [route],
        "body a list holding 'effort'": ["effort"],
        "body a string holding 'effort'": "effort",
        "body false": False,
        "provider missing": {"model": "m1"},
        "model blank": {"provider": "acme", "model": ""},
        "effort null": {**route, "effort": None},
        "effort 41 characters": {**route, "effort": "e" * 41},
        "speed a number": {**route, "effort": "", "speed": 1},
    }
    for label, body in good.items():
        await h.same(f"POST {favorites} {label}", "POST", favorites, headers=h.headers(), json=body)
    for label, body in bad.items():
        await h.same(f"400 POST {favorites} {label}", "POST", favorites, headers=h.headers(), json=body)
    await h.same(f"500 POST {favorites} body a number", "POST", favorites, headers=h.headers(), json=5)
    count = (await h.call(h.a, "GET", picks, headers=h.headers(origin=None)))[2].split(b'"favorites"')[1].count(b'"provider"')
    for i in range(count, 99):
        for side in (h.a, h.b):
            await h.call(side, "POST", favorites, headers=h.headers(), json={"provider": "acme", "model": f"f{i}"})
    await h.same(f"POST {favorites} the 100th", "POST", favorites, headers=h.headers(), json={"provider": "acme", "model": "last"})
    await h.same(f"400 POST {favorites} the 101st", "POST", favorites, headers=h.headers(), json={"provider": "acme", "model": "over"})
    await h.same(f"POST {favorites} unstar at 100", "POST", favorites, headers=h.headers(), json={"provider": "acme", "model": "last"})
    await h.same(f"GET {picks} at the end", "GET", picks, headers=h.headers(origin=None))
    # Stored values Python wrote by hand: a list that isn't presets, read back as stored.
    write(h, "INSERT OR REPLACE INTO meta (key, value) VALUES ('model_presets', '[{\"id\": \"x\", \"n\": 1.0}]')")
    await h.same(f"GET {picks} stored as Python left it", "GET", picks, headers=h.headers(origin=None))
    await h.same(f"POST {presets}/x/remove from a hand-written list", "POST", f"{presets}/x/remove", headers=h.headers())
    write(h, "INSERT OR REPLACE INTO meta (key, value) VALUES ('model_presets', '[{\"no id\": 1}]')")
    await h.same(f"500 POST {presets}/x/remove when a stored preset has no id", "POST", f"{presets}/x/remove", headers=h.headers())
    write(h, "DELETE FROM meta WHERE key='model_presets'")


async def inbox(h: Harness):
    await h.same("GET /api/inbox empty", "GET", "/api/inbox", headers=h.headers(origin=None))
    await signed_out(h, "GET", "/api/inbox")
    rows = [(f"chat-{i % 3}", f"message {i} \u00e9 \U0001f600 \"q\"\n", 1_700_000_000 + i + (0.25 if i % 2 else 0)) for i in range(199)]
    write(h, "INSERT INTO inbox (chat, text, created_at) VALUES (?, ?, ?)", rows)
    await h.same("GET /api/inbox 199 rows", "GET", "/api/inbox", headers=h.headers(origin=None))
    write(h, "INSERT INTO inbox (chat, text, created_at) VALUES ('portal:x', '', 1700001000)")
    await h.same("GET /api/inbox 200 rows", "GET", "/api/inbox", headers=h.headers(origin=None))
    write(h, "INSERT INTO inbox (chat, text, created_at) VALUES ('portal:y', 'newest', 1700001001.5)")
    await h.same("GET /api/inbox 201 rows (newest 200)", "GET", "/api/inbox", headers=h.headers(origin=None))


async def push(h: Harness):
    await h.same("GET /api/push/key", "GET", "/api/push/key", headers=h.headers(origin=None))
    await signed_out(h, "GET", "/api/push/key")
    path = "/api/push/subscribe"
    keys = {"p256dh": "BPkey", "auth": "secret"}
    await signed_out(h, "POST", path, json={"endpoint": "https://push.example.test/1", "keys": keys})
    good = {
        "plain": {"endpoint": "https://push.example.test/1", "keys": keys},
        "same endpoint again, new keys": {"endpoint": "https://push.example.test/1", "keys": {"p256dh": "other", "auth": "a2"}},
        "upper-case scheme": {"endpoint": "HTTPS://push.example.test/2", "keys": keys},
        "keys that aren't text": {"endpoint": "https://push.example.test/3", "keys": {"p256dh": 1.0, "auth": {"a": [1, True, None]}}},
        "a number key": {"endpoint": "https://push.example.test/4", "keys": {"p256dh": 5, "auth": True}},
        "extra keys dropped": {"endpoint": "https://push.example.test/5", "keys": {**keys, "x": 1}, "more": 2},
        "unicode endpoint": {"endpoint": "https://p\u00fcsh.example.test/\u00e9", "keys": keys},
        "IPv6 endpoint": {"endpoint": "https://[::1]:8443/x", "keys": keys},
    }
    bad = {
        "endpoint missing": {"keys": keys},
        "endpoint null": {"endpoint": None, "keys": keys},
        "endpoint a number": {"endpoint": 5, "keys": keys},
        "endpoint http": {"endpoint": "http://push.example.test/1", "keys": keys},
        "endpoint with no scheme": {"endpoint": "push.example.test/1", "keys": keys},
        "endpoint with a broken IPv6 host": {"endpoint": "https://[::1/x", "keys": keys},
        "endpoint with a bad bracketed host": {"endpoint": "https://[zz]/x", "keys": keys},
        "endpoint whose host breaks under NFKC": {"endpoint": "https://a\u2100b.example.test/x", "keys": keys},
        "keys missing": {"endpoint": "https://push.example.test/1"},
        "keys null": {"endpoint": "https://push.example.test/1", "keys": None},
        "keys an empty list": {"endpoint": "https://push.example.test/1", "keys": []},
        "keys empty": {"endpoint": "https://push.example.test/1", "keys": {}},
        "p256dh missing": {"endpoint": "https://push.example.test/1", "keys": {"auth": "a"}},
        "p256dh empty": {"endpoint": "https://push.example.test/1", "keys": {"p256dh": "", "auth": "a"}},
        "auth missing": {"endpoint": "https://push.example.test/1", "keys": {"p256dh": "k"}},
        "auth zero": {"endpoint": "https://push.example.test/1", "keys": {"p256dh": "k", "auth": 0}},
        "auth false": {"endpoint": "https://push.example.test/1", "keys": {"p256dh": "k", "auth": False}},
        "body null": None,
    }
    for label, body in good.items():
        await h.same(f"POST {path} {label}", "POST", path, headers=h.headers(), json=body)
    for label, body in bad.items():
        status = "500" if body is None else "400"
        await h.same(f"{status} POST {path} {label}", "POST", path, headers=h.headers(), json=body)
    for label, body in (("keys a list", {"endpoint": "https://push.example.test/1", "keys": [1]}), ("keys a string", {"endpoint": "https://push.example.test/1", "keys": "k"}), ("body a list", [1])):
        await h.same(f"500 POST {path} {label}", "POST", path, headers=h.headers(), json=body)
    await h.same(f"400 POST {path} not JSON", "POST", path, headers=h.headers(), body=b"nope")
    await h.same(f"POST {path} lone surrogate in a key", "POST", path, headers=h.headers(extra={"Content-Type": "application/json"}), body=b'{"endpoint": "https://push.example.test/9", "keys": {"p256dh": "\\udc00", "auth": "a"}}')
    await h.same(f"400 POST {path} lone surrogate in the endpoint", "POST", path, headers=h.headers(extra={"Content-Type": "application/json"}), body=b'{"endpoint": "https://push.example.test/\\udc00", "keys": {"p256dh": "k", "auth": "a"}}')
    same_rows(h, "push subscriptions stored alike", "SELECT endpoint, keys_json FROM push_subscriptions ORDER BY endpoint")


async def assetlinks(h: Harness):
    path = "/.well-known/assetlinks.json"
    await h.same(f"GET {path}", "GET", path, headers=h.headers(cookie=False, origin=None))
    await h.same(f"HEAD {path}", "HEAD", path, headers=h.headers(cookie=False, origin=None))
    await h.same(f"GET {path} signed in, from another origin", "GET", path, headers=h.headers(origin=ELSEWHERE))


def publish(h, kind, manifest, files=()):
    """The same release folder on both sides: a manifest (bytes, or JSON), and files of given sizes."""
    for side in (h.a, h.b):
        folder = side.root / kind
        shutil.rmtree(folder, ignore_errors=True)
        folder.mkdir()
        if manifest is not None:
            raw = manifest if isinstance(manifest, bytes) else json.dumps(manifest).encode()
            (folder / f"{kind}-release.json").write_bytes(raw)
        for name, size in files:
            (folder / name).write_bytes(b"\0" * size)


async def releases(h: Harness):
    android, desktop = "/api/android/release", "/api/desktop/release"
    for path in (android, desktop):
        await h.same(f"404 GET {path} with no folder", "GET", path, headers=h.headers(origin=None))
        await signed_out(h, "GET", path)
    sha = "ab" * 32
    good = {"versionCode": 7, "versionName": "1.2.3", "sha256": sha, "sizeBytes": 10}
    cases = {
        "published": (good, [("nako.apk", 10)]),
        "extra keys ignored": ({**good, "x": 1}, [("nako.apk", 10)]),
        "bool size counts as an int": ({**good, "sizeBytes": True}, [("nako.apk", 1)]),
        "version code true": ({**good, "versionCode": True}, [("nako.apk", 10)]),
        "apk missing": (good, []),
        "apk a byte short": (good, [("nako.apk", 9)]),
        "apk a byte over": (good, [("nako.apk", 11)]),
        "version code 0": ({**good, "versionCode": 0}, [("nako.apk", 10)]),
        "version code 1": ({**good, "versionCode": 1}, [("nako.apk", 10)]),
        "version code a float": ({**good, "versionCode": 7.0}, [("nako.apk", 10)]),
        "version code text": ({**good, "versionCode": "7"}, [("nako.apk", 10)]),
        "version name empty": ({**good, "versionName": ""}, [("nako.apk", 10)]),
        "version name a number": ({**good, "versionName": 1}, [("nako.apk", 10)]),
        "sha upper-case": ({**good, "sha256": "AB" * 32}, [("nako.apk", 10)]),
        "sha 63 characters": ({**good, "sha256": sha[:63]}, [("nako.apk", 10)]),
        "sha 65 characters": ({**good, "sha256": sha + "a"}, [("nako.apk", 10)]),
        "size a float": ({**good, "sizeBytes": 10.0}, [("nako.apk", 10)]),
        "size as text": ({**good, "sizeBytes": "10"}, [("nako.apk", 10)]),
        "every key missing": ({}, [("nako.apk", 10)]),
        "a key missing": ({k: v for k, v in good.items() if k != "sha256"}, [("nako.apk", 10)]),
        "manifest a list": ([good], [("nako.apk", 10)]),
        "manifest not JSON": (b"{", [("nako.apk", 10)]),
        "manifest not UTF-8": (b'{"versionName": "\xff"}', [("nako.apk", 10)]),
        "no manifest": (None, [("nako.apk", 10)]),
    }
    for label, (manifest, files) in cases.items():
        publish(h, "android", manifest, files)
        await h.same(f"GET {android} {label}", "GET", android, headers=h.headers(origin=None))
    await h.same(f"HEAD {android} published", "HEAD", android, headers=h.headers(origin=None))

    linux = {"file": "nako.AppImage", "signature": "sig", "sizeBytes": 5}
    good = {"version": "1.2.3", "platforms": {"linux-x86_64": linux}}
    cases = {
        "published": (good, [("nako.AppImage", 5)]),
        "every platform": ({"version": "0.0.1", "platforms": {
            "linux-aarch64": {**linux, "file": "nako-arm.tar.gz"}, "windows-x86_64": {**linux, "file": "nako-setup.exe"},
            "darwin-aarch64": {**linux, "file": "nako_mac.tar.gz"}, "linux-x86_64": linux}},
            [("nako.AppImage", 5), ("nako-arm.tar.gz", 5), ("nako-setup.exe", 5), ("nako_mac.tar.gz", 5)]),
        "one platform's file missing": ({"version": "1.2.3", "platforms": {"linux-x86_64": linux, "windows-x86_64": {**linux, "file": "nako.exe"}}}, [("nako.AppImage", 5)]),
        "file a byte short": (good, [("nako.AppImage", 4)]),
        "version with a trailing newline": ({**good, "version": "1.2.3\n"}, [("nako.AppImage", 5)]),
        "version with Arabic digits": ({**good, "version": "\u0661.2.3"}, [("nako.AppImage", 5)]),
        "version two parts": ({**good, "version": "1.2"}, [("nako.AppImage", 5)]),
        "version a number": ({**good, "version": 1}, [("nako.AppImage", 5)]),
        "platforms a list": ({**good, "platforms": [linux]}, [("nako.AppImage", 5)]),
        "unknown platform": ({**good, "platforms": {"linux-riscv": linux}}, [("nako.AppImage", 5)]),
        "platform with a trailing newline": ({**good, "platforms": {"linux-x86_64\n": linux}}, [("nako.AppImage", 5)]),
        "entry a list": ({**good, "platforms": {"linux-x86_64": [linux]}}, [("nako.AppImage", 5)]),
        "file outside the pattern": ({**good, "platforms": {"linux-x86_64": {**linux, "file": "other.AppImage"}}}, [("other.AppImage", 5)]),
        "file with a path": ({**good, "platforms": {"linux-x86_64": {**linux, "file": "nako/../x.exe"}}}, []),
        "file with unicode": ({**good, "platforms": {"linux-x86_64": {**linux, "file": "nako\u00e9.exe"}}}, [("nako\u00e9.exe", 5)]),
        "file name with a trailing newline": ({**good, "platforms": {"linux-x86_64": {**linux, "file": "nako.exe\n"}}}, [("nako.exe\n", 5)]),
        "signature empty": ({**good, "platforms": {"linux-x86_64": {**linux, "signature": ""}}}, [("nako.AppImage", 5)]),
        "signature a number": ({**good, "platforms": {"linux-x86_64": {**linux, "signature": 1}}}, [("nako.AppImage", 5)]),
        "size missing": ({**good, "platforms": {"linux-x86_64": {"file": "nako.AppImage", "signature": "s"}}}, [("nako.AppImage", 5)]),
        "size a float": ({**good, "platforms": {"linux-x86_64": {**linux, "sizeBytes": 5.0}}}, [("nako.AppImage", 5)]),
        "size as text": ({**good, "platforms": {"linux-x86_64": {**linux, "sizeBytes": "5"}}}, [("nako.AppImage", 5)]),
        "size null, empty file": ({**good, "platforms": {"linux-x86_64": {**linux, "sizeBytes": None}}}, [("nako.AppImage", 0)]),
        "version missing": ({"platforms": good["platforms"]}, [("nako.AppImage", 5)]),
        "manifest not JSON": (b"nope", [("nako.AppImage", 5)]),
        "no manifest": (None, [("nako.AppImage", 5)]),
    }
    for label, (manifest, files) in cases.items():
        publish(h, "desktop", manifest, files)
        await h.same(f"GET {desktop} {label}", "GET", desktop, headers=h.headers(origin=None))
    await h.same(f"HEAD {desktop} last case", "HEAD", desktop, headers=h.headers(origin=None))


async def removal(h: Harness):
    """Removing a passkey ends its logins on the next request; the one you're signed in with stays."""
    tokens = {}
    for side in (h.a, h.b):
        store = Store(side.data / "portal.db")
        tokens[side.name] = store.start_login(b"rsa-passkey")
        store.db.close()
    rsa = b64(b"rsa-passkey")
    await pair(h, "GET /api/passkeys signed in with the second passkey", "GET", "/api/passkeys", cookies=tokens, header_options={"origin": None})
    await pair(h, "400 the second passkey can't remove itself", "POST", f"/api/passkeys/{rsa}/remove", cookies=tokens)
    await h.same("POST /api/passkeys/{id}/remove the second passkey", "POST", f"/api/passkeys/{rsa}/remove", headers=h.headers())
    for method, path in (("GET", "/api/passkeys"), ("GET", "/api/inbox"), ("GET", "/api/model-picks"), ("POST", "/api/me/name")):
        await pair(h, f"401 {method} {path} with the removed passkey's login", method, path, cookies=tokens, **({"json": {"name": "x"}} if method == "POST" else {}))
    same_rows(h, "the removed passkey's logins are gone", "SELECT count(*) FROM logins WHERE credential_id=X'7273612d706173736b6579'")

    # A login whose passkey row is gone (removed by another writer) is refused even with its login row left.
    orphan = {}
    for side in (h.a, h.b):
        store = Store(side.data / "portal.db")
        orphan[side.name] = store.start_login(b"loose-passkey")
        store.db.close()
    await pair(h, "GET /api/passkeys signed in with the loose passkey", "GET", "/api/passkeys", cookies=orphan, header_options={"origin": None})
    write(h, "DELETE FROM credentials WHERE id=?", [(b"loose-passkey",)])
    await pair(h, "401 GET /api/passkeys when the login's passkey row is gone", "GET", "/api/passkeys", cookies=orphan, header_options={"origin": None})

    # Down to one passkey: every other one removed, then the last (the one signed in with) can't go.
    with db(h.a) as conn:
        others = [row[0] for row in conn.execute("SELECT id FROM credentials WHERE id<>?", (h.key.credential_id,))]
    for credential in others:
        await h.same(f"POST /api/passkeys/{{id}}/remove {credential[:20]!r}", "POST", f"/api/passkeys/{b64(credential)}/remove", headers=h.headers())
    await h.same("GET /api/passkeys with one passkey left", "GET", "/api/passkeys", headers=h.headers(origin=None))
    await h.same("400 POST /api/passkeys/{id}/remove the last passkey", "POST", f"/api/passkeys/{b64(h.key.credential_id)}/remove", headers=h.headers())
    await h.same("GET /api/passkeys still signed in after refusing the last", "GET", "/api/passkeys", headers=h.headers(origin=None))


async def run(h: Harness):
    await passkeys(h)
    await name(h)
    await model_picks(h)
    await inbox(h)
    await push(h)
    await assetlinks(h)
    await releases(h)
    await removal(h)
