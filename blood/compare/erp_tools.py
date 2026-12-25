"""The ERP module's tools: the shared ones signed in as its application, and a member's own. python3 erp_tools.py <server binary>, after `bun install` in portal/server/.
The ERP, the model, the member, every login and every secret are made up."""
import os, sys; sys.path.insert(0, os.path.dirname(os.path.abspath(__file__))); import offline
import base64, hashlib, http.server, json, shutil, socket, sqlite3, subprocess, tempfile, threading, time, urllib.error, urllib.request
here = os.path.dirname(os.path.abspath(__file__)); top = tempfile.mkdtemp(prefix="nako-erptools-"); home = top + "/home"; bad = 0
for d in (home + "/mcp-tokens", home + "/modules/erp", home + "/cron", top + "/w"): os.makedirs(d)
def check(what, ok, got=""):
    global bad
    bad += not ok; print("ok   " if ok else "WRONG", what, "" if ok else json.dumps(got, default=str)[:1600], flush=True)
SCRIPTS = {}; asked = []; hits = []; signins = []; state = {"valid": "", "n": 0, "secret": "made-up-secret", "how": "", "member": "made-up-member"}; lock = threading.Lock()
def fresh():
    state["n"] += 1; body = base64.urlsafe_b64encode(json.dumps({"exp": time.time() + 3600, "n": state["n"]}).encode()).decode().rstrip("="); state["valid"] = f"h.{body}.made-up-app"; return state["valid"]
class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def give(self, status, v=None, **more):
        raw = b"" if v is None else v.encode() if isinstance(v, str) else json.dumps(v).encode(); self.send_response(status)
        for k, x in {"content-type": "application/json", "content-length": str(len(raw)), **more}.items(): self.send_header(k, x)
        self.end_headers(); self.wfile.write(raw)
    def do_GET(self): self.erp(None)
    def do_POST(self):
        b = json.loads(self.rfile.read(int(self.headers["content-length"] or 0)) or b"null")
        if not self.path.startswith("/openai"): return self.erp(b)
        items = b["input"]; asked.append(b); step = "Unexpected"
        for i in range(len(items) - 1, -1, -1):
            t = json.dumps(items[i]) if items[i].get("role") == "user" else ""; hit = [k for k in SCRIPTS if k in t]
            if hit: s = SCRIPTS[hit[0]]; step = s[min(sum(m.get("type") == "function_call_output" for m in items[i:]), len(s) - 1)]; break
        self.send_response(200); self.send_header("content-type", "text/event-stream"); self.send_header("connection", "close"); self.end_headers(); self.close_connection = True
        send = lambda kind, **e: (self.wfile.write(f"event: {kind}\ndata: {json.dumps({'type': kind, **e})}\n\n".encode()), self.wfile.flush())
        if callable(step): step = step()
        if isinstance(step, str): send("response.output_text.delta", output_index=0, content_index=0, delta=step)
        else:
            it = {"type": "function_call", "id": "f", "call_id": f"c{time.time_ns()}", "name": step[0], "arguments": ""}; a = json.dumps(step[1])
            send("response.output_item.added", output_index=0, item=it); send("response.function_call_arguments.delta", output_index=0, delta=a); send("response.output_item.done", output_index=0, item={**it, "arguments": a})
        send("response.completed", response={"status": "completed", "output": [], "usage": {"input_tokens": 1, "output_tokens": 1}})
    def erp(self, b):
        auth = self.headers["authorization"]; what = (b or {}).get("method", "") if isinstance(b, dict) else ""
        if self.path == "/erp/auth/token/application":
            signins.append((b, auth)); ok = b == {"clientId": "made-up-id", "clientSecret": state["secret"]}
            return self.give(200, {"data": {"token": fresh(), "sessionTtlSeconds": 1800}}) if ok else self.give(403, "private words")
        with lock: hits.append({"path": self.path, "auth": auth, "what": what, "name": ((b or {}).get("params") or {}).get("name") if what else None, "headers": {k.lower(): v for k, v in self.headers.items()}})
        if self.path.startswith("/erp/erp-context"): return self.give(200, {"data": [], "pageInfo": {"hasNextPage": False}})
        if self.path not in ("/erp/erp-gpt/mcp", "/other"): return self.give(404, "private words")
        if what == "tools/call" and state["how"]:
            how = state["how"]
            if how == "moved": return self.give(307, "", location=f"http://127.0.0.1:{port_model}/elsewhere")
            return self.give(int(how), "private words")
        mine = auth == "Bearer " + state["member"]
        if self.path != "/other" and not mine and auth != "Bearer " + state["valid"]: return self.give(401, "private words")
        if "id" not in b: return self.give(202)
        said = {"initialize": {"protocolVersion": "2025-06-18", "capabilities": {}, "serverInfo": {"name": "erp", "version": "1"}}, "tools/list": {"tools": [{"name": n, "description": f"Made up {n}", "inputSchema": {"type": "object"}} for n in ("lookup", "write", "delete")]},
                "tools/call": {"content": [{"type": "text", "text": json.dumps({"status": 201, "body": {"success": True, "data": {"id": "d1"}}})}]}}[what]
        self.give(200, {"jsonrpc": "2.0", "id": b["id"], "result": said})
