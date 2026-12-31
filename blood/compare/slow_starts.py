"""Checks that MCP servers that never answer and slow Claude logins hold nothing else up: python3 slow_starts.py <server binary>.
Only a fake `claude` with made-up logins, on a PATH that can't reach a real one."""
import os, sys; sys.path.insert(0, os.path.dirname(os.path.abspath(__file__))); import offline
import json, os, shutil, signal, socket, sqlite3, subprocess, sys, tempfile, time, urllib.error, urllib.request
top = tempfile.mkdtemp(prefix="nako-full-"); home = top + "/home"; bad = 0; hung = 7
for d in ("/w", "/bin", "/tmp", "/home"): os.makedirs(top + d)
for n in "ABCDEFGH": os.makedirs(f"{home}/claude-logins/{n}"); json.dump({"claudeAiOauth": {"accessToken": "made-up"}}, open(f"{home}/claude-logins/{n}/.credentials.json", "w"))
py = "#!" + os.path.realpath(sys.executable) + " -I\n"
open(top + "/bin/claude", "w").write(py + """import json, sys, time
a = sys.argv[1:]; say = lambda v: print(json.dumps(v), flush=True); ev = lambda **e: say({"type": "stream_event", "event": e})
if "--model" not in a:
    ask = json.loads(sys.stdin.readline()); time.sleep(2); say({"type": "control_response", "response": {"request_id": ask["request_id"], "response": {"rate_limits": {"five_hour": {"utilization": 10}}}}}); sys.exit()
for line in sys.stdin:
    if json.loads(line).get("shouldQuery") is False: say({"type": "result", "num_turns": 0})
ev(type="message_start", message={"usage": {"input_tokens": 5}}); ev(type="content_block_start", index=0, content_block={"type": "text", "text": ""}); ev(type="content_block_delta", index=0, delta={"type": "text_delta", "text": "Claude here"}); ev(type="content_block_stop", index=0)
ev(type="message_stop"); say({"type": "result", "subtype": "success"})
""")
for n in ("claude",): os.chmod(f"{top}/bin/{n}", 0o755); assert not any(os.path.exists(f"{p}/{n}") for p in ("/usr/bin", "/bin"))
open(top + "/mcp.py", "w").write("""import json, sys, time
for line in sys.stdin:
    m = json.loads(line); i = m.get("id")
    if i is not None: print(json.dumps({"jsonrpc": "2.0", "id": i, "result": {"protocolVersion": "2025-11-25", "capabilities": {}, "serverInfo": {"name": "x", "version": "1"}} if m["method"] == "initialize" else {"tools": []}}), flush=True)
time.sleep(1)
""")
with socket.socket() as s: s.bind(("127.0.0.1", 0)); port = s.getsockname()[1]
drop = ("NAKO_BLOOD_BACKGROUND", "NAKO_BLOOD_MODEL_URL", "NAKO_BLOOD_MODEL", "NAKO_BLOOD_PROVIDER_PROXY", "CLAUDE_CONFIG_DIR", "CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY")
env = {**{k: v for k, v in os.environ.items() if k not in drop}, "HOME": top, "PATH": top + "/bin:/usr/bin:/bin", "TMPDIR": top + "/tmp", "NAKO_BLOOD_PORT": str(port), "NAKO_BLOOD_DB": home + "/nako.db", "NAKO_BLOOD_TOKEN": "made-up"}
srv = subprocess.Popen([os.path.abspath(sys.argv[1])], env=env, cwd=top + "/w", stderr=open(top + "/log", "w"))
def call(path, body=None):
    kind = "application/json"
    if path == "/api/sessions": kind = "multipart/form-data; boundary=zz"; body = ('--zz\r\nContent-Disposition: form-data; name="text"\r\n\r\n%s\r\n--zz--\r\n' % body).encode()
    elif body is not None: body = json.dumps(body).encode()
    try:
        with urllib.request.urlopen(urllib.request.Request(f"http://127.0.0.1:{port}{path}", body, {"authorization": "Bearer made-up", "content-type": kind}), timeout=10) as a: return json.loads(a.read())
    except urllib.error.HTTPError as e: return {"http": e.code, "body": e.read().decode()[:300]}
def until(f, secs):
    end = time.time() + secs
    while time.time() < end:
        try:
            if v := f(): return v
        except urllib.error.URLError: pass
        time.sleep(0.05)
def check(what, ok, got=""):
    global bad
    if not ok: bad += 1
    print("ok   " if ok else "WRONG", what, "" if ok else json.dumps(got, default=str)[:700], flush=True)
def page(): return {x["name"]: (x["status"], x.get("error")) for x in call("/api/mcp")["servers"]}
def model(provider, name): d = sqlite3.connect(home + "/nako.db", timeout=10); c = json.loads((d.execute("select value from kv where key='config:default'").fetchone() or ["{}"])[0]); c["model"] = {"provider": provider, "default": name}; d.execute("insert or replace into kv values('config:default', ?)", (json.dumps(c),)); d.commit(); d.close()
def answer(text, secs=15):
    t = time.time(); s = call("/api/sessions", text)["session"]; over = until(lambda: not call(f"/api/sessions/{s}")["running"], secs)
    d = sqlite3.connect(f"file:{home}/nako.db?mode=ro", uri=True); r = d.execute("select content from messages where session_id=? and role='assistant' order by id desc", (s,)).fetchone(); d.close(); return (r[0] if r else None) if over else "still running", round(time.time() - t, 1)
try:
    check("the server starts", until(lambda: call("/api/me"), 15), open(top + "/log").read()[-400:])
    open(top + "/hung.py", "w").write("import time\ntime.sleep(600)\n")
    for n in range(hung): call("/api/mcp/servers", {"name": f"hung{n}", "command": sys.executable, "args": [top + "/hung.py"]})
    time.sleep(1); t = time.time(); call("/api/mcp/servers", {"name": "good", "command": sys.executable, "args": [top + "/mcp.py"]})
    check(f"a server connects within 5 seconds beside {hung} that never answer", until(lambda: page()["good"][0] == "connected", 5), [page()["good"], time.time() - t])
    # Eight logins that each take two seconds: asked two at a time, they would take eight.
    model("claude-code", "claude-opus-5-6"); first = answer("hi"); check("a first Claude reply asks slow logins side by side", first[0] == "Claude here" and first[1] < 4.5, first)
    again = answer("again"); check("the next reply doesn't ask them again", again[0] == "Claude here" and again[1] < 1.5, again)
    t = time.time(); srv.send_signal(signal.SIGTERM); code = srv.wait(20); check("it shuts down cleanly with servers still hung", code == 0 and time.time() - t < 10, [code, time.time() - t])
finally:
    if srv.poll() is None: srv.kill(); srv.wait()
    shutil.rmtree(top, ignore_errors=True)
print(bad, "wrong"); sys.exit(bool(bad))
