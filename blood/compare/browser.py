"""Runs browser_exec and browser_vault through both versions and prints every difference: python3 browser.py <server binary>.
Each side starts its own headless Chrome with a throwaway profile. It can reach nothing but this machine."""
import os, sys; sys.path.insert(0, os.path.dirname(os.path.abspath(__file__))); import offline
import base64, http.server, json, os, re, shutil, signal, socket, sqlite3, struct, subprocess, sys, tempfile, threading, time, urllib.error, urllib.request
here = os.path.dirname(os.path.abspath(__file__)); top = tempfile.mkdtemp(prefix="nako-browser-"); home = top + "/home"; bad = 0
KEY = "made-up-value-123"; IDS = ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"]
def free():
    with socket.socket() as s: s.bind(("127.0.0.1", 0)); return s.getsockname()[1]
port, cdp, seat = free(), free(), free()
PAGE = "<title>Orders é</title><body style='margin:0;height:3000px'><input id=q value=old><button style='position:absolute;left:100px;top:100px;width:80px;height:40px' onclick=\"document.title='clicked'\">Go</button>"
class H(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.0"
    def log_message(self, *a): pass
    def do_GET(self):
        if self.path == "/slow.png": time.sleep(0.7)
        self.send_response(200); self.send_header("content-type", "text/html; charset=utf-8"); self.end_headers()
        try: self.wfile.write((PAGE + ("<img src=/slow.png>" if self.path == "/slow" else "")).encode())
        except OSError: pass
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["content-length"]))); ms = body["messages"]
        at = max(i for i, m in enumerate(ms) if m["role"] == "user"); c = ms[at]["content"]; c = c if isinstance(c, str) else c[0]["text"]
        go = c.startswith("run ") and not any(m["role"] == "tool" for m in ms[at:]); offered.update(t["function"]["name"] for t in body.get("tools", []))
        deltas = [{"tool_calls": [{"index": i, "id": f"c{i}", "type": "function", "function": {"name": n, "arguments": json.dumps(a)}} for i, (n, a) in enumerate(rounds[int(c.split()[1])])]}] if go else [{"content": "Done"}]
        self.send_response(200); self.send_header("content-type", "text/event-stream"); self.end_headers()
        try:
            for d in deltas: self.wfile.write(f"data: {json.dumps({'choices': [{'index': 0, 'delta': d}]})}\n\n".encode())
            self.wfile.write(f"data: {json.dumps({'choices': [{'index': 0, 'delta': {}, 'finish_reason': 'tool_calls' if go else 'stop'}]})}\n\ndata: [DONE]\n\n".encode())
        except OSError: pass