fake = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H); fake.daemon_threads = True; port_model = fake.server_port; threading.Thread(target=fake.serve_forever, daemon=True).start()
with socket.socket() as s: s.bind(("127.0.0.1", 0)); port = s.getsockname()[1]
base = f"http://127.0.0.1:{port_model}"; ERP = "https://erp-api.example.test"; MCP = "/erp/erp-gpt/mcp"
open(home + "/.env", "w").write("OPENAI_API_KEY=made-up\n"); open(home + "/modules/erp/index.ts", "w").write("// the main Nako's own\n")
json.dump({"ERP_ID": "made-up-id", "ERP_SECRET": "made-up-secret", "ERP_ID2": "made-up-id"}, open(top + "/s.json", "w")); subprocess.run(["bun", here + "/secrets.ts", "make", top + "/s.json", home], check=True)
# An older connection with a login and a header of its own. Neither may go along with the application's token.
json.dump({"access_token": "made-up-old-login", "token_type": "Bearer"}, open(home + "/mcp-tokens/erp.json", "w")); json.dump({"issuer": ERP}, open(home + "/mcp-tokens/erp.meta.json", "w"))
SET = {"api_url": ERP, "session_cookie": "erp-session", "client_id": "ERP_ID", "client_secret": "ERP_SECRET", "sync_enabled": False, "interval_seconds": 15}
config = {"model": {"provider": "openai", "default": "owner-model"}, "slack": {"coworker_access": True, "team_preset": "tp", "default_profile": {"team": "TEAM", "permissions": "read"}},
  "mcp_servers": {"erp": {"url": base + "/old-place", "headers": {"Authorization": "Bearer made-up-old-header", "X-Old": "yes"}, "disabled_tools": ["delete"], "deferred": False}, "other": {"url": base + "/other", "deferred": False}},
  "modules": {"slack": {"enabled": True, "settings": {"my_account": "UOWNER"}}, "erp": {"enabled": True, "settings": SET}}}
def db(q, *a, path=home + "/nako.db"):
    d = sqlite3.connect(path, timeout=10); r = d.execute(q, a).fetchall(); d.commit(); d.close(); return r
def save_config(erp=None, **more):
    if erp is not None: config["modules"]["erp"] = erp
    config.update(more); db("insert or replace into kv values('config:default', ?)", json.dumps(config))
