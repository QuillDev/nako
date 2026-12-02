"""Settings > Providers (routes/providers.ts): the list, and starting or cancelling an account sign-in.

Each route is a call to the agent, so the fake agent on both sides gets the same providers and the
link frames each one saw are compared after every request. Keys and sign-in codes must never come back.
"""

from __future__ import annotations

from harness import HOST, Harness, compare_http

ELSEWHERE = "https://elsewhere.example.test"
KEY = "sk-parity-not-a-real-key-7731"
ROWS = [
    {"slug": "openrouter", "label": "OpenRouter", "description": "unified API", "kind": "key", "command": "", "env_var": "OPENROUTER_API_KEY", "env_vars": ["OPENROUTER_API_KEY"], "signup_url": "https://keys.example.test"},
    {"slug": "codex", "label": "Codex", "description": "a plan", "kind": "signin", "command": "", "env_var": "", "env_vars": [], "signup_url": ""},
    {"slug": "claude-sub", "label": "Claude", "description": "", "kind": "cli", "command": "", "env_var": "", "env_vars": [], "signup_url": ""},
    {"slug": "device", "label": "Device Co", "description": "", "kind": "cli", "command": "", "env_var": "", "env_vars": [], "signup_url": ""},
]
LIST = "/api/providers"
START = "/api/providers/{slug}/accounts/signin"
CANCEL = "/api/providers/{slug}/accounts/signin/{attempt}/cancel"


def link_diffs(h: Harness, mark):
    """The link frames each fake agent saw since `mark` must match."""
    a, b = h.a.frames[mark[0]:], h.b.frames[mark[1]:]
    diffs = [f"link frame {i}: python {x!r:.300} | front {y!r:.300}" for i, (x, y) in enumerate(zip(a, b, strict=False)) if x != y]
    if len(a) != len(b):
        diffs.append(f"link frame count: python {len(a)} | front {len(b)}")
    return diffs


async def same(h: Harness, name, method, path, **options):
    """One request per side; the answers and the agent calls they made must match."""
    mark = (len(h.a.frames), len(h.b.frames))
    answers = [await h.call(side, method, path, **options) for side in (h.a, h.b)]
    h.result(name, compare_http(*answers, native=h.native(method, path)) + link_diffs(h, mark))
    return answers


def fakes(h):
    return (h.a.fake, h.b.fake)


def seed(h):
    for fake in fakes(h):
        fake.provider_list = [dict(r) for r in ROWS]
        fake.provider_keys = {"openrouter": KEY}
        fake.provider_accounts = {"codex": True}
        fake.account_logins = {
            "claude-sub": {"mode": "paste", "accounts": [
                {"id": "primary", "label": "primary", "email": "robin@example.test", "plan": "Max", "signed_in": True, "removable": True},
                {"id": "team", "label": "team", "email": "", "plan": "", "signed_in": False, "removable": False},
            ]},
            "device": {"mode": "code", "accounts": []},
        }
        fake.account_attempts = {}


async def guards(h, method, path, **options):
    """Signed out, a stranger's login, the http cookie name; for writes a bad, moved and missing origin."""
    await same(h, f"401 {method} {path} signed out", method, path, headers=h.headers(cookie=False), **options)
    await same(h, f"401 {method} {path} unknown login", method, path, headers=h.headers(cookie=False, extra={"Cookie": "__Host-portal=nope"}), **options)
    await same(h, f"401 {method} {path} http cookie name", method, path, headers=h.headers(cookie=False, extra={"Cookie": f"portal={h.login}"}), **options)
    if method == "POST":
        await same(h, f"403 {method} {path} bad origin", method, path, headers=h.headers(origin=ELSEWHERE), **options)
        await same(h, f"403 {method} {path} moved portal", method, path, headers=h.headers(origin=f"http://{HOST}"), **options)
        await same(h, f"403 {method} {path} no origin", method, path, headers=h.headers(origin=None), **options)
    else:
        await same(h, f"{method} {path} from another origin (reads aren't guarded)", method, path, headers=h.headers(origin=ELSEWHERE))


