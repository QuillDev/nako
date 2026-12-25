"""Runs image_generate through both versions against a pretend ChatGPT and a pretend agy: python3 image.py <server binary>. Nothing real is called."""
import os, sys; sys.path.insert(0, os.path.dirname(os.path.abspath(__file__))); import offline
import base64, http.server, json, os, re, shutil, signal, socket, sqlite3, subprocess, sys, tempfile, threading, time, urllib.error, urllib.request
here = os.path.dirname(os.path.abspath(__file__)); top = tempfile.mkdtemp(prefix="nako-image-"); home = top + "/home"; bad = 0; asked = []
PNG = b"\x89PNG\r\n\x1a\n" + os.urandom(3_000_000); JPEG = b"\xff\xd8\xff\xe0abc"
b64 = lambda s: base64.urlsafe_b64encode(json.dumps(s).encode()).decode().rstrip("=")
LOGIN = f"x.{b64({'exp': 4102444800, 'https://api.openai.com/auth': {'chatgpt_account_id': 'acct-1'}})}.y"
G, A = {"provider": "openai-codex"}, {"provider": "antigravity"}
calls = [{"prompt": ""}, {"prompt": "x", "size": "big"}, {"prompt": "A red square!", **G}, {"prompt": "edit é", "reference_images": ["photo.jpg", "odd.bin"], "size": "auto", "model": "other", "output_path": "out/deep/pic.png", **G},
  {"prompt": "x", "reference_images": ["missing.png"], **G}, {"prompt": "refused", **G}, {"prompt": "http 500", **G}, {"prompt": "nothing", **G}, {"prompt": "first in order", "reference_images": ["photo.jpg"]}, {"prompt": "no reference", **A}]
class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["content-length"])))
        if "/openai-codex" in self.path:
            asked.append([self.path, {k: self.headers[k] for k in ("authorization", "originator", "ChatGPT-Account-ID", "accept", "content-type")}, body]); p = body["input"][0]["content"][0]["text"]
            if p == "http 500": self.send_response(500); self.end_headers(); self.wfile.write(b"broken"); return
            events = [{"type": "response.failed", "response": {"error": {"message": "not allowed"}}}] if p == "refused" else [{"type": "response.completed"}] if p == "nothing" else [{"type": "response.output_item.done", "item": {"type": "image_generation_call", "result": base64.b64encode(PNG).decode()}}]
        else:
            ms = body["messages"]; at = max(i for i, m in enumerate(ms) if m["role"] == "user"); c = ms[at]["content"]; c = c if isinstance(c, str) else c[0]["text"]; go = c.startswith("run ") and not any(m["role"] == "tool" for m in ms[at:])
            call = {"tool_calls": [{"index": 0, "id": "c", "type": "function", "function": {"name": "image_generate", "arguments": json.dumps(calls[int(c.split()[1])])}}]} if go else {"content": "Done"}
            events = [{"choices": [{"index": 0, "delta": call}]}, {"choices": [{"index": 0, "delta": {}, "finish_reason": "tool_calls" if go else "stop"}]}]
        self.send_response(200); self.send_header("content-type", "text/event-stream"); self.end_headers()
        try:
            for e in events: self.wfile.write(f"data: {json.dumps(e)}\n\n".encode())
            self.wfile.write(b"data: [DONE]\n\n")
        except OSError: pass
web = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H); web.daemon_threads = True; threading.Thread(target=web.serve_forever, daemon=True).start(); site = f"http://127.0.0.1:{web.server_port}"
with socket.socket() as s: s.bind(("127.0.0.1", 0)); port = s.getsockname()[1]
AGY = f"""#!{sys.executable}
import json, os, re, shutil, sys
a = sys.argv[1:]; open("{top}/agy-calls", "a").write(json.dumps([a, open(".agents/agents/nako-image.md").read(), sorted(os.listdir("."))]) + "\\n")
if a[0] == "acp": sys.exit(1)
ref = re.search(r"^/.*reference-1.*$", a[-1], re.M); folder = os.environ["HOME"] + "/.gemini/antigravity-cli/brain/chat1"; shutil.rmtree(folder, ignore_errors=True); os.makedirs(folder)
print("noise"); print(json.dumps({{"event": "init", "conversation_id": "chat1"}}))
if ref: shutil.copy(ref[0], folder + "/result.jpg")
print(json.dumps({{"event": "result", "result": {{"response": " Saved " if ref else "I can't draw that"}}}}))
"""
env = {k: v for k, v in os.environ.items() if not k.startswith(("NAKO_", "HERMES_", "OPENAI", "XDG_"))} | {"HOME": top + "/user", "TMPDIR": top + "/tmp", "PATH": top + "/bin:/usr/bin:/bin", "DBUS_SESSION_BUS_ADDRESS": "unix:path=/nonexistent"}
# Without the pretend agy nothing may be found, or the person's own would run.
if shutil.which("agy", path="/usr/bin:/bin"): sys.exit("a real agy is in /usr/bin or /bin, so this can't run here")
def fixtures():
    for d in ("home", "user", "tmp", "bin"): shutil.rmtree(f"{top}/{d}", ignore_errors=True); os.makedirs(f"{top}/{d}")
    open(top + "/bin/agy", "w").write(AGY); os.chmod(top + "/bin/agy", 0o755); open(top + "/agy-calls", "w").close(); asked.clear()
    open(home + "/photo.jpg", "wb").write(JPEG); open(home + "/odd.bin", "wb").write(b"odd"); json.dump({"providers": {"openai-codex": {"tokens": {"access_token": LOGIN}}}}, open(home + "/auth.json", "w")); json.dump(calls, open(top + "/calls.json", "w"))
