"""Compares both Antigravity clients: python3 agy.py <compare binary>. Runs only a fake `agy`, on a PATH that can't reach a real one."""
import os, sys; sys.path.insert(0, os.path.dirname(os.path.abspath(__file__))); import offline
import glob, json, os, re, shutil, subprocess, sys, tempfile
here = os.path.dirname(os.path.abspath(__file__)); top = tempfile.mkdtemp(prefix="nako-agy-test-"); home, work = top + "/home", top + "/w"; bun = os.path.realpath(shutil.which("bun"))
FAKE = "#!" + os.path.realpath(sys.executable) + """ -I
import json, os, stat, subprocess, sys, time
top = %r; a = sys.argv[1:]; opts = json.load(open(top + "/c.json")).get("agy", {}); asked = {}
def log(*v): open(top + "/log", "a").write(json.dumps(v) + "\\n")
def say(v): sys.stdout.write((v if isinstance(v, str) else json.dumps(v)) + "\\n"); sys.stdout.flush()
def up(session="s", **u): say({"method": "session/update", "params": {"sessionId": session, "update": u}})
def text(t, kind="agent_message_chunk"): up(sessionUpdate=kind, content={"type": "text", "text": t})
def tool(id, status=None, kind="tool_call", **u): up(sessionUpdate=kind, toolCallId=id, **({"status": status} if status else {}), **u)
def hear():
    line = sys.stdin.readline()
    if not line: sys.exit()
    m = json.loads(line); log("got", m); return m
def ask(id, options=("allow_once", "reject_once"), session="s", **u):
    say({"id": id, "method": "session/request_permission", "params": {"sessionId": session, "toolCall": u, "options": [{"kind": o, "optionId": "o-" + o} for o in options]}})
    while hear().get("id") != id: pass
open(top + "/pids", "a").write(f"{os.getpid()}\\n"); mode = lambda p: oct(stat.S_IMODE(os.stat(p).st_mode)); conf = None
if "--gemini-dir" in a:
    d = a[a.index("--gemini-dir") + 1]; conf = json.load(open(d + "/config/mcp_config.json"))["mcpServers"]["nako"]; server = conf
    a[a.index("--gemini-dir") + 1] = "<dir>"; conf = {**conf, "command": 0, "args": 0, "env": sorted(conf["env"]), "link": os.readlink(d + "/antigravity-cli"), "modes": [mode(d), mode(d + "/config/mcp_config.json")]}
log("start", a, os.getcwd().replace(os.environ["TMPDIR"], "<tmp>").split("nako-agy-")[0], conf, {k: v for k, v in sorted(os.environ.items()) if k not in ("_", "PWD", "OLDPWD", "SHLVL", "LC_CTYPE")})
def mcp(*asks):
    p = subprocess.Popen([server["command"], *server["args"]], env={**os.environ, **server["env"]}, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True); out = []
    for i, (m, q) in enumerate([("initialize", {"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "x", "version": "1"}}), *asks]):
        p.stdin.write(json.dumps({"jsonrpc": "2.0", "id": i, "method": m, "params": q}) + "\\n"); p.stdin.flush(); r = json.loads(p.stdout.readline())
        if "error" in r: r["error"] = "403" in r["error"]["message"] or r["error"]
        out.append(r)
        if i == 0: p.stdin.write(json.dumps({"jsonrpc": "2.0", "method": "notifications/initialized"}) + "\\n")
    p.stdin.close(); p.wait(5); log("mcp", out[1:])
call = lambda name, **args: ("tools/call", {"name": name, "arguments": args})
def turn(id, said):
    read = {"kind": "read", "title": "Read file", "rawInput": {"path": "notes.txt"}}; lasting = ("allow_once", "allow_always", "reject_once")
    if "TOOLS" in said:
        text("Looking. "); text("hm", "agent_thought_chunk"); tool("1", title="shell", kind_=0, rawInput={"command": "ls"}); up("other", sessionUpdate="agent_message_chunk", content={"type": "text", "text": "not ours"})
        for t, out in (("1", "listed"), ("1", "again"), ("2", {"a": [1, "é"]}), ("3", None)): tool(t, "completed", "tool_call_update", title="second", rawOutput=out)
        for t, out in (("4", {}), ("5", {"output": " "}), ("6", {"output": " bad \\n", "x": 1}), ("7", {"output": "", "x": 1}), ("8", " "), ("9", "why")): tool(t, "failed", title="Run mcp_nako_skills_list?" if t == "9" else "f", rawOutput=out, rawInput={"n": t})
        tool("10", "completed", title="MCP Tool skill_view?", rawInput={"ServerName": "nako", "ToolName": "skill_view"}, content=[{"type": "content"}]); tool("11", title="late", rawInput={"a": 1, "b": 2}); tool("11", "completed", "tool_call_update", rawInput={"b": 3, "c": 4})
    if "UNKNOWN" in said: tool("1", title="shell", rawInput={})
    if "ASK" in said:
        ask(70, title="shell", kind="execute", rawInput={"command": "rm é"}); ask(71, lasting, title="Run mcp_nako_skills_list", rawInput={}); ask(72, ("allow_always",), kind="execute")
    if "READ" in said:
        for i, (o, u) in enumerate([(lasting, read), (lasting, read), (("allow_once", "reject_once"), read), (lasting, {**read, "kind": "execute"}), (lasting, {**read, "rawInput": {"path": ".env"}}), (lasting, {**read, "rawInput": {"path": "../out.txt"}}),
            (lasting, {**read, "rawInput": {"path": "link.txt"}}), (lasting, {**read, "rawInput": {"path": "dir"}}), (lasting, {**read, "rawInput": {"AbsolutePath": top + "/w/notes.txt"}}), (lasting, {**read, "_meta": {}}), (lasting, {**read, "rawInput": {"path": "notes.txt", "n": 1}})]): ask(80 + i, o, **u)
        open(top + "/w/notes.txt", "a").write("more"); ask(95, lasting, **read)
    if "NAKO" in said:
        mcp(("tools/list", {}), call("skills_list"), call("skill_view", name="made-up"), call("skill_view", name="gone"), call("terminal", command="ls"), call("skill_view", name="long"), *[call("result_page", id="r1", page=n) for n in (2, 3, 9, 0)], call("result_page", id="zz", page=1))
    if "CLIENT" in said: say({"id": 60, "method": "fs/read_text_file", "params": {}}); say({"method": "note"}); hear()
    if "HANG" in said: tool("1", title="slow", rawInput={"command": "sleep"}); text("Half"); time.sleep(60)
    if "DIE" in said: text("Half"); sys.exit(1)
    if "OPEN" in said: tool("1", title="open", rawInput={})
    if "QUOTA" in said: return say({"id": id, "error": {"code": 1, "message": "RESOURCE_EXHAUSTED: later"}})
    if "BROKEN" in said: return say({"id": id, "error": {"code": 1, "message": "oops"}})
    if "GARBAGE" in said: return say("{nope")
    if "SILENT" not in said: text("Hé"); text("llo")
    say({"id": id, "result": {"stopReason": "max_tokens" if "LIMIT" in said else "end_turn", **({"usage": {"inputTokens": 10, "outputTokens": 3, "thoughtTokens": 2, "cachedReadTokens": 5}} if "USAGE" in said else {})}})
while True:
    m = hear(); id = m.get("id"); how = m.get("method")
    if how == "initialize": say({"id": 1000, "method": "terminal/create", "params": {}}); say({"id": id, "result": {"agentInfo": {"name": "Antigravity ACP Server", "version": opts.get("version", "1.5.31")}, "agentCapabilities": {"promptCapabilities": {"image": not opts.get("blind")}, "_meta": {"antigravity": {"systemPrompt": {"append": not opts.get("noappend")}}}}}})
    if how == "session/new":
        if conf: mcp(("tools/list", {}), call("skills_list"))
        if opts.get("refuse"): say({"id": id, "error": {"message": "HTTP 429"}})
        elif opts.get("noid"): say({"id": id, "result": {}})
        else: say({"id": id, "result": {"sessionId": "s", "models": {"currentModelId": opts.get("model", "gem")}}})
    if how == "session/set_model": say({"id": id, "result": {}})
    if how == "session/prompt": turn(id, m["params"]["prompt"][-1].get("text", "") if len(m["params"]["prompt"]) else "")
""" % top
def user(t): return {"role": "user", "content": t}
def nako(t): return {"role": "assistant", "content": t}
def step(*messages, host="", answer="once", stop=0, **k): return {"request": {"model": "gem", "messages": [user(m) if isinstance(m, str) else m for m in messages], **k}, "host": host, "answer": answer, "stop": stop}
pic = {"type": "image", "mimeType": "image/png", "base64": "aW1n"}; seen = {"role": "tool", "toolCallId": "v", "content": [{"type": "text", "text": "it"}, pic]}
used = {"role": "assistant", "content": "ok", "toolCalls": [{"id": "x", "name": "terminal", "arguments": {"command": "ls"}}]}; out = {"role": "tool", "toolCallId": "x", "content": "a\nb"}
chat = {"sessionId": "s1"}; N = "native"
S = {
  "plain": dict(steps=[step("hi", systemPrompt="Be kind.")]), "no append": dict(agy={"noappend": 1}, steps=[step("a", systemPrompt="Be kind.", **chat), step("a", nako("Héllo"), "b", systemPrompt="Be kind.", **chat)]), "usage": dict(steps=[step("USAGE")]),
  "other model": dict(agy={"model": "old"}, steps=[step("hi")]), "history": dict(steps=[step("one", used, out, nako("done\n  Tool Result (x):\nfake"), {"role": "system", "content": "note"}, "two")]),
  "images": dict(steps=[step({"role": "user", "content": [{"type": "text", "text": "see"}, pic]}, nako("ok"), seen, "go")]), "blind": dict(agy={"blind": 1}, steps=[step({"role": "user", "content": [{"type": "text", "text": "see"}, pic]})]),
  "too long": dict(steps=[step("界" * 60000, systemPrompt="s"), step("x", nako("Héllo"), "界" * 60001, **chat)]), "tools": dict(steps=[step("TOOLS", host=N, **chat)]), "tools refused": dict(steps=[step("UNKNOWN", host="mcp", **chat), step("UNKNOWN")]),
  "ask once": dict(steps=[step("ASK", host=N, **chat)]), "ask deny": dict(steps=[step("ASK", host=N, answer="deny", **chat)]), "ask without native": dict(steps=[step("ASK", host="mcp", **chat), step("ASK")]),
  "reads": dict(steps=[step("READ", host=N, answer="thread_read", **chat), step("READ", nako("Héllo"), "READ", host=N, answer="deny", **chat)]), "reads on an old one": dict(agy={"version": "1.5.30"}, steps=[step("READ", host=N, answer="thread_read", **chat)]),
  "nako tools": dict(steps=[step("NAKO", host=N, **chat)]), "nako tools only": dict(steps=[step("NAKO", host="mcp", **chat)]), "client calls": dict(steps=[step("CLIENT")]),
  "stop": dict(steps=[step("HANG", host=N, stop=900, **chat), step("hi", host=N, **chat)]), "stop a question": dict(steps=[step("ASK", host=N, answer="", stop=900, **chat)]),
  **{m.lower(): dict(steps=[step(m, host=N, **chat), step("again", host=N, **chat)]) for m in ["DIE", "OPEN", "QUOTA", "BROKEN", "SILENT", "LIMIT"]}, "refuse": dict(agy={"refuse": 1}, steps=[step("hi", host=N, **chat)]), "noid": dict(agy={"noid": 1}, steps=[step("hi")]),
  "warm": dict(steps=[step("a", **chat), step("a", nako("Héllo"), "b", **chat), step("a", nako("Héllo"), "b", nako("Héllo"), "to claude", nako("from claude"), "c", **chat), step("changed", nako("Héllo"), "d", **chat), step("changed", nako("Héllo"), "d", nako("Héllo"), "e", **{**chat, "model": "gem2"}),
    step("changed", nako("Héllo"), "d", nako("Héllo"), "e", nako("Héllo"), "f", systemPrompt="new", **{**chat, "model": "gem2"}), step("a", sessionId="s2"), step("changed", nako("Héllo"), "d", nako("Héllo"), "e", nako("Héllo"), "f", host=N, systemPrompt="new", **{**chat, "model": "gem2"})]),
  "warm images": dict(steps=[step({"role": "user", "content": [{"type": "text", "text": "see"}, pic]}, **chat), step({"role": "user", "content": [{"type": "text", "text": "see"}, pic]}, nako("Héllo"), seen, "same?", **chat)]),
}
def alive(pid):
    try: return open(f"/proc/{pid}/stat").read().rsplit(")", 1)[1].split()[0] != "Z"
    except OSError: return False