async def listing(h: Harness):
    for fake in fakes(h):
        fake.provider_list = None
    await same(h, "GET /api/providers from an agent too old to list any", "GET", LIST, headers=h.headers(origin=None))
    seed(h)
    answers = await same(h, "GET /api/providers", "GET", LIST, headers=h.headers(origin=None))
    h.result("GET /api/providers never shows a saved key", [f"{side}: key in the answer" for side, (_, _, body) in zip(("python", "front"), answers, strict=True) if KEY.encode() in body])
    await same(h, "HEAD /api/providers", "HEAD", LIST, headers=h.headers(origin=None))
    await guards(h, "GET", LIST)


async def start(h: Harness):
    path = START.format(slug="claude-sub")
    await guards(h, "POST", path, json={})
    await same(h, "POST account sign-in, no body", "POST", path, headers=h.headers())
    await same(h, "POST account sign-in, paste mode with a target", "POST", path, headers=h.headers(), json={"target": "primary"})
    await same(h, "POST account sign-in, code mode", "POST", START.format(slug="device"), headers=h.headers(), json={})
    await same(h, "400 POST account sign-in, a provider with one sign-in", "POST", START.format(slug="codex"), headers=h.headers(), json={})
    await same(h, "400 POST account sign-in, unknown provider", "POST", START.format(slug="nobody"), headers=h.headers(), json={})
    bodies = {
        "null target": b'{"target": null}',
        "number target": b'{"target": 5}',
        "object target": b'{"target": {"a": [1, 2.0]}}',
        "unicode target": '{"target": "h\\u00e9 \U0001f600"}'.encode(),
        "JSON null": b"null",
        "empty object": b"{}",
        "empty list": b"[]",
        "false": b"false",
        "zero": b"0",
        "empty string": b'""',
        "a list": b"[1]",
        "a string": b'"x"',
        "a number": b"5",
        "a float": b"1.5",
        "true": b"true",
        "not JSON": b"{",
    }
    for name, data in bodies.items():
        await same(h, f"POST account sign-in, body {name}", "POST", path, headers=h.headers(extra={"Content-Type": "application/json"}), body=data)

    # The agent fails some other way: a 502 with its message, or the fallback when it has none.
    for fake in fakes(h):
        fake.start_account_signin = lambda slug, target=None: (_ for _ in ()).throw(RuntimeError(f"provider down for {KEY[:3]}"))
    await same(h, "502 POST account sign-in, agent fails", "POST", path, headers=h.headers(), json={})
    for fake in fakes(h):
        fake.start_account_signin = lambda slug, target=None: (_ for _ in ()).throw(RuntimeError(""))
    await same(h, "502 POST account sign-in, agent fails with no message", "POST", path, headers=h.headers(), json={})
    for fake in fakes(h):
        del fake.start_account_signin


async def cancel(h: Harness):
    path = CANCEL.format(slug="claude-sub", attempt="claude-sub-attempt-1")
    await guards(h, "POST", path)
    await same(h, "POST cancel account sign-in", "POST", path, headers=h.headers())
    await same(h, "POST cancel account sign-in again (unknown attempt)", "POST", path, headers=h.headers())
    await same(h, "POST cancel account sign-in with a body", "POST", path, headers=h.headers(), body=b"not json")
    await same(h, "POST cancel, escaped slug and attempt", "POST", CANCEL.format(slug="a%20b", attempt="x%2Fy"), headers=h.headers())
    for fake in fakes(h):
        fake.cancel_account_signin = lambda slug, attempt: (_ for _ in ()).throw(ValueError("That sign-in is already finished"))
    await same(h, "400 POST cancel, the agent refuses", "POST", path, headers=h.headers())
    for fake in fakes(h):
        del fake.cancel_account_signin


async def run(h: Harness):
    await listing(h)
    await start(h)
    await cancel(h)
