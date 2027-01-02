"""Runs the built server with a scripted model and made-up data, through its HTTP and /ws API: python3 server.py <server binary> [off] [long commands].
With "off" it runs without background work and ends before the parts that need it."""
import os, sys; sys.path.insert(0, os.path.dirname(os.path.abspath(__file__))); import offline
import base64, hashlib, http.server, json, os, shutil, signal, socket, sqlite3, struct, subprocess, sys, tempfile, threading, time, urllib.error, urllib.request
top = tempfile.mkdtemp(prefix="nako-server-"); home = top + "/home"
os.makedirs(home); os.makedirs(top + "/w"); KEY = "fake_live_0123456789"; bad = 0; seen = []; calls = []
offline.put_secrets(home, {"FAKE_KEY": KEY})
def tool(id, **args): return {"tool_calls": [{"index": 0, "id": id, "type": "function", "function": {"name": "terminal", "arguments": json.dumps(args)}}]}
# Chosen by the first word of the newest user message; the round is how many tool results follow it.
SCRIPTS = {
  "tools": [[{"content": "Looking."}, tool("a", command=f"echo {KEY}; env | grep -c NAKO_BLOOD_; pwd")], [{"content": "All "}, {"content": "done"}]],
  "slow": [[tool("b", command="sleep 1.5; echo ok")], [{"content": "never"}]], "also": [[{"content": "Heard you"}]],
  "stop": [[{"content": "Half"}, 8, {"content": " more"}]], "stoptool": [[tool("c", command=f"sleep 30; touch {top}/late")], []],
  "job": [[tool("d", command=f"sleep 1; echo {KEY}; exit 3", background=True)], [{"content": "Started it"}]], "twojobs": [[tool("g", command=f"cd /tmp && echo {KEY}; sleep 30", background=True), {"tool_calls": [{"index": 1, "id": "h", "type": "function", "function": {"name": "terminal", "arguments": json.dumps({"command": "seq 1 300; exit 4", "background": True, "notify": False})}}]}], [], [{"content": "Started both"}]], "[Background": [[{"content": "It ended"}]],
  "file": [[{"content": "Saw it"}]], "look": [[{"tool_calls": [{"index": 0, "id": "v", "type": "function", "function": {"name": "vision_analyze", "arguments": json.dumps({"image_url": top + "/w/shot.png"})}}]}], [{"content": "Looked"}]], "empty": [[]], "[Your": [[]], "hold": [[tool("e", command="sleep 6; echo held")], [{"content": "held"}]], "quick": [[{"content": "Quick"}]], "[The": [[{"content": "Followed"}]],
  "manage": [[{"tool_calls": [{"index": 0, "id": "m", "type": "function", "function": {"name": "tool_call", "arguments": json.dumps({"calls": [{"name": "skill_manage", "arguments": {"operations": [{"action": "create", "name": "kept", "content": "x"}]}}]})}}]}], [{"content": "ok"}]],
  "[This": [[{"content": "NOTE: parser next"}]], "[Handed": [[{"content": "Picked up"}]], "[user]": [[{"content": "Summed up"}]], "nearly": [[{"content": "Sure"}, {"usage": {"prompt_tokens": 158_000, "completion_tokens": 1}}]], "halfway": [[{"content": "Sure"}, {"usage": {"prompt_tokens": 500_000, "completion_tokens": 1}}]],
  "move": [[{"tool_calls": [{"index": 0, "id": "n", "type": "function", "function": {"name": "thread_handoff", "arguments": json.dumps({"goal": "the tests"})}}]}]],
  "finish": [[tool("fin", command=f"echo began >> {top}/fin; sleep 3; echo ended >> {top}/fin")], [{"content": "Finished it"}]], "stuck": [[tool("stk", command=f"echo began >> {top}/stk; sleep 60; echo ended >> {top}/stk")], [{"content": "Unstuck"}]],
  "leave": [[tool("f", command=f"echo began >> {top}/began; sleep 30; touch {top}/late")], [{"content": "Left it"}]],
}
class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["content-length"])))
        if "You name chats" in json.dumps(body): return self.name_chat(body)
        seen.append(body); calls.append((self.path, self.headers["authorization"]))
        if self.path.endswith("/responses"): return self.openai_reply(json.dumps(body["input"]), body["model"])
        if self.path.endswith("/messages"): return self.anthropic_reply()
        ms = body["messages"]
        at = max(i for i, m in enumerate(ms) if m["role"] == "user"); c = ms[at]["content"]; c = c if isinstance(c, str) else c[0]["text"]
        deltas = SCRIPTS[c.split()[0]][sum(m["role"] == "tool" for m in ms[at:])]
        self.send_response(200); self.send_header("content-type", "text/event-stream"); self.send_header("connection", "close"); self.end_headers()
        try:
            for d in deltas:
                if isinstance(d, (int, float)): time.sleep(d); continue
                if "usage" in d: self.wfile.write(f"data: {json.dumps({'choices': [], **d})}\n\n".encode()); self.wfile.flush(); continue
                self.wfile.write(f"data: {json.dumps({'choices': [{'index': 0, 'delta': d}]})}\n\n".encode()); self.wfile.flush()
            why = "tool_calls" if any(isinstance(d, dict) and "tool_calls" in d for d in deltas) else "stop"
            self.wfile.write(f"data: {json.dumps({'choices': [{'index': 0, 'delta': {}, 'finish_reason': why}]})}\n\ndata: [DONE]\n\n".encode())
        except (BrokenPipeError, ConnectionResetError): pass
        self.close_connection = True
    def name_chat(self, body):
        """Names a chat by the first key of NAMES in it, after its wait. Any other chat gets NONE."""
        asked = json.dumps(body, ensure_ascii=False); named.append(body); wait, name = next((v for k, v in NAMES.items() if k in asked), (0, "NONE")); time.sleep(wait)
        self.send_response(200); self.send_header("content-type", "text/event-stream"); self.send_header("connection", "close"); self.end_headers(); self.close_connection = True
        try:
            if self.path.endswith("/responses"):
                for kind, e in (("response.output_text.delta", {"output_index": 0, "content_index": 0, "delta": name}), ("response.completed", {"response": {"status": "completed", "output": [], "usage": {"input_tokens": 1, "output_tokens": 1}}})): self.wfile.write(f"event: {kind}\ndata: {json.dumps({'type': kind, **e})}\n\n".encode())
            else: self.wfile.write(f"data: {json.dumps({'choices': [{'index': 0, 'delta': {'content': name}}]})}\n\ndata: {json.dumps({'choices': [{'index': 0, 'delta': {}, 'finish_reason': 'stop'}]})}\n\ndata: [DONE]\n\n".encode())
        except (BrokenPipeError, ConnectionResetError): pass
    def anthropic_reply(self):
        """Anthropic's own format, the only one that takes a picture from any tool."""
        self.send_response(200); self.send_header("content-type", "text/event-stream"); self.send_header("connection", "close"); self.end_headers(); self.close_connection = True
        for e in ({"type": "message_start", "message": {"usage": {"input_tokens": 1}}}, {"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}}, {"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": "Looked back"}},
                  {"type": "content_block_stop", "index": 0}, {"type": "message_delta", "delta": {"stop_reason": "end_turn"}, "usage": {"output_tokens": 1}}, {"type": "message_stop"}): self.wfile.write(f"event: {e['type']}\ndata: {json.dumps(e)}\n\n".encode())
    def openai_reply(self, asked, by):
        """OpenAI's own format, which only the member replies use."""
        self.send_response(200); self.send_header("content-type", "text/event-stream"); self.send_header("connection", "close"); self.end_headers()
        send = lambda kind, **e: (self.wfile.write(f"event: {kind}\ndata: {json.dumps({'type': kind, **e})}\n\n".encode()), self.wfile.flush())
        try:
            for d in [2, f"Counted by {by}"] if "count the crates" in asked else REPLY if "print approved" in asked else ["Unexpected"]:
                if isinstance(d, (int, float)): time.sleep(d)
                else: send("response.output_text.delta", output_index=0, content_index=0, delta=d)
            send("response.completed", response={"status": "completed", "output": [], "usage": {"input_tokens": 1, "output_tokens": 1}})
        except (BrokenPipeError, ConnectionResetError): pass
        self.close_connection = True
REPLY = ["Your poster ", "is ready."]
named = []; NAMES = {"[Nako's reply]\\nQuick": (0, "Broken shipping label"), "csv parser": (0, ' "CSV  parser fix". '), "late name": (2, "Late parser fix"), "my own name": (1.5, "Not this")}
model = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H); threading.Thread(target=model.serve_forever, daemon=True).start()
with socket.socket() as s: s.bind(("127.0.0.1", 0)); port = s.getsockname()[1]
OFF = "off" in sys.argv[2:]; MANY = int(next((a for a in sys.argv[2:] if a.isdigit()), 20))
env = {**os.environ, "NAKO_DRAIN_TIMEOUT_S": "0", "NAKO_BLOOD_BACKGROUND": "" if OFF else "1", "NAKO_BLOOD_PORT": str(port), "NAKO_BLOOD_DB": home + "/nako.db", "NAKO_BLOOD_TOKEN": "made-up-token", "NAKO_BLOOD_MODEL_URL": f"http://127.0.0.1:{model.server_port}/v1", "NAKO_BLOOD_MODEL": "fake"}
os.makedirs(home + "/skills/made-up"); open(home + "/skills/made-up/SKILL.md", "w").write("---\nname: made-up\ndescription: A test skill\n---\nDo the thing.\n"); open(home + "/SOUL.md", "w").write("I am made up.")
with socket.socket() as s: s.bind(("127.0.0.1", 0)); local = s.getsockname()[1]
env["NAKO_BLOOD_LOCAL_PORT"] = str(local); open(home + "/local-token", "w").write("made-up-local\n"); os.chmod(home + "/local-token", 0o600)
log = open(top + "/log", "w"); srv = subprocess.Popen([sys.argv[1]], env=env, cwd=top + "/w", stderr=log)
def call(path, body=None, kind="application/json"):
    r = urllib.request.Request(f"http://127.0.0.1:{port}{path}", None if body is None else body if isinstance(body, bytes) else json.dumps(body).encode(), {"authorization": "Bearer made-up-token", "content-type": kind})
    try:
        with urllib.request.urlopen(r, timeout=10) as a: return json.loads(a.read())
    except urllib.error.HTTPError as e: return {"http": e.code, "body": e.read().decode()}
def form(text, *files):
    out = b"".join(b'--zz\r\nContent-Disposition: form-data; name="%s"\r\n\r\n%s\r\n' % (k, v) for k, v in [(b"text", text.encode())])
    for name, mime, data in files: out += b'--zz\r\nContent-Disposition: form-data; name="file"; filename="%s"\r\nContent-Type: %s\r\n\r\n%s\r\n' % (name, mime, data)
    return out + b"--zz--\r\n", "multipart/form-data; boundary=zz"
def check(what, ok, got=""):
    global bad
    if not ok: bad += 1
    print("ok   " if ok else "WRONG", what, "" if ok else json.dumps(got, default=str)[:1500])
class Watch:
    def __init__(self, session):
        self.s = socket.create_connection(("127.0.0.1", port)); self.frames = []
        self.s.sendall(f"GET /ws HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer made-up-token\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: {base64.b64encode(b'0'*16).decode()}\r\n\r\n".encode())
        self.f = self.s.makefile("rb")
        while self.f.readline() not in (b"\r\n", b""): pass
        m = json.dumps({"watch": session}).encode(); self.s.sendall(bytes([0x81, 0x80 | len(m)]) + b"\0\0\0\0" + m)
        threading.Thread(target=self.read, daemon=True).start()
    def read(self):
        try:
            while h := self.f.read(2):
                n = h[1] & 127
                if n == 126: n = struct.unpack(">H", self.f.read(2))[0]
                elif n == 127: n = struct.unpack(">Q", self.f.read(8))[0]
                d = self.f.read(n)
                if h[0] & 15 == 1: self.frames.append(json.loads(d))
        except (OSError, ValueError): pass
def until(what, f, secs=12):
    end = time.time() + secs
    while time.time() < end:
        if v := f(): return v
        time.sleep(0.05)
    check("waited for " + what, False, open(top + "/log").read()); return None
def up():
    try: return "http" not in call("/api/me")
    except urllib.error.URLError: return False