env = {"NAKO_DRAIN_TIMEOUT_S": "0", "HOME": top, "TMPDIR": top, "PATH": "/usr/bin:/bin", "NAKO_DOC_STORE": top + "/store", "NAKO_BLOOD_PORT": str(port), "NAKO_BLOOD_DB": home + "/nako.db", "NAKO_BLOOD_PORTAL_DB": top + "/portal.db", "NAKO_BLOOD_TOKEN": "made-up", "NAKO_BLOOD_BACKGROUND": "1", "NAKO_BLOOD_CRON": "1", "NAKO_BLOOD_PROVIDER_PROXY": base}
def start(): return subprocess.Popen([sys.argv[1]], env=env, cwd=top + "/w", stdout=subprocess.DEVNULL, stderr=open(top + "/log", "a"))
def call(path, body=None, member=False):
    kind = "application/json"; raw = None if body is None else json.dumps(body).encode()
    if isinstance(body, dict) and set(body) == {"text"}: kind = "multipart/form-data; boundary=zz"; raw = f'--zz\r\ncontent-disposition: form-data; name="text"\r\n\r\n{body["text"]}\r\n--zz--\r\n'.encode()
    who = {"origin": f"http://127.0.0.1:{port}", "cookie": "portal=login-ann"} if member else {"authorization": "Bearer made-up"}
    try:
        with urllib.request.urlopen(urllib.request.Request(f"http://127.0.0.1:{port}/api{path}", raw, {"content-type": kind, **who}), timeout=20) as a: return json.loads(a.read() or b"{}")
    except urllib.error.HTTPError as e: return {"http": e.code, "said": e.read().decode()[:300]}
def until(what, f, secs=20):
    end = time.time() + secs
    while time.time() < end:
        if v := f(): return v
        time.sleep(.05)
    check(what + " happened", False, [open(top + "/log").read()[-700:], hits[-3:], signins[-2:]])
def up():
    try: urllib.request.urlopen(f"http://127.0.0.1:{port}/build", timeout=2); return True
    except urllib.error.HTTPError: return True
    except OSError: return False
told = lambda id: [r[0] for r in db("select content from messages where session_id=? and role='tool' order by id", id)]
said = lambda id: [r[0] for r in db("select content from messages where session_id=? and role='assistant' and coalesce(tool_calls,'') in ('','[]') and content<>'' order by id", id)]
calls = lambda: [h for h in hits if h["what"] == "tools/call"]
count = 0
def owner(tool, **args):
    """One owner turn that calls a tool, with what it answered."""
    global count; count += 1; k = f"zturn{count}z"; SCRIPTS[k] = [("tool_call", {"calls": [{"name": tool, "arguments": args}]}), "Done."]
    s = call("/sessions", {"text": k})["session"]; until("the turn", lambda: said(s)); return " ".join(told(s))
def offered():
    """The connected servers' tools sent with an owner's turn."""
    global count; count += 1; k = f"zturn{count}z"; SCRIPTS[k] = ["Done."]; s = call("/sessions", {"text": k})["session"]; until("the turn", lambda: said(s))
    return sorted(t["name"] for t in next(b for b in reversed(asked) if k in json.dumps(b["input"]) and b.get("tools"))["tools"] if t.get("name", "").startswith("mcp__"))
