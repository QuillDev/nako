"""Runs a made-up custom module on a built server with a scripted model: python3 modules.py <server binary>.
Everything is made up. Run it where there is no network."""
import http.server, json, os, shutil, signal, socket, sqlite3, subprocess, sys, tempfile, threading, time, urllib.error, urllib.request
top = tempfile.mkdtemp(prefix="nako-modules-"); home = top + "/home"; mod = home + "/modules/toy"; os.makedirs(mod); os.makedirs(top + "/w"); bad = 0
TOY = r'''#!/usr/bin/python3 -I
import json, os, sys, threading, time
here = os.path.dirname(os.path.abspath(__file__)); log = here + "/log"; setup = {}; stops = {}; lock = threading.Lock()
def note(*a): open(log, "a").write(json.dumps(a) + "\n")
def say(v):
    with lock: sys.stdout.write(json.dumps({"jsonrpc": "2.0", **v}) + "\n"); sys.stdout.flush()
def answer(id, v, bad=False): say({"id": id, "result": {"content": [{"type": "text", "text": v if isinstance(v, str) else json.dumps(v)}], "isError": bad}})
def call(id, p, s):
    a = p["arguments"]; do = a["do"]; out = p["_meta"]["nako/out"]
    if do == "echo": return answer(id, {"settings": s["settings"], "args": a, "meta": p["_meta"]})
    if do == "leak": return answer(id, {"key": s["secrets"].get("key", "none")})
    if do == "file": open(out + "/pic.png", "w").write("picture"); return answer(id, {"path": "pic.png", "cost": 3})
    if do == "outside": return answer(id, {"path": "../../../../log", "cost": 3})
    if do == "link": os.symlink(log, out + "/l.png"); return answer(id, {"path": "l.png", "cost": 3})
    if do == "linked folder": os.symlink(here, out + "/d"); return answer(id, {"path": "d/log", "cost": 3})
    if do == "crash": sys.stderr.write("key is " + s["secrets"].get("key", "") + "\n"); sys.stderr.flush(); os._exit(3)
    if do == "fail": return answer(id, {"error": "no credit", "workflow": "w1"}, True)
    if do == "wait":
        if stops.setdefault(id, threading.Event()).wait(60): answer(id, {"error": "stopped, nothing spent"}, True)
    if do == "deaf": time.sleep(60)
note("start", os.getpid(), sorted(os.environ), sys.argv[1:])
for line in sys.stdin:
    m = json.loads(line); id = m.get("id"); how = m["method"]; p = m.get("params") or {}
    if how == "initialize": say({"id": id, "result": {"protocolVersion": p["protocolVersion"], "capabilities": {}, "serverInfo": {"name": "toy", "version": "1"}}})
    elif how == "nako/configure":
        setup = p; note("configure", p["settings"], sorted(p["secrets"]), p["network"])
        if p["settings"]["city"] == "Nowhere": say({"id": id, "error": {"code": 1, "message": "There is no such city"}})
        else: say({"id": id, "result": {}})
    elif how == "tools/call": note("call", p["arguments"]["do"]); stops.setdefault(id, threading.Event()); threading.Thread(target=call, args=(id, p, setup), daemon=True).start()
    elif how == "notifications/cancelled": note("cancelled"); stops.setdefault(p["requestId"], threading.Event()).set()
note("left")
'''
M = {"nako": 1, "title": "Toy", "run": ["./toy", "one"], "can": ["images"], "settings": [{"key": "city", "label": "City", "kind": "text", "default": "Lisbon"}, {"key": "key", "label": "Key", "kind": "secret", "optional": True}],
  "tools": [{"name": "toy_do", "description": "Do a toy thing", "schema": {"type": "object", "properties": {"do": {"type": "string"}, "output_path": {"type": "string"}}, "required": ["do"]}, "timeout_s": 4, "file": {"answer": "path", "to": "output_path"}}]}
def install(m=M, program=TOY):
    for name, body in (("toy", program), ("module.json", json.dumps(m))):
        open(mod + "/." + name, "w").write(body); os.chmod(mod + "/." + name, 0o755); os.replace(mod + "/." + name, mod + "/" + name)
