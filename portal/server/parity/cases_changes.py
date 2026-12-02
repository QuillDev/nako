"""Settings edits across the real gateway link; the route driver additionally compares tab frames."""

from harness import compare_http

MCP = "/api/mcp"
PROVIDER = "/api/providers"
SECRET = "/api/secrets/PARITY_WRITE_TOKEN"


async def run(h):
    async def step(label, method, path, **options):
        sides = (h.a, h.b)
        before = [len(side.frames) for side in sides]
        answers = [await h.call(side, method, path, **options) for side in sides]
        frames = [side.frames[i:] for side, i in zip(sides, before, strict=True)]
        h.result(f"settings: {label}", compare_http(*answers, native=h.native(method, path), method=method)
                 + ([] if frames[0] == frames[1] else ["agent link frames differ"]))
        return answers

    async def post(path, label, **options):
        return await step(label, "POST", path, headers=h.headers(), **options)

    async def get(path, label, method="GET"):
        return await step(label, method, path, headers=h.headers(origin=None))

    def never_echo(label, marker, answers):
        found = []
        for side, (_, _, body) in zip((h.a, h.b), answers, strict=True):
            if marker in body:
                found.append(f"{side.name}: credential in response")
            for log in side.logs:
                log.flush()
                with open(log.name, "rb") as stream:
                    if marker in stream.read():
                        found.append(f"{side.name}: credential in log")
        h.result(f"settings: {label} stays private", found)

    for side in (h.a, h.b):
        side.fake.mcp_catalog_list = [{"name": "weather", "url": "https://weather.example.test", "env": [{"name": "REQUIRED", "required": True}]}]
        side.fake.vault = {}
        side.fake.provider_list = [{"slug": "example-key", "kind": "key"}, {"slug": "example-device", "kind": "signin"}]
        side.fake.account_logins = {"example-paste": {"mode": "paste", "accounts": [
            {"id": "primary", "label": "primary", "email": "robin@example.test", "signed_in": True},
        ]}}
        side.fake.account_attempts = {}
    token = "fixture-mcp-token-143"
    answers = await post(f"{MCP}/catalog/weather/install", "catalog install refusal", json={"env": {"OTHER": token}})
    never_echo("MCP env", token.encode(), answers)
    await post(f"{MCP}/catalog/weather/install", "catalog install", json={"env": {"REQUIRED": token}})
    await post(f"{MCP}/servers", "add MCP server", json={"name": "notes", "url": "https://notes.example.test", "auth": "oauth"})
    await post(f"{MCP}/servers/notes/enabled", "disable MCP server", json={"enabled": False})
    await post(f"{MCP}/servers/notes/tools", "pick MCP tools", json={"tools": ["find", "save"], "on": ["find"]})
    await post(f"{MCP}/servers/notes/signin", "start MCP sign-in")
    await get(f"{MCP}/signin/notes-flow", "poll MCP sign-in")
    await post(f"{MCP}/signin/notes-flow/cancel", "cancel MCP sign-in")
    await get(f"{MCP}/signin/notes-flow", "poll cancelled MCP sign-in", "HEAD")
    await post(f"{MCP}/servers/notes/remove", "remove MCP server")

    key = "fixture-provider-key-256"
    answers = await post(f"{PROVIDER}/unknown/key", "reject key for unknown provider", json={"value": key})
    never_echo("provider key", key.encode(), answers)
    await post(f"{PROVIDER}/example-key/key", "save provider key", json={"value": key})
    await post(f"{PROVIDER}/example-key/remove", "remove provider key")
    await post(f"{PROVIDER}/example-device/signin", "start provider sign-in")
    for side in (h.a, h.b):
        side.fake.signin_status["example-device"] = "approved"
    await get(f"{PROVIDER}/example-device/signin/example-device-session", "poll approved provider sign-in")
    code = "fixture-account-code-859"
    attempt = f"{PROVIDER}/example-paste/accounts/signin"
    answers = await post(f"{attempt}/expired/code", "submit code for expired attempt", json={"code": code})
    never_echo("account code", code.encode(), answers)
    for side in (h.a, h.b):
        side.fake.start_account_signin("example-paste", "primary")
    await post(f"{attempt}/example-paste-attempt-1/code", "finish account sign-in", json={"code": "robin@example.test"})
    await get(f"{attempt}/example-paste-attempt-1", "poll approved account sign-in")
    await post(f"{PROVIDER}/example-paste/accounts/primary/remove", "remove account")

    value = "fixture-vault-value-347"
    for side in (h.a, h.b):
        side.fake.vault = None
    answers = await post(SECRET, "secret plugin unavailable", json={"value": value})
    never_echo("secret value", value.encode(), answers)
    for side in (h.a, h.b):
        side.fake.vault = {}
    await post(SECRET, "save secret", json={"value": value, "note": "fixture"})
    # FakeGateway stamps writes with each request's wall clock; the next probe lists the saved row.
    for side in (h.a, h.b):
        side.fake.vault["PARITY_WRITE_TOKEN"]["updated_at"] = 1_700_000_000.0
    await post(f"{SECRET}/remove", "remove secret")
