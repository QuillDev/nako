"""Runs the built server with made-up MCP servers and a scripted model, through real chats: python3 mcp_server.py <server binary>."""
import os, sys; sys.path.insert(0, os.path.dirname(os.path.abspath(__file__))); import offline
import base64, hashlib, http.server, json, os, queue, shutil, signal, socket, sqlite3, subprocess, sys, tempfile, threading, time, urllib.error, urllib.parse, urllib.request
top = tempfile.mkdtemp(prefix="nako-mcp-"); home = top + "/home"; os.makedirs(home + "/mcp-tokens", 0o700); os.makedirs(top + "/w"); bad = 0; seen = []
def check(what, ok, got=""):
    global bad
    if not ok: bad += 1
    print("ok   " if ok else "WRONG", what, "" if ok else json.dumps(got, default=str)[:1500])
def until(what, f, secs=12):
    end = time.time() + secs
    while time.time() < end:
        if v := f(): return v
        time.sleep(0.05)
    check("waited for " + what, False); return None
def listed(*names): return {"tools": [{"name": n, "description": f"Made up {n}", "inputSchema": {"type": "object", "properties": {"n": {"type": "number"}}}} for n in names]}
def words(v): return {"content": [{"type": "text", "text": v if isinstance(v, str) else json.dumps(v)}]}
open(top + "/local.py", "w").write('''
import json, os, sys, time
open(sys.argv[1], "a").write(f"{os.getpid()}\\n")
def out(i, v): print(json.dumps({"jsonrpc": "2.0", "id": i, "result": v}), flush=True)
T = [{"name": n, "description": "Made up " + n, "inputSchema": {"type": "object", "properties": {"n": {"type": "number"}}}} for n in ("add.one", "crash", "wait", "off", "draw")]
for line in sys.stdin:
    m = json.loads(line); i = m.get("id"); k = m.get("method"); p = m.get("params") or {}
    if k == "initialize": out(i, {"protocolVersion": "2025-11-25", "capabilities": {}, "serverInfo": {"name": "x", "version": "1"}})
    elif k == "tools/list": out(i, {"tools": T[2:]} if p.get("cursor") else {"tools": T[:2], "nextCursor": "2"})
    elif k == "tools/call":
        if p["name"] == "crash": os._exit(3)
        if p["name"] == "wait": time.sleep(5)
        if p["name"] == "draw": out(i, {"content": [{"type": "text", "text": "a cat"}, {"type": "image", "data": "QUJD", "mimeType": "image/png"}]}); continue
        out(i, {"content": [{"type": "text", "text": json.dumps([p["arguments"], os.environ.get("GIVEN")])}]})
''')
stale = {"forms": [], "auth": []}; state = {"key": "one", "login": "new", "forms": 0, "calls": []}
class Remote(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def give(self, status, v=None):
        raw = json.dumps(v).encode() if v is not None else b""
        self.send_response(status); self.send_header("content-type", "application/json"); self.send_header("content-length", str(len(raw))); self.end_headers(); self.wfile.write(raw)
    def do_POST(self):
        raw = self.rfile.read(int(self.headers["content-length"])); auth = self.headers["authorization"]
        if self.path == "/stale-token":
            stale["forms"].append(dict(urllib.parse.parse_qsl(raw.decode()))); return self.give(200, {"access_token": "fresh", "token_type": "Bearer", "expires_in": 3600})
        if self.path == "/stale":
            stale["auth"].append(auth)
            if auth != "Bearer fresh": return self.give(401, {})
            return self.answer(raw, auth)
        if self.path == "/token": state["forms"] += 1; state["login"] = f"login{state['forms']}"; return self.give(200, {"access_token": state["login"], "token_type": "Bearer", "expires_in": 3600})
        if auth != "Bearer " + state["key" if self.path == "/keyed" else "login"]: return self.give(401, {})
        self.answer(raw, auth)
    def answer(self, raw, auth):
        m = json.loads(raw); i = m.get("id"); k = m["method"]
        if i is None: return self.give(202)
        if k == "tools/call": state["calls"].append(self.path)
        self.give(200, {"jsonrpc": "2.0", "id": i, "result": {"initialize": {"protocolVersion": "2025-11-25"}, "tools/list": listed("whoami")}.get(k) or words(auth)})
remote = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Remote); threading.Thread(target=remote.serve_forever, daemon=True).start(); far = f"http://127.0.0.1:{remote.server_port}"
codes = {}; granted = []; registered = []; asked = []
class SignIn(http.server.BaseHTTPRequestHandler):
    """An MCP server and its sign-in page in one, both made up."""
    def log_message(self, *a): pass
    give = Remote.give
    def do_GET(self):
        at = f"http://127.0.0.1:{self.server.server_port}"; asked.append(self.path)
        if self.path == "/.well-known/oauth-protected-resource/mcp": return self.give(200, {"resource": at + "/mcp", "authorization_servers": [at], "scopes_supported": ["read"]})
        if self.path == "/.well-known/oauth-authorization-server" and self.server is picky: return self.give(200, {"issuer": at, "authorization_endpoint": at + "/authorize", "token_endpoint": at + "/token", "client_id_metadata_document_supported": True, "scopes_supported": ["read", "offline_access"], "response_types_supported": ["code"], "code_challenge_methods_supported": ["S256"]})
        if self.path == "/.well-known/oauth-authorization-server": return self.give(200, {"issuer": at, "authorization_endpoint": at + "/authorize", "token_endpoint": at + "/token", "registration_endpoint": at + "/register", "response_types_supported": ["code"], "code_challenge_methods_supported": ["S256"]})
        self.give(404, {})
    def do_POST(self):
        raw = self.rfile.read(int(self.headers["content-length"]))
        if self.path == "/register": registered.append(json.loads(raw)); return self.give(201, {"client_id": "made-up-client", "redirect_uris": registered[-1]["redirect_uris"]})
        if self.path == "/token":
            f = dict(urllib.parse.parse_qsl(raw.decode()))
            if basic := self.headers["authorization"]: f["client_id"], f["secret"] = base64.b64decode(basic.split(" ")[1]).decode().split(":")
            want = codes.pop(f.get("code"), None)
            proof = base64.urlsafe_b64encode(hashlib.sha256(f.get("code_verifier", "").encode()).digest()).decode().rstrip("=")
            if not want or want["code_challenge"] != proof or any(want[k] != f.get(k) for k in ("redirect_uri", "client_id", "resource")): return self.give(400, {"error": "invalid_grant"})
            granted.append(f"grant{len(granted)}"); return self.give(200, {"access_token": granted[-1], "token_type": "Bearer", "expires_in": 3600, "refresh_token": "typed-key"})
        if not granted or self.headers["authorization"] != "Bearer " + granted[-1]: return self.give(401, {})
        m = json.loads(raw); i = m.get("id"); k = m["method"]
        if i is None: return self.give(202)
        self.give(200, {"jsonrpc": "2.0", "id": i, "result": {"initialize": {"protocolVersion": "2025-11-25"}, "tools/list": listed("whoami")}.get(k) or words(self.headers["authorization"])})
