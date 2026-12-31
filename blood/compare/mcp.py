"""Checks the Blood MCP connection against a made-up server process: python3 mcp.py <compare binary>."""
import os, sys; sys.path.insert(0, os.path.dirname(os.path.abspath(__file__))); import offline
import http.server, json, os, shutil, subprocess, sys, tempfile, threading, time
top = tempfile.mkdtemp(prefix="nako-mcp-")
open(top + "/server.py", "w").write('''
import json, os, sys, threading
lock = threading.Lock(); cancelled = []; pinged = []
def out(m):
    with lock: sys.stdout.write(json.dumps({"jsonrpc": "2.0", **m}) + "\\n"); sys.stdout.flush()
print("not json", flush=True)
sys.stderr.write("noise " * 40000); sys.stderr.flush()
for line in sys.stdin:
    m = json.loads(line); i = m.get("id"); k = m.get("method")
    if k is None: pinged.append(m); continue
    if k == "initialize": out({"id": "p", "method": "ping"}); out({"id": i, "result": {"protocolVersion": m["params"]["protocolVersion"], "serverInfo": m["params"]["clientInfo"]}})
    elif k == "env": out({"id": i, "result": {"given": os.environ.get("GIVEN"), "secret": os.environ.get("MADE_UP_SECRET"), "path": "PATH" in os.environ, "ping": pinged}})
    elif k == "slow": threading.Timer(0.8, out, [{"id": i, "result": "slow"}]).start()
    elif k == "quick": out({"id": i, "result": "quick"})
    elif k == "refuse": out({"id": i, "error": {"code": -32602, "message": "bad arguments"}})
    elif k == "notifications/cancelled": cancelled.append(m["params"])
    elif k == "cancelled": out({"id": i, "result": cancelled})
    elif k == "big": out({"id": i, "result": {"got": len(m["params"]["pad"]), "pad": "y" * 300000}})
    elif k == "crash": sys.stderr.write("\\nmissing api key"); sys.stderr.flush(); os._exit(3)
''')
try:
    p = subprocess.run([sys.argv[1], "mcp", sys.executable, top + "/server.py"], capture_output=True, text=True, timeout=60, env={**os.environ, "MADE_UP_SECRET": "x"})
    if p.returncode: sys.exit(f"exited {p.returncode}: {p.stderr[-1500:]}")
    got = {r[0]: r[1:] for r in map(json.loads, p.stdout.splitlines())}
    left = subprocess.run(["pgrep", "-f", top], capture_output=True, text=True).stdout.split()
finally: shutil.rmtree(top, ignore_errors=True)
late = "MCP error -32001: Request timed out"
want = {
    "initialize": [{"protocolVersion": "2025-11-25", "serverInfo": {"name": "nako-bun", "version": "0.1.0"}}, ""], "ready": [None, ""],
    "env": [{"given": "filled", "secret": None, "path": True, "ping": [{"jsonrpc": "2.0", "id": "p", "result": {}}]}, ""],
    "quick": ["quick", ""], "slow": ["slow", ""], "quick first": [True], "refused": [None, "MCP error -32602: bad arguments"], "late": [None, late],
    "big": [{"got": 300000, "pad": "y" * 300000}, ""], "crash": [None, "MCP error -32000: Connection closed"],
}
bad = 0
def check(what, ok, said):
    global bad
    if not ok: bad += 1; print("WRONG", what, json.dumps(said)[:600])
for k, v in want.items(): check(k, got.get(k) == v, got.get(k))
c = got["cancelled"][0]; check("the server hears of the timeout", len(c) == 1 and c[0]["reason"] == late, c)
check("its last words are kept", got["tail"][0].endswith("missing api key") and len(got["tail"][0]) <= 500, got["tail"])
check("nothing is left running", not left, left)

