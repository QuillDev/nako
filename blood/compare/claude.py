"""Compares both Claude subscription clients: python3 claude.py <compare binary>. Runs only a fake `claude` with made-up logins, on a PATH that can't reach a real one."""
import os, sys; sys.path.insert(0, os.path.dirname(os.path.abspath(__file__))); import offline
import glob, json, os, re, shutil, stat, subprocess, sys, tempfile, time
here = os.path.dirname(os.path.abspath(__file__)); top = tempfile.mkdtemp(prefix="nako-claude-test-"); home = top + "/home"; bun = os.path.realpath(shutil.which("bun"))
FAKE = "#!" + os.path.realpath(sys.executable) + ''' -I
import json, os, stat, subprocess, sys, time
top = %r; a = sys.argv[1:]; dir = os.environ.get("CLAUDE_CONFIG_DIR", "env/token"); login = os.path.basename(dir)
state = json.load(open(top + "/home/state.json")).get(login, {}); mode = state.get("mode", "text")
def say(v): sys.stdout.write((v if isinstance(v, str) else json.dumps(v)) + "\\n"); sys.stdout.flush()
def ev(**e): say({"type": "stream_event", "event": e})
def log(v): open(top + "/log", "a").write(json.dumps(v) + "\\n")
open(top + "/pids", "a").write(f"{os.getpid()}\\n")
if "--model" not in a:
    ask = json.loads(sys.stdin.readline()); log(["ask", login, a, ask])
    if state.get("used") != "broken": say({"type": "control_response", "response": {"request_id": ask["request_id"], "response": {"rate_limits": state.get("used", {})}}})
    sys.exit(state.get("used") == "broken")
val = lambda k: a[a.index(k) + 1] if k in a else None
sysfile = val("--system-prompt-file"); d = os.path.dirname(sysfile); mcp = json.loads(val("--mcp-config")) if val("--mcp-config") else None; tools = None
if mcp:
    c = mcp["mcpServers"]["nako"]; asks = [{"jsonrpc": "2.0", "id": 0, "method": "initialize", "params": {"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "x", "version": "1"}}},
      {"jsonrpc": "2.0", "method": "notifications/initialized"}, {"jsonrpc": "2.0", "id": 1, "method": "tools/list"}, {"jsonrpc": "2.0", "id": "two", "method": "tools/call", "params": {"name": "terminal", "arguments": {}}}, {"jsonrpc": "2.0", "id": 3, "method": "ping"}, {"jsonrpc": "2.0", "id": 4, "method": "nope"}]
    p = subprocess.Popen([c["command"], *c["args"]], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True); tools = []
    for q in asks:
        p.stdin.write(json.dumps(q) + "\\n"); p.stdin.flush()
        if "id" in q: tools.append(dict(sorted(json.loads(p.stdout.readline()).items())))
    p.stdin.close(); p.wait(5)
mask = lambda p: oct(stat.S_IMODE(os.stat(p).st_mode))
seen = {"login": login, "args": [x.replace(d, "<dir>") for x in a if not x.startswith('{"mcpServers"')], "cwd": os.getcwd(), "modes": [mask(d), mask(os.getcwd())] + [f"{n} {mask(d + '/' + n)}" for n in sorted(os.listdir(d))], "system": open(sysfile).read(), "tools": tools,
  "env": {k: v for k, v in sorted(os.environ.items()) if k not in ("_", "PWD", "OLDPWD", "SHLVL", "LC_CTYPE")}, "lines": []}
if mode == "deaf": log(["chat", seen]); sys.exit(1)
while line := sys.stdin.readline():
    seen["lines"].append(line)
    if json.loads(line).get("shouldQuery") is False:
        if mode == "badhistory": say({"type": "result", "num_turns": 1})
        elif mode == "closes": log(["chat", seen]); sys.exit(0)
        else: say({"type": "system", "subtype": "init"}); say({"type": "result", "num_turns": 0, "is_error": False})
log(["chat", seen]); ev(type="message_start", message={"usage": {"input_tokens": 10, "cache_read_input_tokens": 4, "cache_creation_input_tokens": 2, "output_tokens": 1}})
def text(i, *parts):
    ev(type="content_block_start", index=i, content_block={"type": "text", "text": ""})
    for p in parts: ev(type="content_block_delta", index=i, delta={"type": "text_delta", "text": p})
    ev(type="content_block_stop", index=i)
if mode in ("rate_limit", "authentication_failed", "billing_error", "server_error"):
    if state.get("late"): text(0, "partial")
    say({"type": "assistant", "error": mode}); 
    if mode != "server_error": time.sleep(30)
if mode == "hang":
    subprocess.Popen(["/bin/sh", "-c", f"echo $$ >> {top}/pids; exec sleep 60"]); text(0, "Half"); time.sleep(60)
if mode == "tool":
    ev(type="content_block_start", index=0, content_block={"type": "thinking"}); ev(type="content_block_delta", index=0, delta={"type": "thinking_delta", "thinking": "hmm"}); ev(type="content_block_delta", index=0, delta={"type": "signature_delta", "signature": "sg"}); ev(type="content_block_stop", index=0)
    for i, (n, j) in enumerate([("mcp__nako__terminal", '{"command":"ls"}'), ("mcp__nako__mcp__slack__read", "{}"), ("Other", "[1")], 1):
        ev(type="content_block_start", index=i, content_block={"type": "tool_use", "id": f"t{i}", "name": n})
        for p in (j[:4], j[4:]): ev(type="content_block_delta", index=i, delta={"type": "input_json_delta", "partial_json": p})
        ev(type="content_block_stop", index=i)
    ev(type="message_delta", delta={"stop_reason": "tool_use"}, usage={"output_tokens": 42})
elif mode == "big": text(0, *["é" * 20000 + str(i) for i in range(60)])
elif mode == "overloaded": ev(type="error", error={"type": "overloaded_error", "message": "busy"})
else: text(0, "Hé", "llo")
if mode == "unfinished": sys.exit(1)
if mode != "nostop": ev(type="message_stop")
if mode == "crash": sys.exit(1)
say({"text": {"type": "result", "subtype": "success"}, "tool": {"type": "result", "subtype": "error_max_turns", "is_error": True}, "toolong": {"type": "result", "subtype": "success", "is_error": True, "result": "Prompt is too long"},
  "refused": {"type": "result", "subtype": "error_during_execution", "is_error": True, "result": "No thanks"}, "turns": {"type": "result", "subtype": "error_max_turns", "is_error": True}}.get(mode, {"type": "result", "subtype": "success"}))
if mode == "noisy": [say("x" * 1000) for _ in range(3000)]
if mode in ("slow", "noisy"): time.sleep(1.5); open(top + "/saved", "a").write("login saved\\n")
if mode == "stuck": time.sleep(60)
sys.exit(mode == "tool")
''' % top
full = json.load(open(here + "/provider-cases.json")); full = next(c for c in full if c["name"] == "anthropic full")["request"]
def req(text="hi", **k): return {"model": "claude-opus-5-6", "messages": [{"role": "user", "content": text}], **k}
def step(request=None, stop=0, **state): return {"request": request or req(), "stop": stop, "state": state}
tools = full["tools"]; talk = {**full, "model": "claude-opus-5-5[1m]"}; five = lambda n: {"five_hour": {"utilization": n}}
long = {"model": "claude-opus-5-6", "sessionId": "s1", "tools": tools, "messages": [{"role": "user", "content": "x" * 300000}, {"role": "assistant", "content": "ok"}, {"role": "user", "content": "y" * 300000}, {"role": "assistant", "content": "", "toolCalls": [{"id": "a", "name": "terminal", "arguments": {}}]}, {"role": "tool", "toolCallId": "a", "content": "out"}]}
def ago(ms): return json.dumps({"ttl": "5m", "at": int(time.time() * 1000) - ms}, separators=(",", ":"))
cache = 'claude_cache:' + json.dumps([home, "s1"], separators=(",", ":"))
S = {
  "plain": dict(steps=[step(req(systemPrompt="Be kind."))]), "full history": dict(steps=[step(talk, A={"mode": "tool"})]), "first with tools": dict(steps=[step(req(sessionId="s1", tools=tools, reasoningEffort="low", maxTokens=9))]),
  "locked": dict(locked=True, steps=[step(talk), step(req())]), "long history": dict(steps=[step(long)]), "big reply": dict(steps=[step(A={"mode": "big"})]),
  **{m: dict(steps=[step(long if m in ("badhistory", "closes") else None, A={"mode": m})]) for m in ["badhistory", "closes", "deaf", "unfinished", "nostop", "crash", "toolong", "refused", "turns", "overloaded", "server_error"]},
  "ends on Nako": dict(steps=[step({**req(), "messages": [{"role": "user", "content": "a"}, {"role": "assistant", "content": "b"}]})]), "no login": dict(logins=[], steps=[step()]), "token login": dict(logins=[], env={"CLAUDE_CODE_OAUTH_TOKEN": "made-up-token"}, steps=[step()]),
  "stop": dict(steps=[step(stop=900, A={"mode": "hang"})]), "slow exit": dict(steps=[step(A={"mode": "slow"})]), "noisy exit": dict(steps=[step(A={"mode": "noisy"})]), "stuck exit": dict(steps=[step(A={"mode": "stuck"})]),
  "failover": dict(logins="AB", steps=[step(req(sessionId="s1"), A={"mode": "rate_limit", "used": five(5)}, B={"used": five(50)}), step(req(sessionId="s1"), A={"used": five(0)}, B={"used": five(90)}), step(req(sessionId="s2"), A={}, B={})]),
  "all refused": dict(logins="AB", steps=[step(A={"mode": "authentication_failed"}, B={"mode": "billing_error"}), step(A={}, B={})]), "refused late": dict(logins="AB", steps=[step(A={"mode": "rate_limit", "late": 1, "used": five(1)}, B={"used": five(2)})]),
  "all full": dict(logins="AB", steps=[step(A={"used": five(100)}, B={"used": {"limits": [{"kind": "weekly_all", "percent": 100}]}})]), "broken usage": dict(logins="AB", steps=[step(A={"used": "broken"}, B={"used": five(99)})]),
  "model limit": dict(logins="AB", steps=[step(A={"used": {"limits": [{"percent": 1}, {"percent": 100, "scope": {"model": {"display_name": "Opus 5.6"}}}]}}, B={"used": five(80)}), step({**req(), "model": "claude-sonnet-5-6"})]),
  "takes turns": dict(logins="AB", steps=[step(), step(), step()]), "stays on its login": dict(logins="AB", steps=[step(req(sessionId="s1"), A={"used": five(1)}, B={"used": five(2)}), step(req(sessionId="s1")), step(req(sessionId="s2")), step(req(sessionId="s2"))]),
  "short pause": dict(kv={cache: ago(60000)}, steps=[step(long)]), "long pause": dict(kv={cache: ago(400000)}, steps=[step(long), step(long)]), "scheduled work": dict(kv={cache: ago(400000)}, steps=[step({**long, "source": "cron"})]),
}
def alive(pid):
    try: return open(f"/proc/{pid}/stat").read().rsplit(")", 1)[1].split()[0] != "Z"
    except OSError: return False
