"""Saved values, timers, notes, posts and log entries of a made-up custom module, on a built server with a pretend Slack:
python3 module_asks.py <server binary>. Everything is made up. Run it where there is no network."""
import base64, hashlib, http.server, json, os, shutil, signal, socket, sqlite3, struct, subprocess, sys, tempfile, threading, time, urllib.error, urllib.parse, urllib.request
top = tempfile.mkdtemp(prefix="nako-asks-"); home = top + "/home"; mod = home + "/modules/toy"; os.makedirs(mod); os.makedirs(top + "/w"); bad = 0
# The program does what the test writes into its `do` folder and leaves the answer beside it.
TOY = r'''#!/usr/bin/python3 -I
import json, os, sys, threading, time
here = os.path.dirname(os.path.abspath(__file__)); lock = threading.Lock(); asked = {}; count = [0]
def note(*a): open(here + "/log", "a").write(json.dumps(a) + "\n")
def say(v):
    with lock: sys.stdout.write(json.dumps({"jsonrpc": "2.0", **v}) + "\n"); sys.stdout.flush()
def look():
    while True:
        for n in sorted(os.listdir(here + "/do")):
            if not n.endswith(".ask"): continue
            m = json.load(open(here + "/do/" + n)); os.remove(here + "/do/" + n); id = f"q-{os.getpid()}-{n[:-4]}"; asked[id] = n[:-4]; say({"id": id, **m})
        time.sleep(.02)
note("start", os.getpid())
for line in sys.stdin:
    m = json.loads(line); id = m.get("id"); how = m.get("method"); p = m.get("params") or {}
    if how == "initialize": say({"id": id, "result": {"protocolVersion": p["protocolVersion"], "capabilities": {}, "serverInfo": {"name": "toy", "version": "1"}}})
    elif how == "nako/configure": say({"id": id, "result": {}}); note("configure"); threading.Thread(target=look, daemon=True).start() if not count[0] else None; count[0] += 1
    elif how == "nako/timer":
        note("timer", p["name"], time.time())
        if p["name"] == "slow": threading.Timer(2.5, lambda id=id: say({"id": id, "result": {}})).start()
        else: say({"id": id, "error": {"code": 1, "message": "tick trouble"}})
    elif how == "nako/choices": say({"id": id, "result": {"choices": [{"id": "a", "label": "Apple"}, {"id": "b", "label": "Bean"}]}})
    elif how is None and id in asked:
        open(here + "/do/" + asked[id] + ".tmp", "w").write(json.dumps({k: m[k] for k in ("result", "error") if k in m})); os.replace(here + "/do/" + asked[id] + ".tmp", here + "/do/" + asked[id] + ".said")
'''
ALL = ["store", "timers", "notify", "post", "log"]
M = {"nako": 1, "title": "Toy", "run": ["./toy"], "can": ALL, "settings": [{"key": "fruit", "label": "Fruit", "kind": "list", "default": [], "choices": "ask"}, {"key": "size", "label": "Size", "kind": "list", "default": [], "choices": [{"id": "s", "label": "Small"}]}],
  "timers": [{"name": "quick", "every_s": 1}, {"name": "slow", "every_s": 1}]}
def install(m=M):
    os.makedirs(mod + "/do", exist_ok=True)
    for name, body in (("toy", TOY), ("module.json", json.dumps(m))): open(mod + "/." + name, "w").write(body); os.chmod(mod + "/." + name, 0o755); os.replace(mod + "/." + name, mod + "/" + name)
