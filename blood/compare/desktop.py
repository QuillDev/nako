"""Runs the desktop tool through both versions on pretend desktops: python3 desktop.py <server binary>.
systemctl, grim and the seat's helpers are pretend, and the home, runtime folder and ports are made up, so no real desktop is ever touched."""
import os, sys; sys.path.insert(0, os.path.dirname(os.path.abspath(__file__))); import offline
import http.server, json, os, re, shutil, signal, socket, sqlite3, subprocess, sys, tempfile, threading, time, urllib.error, urllib.request
here = os.path.dirname(os.path.abspath(__file__)); top = tempfile.mkdtemp(prefix="nako-desk-"); home = top + "/home"; bad = 0; offered = set(); desks = top + "/desks"
ID = "11111111-1111-4111-8111-111111111111"; bun = shutil.which("bun")
def free():
    with socket.socket() as s: s.bind(("127.0.0.1", 0)); return s.getsockname()[1]
port, seat = free(), free()
SYSTEMCTL = f"""#!{sys.executable}
import os, signal, subprocess, sys
a = sys.argv[2:]; target = a[-1]; pid = "{top}/units/" + target; name = target.split("@")[1].split(".")[0]
if a[0] == "start":
    if name == "broken": sys.exit("Unit broken failed")
    if not os.path.exists(pid):
        env = dict(l.split("=", 1) for l in open("{desks}/" + name + "/env").read().split("\\n") if "=" in l)
        p = subprocess.Popen([sys.executable, "-c", "import http.server,sys\\nclass H(http.server.BaseHTTPRequestHandler):\\n  def log_message(s,*a): pass\\n  def do_GET(s): s.send_response(200); s.end_headers(); s.wfile.write(b'{{}}')\\nhttp.server.HTTPServer(('127.0.0.1',int(sys.argv[1])),H).serve_forever()", env["CDP_PORT"], "{top}"], start_new_session=True, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL); open(pid, "w").write(str(p.pid))
elif a[0] == "stop":
    if os.path.exists(pid):
        try: os.kill(int(open(pid).read()), signal.SIGKILL)
        except ProcessLookupError: pass
        os.remove(pid)
else: print("ActiveState=" + ("active" if os.path.exists(pid) else "inactive")); print("ActiveEnterTimestamp=" + ("@1700000000" if os.path.exists(pid) else ""))
"""
GRIM = f"""#!{sys.executable}
import os, sys
said = ("PNG of " + os.environ["WAYLAND_DISPLAY"] + " with " + " ".join(sorted(os.environ.keys() - {{"LC_CTYPE", "PWD", "SHLVL", "_"}}))).encode()
sys.stdout.buffer.write(said) if sys.argv[-1] == "-" else open(sys.argv[-1], "wb").write(said)
"""
CAPTURE = '#!/bin/sh\nwhile [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n'
PRIVACY = f"""#!{sys.executable}
import sys
open("{top}/run/nako-waydesk-" + sys.argv[2] + "/privacy", "w").write(sys.argv[3] + " shared " + "c" * 32 + "\\n")
"""
def env_file(name, **k): return ["write", [f"{desks}/{name}/env", "".join(f"{a}={c}\n" for a, c in {"DESK_NAME": name, "KIND": "wayland", "STREAM_PORT": 7, "VIEWER_PORT": 8, "CDP_PORT": seat, "LAST_USED": 1, **k}.items())]]
def state(kind, letter): return ["write", [f"{top}/run/nako-waydesk-guarded/privacy", f"{ID} {kind} {letter * 32}\n"]]
def do(chat, action, name=None, **k): return [chat, {"action": action, **({"name": name} if name else {}), **k}]
rounds = [
  do(0, "dance"), do(0, "open"), do(0, "open", "Bad Name"), do(0, "open", "../x"), do(0, "info", "none"), do(0, "stop", "none"), do(0, "info", "mine", task="x"), do(0, "open", "t", task=" "), do(0, "open", "t", task="a\nb"), do(0, "open", "t", task="x" * 121), do(0, "open", "t", stack="a b"), do(0, "open", "web"), do(0, "list"),
  do(0, "open", "mine"), do(0, "open", "mine"), do(0, "info", "mine"), do(1, "info", "mine"), do(1, "open", "mine"), do(1, "stop", "mine"), do(1, "release", "mine"), do(1, "screenshot", "mine"), do(0, "open", "mine", task="Weekly"),
  ["write", [f"{top}/run/nako-desk-mine.wl", "wayland-made-up\n"]], do(0, "screenshot", "mine"), ["write", [f"{top}/run/nako-desk-mine.wl", "../bad\n"]], do(0, "screenshot", "mine"),
  do(0, "open", "mine", stack="shop-1"), do(0, "open", "mine", stack="shop-2"), do(0, "stop", "mine"), do(0, "info", "mine"), do(0, "open", "mine"), do(0, "list"), do(0, "release", "mine"), do(0, "info", "mine"),
  do(0, "open", "weekly", task=" Weekly réports ", stack="shop-1"), do(1, "open", "weekly", task="Weekly réports"), do(1, "open", "weekly", task="Other"), do(1, "release", "weekly"), do(1, "stop", "weekly"),
  env_file("pinned", PINNED=1), do(0, "open", "pinned", task="x"), do(0, "open", "pinned"), do(0, "release", "pinned"), env_file("old", KIND="x11"), do(0, "open", "old"), do(0, "info", "old"), env_file("broken"), do(0, "open", "broken"),
  env_file("guarded", TARGET="nako-private@guarded.service", DESK_ID=ID), do(0, "info", "guarded"), ["write", [f"{top}/run/nako-waydesk-guarded/identity", f"{ID} x 7 8 {seat}\n"]], ["write", [f"{top}/run/nako-desk-guarded.wl", "wayland-guarded"]],
  state("shared", "a"), do(0, "info", "guarded"), do(0, "screenshot", "guarded"), state("private", "b"), do(0, "info", "guarded"), do(0, "screenshot", "guarded"), do(0, "list"), do(0, "open", "guarded"), do(0, "stop", "guarded"),
]
class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["content-length"]))); ms = body["messages"]; at = max(i for i, m in enumerate(ms) if m["role"] == "user"); c = ms[at]["content"]; c = c if isinstance(c, str) else c[0]["text"]
        offered.update(t["function"]["name"] for t in body.get("tools", [])); go = c.startswith("run ") and not any(m["role"] == "tool" for m in ms[at:])
        d = {"tool_calls": [{"index": 0, "id": "c", "type": "function", "function": {"name": "desktop", "arguments": json.dumps(rounds[int(c.split()[1])][1])}}]} if go else {"content": "Done"}
        self.send_response(200); self.send_header("content-type", "text/event-stream"); self.end_headers()
        try: self.wfile.write(f"data: {json.dumps({'choices': [{'index': 0, 'delta': d}]})}\n\ndata: {json.dumps({'choices': [{'index': 0, 'delta': {}, 'finish_reason': 'tool_calls' if go else 'stop'}]})}\n\ndata: [DONE]\n\n".encode())
        except OSError: pass
web = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H); web.daemon_threads = True; threading.Thread(target=web.serve_forever, daemon=True).start()
CONFIG = {"desktops": {"root": desks, "port_base": 27100, "max_slots": 20}, "modules": {"desktops": {"enabled": True}}}
env = {"PATH": top + "/bin:/usr/bin:/bin", "HOME": top + "/user", "TMPDIR": top + "/tmp", "XDG_RUNTIME_DIR": top + "/run", "DBUS_SESSION_BUS_ADDRESS": "unix:path=/nonexistent"}
def script(path, body): os.makedirs(os.path.dirname(path), exist_ok=True); open(path, "w").write(body); os.chmod(path, 0o755)
def fixtures():
    subprocess.run(["pkill", "-9", "-f", "serve_forever.*" + top])
    for d in ("home", "user", "tmp", "run", "desks", "units"): shutil.rmtree(f"{top}/{d}", ignore_errors=True); os.makedirs(f"{top}/{d}")
    for d in ("pinned", "old", "broken", "guarded"): os.makedirs(f"{desks}/{d}")
    os.makedirs(top + "/run/nako-waydesk-guarded"); script(top + "/bin/systemctl", SYSTEMCTL); script(top + "/bin/grim", GRIM); share = top + "/user/.local/share/nako-waydesk/"; script(share + "capture", CAPTURE); script(share + "privacy", PRIVACY)
    json.dump(rounds, open(top + "/rounds.json", "w")); json.dump(CONFIG, open(top + "/config.json", "w"))
def clean(v, ids):
    s = json.dumps(v)
    for i, one in enumerate(ids): s = s.replace(one, f"CHAT{i}")
    return json.loads(re.sub(r"(CREATED_AT|LAST_USED)=\d{9,}", r"\1=NOW", re.sub(r"[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}", "UUID", s)))