def rows(s):
    d = sqlite3.connect(f"file:{home}/nako.db?mode=ro", uri=True); r = d.execute("select role, content, finish_reason, display_kind, sender_type, prompt_images from messages where session_id=? order by id", (s,)).fetchall(); d.close(); return r
def idle(s): return until("the turn to end", lambda: not call(f"/api/sessions/{s}")["running"])
def write(q, *a): d = sqlite3.connect(home + "/nako.db", timeout=10); d.execute(q, a); d.commit(); d.close()
def after(s):
    """The thread a chat moved to, once its turn is over."""
    def find(): d = sqlite3.connect(f"file:{home}/nako.db?mode=ro", uri=True); r = d.execute("select id from sessions where parent_session_id=?", (s,)).fetchone(); d.close(); return r and r[0]
    n = until("the next thread", find)
    if n: idle(n)
    return n
def moved(s): d = sqlite3.connect(f"file:{home}/nako.db?mode=ro", uri=True); r = d.execute("select end_reason from sessions where id=?", (s,)).fetchone()[0]; d.close(); return r == "handoff"
def say(s, text): return call(f"/api/sessions/{s}/messages", {"text": text})
def asks(n): return [m["content"] for m in seen[n]["messages"] if m["role"] == "user"]
def new(text, *files):
    b, k = form(text, *files); r = call("/api/sessions", b, k); return r["session"], r