install()
slack = []; socks = []; mode = {"post": "ok"}; hold = threading.Event()
class H(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    def log_message(self, *a): pass
    def do_POST(self):
        raw = self.rfile.read(int(self.headers.get("content-length") or 0)).decode(); method = self.path.split("/")[-1]
        b = dict(urllib.parse.parse_qsl(raw)) if (self.headers.get("content-type") or "").startswith("application/x-www") else json.loads(raw or "{}"); slack.append((method, b)); user = b.get("user") or b.get("users")
        if method == "chat.postMessage" and mode["post"] == "hold": hold.wait(30)
        said = {"auth.test": {"team_id": "TEAM", "user_id": "UBOT", "bot_id": "BSELF"}, "apps.connections.open": {"url": f"ws://127.0.0.1:{fake.server_port}/socket"}, "users.info": {"user": {"id": user, "name": "x", "team_id": "TEAM"}}, "conversations.open": {"channel": {"id": "D" + str(user)}},
          "conversations.info": {"channel": {"id": b.get("channel"), "is_member": True, "is_channel": True}}, "chat.postMessage": {"ts": f"100.{len(slack):06}"}}.get(method, {})
        out = json.dumps({"ok": False, "error": "internal_error"} if method == "chat.postMessage" and mode["post"] == "fail" else {"ok": True, **said}).encode()
        try: self.send_response(200); self.send_header("content-type", "application/json"); self.send_header("content-length", str(len(out))); self.end_headers(); self.wfile.write(out)
        except OSError: pass
    def do_GET(self):
        key = base64.b64encode(hashlib.sha1((self.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode()).digest()).decode(); self.wfile.write(f"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {key}\r\n\r\n".encode()); self.close_connection = True
        d = b'{"type":"hello"}'; self.wfile.write(bytes([0x81, len(d)]) + d); self.wfile.flush(); socks.append(1)
        try:
            while h := self.rfile.read(2): n = h[1] & 127; n = struct.unpack(">H", self.rfile.read(2))[0] if n == 126 else n; self.rfile.read(4 + n)
        except OSError: pass
fake = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H); fake.daemon_threads = True; fake.handle_error = lambda *a: None; threading.Thread(target=fake.serve_forever, daemon=True).start()
with socket.socket() as s: s.bind(("127.0.0.1", 0)); port = s.getsockname()[1]
env = {"PATH": "/usr/bin:/bin", "HOME": top, "NAKO_DRAIN_TIMEOUT_S": "0", "NAKO_BLOOD_BACKGROUND": "1", "NAKO_BLOOD_PORT": str(port), "NAKO_BLOOD_DB": home + "/nako.db", "NAKO_BLOOD_TOKEN": "made-up", "NAKO_BLOOD_SLACK_API": f"http://127.0.0.1:{fake.server_port}/slack"}
open(home + "/.env", "w").write("SLACK_BOT_TOKEN=fake-bot\nSLACK_APP_TOKEN=fake-app\n")
def call(path, body=None):
    try:
        with urllib.request.urlopen(urllib.request.Request(f"http://127.0.0.1:{port}{path}", None if body is None else json.dumps(body).encode(), {"authorization": "Bearer made-up", "content-type": "application/json"}), timeout=10) as a: return json.loads(a.read() or "null")
    except urllib.error.HTTPError as e: return {"status": e.code, "body": e.read().decode()}
def until(f, secs=15):
    end = time.time() + secs
    while time.time() < end:
        try:
            if v := f(): return v
        except (OSError, ValueError): pass
        time.sleep(0.05)
def check(what, ok, got=""):
    global bad; bad += not ok; print("ok   " if ok else "WRONG", what, "" if ok else json.dumps(got, default=str)[:900], flush=True)
def rows(q, *a): d = sqlite3.connect(home + "/nako.db", timeout=10); r = d.execute(q, a).fetchall(); d.commit(); d.close(); return r
n = [0]
def ask(method, params=None, wait=True):
    n[0] += 1; at = f"{mod}/do/{n[0]:04}"; open(at + ".new", "w").write(json.dumps({"method": method, "params": params or {}})); os.replace(at + ".new", at + ".ask")
    return until(lambda: os.path.exists(at + ".said") and json.load(open(at + ".said")), 10) if wait else at
notes = lambda kind: [x for x in map(json.loads, open(mod + "/log")) if x[0] == kind] if os.path.exists(mod + "/log") else []
inbox = lambda: [x[0] for x in rows("select m.content from messages m join sessions s on s.id = m.session_id where s.chat_id = 'inbox' order by m.id")]
posts = lambda text: [b for m, b in list(slack) if m == "chat.postMessage" and text in json.dumps(b)]
one = lambda: next(m for m in call("/api/modules") if m["name"] == "toy")
def start(): socks.clear(); p = subprocess.Popen([os.path.abspath(sys.argv[1])], env=env, cwd=top + "/w", stderr=open(top + "/err", "a")); until(lambda: call("/api/me")); until(lambda: socks); time.sleep(.5); return p
srv = start(); srv.send_signal(signal.SIGTERM); srv.wait(20)
rows("insert or replace into kv values('config:default', ?)", json.dumps({"modules": {"slack": {"enabled": True, "settings": {"my_account": "UOWNER"}}, "toy": {"enabled": True}}})); srv = start()
try:
    until(lambda: notes("configure"))
    # Saved values
    r = ask("nako/store.set", {"key": "a_1", "value": {"n": [1, None]}}); check("a value is saved", r == {"result": {}}, r); r = ask("nako/store.get", {"key": "a_1"}); check("and read back", r == {"result": {"value": {"n": [1, None]}}}, r)
    r = rows("select value from kv where key = 'module:toy:default:a_1'"); check("where the TypeScript keeps it", r and json.loads(r[0][0]) == {"n": [1, None]}, r)
    r = ask("nako/store.get", {"key": "none"}); check("one that isn't there is null", r == {"result": {"value": None}}, r)
    rows("insert into kv values('module:other:default:a_1', '\"secret\"')"); ask("nako/store.set", {"key": "axb", "value": 2}); r = ask("nako/store.list", {"prefix": "a_"}); check("a list has only its own keys that start with exactly that", r == {"result": {"items": [{"key": "a_1", "value": {"n": [1, None]}}]}}, r)
    r = ask("nako/store.delete_if_equal", {"key": "axb", "value": 3}); r2 = ask("nako/store.delete_if_equal", {"key": "axb", "value": 2}); check("delete_if_equal deletes only an equal value", r["result"]["deleted"] is False and r2["result"]["deleted"] is True and not rows("select 1 from kv where key = 'module:toy:default:axb'"), [r, r2])
    ask("nako/store.delete", {"key": "a_1"}); check("delete deletes, and never another module's", not rows("select 1 from kv where key = 'module:toy:default:a_1'") and rows("select 1 from kv where key = 'module:other:default:a_1'"), "")
    for what, how, p in (("no key", "nako/store.set", {"value": 1}), ("no value", "nako/store.set", {"key": "k"}), ("too much", "nako/store.set", {"key": "k", "value": "x" * 1_000_001}), ("no text", "nako/notify", {"key": "k", "text": " "}), ("an unknown place", "nako/post", {"key": "k", "target": "mail:x", "text": "t"})): r = ask(how, p); check(f"{what} is refused", "error" in r, r)
    r = ask("nako/made_up"); check("an unknown method is refused", r["error"]["code"] == -32601, r)
    # Notes and log entries
    for _ in range(2): r = ask("nako/notify", {"key": "n1", "text": "the toy is ready"})
    check("a note reaches the owner's inbox once for one key", r == {"result": {}} and inbox().count("the toy is ready") == 1, inbox())
    e = {"kind": "message", "channel": "box", "channel_name": "Toy box", "message_id": "m1", "text": "hello", "platform": "slack"}
    for _ in range(2): r = ask("nako/log", {"event": e})
    r = rows("select platform, channel, text from platform_events where message_id = 'm1'"); check("a log entry is kept once, under the module's own name", r == [("toy", "box", "hello")], r)
    # Timers and choices
    time.sleep(6); q = [x[2] for x in notes("timer") if x[1] == "quick"]; s = [x[2] for x in notes("timer") if x[1] == "slow"]
    check("a timer runs about every second", len(q) >= 5 and all(.8 < b - a < 1.6 for a, b in zip(q[1:], q[2:])), q); check("one that takes longer never overlaps itself", len(s) >= 2 and all(b - a > 2.4 for a, b in zip(s, s[1:])), s)
    check("a timer that fails keeps running and is named in the log", "the timer quick failed: tick trouble" in open(top + "/err").read(), "")
    until(lambda: one()["fields"][0].get("choices")); f = {x["key"]: x.get("choices") or [] for x in one()["fields"]}; check("Settings gets the choices the program gave, and those in the manifest", [c["id"] for c in f["fruit"]] == ["a", "b"] and [c["id"] for c in f["size"]] == ["s"], f)
    r = call("/api/modules/toy", {"settings": {"size": ["xl"]}, "enabled": True}); check("something that isn't a choice is refused", isinstance(r, dict) and "isn't one of the choices" in r["body"], r)
    # Posts
    for _ in range(3): r = ask("nako/post", {"key": "p1", "target": "slack:C1", "text": "first post"})
    until(lambda: posts("first post")); time.sleep(1); check("a post reaches Slack once for one key", r == {"result": {}} and len(posts("first post")) == 1 and posts("first post")[0]["channel"] == "C1" and not rows("select 1 from kv where key like 'module-post:%'"), posts("first post"))
    ask("nako/post", {"key": "p1", "target": "portal:inbox", "text": "in portal"}); check("the same key counts for every place", "in portal" not in inbox(), inbox())
    ask("nako/post", {"key": "p2", "target": "portal:inbox", "text": "in portal"}); check("a post can go to Portal", "in portal" in inbox(), inbox())
    mode["post"] = "fail"; ask("nako/post", {"key": "p3", "target": "slack:C1", "text": "refused post"}); until(lambda: any("refused post" in x for x in inbox())); count = len(posts("refused post")); time.sleep(2)
    check("one Slack turned down is shown to the owner and not sent again", any("may not have been sent" in x and "refused post" in x for x in inbox()) and len(posts("refused post")) == count, [inbox()[-1], count])
    mode["post"] = "hold"; ask("nako/post", {"key": "p4", "target": "slack:C1", "text": "cut off post"}); until(lambda: posts("cut off post")); srv.kill(); srv.wait(); mode["post"] = "ok"; hold.set(); srv = start(); until(lambda: any("cut off post" in x for x in inbox())); time.sleep(2)
    check("a server killed during a post doesn't send it again, and says so", len(posts("cut off post")) == 1 and sum("may not have been sent" in x and "cut off post" in x for x in inbox()) == 1, [len(posts("cut off post")), inbox()])
    until(lambda: len(notes("start")) >= 3 or notes("start")); ask("nako/post", {"key": "p4", "target": "slack:C1", "text": "cut off post"}); time.sleep(1.5); check("nor when the module asks again with the same key", len(posts("cut off post")) == 1, "")
    # With Slack off nothing was handed over, so it is tried again.
    call("/api/modules/slack", {"enabled": False}); time.sleep(2); ask("nako/post", {"key": "p5", "target": "slack:C1", "text": "later post"}); time.sleep(2); check("a post waits while Slack is off", not posts("later post") and len(rows("select 1 from kv where key like 'module-post:%'")) == 1, rows("select * from kv where key like 'module-post:%'"))
    call("/api/modules/slack", {"enabled": True}); check("and goes out once Slack is back", until(lambda: posts("later post"), 90), rows("select * from kv where key like 'module-post:%'")); time.sleep(1.5); check("once", len(posts("later post")) == 1, "")
    # Without permission
    pid = notes("start")[-1][1]; install({**M, "can": [], "timers": []}); until(lambda: notes("start")[-1][1] != pid); time.sleep(1.5); before = (inbox(), len(slack))
    said = [ask(m, {"key": "z", "value": 1, "text": "sneaky", "target": "slack:C1", "event": e}) for m in ("nako/store.get", "nako/store.set", "nako/store.delete", "nako/store.delete_if_equal", "nako/store.list", "nako/notify", "nako/post", "nako/log")]
    check("a module that lists nothing in can gets nothing", all(r and "doesn't list" in r["error"]["message"] for r in said) and not rows("select 1 from kv where key = 'module:toy:default:z'") and inbox() == before[0] and not posts("sneaky"), said)
finally: srv.send_signal(signal.SIGTERM); srv.wait(20)
print(open(top + "/err").read()[-1500:] if bad else ""); shutil.rmtree(top, ignore_errors=True); print(bad, "wrong"); sys.exit(bad > 0)