page_server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), SignIn); threading.Thread(target=page_server.serve_forever, daemon=True).start(); web = f"http://127.0.0.1:{page_server.server_port}/mcp"
picky = http.server.ThreadingHTTPServer(("127.0.0.1", 0), SignIn); threading.Thread(target=picky.serve_forever, daemon=True).start(); picky_url = f"http://127.0.0.1:{picky.server_port}/mcp"
lines = {}; old_seen = []
class Old(http.server.BaseHTTPRequestHandler):
    """A server of the older transport: answers come over the stream each client holds open."""
    def log_message(self, *a): pass
    def refused(self, status): self.send_response(status); self.send_header("content-length", "0"); self.end_headers()
    def do_GET(self):
        if self.headers["authorization"] != "Bearer old-key": return self.refused(401)
        mine = queue.Queue(); me = str(len(lines)); lines[me] = mine
        self.send_response(200); self.send_header("content-type", "text/event-stream"); self.end_headers(); self.wfile.write(f"event: endpoint\ndata: /messages?s={me}\n\n".encode()); self.wfile.flush()
        while (m := mine.get()) is not None:
            try: self.wfile.write(f"event: message\ndata: {json.dumps(m)}\n\n".encode()); self.wfile.flush()
            except OSError: return
    def do_POST(self):
        m = json.loads(self.rfile.read(int(self.headers["content-length"]))); at = urllib.parse.urlsplit(self.path)
        if at.path != "/messages": return self.refused(405)
        if self.headers["authorization"] != "Bearer old-key": return self.refused(401)
        me = at.query[2:]; i = m.get("id"); k = m.get("method"); old_seen.append((me, k or "pong")); self.refused(202); say = lambda v: lines[me].put({"jsonrpc": "2.0", "id": i, "result": v})
        if k == "initialize": say({"protocolVersion": "2024-11-05"})
        elif k == "tools/list": say(listed("echo"))
        # The tool answers only once its own question is answered.
        elif k == "tools/call": lines[me].held = lambda: say(words(m["params"]["arguments"])); lines[me].put({"jsonrpc": "2.0", "id": "p", "method": "ping"})
        elif k is None: lines[me].held()
old = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Old); old.daemon_threads = True; threading.Thread(target=old.serve_forever, daemon=True).start(); old_url = f"http://127.0.0.1:{old.server_port}/sse"
class Model(http.server.BaseHTTPRequestHandler):
    """The newest user message is a tool name and its arguments; the reply repeats the result."""
    def log_message(self, *a): pass
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["content-length"])))
        if "You name chats" in json.dumps(body): self.send_response(400); self.send_header("content-length", "0"); self.end_headers(); return
        seen.append(body); last = body["messages"][-1]
        if last["role"] == "tool" or " " not in last["content"]: delta, why = {"content": "done"}, "stop"
        else: name, args = last["content"].split(" ", 1); delta, why = {"tool_calls": [{"index": 0, "id": "a", "type": "function", "function": {"name": name, "arguments": args}}]}, "tool_calls"
        raw = "".join(f"data: {json.dumps({'choices': [{'index': 0, 'delta': d, 'finish_reason': w}]})}\n\n" for d, w in ((delta, None), ({}, why))).encode() + b"data: [DONE]\n\n"
        self.send_response(200); self.send_header("content-type", "text/event-stream"); self.send_header("content-length", str(len(raw))); self.end_headers(); self.wfile.write(raw)
model = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Model); threading.Thread(target=model.serve_forever, daemon=True).start()
def login(name, ends):
    json.dump({"access_token": "new", "refresh_token": "r", "expires_at": time.time() + ends}, open(f"{home}/mcp-tokens/{name}.json", "w"))
    json.dump({"client_id": "c"}, open(f"{home}/mcp-tokens/{name}.client.json", "w")); json.dump({"token_endpoint": far + "/token"}, open(f"{home}/mcp-tokens/{name}.meta.json", "w"))
login("signed", 63); login("stale", -10); json.dump({"token_endpoint": far + "/stale-token"}, open(home + "/mcp-tokens/stale.meta.json", "w")); open(home + "/.env", "w").write("KEY=one\nWORD=filled\n")
servers = {
    "local": {"command": sys.executable, "args": [top + "/local.py", top + "/pids"], "env": {"GIVEN": "${WORD}"}, "disabled_tools": ["off"]},
    "keyed": {"url": far + "/keyed", "headers": {"Authorization": "Bearer ${KEY}"}, "deferred": False}, "signed": {"url": far + "/signed", "auth": "oauth"}, "stale": {"url": far + "/stale", "auth": "oauth", "deferred": False},
    "broken": {"command": sys.executable, "args": ["-c", "import sys; sys.exit('missing api key')"]}, "quiet": {"command": "/nope", "enabled": False},
}
d = sqlite3.connect(home + "/nako.db"); d.execute("create table if not exists kv(key text primary key, value text)"); d.execute("insert into kv values('config:default', ?)", (json.dumps({"mcp_servers": servers}),)); d.commit(); d.close()
with socket.socket() as s: s.bind(("127.0.0.1", 0)); port = s.getsockname()[1]
env = {"NAKO_BLOOD_BACKGROUND": "1", "PATH": os.environ["PATH"], "HOME": top, "NAKO_BLOOD_PORT": str(port), "NAKO_BLOOD_DB": home + "/nako.db", "NAKO_BLOOD_TOKEN": "made-up-token", "NAKO_BLOOD_MODEL_URL": f"http://127.0.0.1:{model.server_port}/v1", "NAKO_BLOOD_MODEL": "fake"}
srv = subprocess.Popen([sys.argv[1]], env=env, cwd=top + "/w", stderr=open(top + "/log", "w"))
def call(path, body=None, kind="application/json"):
    r = urllib.request.Request(f"http://127.0.0.1:{port}{path}", None if body is None else body if isinstance(body, bytes) else json.dumps(body).encode(), {"authorization": "Bearer made-up-token", "content-type": kind})
    try:
        with urllib.request.urlopen(r, timeout=10) as a: return json.loads(a.read())
    except urllib.error.HTTPError as e: return {"http": e.code, "body": e.read().decode()}