def files():
    out = {}
    for d in ("images", "out"):
        for at, _, names in os.walk(f"{home}/{d}"):
            for n in names: raw = open(f"{at}/{n}", "rb").read(); out[clean(f"{at}/{n}")] = "png" if raw == PNG else "jpeg" if raw == JPEG else len(raw)
    return out
def clean(v): return json.loads(re.sub(r"nako-agy-image-\w+", "AGY", re.sub(r"\d{4}-\d\d-\d\dT[\d-]+Z", "WHEN", json.dumps(v))))
def seen(): return clean([asked, [json.loads(l) for l in open(top + "/agy-calls")], files(), os.listdir(top + "/tmp")])
def call(path, body=None):
    kind = "application/json"
    if path == "/api/sessions": kind = "multipart/form-data; boundary=zz"; body = ('--zz\r\nContent-Disposition: form-data; name="text"\r\n\r\n%s\r\n--zz--\r\n' % body).encode()
    elif body is not None: body = json.dumps(body).encode()
    with urllib.request.urlopen(urllib.request.Request(f"http://127.0.0.1:{port}{path}", body, {"authorization": "Bearer made-up", "content-type": kind}), timeout=20) as a: return json.loads(a.read())
def until(f, secs=30):
    end = time.time() + secs
    while time.time() < end:
        try:
            if v := f(): return v
        except (urllib.error.URLError, OSError, ValueError): pass
        time.sleep(0.03)
def rows(s):
    d = sqlite3.connect(f"file:{home}/nako.db?mode=ro", uri=True); r = [json.loads(i[0]) for i in d.execute("select content from messages where session_id=? and role='tool' order by id", (s,))]; d.close(); return r
def start():
    full = env | {"NAKO_BLOOD_PORT": str(port), "NAKO_BLOOD_DB": home + "/nako.db", "NAKO_BLOOD_TOKEN": "made-up", "NAKO_BLOOD_PROVIDER_PROXY": site}
    p = subprocess.Popen([os.path.abspath(sys.argv[1])], env=full, cwd=home, stderr=open(top + "/log", "a")); until(lambda: call("/api/me")); return p
def save(on):
    config = {"model": {"provider": "pretend", "default": "fake", "base_url": site + "/v1"}, "modules": {"image": {"enabled": on, "settings": {"providers": ["antigravity", "openai-codex"]}}}}
    d = sqlite3.connect(home + "/nako.db", timeout=10); d.execute("insert or replace into kv(key, value) values('config:default', ?)", (json.dumps(config),)); d.commit(); d.close()
def turn(i, s=None):
    if s: call(f"/api/sessions/{s}/messages", {"text": f"run {i}"})
    else: s = call("/api/sessions", f"run {i}")["session"]
    until(lambda: not call(f"/api/sessions/{s}")["running"], 60); return s
def check(what, ok, got=""):
    global bad
    if not ok: bad += 1
    print("ok   " if ok else "WRONG", what, "" if ok else json.dumps(got, default=str)[:1500])
try:
    fixtures(); ran = subprocess.run([shutil.which("bun"), here + "/image.ts", top + "/calls.json", home, site + "/openai-codex"], env=env, capture_output=True, text=True, timeout=120)
    if ran.returncode: sys.exit(ran.stderr[-2000:])
    ts = [clean(json.loads(l)) for l in ran.stdout.splitlines()]; ts_seen = seen(); fixtures(); p = start()
    try:
        save(False); s = turn(2); check("it is refused while the image module is off", "error" in rows(s)[0] and not asked and not files(), rows(s))
        save(True)
        s = None
        for i in range(len(calls)): s = turn(i, s)
        mine, mine_seen = clean(rows(s)), seen()
        for c, x, y in zip(calls, ts, mine, strict=True): check(json.dumps(c)[:80], x == y, [x, y])
        for what, x, y in zip(("ChatGPT was asked the same", "agy was run the same", "the same files were saved", "nothing is left in the temporary folder"), ts_seen, mine_seen): check(what, x == y, [str(x)[:600], str(y)[:600]])
        check("the login is saved nowhere in the chat", LOGIN not in json.dumps(rows(s)))
        os.remove(top + "/bin/agy"); before = len(rows(s)); turn(9, s); r = rows(s)[before]; check("the other subscription stands in and says so", r.get("provider") == "openai-codex" and "isn't set up here" in r.get("note", ""), r)
        os.remove(home + "/auth.json"); before = len(rows(s)); turn(2, s); r = rows(s)[before]; check("without a subscription it says so", "No image provider" in r.get("error", ""), r)
        p.send_signal(signal.SIGTERM); check("the server stops", p.wait(30) == 0)
    finally:
        if p.poll() is None: p.kill(); p.wait()
finally: shutil.rmtree(top, ignore_errors=True)
print(bad, "wrong"); sys.exit(bool(bad))