offered = set(); web = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H); web.daemon_threads = True; threading.Thread(target=web.serve_forever, daemon=True).start(); site = f"http://127.0.0.1:{web.server_port}"
def x(code, **k): return ["browser_exec", {"code": code, **k}]
def b(code, **k): return x(code, language="bun", **k)
def v(**k): return ["browser_vault", k]
def desk(name, **k): return {"write": [f"{top}/desktops/{name}/env", "".join(f"{a}={c}\n" for a, c in {"KIND": "wayland", "CDP_PORT": seat, "LAST_USED": 1, **k}.items())]}
def state(kind, letter): return {"write": [f"{top}/run/nako-waydesk-private/privacy", f"{IDS[0]} {kind} {letter * 32}\n"]}
rounds = [
  [x("")], [x("1", session="a b")], [x("1", desktop="Bad!")], [x("1", timeout_s=1801)], [["browser_vault", {"action": "drop"}]],
  [x(f"print(new_tab('{site}/one'))\nn = 1")], [x("print(n, page_info()['title'], js('1+1'), js('null'), js('({a:[1,2]})'), js('document.body'), js('new Promise(r => setTimeout(() => r(7), 50))'))")],
  [x("js('nope.x')")], [x("js('throw 5')")], [x("print(cdp('Runtime.evaluate', expression='3', returnByValue=True), cdp('Runtime.evaluate', {'expression': '4'}))\ncdp('No.such')")],
  [x("fill_input('#q', 'typed é😀')\nprint(js(\"document.querySelector('#q').value\"))\nfill_input('#none', 'x')")], [x("click_at_xy(140, 120)\nprint(page_info()['title'])\nclick_at_xy('140', '120')")],
  [x("import os\np = capture_screenshot()\nprint(os.path.dirname(p) == os.getcwd() == os.environ['NAKO_BROWSER_WORKSPACE'], open(p, 'rb').read(4))")], [x("import time\nfor i in range(5): capture_screenshot(); time.sleep(0.01)")], [x("capture_screenshot(full_page=True)\nraise ValueError('after')")], [x("print('no pictures left')")],
  [x(f"import time\nt = time.time(); r = goto_url('{site}/slow'); print(r['url'][-5:], time.time() - t > 0.6, wait_for_load(), wait_for_load(0), ensure_real_tab()['title'])")],
  [x("goto_url('http://127.0.0.1:1/')")], [x("goto_url()")], [x("new_tab()\nprint(page_info()['url'])")], [x("page_info(1)")], [x("print(call_tool('nope'))")],
  [x("r = [js('1') for _ in range(503)]\nprint(r[499], r[500])")], [x("js('new Promise(() => {})')", timeout_s=2)], [x("print('n' in globals(), js('2'))")], [x("import os; os._exit(3)")],
  [b(f"state.k = 5; const r = await goto_url({{url: '{site}/bun'}}); console.log(r.title, await js({{expr: '6*7'}}))")], [b("console.log(state.k, await Promise.all([1,2,3,4,5,6].map(i => js({expr: `new Promise(r => setTimeout(() => r(${i}), 200))`}))))")],
  [b("const p = js({expr: 'confirm(\"sure?\")'}); await Bun.sleep(300); await cdp({method: 'Page.handleJavaScriptDialog', params: {accept: true}}); console.log(await p)")], [b("await js({expr: 'boom'})")],
  [x("import time; time.sleep(0.3); order = [1]"), x("order.append(2)"), x("print(order)")], [x("print('order' in globals())", session="other")],
  [v(action="list")], [v(action="fill")], [v(action="fill", name="NOPE", selector="#q")], [x(f"goto_url('{site}/login')['url']")], [v(action="fill", name="DEMO_KEY", selector="#q")], [x("got = js(\"document.querySelector('#q').value\")\nprint(got, len(got))\nimport sys; print(got, file=sys.stderr)\nraise ValueError(got)")],
  [v(action="fill", name="DEMO_KEY", selector="#none")], [x("print('y' * 60000)")],
  # Noise doesn't compress, so this picture is far over a WebSocket client's usual limits.
  [x("js(\"const c = document.createElement('canvas'); c.width = 1600; c.height = 1200; c.style.position = 'absolute'; document.body.prepend(c); const g = c.getContext('2d'), d = g.createImageData(1600, 1200); for (let i = 0; i < d.data.length; i++) d.data[i] = i % 4 == 3 ? 255 : Math.random() * 256; g.putImageData(d, 0, 0); 1\")\nimport os; print(os.path.getsize(capture_screenshot(full_page=True)) > 4_500_000)")],
  [["execute_code", {"code": "print(call_tool('browser_exec', code='print(js(\"6*7\"))', session='inner'))"}]],
  [x("1", desktop="missing")], desk("free"), [x(f"goto_url('{site}/desk'); kept = 1; print(page_info()['title'])", desktop="free")], [x("print(kept)", desktop="free")], [x("capture_screenshot()", desktop="free")], [x("print('kept' in globals())")],
  desk("free", DESK_ID=IDS[0]), [x("print('kept' in globals(), page_info()['title']); kept = 2", desktop="free")], desk("free", DESK_ID=IDS[1]), [x("print('kept' in globals())", desktop="free")],
  desk("taken", OWNER_SESSION="someone"), [x("1", desktop="taken")], desk("held"), {"write": [f"{top}/desktops/held/nakopass-owner", ""]}, [x("print(page_info()['title'])", desktop="held")],
  desk("down", CDP_PORT=1), [x("page_info()", desktop="down")], desk("private", TARGET="nako-private@private.service", DESK_ID=IDS[0], STREAM_PORT=7, VIEWER_PORT=8), [x("1", desktop="private")],
  # A desktop with private sign-in: shared, shared again as another generation, private, and being cleaned up.
  {"write": [f"{top}/run/nako-waydesk-private/identity", f"{IDS[0]} x 7 8 {seat}\n"]}, state("shared", "a"), [x("kept = 3; print(page_info()['title'])", desktop="private")], [x("print(kept, page_info()['title'])", desktop="private")],
  state("shared", "b"), [x("print('kept' in globals())", desktop="private")], state("private", "b"), [x("1", desktop="private")], state("shared", "b"), {"write": [f"{top}/run/nako-waydesk-private/nako-cleanup", ""]}, [x("1", desktop="private")],
]
CONFIG = {"browser": {"cdp_url": f"http://127.0.0.1:{cdp}/", "chrome_path": top + "/chrome"}, "desktops": {"root": top + "/desktops"}, "modules": {"desktops": {"enabled": True}}}
env = {k: a for k, a in os.environ.items() if not k.startswith(("NAKO_", "HERMES_", "XDG_"))} | {"HOME": top + "/user", "XDG_RUNTIME_DIR": top + "/run"}
def fixtures():
    for d in ("home", "user", "run", "seat", "desktops"): shutil.rmtree(f"{top}/{d}", ignore_errors=True); os.makedirs(f"{top}/{d}")
    for d in ("free", "taken", "held", "down", "private"): os.makedirs(f"{top}/desktops/{d}")
    os.makedirs(top + "/run/nako-waydesk-private")
    json.dump(rounds, open(top + "/calls.json", "w")); json.dump(CONFIG, open(top + "/config.json", "w"))
    open(top + "/chrome", "w").write('#!/bin/sh\nexec /usr/bin/google-chrome --host-resolver-rules="MAP * ~NOTFOUND , EXCLUDE 127.0.0.1" --disable-background-networking ' + ("--no-sandbox " if os.environ.get("NAKO_OFFLINE") else "") + '"$@"\n'); os.chmod(top + "/chrome", 0o755)
    subprocess.run(["bun", here + "/browser.ts", "make", home, top + "/config.json"], env=env, check=True)
    return subprocess.Popen([top + "/chrome", "--headless=new", f"--remote-debugging-port={seat}", f"--user-data-dir={top}/seat", "--no-first-run", "--no-default-browser-check", "--password-store=basic", "about:blank"], env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
def chromes(): return [p for p in subprocess.run(["pgrep", "-f", top + "/home/browser"], capture_output=True, text=True).stdout.split()]
def clean(a):
    if isinstance(a, str):
        a = re.sub(r"screenshot-\d+", "screenshot-N", a)
        if a.startswith("iVBORw0KGgo"): return "PNG %dx%d" % struct.unpack(">II", base64.b64decode(a)[16:24])
        return clean(json.loads(a)) if a.startswith("{") and '"workspace"' in a else a
    if isinstance(a, list): return [clean(i) for i in a]
    return {k: clean(i) for k, i in a.items()} if isinstance(a, dict) else a
def until(f, secs=20):
    end = time.time() + secs
    while time.time() < end:
        try:
            if got := f(): return got
        except (urllib.error.URLError, OSError, ValueError): pass
        time.sleep(0.03)
def call(path, body=None):
    kind = "application/json"
    if path == "/api/sessions": kind = "multipart/form-data; boundary=zz"; body = ('--zz\r\nContent-Disposition: form-data; name="text"\r\n\r\n%s\r\n--zz--\r\n' % body).encode()
    elif body is not None: body = json.dumps(body).encode()
    with urllib.request.urlopen(urllib.request.Request(f"http://127.0.0.1:{port}{path}", body, {"authorization": "Bearer made-up", "content-type": kind}), timeout=20) as a: return json.loads(a.read())
def rows(s):
    d = sqlite3.connect(f"file:{home}/nako.db?mode=ro", uri=True); r = [json.loads(i[0]) for i in d.execute("select content from messages where session_id=? and role='tool' order by id", (s,))]; d.close(); return r
def start():
    full = env | {"NAKO_BLOOD_PORT": str(port), "NAKO_BLOOD_DB": home + "/nako.db", "NAKO_BLOOD_TOKEN": "made-up", "NAKO_BLOOD_MODEL_URL": site + "/v1", "NAKO_BLOOD_MODEL": "fake"}
    p = subprocess.Popen([os.path.abspath(sys.argv[1])], env=full, cwd=home, stderr=open(top + "/log", "a")); until(lambda: call("/api/me")); return p
def stop(p): p.send_signal(signal.SIGTERM); return p.wait(30)
def check(what, ok, got=""):
    global bad
    if not ok: bad += 1
    print("ok   " if ok else "WRONG", what, "" if ok else json.dumps(got, default=str)[:900], flush=True)
def blood():
    stop(start()); d = sqlite3.connect(home + "/nako.db"); d.execute("insert or replace into kv(key, value) values('config:default', ?)", (json.dumps(CONFIG),)); d.commit(); d.close()
    p = start(); s = None; out = []
    try:
        for i, r in enumerate(rounds):
            if isinstance(r, dict): open(r["write"][0], "w").write(r["write"][1]); continue
            before = len(rows(s)) if s else 0
            if s: call(f"/api/sessions/{s}/messages", {"text": f"run {i}"})
            else: s = call("/api/sessions", f"run {i}")["session"]
            until(lambda: not call(f"/api/sessions/{s}")["running"], 60); out.append(rows(s)[before:])
        check("the vault value is saved nowhere in the chat", KEY not in json.dumps(rows(s)))
        check("browser_exec is sent with a request and browser_vault isn't", "browser_exec" in offered and "browser_vault" not in offered, sorted(offered))
        check("its Chrome runs while the server does", chromes()); rc = stop(p); check("shutting down ends it", rc == 0 and until(lambda: not chromes(), 5), [rc, chromes()])
    finally:
        if p.poll() is None: p.kill(); p.wait()
    return out
try:
    own = fixtures(); ran = subprocess.run(["bun", here + "/browser.ts", top + "/calls.json", home, top + "/config.json"], env=env, stdout=open(top + "/ts", "w"), stderr=subprocess.PIPE, text=True, timeout=120); own.terminate(); own.wait(); until(lambda: not chromes(), 5)
    if ran.returncode: sys.exit(ran.stderr[-2000:])
    ts = [json.loads(l) for l in open(top + "/ts")]; own = fixtures(); mine = blood(); own.terminate(); own.wait()
    made = [r for r in rounds if isinstance(r, list)]; diff = 0
    if not len(ts) == len(mine) == len(made): bad += 1; print("DIFFERENT counts", len(made), len(ts), len(mine))
    for r, t, m in zip(made, ts, mine):
        if clean(t) != clean(m): diff += 1; print(json.dumps(r)[:200], "\n   ts   ", json.dumps(clean(t))[:700], "\n   blood", json.dumps(clean(m))[:700])
        elif "-v" in sys.argv: print(json.dumps(r)[:150], "\n     ", json.dumps(clean(m), ensure_ascii=False)[:420])
    print(len(made), "rounds,", diff, "different"); bad += diff
except subprocess.TimeoutExpired:
    done = open(top + "/ts").read().splitlines(); bad += 1; print("the TypeScript hung on", [r for r in rounds if isinstance(r, list)][len(done)], "after", done[-2:])
finally:
    subprocess.run(["pkill", "-9", "-f", top]); time.sleep(0.3); shutil.rmtree(top, ignore_errors=True)
print(bad, "wrong"); sys.exit(bool(bad))
