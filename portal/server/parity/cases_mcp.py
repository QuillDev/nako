"""Settings > MCP servers (routes/mcp.ts): the list, the catalog, a server's test and the sign-in callback.

Both fake agents get the same MCP state before each step, and every step also compares the link
frames each agent saw during it, so the front makes the same calls with the same arguments as Python.
"""

from __future__ import annotations

from harness import compare_http

ELSEWHERE = "https://elsewhere.example.test"
SECRET = "sk-parity-very-secret-0042"

SERVERS = {
    "docs": {"url": "https://docs.example.test/mcp", "auth": "none", "tools": {"include": ["search"]}},
    "files": {"command": "files-mcp", "args": ["--root", "/tmp"], "env": {"FILES_KEY": SECRET}, "enabled": False},
    "notes": {"url": "https://notes.example.test/mcp", "auth": "oauth"},
    "a/b": {"url": "https://slash.example.test/mcp"},
    "café": {"url": "https://cafe.example.test/mcp"},
}
CATALOG = [
    {"name": "docs", "title": "Docs", "url": "https://docs.example.test/mcp", "auth": "none", "env": []},
    {"name": "weather", "title": "Weather", "command": "weather-mcp", "auth": "none", "env": [{"name": "WEATHER_KEY", "required": True}]},
]
TOOLS = {"docs": [("search", "Search the docs"), ("fetch", "Fetch a page")], "café": [("menu", "Today's menu")]}


def fakes(h, **state):
    """The same agent state on both sides."""
    for side in (h.a, h.b):
        for key, value in state.items():
            setattr(side.fake, key, value() if callable(value) else value)


async def step(h, name, method, path, **options):
    """One request per side, then the agent link frames that request caused, compared too."""
    before = (len(h.a.frames), len(h.b.frames))
    answers = await h.same(name, method, path, **options)
    a, b = h.a.frames[before[0]:], h.b.frames[before[1]:]
    diffs = [f"frame {i}: python {x!r:.300} | front {y!r:.300}" for i, (x, y) in enumerate(zip(a, b, strict=False)) if x != y]
    if len(a) != len(b):
        diffs.append(f"frame count: python {len(a)} | front {len(b)}")
    h.result(f"{name}: agent link frames ({len(a)})", diffs)
    return answers


async def guarded(h, method, path, **options):
    """Signed out, a stranger's cookie, the http cookie name; writes also from a bad, moved or missing origin."""
    await step(h, f"401 {method} {path} signed out", method, path, headers=h.headers(cookie=False), **options)
    await step(h, f"401 {method} {path} unknown login", method, path, headers=h.headers(cookie=False, extra={"Cookie": "__Host-portal=nope"}), **options)
    await step(h, f"401 {method} {path} http cookie name", method, path, headers=h.headers(cookie=False, extra={"Cookie": f"portal={h.login}"}), **options)
    if method == "POST":
        await step(h, f"403 {method} {path} bad origin", method, path, headers=h.headers(origin=ELSEWHERE), **options)
        await step(h, f"403 {method} {path} moved portal", method, path, headers=h.headers(origin="http://portal.example.test"), **options)
        await step(h, f"403 {method} {path} no origin", method, path, headers=h.headers(origin=None), **options)
    else:
        await step(h, f"HEAD {path}", "HEAD", path, headers=h.headers(origin=None))
        await step(h, f"{method} {path} from another origin (reads aren't guarded)", method, path, headers=h.headers(origin=ELSEWHERE))


async def listing(h):
    reads = {"headers": h.headers(origin=None)}
    fakes(h, mcp=dict, mcp_catalog_list=list)
    await step(h, "GET /api/mcp with no servers", "GET", "/api/mcp", **reads)
    await step(h, "GET /api/mcp/catalog empty", "GET", "/api/mcp/catalog", **reads)
    fakes(h, mcp=lambda: {k: dict(v) for k, v in SERVERS.items()}, mcp_catalog_list=lambda: [dict(r) for r in CATALOG], mcp_tools=lambda: dict(TOOLS))
    await step(h, "GET /api/mcp", "GET", "/api/mcp", **reads)
    await step(h, "GET /api/mcp/catalog", "GET", "/api/mcp/catalog", **reads)
    for path in ("/api/mcp", "/api/mcp/catalog"):
        await guarded(h, "GET", path)
    fakes(h, mcp=None)
    await step(h, "404 GET /api/mcp on an agent without MCP", "GET", "/api/mcp", **reads)
    fakes(h, mcp=lambda: {k: dict(v) for k, v in SERVERS.items()})