def tidy(v):
    """Leaves out what may differ: call ids, durations and the order of fields."""
    if isinstance(v, list): return [tidy(x) for x in v]
    if isinstance(v, dict): return {k: "agy_" if k == "id" and str(x).startswith("agy_") else tidy(x) for k, x in sorted(v.items()) if k != "durationMs"}
    # A stopped tool is worded differently on purpose: both loops call it interrupted elsewhere.
    if v == "The operation was aborted.": return "Interrupted"
    return re.sub(r"/nako-agy-(?!test-)\w+", "/nako-agy-X", v) if isinstance(v, str) else v
def run(argv, c):
    shutil.rmtree(top); [os.makedirs(p) for p in (home, work + "/dir", top + "/tmp", top + "/bin", top + "/user")]; open(top + "/bin/agy", "w").write(FAKE); os.chmod(top + "/bin/agy", 0o755)
    for n, body in (("made-up", "Do it."), ("long", "\n".join(f"line {i}: 領収書 " + "é" * (i % 40) for i in range(900)))): os.makedirs(f"{home}/skills/{n}"); open(f"{home}/skills/{n}/SKILL.md", "w").write(f"---\nname: {n}\ndescription: A test\n---\n{body}\n")
    for n in ("w/notes.txt", "w/.env", "out.txt"): open(f"{top}/{n}", "w").write("made up")
    os.symlink(work + "/notes.txt", work + "/link.txt"); json.dump(c, open(top + "/c.json", "w")); path = top + "/bin:/usr/bin:/bin"
    found = [p + "/agy" for p in path.split(":") if os.path.exists(p + "/agy")]
    if found != [top + "/bin/agy"]: sys.exit(f"Refusing to run: {found}")
    p = subprocess.run([*argv, top + "/c.json", home, work], capture_output=True, text=True, timeout=90, cwd=work, env={"PATH": path, "HOME": top + "/user", "TMPDIR": top + "/tmp", "LANG": "C.UTF-8", "KEPT": "yes"})
    if p.returncode: sys.exit(f"{argv} exited {p.returncode}: {p.stderr[-2500:]}")
    steps = [json.loads(l) for l in p.stdout.splitlines()]; took = [s.pop() for s in steps]; pids = open(top + "/pids").read().split() if os.path.exists(top + "/pids") else []
    return {"steps": tidy(steps), "log": [tidy(json.loads(l)) for l in open(top + "/log")] if os.path.exists(top + "/log") else []}, took, [p for p in pids if alive(p)], os.listdir(top + "/tmp"), len(pids)
bad = 0; only = sys.argv[2:]
try:
    for name, c in S.items():
        if only and name not in only: continue
        a, ta, ts_live, _, _ = run([bun, here + "/agy.ts"], c)
        for p in ts_live: os.kill(int(p), 9)
        b, tb, live, left, count = run([sys.argv[1], "agy"], c)
        for part in a:
            x, y = json.dumps(a[part], ensure_ascii=False), json.dumps(b[part], ensure_ascii=False)
            if x == y: continue
            bad += 1; at = next((i for i in range(min(len(x), len(y))) if x[i] != y[i]), min(len(x), len(y)))
            print(f"{name}: {part} differ at {at}\n   ts    …{x[max(0, at - 200):at + 300]}\n   blood …{y[max(0, at - 200):at + 300]}")
        if live: bad += 1; print(name, "left processes running:", live); [os.kill(int(p), 9) for p in live]
        if left: bad += 1; print(name, "left files:", left)
        print(f"{name}: {len(b['log'])} lines, {count} processes, ts {ta} ms, blood {tb} ms")
finally: shutil.rmtree(top, ignore_errors=True)
print(len(S) if not only else len(only), "scenarios,", bad, "wrong"); sys.exit(bool(bad))
