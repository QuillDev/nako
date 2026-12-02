"""Adding a passkey (routes/signup.ts): setup links, signed-in adds, the label cut, used links.

Every request goes to both servers in the same order, so their portal.db copies move together.
The new owner's WebAuthn user id is random and not normalized, so the one case that makes it
checks its shape and that it was stored; every other case runs with a fixed id.
"""

from __future__ import annotations

import base64
import hashlib
import json
import re
import sqlite3

from harness import HOST, ORIGIN, Authenticator, Harness, assertion, compare_http, ec, hashes

ELSEWHERE = "https://elsewhere.example.test"
SETUP_TTL = 3600
OPTIONS, FINISH = "/api/register/options", "/api/register/finish"


def b64(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode()


def db(side):
    return sqlite3.connect(side.data / "portal.db")


def write(h, sql, rows=((),)):
    for side in (h.a, h.b):
        with db(side) as conn:
            conn.executemany(sql, rows)


def same_rows(h, name, sql):
    found = []
    for side in (h.a, h.b):
        with db(side) as conn:
            found.append(conn.execute(sql).fetchall())
    h.result(name, [] if found[0] == found[1] else [f"rows: python {found[0]!r:.300} | front {found[1]!r:.300}"])


def setup_link(h, token, *, expires_in=SETUP_TTL):
    """A setup link as serve.py makes one, with a token known here, on both sides."""
    write(h, "INSERT INTO setup_links (token_hash, expires_at) VALUES (?, strftime('%s','now') + ?)", [(hashlib.sha256(token.encode()).hexdigest(), expires_in)])


def headers(h, signed_in, origin=ORIGIN, cookie=None):
    out = h.headers(cookie=signed_in, origin=origin)
    if cookie is not None:
        out["Cookie"] = cookie
    return out


async def both(h, name, run, *, native=True):
    """`run(side)` on each side in turn; its answers must match."""
    answers = [await run(side) for side in (h.a, h.b)]
    if isinstance(answers[0], list):
        diffs = [d for pair in zip(*answers, strict=True) for d in compare_http(*pair, native=native)]
    else:
        diffs = compare_http(*answers, native=native)
    h.result(name, diffs)
    return answers


async def ceremony(h, side, path, *, signed_in, body=None, at=0):
    status, _, raw = await h.call(side, "POST", path, headers=headers(h, signed_in), json=body if body is not None else {})
    assert status == 200, raw
    if at:
        side.clock.write_text(str(at))
    return json.loads(raw)


def registration(key, options, **change):
    key.count = 0
    return {"challenge_id": options["challenge_id"], "credential": {**key.create(options), **change}}


async def register(h, name, *, options_body=None, signed_in=True, finish_signed_in=None, label=..., key=None, change=None, at=0):
    """Options then finish on each side; the finish answers must match."""
    key = key or Authenticator(rp_id=HOST, origin=ORIGIN)
    finish_signed_in = signed_in if finish_signed_in is None else finish_signed_in

    async def run(side):
        options = await ceremony(h, side, OPTIONS, signed_in=signed_in, body=options_body, at=at)
        try:
            payload = registration(key, options, **(change or {}))
            if label is not ...:
                payload["label"] = label
            return await h.call(side, "POST", FINISH, headers=headers(h, finish_signed_in), json=payload)
        finally:
            side.clock.write_text("0")
    await both(h, name, run)
    return key


async def register_options(h: Harness):
    # A fixed owner id first, so the options answers compare byte for byte.
    write(h, "INSERT OR REPLACE INTO meta (key, value) VALUES ('user_id', '\"cGFyaXR5LW93bmVyLWlk\"')")
    await h.same("POST /api/register/options signed in", "POST", OPTIONS, headers=h.headers(), json={})
    await h.same("POST /api/register/options signed in, setup ignored", "POST", OPTIONS, headers=h.headers(), json={"setup": "nope"})
    await h.same("403 POST /api/register/options signed out, no setup link", "POST", OPTIONS, headers=h.headers(cookie=False), json={})
    await h.same("403 POST /api/register/options signed out, unknown setup link", "POST", OPTIONS, headers=h.headers(cookie=False), json={"setup": "nope"})
    await h.same("403 POST /api/register/options signed out, empty setup link", "POST", OPTIONS, headers=h.headers(cookie=False), json={"setup": ""})
    await h.same("403 POST /api/register/options signed out, setup an empty list", "POST", OPTIONS, headers=h.headers(cookie=False), json={"setup": []})
    await h.same("500 POST /api/register/options signed out, setup a number", "POST", OPTIONS, headers=h.headers(cookie=False), json={"setup": 5})
    await h.same("403 POST /api/register/options unknown login", "POST", OPTIONS, headers=headers(h, False, cookie="__Host-portal=nope"), json={})
    await h.same("403 POST /api/register/options with the http cookie name", "POST", OPTIONS, headers=headers(h, False, cookie=f"portal={h.login}"), json={})
    setup_link(h, "link-live")
    await h.same("POST /api/register/options signed out with a setup link", "POST", OPTIONS, headers=h.headers(cookie=False), json={"setup": "link-live"})
    setup_link(h, "link-expired", expires_in=-1)
    await h.same("403 POST /api/register/options expired setup link", "POST", OPTIONS, headers=h.headers(cookie=False), json={"setup": "link-expired"})
    for label, origin in (("bad origin", ELSEWHERE), ("moved portal", f"http://{HOST}"), ("no origin", None)):
        await h.same(f"403 POST /api/register/options {label}", "POST", OPTIONS, headers=h.headers(origin=origin), json={})
    await h.same("400 POST /api/register/options not JSON", "POST", OPTIONS, headers=h.headers(), body=b"{")
    await h.same("500 POST /api/register/options JSON list", "POST", OPTIONS, headers=h.headers(), json=[])
    await h.same("GET /api/register/options", "GET", OPTIONS, headers=h.headers(origin=None))

    # No owner id yet: the first ceremony makes one, stores it and offers it.
    write(h, "DELETE FROM meta WHERE key='user_id'")
    diffs = []
    for side in (h.a, h.b):
        offered = json.loads((await h.call(side, "POST", OPTIONS, headers=h.headers(), json={}))[2])["publicKey"]["user"]["id"]
        with db(side) as conn:
            stored = json.loads(conn.execute("SELECT value FROM meta WHERE key='user_id'").fetchone()[0])
        if stored != offered or not re.fullmatch(r"[A-Za-z0-9_-]{22}", offered):
            diffs.append(f"{side.name}: offered {offered!r}, stored {stored!r}")
    h.result("POST /api/register/options makes the owner id once, 16 random bytes", diffs)
    write(h, "INSERT OR REPLACE INTO meta (key, value) VALUES ('user_id', '\"cGFyaXR5LW93bmVyLWlk\"')")


async def register_finish(h: Harness):
    await register(h, "POST /api/register/finish signed in adds a passkey", label="laptop")
    setup_link(h, "link-one")
    await register(h, "POST /api/register/finish with a setup link, signed out", options_body={"setup": "link-one"}, signed_in=False, label="first")
    await h.same("403 POST /api/register/options setup link already used", "POST", OPTIONS, headers=h.headers(cookie=False), json={"setup": "link-one"})
    await register(h, "403 POST /api/register/finish started signed in, finished signed out", finish_signed_in=False)
    await register(h, "POST /api/register/finish started with a setup link, finished signed in", options_body={"setup": "link-live"}, signed_in=False, finish_signed_in=True)
    await h.same("403 POST /api/register/options the link the signed-in finish used up", "POST", OPTIONS, headers=h.headers(cookie=False), json={"setup": "link-live"})

    # Two ceremonies on one link: the first to finish takes it.
    setup_link(h, "link-twice")
    first, second = Authenticator(rp_id=HOST, origin=ORIGIN), Authenticator(rp_id=HOST, origin=ORIGIN)

    async def twice(side):
        a, b = [await ceremony(h, side, OPTIONS, signed_in=False, body={"setup": "link-twice"}) for _ in range(2)]
        return [await h.call(side, "POST", FINISH, headers=h.headers(cookie=False), json=registration(key, o)) for key, o in ((first, a), (second, b))]
    await both(h, "403 POST /api/register/finish second ceremony on a used setup link", twice)

    # The link expires between options and finish.
    setup_link(h, "link-lapsing")

    async def lapsing(side):
        options = await ceremony(h, side, OPTIONS, signed_in=False, body={"setup": "link-lapsing"})
        with db(side) as conn:
            conn.execute("UPDATE setup_links SET expires_at=expires_at-? WHERE token_hash=?", (SETUP_TTL + 1, hashlib.sha256(b"link-lapsing").hexdigest()))
        return await h.call(side, "POST", FINISH, headers=h.headers(cookie=False), json=registration(Authenticator(rp_id=HOST, origin=ORIGIN), options))
    await both(h, "403 POST /api/register/finish setup link expired after options", lapsing)

    # The label: missing, empty, not a string, and around its 60-character cut (counted in code points).
    for name, label in (("no label", ...), ("empty label", ""), ("label 5", 5), ("label false", False), ("label a list", [1]),
                        ("59 chars", "a" * 59), ("60 chars", "b" * 60), ("61 chars", "c" * 61), ("61 emoji", "\U0001f600" * 61)):
        await register(h, f"POST /api/register/finish {name}", label=label)
    same_rows(h, "stored passkey labels", "SELECT label FROM credentials ORDER BY rowid")

    # The same passkey twice: the insert fails after a setup link was spent.
    key = await register(h, "POST /api/register/finish a passkey to register again")
    setup_link(h, "link-dup")
    await register(h, "500 POST /api/register/finish the same passkey again", options_body={"setup": "link-dup"}, signed_in=False, key=key)
    await h.same("403 POST /api/register/options the link the failed insert used up", "POST", OPTIONS, headers=h.headers(cookie=False), json={"setup": "link-dup"})

    # Ceremony expiry: 300 seconds.
    await register(h, "POST /api/register/finish after 290 seconds", at=290)
    await register(h, "400 POST /api/register/finish after 301 seconds", at=301)
    # The registration check itself refuses (its every refusal is in auth/register.test.ts).
    await register(h, "400 POST /api/register/finish client data from another origin", change={"clientDataJSON": b64(json.dumps({"type": "webauthn.create", "challenge": "x", "origin": ELSEWHERE}).encode())})
    await register(h, "400 POST /api/register/finish no attestation", change={"attestationObject": ""})

    async def body_case(name, build, signed_in=True):
        async def run(side):
            options = await ceremony(h, side, OPTIONS, signed_in=True)
            return await h.call(side, "POST", FINISH, headers=h.headers(cookie=signed_in), json=build(options))
        await both(h, f"POST /api/register/finish {name}", run)

    await body_case("400 no credential", lambda o: {"challenge_id": o["challenge_id"]})
    await body_case("500 credential a list", lambda o: {"challenge_id": o["challenge_id"], "credential": [1]})
    await body_case("500 credential a string", lambda o: {"challenge_id": o["challenge_id"], "credential": "abc"})
    await body_case("400 clientDataJSON null", lambda o: registration(Authenticator(rp_id=HOST, origin=ORIGIN), o, clientDataJSON=None))
    await body_case("400 unknown challenge", lambda o: {"challenge_id": "gone", "credential": {}})
    await body_case("400 challenge id a number", lambda o: {"challenge_id": 5, "credential": {}})
    await h.same("400 POST /api/register/finish empty object", "POST", FINISH, headers=h.headers(), json={})
    await h.same("400 POST /api/register/finish not JSON", "POST", FINISH, headers=h.headers(), body=b"{")
    await h.same("500 POST /api/register/finish JSON list", "POST", FINISH, headers=h.headers(), json=[])
    for label, origin in (("bad origin", ELSEWHERE), ("moved portal", f"http://{HOST}"), ("no origin", None)):
        await h.same(f"403 POST /api/register/finish {label}", "POST", FINISH, headers=h.headers(origin=origin), json={})

    # Replayed: a finished ceremony is gone.
    key = Authenticator(rp_id=HOST, origin=ORIGIN)

    async def replay(side):
        options = await ceremony(h, side, OPTIONS, signed_in=True)
        payload = registration(key, options)
        return [await h.call(side, "POST", FINISH, headers=h.headers(), json=payload) for _ in range(2)]
    await both(h, "400 POST /api/register/finish replayed", replay)
    same_rows(h, "passkeys after registration", "SELECT id, label, cose_key FROM credentials ORDER BY rowid")
    same_rows(h, "setup links left", "SELECT token_hash FROM setup_links ORDER BY token_hash")


async def crossed_ceremonies(h: Harness):
    """One table of ceremonies: a sign-in one can't finish a registration, nor the reverse, and the wrong try spends it."""
    key = h.key

    async def login_into_register(side):
        options = await ceremony(h, side, "/api/login/options", signed_in=False)
        wrong = await h.call(side, "POST", FINISH, headers=h.headers(), json=registration(Authenticator(rp_id=HOST, origin=ORIGIN), options))
        right = await h.call(side, "POST", "/api/login/finish", headers=h.headers(cookie=False), json={"challenge_id": options["challenge_id"], "credential": key.get(options, count=50_000)})
        return [wrong, right]
    await both(h, "400 a sign-in ceremony can't finish a registration, and is spent by the try", login_into_register)

    async def register_into_login(side):
        options = await ceremony(h, side, OPTIONS, signed_in=True)
        signed = assertion(options, credential_id=key.credential_id, sign=lambda m: key.key.sign(m, ec.ECDSA(hashes.SHA256())), count=60_000)
        wrong = await h.call(side, "POST", "/api/login/finish", headers=h.headers(cookie=False), json=signed)
        right = await h.call(side, "POST", FINISH, headers=h.headers(), json=registration(Authenticator(rp_id=HOST, origin=ORIGIN), options))
        return [wrong, right]
    await both(h, "400 a registration ceremony can't finish a sign-in, and is spent by the try", register_into_login)


async def run(h: Harness):
    await register_options(h)
    await register_finish(h)
    await crossed_ceremonies(h)