try:
    until("the server", up)
    # A quiet chat to watch from the start: its first turn is over before the watched one begins.
    s, r = new("quick hi"); check("a new chat starts a turn", r.get("status") == "started" and r.get("row_id"), r); idle(s)
    w = Watch(s); time.sleep(0.3); w.frames.clear(); call(f"/api/sessions/{s}/messages", {"text": "tools please"}); idle(s); time.sleep(0.3)
    ev = [(f["type"], f["payload"]) for f in w.frames if f["kind"] == "event"]; msgs = [p for t, p in ev if t == "gateway.message"]
    check("events come in order", [t for t, _ in ev] == ["message.start", "gateway.message", "tool", "tool", "gateway.message", "message.complete"], ev)
    check("text goes out whole, with a new id after the tool", [m["text"] for m in msgs] == ["Looking.", "All done"] and msgs[0]["id"] != msgs[1]["id"], msgs)
    out = [r for r in rows(s) if r[0] == "tool"][0][1]
    check("the vault value and server token stay hidden", KEY not in out and "[REDACTED:FAKE_KEY]\\n0\\n" in out, out)
    check("commands run where the server started", json.loads(out)["cwd"] == os.path.realpath(top + "/w"), out)

    boxes = [(x["title"], x["notifications"]) for x in call("/api/sessions") if x["notifications"]]
    check("a new home opens with its Notifications chat, unless another Nako does the background work", boxes == ([] if OFF else [("Notifications", True)]), boxes)
    # One chat from its first message with a file, through a stop, to a message queued behind a running tool.
    s, r = new("tools First thread", (b"note.txt", b"text/plain", b"hello file")); idle(s); o = call(f"/api/sessions/{s}"); listed = {x["id"]: x["title"] for x in call("/api/sessions")}; said = [m for m in o["messages"] if m["role"] != "tool"]
    check("a new chat is listed and keeps its message, file and answer", r["status"] == "started" and listed.get(s) == o["title"] == "tools First thread" and [m["role"] for m in said] == ["user", "assistant", "assistant"] and said[0]["text"].startswith("tools First thread\n[attached: ") and [m["text"] for m in said[1:]] == ["Looking.", "All done"], [listed.get(s), o["title"], said])
    b, k = form("quick again"); r = call(f"/api/sessions/{s}/messages", b.replace(b"--zz--", b'--zz\r\nContent-Disposition: form-data; name="id"\r\n\r\nmsg-1\r\n--zz--'), k); idle(s)
    check("a message keeps the id its window gave it", (r.get("status"), r.get("id")) == ("started", "msg-1"), r)
    ev = lambda w: [(f["type"], f["payload"]) for f in list(w.frames) if f["kind"] == "event"]
    w = Watch(s); time.sleep(0.3); w.frames.clear(); say(s, "stop me"); time.sleep(0.8); call(f"/api/sessions/{s}/stop", {}); idle(s); time.sleep(0.4)
    check("a stopped turn ends once, with nothing after it", [t for t, _ in ev(w)] == ["message.start", "gateway.message", "message.complete"] and ev(w)[1][1]["text"] == "Half", ev(w))
    say(s, "slow one"); until("the tool", lambda: any(t["state"] == "running" for t in (call(f"/api/sessions/{s}").get("live") or {}).get("tools", []))); q = say(s, "also this"); late = Watch(s); time.sleep(0.3); o = call(f"/api/sessions/{s}")
    check("a window opened mid-turn gets the running tool and the queued message", [(t["name"], t["context"], t["state"]) for t in o["live"]["tools"]] == [("terminal", "sleep 1.5; echo ok", "running")] and o["queued"] == [{"id": q["id"], "text": "also this", "timestamp": q["timestamp"]}], [o["live"], o["queued"], q])
    idle(s); time.sleep(0.4); told = [p for t, p in ev(late) if t == "message.steered"]; row = [m for m in call(f"/api/sessions/{s}")["messages"] if m["text" if m["role"] != "tool" else "name"] == "also this"]
    check("the queued message is reported once when it is read, and saved once", len(row) == 1 and row[0].get("steered") and told == [{"id": q["id"], "row_id": row[0]["row_id"]}] and [t for t, _ in ev(late)][-1] == "message.complete", [told, row, ev(late)])

    # A turn that waits for a secret the owner types into a card.
    TYPED = "  typed_live_\u00e9_9876 "; ask_for = lambda name, **a: [[{"tool_calls": [{"index": 0, "id": "q", "type": "function", "function": {"name": "secret_request", "arguments": json.dumps({"name": name, **a})}}]}], [{"content": "Thanks"}]]
    SCRIPTS["needsecret"] = ask_for(" TYPED_KEY ", note="for a test", reason="made up"); SCRIPTS["againsecret"] = ask_for("TYPED_KEY"); SCRIPTS["otherkey"] = ask_for("OTHER_KEY"); SCRIPTS["badsecret"] = ask_for("1BAD")
    def card(s): r = until("the secret's card", lambda: call(f"/api/sessions/{s}").get("requests")); return r[0] if r else {"id": "none", "params": {}}
    def give(q, **result): return call(f"/api/requests/{q['id']}", {"result": result})
    def stored(): return {x["name"]: (x["note"], x["origin"]) for x in call("/api/secrets")}
    def value(name): return call(f"/api/secrets/{name}").get("value")
    got = lambda s: [json.loads(r[1]) for r in rows(s) if r[0] == "tool"][-1]
    c, _ = new("needsecret please"); q = card(c); w2 = Watch(c); time.sleep(0.3); w2.frames.clear(); held = call(f"/api/sessions/{c}")
    check("a turn asks for a secret and waits", q.get("method") == "secret" and q["params"] == {"name": "TYPED_KEY", "note": "for a test", "replace": False} and held["running"] and held["status"] == "needs you" and "TYPED_KEY" not in stored(), [q, held["status"]])
    empty = give(q, value=""); good = give(q, value=TYPED); idle(c); time.sleep(0.4); again = give(q, value="late")
    check("a typed secret is saved as the owner's, and the turn goes on", empty.get("http") == 400 and good == {"ok": True} and again.get("http") == 400 and got(c) == {"requested": True, "name": "TYPED_KEY", "status": "pending", "already_stored": True} and rows(c)[-1][1] == "Thanks" and stored().get("TYPED_KEY") == ("for a test", "you") and value("TYPED_KEY") == TYPED, [empty, good, again, rows(c), stored()])
    raw = open(home + "/nako.db", "rb").read() + (open(home + "/nako.db-wal", "rb").read() if os.path.exists(home + "/nako.db-wal") else b"")
    check("open windows hear that the secrets changed, and the value reaches no chat, model or log", any(f["kind"] == "secrets.changed" for f in w2.frames) and TYPED.strip() not in json.dumps([w2.frames, seen, call(f"/api/sessions/{c}")], ensure_ascii=False) and TYPED.strip().encode() not in raw and TYPED.strip() not in open(top + "/log").read(), [f["kind"] for f in w2.frames])
    say(c, "againsecret"); q = card(c); r = give(q, value="second_value_1"); idle(c); check("a replaced secret says so and keeps its note", q["params"] == {"name": "TYPED_KEY", "note": "", "replace": True} and r == {"ok": True} and stored()["TYPED_KEY"] == ("for a test", "you") and value("TYPED_KEY") == "second_value_1", [q, r, stored()])
    c, _ = new("otherkey please"); r = give(card(c), declined=True); idle(c); check("declining saves nothing, and the turn goes on", r == {"ok": True} and got(c) == {"requested": True, "name": "OTHER_KEY", "status": "pending", "already_stored": False} and "OTHER_KEY" not in stored(), [r, rows(c)])
    c, _ = new("otherkey please"); r = give(card(c), value="x" * 65_537); idle(c); check("a secret that is too long is refused, and the turn hears why", got(c) == {"error": "Secrets must be under 64 KiB"} and "OTHER_KEY" not in stored(), [r, rows(c)])
    c, _ = new("badsecret please"); idle(c); check("a bad name never asks", "letters, digits and _" in got(c).get("error", ""), rows(c))
    d = sqlite3.connect(f"file:{home}/nako.db?mode=ro", uri=True); chat_id = d.execute("select chat_id from sessions where id=?", (c,)).fetchone()[0]; d.close(); write("insert or replace into kv values(?, '1')", "yolo:portal:default:" + chat_id)
    say(c, "otherkey now"); q = card(c); time.sleep(0.5); held = call(f"/api/sessions/{c}"); t = time.time(); call(f"/api/sessions/{c}/stop", {}); idle(c); took = time.time() - t; time.sleep(0.3)
    check("a chat that approves everything still waits for the owner, and stopping closes the card", q.get("method") == "secret" and held["running"] and len(held["requests"]) == 1 and took < 1.5 and not call(f"/api/sessions/{c}")["requests"] and give(q, value="late").get("http") == 400 and "OTHER_KEY" not in stored(), [q, took, rows(c)])

    # Another chat posts into the one that is open in a window.
    SCRIPTS["post"] = [[{"tool_calls": [{"index": 0, "id": "p", "type": "function", "function": {"name": "tool_call", "arguments": json.dumps({"calls": [{"name": "send_message", "arguments": {"target": "portal:" + s, "message": "Posted from elsewhere"}}]})}}]}], [{"content": "Posted it"}]]
    w.frames.clear(); other, _ = new("post it"); idle(other); ev = lambda: [(f["type"], f["payload"]) for f in list(w.frames) if f["kind"] == "event"]
    until("the posted message to finish", lambda: any(t == "message.complete" for t, _ in ev())); time.sleep(0.3)
    check("an open window shows a message posted from another chat, once", [(t, p.get("text")) for t, p in ev()] == [("gateway.message", "Posted from elsewhere"), ("message.complete", None)] and [r[:2] for r in rows(s)].count(("assistant", "Posted from elsewhere")) == 1 and not call(f"/api/sessions/{s}")["running"], [ev(), rows(s)[-2:], rows(other)])

    s, _ = new("slow one"); until("the tool", lambda: any(t["state"] == "running" for t in (call(f"/api/sessions/{s}").get("live") or {}).get("tools", [])))
    q = call(f"/api/sessions/{s}/messages", {"text": "also this"}); o = call(f"/api/sessions/{s}")
    check("a message sent mid-turn is queued", q["status"] == "queued" and [m["text"] for m in o["queued"]] == ["also this"], [q, o["queued"]])
    busy = call(f"/api/sessions/{s}/model", {"model": "x"}); check("a running chat keeps its model", busy.get("http") == 409, busy)
    check("send now is refused", call(f"/api/sessions/{s}/send-now", {"id": q["id"], "timestamp": q["timestamp"]}).get("http") == 409)
    idle(s); check("it is read after the tool", [(a[0], a[3]) for a in rows(s)] == [("user", None), ("assistant", None), ("tool", None), ("user", "steer"), ("assistant", None)] and rows(s)[-1][1] == "Heard you", rows(s))

    s, _ = new("stop me"); time.sleep(0.8); t = time.time(); r = call(f"/api/sessions/{s}/stop", {}); idle(s)
    check("stop is immediate and keeps the half reply", time.time() - t < 1 and rows(s)[-1][:3] == ("assistant", "Half", "interrupted"), rows(s))
    s, _ = new("stoptool now"); time.sleep(0.8); call(f"/api/sessions/{s}/stop", {}); idle(s)
    check("stop ends a running tool", rows(s)[-1][0] == "tool" and "interrupted" in rows(s)[-1][1], rows(s))

    s, _ = new("job please"); until("the job's end", lambda: rows(s)[-1][1] == "It ended"); note = [r for r in rows(s) if r[4] == "process"]
    check("a job's end starts a turn, without the secret", len(note) == 1 and "exited with code 3" in note[0][1] and KEY not in note[0][1], rows(s))

    # The same chat again: its first turn, the turn its job started, and one after a task origin was saved for it.
    of = lambda text: next(b for b in seen if any(m["role"] == "user" and text in str(m["content"]) for m in b["messages"][-1:])); fixed = lambda b: (b["messages"][0], b.get("tools"))
    first, woken = of("job please"), of("[Background process"); write("insert or replace into kv values(?, ?)", "task_origin:" + s, json.dumps({"replyTo": "slack:C0MADEUP:1.2", "rules": "keep it short", "requester": "owner"}))
    idle(s); say(s, "quick update"); idle(s); later = seen[-1]
    check("a job's turn and a task origin leave the prompt and tools as they were, and the origin comes at the end", first["messages"][0]["role"] == "system" and first.get("tools") and fixed(woken) == fixed(first) and fixed(later) == fixed(first) and "keep it short" in json.dumps(later["messages"][-2:]) and "keep it short" not in json.dumps(later["messages"][:-2]), [later["messages"][-3:], fixed(woken) == fixed(first), fixed(later) == fixed(first)])
    s, _ = new("twojobs now"); idle(s); time.sleep(0.5); ps = call(f"/api/sessions/{s}/processes")
    check("jobs are listed, running first", isinstance(ps, list) and [(p["running"], p["ended"], p["exit_code"], p["label"], p["notify"]) for p in ps] == [(True, None, None, f"echo {KEY}", False), (False, "exited", 4, "seq 1 300", False)] and all(abs(p["started_at"] - time.time()) < 10 for p in ps) and ps[0]["exited_at"] is None and abs(ps[1]["exited_at"] - time.time()) < 10, ps)
    base = f"/api/sessions/{s}/processes"; a, b = (call(f"{base}/{p['id']}/log") for p in ps)
    check("a log hides secrets", KEY not in json.dumps(a), a)
    whole = "".join(f"{i}\n" for i in range(1, 301)); check("a log is its last 200 lines", b == {"lines": "\n".join(whole.split("\n")[-200:]), "total_chars": len(whole)}, b)
    other, _ = new("quick hi"); idle(other); check("another chat sees neither", call(f"/api/sessions/{other}/processes") == [] and call(f"/api/sessions/{other}/processes/{ps[0]['id']}/log").get("http") == 404)
    check("bad ids are refused", [call(f"{base}/nope/log").get("http"), call(f"{base}/proc_fff/log").get("http"), call("/api/sessions/none/processes").get("http")] == [400, 404, 400])

    png = b"\x89PNG\r\n\x1a\nmade up"; s, _ = new("file here", (b"pic.png", b"image/png", png), (b"note.txt", b"text/plain", b"hi")); idle(s); row = rows(s)[0]; lines = row[1].split("\n")
    path = lines[1][len("[Image attached at: "):-1]; sent = [m for m in seen[-1]["messages"] if m["role"] == "user"][-1]["content"]
    check("files are saved privately", os.stat(path).st_mode & 0o777 == 0o600 and os.stat(home + "/attachments").st_mode & 0o777 == 0o700 and open(path, "rb").read() == png and lines[2].startswith("[attached: "), row[1])
    check("the model gets the image", sent == [{"type": "text", "text": row[1]}, {"type": "image_url", "image_url": {"url": "data:image/png;base64," + base64.b64encode(png).decode()}}], sent)

    shot = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="); shot64 = base64.b64encode(shot).decode(); open(top + "/w/shot.png", "wb").write(shot)
    s, _ = new("look at it"); idle(s); row = [r for r in rows(s) if r[0] == "tool"][0][1]; folder = f"{home}/chat-images/{s}"; files = [f"{folder}/{n}" for n in os.listdir(folder)] if os.path.isdir(folder) else []
    check("a tool's picture is a private file that the chat only names", len(files) == 1 and open(files[0], "rb").read() == shot and [os.stat(p).st_mode & 0o777 for p in (files[0], folder, home + "/chat-images")] == [0o600, 0o700, 0o700] and shot64 not in row and os.path.relpath(files[0], home) in row, [row, files])
    pictured, its_picture = s, files and files[0]
    s, _ = new("look at it"); idle(s); there = os.path.isdir(f"{home}/chat-images/{s}"); call(f"/api/sessions/{s}/delete", {}); until("the deleted chat's pictures to go", lambda: not os.path.exists(f"{home}/chat-images/{s}")); check("a deleted chat's pictures are deleted", there)

    n = len(seen); s, _ = new("empty one"); idle(s); check("a blank reply is questioned once and then ends quietly", len(seen) == n + 2 and [r[0] for r in rows(s)][-1] == "user" and not any("The turn failed" in (r[1] or "") for r in rows(s)), rows(s))
    n = len(seen); call(f"/api/sessions/{s}/messages", {"text": "/compact"}); idle(s); call(f"/api/sessions/{s}/messages", {"text": "/status"}); idle(s); call(f"/api/sessions/{s}/messages", {"text": "!model nothing like it"}); idle(s); said = [r[1] for r in rows(s) if r[0] == "assistant"][-3:]
    check("commands are answered without the model", said[0] == "conversation is already short; nothing to compact." and said[1].startswith("model: ") and "\nmcp connected: " in said[1] and said[2] == "unknown or ambiguous preset: nothing like it. use !model to list presets." and len(seen) == n, [said, len(seen) - n])

    s, _ = new("quick hi"); idle(s); d = sqlite3.connect(home + "/nako.db", timeout=10); d.execute("insert into kv values(?, ?)", ("task_origin:" + s, json.dumps({"replyTo": "slack:C0MADEUP:1.2"}))); d.commit(); d.close()
    call(f"/api/sessions/{s}/messages", {"text": "tools please"}); idle(s); out = [r for r in rows(s) if r[0] == "tool"]
    check("a private chat about old Slack work gets no tools", not seen[-1].get("tools") and len(out) == 1 and "isn't available here" in out[0][1], [seen[-1].get("tools"), out])

    s, _ = new("quick hi"); idle(s); d = sqlite3.connect(home + "/nako.db", timeout=10); d.execute("insert into kv values(?, ?)", ("task_origin:" + s, json.dumps({"replyTo": "request:made-up", "requester": "owner"}))); d.commit(); d.close(); n = len(rows(s))
    say(s, "tools please"); idle(s); check("a closed request's chat can only talk", not seen[-1].get("tools") and "one-time request is closed" in seen[-1]["messages"][0]["content"] and "isn't available here" in json.dumps(rows(s)[n:]), rows(s))

    system = lambda: seen[-1]["messages"][0]["content"]
    s, _ = new("please use /skill:made-up and /skill:gone"); idle(s); first = system(); hidden = [r for r in rows(s) if r[3] == "skill"]
    check("the prompt has who she is and her skills", first.startswith("I am made up.") and "- made-up: A test skill" in first and "Portal app" in first, first)
    check("/skill loads one skill, out of sight", len(hidden) == 1 and "Do the thing." in hidden[0][1] and rows(s)[-1][1] == "Followed" and "Do the thing." not in json.dumps(call(f"/api/sessions/{s}")["messages"]), rows(s))
    open(home + "/SOUL.md", "w").write("Changed."); call(f"/api/sessions/{s}/messages", {"text": "quick hi"}); idle(s); kept = system(); s, _ = new("quick hi"); idle(s)
    check("an open chat keeps its prompt, a new one gets the new", kept == first and system().startswith("Changed."), [kept[:80], system()[:80]])
    b, k = form("manage it"); r = call("/api/sessions", b.replace(b"--zz--", b'--zz\r\nContent-Disposition: form-data; name="temporary"\r\n\r\ntrue\r\n--zz--'), k); idle(r["session"])
    check("a temporary chat can't save skills", not os.path.exists(home + "/skills/kept") and "temporary chat" in system() and "skill_manage" not in [t["function"]["name"] for t in seen[-1]["tools"]] and "Unknown tool" in json.dumps(rows(r["session"])), rows(r["session"]))

    # Moving a command-line chat into the Portal. Only one that can be traced to the owner may move.
    def adopt(id):
        q = urllib.request.Request(f"http://127.0.0.1:{local}/sessions/{id}/handoff", b"{}", {"authorization": "Bearer made-up-local", "content-type": "application/json"})
        try: return json.loads(urllib.request.urlopen(q, timeout=10).read())
        except urllib.error.HTTPError as e: return {"http": e.code}
    def made(id, source, chat, user=None): write("insert into sessions(id, source, chat_id, user_id, account_id, started_at) values(?, ?, ?, ?, 'default', ?)", id, source, chat, user, time.time())
    def heard(id, text, kind, who): write("insert into messages(session_id, role, content, timestamp, sender_type, sender_id) values(?, 'user', ?, ?, ?, ?)", id, text, time.time(), kind, who)
    def place(id): d = sqlite3.connect(f"file:{home}/nako.db?mode=ro", uri=True); r = d.execute("select source, chat_id from sessions where id = ?", (id,)).fetchone(); d.close(); return r
    made("ext", "discord", "channel", "123"); made("dm", "discord", "123:owner:123", "123"); made("led", "cli", "led"); heard("led", "old brief", "thread", "ext"); made("lost", "cli", "lost"); heard("lost", "old worker", "thread", None); made("mine", "cli", "mine"); heard("mine", "hello", "user", "owner")
    # The DM is the owner's own and trusted, so only its being on Discord keeps it there.
    owned = {"config:default": {"modules": {"discord": {"enabled": True, "settings": {"my_account": "123"}}}}, "access:default:discord-users": ["123"], "access:default:discord-owners": ["123"]}
    for k, v in owned.items(): write("insert or replace into kv values(?, ?)", k, json.dumps(v))
    write("update sessions set chat_type = 'dm' where id = 'dm'"); refused = {x: adopt(x) for x in ("ext", "dm", "led", "lost", "gone")}; same = [place(x) for x in ("ext", "dm", "led", "lost")]; ok = adopt("mine"); now = place("mine")
    for k in owned: write("delete from kv where key = ?", k)
    check("only the owner's own command-line chat can move into the Portal, not an outside chat or one it started", all(v == {"http": 400} for v in refused.values()) and same == [("discord", "channel"), ("discord", "123:owner:123"), ("cli", "led"), ("cli", "lost")] and ok == {"session": "mine"} and now[0] == "portal" and now[1] != "mine", [refused, same, ok, now])

    # Moving a chat to a fresh thread.
    s, _ = new("quick hi"); idle(s); w = Watch(s); time.sleep(0.3); w.frames.clear(); seen.clear(); say(s, "/handoff write the parser"); n = after(s); time.sleep(0.3); r = rows(n)
    check("/handoff opens a thread that starts from the note", moved(s) and "next: write the parser" in asks(0)[-1] and r[0][3:5] == ("handoff", "agent") and s in r[0][1] and r[0][1].endswith("NOTE: parser next") and [a[1] for a in r[1:]] == ["Picked up"], [asks(0), r])
    check("the next thread doesn't carry the old messages", len(seen) == 2 and [m["role"] for m in seen[1]["messages"] if m["role"] != "system"] == ["user"] * len(asks(1)) and not any(a.startswith(("quick hi", "/handoff")) for a in asks(1)) and "Quick" not in asks(1), [(m["role"], m["content"][:300]) for m in seen[1]["messages"][1:]])
    f = json.dumps(w.frames); check("the chat sees the move, not the note", '"session.moved"' in f and '"handoff"' in f and "Picked up" in f and not any(x["kind"] == "event" and "NOTE" in json.dumps(x) for x in w.frames), w.frames)
    say(n, "quick more"); idle(n); check("the next message stays there", not moved(n) and rows(n)[-1][1] == "Quick", rows(n))
    parent, _ = new("quick hi"); idle(parent); child, _ = new("quick hi"); idle(child)
    write("update messages set sender_type = 'thread', sender_id = ? where id = (select min(id) from messages where session_id = ? and role = 'user')", parent, child)
    source = lambda id: next((r.get("spawned_from") for r in call("/api/sessions") if r["id"] == id), "not listed"); first = [source(parent), source(child)]
    say(parent, "/handoff"); n = after(parent); check("the chat list links a thread to the one that started it, and follows it through a handoff", first == [None, parent] and n and source(child) == n, [first, n, source(child)])
    wake, reply, arch = (new("quick hi")[0] for _ in range(3)); [idle(x) for x in (wake, reply, arch)]; old = time.time() - 5 * 86400
    write("update sessions set started_at = ?, last_activity_at = ?, title = 'Wake me up' where id = ?", old, old, wake); w = Watch(wake); time.sleep(0.3); w.frames.clear(); t = time.time()
    for x, wait in ((wake, 3), (reply, 3600), (arch, 7200)): call(f"/api/sessions/{x}/snooze", {"until": t + wait})
    active = lambda: {r["id"]: r["started_at"] for r in call("/api/sessions")}; asleep = lambda: [r["id"] for r in call("/api/sessions?snoozed=only")]
    check("snoozed chats leave the list and are kept in the order they wake", not {wake, reply, arch} & set(active()) and asleep() == [wake, reply, arch], [asleep(), list(active())])
    say(reply, "quick hi"); idle(reply); call(f"/api/sessions/{arch}/archive", {"archived": True})
    check("a reply wakes a snoozed chat, and an archived one leaves both lists", asleep() == [wake] and reply in active() and arch not in active(), [asleep(), list(active())])
    call(f"/api/sessions/{arch}/archive", {"archived": False}); check("archiving a chat ended its snooze, so it comes back awake", arch in active() and asleep() == [wake], [asleep(), list(active())])
    if not OFF: until("the chat to wake", lambda: wake in active()); time.sleep(0.3)
    if not OFF: check("a snoozed chat wakes on time, as today's, and its windows are told", active()[wake] >= t and asleep() == [] and "Wake me up" in json.dumps(w.frames), [active().get(wake), t, asleep(), w.frames])
    # Deleting a chat of two threads while a command runs in it, with one file only it has and one another chat mentions too.
    names = lambda: sorted(x[9:] for x in os.listdir(home + "/attachments") if x[9:] in ("kept.txt", "doomed.txt", "shared.txt")); running = lambda: subprocess.run(["pgrep", "-f", f"touch {top}/late"], capture_output=True).returncode == 0
    def send(s, text, *files): b, k = form(text, *((name, b"text/plain", b"x") for name in files)); return call(f"/api/sessions/{s}/messages", b, k)
    kept, _ = new("quick pineapple stays", (b"kept.txt", b"text/plain", b"x")); idle(kept); first, _ = new("quick pineapple goes"); idle(first); say(first, "/handoff"); live = after(first)
    write("insert or replace into kv values(?, 'high')", "session_effort:" + live); sent = [send(live, "stoptool now", b"doomed.txt", b"shared.txt"), send(live, "also this")]; until("the command", running)
    shared = next(x for x in os.listdir(home + "/attachments") if x.endswith("-shared.txt")); write("insert into messages (session_id, role, content, timestamp) values (?, 'user', ?, ?)", kept, f"[attached: {home}/attachments/{shared}]", time.time())
    before = names(); gone = call(f"/api/sessions/{live}/delete", {}); until("the command to stop", lambda: not running()); time.sleep(0.5)
    d = sqlite3.connect(f"file:{home}/nako.db?mode=ro", uri=True); left = [d.execute("select count(*) from sessions where id in (?, ?)", (first, live)).fetchone()[0], d.execute("select count(*) from messages where session_id in (?, ?)", (first, live)).fetchone()[0], d.execute("select count(*) from kv where key = ?", ("session_effort:" + live,)).fetchone()[0]]; d.close()
    hits = [h["id"] for h in call("/api/search?q=pineapple")]
    check("deleting a chat mid-turn stops its command and removes its threads and files, and nothing of another chat", before == ["doomed.txt", "kept.txt", "shared.txt"] and "http" not in gone and left == [0, 0, 0] and hits == [kept] and names() == ["kept.txt", "shared.txt"] and not running(), [sent, before, gone, left, hits, kept, names()])
    s, _ = new("quick hi"); idle(s); seen.clear(); say(s, "/handoff"); n = after(s); check("/handoff works without a goal", "carry on with the latest task" in asks(0)[-1] and "/handoff" not in [a[1] for a in rows(n)], [asks(0), rows(n)])

    # New chats are named by a short model call of their own.
    def title(s): d = sqlite3.connect(f"file:{home}/nako.db?mode=ro", uri=True); r = d.execute("select title from sessions where id=?", (s,)).fetchone()[0]; d.close(); return r
    def about(text): return [b for b in named if text in json.dumps(b, ensure_ascii=False)]
    s, _ = new("quick csv parser drops the last row"); until("the name", lambda: title(s)); idle(s); ask = about("csv parser")[0]; first = title(s); calls_so_far = len(named); say(s, "quick again"); idle(s); say(s, "/handoff"); n = after(s); say(n, "quick more"); idle(n); time.sleep(0.3)
    check("a new chat is named once and keeps its name when it moves", [first, title(n)] == ["CSV parser fix"] * 2 and len(about("csv parser")) == 1 and len(named) == calls_so_far and not ask.get("tools") and [m["role"] for m in ask["messages"]] == ["system", "user"] and next(r["title"] for r in call("/api/sessions") if r["id"] == n) == "CSV parser fix", [first, title(n), about("csv parser")])
    s, _ = new("quick late name"); idle(s); early = title(s); say(s, "/handoff"); n = after(s); before = title(n); until("the late name", lambda: title(n))
    check("a name that arrives after the chat moved lands on the thread it goes on in", not early and not before and moved(s) and title(n) == "Late parser fix", [early, before, title(n)])
    del NAMES["csv parser"]; NAMES["[Nako's reply]"] = NAMES.pop("[Nako's reply]\\nQuick"); s, _ = new("quick https://example.com/1"); until("the name from the reply", lambda: title(s)); asked = about("example.com/1")
    check("a first message that says nothing is named from the reply", title(s) == "Broken shipping label" and len(asked) == 2 and "Nako's reply" not in json.dumps(asked[0]) and "[Nako's reply]\\nQuick" in json.dumps(asked[1]), [title(s), asked])
    del NAMES["[Nako's reply]"]; s, _ = new("quick my own name"); idle(s); renamed = call(f"/api/sessions/{s}/title", {"title": "Mine"}); time.sleep(2); check("a name you set meanwhile wins", title(s) == "Mine" and len(about("my own name")) == 1, [renamed, title(s)])
    s, _ = new("quick hi"); idle(s); call(f"/api/sessions/{s}/archive", {"archived": True}); say(s, "/handoff"); n = after(s); listed = [r["id"] for r in call("/api/sessions")]; put_away = [r["id"] for r in call("/api/sessions?archived=only")]
    check("an archived chat stays out of the list after it moves, and only its new thread is under archived", moved(s) and not {s, n} & set(listed) and [x for x in put_away if x in (s, n)] == [n], [s, n, listed, put_away])
    s, _ = new("quick hi"); idle(s); say(s, "quick two"); idle(s); write("update sessions set title='importer' where id=?", s); write("update messages set content=? where session_id=? and role='user' and content='quick two'", "quick " + "x " * 2_000_000, s); seen.clear(); say(s, "also this"); n = after(s)
    check("a full chat moves and answers there", "getting full" in asks(0)[-1] and [(a[1], a[3]) for a in rows(n)[1:]] == [("also this", "handoff_hidden"), ("Heard you", None)], [a[1:4] for a in rows(n)])

    d = sqlite3.connect(f"file:{home}/nako.db?mode=ro", uri=True); since = d.execute("select id from messages where session_id=? and content='also this'", (s,)).fetchone()[0]; titles = [d.execute("select title from sessions where id=?", (x,)).fetchone()[0] for x in (s, n)]; d.close(); spoken = []
    while since: page = call(f"/api/sessions/{n}?since={since}"); spoken += [m["text"] for m in page["messages"] if m["role"] != "tool" and (m.get("origin") or {}).get("type") != "handoff"]; since = page.get("next")
    check("the next thread keeps the name and starts from the note alone, and a refresh from the question reads across", moved(s) and titles == ["importer"] * 2 and s in rows(n)[0][1] and "NOTE: parser next" in rows(n)[0][1] and "NOTE: parser next" in json.dumps(seen[1]) and "x x x" not in json.dumps(seen[1]) and spoken == ["also this", "Heard you"], [titles, rows(n)[0], spoken])
    s, _ = new("quick hi"); idle(s); say(s, "nearly there"); idle(s); stayed = not moved(s); seen.clear(); say(s, "also this"); n = after(s)
    check("a chat the provider measured near the line moves on its next message, though its text is short", stayed and len(seen) == 2 and "getting full" in asks(0)[-1] and rows(n)[-1][1] == "Heard you", [stayed, len(seen), n and rows(n)])

    s, _ = new("move on"); n = after(s); check("Nako can move the chat herself", "next: the tests" in asks(-2)[-1] and rows(n)[-1][1] == "Picked up", [asks(-2)[-1], rows(n)])

    SCRIPTS["[This"] = [[1.5, {"content": "Late note"}]]
    s, _ = new("quick hi"); idle(s); say(s, "/handoff"); time.sleep(0.6); q = say(s, "also this"); n = after(s)
    check("a message sent during the note is answered in the next thread", q.get("status") == "queued" and [(a[1], a[3]) for a in rows(n)[1:]] == [("also this", None), ("Heard you", None)] and not call(f"/api/sessions/{n}")["queued"], [q, rows(n), call(f"/api/sessions/{n}")["queued"]])
    s, _ = new("quick hi"); idle(s); say(s, "/handoff"); time.sleep(0.6); t = time.time(); call(f"/api/sessions/{s}/stop", {}); idle(s); quick = time.time() - t; time.sleep(1.5)
    check("stopping the note keeps the chat where it is", quick < 1 and not moved(s) and rows(s)[-1][1] == "/handoff", [quick, rows(s)])

    SCRIPTS["[This"] = [[]]; SCRIPTS["/handoff"] = [[{"content": "Still here"}]]
    s, _ = new("quick hi"); idle(s); say(s, "/handoff"); idle(s); check("a failed note answers in the same thread", not moved(s) and rows(s)[-1][1] == "Still here", rows(s))
    SCRIPTS["[This"] = [[{"content": "NOTE: parser next"}]]

    def config(v): write("insert or replace into kv values('config:default', ?)", json.dumps(v))
    config({"compression": {"handoff": False}}); s, _ = new("quick hi"); idle(s); r = say(s, "/handoff"); check("handoff can be turned off", r.get("http") == 400 and "handoff is off" in r["body"] and not moved(s), r)
    say(s, "quick two"); idle(s); write("update messages set content=? where session_id=? and role='user' and content='quick two'", "quick " + "x " * 2_000_000, s); say(s, "also this"); idle(s); check("and then even a full chat stays", not moved(s) and rows(s)[-1][1] == "Heard you", [a[1][:100] for a in rows(s)])
    d = sqlite3.connect(f"file:{home}/nako.db?mode=ro", uri=True); key = d.execute("select key from kv where key like 'nako_prompt:%' and key like ?", (f"%{s}%",)).fetchone()[0]; d.close()
    write("update kv set value='retired rules' where key=?", key); seen.clear(); say(s, "also this"); n = after(s)
    check("an outdated prompt still moves the chat, without tools", not seen[0].get("tools") and "retired rules" not in json.dumps(seen) and "system prompt update" in rows(n)[0][1] and rows(n)[-1][1] == "Heard you", rows(n))
    say(n, "quick more"); idle(n); check("and only once", not moved(n)); write("delete from kv where key='config:default'")

    held = [new("hold on")[0] for _ in range(MANY)]; time.sleep(1); t = time.time(); s, _ = new("quick hi"); idle(s)
    check(f"{MANY} long commands don't hold up another chat", time.time() - t < 2 and rows(s)[-1][1] == "Quick", time.time() - t)
    # Each command reads the vault as it starts, so 20 at once must not lock each other out.
    check(f"{MANY} commands started at once all run", all(r[0] != "tool" for h in held for r in rows(h)), [r for h in held for r in rows(h) if r[0] == "tool"][:3])
    for h in held: call(f"/api/sessions/{h}/delete", {})
    open(home + "/SOUL.md", "w").write("Original instructions."); old, _ = new("file here", (b"pic.png", b"image/png", png)); idle(old); sent_first = seen[-1]["messages"]
    s, _ = new("leave now"); cut = s; until("the command to cut off", lambda: os.path.exists(top + "/began")); t = time.time(); srv.send_signal(signal.SIGTERM); code = srv.wait(15)
    check("it shuts down cleanly", code == 0 and time.time() - t < 10 and ("interrupted by the user" if OFF else "stopped because Nako restarted before it finished") in rows(s)[-1][1], [code, time.time() - t, rows(s)])
    left = subprocess.run(["pgrep", "-f", top], capture_output=True, text=True).stdout.split(); check("nothing is left running", [p for p in left if p != str(os.getpid())] == [], left)
    log = open(top + "/log").read().splitlines(); told = "private API: local-url names this server now"; check("it says once that it wrote the private API's address", log.count(told) == 1, log); log = [l for l in log if l != told]
    check("the log has no errors", log[5:] == ([] if OFF else ["shutdown: waiting for running turns to finish their tool calls", "shutdown: stopping running tools now"]) and log[0].startswith("portal: no passkey yet; ") and log[1].startswith("background work: off" if OFF else "background work: on") and log[2].startswith("alerts: browsers get none") and sorted(x.split(" on ")[0] for x in log[3:5]) == ["nako (blood)", "private API"], log)

    # Temporary chats, last used this many hours ago: a server deletes the idle ones, with every thread they had.
    def aged(id, hours, chat=None, temporary=1, ended=None, pinned=0, snoozed=None, parent=None):
        at = time.time() - hours * 3600; write("insert into sessions(id, source, chat_id, account_id, started_at, last_activity_at, temporary, ended_at, end_reason, pinned, snoozed_until, parent_session_id) values(?, 'portal', ?, 'default', ?, ?, ?, ?, ?, ?, ?, ?)", id, chat or id, at, at, temporary, ended, ended and "handoff", pinned, snoozed, parent)
        write("insert into messages(session_id, role, content, timestamp) values(?, 'user', 'hello', ?)", id, at)
    def kept_aged(): d = sqlite3.connect(f"file:{home}/nako.db?mode=ro", uri=True); r = [[x[0] for x in d.execute(q)] for q in ("select id from sessions where id like 'aged-%' order by id", "select distinct session_id from messages where session_id like 'aged-%' order by session_id")]; d.close(); return r
    aged("aged-first", 30, "aged-chat", ended=time.time() - 26 * 3600); aged("aged-next", 25, "aged-chat", parent="aged-first"); aged("aged-pinned", 25, pinned=1); aged("aged-snoozed", 25, snoozed=time.time() + 86400); aged("aged-recent", 23); aged("aged-normal", 25, temporary=0)
    if OFF:
        srv = subprocess.Popen([sys.argv[1]], env=env, cwd=top + "/w", stderr=open(top + "/log2", "w")); until("the server again", up); time.sleep(1.5); left = kept_aged(); srv.send_signal(signal.SIGTERM); srv.wait(15)
        check("without background work no idle temporary chat is deleted", len(left[0]) == len(left[1]) == 6, left)
        print(bad, "wrong"); sys.exit(bool(bad))

    # Again with the owner's own providers, reached through a proxy. Only made-up keys are in this environment.
    open(home + "/.env", "w").write("OPENROUTER_API_KEY=fake-router\nOPENAI_API_KEY=fake-openai\nANTHROPIC_API_KEY=fake-anthropic\n"); d = sqlite3.connect(home + "/nako.db"); d.execute("insert or replace into kv values('config:default', ?)", (json.dumps({"model": {"provider": "openrouter", "default": "made/up"}}),)); d.commit(); d.close()
    env = {"NAKO_DRAIN_TIMEOUT_S": "0", "NAKO_BLOOD_BACKGROUND": "1", "PATH": "/usr/bin:/bin", "HOME": top, "NAKO_BLOOD_PORT": str(port), "NAKO_BLOOD_DB": home + "/nako.db", "NAKO_BLOOD_TOKEN": "made-up-token", "NAKO_BLOOD_LOCAL_PORT": str(local)}
    far = subprocess.run([sys.argv[1]], env={**env, "NAKO_BLOOD_PROVIDER_PROXY": "http://192.0.2.1:80"}, cwd=top + "/w", capture_output=True, text=True, timeout=10)
    check("keys never go to a proxy on another machine", far.returncode == 2 and "PROVIDER_PROXY" in far.stderr, far.stderr)
    srv = subprocess.Popen([sys.argv[1]], env={**env, "NAKO_BLOOD_PROVIDER_PROXY": f"http://127.0.0.1:{model.server_port}"}, cwd=top + "/w", stderr=open(top + "/log2", "w")); until("the second server", up)
    until("the cut-off chat's answer", lambda: rows(cut)[-1][1] == "Left it"); idle(cut); time.sleep(1)
    check("a chat cut off by the restart goes on once, without running its command again", [r[1] for r in rows(cut) if r[0] == "assistant"][1:] == ["Left it"] and len([b for b in seen if "leave now" in json.dumps(b["messages"])]) == 2 and open(top + "/began").read() == "began\n" and not os.path.exists(top + "/late"), rows(cut)); calls.clear()
    # A chat from before the restart, with SOUL.md changed.
    open(home + "/SOUL.md", "w").write("Updated instructions."); seen.clear(); say(old, "quick more"); idle(old); again = seen[-1]["messages"]; again[0]["content"] = again[0]["content"].replace("running on the model made/up.", "running on the model fake."); s, _ = new("quick hi"); idle(s); fresh = seen[-1]["messages"][0]["content"]; calls.clear()
    check("after a restart a chat replays its first prompt and upload exactly, and only a new chat gets the changed prompt", len(seen) == 2 and again[:len(sent_first)] == sent_first and "Original instructions." in sent_first[0]["content"] and "Current date:" not in sent_first[0]["content"] and base64.b64encode(png).decode() in json.dumps(sent_first) and "Updated instructions." in fresh and "Original" not in fresh, [sent_first, again, fresh])
    chosen = lambda by: write("insert or replace into kv values('config:default', ?)", json.dumps({"model": {"provider": by, "default": "made/up"}})); chosen("anthropic")
    say(pictured, "quick again"); idle(pictured); sent = json.dumps(seen[-1]["messages"]); check("the model gets a tool's picture from its file", sent.count(shot64) == 1 and "no longer saved" not in sent, [seen[-1]["messages"], calls])
    if its_picture: os.remove(its_picture)
    say(pictured, "quick more"); idle(pictured); sent = json.dumps(seen[-1]["messages"]); check("one whose file is gone is shown as missing, and the chat goes on", shot64 not in sent and sent.count("[This image is no longer saved.]") == 1 and rows(pictured)[-1][1] == "Looked back", [sent, rows(pictured)[-1]])
    chosen("openrouter"); calls.clear()
    stay = ["aged-normal", "aged-pinned", "aged-recent", "aged-snoozed"]; until("the idle chat to go", lambda: "aged-next" not in kept_aged()[0]); time.sleep(0.5)
    check("a temporary chat idle for a day is deleted with all its threads, but not a pinned, snoozed, recent or normal one", kept_aged() == [stay, stay], kept_aged())
    s, _ = new("quick hi"); idle(s); check("a chat uses the default model and its key", calls == [("/openrouter/chat/completions", "Bearer fake-router")] and seen[-1]["model"] == "made/up", calls)
    def pick(provider, name): d = sqlite3.connect(home + "/nako.db", timeout=10); d.execute("update sessions set provider=?, model=? where id=?", (provider, name, s)); d.commit(); d.close(); calls.clear(); call(f"/api/sessions/{s}/messages", {"text": "quick hi"}); idle(s)
    pick("openrouter", "other/one"); check("a chat's own model wins", len(calls) == 1 and seen[-1]["model"] == "other/one", [calls, seen[-1]["model"]])
    write("insert or replace into kv values(?, ?)", "handoff_from:" + s, json.dumps({"provider": "openrouter", "model": "old/one"})); calls.clear(); seen.clear(); say(s, "quick hi"); s = after(s)
    check("after a model switch the old model writes the note and the new one answers", [b["model"] for b in seen] == ["old/one", "other/one"] and "from old/one to other/one" in asks(0)[-1] and rows(s)[-1][1] == "Quick", [[b["model"] for b in seen], rows(s)])
    r = call(f"/api/sessions/{s}/model", {"provider": "openrouter", "model": "third/one"}); seen.clear(); was = s; say(s, "quick hi"); s = after(s); used = [b["model"] for b in seen]; d = sqlite3.connect(f"file:{home}/nako.db?mode=ro", uri=True); picked = d.execute("select model from sessions where id=?", (s,)).fetchone()[0]; d.close(); say(s, "quick more"); idle(s)
    check("a model picked in the window moves the chat once, and the next message stays", "http" not in r and moved(was) and used == ["other/one", "third/one"] and picked == "third/one" and not moved(s) and seen[-1]["model"] == "third/one", [r, used, picked, rows(s)])
    away = call(f"/api/sessions/{s}/model", {"provider": "openrouter", "model": "fourth/one"}); back = call(f"/api/sessions/{s}/model", {"provider": "openrouter", "model": "third/one"}); seen.clear(); say(s, "quick hi"); idle(s)
    check("switching away and back before the next message keeps the chat where it is", "http" not in away and "http" not in back and not moved(s) and [b["model"] for b in seen] == ["third/one"], [away, back, [b["model"] for b in seen]])
    big, _ = new("quick hi"); idle(big); write("update sessions set provider='openrouter', model='claude-sonnet-5-5' where id=?", big); say(big, "halfway there"); idle(big); seen.clear(); say(big, "also this"); idle(big)
    check("a chat measured at half of a 1M window stays", not moved(big) and len(seen) == 1 and seen[0]["model"] == "claude-sonnet-5-5" and rows(big)[-1][1] == "Heard you", [len(seen), rows(big)])
    pick("gemini", "gemini-2.5-pro"); check("a picked model that can't run says so instead of switching", calls == [] and "No credentials configured" in rows(s)[-1][1], [calls, rows(s)[-1]])
    # The group, preset and thread tools.
    write("insert or replace into kv values('portal:model_presets', ?)", json.dumps([{"id": "p1", "name": "Coding", "pick": {"provider": "openrouter", "model": "made/up"}}]))
    SCRIPTS["[From"] = [[{"content": "Quick"}]]
    def use(s, *asked):
        """Has a chat make these calls. Answers what each gave."""
        SCRIPTS["usetools"] = [[{"tool_calls": [{"index": 0, "id": "u", "type": "function", "function": {"name": "tool_call", "arguments": json.dumps({"calls": [{"name": n, "arguments": a} for n, a in asked]})}}]}], [{"content": "Used"}]]
        say(s, "usetools now"); idle(s); v = json.loads([r[1] for r in rows(s) if r[0] == "tool"][-1]); return v["results"] if len(asked) > 1 else v.get("results", [v])
    lead, _ = new("quick lead"); idle(lead); helper, _ = new("quick helper"); idle(helper); open(home + "/local-url", "w").write(f"http://127.0.0.1:{local}\n")
    groups = [("group_create", {"name": "Work \u00e9 x", "color": "blue", "goal": "ship it", "lead_session": lead}), ("group_add", {"group": "Made", "create": True, "color": "red", "sessions": [helper]}), ("group_add", {"group": "made", "create": True}), ("group_list", {}), ("group_overview", {"group": "Work \u00e9 x"}),
         ("group_update", {"group": "Made", "name": "Made up", "lead_session": helper, "goal": "g"}), ("group_update", {"group": "Made up", "lead_session": None, "goal": ""}), ("group_thread_update", {"task_state": "waiting", "summary": "on CI", "links": [{"label": "PR", "url": "https://x.example/1", "kind": "pr"}]}), ("group_thread_update", {"session": helper, "task_state": "done"}),
         ("group_overview", {"group": "Made up"}), ("group_thread_update", {"task_state": None, "summary": None, "links": []}), ("group_thread_update", {"session": helper, "task_state": None}), ("group_remove", {"sessions": [helper]}), ("group_remove", {}), ("group_overview", {"group": "nope"}), ("group_delete", {"group": "Made up"}), ("group_delete", {"group": "Work \u00e9 x"}), ("group_list", {})]
    invalid = [("group_thread_update", {"task_state": "nope"}), ("group_thread_update", {"summary": 5}), ("group_update", {"group": "g", "lead_session": 5}), ("group_create", {"name": "a", "color": "pink"}), ("group_create", {"name": ""}), ("group_thread_update", {"links": [{"label": "a"}]}), ("group_thread_update", {"links": [{"label": "a", "url": "ftp://x"}]}),
         ("spawn_thread", {"brief": "x", "preset": "  "}), ("spawn_thread", {"brief": "x", "reply_to": "email:x"}), ("spawn_thread", {"brief": "x", "rules": "r" * 4001}), ("spawn_thread", {})]
    presets = [("preset_manage", {"action": "list"}), ("preset_manage", {"action": "create", "name": "Extra", "instructions": "Be brief.", "pick": {"provider": "openrouter", "model": "made/up"}}), ("preset_manage", {"action": "edit", "preset": "extra", "name": "Extra 2", "pick": {"effort": "low"}}), ("preset_manage", {"action": "remove", "preset": "Extra 2"}), ("preset_manage", {"action": "remove", "preset": "nope"}), ("preset_manage", {"action": "create", "name": "Bad"}),
         ("preset_manage", {"action": "guess"})]
    results = use(lead, *groups)
    check("the renamed group can be read and both groups deleted", results[9]["group"]["name"] == "Made up" and [r["deleted"]["name"] for r in results[-3:-1]] == ["Made up", "Work é x"], results)
    errors = use(lead, *invalid)
    check("bad group and thread requests are refused", len(errors) == len(invalid) and all("error" in r for r in errors), errors)
    results = use(lead, *presets)
    check("a preset can be created, edited and removed only once", all("error" not in r for r in results[1:4]) and all("error" in r for r in results[4:]), results)
    r = use(lead, ("group_create", {"name": "a/b c"}), ("group_overview", {"group": "A/B c"}), ("group_update", {"group": "a/b c", "name": "d/e"}), ("group_delete", {"group": "d/e"}), ("group_delete", {"group": "d/e"}))
    check("a group with a slash in its name can be read, changed and deleted", r[1].get("group", {}).get("name") == "a/b c" and r[2].get("name") == "d/e" and r[3].get("deleted", {}).get("name") == "d/e" and r[4] == {"error": 'No group called "d/e"'}, r)

    def about(s): return one("select title, archived, cwd, account_id, chat_id from sessions where id=?", s)
    def one(q, *a): d = sqlite3.connect(f"file:{home}/nako.db?mode=ro", uri=True); r = d.execute(q, a).fetchone(); d.close(); return r
    def task(s): r = one("select value from kv where key=?", "task_origin:" + s); return r and json.loads(r[0])
    r = use(lead, ("spawn_thread", {"brief": "quick job for you", "preset": "coding", "title": "A helper", "cwd": top + "/w"}))[0]; kid = r.get("session_id", ""); until("the new thread", lambda: rows(kid) and rows(kid)[-1][1] == "Quick"); sent = one("select content, sender_type, sender_id from messages where session_id=? and role='user' order by id limit 1", kid) or ["", "", ""]; row = about(kid) or [None] * 5
    check("a chat starts a working thread that knows who sent it", list(r) == ["session_id"] and row[:4] == ("A helper", 0, top + "/w", "default") and sent[0].endswith("quick job for you") and "[From another thread" in sent[0] and sent[1:] == ("thread", lead) and one("select value from kv where key=?", f"yolo:portal:default:{row[4]}") == ("1",), [r, row, sent])
    r = use(lead, ("spawn_thread", {"brief": "quick more", "to": kid}))[0]; idle(kid); check("a follow-up goes to the same thread", r == {"session_id": kid} and [x[1] for x in rows(kid) if x[0] == "user"][-1].endswith("quick more"), [r, rows(kid)])
    r = use(lead, ("spawn_thread", {"brief": "quick a", "preset": "Coding", "title": "slack one", "reply_to": "slack:C1:1.0", "rules": "keep it short"}), ("spawn_thread", {"brief": "quick b", "preset": "Coding", "title": "Re-review api#1"}), ("spawn_thread", {"brief": "quick c", "preset": "Coding", "title": "review shown", "archived": False}))
    kids = [x.get("session_id", "") for x in r]; [idle(k) for k in kids]
    check("work for Slack and reviews start out of sight unless told otherwise, and a request's chat and rules are kept", [(about(k) or [0, None])[1] for k in kids] == [1, 1, 0] and task(kids[0]) == {"replyTo": "slack:C1:1.0", "rules": "keep it short", "requester": "owner"} and task(kids[1]) is None, [r, [about(k) for k in kids], task(kids[0])])
    r = use(lead, ("spawn_thread", {"brief": "quick d", "to": kids[0], "reply_to": "slack:C2:2.0"}), ("spawn_thread", {"brief": "quick e", "to": kids[0], "reply_to": "slack:C1:1.0"})); idle(kids[0])
    check("a thread isn't given another request's work, and keeps its rules on a follow-up", r[0] == {"error": f"Thread {kids[0]} works for slack:C1:1.0, not slack:C2:2.0; start a new thread for this request"} and r[1] == {"session_id": kids[0]} and task(kids[0])["rules"] == "keep it short" and not any("quick d" in str(x[1]) for x in rows(kids[0])), [r, task(kids[0])])
    write("insert into sessions(id, source, chat_id, user_id, account_id, started_at) values('annthread', 'portal', 'annthread', 'member', 'ann', 1)"); count = one("select count(*) from sessions")
    r = use(lead, *[("spawn_thread", a) for a in ({"brief": "/handoff", "to": kid}, {"brief": "quick", "to": "nope"}, {"brief": "quick", "to": "annthread"}, {"brief": "quick"}, {"brief": "quick", "preset": "nope"}, {"brief": "quick", "preset": "Coding", "cwd": "/nowhere/at/all"})])
    check("a bad thread request starts nothing and says why", [x.get("error", "")[:44] for x in r[:4]] == ["Owner thread and text brief required", "No session nope", "Unknown thread", "Choose a preset for the new thread"] and "Unknown or ambiguous preset: nope" in r[4]["error"] and "Working directory does not exist" in r[5]["error"] and one("select count(*) from sessions") == count and one("select count(*) from messages where session_id='annthread'") == (0,), r)
    write("delete from sessions where id='annthread'"); write("delete from kv where key='portal:model_presets'"); [call(f"/api/sessions/{x}/delete", {}) for x in (lead, helper, kid, *kids)]

    # Findings handed back for a member's request become a reply in their chat, written by the team's model.
    team = {"slack": {"team_preset": "tp", "default_profile": {"team": "TEAM", "permissions": "read"}}, "modules": {"slack": {"enabled": True, "settings": {"my_account": "UOWNER"}}}, "model": {"provider": "openrouter", "default": "made/up"}}
    scope = "default:p1e32bf91993e13cc2947093a1c81a0d4"  # Saved scope for this team in the legacy Portal.
    for k, v in {"config:default": json.dumps(team), "portal:model_presets": json.dumps([{"id": "tp", "name": "Team", "pick": {"provider": "openai", "model": "team-model", "effort": "low"}}]), "portal:role:ann": "user", "portal:work-scope:member1": scope}.items(): write("insert or replace into kv values(?, ?)", k, v)
    write("insert into sessions(id, source, user_id, chat_id, started_at, last_activity_at, account_id, profile_name) values('member1', 'portal', 'member', 'thread', 1, 1, 'ann', 'ann')")
    def ask(id): write("insert into owner_requests(id, session_id, origin, requester, place, ask, created, decision, answered, handback, delivery) values(?, 'member1', ?, 'Ann', 'Portal', 'check the proof', 1, 'accept', 2, ?, 'compose')", id, json.dumps({"source": "portal", "chat": "thread", "user": "member", "account": "ann", "generation": None, "message": 1, "thread": None, "external": None}), json.dumps({"message": "print approved"}))
    def state(id): d = sqlite3.connect(f"file:{home}/nako.db?mode=ro", uri=True); r = d.execute("select delivery from owner_requests where id=?", (id,)).fetchone()[0]; d.close(); return r
    calls.clear(); seen.clear(); ask("r1"); s, _ = new("quick hi"); idle(s); until("the member's reply", lambda: state("r1") not in ("compose", "composing", "result"))
    replies = [b for b in seen if b["model"] == "team-model"]; got = [r[1] for r in rows("member1") if r[0] == "assistant"]
    check("a member gets the findings once, from the team's model", state("r1") == "sent" and got == ["Your poster is ready."] and len(replies) == 1 and not replies[0].get("tools") and "print approved" in json.dumps(replies[0]) and ("/openai/responses", "Bearer fake-openai") in calls, [state("r1"), got, calls, replies])
    # A signed-in member's turn, with the team's model changed in the middle of it.
    write("insert or replace into kv values('portal:model_presets', ?)", json.dumps([{"id": i, "name": i, "pick": {"provider": "openai", "model": m, "effort": "low"}} for i, m in (("tp", "team-model"), ("other", "other-model"))])); write("insert or replace into kv values('portal:work-scope:member2', ?)", scope)
    write("insert into sessions(id, source, user_id, chat_id, started_at, last_activity_at, account_id, profile_name) values('member2', 'portal', 'member', 'crates', 1, 1, 'ann', 'ann')")
    p = sqlite3.connect(home + "/portal.db", timeout=10); p.execute("insert into members(profile, name, role, status) values('ann', 'ann', 'user', 'active')"); p.execute("insert into member_credentials(id, cose_key, sign_count, label, created_at, profile) values(x'01', x'00', 0, 'x', 1, 'ann')")
    p.execute("insert into logins values(?, x'01', 1, ?)", (hashlib.sha256(b"login-ann").hexdigest(), time.time() + 9999)); p.commit(); p.close(); seen.clear()
    said = urllib.request.urlopen(urllib.request.Request(f"http://127.0.0.1:{port}/api/sessions/member2/messages", form("count the crates")[0], {"content-type": form("")[1], "origin": f"http://127.0.0.1:{port}", "cookie": "portal=login-ann"}), timeout=10).status
    crates = lambda: [b["model"] for b in seen if "count the crates" in json.dumps(b.get("input"))]; until("the member's turn", crates); write("insert or replace into kv values('config:default', ?)", json.dumps({**team, "slack": {**team["slack"], "team_preset": "other"}}))
    until("the member's answer", lambda: [r for r in rows("member2") if r[0] == "assistant"]); time.sleep(3); got = [r[1] for r in rows("member2") if r[0] == "assistant"]
    check("a member's turn goes on with a team model changed in the middle of it, and answers once", said == 200 and got == ["Counted by other-model"] and crates() == ["team-model", "other-model"], [said, got, crates(), open(top + "/log2").read()[-600:]]); write("insert or replace into kv values('config:default', ?)", json.dumps(team))
    # A stop lets a running command finish, and its chat goes on after the next start. A second signal or the time limit ends a stuck one.
    def stop_and_go(text, mark, limit, signals, answer):
        global srv
        srv.send_signal(signal.SIGTERM); srv.wait(30); proxy = f"http://127.0.0.1:{model.server_port}"; go = lambda t: subprocess.Popen([sys.argv[1]], env={**env, "NAKO_DRAIN_TIMEOUT_S": t, "NAKO_BLOOD_PROVIDER_PROXY": proxy}, cwd=top + "/w", stderr=open(top + "/log2", "w"))
        srv = go(limit); until("a server that waits", up); s, _ = new(text); until("its command", lambda: os.path.exists(top + mark)); t = time.time(); srv.send_signal(signal.SIGTERM)
        if signals == 2: time.sleep(1.5); early = srv.poll(); srv.send_signal(signal.SIGTERM)
        else: early = None
        code = srv.wait(30); took = time.time() - t; said = open(top + mark).read(); before = rows(s)[-1]; srv = go("0"); until("the next server", up); until("the answer after the stop", lambda: rows(s)[-1][1] == answer); idle(s); time.sleep(1)
        return code, early, took, said, before, [r[1] for r in rows(s) if r[0] == "assistant" and r[1]], open(top + mark).read()
    code, early, took, said, before, got, after = stop_and_go("finish the job", "/fin", "20", 1, "Finished it")
    check("a stop waits for a running command, and the chat goes on once after the next start", code == 0 and 1.5 < took < 12 and said == after == "began\nended\n" and before[0] == "tool" and before[2] is None and got == ["Finished it"], [code, took, said, before, got, after])
    code, early, took, said, before, got, after = stop_and_go("stuck job", "/stk", "20", 2, "Unstuck")
    check("a second signal ends a stuck command, which isn't run again", code == 0 and early is None and took < 10 and said == after == "began\n" and "stopped because Nako restarted" in before[1] and got == ["Unstuck"], [code, early, took, said, before, got, after]); os.remove(top + "/stk")
    code, early, took, said, before, got, after = stop_and_go("stuck again", "/stk", "2", 1, "Unstuck")
    check("so does the time limit", code == 0 and 1.5 < took < 10 and said == after == "began\n" and "stopped because Nako restarted" in before[1] and got == ["Unstuck"], [code, took, said, before, got, after]); calls.clear(); seen.clear()
    # The owner answers requests: accepting starts private work, and its result goes back to the member.
    def one(q, *a): d = sqlite3.connect(f"file:{home}/nako.db?mode=ro", uri=True); r = d.execute(q, a).fetchone(); d.close(); return r
    def opened(id): return one("select substr(key, 13) from kv where key like 'task_origin:%' and json_extract(value, '$.replyTo') like ?", "%:" + id)[0]
    def fn(name, **args): return {"tool_calls": [{"index": 0, "id": name, "type": "function", "function": {"name": name, "arguments": json.dumps(args)}}]}
    write("insert into messages(session_id, role, content, timestamp, sender_type, sender_id) values('member1', 'user', 'check the proof', 1, 'user', 'member')"); asked = one("select max(id) from messages where session_id='member1'")[0]
    def request(id, **o): write("insert into owner_requests(id, session_id, origin, requester, place, ask, created) values(?, 'member1', ?, 'Ann', 'Portal', 'check the proof', 1)", id, json.dumps({"source": "portal", "chat": "thread", "user": "member", "account": "ann", "generation": None, "message": asked, "thread": None, "external": None, **o}))
    def told(): return [r[1] for r in rows("member1") if r[0] == "assistant"]
    REPLY[:] = ["Approved for print."]; SCRIPTS["Request"] = [[fn("return_result", message="print approved")], [{"content": "Handed back"}]]
    request("a1"); seen.clear(); before = told(); r = call("/api/owner-requests/a1", {"decision": "accept", "text": ""}); until("the accepted request's reply", lambda: state("a1") == "sent"); s = opened("a1"); idle(s); work = next((b for b in seen if b["model"] == "made/up"), {"messages": [{"content": ""}]}); names = [t["function"]["name"] for t in work.get("tools", [])]
    check("accepting runs the work and sends its result back once", "reply_session" not in r and r["items"] and told()[len(before):] == ["✅ accepted, i’m on it", "Approved for print."] and rows(s)[-1][1] == "Handed back" and not any(x[3] == "delivery_check" for x in rows(s)), [r, told(), rows(s)])
    check("the work has its own rules and tools", "approved this one help request" in work["messages"][0]["content"] and "return_result" in names and not {"send_message", "spawn_thread", "slack_message"} & set(names), [work["messages"][0], names])
    check("a request is answered once", call("/api/owner-requests/a1", {"decision": "accept", "text": ""}).get("http") == 400)

    SCRIPTS["Request"] = [[{"content": "Forgot to hand it back"}]]; SCRIPTS["[The"] = [[fn("return_result", message="print approved")], [{"content": "NO_REPLY"}]]
    request("a2"); before = told(); call("/api/owner-requests/a2", {"decision": "accept", "text": ""}); until("the reminded result", lambda: state("a2") == "sent"); s = opened("a2"); idle(s)
    check("work that ends without a result is asked for it once", len([x for x in rows(s) if x[3] == "delivery_check"]) == 1 and len(told()) == len(before) + 2 and "original assistant" not in json.dumps(call(f"/api/sessions/{s}")["messages"]), rows(s))
    SCRIPTS["[The"] = [[{"content": "NO_REPLY"}]]; request("a3"); call("/api/owner-requests/a3", {"decision": "accept", "text": ""}); s = opened("a3"); idle(s); time.sleep(0.3)
    check("and only once", len([x for x in rows(s) if x[3] == "delivery_check"]) == 1 and one("select response, handback from owner_requests where id='a3'") == (None, None), rows(s))

    # The owner answers from a Portal chat. The words come from the owner's message, and one that names nobody decides nothing.
    def decision(id): return one("select decision, response from owner_requests where id=?", id)
    SCRIPTS["decline"] = SCRIPTS["accept"] = [[fn("owner_requests", action="answer")], [fn("owner_requests", action="answer")], [{"content": "Answered her"}]]; SCRIPTS["look"] = [[fn("owner_requests", action="answer")], [{"content": "Which one?"}]]
    write("update owner_requests set answered = 2, decision = coalesce(decision, 'decline')"); request("o1"); s, _ = new("look over what Ann wants"); idle(s); vague = decision("o1")
    before = told(); s, _ = new("decline Ann’s request and tell her we're closed today"); idle(s); until("the declined request", lambda: state("o1") == "sent"); out = [r[1] for r in rows(s) if r[0] == "tool"]
    check("the owner declines from a Portal chat, once and in the owner's words", vague == (None, None) and decision("o1") == ("decline", "we're closed today") and len(out) == 2 and "Recorded" in out[0] and "error" in out[1] and rows(s)[-1][1] == "Answered her" and "we're closed today" in told()[-1] and len(told()) == len(before) + 1, [vague, decision("o1"), out, told()])
    REPLY[:] = ["Approved for print."]; SCRIPTS["Request"] = [[fn("return_result", message="print approved")], [{"content": "Handed back"}]]
    request("o2"); s, _ = new("accept Ann’s request"); idle(s); until("the accepted work", lambda: state("o2") == "sent"); w = opened("o2"); idle(w)
    check("accepting from a Portal chat starts the private work", decision("o2")[0] == "accept" and rows(w)[-1][1] == "Handed back" and rows(s)[-1][1] == "Answered her", [decision("o2"), rows(w), rows(s)])

    request("p1"); before = told(); seen.clear(); r = call("/api/owner-requests/p1", {"decision": "reply", "text": "quick note", "private_reply": True}); s = r.get("reply_session"); idle(s)
    check("a private note opens a chat with no tools and tells nobody", not seen[-1].get("tools") and rows(s)[1][:2] == ("user", "quick note") and rows(s)[-1][1] == "Quick" and told() == before, [r, seen[-1], rows(s)])
    def instruct(id, text, *files): b, k = form(text, *files); return call(f"/api/owner-requests/{id}/instruction", b, k)
    SCRIPTS["direct"] = [[fn("send_to_requester", message="Come by at noon.")], [{"content": "Sent it"}]]
    request("i1"); before = told(); seen.clear(); r = instruct("i1", "direct them", (b"note.txt", b"text/plain", b"hi")); s = r.get("reply_session"); until("the direct reply", lambda: state("i1") == "sent"); idle(s)
    check("an instruction can send one message to the requester", told()[len(before):] == ["Come by at noon."] and rows(s)[-1][1] == "Sent it" and any("[attached: " in (x[1] or "") for x in rows(s)), [r, told(), rows(s)])
    request("x1", source="slack"); r = call("/api/owner-requests/x1", {"decision": "accept", "text": ""}); check("a request this server can't answer stays open", r.get("http") == 501 and one("select decision from owner_requests where id='x1'") == (None,), r)
    held = len(told())
    REPLY[:] = ["Half", 20, " more"]; seen.clear(); ask("r2"); s, _ = new("quick hi"); idle(s); until("the second reply to start", lambda: any(b["model"] == "team-model" for b in seen)); time.sleep(0.3)
    t = time.time(); srv.send_signal(signal.SIGTERM); code = srv.wait(30); check("it shuts down cleanly again, even while a reply is being written", code == 0 and time.time() - t < 5, [code, time.time() - t])
    check("half a reply is never sent, and it can be tried again", state("r2") == "composing" and len(told()) == held, [state("r2"), rows("member1")])

    # And with a Claude subscription: a fake `claude`, a made-up login, and a PATH that can't reach a real one.
    os.makedirs(top + "/bin"); os.makedirs(home + "/claude-logins/A"); json.dump({"claudeAiOauth": {"accessToken": "made-up"}}, open(home + "/claude-logins/A/.credentials.json", "w"))
    open(top + "/bin/claude", "w").write("#!" + os.path.realpath(sys.executable) + """ -I
import json, os, subprocess, sys, time
a = sys.argv[1:]; say = lambda v: print(json.dumps(v), flush=True); ev = lambda **e: say({"type": "stream_event", "event": e})
if "--model" not in a: print(json.dumps({"type": "control_response", "response": {"request_id": json.loads(sys.stdin.readline())["request_id"], "response": {"rate_limits": {}}}})); sys.exit()
msgs = []
for line in sys.stdin:
    f = json.loads(line); msgs.append(f["message"])
    if f.get("shouldQuery") is False: say({"type": "result", "num_turns": 0})
c = json.loads(a[a.index("--mcp-config") + 1])["mcpServers"]["nako"]
p = subprocess.run([c["command"], *c["args"]], input=json.dumps({"jsonrpc": "2.0", "id": 1, "method": "tools/list"}) + "\\n", capture_output=True, text=True, timeout=5)
names = [t["name"] for t in json.loads(p.stdout)["result"]["tools"]]; last = msgs[-1]["content"]; result = [b for b in last if b["type"] == "tool_result"]
ev(type="message_start", message={"usage": {"input_tokens": 5}})
if "hang" in json.dumps(last): ev(type="content_block_delta", index=0, delta={"type": "text_delta", "text": "Half"}); time.sleep(60)
if result: ev(type="content_block_delta", index=0, delta={"type": "text_delta", "text": "Got " + json.loads(result[0]["content"])["output"].strip()})
elif "terminal" in names:
    ev(type="content_block_start", index=0, content_block={"type": "tool_use", "id": "x", "name": "mcp__nako__terminal"}); ev(type="content_block_delta", index=0, delta={"type": "input_json_delta", "partial_json": json.dumps({"command": "echo from-nako"})}); ev(type="content_block_stop", index=0)
ev(type="message_stop"); say({"type": "result", "subtype": "success" if result else "error_max_turns"}); time.sleep(1)
"""); os.chmod(top + "/bin/claude", 0o755)
    d = sqlite3.connect(home + "/nako.db"); d.execute("insert or replace into kv values('config:default', ?)", (json.dumps({"model": {"provider": "claude-code", "default": "claude-opus-5-6"}}),)); d.commit(); d.close()
    path = top + "/bin:/usr/bin:/bin"; assert shutil.which("claude", path=path) == top + "/bin/claude" and not any(os.path.exists(p + "/claude") for p in ("/usr/bin", "/bin"))
    os.makedirs(top + "/tmp"); srv = subprocess.Popen([sys.argv[1]], env={**env, "PATH": path, "TMPDIR": top + "/tmp"}, cwd=top + "/w", stderr=open(top + "/log3", "w")); until("the third server", up); calls.clear()
    s, _ = new("use a tool"); idle(s); check("a Claude subscription turn runs Nako's own tool", rows(s)[-1][1] == "Got from-nako" and [r[0] for r in rows(s)] == ["user", "assistant", "tool", "assistant"], rows(s))
    d = sqlite3.connect(f"file:{home}/nako.db?mode=ro", uri=True); saved = d.execute("select count(*) from kv where key like 'claude_%' and key like ?", (f'%{s}%',)).fetchone()[0]; d.close(); check("the chat keeps its login and cache", saved == 2, saved)
    s, _ = new("hang please"); time.sleep(1.2); t = time.time(); call(f"/api/sessions/{s}/stop", {}); idle(s); check("stopping ends Claude at once", time.time() - t < 1 and rows(s)[-1][1:3] == ("Half", "interrupted"), rows(s))
    srv.send_signal(signal.SIGTERM); check("it leaves no Claude process or file behind", srv.wait(15) == 0 and os.listdir(top + "/tmp") == [] and subprocess.run(["pgrep", "-f", top + "/bin/claude"], capture_output=True).returncode == 1, os.listdir(top + "/tmp"))
    # And with Antigravity: a fake `agy` on the same kind of PATH.
    open(top + "/bin/agy", "w").write("#!" + os.path.realpath(sys.executable) + """ -I
import json, os, sys, time
log = open(sys.argv[0] + ".log", "a"); say = lambda v: print(json.dumps(v), flush=True)
up = lambda **u: say({"method": "session/update", "params": {"sessionId": "s", "update": u}})
text = lambda t: up(sessionUpdate="agent_message_chunk", content={"type": "text", "text": t}); end = lambda id: say({"id": id, "result": {"stopReason": "end_turn"}})
started = False; first = None; busy = False; done = False
read = {"kind": "read", "title": "Read file", "rawInput": {"path": "notes.txt"}}
def ask(i):
    kinds = ("allow_once", "reject_once") if i == 3 else ("allow_once", "allow_always", "reject_once")
    say({"id": 100 + i, "method": "session/request_permission", "params": {"sessionId": "s", "toolCall": {**read, "kind": "execute", "rawInput": {"CommandLine": "example"}} if i == 2 else read, "options": [{"kind": k, "optionId": k} for k in kinds]}})
for line in sys.stdin:
    m = json.loads(line); how = m.get("method"); id = m.get("id")
    if how == "initialize": say({"id": id, "result": {"agentInfo": {"name": "Antigravity ACP Server", "version": "1.5.31"}}})
    if how == "session/new": say({"id": id, "result": {"sessionId": "s", "models": {"currentModelId": "gem"}}})
    if how == "session/prompt":
        said = m["params"]["prompt"][-1]["text"]
        # Naming a chat runs in a process of its own, which the log leaves out.
        if "<chat>" in said: text("NONE"); end(id); continue
        if not started: started = True; print("start", file=log, flush=True)
        print(json.dumps(said), file=log, flush=True)
        if "four questions" in said: first = id; busy = True; done = False; ask(0)
        elif busy and "disconnect" in said: sys.exit()
        elif busy and "in line" in said and not done: say({"id": id, "error": {"message": "busy"}})
        elif busy and first: done = True; text("done"); end(first); end(id); first = None
        elif "urgent" in said and first: text("Heard it"); end(first); end(id); first = None
        elif "steer me" in said: first = id; text("Working")
        elif "please ask" in said:
            first = id; up(sessionUpdate="tool_call", toolCallId="1", kind="read", title="Read file", rawInput={"path": "notes.txt"})
            say({"id": 90, "method": "session/request_permission", "params": {"sessionId": "s", "toolCall": {"kind": "read", "title": "Read file", "rawInput": {"path": "notes.txt"}}, "options": [{"kind": k, "optionId": k} for k in ("allow_once", "allow_always", "reject_once")]}})
        else: text("Plain"); end(id)
    if id in (100, 101, 102, 103) and "result" in m:
        print(m["result"]["outcome"]["optionId"], file=log, flush=True)
        if id < 103: ask(id - 99)
        else: [up(sessionUpdate="tool_call", toolCallId="one", kind="read", title="Reading", status=x) for x in ("in_progress", "completed")]
    if id == 90 and "result" in m:
        how = m["result"]["outcome"]["optionId"]; up(sessionUpdate="tool_call_update", toolCallId="1", status="completed" if how == "allow_once" else "failed", rawOutput=how); text("Got " + how); end(first); first = None
"""); os.chmod(top + "/bin/agy", 0o755); assert shutil.which("agy", path=path) == top + "/bin/agy" and not any(os.path.exists(p + "/agy") for p in ("/usr/bin", "/bin"))
    open(top + "/w/notes.txt", "w").write("made up"); write("insert or replace into kv values('config:default', ?)", json.dumps({"model": {"provider": "antigravity", "default": "gem"}}))
    srv = subprocess.Popen([sys.argv[1]], env={**env, "PATH": path, "TMPDIR": top + "/tmp"}, cwd=top + "/w", stderr=open(top + "/log4", "w")); until("the fourth server", up)
    def question(s): return until("a question", lambda: call(f"/api/sessions/{s}").get("requests"))
    def reply(q, choice): return call(f"/api/requests/{q['id']}", {"result": {"choice": choice}})
    s, _ = new("please ask"); q = question(s)[0]
    check("Antigravity's question reaches the chat", q["method"] == "approval" and q["params"] == {"description": "Read file", "command": '{"path":"notes.txt"}', "choices": ["once", "thread_read", "deny"]}, q)
    bad_pick = reply(q, "always"); good = reply(q, "thread_read"); idle(s); r = rows(s)
    check("an answer lets the tool run, and only an offered one counts", bad_pick.get("http") == 400 and good == {"ok": True} and [a[0] for a in r] == ["user", "assistant", "tool", "assistant"] and r[-1][1] == "Got allow_once", [bad_pick, good, r])
    check("an answered question is closed", reply(q, "once").get("http") == 400 and not call(f"/api/sessions/{s}")["requests"])
    say(s, "please ask again"); idle(s); check("an unchanged file isn't asked about twice, in the same process", rows(s)[-1][1] == "Got allow_once" and open(top + "/bin/agy.log").read().count("start") == 1, rows(s))
    prompts = [x for x in open(top + "/bin/agy.log").read().splitlines() if x.startswith('"')]; check("a kept session is sent only the new message", len(prompts) == 2 and "please ask again" in prompts[1] and prompts[1].count("please ask") == 1 and "Got allow_once" not in prompts[1], prompts)
    open(top + "/w/notes.txt", "a").write("more"); say(s, "please ask again"); q = question(s)[0]; reply(q, "deny"); idle(s); check("a changed file is asked about, and deny is passed on", rows(s)[-1][1] == "Got reject_once" and rows(s)[-2][2] == "tool_error", rows(s))
    s, _ = new("please ask"); q = question(s)[0]; t = time.time(); call(f"/api/sessions/{s}/stop", {}); idle(s); took = time.time() - t
    check("stopping ends the question", took < 1.5 and not call(f"/api/sessions/{s}")["requests"] and reply(q, "once").get("http") == 400 and "interrupted" in rows(s)[-1][1], [took, rows(s)])
    d = sqlite3.connect(f"file:{home}/nako.db?mode=ro", uri=True); chat_id = d.execute("select chat_id from sessions where id=?", (s,)).fetchone()[0]; d.close()
    write("insert or replace into kv values(?, '1')", "yolo:portal:default:" + chat_id); say(s, "please ask"); idle(s); check("a chat set to approve everything never asks", rows(s)[-1][1] == "Got allow_once", rows(s))
    s, _ = new("steer me"); time.sleep(0.7); a = say(s, "wait here"); b = say(s, "urgent now"); send = lambda q, at=0: call(f"/api/sessions/{s}/send-now", {"id": q["id"], "timestamp": q["timestamp"] + at})
    wrong = send(b, -1); sent = send(b); idle(s); r = [(x[1], x[3]) for x in rows(s)]
    check("send now reaches the running reply, and the other message waits", wrong.get("http") == 409 and sent == {"ok": True} and r == [("steer me", None), ("urgent now", "steer"), ("WorkingHeard it", None), ("wait here", "steer"), ("Plain", None)], [wrong, sent, r])
    # Four questions, then one of two waiting messages sent into the running reply.
    heard = lambda: open(top + "/bin/agy.log").read().splitlines(); offered = []
    def answer_all(s, first, rest, n=4):
        """Answers each question as it comes, until the fake has heard `n` answers."""
        base = len([x for x in heard() if x in ("allow_once", "reject_once")]); told = set()
        def step():
            for q in call(f"/api/sessions/{s}").get("requests") or []:
                if q["id"] not in told: told.add(q["id"]); offered.append(q["params"]["choices"]); reply(q, first if len(told) == 1 else rest)
            return len([x for x in heard() if x in ("allow_once", "reject_once")]) - base >= n
        until("every answer", step)
    s, _ = new("four questions"); question(s); a = say(s, "wait in line"); b, k = form("urgent file", (b"demo.txt", b"text/plain", b"saved")); b = call(f"/api/sessions/{s}/messages", b, k)
    asking = send(b); answer_all(s, "thread_read", "deny"); time.sleep(0.4); answers = [x for x in heard() if x in ("allow_once", "reject_once")][-4:]
    refused = [send(b, -1), send(a)]; time.sleep(0.4); line = [q["id"] for q in call(f"/api/sessions/{s}")["queued"]]; both = [None, None]
    def race(i): both[i] = send(b)
    ts = [threading.Thread(target=race, args=(i,)) for i in (0, 1)]; [t.start() for t in ts]; [t.join() for t in ts]; idle(s); steers = [x[1] for x in rows(s) if x[3] == "steer"]; got = heard()
    check("an exact read is asked about once in a thread, and other questions every time", offered == [["once", "thread_read", "deny"], ["once", "deny"], ["once", "deny"]] and answers == ["allow_once", "allow_once", "reject_once", "reject_once"], [offered, answers])
    check("a waiting message is sent only once nothing is asked, and only the chosen one", [x.get("http") for x in (asking, *refused)] == [409] * 3 and line == [a["id"], b["id"]], [asking, refused, line])
    check("sent twice at once it arrives once, with its file, and the other follows after the reply", sorted(x.get("http", 200) for x in both) == [200, 409] and len(steers) == 2 and "demo.txt" in steers[0] and steers[1] == "wait in line" and sum("urgent file" in x for x in got) == 1 and any("demo.txt" in x for x in got) and got[-1].endswith('wait in line"'), [both, steers, got[-6:]])
    s2, _ = new("four questions"); offered.clear(); answer_all(s2, "deny", "deny"); time.sleep(0.4); answers = [x for x in heard() if x in ("allow_once", "reject_once")][-4:]
    check("another thread is asked about the same file again", offered[0] == ["once", "thread_read", "deny"] and answers == ["reject_once"] * 4, [offered, answers])
    c = say(s2, "disconnect"); lost = [call(f"/api/sessions/{x}/send-now", {"id": c["id"], "timestamp": c["timestamp"]}) for x in (s, s2)]; idle(s2)
    d = sqlite3.connect(f"file:{home}/nako.db?mode=ro", uri=True); kept = d.execute("select active, content from messages where session_id=? and role='user' and content like '%disconnect%'", (s2,)).fetchall(); d.close()
    check("a message lost with the connection is kept as unconfirmed, and never sent from another chat", [x.get("http") for x in lost] == [409] * 2 and kept == [(0, "[Delivery unconfirmed] disconnect")], [lost, kept, rows(s2)])
    write("insert or replace into kv values('config:default', ?)", json.dumps({**team, "model": {"provider": "antigravity", "default": "gem"}})); starts = open(top + "/bin/agy.log").read().count("start")
    request("g1"); call("/api/owner-requests/g1", {"decision": "accept", "text": ""}); s = opened("g1"); until("the refusal", lambda: rows(s)[-1][0] == "assistant", 5); idle(s)
    check("work on a coworker's request says it needs another model", "Pick another model" in rows(s)[-1][1] and state("g1") != "sent" and open(top + "/bin/agy.log").read().count("start") == starts, [state("g1"), rows(s)])
    s, _ = new("steer me"); time.sleep(0.5); t = time.time(); srv.send_signal(signal.SIGTERM); code = srv.wait(15)
    check("it leaves no Antigravity process or file behind", code == 0 and time.time() - t < 8 and os.listdir(top + "/tmp") == [] and subprocess.run(["pgrep", "-f", top + "/bin/agy"], capture_output=True).returncode == 1, [code, time.time() - t, os.listdir(top + "/tmp"), open(top + "/log4").read()])
finally:
    if srv.poll() is None: srv.kill()
    shutil.rmtree(top, ignore_errors=True)
print(bad, "wrong"); sys.exit(bool(bad))
