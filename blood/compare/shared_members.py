"""Checks that a signed-in member gets the same answers with NAKO_SHARED_HOME on as off, and never acts as the owner: python3 shared_members.py <server binary>.
Every person, login and message is made up."""
import os, sys; sys.path.insert(0, os.path.dirname(os.path.abspath(__file__))); import offline
import hashlib, http.server, json, os, socket, sqlite3, subprocess, sys, tempfile, threading, time, urllib.error, urllib.request
bad = 0
def check(what, ok, got=""):
    global bad
    bad += not ok; print("ok   " if ok else "WRONG", what, "" if ok else json.dumps(got)[:900])
CHATS = {"owner-chat": ("default", None), "ann-chat": ("ann", "member"), "bob-chat": ("bob", "member")}
def run(shared):
    top = tempfile.mkdtemp(prefix="nako-shared-members-"); home = top + "/home"; os.makedirs(home)
    with socket.socket() as s: s.bind(("127.0.0.1", 0)); port = s.getsockname()[1]
    env = {"PATH": "/usr/bin:/bin", "HOME": top, "NAKO_BLOOD_PORT": str(port), "NAKO_BLOOD_DB": home + "/state.db", "NAKO_BLOOD_PORTAL_DB": top + "/portal.db", "NAKO_BLOOD_TOKEN": "made-up", "NAKO_BLOOD_MODEL_URL": "http://127.0.0.1:1/v1", "NAKO_BLOOD_MODEL": "fake", **({"NAKO_SHARED_HOME": "1"} if shared else {})}
    srv = subprocess.Popen([sys.argv[1]], env=env, cwd=top, stderr=open(top + "/log", "w"))
    def call(path, body, who="ann"):
        head = {"content-type": "application/json", "origin": f"http://127.0.0.1:{port}", **({"authorization": "Bearer made-up"} if who == "owner" else {"cookie": f"portal=login-{who}"} if who else {})}
        r = urllib.request.Request(f"http://127.0.0.1:{port}/api{path}", None if body is None else json.dumps(body).encode(), head)
        try:
            with urllib.request.urlopen(r, timeout=40) as a: return a.status, a.read().decode()
        except urllib.error.HTTPError as e: return e.code, e.read().decode()
    def db(path=home + "/state.db"): d = sqlite3.connect(path, timeout=10, isolation_level=None); return d
    try:
        for _ in range(200):
            try:
                if call("/me", None, "owner")[0] == 200: break
            except OSError: pass
            time.sleep(.05)
        p = db(top + "/portal.db")
        for i, who in enumerate(("ann", "bob")):
            p.execute("insert into members(profile, name, role, status) values(?, ?, 'user', 'active')", (who, who)); key = bytes([i + 1] * 3)
            p.execute("insert into member_credentials(id, cose_key, sign_count, label, created_at, profile) values(?, x'00', 0, 'x', 1, ?)", (key, who))
            p.execute("insert into logins values(?, ?, 1, ?)", (hashlib.sha256(f"login-{who}".encode()).hexdigest(), key, time.time() + 99999))
        d = db()
        for who in ("ann", "bob"): d.execute("insert into kv values(?, 'user')", (f"portal:role:{who}",))
        def make(id):
            account, user = CHATS[id]; d.execute("delete from messages where session_id=?", (id,)); d.execute("delete from sessions where id=?", (id,))
            d.execute("insert into sessions(id, source, user_id, chat_id, started_at, last_activity_at, account_id, profile_name) values(?, 'portal', ?, ?, 1, 1, ?, ?)", (id, user, "chat-" + id, account, account))
            d.execute("insert into messages(session_id, role, content, timestamp) values(?, 'user', 'made up', 1)", (id,))
        def left(id): return d.execute("select count(*) from messages where session_id=?", (id,)).fetchone()[0]
        out = {}
        for id in CHATS:
            for name, path, body in (("send", "messages", {"text": "hi"}), ("empty send", "messages", {"text": " "}), ("stop", "stop", {}), ("command", "command", {"text": "/stop"}), ("send-now", "send-now", {"id": "x", "timestamp": 1}), ("delete", "delete", {}), ("bad body", "send-now", []), ("bad id", "../stop", {})):
                make(id); status, said = call(f"/sessions/{id}/{path}", body); out[f"{name} on {id}"] = [status, said, left(id)]
        out["create"] = call("/sessions", {"text": "hi"}); out["answer"] = call("/requests/x", {"result": {"choice": "once"}}); out["signed out"] = call("/sessions/ann-chat/stop", {}, None)
        make("ann-chat"); d.execute("update kv set value='admin' where key='portal:role:ann'"); out["role changed"] = call("/sessions/ann-chat/delete", {}); d.execute("update kv set value='user' where key='portal:role:ann'")
        files = lambda who="ann": json.loads(call("/me", None, who)[1])["attachments"]
        team = {"coworker_access": True, "team_preset": "tp", "default_profile": {"team": "TEAM", "permissions": "read"}}; may = [files()]
        for on in (True, False):
            d.execute("insert or replace into kv values('config:default', ?)", (json.dumps({"slack": {**team, "coworker_access": on}}),)); may += [files(), files("owner")]
        d.execute("delete from kv where key='config:default'"); out["files"] = may
        held = {}
        if shared:
            # Another server works in the member's chat, then goes away without letting go.
            make("ann-chat"); key = 'turn-claim:["ann","portal","chat-ann-chat"]'; d.execute("insert into kv values(?, ?)", (key, json.dumps({"server": "other", "token": "t", "expires": int(time.time() * 1000) + 3000})))
            done = []; t = threading.Thread(target=lambda: done.append(call("/sessions/ann-chat/delete", {}))); began = time.time(); t.start(); time.sleep(1.2); held["during"] = left("ann-chat"); t.join(30); held["after"] = [done, left("ann-chat"), round(time.time() - began, 1), d.execute("select count(*) from kv where key=?", (key,)).fetchone()[0]]
            # One that answers: it hears a stop from the member, in the member's name, and ends its turn.
            heard = []
            class Other(http.server.BaseHTTPRequestHandler):
                def log_message(self, *a): pass
                def do_POST(self):
                    asked = json.loads(self.rfile.read(int(self.headers["content-length"])))
                    # Servers also ask each other what runs and what is open, at any moment. Those change nothing.
                    if asked["method"] in ("turns", "asks"): self.send_response(200); self.send_header("content-length", "2"); self.end_headers(); self.wfile.write(b"[]"); return
                    heard.append([self.headers["authorization"], asked]); c = db(); c.execute("delete from kv where key=?", (key,)); c.close()
                    said = json.dumps({"delivery": "stopped", "id": "", "timestamp": 1}).encode(); self.send_response(200); self.send_header("content-length", str(len(said))); self.end_headers(); self.wfile.write(said)
            other = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Other); threading.Thread(target=other.serve_forever, daemon=True).start()
            json.dump({"server": "other", "pid": os.getpid(), "port": other.server_port, "token": "peer", "claims": 1}, open(home + "/servers/other.json", "w"))
            for name in ("stop", "delete"):
                make("ann-chat"); d.execute("insert into kv values(?, ?)", (key, json.dumps({"server": "other", "token": "t", "expires": int(time.time() * 1000) + 60000})))
                heard.clear(); got = call(f"/sessions/ann-chat/{name}", {}); held[name] = [got[0], left("ann-chat"), list(heard)]
                make("ann-chat"); d.execute("insert or replace into kv values(?, ?)", (key, json.dumps({"server": "other", "token": "t", "expires": int(time.time() * 1000) + 60000}))); heard.clear(); held["bob " + name] = [call(f"/sessions/ann-chat/{name}", {}, "bob")[0], left("ann-chat"), list(heard)]; d.execute("delete from kv where key=?", (key,))
        return out, held
    finally: srv.terminate(); srv.wait(20)