async def test(h):
    path = "/api/mcp/servers/{}/test"
    names = {
        "with picked tools": "docs",
        "no tools": "files",
        "oauth not signed in": "notes",
        "a quoted slash": "a%2Fb",
        "unicode": "caf%C3%A9",
        "unknown": "nope",
        "a quoted percent": "50%25",
        "spaces": "two%20words",
    }
    for label, name in names.items():
        await step(h, f"POST {path} {label}", "POST", path.format(name), headers=h.headers())
    await step(h, f"POST {path} with a body (ignored)", "POST", path.format("docs"), headers=h.headers(), json={"x": 1})
    await guarded(h, "POST", path.format("docs"))


def answering(outcome):
    def callback(name, code=None, state=None, error=None, iss=None):
        return outcome
    return callback


async def callback(h):
    path = "/api/mcp/oauth/callback/{}"
    nobody = {"headers": h.headers(cookie=False, origin=None)}
    fakes(h, mcp_flows=lambda: {"notes-flow": {"name": "notes", "redirect": "", "status": "authorization_required"}}, mcp_tokens=set)
    await step(h, f"GET {path} wrong state", "GET", path.format("notes") + f"?code={SECRET}&state=bad", **nobody)
    await step(h, f"GET {path} no state", "GET", path.format("notes") + f"?code={SECRET}", **nobody)
    await step(h, f"GET {path} unknown server", "GET", path.format("nope") + "?code=c&state=good-state", **nobody)
    await step(h, f"GET {path} every field, quoted", "GET", path.format("notes") + "?code=a+b%20c&state=good-state&error=&iss=https%3A%2F%2Fauth.example.test&code=second", **nobody)
    await step(h, "GET /api/mcp shows notes signed in", "GET", "/api/mcp", headers=h.headers(origin=None))
    await step(h, f"HEAD {path}", "HEAD", path.format("notes") + "?state=bad", **nobody)
    await step(h, f"GET {path} from another site with a cookie", "GET", path.format("notes") + "?state=bad", headers=h.headers(origin=ELSEWHERE))
    await step(h, f"GET {path} unicode name", "GET", path.format("caf%C3%A9") + "?state=x", **nobody)
    await step(h, f"GET {path} bad percent escapes", "GET", path.format("notes") + "?state=%zz&code=%E9", **nobody)
    await step(h, f"GET {path} a bare key", "GET", path.format("notes") + "?state&code=", **nobody)
    outcomes = {"ok": "ok", "failed": "failed", "rejected": "rejected", "expired": "expired", "unknown word": "maybe", "null": None, "a number": 1, "true": True, "a list (500)": ["ok"], "an object (500)": {"a": 1}}
    for label, outcome in outcomes.items():
        fakes(h, mcp_oauth_callback=lambda outcome=outcome: answering(outcome))
        await step(h, f"GET {path} agent answers {label}", "GET", path.format("notes") + "?state=s", **nobody)
    for side in (h.a, h.b):
        del side.fake.mcp_oauth_callback


def refused(error):
    def call(*args):
        raise error
    return call


async def agent_errors(h):
    """The agent's own refusals, as the link carries them: a ValueError is a 400 with its message."""
    reads = {"headers": h.headers(origin=None)}
    cases = {
        "a ValueError": ValueError("bad server name"),
        "a ValueError naming a secret": ValueError(f"token {SECRET} rejected"),
        "a ConnectionError": ConnectionError("down"),
        "any other error": RuntimeError(f"boom {SECRET}"),
    }
    for label, error in cases.items():
        fakes(h, mcp_catalog=lambda error=error: refused(error))
        await step(h, f"GET /api/mcp/catalog agent raises {label}", "GET", "/api/mcp/catalog", **reads)
    for side in (h.a, h.b):
        del side.fake.mcp_catalog
    fakes(h, mcp_servers=lambda: (lambda: ["not", "a", "dict"]))
    await step(h, "GET /api/mcp agent answers a list", "GET", "/api/mcp", **reads)
    for side in (h.a, h.b):
        del side.fake.mcp_servers


def secrets_kept_out(h):
    """The secret the cases sent as a sign-in code and env value is in no log the front wrote."""
    for side in (h.b,):
        for log in side.logs:
            log.flush()
        text = (side.root / "bun.log").read_bytes()
        h.result("the front's log carries no sign-in code or key", [f"found {SECRET!r} in bun.log"] if SECRET.encode() in text else [])


async def run(h):
    await listing(h)
    await test(h)
    await callback(h)
    await agent_errors(h)
    secrets_kept_out(h)
