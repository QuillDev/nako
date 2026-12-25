"""Runs execute_code through a built server with a scripted model: python3 code.py <server binary>.
Covers what tools.py can't: calls at the same time, stopping, deleting a chat and shutting down."""
import os, sys; sys.path.insert(0, os.path.dirname(os.path.abspath(__file__))); import offline
import http.server, json, os, shutil, signal, socket, sqlite3, subprocess, sys, tempfile, threading, time, urllib.error, urllib.request
top = tempfile.mkdtemp(prefix="nako-code-"); home = top + "/home"; os.makedirs(home); os.makedirs(top + "/w"); bad = 0
open(top + "/w/b.txt", "w").write("made up")
def code(*all): return [{"tool_calls": [{"index": i, "id": f"c{i}", "type": "function", "function": {"name": "execute_code", "arguments": json.dumps(a)}} for i, a in enumerate(all)]}]
py = lambda c, **k: {"code": c, **k}; bun = lambda c, **k: {"code": c, "language": "bun", **k}
PID = f"import os; open('{top}/pid','w').write(str(os.getpid()))\n"
SCRIPTS = {
  "order": code(*[py(f"import time; time.sleep({0.2 if n == 0 else 0})\ntry: seen.append({n})\nexcept NameError: seen = [{n}]\nprint(seen)") for n in range(6)]),
  "both": code(py("import time; time.sleep(1); print('py')"), bun("await Bun.sleep(1000); console.log('bun')")),
  "badfirst": code({"code": ""}, py("print('second')")),
  "badlast": code(py("import time; time.sleep(0.5); n = 1"), py("n += 1"), py("print(n)"), {"code": ""}),
  "exit": code(py("import os; os._exit(7)"), py(f"open('{top}/marker','w').close()")),
  "keep": code(py("kept = 41")), "kept": code(py("print(globals().get('kept', 'fresh'))")),
  "linger": code(py(PID + "import time; time.sleep(3); kept = 'finished'")),
  "nested": code(py("print(call_tool('terminal', command='sleep 20; touch " + top + "/late'))", timeout_s=2)),
  "forever": code(py(PID + "import time; time.sleep(200)")),
  "reset": code(py("import time; time.sleep(60)"), py("print('fresh')", reset=True)),
}
class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_POST(self):
        ms = json.loads(self.rfile.read(int(self.headers["content-length"])))["messages"]
        at = max(i for i, m in enumerate(ms) if m["role"] == "user"); c = ms[at]["content"]; c = c if isinstance(c, str) else c[0]["text"]
        first = SCRIPTS.get(c.split()[0]); go = first and not any(m["role"] == "tool" for m in ms[at:])
        self.send_response(200); self.send_header("content-type", "text/event-stream"); self.send_header("connection", "close"); self.end_headers(); self.close_connection = True
        try:
            for d in first if go else [{"content": "Done"}]: self.wfile.write(f"data: {json.dumps({'choices': [{'index': 0, 'delta': d}]})}\n\n".encode())
            self.wfile.write(f"data: {json.dumps({'choices': [{'index': 0, 'delta': {}, 'finish_reason': 'tool_calls' if go else 'stop'}]})}\n\ndata: [DONE]\n\n".encode())
        except OSError: pass
model = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H); model.daemon_threads = True; threading.Thread(target=model.serve_forever, daemon=True).start()
with socket.socket() as s: s.bind(("127.0.0.1", 0)); port = s.getsockname()[1]
env = {**os.environ, "NAKO_BLOOD_PORT": str(port), "NAKO_BLOOD_DB": home + "/nako.db", "NAKO_BLOOD_TOKEN": "made-up", "NAKO_BLOOD_MODEL_URL": f"http://127.0.0.1:{model.server_port}/v1", "NAKO_BLOOD_MODEL": "fake"}
srv = subprocess.Popen([os.path.abspath(sys.argv[1])], env=env, cwd=top + "/w", stderr=open(top + "/log", "w"))
def call(path, body=None):
    kind = "application/json"
    if path == "/api/sessions": kind = "multipart/form-data; boundary=zz"; body = ('--zz\r\nContent-Disposition: form-data; name="text"\r\n\r\n%s\r\n--zz--\r\n' % body).encode()
    elif body is not None: body = json.dumps(body).encode()
    with urllib.request.urlopen(urllib.request.Request(f"http://127.0.0.1:{port}{path}", body, {"authorization": "Bearer made-up", "content-type": kind}), timeout=10) as a: return json.loads(a.read())