install()
class H(http.server.BaseHTTPRequestHandler):
    """Each message to the chat is the tool call to make, as JSON."""
    def log_message(self, *a): pass
    def do_POST(self):
        ms = json.loads(self.rfile.read(int(self.headers["content-length"])))["messages"]
        at = max(i for i, m in enumerate(ms) if m["role"] == "user"); c = ms[at]["content"]; c = c if isinstance(c, str) else c[0]["text"]
        go = "{" in c and not any(m["role"] == "tool" for m in ms[at:])
        self.send_response(200); self.send_header("content-type", "text/event-stream"); self.send_header("connection", "close"); self.end_headers(); self.close_connection = True
        if go: name, args = json.loads(c[c.index("{"):c.rindex("}") + 1]).popitem(); d = {"tool_calls": [{"index": 0, "id": f"c{time.time_ns()}", "type": "function", "function": {"name": name, "arguments": json.dumps(args)}}]}
        else: d = {"content": "Done"}
        try: self.wfile.write(f"data: {json.dumps({'choices': [{'index': 0, 'delta': d}]})}\n\ndata: {json.dumps({'choices': [{'index': 0, 'delta': {}, 'finish_reason': 'tool_calls' if go else 'stop'}]})}\n\ndata: [DONE]\n\n".encode())
        except OSError: pass
model = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H); model.daemon_threads = True; threading.Thread(target=model.serve_forever, daemon=True).start()
with socket.socket() as s: s.bind(("127.0.0.1", 0)); port = s.getsockname()[1]
env = {"PATH": "/usr/bin:/bin", "HOME": top, "NAKO_DRAIN_TIMEOUT_S": "0", "NAKO_BLOOD_BACKGROUND": "1", "NAKO_BLOOD_PORT": str(port), "NAKO_BLOOD_DB": home + "/nako.db", "NAKO_BLOOD_TOKEN": "made-up", "NAKO_BLOOD_MODEL_URL": f"http://127.0.0.1:{model.server_port}/v1", "NAKO_BLOOD_MODEL": "fake", "MADE_UP_ENV": "not for modules"}
def call(path, body=None):
    kind = "application/json"
    if path == "/api/sessions" and body: kind = "multipart/form-data; boundary=zz"; body = ('--zz\r\nContent-Disposition: form-data; name="text"\r\n\r\n%s\r\n--zz--\r\n' % body).encode()
    elif body is not None: body = json.dumps(body).encode()
    try:
        with urllib.request.urlopen(urllib.request.Request(f"http://127.0.0.1:{port}{path}", body, {"authorization": "Bearer made-up", "content-type": kind}), timeout=10) as a: return json.loads(a.read() or "null")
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
def rows(q, *a):
    d = sqlite3.connect(f"file:{home}/nako.db?mode=ro", uri=True); r = d.execute(q, a).fetchall(); d.close(); return r