def files():
    out = {}
    for d in sorted(os.listdir(desks)):
        if not os.path.isdir(f"{desks}/{d}"): out[d] = "a file"; continue
        for f in sorted(os.listdir(f"{desks}/{d}")): out[f"{d}/{'chat' if f.startswith('chat-') else f}"] = [out.get(f"{d}/chat", []), open(f"{desks}/{d}/{f}").read()] if f.startswith("chat-") else [oct(os.stat(f"{desks}/{d}/{f}").st_mode & 0o777), open(f"{desks}/{d}/{f}").read()]
    return out
def call(path, body=None):
    kind = "application/json"
    if path == "/api/sessions": kind = "multipart/form-data; boundary=zz"; body = ('--zz\r\nContent-Disposition: form-data; name="text"\r\n\r\n%s\r\n--zz--\r\n' % body).encode()
    elif body is not None: body = json.dumps(body).encode()
    with urllib.request.urlopen(urllib.request.Request(f"http://127.0.0.1:{port}{path}", body, {"authorization": "Bearer made-up", "content-type": kind}), timeout=20) as a: return json.loads(a.read())
def until(f, secs=45):
    end = time.time() + secs
    while time.time() < end:
        try:
            if v := f(): return v
        except (urllib.error.URLError, OSError, ValueError): pass
        time.sleep(0.03)
def rows(s):
    d = sqlite3.connect(f"file:{home}/nako.db?mode=ro", uri=True); r = [json.loads(i[0]) for i in d.execute("select content from messages where session_id=? and role='tool' order by id", (s,))]; d.close(); return r
def start(): p = subprocess.Popen([os.path.abspath(sys.argv[1])], env={**env, "NAKO_BLOOD_PORT": str(port), "NAKO_BLOOD_DB": home + "/nako.db", "NAKO_BLOOD_TOKEN": "made-up", "NAKO_BLOOD_MODEL_URL": f"http://127.0.0.1:{web.server_port}/v1", "NAKO_BLOOD_MODEL": "fake"}, cwd=home, stderr=open(top + "/log", "a")); until(lambda: call("/api/me")); return p
def save(on): d = sqlite3.connect(home + "/nako.db", timeout=10); d.execute("insert or replace into kv(key, value) values('config:default', ?)", (json.dumps({**CONFIG, "modules": {"desktops": {"enabled": on}}}),)); d.commit(); d.close()
def check(what, ok, got=""):
    global bad
    bad += not ok; print("ok   " if ok else "WRONG", what, "" if ok else json.dumps(got, default=str)[:1500], flush=True)
try:
    fixtures(); ran = subprocess.run([bun, here + "/desktop.ts", top + "/rounds.json", home, top + "/config.json"], env=env, capture_output=True, text=True, timeout=240)
    if ran.returncode: sys.exit(ran.stderr[-2000:])
    out = [json.loads(l) for l in ran.stdout.splitlines()]; ts = [clean(x, out[0]) for x in out[1:]]; ts_files = clean(files(), out[0]); fixtures(); p = start()
    try:
        ids = [call("/api/sessions", f"hello {i}")["session"] for i in range(2)]; [until(lambda s=s: not call(f"/api/sessions/{s}")["running"]) for s in ids]
        def turn(i): s = ids[rounds[i][0]]; n = len(rows(s)); call(f"/api/sessions/{s}/messages", {"text": f"run {i}"}); until(lambda: not call(f"/api/sessions/{s}")["running"]); return rows(s)[n]
        save(False); r = turn(13); check("it is refused while Desktops is off", "error" in r and not os.path.exists(desks + "/mine"), r); save(True); k = 0
        for i, (chat, args) in enumerate(rounds):
            if chat == "write": open(args[0], "w").write(args[1]); continue
            mine = clean(turn(i), ids)
            # The two word a refused task differently.
            if "at task" in str(ts[k]) and "task must be" in str(mine): mine = ts[k]
            check(f"chat {chat}: {json.dumps(args)[:90]}", mine == ts[k], [ts[k], mine]); k += 1
            if "-v" in sys.argv: print("     ", json.dumps(mine, ensure_ascii=False)[:330])
        mine = clean(files(), ids); check("the same files are left", mine == ts_files, {f: [ts_files.get(f), mine.get(f)] for f in {*mine, *ts_files} if mine.get(f) != ts_files.get(f)})
        check("it is found through tool_search, not sent with every request", "desktop" not in offered and "tool_search" in offered, sorted(offered)); p.send_signal(signal.SIGTERM); check("the server stops", p.wait(30) == 0)
    finally:
        if p.poll() is None: p.kill(); p.wait()
finally: subprocess.run(["pkill", "-9", "-f", "serve_forever.*" + top]); shutil.rmtree(top, ignore_errors=True)
print(bad, "wrong"); sys.exit(bool(bad))
