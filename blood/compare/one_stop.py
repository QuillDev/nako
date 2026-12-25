"""Stops long replies one at a time and checks that each one's model call ends: python3 one_stop.py <server binary> <replies>. threads.py runs it under task limits.
Stopping every chat at once would hide a call that is never cancelled, because the ended ones free threads for it."""
import os, sys; sys.path.insert(0, os.path.dirname(os.path.abspath(__file__))); import offline
import http.server, json, os, shutil, socket, subprocess, sys, tempfile, threading, time, urllib.error, urllib.request
top = tempfile.mkdtemp(prefix="nako-stop-"); home = top + "/home"; os.makedirs(home); os.makedirs(top + "/w"); many = int(sys.argv[2]); bad = 0; open_calls = set(); lock = threading.Lock()
class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_POST(self):
        said = [m for m in json.loads(self.rfile.read(int(self.headers["content-length"])))["messages"] if m["role"] == "user"][-1]["content"]; said = said if isinstance(said, str) else said[0]["text"]
        # Naming a new chat is a call of its own that ends by itself, so it isn't counted as a reply.
        if not said.startswith("<chat>"):
            with lock: open_calls.add(said)
        self.send_response(200); self.send_header("content-type", "text/event-stream"); self.send_header("connection", "close"); self.end_headers()
        try:
            for _ in range(600 if said.startswith("long") else 1): self.wfile.write(b'data: {"choices":[{"index":0,"delta":{"content":"x"}}]}\n\n'); self.wfile.flush(); time.sleep(0.2)
            self.wfile.write(b'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
        except OSError: pass
        with lock: open_calls.discard(said)
        self.close_connection = True
model = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H); model.daemon_threads = True; threading.Thread(target=model.serve_forever, daemon=True).start()
with socket.socket() as s: s.bind(("127.0.0.1", 0)); port = s.getsockname()[1]
env = {**os.environ, "NAKO_BLOOD_PORT": str(port), "NAKO_BLOOD_DB": home + "/nako.db", "NAKO_BLOOD_TOKEN": "made-up", "NAKO_BLOOD_MODEL_URL": f"http://127.0.0.1:{model.server_port}/v1", "NAKO_BLOOD_MODEL": "fake"}
srv = subprocess.Popen([sys.argv[1]], env=env, cwd=top + "/w", stderr=open(top + "/log", "w"))
def call(path, body=None):
    kind = "application/json"
    if path == "/api/sessions": kind = "multipart/form-data; boundary=zz"; body = ('--zz\r\nContent-Disposition: form-data; name="text"\r\n\r\n%s\r\n--zz--\r\n' % body).encode()
    elif body is not None: body = json.dumps(body).encode()
    with urllib.request.urlopen(urllib.request.Request(f"http://127.0.0.1:{port}{path}", body, {"authorization": "Bearer made-up", "content-type": kind}), timeout=10) as a: return json.loads(a.read())
def until(f, secs):
    end = time.time() + secs
    while time.time() < end:
        try:
            if f(): return True
        except urllib.error.URLError: pass
        time.sleep(0.05)
    return False
def check(what, ok, got=""):
    global bad
    if not ok: bad += 1
    print("ok   " if ok else "WRONG", what, "" if ok else got, flush=True)
try:
    check("the server starts", until(lambda: call("/api/me"), 15), open(top + "/log").read()[-400:])
    chats = [call("/api/sessions", f"long {i}")["session"] for i in range(many)]
    check(f"{many} replies run at once", until(lambda: len(open_calls) == many, 15), len(open_calls))
    for i in (0, many // 2, many - 1):
        call(f"/api/sessions/{chats[i]}/stop", {})
        check(f"stopping reply {i + 1} of {many} ends its model call and no other", until(lambda: f"long {i}" not in open_calls, 5) and not call(f"/api/sessions/{chats[i]}")["running"], sorted(open_calls))
        check("  the others go on", len(open_calls) >= many - 3, len(open_calls))
    s = call("/api/sessions", "quick")["session"]
    check("a new chat is still answered", until(lambda: not call(f"/api/sessions/{s}")["running"], 10))
finally:
    srv.kill(); srv.wait(); shutil.rmtree(top, ignore_errors=True)
print(bad, "wrong"); sys.exit(bool(bad))
