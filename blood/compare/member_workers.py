"""Checks a Portal member's private workers on the built server: python3 member_workers.py <server binary>.
It makes its own empty home. The model, the ERP, the member and their logins are all made up."""
import os, sys; sys.path.insert(0, os.path.dirname(os.path.abspath(__file__))); import offline
import hashlib, http.server, json, os, shutil, socket, sqlite3, subprocess, sys, tempfile, threading, time, urllib.error, urllib.request
top = tempfile.mkdtemp(prefix="nako-mworkers-"); home = top + "/home"; os.makedirs(home); os.makedirs(top + "/w"); bad = 0; asked = []
def check(what, ok, got=""):
    global bad
    bad += not ok; print("ok   " if ok else "WRONG", what, "" if ok else json.dumps(got)[:1500])
def fn(name, /, **a): return {"call": name, "args": a}
def via(*calls): return fn("tool_call", calls=[{"name": n, "arguments": a} for n, a in calls])
# Chosen by the newest user text holding a marker; the round is how many tool results follow it.
SCRIPTS = {"zsend": [via(("spawn_thread", {"brief": "zcount boxes", "title": "Boxes"})), "Sent a worker."], "zcount": [fn("request_owner_help", offered=False, question="Can I?"), via(("session_search", {"query": "boxes"})), "Seven boxes."],
  "returned": ["You have seven boxes."], "zslow": [via(("spawn_thread", {"brief": "zlate boxes"})), "Sent a slow one."], "zlate": [(3, "Late boxes.")], "zbad": [via(("spawn_thread", {"brief": "/stop"}), ("spawn_thread", {"brief": "x", "to": "nope"})), "Both refused."],
  "zjob": [via(("spawn_thread", {"brief": "zrun it"})), "Sent a runner."], "zrun": [fn("terminal", command="sleep 2; echo crate; exit 3", background=True), "Started."], "crate": ["The crate is late."]}