# Over HTTP.
seen = []; strays = []; runs = []
class Far(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_POST(self): strays.append(dict(self.headers)); self.send_response(200); self.send_header("content-length", "0"); self.end_headers()
far = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Far); threading.Thread(target=far.serve_forever, daemon=True).start()
class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def give(self, status, body=b"", **headers):
        self.send_response(status)
        for k, v in headers.items(): self.send_header(k.replace("_", "-"), v)
        self.send_header("content-length", str(len(body))); self.end_headers(); self.wfile.write(body)
    def stream(self, *events):
        self.send_response(200); self.send_header("content-type", "text/event-stream"); self.send_header("connection", "close"); self.end_headers()
        for e in events: self.wfile.write(e.encode()); self.wfile.flush()
        self.close_connection = True
    def do_GET(self):
        seen.append(("GET", self.headers["last-event-id"], self.headers["mcp-session-id"]))
        self.stream("data: " + json.dumps({"jsonrpc": "2.0", "id": 3, "result": "resumed"}) + "\n\n")
    def do_POST(self):
        m = json.loads(self.rfile.read(int(self.headers["content-length"]))); i = m.get("id"); k = m.get("method"); h = self.headers
        if self.path == "/near": return self.give(307, location="/mcp")
        if self.path == "/far": return self.give(307, location=f"http://127.0.0.1:{far.server_port}/mcp")
        seen.append((k, m.get("params"), h["mcp-session-id"], h["mcp-protocol-version"], h["authorization"], h["x-own"], "result" in m)); runs.append(k)
        ok = lambda v: json.dumps({"jsonrpc": "2.0", "id": i, "result": v})
        try:
            if i is None or k is None: self.give(202)
            elif k == "initialize": self.give(200, ok({"protocolVersion": "2025-11-25"}).encode(), content_type="application/json; charset=utf-8", mcp_session_id="s-1")
            elif k in ("json", "seen"): self.give(200, ok(k).encode(), content_type="application/json")
            elif k == "stream": self.stream(": hi\n\n", 'data: {"jsonrpc":"2.0","method":"notifications/progress"}\n\n', 'data: {"jsonrpc":"2.0","id":"q","method":"ping"}\n\n', "event: message\ndata: " + ok("streamed") + "\n\n")
            elif k == "resume": self.stream("id: e7\ndata:\n\n")
            elif k == "cut": self.stream(": nothing\n\n")
            elif k == "refuse": self.give(500, b"broken")
            elif k == "login": self.give(401, b"who", www_authenticate='Bearer resource_metadata="http://x/y"')
            elif k == "text": self.give(200, b"hi", content_type="text/plain")
            elif k == "late": time.sleep(1.5); self.give(200, ok("late").encode(), content_type="application/json")
        except (BrokenPipeError, ConnectionResetError): pass
srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H); threading.Thread(target=srv.serve_forever, daemon=True).start()
p = subprocess.run([sys.argv[1], "mcp-http", f"http://127.0.0.1:{srv.server_port}"], capture_output=True, text=True, timeout=60)
if p.returncode: sys.exit(f"exited {p.returncode}: {p.stderr[-1500:]}")
got = {r[0]: r[1:] for r in map(json.loads, p.stdout.splitlines())}
closed = "MCP error -32000: Connection closed"; post = "Streamable HTTP error: Error POSTing to endpoint: "
over = {
    "initialize": [{"protocolVersion": "2025-11-25"}, ""], "ready": [None, ""], "json": ["json", "", 0, ""], "stream": ["streamed", "", 0, ""], "resume": ["resumed", "", 0, ""],
    "cut": [None, closed, 0, ""], "refuse": [None, post + "broken", 500, ""], "login": [None, post + "who", 401, 'Bearer resource_metadata="http://x/y"'],
    "text": [None, "Streamable HTTP error: Unexpected content type: text/plain", 0, ""], "late": [None, late, 0, ""], "seen": ["seen", "", 0, ""],
    "near": ["json", ""], "far": [None, post + "Redirect not followed"], "stopped": [None, "Interrupted"],
}
for k, v in over.items(): check("http " + k, got.get(k) == v, got.get(k))
check("https is refused while it is off", "turned off" in got["https"][1], got["https"])
check("the first request has no session, later ones do", seen[0][2:] == (None, None, "Bearer made-up", "yes", False) and all(x[2:6] == ("s-1", "2025-11-25", "Bearer made-up", "yes") for x in seen[1:] if x[0] != "GET"), seen)
check("the server's ping is answered", any(x[0] is None and x[6] for x in seen), seen)
check("a broken stream resumes after its last event", ("GET", "e7", "s-1") in seen, seen)
check("a tool never runs twice", runs.count("cut") == 1 and runs.count("resume") == 1, runs)
check("a timeout is told to the server", any(x[0] == "notifications/cancelled" and x[1]["reason"] == late for x in seen), seen)
check("a login never follows a redirect to another server", not strays, strays)

