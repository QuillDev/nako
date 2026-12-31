"""Uses up a server's spare threads with MCP servers, then checks what still works: python3 no_threads.py <server binary> <MCP servers to add>. threads.py runs it under a task limit.
Only a fake `claude` and `agy` with made-up logins, on a PATH that can't reach real ones."""
import os, sys; sys.path.insert(0, os.path.dirname(os.path.abspath(__file__))); import offline
import json, os, shutil, signal, socket, sqlite3, subprocess, sys, tempfile, time, urllib.error, urllib.request
top = tempfile.mkdtemp(prefix="nako-full-"); home = top + "/home"; bad = 0; many = int(sys.argv[2])
for d in ("/w", "/bin", "/tmp", "/home"): os.makedirs(top + d)
for n in "ABC": os.makedirs(f"{home}/claude-logins/{n}"); json.dump({"claudeAiOauth": {"accessToken": "made-up"}}, open(f"{home}/claude-logins/{n}/.credentials.json", "w"))
py = "#!" + os.path.realpath(sys.executable) + " -I\n"
open(top + "/bin/claude", "w").write(py + """import json, sys, time
a = sys.argv[1:]; say = lambda v: print(json.dumps(v), flush=True); ev = lambda **e: say({"type": "stream_event", "event": e})
if "login" in a: print("https://claude.ai/oauth/authorize?code=true&x=1", flush=True); sys.stdin.readline(); sys.exit(1)
if "--model" not in a:
    ask = json.loads(sys.stdin.readline()); time.sleep(.3); say({"type": "control_response", "response": {"request_id": ask["request_id"], "response": {"rate_limits": {"five_hour": {"utilization": 10}}}}}); sys.exit()
for line in sys.stdin:
    if json.loads(line).get("shouldQuery") is False: say({"type": "result", "num_turns": 0})
ev(type="message_start", message={"usage": {"input_tokens": 5}}); ev(type="content_block_start", index=0, content_block={"type": "text", "text": ""}); ev(type="content_block_delta", index=0, delta={"type": "text_delta", "text": "Claude here"}); ev(type="content_block_stop", index=0)
ev(type="message_stop"); say({"type": "result", "subtype": "success"})
""")
open(top + "/bin/agy", "w").write(py + """import json, os, subprocess, sys
say = lambda v: print(json.dumps(v), flush=True); a = sys.argv[1:]
c = json.load(open(a[a.index("--gemini-dir") + 1] + "/config/mcp_config.json"))["mcpServers"]["nako"] if "--gemini-dir" in a else None
for line in sys.stdin:
    m = json.loads(line); how = m.get("method"); id = m.get("id")
    if how == "initialize": say({"id": id, "result": {"agentInfo": {"name": "Antigravity ACP Server", "version": "1.5.31"}}})
    if how == "session/new": say({"id": id, "result": {"sessionId": "s", "models": {"currentModelId": "gem"}}})
    if how == "session/prompt":
        try:
            p = subprocess.run([c["command"], *c["args"]], env={**os.environ, **c["env"]}, input=json.dumps({"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": "skills_list", "arguments": {}}}) + "\\n", capture_output=True, text=True, timeout=8)
            said = "Tool answered" if "result" in json.loads(p.stdout) else p.stdout
        except Exception as e: said = "Tool failed: " + type(e).__name__
        say({"method": "session/update", "params": {"sessionId": "s", "update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": said}}}}); say({"id": id, "result": {"stopReason": "end_turn"}})
""")
for n in ("claude", "agy"): os.chmod(f"{top}/bin/{n}", 0o755); assert not any(os.path.exists(f"{p}/{n}") for p in ("/usr/bin", "/bin"))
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
    names = [f"s{n}" for n in range(many)]
    for n in names: call("/api/mcp/servers", {"name": n, "command": sys.executable, "args": [top + "/mcp.py"]})
    until(lambda: all(page()[n][0] == "connected" or page()[n][1] for n in names), 30); got = page(); up = [n for n in names if got[n][0] == "connected"]; left = {n: got[n] for n in names if n not in up}
    print("     ", len(up), "of", many, "MCP servers connected")
    check("every server that didn't connect says there are no threads left", all(s == "failed" and "No threads left" in (e or "") for s, e in left.values()), left)
    model("claude-code", "claude-opus-5-6"); got = answer("hi"); check("a Claude reply comes with no threads left", got[0] == "Claude here", got); print("      took", got[1], "s")
    model("antigravity", "gem"); got = answer("hi"); check("an Antigravity tool call is answered", got[0] == "Tool answered", got); print("      took", got[1], "s")
    at = open(top + "/log").read().partition("private API on http://127.0.0.1:")[2].split(".")[0]
    if at:
        with urllib.request.urlopen(urllib.request.Request(f"http://127.0.0.1:{at}/presets", headers={"authorization": "Bearer made-up-private"}), timeout=10) as a: check("the private API answers with no threads left", a.status == 200 and json.loads(a.read()) == [])
    signin = lambda: call("/api/providers/claude-subscription/accounts/signin", {})
    if left:
        t = time.time()
        try: got = signin()
        except OSError as e: got = {"body": "no answer: " + str(e)}
        check("a sign-in with no threads left says so at once", got.get("http") == 400 and "too busy to start a sign-in" in got["body"] and time.time() - t < 3, got)
        n = up[0]; call(f"/api/mcp/servers/{n}/enabled", {"enabled": False}); call(f"/api/mcp/servers/{n}/enabled", {"enabled": True})
        until(lambda: page()[n][0] == "connected" or page()[n][1], 12); check("a running server switched off and on gets its own thread back", page()[n][0] == "connected", page()[n])
        for n in up[:4]: call(f"/api/mcp/servers/{n}/remove", {})
        n = sorted(left)[0]; time.sleep(1); call(f"/api/mcp/servers/{n}/enabled", {"enabled": False}); call(f"/api/mcp/servers/{n}/enabled", {"enabled": True})
        check("turning a refused server on again connects it once threads are free", until(lambda: page()[n] == ("connected", None) or page()[n] == ("connected", ""), 12), page()[n])
        got = signin(); check("a sign-in starts once threads are free", got.get("mode") == "paste", got)
        # It holds its thread only while it is open, so more of these than there are free threads all start.
        tries = []
        for _ in range(12):
            call(f"/api/providers/claude-subscription/accounts/signin/{got.get('attempt')}/cancel", {}); time.sleep(.3); got = signin(); tries.append(got.get("mode") or got)
        check("and every time after the last one was cancelled", tries == ["paste"] * 12, tries)
    t = time.time(); srv.send_signal(signal.SIGTERM); code = srv.wait(20); check("it shuts down cleanly", code == 0 and time.time() - t < 10, [code, time.time() - t])
finally:
    if srv.poll() is None: srv.kill(); srv.wait()
    shutil.rmtree(top, ignore_errors=True)
print(bad, "wrong"); sys.exit(bool(bad))