srv = start()
try:
    until("the server", up); srv.terminate(); srv.wait(20); save_config(); open(top + "/log", "w").close(); hits.clear(); srv = start(); until("the server again", up)
    ERP_ON, OTHER = ["mcp__erp__lookup", "mcp__erp__write"], ["mcp__other__delete", "mcp__other__lookup", "mcp__other__write"]
    # The shared tools, as the application.
    until("the shared tools", lambda: offered() == sorted(ERP_ON + OTHER)); check("the shared tools connect with the application's id and secret, without the tool that was turned off", len(signins) == 1 and signins[0] == ({"clientId": "made-up-id", "clientSecret": "made-up-secret"}, None), signins)
    got = owner("mcp__erp__lookup"); check("a shared tool runs", "201" in got and len(calls()) == 1 and len(signins) == 1, [got, calls(), signins])
    mine = [h for h in hits if h["path"] != "/other"]; check("only the application's token goes out, only to the ERP, with nothing of the older connection", mine and all(h["path"] == MCP and h["auth"] == "Bearer " + state["valid"] and "x-old" not in h["headers"] and "cookie" not in h["headers"] for h in mine), mine)
    check("the token file is private and sealed", os.stat(home + "/erp-application.token").st_mode & 0o777 == 0o600 and state["valid"] not in open(home + "/erp-application.token").read())
    for tool in ("lookup", "write"):
        old, state["valid"] = state["valid"], "ended"; hits.clear(); n = len(signins); got = owner("mcp__erp__" + tool, method="POST", path="/vendors", body={"a": 1})
        check(f"a shared {tool} refused with 401 is sent once more with a new token", "201" in got and len(signins) == n + 1 and [h["auth"] for h in calls()] == ["Bearer " + old, "Bearer " + state["valid"]], [got, calls(), signins[n:]])
    state["how"] = "401"; hits.clear(); n = len(signins); got = owner("mcp__erp__write"); check("refused again, it stops there and shows no words of the ERP's", "error" in got and "private words" not in got and len(calls()) == 2 and len(signins) == n + 1, [got, len(calls()), len(signins) - n])
    for how in ("403", "500"): state["how"] = how; hits.clear(); n = len(signins); got = owner("mcp__erp__write"); check(f"a {how} is never repeated, and its words stay private", how in got and "private words" not in got and len(calls()) == 1 and len(signins) == n, [got, calls()])
    state["how"] = "moved"; hits.clear(); got = owner("mcp__erp__lookup"); check("a redirect isn't followed", "error" in got and all(h["path"] == MCP for h in hits), [got, hits]); state["how"] = ""
    check("shared calls leave no hold or receipt", db("select count(*) from kv where key like 'erp:%'") == [(0,)])
    # The credentials change, in the vault and by name.
    state["secret"] = "made-up-second"; call("/secrets/ERP_SECRET", {"value": "made-up-second"}); n = len(signins); got = owner("mcp__erp__lookup"); check("a changed secret signs in again at the next call", "201" in got and len(signins) == n + 1 and signins[-1][0]["clientSecret"] == "made-up-second", [got, signins[n:]])
    r = call("/modules/erp", {"settings": {**SET, "client_id": "ERP_ID2"}}); hits.clear(); until("the new connection", lambda: owner("mcp__erp__lookup").count("201")); check("another secret's name is saved in Settings and used", isinstance(r, list), r)
    # Settings.
    r = call("/mcp"); check("Settings lists only servers no module looks after", [s["name"] for s in r["servers"]] == ["other"], r)
    tries = [call("/mcp/servers", {"name": "erp", "url": base + "/x"}), call("/mcp/servers/erp/enabled", {"enabled": False}), call("/mcp/servers/erp/tools", {"tools": ["lookup"], "on": []}), call("/mcp/servers/erp/signin", {}), call("/mcp/servers/erp/remove", {})]
    kept = json.loads(db("select value from kv where key='config:default'")[0][0]); check("and changes none of the module's own", all("Manage this server in Modules" in t.get("said", "") for t in tries) and kept["mcp_servers"] == config["mcp_servers"], [tries, kept["mcp_servers"]])
    rows = call("/modules"); one = [m for m in rows if "erp" in m["name"].lower()]; check("Modules shows one working ERP row beside the owner's folder", len(one) == 1 and one[0]["enabled"] and one[0]["error"] is None and not one[0].get("custom") and len(one[0]["fields"]) == 9 and os.listdir(home + "/modules/erp") == ["index.ts"], one)
    for what, off in (("tools are", {"settings": {**SET, "mcp_enabled": False}}), ("module is", {"enabled": False})):
        r = call("/modules/erp", off); until("the tools to go", lambda: offered() == OTHER); hits.clear(); got = owner("mcp__erp__lookup"); check(f"while the {what} off there is no shared ERP tool, and the older connection isn't used", "Unknown tool" in got and not [h for h in hits if h["path"] != "/other"], [got, hits, r])
        r = call("/modules/erp", {"enabled": True, "settings": SET}); until("the tools to return", lambda: offered() == sorted(ERP_ON + OTHER))
    # A job names the server, which has no entry of its own any more. Its tools are then found by searching, as for any server that doesn't say otherwise.
    config = json.loads(db("select value from kv where key='config:default'")[0][0]); del config["mcp_servers"]["erp"]; save_config(); until("the server without an entry", lambda: offered() == OTHER and "201" in owner("mcp__erp__lookup"))
    SCRIPTS["zjobz"] = [("tool_call", {"calls": [{"name": "mcp__erp__lookup", "arguments": {}}]}), "Done."]; hits.clear()
    json.dump({"jobs": [{"id": "j", "name": "j", "prompt": "zjobz", "deliver": "local", "enabled": True, "enabled_toolsets": ["erp"], "schedule": {"kind": "interval", "minutes": 600}, "next_run_at": "2020-01-01T00:00:00Z"}]}, open(home + "/cron/jobs.json", "w"))
    until("the job", lambda: json.load(open(home + "/cron/jobs.json"))["jobs"][0].get("last_run_at"), 45); ran = [b for b in asked if "zjobz" in json.dumps(b["input"])]; got = [t["name"] for t in ran[0]["tools"] if t.get("name", "").startswith("mcp__")] if ran else ["no turn"]
    check("a scheduled job can name the ERP's server, use it, and gets no other server's tools", got == [] and len(calls()) == 1 and calls()[0]["path"] == MCP, [got, calls()])

    # A member's own login.
    P = top + "/portal.db"; key = b"\1\1\1"; REV = "3b589d2d-d601-4d78-a48b-1a07af6750b6"; own = home + "/member-providers/" + hashlib.sha256(b"ann").hexdigest() + "/initial/work"; os.makedirs(own, mode=0o700)
    db("insert into members(profile, name, role, status) values('ann','Ann','user','active')", path=P); db("insert into member_credentials(id, cose_key, sign_count, label, created_at, profile) values(?, x'00', 0, 'x', 1, 'ann')", key, path=P); db("insert into logins values(?, ?, 1, ?)", hashlib.sha256(b"login-ann").hexdigest(), key, time.time() + 9999, path=P)
    def lend(token):
        state["member"] = token; shutil.rmtree(own); os.makedirs(own, mode=0o700); json.dump({"erp_" + REV.replace("-", ""): json.dumps({"label": "ann@example.test", "id": "u1", "access": token, "expires": None})}, open(top + "/login.json", "w")); subprocess.run(["bun", here + "/secrets.ts", "make", top + "/login.json", own], check=True)
    lend("made-up-member"); 
    for k, v in {"portal:model_presets": json.dumps([{"id": "tp", "name": "Team", "pick": {"provider": "openai", "model": "team-model", "effort": "low"}}]), "portal:role:ann": "user", "portal:work:ann:erp": REV}.items(): db("insert or replace into kv values(?,?)", k, v)
    chats = 0
    def member(steps):
        global chats, count; chats += 1; count += 1; id = f"ann{chats}"; k = f"zturn{count}z"; SCRIPTS[k] = steps + ["Done."]; db("insert into sessions(id, source, user_id, chat_id, started_at, last_activity_at, account_id, profile_name) values(?, 'portal', 'member', ?, 1, 1, 'ann', 'ann')", id, "chat-" + id)
        r = call(f"/sessions/{id}/messages", {"text": k}, True); until("the member's turn", lambda: said(id)); return " ".join(told(id))
    save = lambda name: ("tool_call", {"calls": [{"name": "mcp__erp__write", "arguments": {"method": "POST", "path": "/vendors", "body": {"name": name}}}]}); find = ("tool_search", {"queries": ["erp write"], "limit": 20})
    hits.clear(); got = member([find, save("one")]); check("a member finds and uses the ERP's tools with their own login", "mcp__erp__write" in got and "201" in got and len(calls()) == 1 and {h["auth"] for h in hits} == {"Bearer made-up-member"}, [got, hits])
    state["how"] = "401"; hits.clear(); n = len(signins); got = member([save("two")]); state["how"] = ""; check("a member's write refused with 401 is sent once, never repeated or tried as the application", "Reconnect the ERP" in got and "private words" not in got and len(calls()) == 1 and calls()[0]["auth"] == "Bearer made-up-member" and len(signins) == n, [got, calls()])
    hits.clear(); got = member([save("two")]); check("the refused login is gone, and nothing is sent in its place", "Reconnect the ERP" in got and not hits, [got, hits]); lend("made-up-member-2")
    hits.clear(); got = member([save("two")]); check("the refused write holds nobody back once they reconnect", "201" in got and len(calls()) == 1 and calls()[0]["auth"] == "Bearer made-up-member-2", [got, calls()])
    state["how"] = "500"; member([save("three")]); state["how"] = ""; hits.clear(); got = member([save("three")]); check("an unclear outcome stays on hold", "do not retry" in got and not calls(), [got, calls()])
    good = config["modules"]["erp"]
    for what, erp in (("module is off", {**good, "enabled": False}), ("module was never set up", None), ("tools are off", {"enabled": True, "settings": {**SET, "mcp_enabled": False}})):
        if erp is None: config["modules"].pop("erp"); save_config()
        else: save_config(erp)
        hits.clear(); got = member([find, save("four"), ("tool_call", {"calls": [{"name": "mcp__erp__read", "arguments": {"path": "/vendors"}}]})]); check(f"while the {what}, a member finds no ERP tool and a call sends nothing", '"name":"mcp__erp__' not in got.replace(" ", "") and "201" not in got and not [h for h in hits if h["what"] == "tools/call" or "member" in (h["auth"] or "")], [got, hits])
    # Turned off after the turn began: the tool is known to the turn, and each call is checked again.
    save_config(good); hits.clear()
    def cut(): save_config({**good, "enabled": False}); return save("five")
    got = member([("tool_call", {"calls": [{"name": "mcp__erp__read", "arguments": {"path": "/vendors"}}]}), cut]); check("turned off in the middle of a turn, the next call sends nothing", len([h for h in calls() if h["name"] == "read"]) == 1 and not [h for h in calls() if h["name"] == "write"], [got, calls()])
    save_config({"enabled": True, "settings": {**SET, "client_id": "NOT_THERE"}}); hits.clear(); got = member([save("six")]); check("wrong shared settings don't cut a member's own login off", "201" in got and len(calls()) == 1, [got, calls()])

    # Without the application's secrets, documents are read only at the address the saved login belongs to.
    config["mcp_servers"] = {}; alone = {"session_cookie": "erp-session", "sync_enabled": True, "mcp_enabled": False, "interval_seconds": 15}
    hits.clear(); save_config({"enabled": True, "settings": {**alone, "api_url": "https://elsewhere.example"}}); time.sleep(24); r = next(m for m in call("/modules") if m["name"] == "erp"); check("the sync sends the saved login nowhere when the address isn't its own, and Settings says why", not hits and "Select a client ID" in (r["error"] or ""), [hits, r["error"]])
    r = call("/modules/erp", {"settings": {**alone, "api_url": "https://elsewhere.example"}}); check("such settings can't be saved", r.get("http") == 400, r)
    save_config({"enabled": True, "settings": {**alone, "api_url": ERP}}); until("the sync at the right address", lambda: [h for h in hits if h["path"].startswith("/erp/erp-context")], 35); check("at its own address it reads with the saved login", hits and all(h["headers"].get("cookie") == "erp-session=made-up-old-login" and not h["auth"] for h in hits), hits)
    log = open(top + "/log").read() + json.dumps(db("select content from messages")); check("no token or secret is in a log or a chat", not any(w in log for w in ("made-up-app", "made-up-secret", "made-up-second", "made-up-member", "made-up-old")), log[-300:])
finally:
    srv.terminate(); srv.wait(20); fake.shutdown()
    if not bad: shutil.rmtree(top, ignore_errors=True)
print(bad, "wrong"); sys.exit(bad > 0)