off, _ = run(False); on, held = run(True)
for name in off: check(f"{name}: the same with the setting on", [*off[name]] == [*on[name]], {"off": off[name], "on": on[name]})
for id in ("owner-chat", "bob-chat"):
    for name in ("send", "stop", "delete"): check(f"a member can't {name} on {id}", on[f"{name} on {id}"][0] == 404 and on[f"{name} on {id}"][2] == 1, on[f"{name} on {id}"])
check("only a member of the team workspace is offered files", on["files"] == [False, True, False, False, False], on["files"])
check("a member's own chat", [on[f"{n} on ann-chat"][0] for n in ("send", "stop", "delete")] == [400, 200, 200] and on["delete on ann-chat"][2] == 0, on)
check("a member's delete waits for the server working in the chat", held["during"] == 1 and held["after"][0][0][0] == 200 and held["after"][1] == 0 and held["after"][2] >= 2 and held["after"][3] == 0, held)
def as_ann(h): return len(h) == 1 and h[0][0] == "Bearer peer" and h[0][1]["method"] == "join" and h[0][1]["args"][0] == "ann-chat" and {k: h[0][1]["args"][1].get(k) for k in ("text", "accountId", "userId", "sender", "chatId")} == {"text": "/stop", "accountId": "ann", "userId": "member", "sender": None, "chatId": "chat-ann-chat"}
check("a member's stop reaches the server working in the chat, as that member", held["stop"][:2] == [200, 1] and as_ann(held["stop"][2]), held["stop"])
check("a member's delete stops that server's turn first", held["delete"][:2] == [200, 0] and as_ann(held["delete"][2]), held["delete"])
check("another member reaches neither", held["bob stop"] == [404, 1, []] and held["bob delete"] == [404, 1, []], held)
print(bad, "wrong"); sys.exit(bad > 0)