# Saved logins, all made up.
import base64, urllib.parse
forms = []
class Auth(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_POST(self):
        f = dict(urllib.parse.parse_qsl(self.rfile.read(int(self.headers["content-length"])).decode())); forms.append((f, self.headers["authorization"]))
        status, body = {"gone": (400, {"error": "invalid_grant", "error_description": "used already"}), "html": (502, None)}.get(f["refresh_token"], (200, {"access_token": "new", "token_type": "Bearer", "expires_in": 3600}))
        if f["refresh_token"] == "rotates": body["refresh_token"] = "next"
        raw = json.dumps(body).encode() if body else b"<html>"
        self.send_response(status); self.send_header("content-length", str(len(raw))); self.end_headers(); self.wfile.write(raw)
auth = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Auth); threading.Thread(target=auth.serve_forever, daemon=True).start()
home = tempfile.mkdtemp(prefix="nako-mcp-"); d = home + "/mcp-tokens"; os.mkdir(d, 0o700)
def login(name, refresh, ends, client={"client_id": "c d"}, meta={}):
    json.dump({"access_token": "old", "refresh_token": refresh, "expires_at": time.time() + ends}, open(f"{d}/{name}.json", "w"))
    if client: json.dump(client, open(f"{d}/{name}.client.json", "w"))
    json.dump({"token_endpoint": f"http://127.0.0.1:{auth.server_port}/token", **meta}, open(f"{d}/{name}.meta.json", "w"))
login("over", "a+b &\u00e9", -10); login("soon", "rotates", 30); login("fresh", "x", 600); login("gone", "gone", -10); login("html", "html", -10); login("bare", "x", -10, client=None)
login("basic", "x", -10, {"client_id": "c", "client_secret": "s"}); login("post", "x", -10, {"client_id": "c", "client_secret": "s"}, {"token_endpoint_auth_methods_supported": ["client_secret_post"]})
login("https", "x", -10, meta={"token_endpoint": "https://127.0.0.1:1/token"})
names = ["over", "soon", "fresh", "gone", "html", "bare", "basic", "post", "https"]
try:
    p = subprocess.run([sys.argv[1], "mcp-renew", home, *names], capture_output=True, text=True, timeout=60)
    if p.returncode: sys.exit(f"exited {p.returncode}: {p.stderr[-1500:]}")
    got = {r[0]: r[1:] for r in map(json.loads, p.stdout.splitlines())}; saved = {n: json.load(open(f"{d}/{n}.json")) for n in names}
    mode = os.stat(d + "/over.json").st_mode & 0o777; files = os.listdir(d)
finally: shutil.rmtree(home, ignore_errors=True)
last = {"over": ["", "new"], "soon": ["", "new"], "fresh": ["", "old"], "gone": ["used already", "old"], "html": ["The sign-in server answered HTTP 502", "old"], "bare": ["Cannot refresh bare: missing client file", "old"], "basic": ["", "new"], "post": ["", "new"]}
for k, v in last.items(): check("login " + k, got.get(k) == v, got.get(k))
check("https sign-in servers are refused while it is off", "turned off" in got["https"][0] and got["https"][1] == "old", got["https"])
check("the refresh token is kept or replaced", saved["over"]["refresh_token"] == "a+b &\u00e9" and saved["soon"]["refresh_token"] == "next", saved)
check("the new end is saved", 3500 < saved["over"]["expires_at"] - time.time() < 3700, saved["over"])
check("the form arrives intact", forms[0] == ({"grant_type": "refresh_token", "refresh_token": "a+b &\u00e9", "client_id": "c d"}, None), forms[0])
check("a client secret goes where the server wants it", ("client_secret" not in forms[-2][0], forms[-2][1], forms[-1][0].get("client_secret"), forms[-1][1]) == (True, "Basic " + base64.b64encode(b"c:s").decode(), "s", None), forms[-2:])
check("logins stay private, with nothing left over", mode == 0o600 and not any(".tmp" in f for f in files), [oct(mode), files])
print(len(last) + 6 + len(want) + 3 + len(over) + 7, "checks,", bad, "wrong"); sys.exit(bool(bad))