class M(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_POST(self):
        b = json.loads(self.rfile.read(int(self.headers["content-length"])))
        if self.path.startswith("/erp/"): return self.erp(b)
        items = b["input"]; asked.append(b); step = "Unexpected"
        for i in range(len(items) - 1, -1, -1):
            t = json.dumps(items[i]) if items[i].get("role") == "user" else ""; hit = [k for k in SCRIPTS if k in t]
            if hit: k = "returned" if "returned" in hit else hit[0]; step = SCRIPTS[k][min(sum(m.get("type") == "function_call_output" for m in items[i:]), len(SCRIPTS[k]) - 1)]; break
        self.send_response(200); self.send_header("content-type", "text/event-stream"); self.send_header("connection", "close"); self.end_headers(); self.close_connection = True
        send = lambda kind, **e: (self.wfile.write(f"event: {kind}\ndata: {json.dumps({'type': kind, **e})}\n\n".encode()), self.wfile.flush())
        try:
            if isinstance(step, tuple): time.sleep(step[0]); step = step[1]
            if isinstance(step, str): send("response.output_text.delta", output_index=0, content_index=0, delta=step)
            else:
                it = {"type": "function_call", "id": "f", "call_id": f"c{time.time_ns()}", "name": step["call"], "arguments": ""}; a = json.dumps(step["args"])
                send("response.output_item.added", output_index=0, item=it); send("response.function_call_arguments.delta", output_index=0, delta=a); send("response.output_item.done", output_index=0, item={**it, "arguments": a})
            send("response.completed", response={"status": "completed", "output": [], "usage": {"input_tokens": 1, "output_tokens": 1}})
        except OSError: pass
    def erp(self, b):
        """A pretend ERP. It counts the changes it is sent and confirms each."""
        said = {"protocolVersion": "2025-06-18", "capabilities": {}, "serverInfo": {"name": "erp", "version": "1"}}; erp.append((self.path, self.headers["authorization"], b["method"], b.get("params")))
        if b["method"] == "tools/list": said = {"tools": [{"name": "write", "description": "Changes the ERP", "inputSchema": {"type": "object"}}]}
        if b["method"] == "tools/call": said = {"content": [{"type": "text", "text": json.dumps({"status": 201, "body": {"success": True, "data": {"id": "d1"}}})}]}
        raw = json.dumps({"jsonrpc": "2.0", "id": b.get("id"), "result": said}).encode() if "id" in b else b""
        self.send_response(200 if raw else 202); self.send_header("content-type", "application/json"); self.send_header("content-length", str(len(raw))); self.end_headers(); self.wfile.write(raw)
erp = []
model = http.server.ThreadingHTTPServer(("127.0.0.1", 0), M); threading.Thread(target=model.serve_forever, daemon=True).start()
with socket.socket() as s: s.bind(("127.0.0.1", 0)); port = s.getsockname()[1]
open(home + "/.env", "w").write("OPENAI_API_KEY=made-up\n")
env = {"HOME": top, "TMPDIR": top, "PATH": "/usr/bin:/bin", "NAKO_BLOOD_PORT": str(port), "NAKO_BLOOD_DB": home + "/nako.db", "NAKO_BLOOD_PORTAL_DB": top + "/portal.db", "NAKO_BLOOD_TOKEN": "made-up", "NAKO_BLOOD_BACKGROUND": "1", "NAKO_BLOOD_PROVIDER_PROXY": f"http://127.0.0.1:{model.server_port}"}
def start(log, wait="0"): return subprocess.Popen([sys.argv[1]], env={**env, "NAKO_DRAIN_TIMEOUT_S": wait}, cwd=top + "/w", stdout=subprocess.DEVNULL, stderr=open(top + log, "w"))
srv = start("/log")
def db(q, *a, path=home + "/nako.db"):
    d = sqlite3.connect(path, timeout=10); r = d.execute(q, a).fetchall(); d.commit(); d.close(); return r
def call(path, body=None):
    kind = "application/json"; raw = None if body is None else json.dumps(body).encode()
    if path.endswith("/messages"): kind = "multipart/form-data; boundary=zz"; raw = f'--zz\r\ncontent-disposition: form-data; name="text"\r\n\r\n{body["text"]}\r\n--zz--\r\n'.encode()
    r = urllib.request.Request(f"http://127.0.0.1:{port}/api{path}", raw, {"content-type": kind, "origin": f"http://127.0.0.1:{port}", "cookie": "portal=login-ann"})
    try:
        with urllib.request.urlopen(r, timeout=20) as a: return json.loads(a.read() or b"{}")
    except urllib.error.HTTPError as e: return {"http": e.code, "said": e.read().decode()[:300]}
def until(what, f, secs=20):
    end = time.time() + secs
    while time.time() < end:
        if v := f(): return v
        time.sleep(.05)
    check(what + " happened", False, [open(top + "/log").read()[-900:], [json.dumps(b["input"])[-300:] for b in asked[-3:]]])
def up():
    try: urllib.request.urlopen(f"http://127.0.0.1:{port}/build", timeout=2); return True
    except urllib.error.HTTPError: return True
    except OSError: return False
said = lambda id="ann1": [r[0] for r in db("select content from messages where session_id=? and role='assistant' and coalesce(tool_calls,'') in ('','[]') and content<>'' order by id", id)]
workers = lambda: db("select id, user_id, account_id, hidden, archived, title from sessions where chat_id like 'worker:%' order by started_at, rowid")
told = lambda id: json.dumps([r[0] for r in db("select content from messages where session_id=? and role='tool' order by id", id)])
try:
    until("the server", up)
    team = {"slack": {"team_preset": "tp", "default_profile": {"team": "TEAM", "permissions": "read"}}, "modules": {"slack": {"enabled": True, "settings": {"my_account": "UOWNER"}}, "erp": {"enabled": True, "settings": {"api_url": "https://erp-api.example.test", "session_cookie": "erp-session", "sync_enabled": False, "client_id": "ERP_ID", "client_secret": "ERP_SECRET"}}}, "model": {"provider": "openai", "default": "owner-model"}}
    for k, v in {"config:default": json.dumps(team), "portal:model_presets": json.dumps([{"id": "tp", "name": "Team", "pick": {"provider": "openai", "model": "team-model", "effort": "low"}}]), "portal:role:ann": "user"}.items(): db("insert or replace into kv values(?,?)", k, v)
    P = top + "/portal.db"; key = b"\1\1\1"
    db("insert into members(profile, name, role, status) values('ann','Ann','user','active')", path=P); db("insert into member_credentials(id, cose_key, sign_count, label, created_at, profile) values(?, x'00', 0, 'x', 1, 'ann')", key, path=P); db("insert into logins values(?, ?, 1, ?)", hashlib.sha256(b"login-ann").hexdigest(), key, time.time() + 9999, path=P)
    for i in (1, 2): db("insert into sessions(id, source, user_id, chat_id, started_at, last_activity_at, account_id, profile_name) values(?, 'portal', 'member', ?, 1, 1, 'ann', 'ann')", f"ann{i}", f"chat{i}")
    r = call("/sessions/ann1/messages", {"text": "zsend please"}); until("the findings' answer", lambda: "You have seven boxes." in said()); time.sleep(1); w = workers()
    check("a worker runs hidden as the member and its findings are answered once", said() == ["Sent a worker.", "You have seven boxes."] and len(w) == 1 and w[0][1:] == ("member", "ann", 1, 1, "Boxes"), [r, said(), w, told("ann1")])
    if w:
        check("the worker can't ask the owner, but its shared tools work", "Session mismatch" in told(w[0][0]) and "Chat unavailable" not in told(w[0][0]) and db("select count(*) from owner_requests") == [(0,)], told(w[0][0]))
        shown = json.dumps(call("/sessions")) + json.dumps(call("/sessions/ann1")); check("the member sees neither the worker nor the hidden messages", w[0][0] not in shown and "Private worker" not in shown and "You have seven boxes." in shown, shown); check("nor can they open or message it", all("http" in x for x in (call(f"/sessions/{w[0][0]}"), call(f"/sessions/{w[0][0]}/messages", {"text": "hi"}))))
        route = json.loads(db("select value from kv where key like 'worker-origin:%'")[0][0]); check("where it answers is saved as the TypeScript saves it", {k: route.get(k, "missing") for k in ("source", "chat", "user", "account", "generation", "external", "thread", "session")} == {"source": "portal", "chat": "chat1", "user": "member", "account": "ann", "generation": None, "external": None, "thread": None, "session": "ann1"} and route["message"] > 0 and route["profile"], route)
        n = len(workers()); SCRIPTS["zagain"] = [via(("spawn_thread", {"brief": "zcount again", "to": w[0][0]})), "Asked again."]; call("/sessions/ann2/messages", {"text": "zagain"}); until("the other chat's answer", lambda: said("ann2")); check("another chat of theirs can't use it", "Worker unavailable" in told("ann2"), told("ann2"))
        call("/sessions/ann1/messages", {"text": "zagain"}); until("the follow-up's answer", lambda: said().count("You have seven boxes.") == 2); check("the same chat can, without a new worker", len(workers()) == n, workers())
    call("/sessions/ann1/messages", {"text": "zbad"}); until("the refusals", lambda: "Both refused." in said()); check("a command or an unknown worker is refused", "Use a text brief" in told("ann1") and "Worker unavailable" in told("ann1"), told("ann1"))
    offline.put_secrets(home, {"OWNERS_KEY": "made-up-key"}); add = lambda **a: ("mcp_manage", {"action": "add", "name": "tool", **a}); web = "https://mcp.example.com/mcp"
    SCRIPTS["zmcp"] = [via(add(scope="shared", url=web), add(command="sh"), add(url="http://127.0.0.1:1/mcp"), add(url=web, headers={"x-key": "${secret:OWNERS_KEY}"}), ("mcp_manage", {"action": "list"}), add(url=web)), "All tried."]
    call("/sessions/ann2/messages", {"text": "zmcp"}); until("the server changes", lambda: "All tried." in said("ann2"), 60); t = told("ann2")
    check("a member can add only their own server, at a public address and without the owner's secrets", all(x in t for x in ("Only the owner can change shared", "Only the owner can add a server that runs", "Use a public https address", "No secret named OWNERS_KEY")) and [s["name"] for s in call("/me/mcp")["servers"]] == ["tool"] and "mcp_servers" not in db("select value from kv where key='config:default'")[0][0], t)
    k = len(said()); call("/sessions/ann1/messages", {"text": "zjob"}); until("the command's end", lambda: "The crate is late." in said()); time.sleep(.5); check("a command the worker left running is told to the member's chat", sorted(said()[k:]) == sorted(["Sent a runner.", "You have seven boxes.", "The crate is late."]) , said()[k:])
    k = len(said()); call("/sessions/ann1/messages", {"text": "zslow"}); until("the slow worker", lambda: any("zlate" in json.dumps(b["input"][-2:]) for b in asked)); time.sleep(.3); db("update kv set value='former' where key='portal:role:ann'"); time.sleep(5)
    check("a member who lost access hears nothing more", "Late boxes." not in json.dumps(db("select content from messages")) and said()[k:] == ["Sent a slow one."], said()[k:])
    # A pretend ERP login, then the same change from the member's turn, from its worker and from a new message.
    REV = "3b589d2d-d601-4d78-a48b-1a07af6750b6"; mine = home + "/member-providers/" + hashlib.sha256(b"ann").hexdigest() + "/initial"; os.makedirs(mine + "/work", mode=0o700, exist_ok=True)
    offline.put_secrets(mine + "/work", {"erp_" + REV.replace("-", ""): json.dumps({"label": "ann@example.test", "id": "u1", "access": "made-up-erp", "expires": None})})
    db("insert or replace into kv values('portal:work:ann:erp', ?)", REV); db("update kv set value='user' where key='portal:role:ann'")
    db("insert into sessions(id, source, user_id, chat_id, started_at, last_activity_at, account_id, profile_name) values('ann3', 'portal', 'member', 'chat3', 1, 1, 'ann', 'ann')")
    save = ("mcp__erp__write", {"method": "POST", "path": "/erp-datasets", "body": {"name": "Boxes"}}); sent = lambda: [e for e in erp if e[2] == "tools/call"]
    SCRIPTS["zerp"] = [via(save), via(("spawn_thread", {"brief": "zrepeat it"})), "Saved it."]; SCRIPTS["zrepeat"] = [via(save), "Tried again."]; SCRIPTS["zfresh"] = [via(save), "Saved once more."]; n = len(workers())
    call("/sessions/ann3/messages", {"text": "zerp"}); until("the ERP worker's findings", lambda: "You have seven boxes." in said("ann3")); own = workers()[n:]
    check("the member's own ERP change goes out as them", len(sent()) >= 1 and sent()[0][1] == "Bearer made-up-erp" and sent()[0][3]["name"] == "write", [erp, told("ann3")])
    check("the same change from their worker is recognized and not sent", len(sent()) == 1 and len(own) == 1 and "do not retry" in told(own[0][0]), [len(sent()), own and told(own[0][0])])
    call("/sessions/ann3/messages", {"text": "zfresh"}); until("the new message's save", lambda: "Saved once more." in said("ann3")); check("asked for again in a new message, it goes out", len(sent()) == 2, [len(sent()), told("ann3")])
    # Findings and an ended command wait for a busy chat, and the server restarts.
    db("insert into sessions(id, source, user_id, chat_id, started_at, last_activity_at, account_id, profile_name) values('ann4', 'portal', 'member', 'chat4', 1, 1, 'ann', 'ann')")
    SCRIPTS["zbusy"] = [fn("terminal", command="sleep 1; echo barrel; exit 3", background=True), via(("spawn_thread", {"brief": "zcount for later"})), (12, "Never said.")]
    waiting = lambda id="ann4": db("select content, display_kind from messages where session_id=? and role='user' and (content like '[Private worker % returned success.%' or content like '[Background process%') order by id", id)
    n = len(workers()); call("/sessions/ann4/messages", {"text": "zbusy please"}); until("the worker to finish", lambda: len(workers()) > n and "Seven boxes." in said(workers()[-1][0])); time.sleep(3); early = waiting()
    srv.terminate(); srv.wait(20); kept = [json.loads(v) for (v,) in db("select value from kv where key like 'resume_turn:%'")]; held = waiting(); asked.clear()
    srv = start("/log2"); until("the answer after the restart", lambda: said("ann4")); time.sleep(4)
    check("findings and a command's end that waited survive a restart, hidden, and one turn answers them with the turn that was cut off", early == [] and len(held) == 2 and {k for _, k in held} == {"handoff_hidden"} and [(k["userId"], k["chatId"], "continuation" in k) for k in kept] == [("member", "chat4", True)] and len(asked) == 1 and asked[0]["model"] == "team-model" and all(w in json.dumps(asked[0]["input"]) for w in ("zbusy please", "Seven boxes.", "barrel")) and len(said("ann4")) == 1 and waiting() == held and db("select count(*) from kv where key like 'resume_turn:%'") == [(0,)], [early, held, kept, len(asked), said("ann4"), open(top + "/log2").read()[-600:]])
    # The same with time to wait: the stop lets the running reply end first.
    srv.terminate(); srv.wait(20); srv = start("/log3", "30"); until("a server that waits", up)
    db("insert into sessions(id, source, user_id, chat_id, started_at, last_activity_at, account_id, profile_name) values('ann5', 'portal', 'member', 'chat5', 1, 1, 'ann', 'ann')")
    SCRIPTS["zpatient"] = [fn("terminal", command="sleep 1; echo barrel; exit 3", background=True), via(("spawn_thread", {"brief": "zcount for later"})), (12, "Said in the end.")]
    n = len(workers()); call("/sessions/ann5/messages", {"text": "zpatient please"}); until("the second worker to finish", lambda: len(workers()) > n and "Seven boxes." in said(workers()[-1][0])); time.sleep(3); early = said("ann5")
    srv.terminate(); code = srv.wait(40); first = said("ann5"); held = waiting("ann5"); asked.clear(); srv = start("/log4"); until("the answer to what waited", lambda: len(said("ann5")) > 1); time.sleep(4); got = said("ann5")
    check("with time to wait, the running reply is sent once and what waited is answered once after the restart", code == 0 and early == [] and first == ["Said in the end."] and len(held) == 2 and {k for _, k in held} == {"handoff_hidden"} and len(got) == 2 and got[0] == first[0] and len(asked) == 1 and asked[0]["model"] == "team-model" and all(w in json.dumps(asked[0]["input"]) for w in ("Seven boxes.", "barrel")) and waiting("ann5") == held and db("select count(*) from kv where key like 'resume_turn:%'") == [(0,)], [code, early, first, held, len(asked), got, open(top + "/log3").read()[-400:], open(top + "/log4").read()[-400:]])
finally:
    srv.terminate(); srv.wait(20); model.shutdown()
    if not bad: shutil.rmtree(top, ignore_errors=True)
print(bad, "wrong"); sys.exit(bad > 0)
