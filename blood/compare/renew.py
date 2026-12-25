"""Renews made-up ChatGPT logins through a pretend login service: python3 renew.py <server binary> [TypeScript checkout]. Each renewal token there works once, as the real ones do.
The saved file is compared with what the TypeScript saves from the same start. That is this checkout's own unless another is named."""
import os, sys; sys.path.insert(0, os.path.dirname(os.path.abspath(__file__))); import offline
import base64, hashlib, http.server, json, os, re, shutil, signal, socket, sqlite3, subprocess, sys, tempfile, threading, time, urllib.error, urllib.parse, urllib.request
here = os.path.dirname(os.path.abspath(__file__)); ts_root = os.path.abspath(sys.argv[2] if len(sys.argv) > 2 else here + "/../.."); top = tempfile.mkdtemp(prefix="nako-renew-"); home = top + "/home"; bad = 0
lock = threading.Lock(); live = {}; spent = []; renewals = []; asked = []; count = 0; during = None; mode = ""; revoked = set()
def token(who, secs):
    global count
    count += 1; b = lambda s: base64.urlsafe_b64encode(json.dumps(s).encode()).decode().rstrip("=")
    return f"madeup.{b({'n': count, 'exp': int(time.time()) + secs, 'sub': who, 'https://api.openai.com/auth': {'chatgpt_account_id': 'acct-' + who}})}.sig"
def pair(who="own", secs=-60): t = token(who, secs); r = f"madeup-refresh {who}+{count}/="; live[r] = who; return {"access_token": t, "refresh_token": r}
class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def say(self, status, body, kind="application/json"):
        self.send_response(status); self.send_header("content-type", kind); self.end_headers()
        try: self.wfile.write(body if isinstance(body, bytes) else json.dumps(body).encode())
        except OSError: pass
    def allowed(self):
        key = (self.headers["authorization"] or "")[7:]
        try: said = json.loads(base64.urlsafe_b64decode(key.split(".")[1] + "=="))
        except (IndexError, ValueError): return None
        ok = said["exp"] > time.time() and key not in revoked and mode != "refuse all"; asked.append([self.path.split("?")[0], said["sub"], self.headers["ChatGPT-Account-ID"], ok]); return ok
    def draw(self):
        i = {"type": "function_call", "id": "f", "call_id": "c", "name": "tool_call", "arguments": json.dumps({"calls": [{"name": "image_generate", "arguments": {"prompt": "a cat"}}]})}
        self.say(200, "".join(f"data: {json.dumps(x)}\n\n" for x in [{"type": "response.output_item.done", "item": i}, {"type": "response.completed", "response": {"output": [i]}}]).encode(), "text/event-stream")
    def do_GET(self):
        if not self.allowed(): return self.say(401, {"error": "expired"})
        self.say(200, {"models": [{"slug": "listed"}]} if "/models" in self.path else {"rate_limit": {"primary_window": {"used_percent": 5, "limit_window_seconds": 18000}}})
    def do_POST(self):
        raw = self.rfile.read(int(self.headers["content-length"])).decode()
        if self.path == "/openai-auth/oauth/token":
            form = dict(urllib.parse.parse_qsl(raw)); r = form.get("refresh_token")
            with lock: renewals.append([form.get("grant_type"), form.get("client_id"), self.headers["content-type"], self.headers["accept"]]); who = live.pop(r, None); spent.append(r)
            time.sleep(0.3)
            if during: during()
            if mode == "down": return self.say(503, {"error": "busy " + str(r)})
            if mode == "deny" or who is None: return self.say(400, {"error": "invalid_grant"})
            with lock: new = pair(who, 3600)
            return self.say(200, new if mode != "same refresh" else {"access_token": new["access_token"]})
        body = json.loads(raw)
        if not self.allowed(): return self.say(401, {"error": "expired"})
        said = [m for m in body["input"] if m.get("role") == "user"]; text = json.dumps(said[-1]) if said else ""
        if body.get("tool_choice", {}) == {"type": "image_generation"}: e = [{"type": "response.output_item.done", "item": {"type": "image_generation_call", "result": base64.b64encode(b"\x89PNGfake").decode()}}]
        elif "draw" in text and "revoke" in text and not renewals: revoked.add(self.headers["authorization"][7:]); return self.draw()
        elif "draw" in text and not any(m.get("type") == "function_call_output" for m in body["input"]): return self.draw()
        else: e = [{"type": "response.output_text.delta", "delta": "Hello"}, {"type": "response.completed", "response": {"output": []}}]
        self.say(200, "".join(f"data: {json.dumps(x)}\n\n" for x in e).encode(), "text/event-stream")
web = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H); web.daemon_threads = True; threading.Thread(target=web.serve_forever, daemon=True).start(); site = f"http://127.0.0.1:{web.server_port}"
with socket.socket() as s: s.bind(("127.0.0.1", 0)); port = s.getsockname()[1]
env = {"PATH": "/usr/bin:/bin", "HOME": top + "/user", "TMPDIR": top}
def check(what, ok, got=""):
    global bad
    bad += not ok; print("ok   " if ok else "WRONG", what, "" if ok else json.dumps(got, default=str)[:1300], flush=True)
def put(at, auth): os.makedirs(at, exist_ok=True); open(at + "/auth.json.new", "w").write(json.dumps(auth)); os.replace(at + "/auth.json.new", at + "/auth.json")
def got(at=home): return json.load(open(at + "/auth.json"))
def active(p, **more): return {"kept": {"a": 1}, "providers": {"other": {"x": 1}, "openai-codex": {"tokens": {**p, "id_token": "madeup-id"}, "auth_mode": "chatgpt"}}, **more}
def now(at=home): return got(at)["providers"]["openai-codex"]["tokens"]
def shape(v, names):
    """The file with each login named by when it was first seen, and times blanked."""
    if isinstance(v, str): return names.setdefault(v, f"T{len(names)}") if v.startswith("madeup") and v != "madeup-id" else "WHEN" if re.fullmatch(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ", v) else v
    if isinstance(v, list): return [shape(x, names) for x in v]
    return {k: shape(x, names) for k, x in v.items()} if isinstance(v, dict) else v
def reset(): global mode, during; mode = ""; during = None; renewals.clear(); spent.clear(); asked.clear(); revoked.clear()
def until(f, secs=30):
    end = time.time() + secs
    while time.time() < end:
        try:
            if v := f(): return v
        except (urllib.error.URLError, OSError, ValueError): pass
        time.sleep(0.03)
def call(path, body=None, who="owner"):
    kind = "application/json"
    if path == "/api/sessions" and body is not None: kind = "multipart/form-data; boundary=zz"; body = ('--zz\r\nContent-Disposition: form-data; name="text"\r\n\r\n%s\r\n--zz--\r\n' % body).encode()
    elif body is not None: body = json.dumps(body).encode()
    head = {"content-type": kind, "origin": f"http://127.0.0.1:{port}", **({"authorization": "Bearer made-up"} if who == "owner" else {"cookie": "portal=login-ann"})}
    try:
        with urllib.request.urlopen(urllib.request.Request(f"http://127.0.0.1:{port}{path}", body, head), timeout=40) as a: return json.loads(a.read() or b"null")
    except urllib.error.HTTPError as e: return {"http": e.code, "said": e.read().decode()}
def db(path="nako.db"): return sqlite3.connect(f"{home}/{path}", timeout=10, isolation_level=None)
def said(s, role="assistant"): d = db(); r = d.execute("select content from messages where session_id=? and role=? order by id desc", (s, role)).fetchone(); d.close(); return r[0] if r else ""
def new(text, who="owner"): return call("/api/sessions", text, who)["session"]
def idle(s, who="owner"): until(lambda: not call(f"/api/sessions/{s}", None, who)["running"], 40)
def turn(text="hi", who="owner"): s = new(text, who); idle(s, who); return said(s), s
def start(**more):
    p = subprocess.Popen([os.path.abspath(sys.argv[1])], env={**env, "NAKO_BLOOD_PORT": str(port), "NAKO_BLOOD_DB": home + "/nako.db", "NAKO_BLOOD_TOKEN": "made-up", "NAKO_BLOOD_PROVIDER_PROXY": site, **more}, cwd=home, stderr=open(top + "/log", "a")); until(lambda: call("/api/me")); return p
def stop(p): p.send_signal(signal.SIGTERM); return p.wait(30)
def settle(): time.sleep(0.4)
try:
    for d in (home, top + "/user"): os.makedirs(d)
    put(home, active(pair(secs=3600))); p = start(); d = db()
    config = {"model": {"provider": "openai-codex", "default": "gpt-5.4"}, "modules": {"image": {"enabled": True}}}
    d.execute("insert or replace into kv(key, value) values('config:default', ?)", (json.dumps(config),))
    d.execute("insert into kv values('portal:role:ann', 'user')"); q = db("portal.db")
    q.execute("insert into members(profile, name, role, status) values('ann', 'ann', 'user', 'active')"); q.execute("insert into member_credentials(id, cose_key, sign_count, label, created_at, profile) values(x'01', x'00', 0, 'x', 1, 'ann')")
    q.execute("insert into logins values(?, x'01', 1, ?)", (hashlib.sha256(b"login-ann").hexdigest(), time.time() + 99999)); q.close()
    try:
        r, _ = turn(); settle(); check("a good login is used as it is", r == "Hello" and not renewals, [r, renewals])
        # What is saved, against the TypeScript.
        shared = pair(); other = pair("two", 3600)
        cases = {"only the login in use": lambda: active(pair()), "the same login in the pool": lambda: (lambda a: active(a, credential_pool={"openai-codex": [{"id": "p0", **pair("two", 3600)}, {"id": "p1", **a, "last_refresh": "old"}], "else": [1]}))(pair()),
          "only the pool": lambda: {"kept": 1, "credential_pool": {"openai-codex": [{"id": "p1", "label": "é", **pair()}]}}, "a login without its own renewal token": lambda: (lambda a: {"providers": {"openai-codex": {"tokens": {"access_token": a["access_token"]}}}, "credential_pool": {"openai-codex": [{"id": "p1", **a}]}})(pair())}
        for what, make in cases.items():
            for m in ("", "same refresh"):
                reset(); mode = m; first = make(); put(top + "/ts", first); names = {}; shape(first, names); subprocess.run([shutil.which("bun"), here + "/renew.ts", top + "/ts", site + "/openai-auth/oauth/token", ts_root], env=env, check=True, timeout=60); ts = shape(got(top + "/ts"), names); theirs = list(renewals)
                reset(); mode = m; first = make(); put(home, first); names = {}; shape(first, names); r, _ = turn(); settle(); mine = shape(got(), names)
                check(f"{what}{', keeping its renewal token' if m else ''}: renewed once, and saved as the TypeScript does", r == "Hello" and len(renewals) == 1 and renewals == theirs and json.dumps(mine) == json.dumps(ts), [r, renewals, theirs, mine, ts])
        check("only this user can read the file, and nothing is left beside it", os.stat(home + "/auth.json").st_mode & 0o777 == 0o600 and not [f for f in os.listdir(home) if ".tmp" in f], os.listdir(home))
        reset(); put(home, active(pair(secs=200))); r, _ = turn(); settle(); check("a login about to expire is renewed early", r == "Hello" and len(renewals) == 1, [r, renewals])
        reset(); put(home, active(pair())); all_ = [new(f"hi {i}") for i in range(6)]; [idle(s) for s in all_]; settle(); r = [said(s) for s in all_]; check("six chats at once share one renewal", r == ["Hello"] * 6 and len(renewals) == 1, [r, renewals])
        reset(); a = pair(secs=3600); revoked.add(a["access_token"]); put(home, active(a)); r, _ = turn(); settle(); check("a refused login is renewed and the call is sent again", r == "Hello" and len(renewals) == 1, [r, renewals, asked])
        reset(); mode = "refuse all"; put(home, active(pair(secs=3600))); before = time.time(); s = new("hi"); idle(s); check("one refused twice fails without going round", "401" in said(s) and time.time() - before < 15 and len([x for x in asked if x[0].endswith("/responses")]) <= 4 and len(renewals) <= 2, [said(s), renewals, asked])
        for m, why, shown in (("deny", "400", "400"), ("down", "503", "the model provider returned an error")):
            reset(); mode = m; a = active(pair()); put(home, a); r, s = turn(); check(f"when the login service says {why}, the chat says so and the file is untouched", shown in r and got() == a and "madeup" not in r, [r, got() == a]); settle()
        # The other Nako, or a person, changes the file while the login service answers.
        reset(); mode = "deny"; newer = active(pair(secs=3600)); put(home, active(pair())); during = lambda: threading.Timer(0.8, put, (home, newer)).start(); r, _ = turn(); settle(); check("a login the other Nako renewed first is used, even when it is saved a moment later", r == "Hello" and got() == newer, [r, got() == newer])
        reset(); newer = active(pair("two", 3600)); put(home, active(pair())); during = lambda: put(home, newer); r, _ = turn(); settle(); check("a login signed in meanwhile is kept and used", r == "Hello" and now() == newer["providers"]["openai-codex"]["tokens"] and {x[1] for x in asked} == {"two"}, [r, asked])
        reset(); put(home, active(pair())); during = lambda: put(home, {"kept": 1}); r, _ = turn(); settle(); check("a login removed meanwhile doesn't come back", got() == {"kept": 1} and r != "Hello", [r, got()])
        reset(); put(home, active(pair())); s = new("hi"); until(lambda: renewals); call(f"/api/sessions/{s}/stop", {}); idle(s); settle(); time.sleep(0.5); check("stopping the chat doesn't lose the new login", now()["refresh_token"] in live and len(renewals) >= 1, [renewals])
        # The rest of the owner's uses.
        reset(); a = pair(secs=3600); put(home, active(a)); s = new("draw"); idle(s); check("a picture is made", '"path"' in said(s, "tool"), said(s, "tool")); reset()
        put(home, active(pair(secs=3600))); s = new("draw revoke"); idle(s); check("a picture refused partway renews the login and is still made", '"path"' in said(s, "tool") and len(renewals) == 1, [said(s, "tool"), renewals]); reset()
        put(home, active(pair())); r = call("/api/usage?provider=openai-codex"); check("reading usage renews it", "Current session" in json.dumps(r) and len(renewals) == 1, [r, renewals])
        reset(); put(home, active(pair())); r = call("/api/model/refresh", {}); check("refreshing the model lists renews it", len(renewals) == 1 and any(x[0].endswith("/models") and x[3] for x in asked), [r, renewals, asked])
        # A member's own.
        reset(); mine = f"{home}/member-providers/{hashlib.sha256(b'ann').hexdigest()}/initial"; put(mine, active(pair("ann"))); owner = got(); r, _ = turn("hi", "ann"); settle()
        check("a member's own login is renewed in their own folder, and the owner's isn't touched", r == "Hello" and len(renewals) == 1 and {(x[1], x[2]) for x in asked} == {("ann", "acct-ann")} and now(mine)["refresh_token"] in live and got() == owner, [r, renewals, asked])
        reset(); mode = "deny"; put(mine, active(pair("ann"))); r, _ = turn("hi", "ann"); settle(); check("when it can't be, the owner's login doesn't stand in", r != "Hello" and "own" not in {x[1] for x in asked}, [r, asked])
        reset(); a = pair("ann"); put(mine, active(a, credential_pool={"openai-codex": [{"id": "p1", **a}, {"id": "p2", **pair("two", 3600)}]})); during = lambda: None; s = new("hi", "ann"); until(lambda: renewals); idle(s, "ann"); settle()
        check("a pool keeps its other accounts", [x["id"] for x in got(mine)["credential_pool"]["openai-codex"]] == ["p1", "p2"], got(mine))
        reset(); check("the server stops", stop(p) == 0); put(home, active(pair())); a = got(); p = start(NAKO_BLOOD_READ_ONLY="1"); r = call("/api/usage?provider=openai-codex"); check("a read-only server never renews", not renewals and got() == a and "could not be read" in json.dumps(r), [r, renewals])
        stop(p); d.close(); held = open(top + "/log").read() + "".join(str(x) for f in ("nako.db", "portal.db") for t in [r[0] for r in db(f).execute("select name from sqlite_master where type='table' and name not like '%fts%'")] for x in db(f).execute(f'select * from "{t}"')); check("no login is in the log or the databases", "madeup" not in held, re.findall(r".{80}madeup.{20}", held)[:3])
    finally:
        if p.poll() is None: p.kill(); p.wait()
finally: shutil.rmtree(top, ignore_errors=True)
print(bad, "wrong"); sys.exit(bool(bad))