def results(s): return [json.loads(x[0]) if x[0].startswith("{") else x[0] for x in rows("select content from messages where session_id=? and role='tool' order by id", s)]
def begin(tool, **args): return call("/api/sessions", json.dumps({tool: args}))["session"]
def finish(s, secs=25): until(lambda: results(s) and not call(f"/api/sessions/{s}")["running"], secs); r = results(s); return r[0] if r else None
def do(what, **more): return finish(begin("toy_do", do=what, **more))
def notes(kind): return [x for x in map(json.loads, open(mod + "/log")) if x[0] == kind] if os.path.exists(mod + "/log") else []
one = lambda: next(m for m in call("/api/modules") if m["name"] == "toy")
turn = lambda **b: call("/api/modules/toy", b)
def ready(n): return until(lambda: len(notes("configure")) >= n) and (time.sleep(.3) or True)
def start(): p = subprocess.Popen([os.path.abspath(sys.argv[1])], env=env, cwd=top + "/w", stderr=open(top + "/err", "a")); until(lambda: call("/api/me")); return p
srv = start()
try:
    r = do("echo"); check("while it is off its tool doesn't exist and its program never ran", "Unknown tool" in json.dumps(r) and not notes("start"), r)
    call("/api/secrets/TOY_KEY", {"value": "made-up-key-123"}); saved = turn(enabled=True, settings={"city": "Oslo", "key": "TOY_KEY"}); check("it can be turned on", isinstance(saved, list), saved); ready(1)
    first = notes("start")[0]; check("its program gets only four settings from the environment, and its own arguments", set(first[2]) - {"LC_CTYPE"} == {"HOME", "LANG", "PATH", "TMPDIR"} and first[3] == ["one"], first)
    c = notes("configure")[0]; check("it is told its settings, its secret and whether https is allowed", c[1] == {"city": "Oslo"} and c[2] == ["key"] and c[3]["https"] is False, c)
    r = finish(begin("tool_search", queries=["toy thing"])); check("the owner's search finds the tool", "toy_do" in json.dumps(r), r)
    r = do("echo"); check("a call carries its arguments, folder and chat", r and r.get("args") == {"do": "echo"} and r["meta"]["nako/cwd"] and r["meta"]["nako/session"] and r["meta"]["nako/out"], r); check("its folder is gone afterwards", not os.path.exists(r["meta"]["nako/out"]), r)
    r = finish(begin("toy_do", wrong=1)); check("arguments that don't fit never reach it", "Invalid arguments" in json.dumps(r) and len(notes("call")) == 1, r)
    r = finish(begin("execute_code", code="print(call_tool('toy_do', do='echo'))")); check("the owner's code can call it", "Oslo" in json.dumps(r), r)
    r = do("leak"); check("a secret in an answer is hidden", "made-up-key-123" not in json.dumps(r) and "REDACTED" in json.dumps(r), r)
    r = do("fail"); check("an error keeps its other fields", r == {"error": "no credit", "workflow": "w1"}, r)
    # Files
    r = do("file"); check("a file it made lands in images", r["path"].startswith(home + "/images/") and open(r["path"]).read() == "picture" and r["cost"] == 3, r); again = do("file"); check("and never over an earlier one", again["path"] != r["path"] and os.path.exists(r["path"]), again)
    r = do("file", output_path=top + "/w/sub/mine.png"); check("or where the call asked", r["path"] == top + "/w/sub/mine.png" and os.path.exists(r["path"]), r)
    r = do("file", output_path="near.png"); check("a relative path starts at the chat's folder", os.path.exists(r["path"]) and r["path"].endswith("/near.png") and not r["path"].startswith(home + "/cache"), r)
    r = do("file", output_path=top + "/err/x.png"); check("a file that can't be saved is kept and named", os.path.exists(r["path"]) and r["cost"] == 3 and "kept at" in r["note"], r)
    for how in ("outside", "link", "linked folder"): r = do(how); check(f"a file that leads out of its folder is refused: {how}", "path" not in r and "no file was saved" in r["note"] and r["cost"] == 3, r)
    # Settings
    pid = notes("start")[-1][1]; n = len(notes("configure")); turn(settings={"city": "Rome", "key": "TOY_KEY"}); r = do("echo"); check("a changed setting counts at the next call, without a restart", r["settings"]["city"] == "Rome" and notes("start")[-1][1] == pid, r)
    # Saved by another process right before the call, so the server's own look a second later can't be what brings it.
    def change_and_call(city):
        code = f"import sqlite3, json\nd = sqlite3.connect('{home}/nako.db', timeout=10)\nc = json.loads(d.execute(\"select value from kv where key='config:default'\").fetchone()[0])\nc['modules']['toy']['settings']['city'] = '{city}'\nd.execute(\"update kv set value=? where key='config:default'\", (json.dumps(c),))\nd.commit()\nd.close()\nprint(call_tool('toy_do', do='echo'))"
        return finish(begin("execute_code", code=code))
    for city in ("Bergen", "Turku", "Porto"): r = change_and_call(city); check(f"a call right after a change to {city} already runs under it", city in json.dumps(r), r)
    n = len(notes("call")); r = change_and_call("Nowhere"); check("a call right after a change it refuses isn't sent", "no such city" in json.dumps(r) and len(notes("call")) == n, r)
    turn(settings={"city": "Rome", "key": "TOY_KEY"}); until(lambda: one()["error"] is None and do("echo").get("settings") == {"city": "Rome"})
    n = len(notes("call")); turn(settings={"city": "Nowhere"}); r = do("echo"); check("settings it refuses send nothing", "error" in r and len(notes("call")) == n, r); time.sleep(1.2); check("and Settings says why", "no such city" in (one()["error"] or ""), one())
    turn(settings={"city": "Oslo", "key": "TOY_KEY"}); until(lambda: one()["error"] is None); r = do("echo"); check("good settings bring it back", r.get("settings") == {"city": "Oslo"}, r)
    # Stopping
    s = begin("toy_do", do="wait"); until(lambda: notes("call")[-1][1] == "wait"); t = time.time(); r = finish(s); check("a passed time limit lets it say what happened", r == {"error": "stopped, nothing spent"} and time.time() - t < 8, r)
    s = begin("toy_do", do="deaf"); r = finish(s); check("one that never answers may have gone through", "may have gone through" in json.dumps(r), r)
    n = len(notes("cancelled")); s = begin("toy_do", do="wait"); until(lambda: len(notes("call")) and notes("call")[-1][1] == "wait"); time.sleep(.3); call(f"/api/sessions/{s}/stop", {}); check("stopping the turn cancels the call", until(lambda: len(notes("cancelled")) > n, 5), notes("cancelled"))
    # Crashes
    n = len(notes("call")); r = do("crash"); check("a crash during a call is never retried, and says it may have gone through", "may have gone through" in json.dumps(r) and len(notes("call")) == n + 1, r)
    e = one()["error"] or ""; check("Settings shows the crash without the secret", "will start again" in e and "made-up-key-123" not in e and "REDACTED" in e, e); check("the server's log hides it too", "made-up-key-123" not in open(top + "/err").read(), "")
    s = len(notes("start")); check("it starts again by itself", until(lambda: do("echo").get("settings"), 12), one())
    # Changes
    pid = notes("start")[-1][1]; install({**M, "version": "2"}); until(lambda: notes("start")[-1][1] != pid, 10); r = until(lambda: do("echo").get("settings")); check("a changed module restarts alone", r and notes("left"), notes("start"))
    n = len(notes("start")); install({**M, "can": ["images", "post"]}); until(lambda: "now also asks for" in (one()["error"] or ""), 10); time.sleep(1.5); r = do("echo"); check("one that asks for more waits for the owner", "post" in (one()["error"] or "") and "error" in r and len(notes("start")) == n, [one()["error"], r])
    turn(enabled=False); turn(enabled=True); check("turning it off and on allows that", until(lambda: do("echo").get("settings"), 10), one())
    pid = notes("start")[-1][1]; turn(enabled=False); until(lambda: not os.path.exists(f"/proc/{pid}"), 8); r = do("echo"); check("turned off, its program is gone and so is the tool", not os.path.exists(f"/proc/{pid}") and "Unknown tool" in json.dumps(r) and one()["error"] is None, r)
    # Crash loop
    n = len(notes("start")); install(program="#!/usr/bin/python3 -I\nimport sys, json, os\nopen(os.path.dirname(os.path.abspath(__file__)) + '/log', 'a').write(json.dumps(['start', os.getpid(), [], []]) + '\\n')\nsys.exit('broken on purpose')\n"); turn(enabled=True); t = time.time(); until(lambda: not one()["enabled"], 110)
    m = one(); check(f"after five crashes it is turned off and says why ({time.time() - t:.0f} s)", not m["enabled"] and "broken on purpose" in (m["error"] or "") and len(notes("start")) == n + 5, [m, len(notes("start")) - n])
    said = [x[0] for x in rows("select m.content from messages m join sessions s on s.id = m.session_id where s.chat_id = 'inbox'")]; check("the owner is told once", sum("turned off the toy module" in x for x in said) == 1, said); time.sleep(2); check("and it stays off", len(notes("start")) == n + 5, "")
    install(); turn(enabled=True); check("turning it back on tries again", until(lambda: do("echo").get("settings"), 10), one())
    # Restarting the server
    pid = notes("start")[-1][1]; srv.send_signal(signal.SIGTERM); code = srv.wait(20); check("a stopping server ends the program", code == 0 and not os.path.exists(f"/proc/{pid}"), code)
    srv = start(); check("and starts it again when it comes back", until(lambda: do("echo").get("settings"), 12), one())
    shutil.rmtree(mod); until(lambda: not any(m["name"] == "toy" for m in call("/api/modules"))); time.sleep(1.5); r = do("echo"); check("a removed folder takes the module away and keeps its settings", "Unknown tool" in json.dumps(r) and '"toy"' in rows("select value from kv where key='config:default'")[0][0], r)
finally: srv.send_signal(signal.SIGTERM); srv.wait(20)
print(open(top + "/err").read()[-1500:] if bad else ""); shutil.rmtree(top, ignore_errors=True); print(bad, "wrong"); sys.exit(bad > 0)