def until(f, secs=15):
    end = time.time() + secs
    while time.time() < end:
        try:
            if v := f(): return v
        except (urllib.error.URLError, OSError, ValueError): pass
        time.sleep(0.05)
def check(what, ok, got=""):
    global bad
    if not ok: bad += 1
    print("ok   " if ok else "WRONG", what, "" if ok else json.dumps(got, default=str)[:900], flush=True)
def results(s):
    d = sqlite3.connect(f"file:{home}/nako.db?mode=ro", uri=True); r = [x[0] for x in d.execute("select content from messages where session_id=? and role='tool' order by id", (s,))]; d.close()
    return [json.loads(x) if x.startswith("{") else x for x in r]
def idle(s): return until(lambda: not call(f"/api/sessions/{s}")["running"], 25)
def new(text): return call("/api/sessions", text)["session"]
def run(text, s=None):
    if s: before = len(results(s)); call(f"/api/sessions/{s}/messages", {"text": text})
    else: before = 0; s = new(text)
    t = time.time(); idle(s); return results(s)[before:], time.time() - t, s
def pid(): p = until(lambda: int(open(top + "/pid").read())); os.remove(top + "/pid"); return p
def alive(p):
    try: return open(f"/proc/{p}/stat").read().rsplit(")", 1)[1].split()[0] != "Z"
    except OSError: return False
out = lambda r: [x.get("stdout") if isinstance(x, dict) else x for x in r]
try:
    check("the server starts", until(lambda: call("/api/me")), open(top + "/log").read()[-400:])
    r, _, s = run("order"); check("calls made together run in order and share variables", out(r) == [f"{list(range(n + 1))}\n" for n in range(6)], r)
    r, _, _ = run("kept"); check("another chat has its own variables", out(r) == ["fresh\n"], r)
    r, took, _ = run("both"); check("Python and Bun run at the same time", out(r) == ["py\n", "bun\n"] and took < 1.9, [r, took])
    r, took, _ = run("badfirst"); check("a refused call doesn't hold up the next", "Invalid arguments" in str(r[0]) and out(r)[1] == "second\n" and took < 3, [r, took])
    r, _, _ = run("badlast"); check("a refused last call doesn't change the order of the others", out(r)[2] == "2\n" and "Invalid arguments" in str(r[3]), r)
    r, _, s = run("exit"); check("a process that dies fails the call behind it", "exited with code 7" in r[0]["error"] and "exited" in r[1]["error"] and not os.path.exists(top + "/marker"), r)
    r, _, _ = run("kept", s); check("and the next call gets a new one", out(r) == ["fresh\n"], r)
    r, took, _ = run("reset"); check("a reset ends the code before it", "exited with code 137" in str(r[0]) and out(r)[1] == "fresh\n" and took < 5, [r, took])
    s = new("linger"); p = pid(); t = time.time(); call(f"/api/sessions/{s}/stop", {}); idle(s); took = time.time() - t
    check("stopping the chat doesn't wait for the code", took < 1 and alive(p), took)
    r, _, _ = run("kept", s); check("the stopped code still finishes and keeps its variables", out(r) == ["finished\n"] and alive(p), r)
    r, took, _ = run("nested"); time.sleep(0.5); check("a time limit ends the tool the code was waiting for", r[0].get("timed_out") and took < 5 and not os.path.exists(top + "/late"), [r, took])
    s = new("forever"); p = pid(); call(f"/api/sessions/{s}/delete", {}); check("deleting a chat ends its running code", until(lambda: not alive(p), 5), p)
    new("forever"); p = pid(); _, _, s = run("keep"); t = time.time(); srv.send_signal(signal.SIGTERM); rc = srv.wait(20)
    check("shutting down ends running and idle processes", rc == 0 and time.time() - t < 6 and not alive(p) and subprocess.run(["pgrep", "-f", home + "/cache/scratch/workers"], capture_output=True).returncode == 1, [rc, time.time() - t, alive(p)])
finally:
    if srv.poll() is None: srv.kill(); srv.wait()
    subprocess.run(["pkill", "-9", "-f", home + "/cache/scratch/workers"]); shutil.rmtree(top, ignore_errors=True)
print(bad, "wrong"); sys.exit(bool(bad))