def run(argv, c):
    shutil.rmtree(top); os.makedirs(home + "/cache");  # The TypeScript can't make its locked folder without this one.
    os.makedirs(top + "/tmp"); os.makedirs(top + "/bin"); os.makedirs(top + "/w"); open(top + "/bin/claude", "w").write(FAKE); os.chmod(top + "/bin/claude", 0o755)
    for n, l in enumerate(c.get("logins", "A")):
        d = f"{home}/claude-logins/{l}"; os.makedirs(d); json.dump({"claudeAiOauth": {"accessToken": "made-up-" + l, "expiresAt": 4e12 - n}}, open(d + "/.credentials.json", "w"))
    json.dump(c, open(top + "/c.json", "w")); path = top + "/bin:/usr/bin:/bin"
    found = [p + "/claude" for p in path.split(":") if os.path.exists(p + "/claude")]
    if found != [top + "/bin/claude"]: sys.exit(f"Refusing to run: {found}")
    env = {"PATH": path, "HOME": top + "/w", "TMPDIR": top + "/tmp", "LANG": "C.UTF-8", "ANTHROPIC_API_KEY": "must-not-pass", "ANTHROPIC_BASE_URL": "must-not-pass", "CLAUDE_CODE_SAFE_MODE": "1", "DISABLE_PROMPT_CACHING": "0", "KEPT": "yes", **c.get("env", {})}
    p = subprocess.run([*argv, top + "/c.json", home], capture_output=True, text=True, timeout=90, env=env, cwd=top + "/w")
    if p.returncode: sys.exit(f"{argv} exited {p.returncode}: {p.stderr[-2500:]}")
    steps = [json.loads(l) for l in p.stdout.splitlines()]; took = [s.pop() for s in steps]
    for s in steps: s[2] = sorted([k, re.sub(r'"at":\d+', '"at":0', v)] for k, v in s[2])
    log = [json.loads(l) for l in open(top + "/log")] if os.path.exists(top + "/log") else []; pids = open(top + "/pids").read().split() if os.path.exists(top + "/pids") else []
    # Background looks at a login's usage may still be running, so only their contents are compared.
    asks = sorted({json.dumps(l) for l in log if l[0] == "ask"})
    return {"steps": steps, "chats": [l for l in log if l[0] == "chat"], "asks": asks}, took, [p for p in pids if alive(p)], glob.glob(top + "/tmp/nako-claude-*"), os.path.exists(top + "/saved")