def up():
    try: return "http" not in call("/api/me")
    except urllib.error.URLError: return False
def new(text): return call("/api/sessions", f'--zz\r\nContent-Disposition: form-data; name="text"\r\n\r\n{text}\r\n--zz--\r\n'.encode(), "multipart/form-data; boundary=zz")["session"]
def idle(s, secs=12): return until("the turn to end", lambda: not call(f"/api/sessions/{s}")["running"], secs)
def results(s): d = sqlite3.connect(f"file:{home}/nako.db?mode=ro", uri=True); r = [x[0] for x in d.execute("select content from messages where session_id=? and role='tool' order by id", (s,))]; d.close(); return r
def use(tool, **args):
    s = new(f"{tool} {json.dumps(args)}"); idle(s); r = results(s); return r[-1] if r else None
def pids(): return open(top + "/pids").read().split() if os.path.exists(top + "/pids") else []
def alive(p):
    try: return open(f"/proc/{p}/stat").read().split()[2] != "Z"
    except OSError: return False
try:
    until("the server", up)
    found = lambda q: [t["name"] for t in json.loads(use("tool_search", queries=[q], limit=20))["results"][0]["tools"]]
    until("the servers to connect", lambda: len([n for n in found("made up") if n.startswith("mcp__")]) == 5)
    names = found("made up"); check("tools of every server are found, without the switched-off one", sorted(n for n in names if n.startswith("mcp__")) == ["mcp__local__add_one", "mcp__local__crash", "mcp__local__draw", "mcp__local__wait", "mcp__signed__whoami"], names)
    offered = [t["function"]["name"] for t in seen[-1]["tools"]]; check("only a server that asks for it is sent with every request", [n for n in offered if n.startswith("mcp__")] == ["mcp__keyed__whoami", "mcp__stale__whoami"], offered)
    r = use("mcp__stale__whoami"); kept = json.load(open(home + "/mcp-tokens/stale.json"))
    check("a login that is already over is renewed before the server is called", r == "Bearer fresh" and set(stale["auth"]) == {"Bearer fresh"} and [(f["grant_type"], f["refresh_token"], f["client_id"]) for f in stale["forms"]] == [("refresh_token", "r", "c")] and (kept.get("access_token"), kept.get("refresh_token")) == ("fresh", "r") and kept.get("expires_at", 0) > time.time() + 3000, [r, stale, sorted(kept)])
    about = json.loads(use("tool_describe", names=["mcp__local__add_one"]))["tools"][0]; check("a server's tool is described with its own schema", about["inputSchema"] == {"type": "object", "properties": {"n": {"type": "number"}}}, about)
    r = use("tool_call", calls=[{"name": "mcp__local__add_one", "arguments": {"n": 2}}, {"name": "mcp__signed__whoami", "arguments": {}}]); check("several calls answer in order", json.loads(r)["results"] == ['[{"n": 2}, "filled"]', "Bearer " + state["login"]], r)
    r = use("mcp__local__add_one", n="2"); check("a tool runs, with its settings filled in", r == '[{"n": 2}, "filled"]', r)
    r = use("tool_call", calls=[{"name": "mcp__local__add_one", "arguments": {"n": 3}}]); check("and through tool_call", r and json.loads(r) == {"results": ['[{"n": 3}, "filled"]']}, r)
    r = use("tool_call", calls=[{"name": "mcp__local__draw"}, {"name": "mcp__local__add_one", "arguments": {"n": 4}}]); sent = json.dumps(seen[-1]["messages"])
    # This model format has no pictures in tool results, so only the words go out, as in the TypeScript.
    check("a picture through tool_call is kept as a picture, never sent as text", r and [p["type"] for p in json.loads(r).get("content", [])] == ["text", "image", "text"] and "QUJD" not in sent and "a cat" in sent, [r, sent[-800:]])
    r = use("mcp__local__off"); check("a switched-off tool can't be called", r and "Unknown tool" in r, r)

    r = use("mcp__local__crash"); check("a crash is reported, not retried", r and "Connection closed" in r and len(pids()) == 1, [r, pids()])
    r = use("mcp__local__add_one", n=1); check("the next call brings the server back", r == '[{"n": 1}, "filled"]' and len(pids()) == 2, [r, pids()])
    s = new("mcp__local__wait {}"); time.sleep(1); t = time.time(); call(f"/api/sessions/{s}/stop", {}); idle(s); check("stop doesn't wait for a tool", time.time() - t < 1, time.time() - t)

    r = use("mcp__keyed__whoami"); state["key"] = "two"; open(home + "/.env", "w").write("KEY=two\nWORD=filled\n"); r2 = use("mcp__keyed__whoami")
    check("a key changed in .env works without a restart", [r, r2] == ["Bearer one", "Bearer two"], [r, r2])
    until("the renewal", lambda: state["forms"] == 1); r = use("mcp__signed__whoami"); check("a login is renewed before it ends, with no call", state["forms"] == 1 and r == "Bearer login1", [state["forms"], r])
    state["login"] = "elsewhere"; n = len(state["calls"]); ss = [new("mcp__signed__whoami {}") for _ in range(5)]; [idle(s) for s in ss]; got = [results(s)[-1] for s in ss]
    check("five refused calls share one renewal, and each runs once", state["forms"] == 2 and got == ["Bearer login2"] * 5 and len(state["calls"]) == n + 5, [state["forms"], got])

    # The settings page.
    def page(): return {x["name"]: x for x in call("/api/mcp")["servers"]}
    def config(): d = sqlite3.connect(f"file:{home}/nako.db?mode=ro", uri=True); r = json.loads(d.execute("select value from kv where key='config:default'").fetchone()[0]); d.close(); return r["mcp_servers"]
    p = page(); check("the page lists every server in order", list(p) == list(servers) and [p[n]["status"] for n in p] == ["connected", "connected", "connected", "connected", "failed", "disabled"], p)
    check("a failed server says why, and no key is shown", "missing api key" in p["broken"]["error"] and p["local"]["env"] == ["GIVEN"] and p["keyed"]["auth"] == "header" and "Bearer" not in json.dumps(p), p)
    before = len(pids()); r = call("/api/mcp/servers", {"name": "extra", "command": sys.executable, "args": [top + "/local.py", top + "/extra"], "token": "typed-key"}); check("a server is added", r == {"name": "extra"}, r)
    until("it to connect", lambda: page()["extra"]["status"] == "connected"); r = use("mcp__extra__add_one", n=5); check("its tools work at once", r == "[{\"n\": 5}, null]", r)
    check("the other servers kept running", len(pids()) == before, pids())
    r = call("/api/mcp/servers/extra/test", {}); check("test lists its tools", r["ok"] and [t["name"] for t in r["tools"]] == ["add.one", "crash", "wait", "off", "draw"] and all(t["on"] for t in r["tools"]), r)
    r = call("/api/mcp/servers/broken/test", {}); check("test says why a server fails", not r["ok"] and "missing api key" in r["error"], r)
    r = call("/api/mcp/servers/extra/tools", {"tools": ["add.one", "crash"], "on": ["crash"]}); until("it to reconnect", lambda: page()["extra"]["status"] == "connected"); gone = use("mcp__extra__add_one", n=5)
    check("a tool can be switched off", r == {"ok": True} and "Unknown tool" in gone and config()["extra"]["disabled_tools"] == ["add.one"] and page()["extra"]["picked"], [r, gone])
    call("/api/mcp/servers/extra/enabled", {"enabled": False}); check("a server can be turned off", page()["extra"]["status"] == "disabled" and config()["extra"]["enabled"] is False and "Unknown tool" in use("mcp__extra__crash"), page()["extra"])
    call("/api/mcp/servers/extra/enabled", {"enabled": True}); until("it to come back", lambda: page()["extra"]["status"] == "connected"); r = use("mcp__extra__wait"); check("and on again, with its tools", config()["extra"]["enabled"] is True and r == "[{}, null]", [config()["extra"], r])
    r = call("/api/mcp/servers/extra/remove", {}); left = open(top + "/extra").read().split(); check("and removed, leaving the rest of the settings alone", r == {"ok": True} and config() == servers and until("its process to end", lambda: not any(alive(x) for x in left)), [r, config()])
    bad_ones = [call("/api/mcp/servers", b) for b in ({"name": "../x", "url": "http://h", "token": "typed-key"}, {"name": "x"}, {"name": "x", "args": [1], "token": "typed-key"}, {"url": "http://h"})] + [call("/api/mcp/servers/none/remove", {}), call("/api/mcp/servers/none/test", {})]
    check("bad requests are refused without repeating a key", all(x.get("http") == 400 for x in bad_ones) and "typed-key" not in json.dumps(bad_ones) and config() == servers, bad_ones)

    # Signing in through the browser. The browser has no login of ours, only the link.
    def browser(path):
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{port}{path}", timeout=15) as a: return a.status, a.read().decode()
        except urllib.error.HTTPError as e: return e.code, e.read().decode()
    def approve(flow, code):
        q = dict(urllib.parse.parse_qsl(urllib.parse.urlsplit(flow["authorization_url"]).query)); codes[code] = q; return q
    back = "/api/mcp/oauth/callback/web?"
    call("/api/mcp/servers", {"name": "web", "url": web, "auth": "oauth"}); until("it to ask for a sign-in", lambda: page()["web"]["status"] == "failed")
    check("a server without a login says so", not page()["web"]["signed_in"] and "Sign-in" in page()["web"]["error"], page()["web"])
    f = call("/api/mcp/servers/web/signin", {}); q = approve(f, "c1")
    check("a sign-in starts with a page to open", f["status"] == "authorization_required" and f["paste"] and q["redirect_uri"] == f"http://127.0.0.1:{port}/api/mcp/oauth/callback/web" and q["code_challenge_method"] == "S256" and q["resource"] == web and len(registered) == 1, [f, q])
    check("only one at a time", "already open" in call("/api/mcp/servers/web/signin", {}).get("body", ""))
    check("a forged return is refused and spends nothing", browser(back + "code=c1&state=forged")[0] == 404 and browser(back + "code=c1")[0] == 404 and not granted, granted)
    check("another server's return can't take it", browser(f"/api/mcp/oauth/callback/signed?code=c1&state={q['state']}")[0] == 404 and not granted, granted)
    got = browser(f"{back}code=c1&state={q['state']}"); again = browser(f"{back}code=c1&state={q['state']}")
    check("the browser's return signs in, once", got[0] == 200 and "Signed in" in got[1] and again[0] == 409 and len(granted) == 1, [got, again])
    check("the page shows it", call(f"/api/mcp/signin/{f['flow_id']}")["status"] == "approved" and page()["web"]["status"] == "connected" and page()["web"]["signed_in"], page()["web"])
    r = use("mcp__web__whoami"); kept = home + "/mcp-tokens/web"; check("its tools work with the new login", r == "Bearer grant0", r)
    check("the login is private", all(os.stat(kept + x).st_mode & 0o777 == 0o600 for x in (".json", ".client.json", ".meta.json")))
    f = call("/api/mcp/servers/web/signin", {}); q = approve(f, "c2"); got = browser(f"{back}error=%3Cb%3Eno&state={q['state']}"); now = call(f"/api/mcp/signin/{f['flow_id']}")
    check("a refusal is shown, and the old login stays", got[0] == 400 and "<b>" not in got[1] and now["status"] == "error" and "said no" in now["error"] and json.load(open(kept + ".json"))["access_token"] == "grant0" and len(registered) == 1, [got, now])
    f = call("/api/mcp/servers/web/signin", {}); q = approve(f, "c3"); call(f"/api/mcp/signin/{f['flow_id']}/cancel", {}); check("a cancelled sign-in can't finish", browser(f"{back}code=c3&state={q['state']}")[0] == 409 and len(granted) == 1, granted)
    f = call("/api/mcp/servers/web/signin", {}); q = approve(f, "c4"); call("/api/mcp/servers", {"name": "web", "url": far + "/keyed", "auth": "oauth"}); got = browser(f"{back}code=c4&state={q['state']}")
    check("a login never goes to a server whose address changed", got[0] == 400 and not os.path.exists(kept + ".json"), got)
    r = [call("/api/mcp/servers/local/signin", {}), call("/api/mcp/signin/none")]; check("what can't sign in says why", all(x.get("http") == 400 for x in r) and "not a browser" in r[0]["body"], r)
    # Adding and removing from a chat.
    def manage(**args): return json.loads(use("mcp_manage", **args))
    made = manage(action="add", scope="shared", name="told", url=far + "/keyed", headers={"Authorization": "Bearer ${KEY}"}); r = use("mcp__told__whoami")
    check("a chat adds a server and can use it at once", made.get("status") == "connected" and made["scope"] == "shared" and r == "Bearer " + state["key"], [made, r])
    got = [manage(action="add", scope="shared", name="told", url=web), manage(action="add", scope="shared", name="x", url=web, headers={"a": "${secret:NOPE}"}), manage(action="add", scope="shared", name="a:b", url=web)]
    check("what can't be added says why", ["already" in got[0]["error"], "NOPE" in got[1]["error"], "error" in got[2]] == [True] * 3, got)
    got = [manage(action="disable", scope="shared", name="told"), page()["told"]["enabled"], manage(action="enable", scope="shared", name="told")["status"], "told" in [x["name"] for x in manage(action="list")["servers"]], manage(action="remove", scope="shared", name="told"), manage(action="add", scope="shared", name="asks", url=picky_url)]
    check("and turns it off, on and removes it", got[1:4] == [False, "connected", True] and "told" not in page(), got); check("one that needs a sign-in says so", got[5].get("needs_sign_in") is True and manage(action="remove", scope="shared", name="asks") == {"removed": "asks"}, got)
    shared = json.dumps(config())
    made = manage(action="add", name="mine", url=far + "/keyed", headers={"Authorization": "Bearer ${KEY}"}); r = use("mcp__personal_mine__whoami")
    check("without a scope it is the person's own", made.get("scope") == "personal" and made["status"] == "connected" and r == "Bearer " + state["key"] and "mine" not in page() and json.dumps(config()) == shared and [s["name"] for s in call("/api/me/mcp")["servers"]] == ["mine"], [made, r]); manage(action="remove", name="mine"); check("and goes again", call("/api/me/mcp")["servers"] == [])
    # The same from a chat, where the person pastes the address their browser ended on.
    call("/api/mcp/servers/web/remove", {}); call("/api/mcp/servers", {"name": "pasted", "url": web, "auth": "oauth"}); until("it to ask again", lambda: page()["pasted"]["status"] == "failed")
    def signin(**args): return json.loads(use("mcp_signin", server="pasted", **args))
    f = signin(action="start"); q = approve({"authorization_url": f.get("sign_in_url", "")}, "c5"); n = len(granted); paste = f"{q.get('redirect_uri')}?code=c5&state={q.get('state')}"
    check("a chat gets a link that comes back to this machine", list(f) == ["sign_in_url"] and q["redirect_uri"] == "http://127.0.0.1:8765/mcp/oauth/callback" and q["code_challenge_method"] == "S256", f)
    check("a second start says one is open", "already open" in signin(action="start").get("error", ""))
    got = [signin(action="finish", url=u) for u in ("not an address", q["redirect_uri"], paste.replace(q["state"], "forged"))]; check("a wrong paste signs nobody in and spends nothing", ["whole address" in got[0]["error"], "whole address" in got[1]["error"], got[2]["signed_in"]] == [True, True, False] and len(granted) == n, got)
    got = [signin(action="finish", url=paste), signin(action="finish", url=paste)]; check("the pasted address signs in, once", got[0] == {"signed_in": True, "message": "Signed in. The server's tools are back."} and got[1]["signed_in"] is False and "already used" in got[1]["error"] and len(granted) == n + 1, got)
    r = use("mcp__pasted__whoami"); check("and the server's tools are back", r == "Bearer " + granted[-1], r)
    f = signin(action="start"); q = approve({"authorization_url": f["sign_in_url"]}, "c6"); got = signin(action="finish", url=f"{q['redirect_uri']}?error=access_denied&state={q['state']}"); check("a refusal is passed on, and the login stays", got["signed_in"] is False and "turned the sign-in down" in got["error"] and use("mcp__pasted__whoami") == "Bearer " + granted[-1], got)
    call("/api/mcp/servers/pasted/remove", {})
    # An app registered by hand comes back to the one address all servers share.
    call("/api/mcp/servers", {"name": "picky", "url": picky_url}); until("it to ask for a sign-in", lambda: page()["picky"]["can_sign_in"]); r = call("/api/mcp/servers/picky/signin", {}); check("a service that registers nobody says what to do", r.get("http") == 400 and "registered there" in r["body"], r)
    call("/api/mcp/servers", {"name": "picky", "url": picky_url, "auth": {"type": "oauth", "client_id": "my-app", "client_secret": "my-secret"}}); until("it to ask again", lambda: page()["picky"]["can_sign_in"])
    f = call("/api/mcp/servers/picky/signin", {}); q = approve(f, "c7"); got = browser(f"/api/mcp/oauth/callback?code=c7&state={q['state']}"); until("it to connect", lambda: page()["picky"]["status"] == "connected")
    check("an app of one's own signs in", q["client_id"] == "my-app" and q["redirect_uri"] == f"http://127.0.0.1:{port}/api/mcp/oauth/callback" and q["scope"] == "read offline_access" and got[0] == 200 and not page()["picky"]["can_sign_in"], [q, got])
    call("/api/mcp/servers/picky/remove", {})
    # The older transport, found without being told.
    call("/api/mcp/servers", {"name": "old", "url": old_url, "headers": {"Authorization": "Bearer old-key"}}); until("the older server", lambda: page()["old"]["status"] == "connected"); r = [use("mcp__old__echo", n=n) for n in (1, 2)]
    check("a server of the older transport works", r == ['{"n": 1}', '{"n": 2}'] and old_seen[-1][1] == "pong", [r, old_seen])
    call("/api/mcp/servers", {"name": "old", "url": old_url, "transport": "sse", "token": "wrong"}); until("it to be refused", lambda: page()["old"]["status"] == "failed"); check("a refused token isn't a missing sign-in", "401" in page()["old"]["error"] and not page()["old"]["can_sign_in"], page()["old"]); call("/api/mcp/servers/old/remove", {})

    # A server that never signed in needs a sign-in, whether or not this Nako renews logins.
    for mode in ("on", "off"):
        if mode == "off": srv.send_signal(signal.SIGTERM); srv.wait(20); srv = subprocess.Popen([sys.argv[1]], env={k: v for k, v in env.items() if k != "NAKO_BLOOD_BACKGROUND"}, cwd=top + "/w", stderr=open(top + "/log", "a")); until("the server", up)
        call("/api/mcp/servers", {"name": "fresh", "url": far + "/signed", "auth": "oauth"}); until("it to be refused", lambda: page()["fresh"]["status"] == "failed"); r = call("/api/mcp/servers/fresh/test", {})
        check(f"with background work {mode}, a server that never signed in asks for a sign-in", "Sign-in needed" in page()["fresh"]["error"] and not r["ok"] and "renew" not in r["error"] and (mode == "on" or "Sign-in needed" in r["error"]), [page()["fresh"], r]); call("/api/mcp/servers/fresh/remove", {})
    # A portal others can reach describes itself to services that read that instead of registering it.
    srv.send_signal(signal.SIGTERM); srv.wait(20); srv = subprocess.Popen([sys.argv[1]], env={**env, "NAKO_BLOOD_ORIGIN": "https://nako.example"}, cwd=top + "/w", stderr=open(top + "/log", "a")); until("the server", up)
    call("/api/mcp/servers", {"name": "picky", "url": picky_url}); until("it to ask for a sign-in", lambda: page()["picky"]["can_sign_in"]); f = call("/api/mcp/servers/picky/signin", {}); q = approve(f, "c8"); about = browser("/api/mcp/oauth/client"); said = json.loads(about[1])
    check("the portal's own page names it, without a login", about[0] == 200 and q["client_id"] == said["client_id"] == "https://nako.example/api/mcp/oauth/client" and q["redirect_uri"] in said["redirect_uris"], [q, about])
    got = browser(f"/api/mcp/oauth/callback?code=c8&state={q['state']}"); until("it to connect", lambda: page()["picky"]["status"] == "connected"); check("and signs in", got[0] == 200 and len(registered) == 2, [got, len(registered)]); call("/api/mcp/servers/picky/remove", {})
    until("the local server", lambda: page()["local"]["status"] == "connected")

    time.sleep(0.5); s = new("mcp__local__wait {}"); time.sleep(0.5); t = time.time(); srv.send_signal(signal.SIGTERM); code = srv.wait(20)
    check("it shuts down cleanly", code == 0 and time.time() - t < 12, [code, time.time() - t]); check("no server process is left", pids() and not any(alive(p) for p in pids()), pids())
    log = open(top + "/log").read(); check("no key or login is in the log", not any(k in log for k in ("login1", "login2", "Bearer", "typed-key", "grant0")), log)
finally:
    if srv.poll() is None: srv.kill()
    for p in pids():
        if alive(p): os.kill(int(p), 9)
    shutil.rmtree(top, ignore_errors=True)
print(bad, "wrong"); sys.exit(bool(bad))