bad = 0; only = sys.argv[2:]
try:
    for name, c in S.items():
        if only and name not in only: continue
        a, ta, ts_live, _, _ = run([bun, here + "/claude.ts"], c)
        for p in ts_live: os.kill(int(p), 9)
        b, tb, live, left, saved = run([sys.argv[1], "claude"], c)
        for part in a:
            if json.dumps(a[part]) == json.dumps(b[part]): continue
            bad += 1; x, y = json.dumps(a[part], ensure_ascii=False), json.dumps(b[part], ensure_ascii=False); at = next((i for i in range(min(len(x), len(y))) if x[i] != y[i]), 0)
            print(f"{name}: {part} differ at {at}\n   ts    …{x[max(0, at - 200):at + 300]}\n   blood …{y[max(0, at - 200):at + 300]}")
        if live: bad += 1; print(name, "left processes running:", live); [os.kill(int(p), 9) for p in live]
        if left: bad += 1; print(name, "left files:", left)
        if name in ("slow exit", "noisy exit") and not saved: bad += 1; print(name, "was killed before it could save its login")
        if name in ("slow exit", "stuck exit", "stop") and tb[0] > 2500: bad += 1; print(name, "held up the chat:", tb)
        print(f"{name}: {len(b['chats'])} chats, ts {ta} ms, blood {tb} ms")
finally: shutil.rmtree(top, ignore_errors=True)
print(len(S) if not only else len(only), "scenarios,", bad, "wrong"); sys.exit(bool(bad))
