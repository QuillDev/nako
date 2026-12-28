"""Runs the built server against a fake Slack, Discord and model on this machine: python3 connectors.py <server binary>. Every person and token is made up."""
import os, sys; sys.path.insert(0, os.path.dirname(os.path.abspath(__file__))); import offline
import base64, hashlib, http.server, urllib.error, json, os, re, signal, socket, sqlite3, struct, subprocess, sys, tempfile, threading, time, urllib.parse, urllib.request
top = tempfile.mkdtemp(prefix="nako-connectors-"); home = top + "/home"; os.makedirs(home); os.makedirs(top + "/w")
OWNER = "123456789012345678"; bad = 0; asked = []; slack = []; discord = []; socks = {}; frames = {"slack": [], "discord": []}; lock = threading.Lock()
def fn(name, /, **args): return {"call": name, "args": args}
def via(name, /, **args): return fn("tool_call", calls=[{"name": name, "arguments": args}])
# Chosen by the newest message with a marker, the first listed winning when it has several; the round is how many tool results follow it.
SCRIPTS = {
  "Print it first": [fn("send_to_requester", message="Printed for you."), "Sent it"],
  "Request from": [fn("return_result", message="print approved"), "Handed back"],
  "zcount": ["42 orders"], "zdiscord": ["7 parcels"], "zslow": [25],
  "zsheet": [fn("request_owner_help", offered=False, question="Can I open the sheet?"), "Asked the owner."],
  "zpost": [via("send_message", target="slack:C2:55.1", message="Posted **elsewhere**"), "Posted it."],
  "zacross": [via("send_message", target="discord:105", message="Hello Discord"), "Crossed over."],
  "zinbox": [via("send_message", target="portal:inbox", message="Note for later"), "Noted."],
  "zmeslack": [via("send_message", target="slack:me", message="private slack"), "Told you in Slack."], "zmediscord": [via("send_message", target="discord:me", message="private discord"), "Told you in Discord."],
  "zfile": [via("send_message", target="slack:C2", message="See this", media_files=[top + "/chart.png"]), "Sent the file."], "zdfile": [via("send_message", target="discord:105", message="See this", media_files=[top + "/chart.png"]), "Sent it there."],
  "znofile": [via("send_message", target="slack:C2", message="See this", media_files=["/nope/a.png"]), "No file."],
  "zread": ["Read your files."], "zmine": ["Read them, boss."], "zdread": ["Read it there."], "zforward": [fn("request_owner_help", offered=False, question="Can I print this?"), "Forwarded it."],
  "zfetch": [fn("tool_call", calls=[{"name": "slack_file_download", "arguments": {"file": f}} for f in ("F40", "https://files.slack.com/files-pri/TEAM-F40/download/plan.txt", "https://example.com/x.txt", "https://files.slack.com/files-pri/../../slack/auth.test")]), "Fetched it."],
  "zedit": [via("slack_message", action="edit", target="slack:C2", ts="900.7", message="Fixed **now**"), "Edited it."],
  "zdelete": [via("slack_message", action="delete", target="slack:C2:55.1", ts="900.8"), "Deleted it."],
  "zlong": [via("slack_message", action="edit", target="slack:C2", ts="900.9", message="word " * 2000), "Too long."],
  "zlog": [via("message_log", platform="slack", channel="C1", text="zcount please"), "Read it."],
  "zfind": [fn("tool_call", calls=[{"name": "session_search", "arguments": a} for a in ({"query": "lantern"}, {"session_id": "oldchat"}, {"session_id": "annchat"})]), "Found it."],
  "zlook": [fn("search_context", query="lantern", sql="SELECT channel, place_id, text FROM context WHERE id IN (SELECT id FROM hits)"), "Looked it up."],
  "zsecret": [fn("secret_list"), fn("secret_share", name="DEMO"), via("secret_share", name="DEMO"), "Looked."],
  "zask": [fn("secret_request", name="NEW_KEY"), "Asked."],
  "zworker": [via("spawn_thread", brief="zdepot check", title="Depot"), "Sent a worker."], "zdepot": [fn("request_owner_help", offered=False, question="Can I look?"), "Route seven is open."], "Route seven": ["Shipment routed."],
  "zlazyworker": [via("spawn_thread", brief="zlate check"), "Sent a slow one."], "zlate": [4, "never"],
  "zbadworker": [fn("tool_call", calls=[{"name": "spawn_thread", "arguments": a} for a in ({"brief": "/stop"}, {"brief": "zdepot", "reply_to": "slack:C2:1.1"}, {"brief": "zdepot", "to": "oldchat"}, {"brief": "zdepot", "to": "nope"})]), "All refused."],
  "zjob": [fn("terminal", command="sleep 2; echo crate nine; exit 3", background=True), "Started it."], "exited with code 3": ["The crate is late."],
  "zquietjob": [fn("terminal", command="sleep 1; exit 3", background=True, notify=False), "Started quietly."],
  "zgroups": [via("group_list"), via("spawn_thread", brief="zcount please", preset="Team"), "Grouped."],
  "zkit": [fn("tool_call", calls=[{"name": n, "arguments": a} for n, a in (("session_search", {"session_id": "oldchat"}), ("secret_list", {}), ("secret_share", {"name": "DEMO"}), ("mcp_signin", {"action": "start", "server": "nowhere"}))]),
    fn("vision_analyze", image_url="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="), "Used them."],
  "zcron": [via("cronjob_manage", action="create", name="tidy", prompt="tidy up", preset="Team", schedule="0 9 * * 1", timezone="Asia/Kolkata"), "Scheduled it."],
  **{f"zrun {id}": [via("cronjob_manage", action="run", job_id=id), f"Ran {id}."] for id in ("toslack", "tothread", "todiscord", "agent", "finder", "looker")},
  "accept Mira": [fn("owner_requests", action="answer"), "Accepted it."],
}
# What each Slack method can't do without. Slack ignores a JSON body on the ones in FORM.
NEEDS = {"auth.test": [], "apps.connections.open": [], "users.info": ["user"], "conversations.open": ["users"], "conversations.info": ["channel"], "conversations.members": ["channel"], "conversations.history": ["channel"],
  "conversations.replies": ["channel", "ts"], "chat.postMessage": ["channel"], "chat.update": ["channel", "ts"], "chat.delete": ["channel", "ts"], "files.getUploadURLExternal": ["filename", "length"], "files.completeUploadExternal": ["channel_id"], "files.info": ["file"], "reactions.add": ["channel", "timestamp", "name"], "reactions.remove": ["channel", "timestamp", "name"]}
uploads = []; forms = []; fetched = []; held = {}
FORM = {"files.getUploadURLExternal", "files.info", "users.info", "conversations.info", "conversations.members", "conversations.history", "conversations.replies"}
SHAPES = {"filename": r"[^/]+", "length": r"[1-9]\d*", "channel_id": r"[CDG][A-Z0-9]+", "file": r"F[A-Z0-9]+", "channel": r"[CDG][A-Z0-9]+", "user": r"[UW][A-Z0-9]+", "users": r"[UW][A-Z0-9]+", "limit": r"[1-9]\d{0,2}", "name": r"[a-z0-9_+-]+", **dict.fromkeys(["ts", "thread_ts", "timestamp", "latest", "oldest"], r"\d{1,12}\.\d{1,6}")}
left = set(); rejected = []; said_there = {}; lookups = []; history = {}; judged = []; went = []; slow_posts = set(); discord_eyes = []
def slack_fault(method, kind, raw):
    """The body Slack would read, and its error for a call it would turn down."""
    form = kind.startswith("application/x-www-form-urlencoded")
    try: body = dict(urllib.parse.parse_qsl(raw, keep_blank_values=True)) if form else json.loads(raw or "{}")
    except ValueError: return {}, "invalid_json"
    if method not in NEEDS: return body, "unknown_method"
    if method in FORM and not form: return {}, "invalid_arguments"
    for k in [*NEEDS[method], *(k for k in SHAPES if k in body)]:
        if not re.fullmatch(SHAPES[k], str(body.get(k, ""))): return body, "channel_not_found" if k == "channel" and body.get(k) else "invalid_arguments"
    if method in ("chat.postMessage", "chat.update") and not body.get("text") and not body.get("blocks"): return body, "no_text"
    return body, None
def discord_fault(place, kind, raw):
    """The body Discord would read, and its status for a message it would turn down."""
    try: body = json.loads(raw)
    except ValueError: return {}, 400
    said = body.get("content"); under = (body.get("message_reference") or {"message_id": "1"}).get("message_id")
    if place not in ("101", "102", "105", "106", "108"): return body, 404
    return body, None if kind.startswith("application/json") and isinstance(said, str) and 0 < len(said) <= 2000 and re.fullmatch(r"\d+", str(under)) else 400
class H(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    def log_message(self, *a): pass
    def answer(self, v, code=200):
        raw = b"" if v is None else json.dumps(v).encode(); self.send_response(code); self.send_header("content-type", "application/json"); self.send_header("content-length", str(len(raw))); self.end_headers(); self.wfile.write(raw)
    def do_GET(self):
        if self.headers.get("upgrade", "").lower() == "websocket": return self.socket()
        if self.path.startswith(("/slack-files/", "/discord-files/")):
            fetched.append((self.path, self.headers.get("authorization"))); raw = held.get(self.path)
            self.send_response(200 if raw else 404); self.send_header("content-length", str(len(raw or b""))); self.end_headers(); self.wfile.write(raw or b""); return
        if self.path == "/discord/channels/106": return self.answer({"id": "106", "type": 1, "recipients": [{"id": "301", "username": "kit"}]})
        if self.path == "/discord/channels/107": return self.answer({"id": "107", "type": 3, "recipients": [{"id": "302", "username": "lou"}, {"id": "202", "username": "sky"}]})
        if self.path == "/discord/channels/102": return self.answer({"id": "102", "type": 1, "recipients": [{"id": OWNER, "username": "alex"}]})
        if self.path == "/discord/channels/101": return self.answer({"id": "101", "type": 1, "recipients": [{"id": "202", "username": "sky"}]})
        if m := re.fullmatch(r"/discord/channels/101/messages/(\d+)", self.path): return self.answer({"id": m[1], "content": said_there[m[1]]}) if m[1] in said_there else self.answer({"message": "Unknown"}, 404)
        if m := re.fullmatch(r"/discord/users/(\d+)", self.path): lookups.append(m[1]); return self.answer({"id": m[1], "username": "sky", "global_name": "Alex"} if m[1] == OWNER else {"id": m[1], "username": "sam", "bot": m[1] == "205"})
        rejected.append(("GET", self.path)); self.answer({"message": "Unknown"}, 404)
    def do_POST(self):
        raw = self.rfile.read(int(self.headers.get("content-length") or 0)); path = self.path.split("/")
        kind = self.headers.get("content-type") or ""
        if path[1] == "slack-files": uploads.append((self.path, raw, self.headers.get("authorization"))); return self.answer({"ok": True})
        if kind.startswith("multipart/form-data"): forms.append((path[3], raw)); return self.answer({"id": str(9500 + len(forms))})
        raw = raw.decode()
        if path[1] == "slack":
            body, fault = slack_fault(path[2], kind, raw)
            if fault: rejected.append((path[2], fault, raw)); return self.answer({"ok": False, "error": fault})
            return self.answer(self.slack(path[2], body))
        if path[1] == "discord":
            if re.fullmatch(r"/discord/channels/(101|102|105)/typing", self.path): return self.answer(None, 204)
            if self.path == "/discord/users/@me/channels": return self.answer({"id": {"301": "106", "303": "108"}.get(json.loads(raw).get("recipient_id"), "101"), "type": 1})
            body, fault = discord_fault(path[3], kind, raw) if re.fullmatch(r"/discord/channels/[^/]*/messages", self.path) else ({}, 404)
            if fault: rejected.append((self.path, fault, raw)); return self.answer({"message": "Invalid"}, fault)
            if body.get("content") in slow_posts: time.sleep(2)
            with lock: discord.append((self.headers["authorization"], path[3], body)); n = len(discord)
            return self.answer({"id": str(9000 + n)})
        with lock: went.append((self.path, self.headers.get("authorization"), json.loads(raw).get("model")))
        self.model(json.loads(raw))
    def eyes(self):
        m = re.fullmatch(r"/discord/channels/(101|102|105)/messages/(\d+)/reactions/%F0%9F%91%80/@me", self.path)
        if not m or self.headers.get("authorization") != "Bot fake-discord": rejected.append((self.command, self.path)); return self.answer({"message": "Unknown"}, 404)
        with lock: discord_eyes.append((self.command, m[2]))
        self.answer(None, 204)
    do_PUT = do_DELETE = eyes
    def slack(self, method, body):
        if method == "chat.postMessage" and body.get("text") in slow_posts: time.sleep(2)
        with lock: slack.append((method, body, self.headers["authorization"])); n = len(slack)
        if method == "users.info" and body.get("user") == "U999": return {"ok": False, "error": "user_not_found"}
        user = body.get("user") or body.get("users"); names = {"UMATE": "Mira Lee", "UOWNER": "Quinn"}
        return {"ok": True, **{
          "auth.test": {"team_id": "TEAM", "user_id": "UBOT", "bot_id": "BSELF"}, "apps.connections.open": {"url": f"ws://127.0.0.1:{port}/slack-socket"},
          "users.info": {"user": {"id": user, "name": "x", "real_name": names.get(user, "x"), "team_id": "TEAM", "is_bot": False, "deleted": False, "is_restricted": False, "is_ultra_restricted": False}},
          "conversations.open": {"channel": {"id": {"UOWNER": "D1", "UNEW": "D8", "UTAG": "D9", "ULINK": "D10"}.get(user, "D7")}},
          "conversations.info": {"channel": {"id": body.get("channel"), "is_member": True, "is_shared": False, "is_ext_shared": False, "is_im": False, "is_mpim": False, "is_private": True, "is_channel": True, "name": "room-" + str(body.get("channel")).lower()}},
          "conversations.members": {"members": [m for m in ("UOWNER", "UMATE", "UTAG") if m not in left]}, "conversations.history": {"messages": []}, "conversations.replies": {"messages": [{"ts": body.get("ts"), "text": history[body.get("ts")]}] if body.get("ts") in history else []},
          "files.getUploadURLExternal": {"upload_url": "https://files.slack.com/upload/v1/abc", "file_id": "F1"}, "files.info": {"file": {"name": "plan.txt", "url_private_download": "https://files.slack.com/files-pri/TEAM-F40/download/plan.txt", "shares": {"public": {"C2": [{"ts": "901.5"}]}}}},
          "chat.postMessage": {"ts": f"900.{n}"}}.get(method, {})}
    def model(self, body):
        with lock: asked.append(body)
        self.send_response(200); self.send_header("content-type", "text/event-stream"); self.send_header("connection", "close"); self.end_headers(); self.close_connection = True
        send = lambda kind, **e: (self.wfile.write(f"event: {kind}\ndata: {json.dumps({'type': kind, **e})}\n\n".encode()), self.wfile.flush())
        items = body["input"]; step = "Unexpected"
        if (body.get("instructions") or "").startswith("You are the judge") or "You are the judge who decides" in json.dumps(items): return self.verdict(body, send)
        if not body.get("tools"): step = "Approved for print."
        else:
            hits = [(i, -list(SCRIPTS).index(k), k) for i, m in enumerate(items) if m.get("role") == "user" for k in SCRIPTS if k in json.dumps(m, ensure_ascii=False)]
            if hits: at, _, k = max(hits); step = SCRIPTS[k][sum(m.get("type") == "function_call_output" for m in items[at:])]
        try:
            if isinstance(step, int): time.sleep(step); step = "Too late"
            if isinstance(step, tuple): time.sleep(step[0]); step = step[1]
            if isinstance(step, str): send("response.output_text.delta", output_index=0, content_index=0, delta=step)
            else:
                item = {"type": "function_call", "id": "fc1", "call_id": f"c{len(asked)}-{time.time_ns()}", "name": step["call"], "arguments": ""}; args = json.dumps(step["args"])
                send("response.output_item.added", output_index=0, item=item); send("response.function_call_arguments.delta", output_index=0, delta=args); send("response.output_item.done", output_index=0, item={**item, "arguments": args})
            send("response.completed", response={"status": "completed", "output": [], "usage": {"input_tokens": 1, "output_tokens": 1}})
        except (BrokenPipeError, ConnectionResetError): pass
    def verdict(self, body, send):
        """The judge skips lunch talk, and answers nonsense to anything about fog."""
        new = json.dumps(body["input"], ensure_ascii=False).split("[New message]")[-1]
        judged.append(body); said = "maybe" if "fog" in new else "SKIP\nchatter" if "lunch" in new else "RESPOND\nasks Nako"
        try:
            send("response.output_text.delta", output_index=0, content_index=0, delta=said)
            send("response.completed", response={"status": "completed", "output": [], "usage": {"input_tokens": 11, "output_tokens": 2}})
        except (BrokenPipeError, ConnectionResetError): pass
    def socket(self):
        name = self.path.split("?")[0].strip("/").split("-")[0]; key = base64.b64encode(hashlib.sha1((self.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode()).digest()).decode()
        self.wfile.write(f"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {key}\r\n\r\n".encode()); self.close_connection = True; socks[name] = self
        with lock: opened_now[name].append(self); most[name] = max(most[name], len(opened_now[name]))
        self.tell({"type": "hello"} if name == "slack" else {"op": 10, "d": {"heartbeat_interval": 41250}})
        try:
            while h := self.rfile.read(2):
                n = h[1] & 127
                if n == 126: n = struct.unpack(">H", self.rfile.read(2))[0]
                mask = self.rfile.read(4); d = bytes(b ^ mask[i % 4] for i, b in enumerate(self.rfile.read(n)))
                if h[0] & 15 == 8: self.wfile.write(bytes([0x88, 2]) + d[:2]); return
                if h[0] & 15 != 1: continue
                v = json.loads(d); frames[name].append(v)
                if v.get("op") == 2: self.tell({"op": 0, "s": 1, "t": "READY", "d": {"session_id": "S1", "resume_gateway_url": "wss://x", "user": {"id": "900"}}})
                if v.get("op") == 6: self.tell({"op": 0, "s": (v["d"].get("seq") or 0) + 1, "t": "RESUMED", "d": {}})
                if v.get("op") == 1: self.tell({"op": 11})
        except (OSError, ValueError): pass
        finally:
            with lock: opened_now[name].remove(self)
    def tell(self, v):
        d = json.dumps(v).encode(); self.wfile.write(bytes([0x81]) + (bytes([len(d)]) if len(d) < 126 else bytes([126]) + struct.pack(">H", len(d))) + d); self.wfile.flush()
opened_now = {"slack": [], "discord": []}; most = {"slack": 0, "discord": 0}
fake = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H); fake.daemon_threads = True; port = fake.server_port; threading.Thread(target=fake.serve_forever, daemon=True).start()
with socket.socket() as s: s.bind(("127.0.0.1", 0)); web = s.getsockname()[1]
base = f"http://127.0.0.1:{port}"
env = {"NAKO_DRAIN_TIMEOUT_S": "0", "NAKO_BLOOD_BACKGROUND": "1", "PATH": "/usr/bin:/bin", "HOME": top, "NAKO_BLOOD_PORT": str(web), "NAKO_BLOOD_DB": home + "/nako.db", "NAKO_BLOOD_TOKEN": "made-up", "NAKO_BLOOD_PROVIDER_PROXY": base}
on = {**env, "NAKO_BLOOD_CRON": "1", "NAKO_BLOOD_SLACK_API": base + "/slack", "NAKO_BLOOD_SLACK_FILES": base + "/slack-files", "NAKO_BLOOD_DISCORD_API": base + "/discord", "NAKO_BLOOD_DISCORD_FILES": base + "/discord-files", "NAKO_BLOOD_DISCORD_GATEWAY": f"ws://127.0.0.1:{port}/discord-socket"}
def check(what, ok, got=""):
    global bad
    if not ok: bad += 1
    print("ok   " if ok else "WRONG", what, "" if ok else json.dumps(got, default=str)[:1800])
def db(q, *a, write=False):
    d = sqlite3.connect(home + "/nako.db", timeout=10); r = d.execute(q, a).fetchall()
    if write: d.commit()
    d.close(); return r
def put(k, v): db("insert or replace into kv values(?, ?)", k, v if isinstance(v, str) else json.dumps(v), write=True)
def log(): return open(top + "/log").read()
def until(what, f, secs=15):
    end = time.time() + secs
    while time.time() < end:
        if v := f(): return v
        time.sleep(0.05)
    check("waited for " + what, False, [log()[-900:], [(m, b) for m, b, _ in slack if m == "chat.postMessage"], len(asked)]); return None
def up():
    try: urllib.request.urlopen(urllib.request.Request(f"http://127.0.0.1:{web}/api/me", headers={"authorization": "Bearer made-up"}), timeout=5); return True
    except OSError: return False
def start(e): return subprocess.Popen([sys.argv[1]], env=e, cwd=top + "/w", stderr=open(top + "/log", "w"))
def posts(): return [(b["channel"], b.get("thread_ts"), b["text"]) for m, b, _ in list(slack) if m == "chat.postMessage"]
count = 0
def say(user, channel, text, kind="channel"):
    global count
    count += 1; ts = f"{100 + count}.1"
    socks["slack"].tell({"type": "events_api", "envelope_id": f"e{count}", "payload": {"team_id": "TEAM", "event": {"type": "message", "channel_type": kind, "ts": ts, "user": user, "channel": channel, "text": text}}}); return ts
config = {"model": {"provider": "openai", "default": "owner-model"}, "slack": {"coworker_access": True, "team_preset": "tp", "default_profile": {"team": "TEAM", "permissions": "read"}},
  "modules": {"slack": {"enabled": True, "settings": {"my_account": "UOWNER"}}, "discord": {"enabled": True, "settings": {"my_account": OWNER}}}}
srv = None; finished = False
try:
    srv = start(on); until("the first server", up); time.sleep(0.5)
    check("proxies alone connect nothing while the modules are off", not slack and not socks, [slack, list(socks)]); srv.send_signal(signal.SIGTERM); srv.wait(15)
    for k, v in {"config:default": config, "portal:model_presets": [{"id": "tp", "name": "Team", "pick": {"provider": "openai", "model": "team-model", "effort": "low"}}], "access:default:slack-users": ["UOWNER", "UMATE"],
                 "access:default:slack-admins": ["UOWNER"], "access:default:discord-users": ["202"], "access:default:discord-owners": [OWNER]}.items(): put(k, v)
    srv = start(on); code = srv.wait(15); check("a missing token stops the server from starting", code != 0 and "SLACK_BOT_TOKEN" in log(), log())
    open(home + "/.env", "w").write("OPENAI_API_KEY=fake-openai\nSLACK_BOT_TOKEN=fake-bot\nSLACK_APP_TOKEN=fake-app\nDISCORD_BOT_TOKEN=fake-discord\n")
    srv = start({**on, "NAKO_BLOOD_SLACK_API": "http://192.0.2.1:80/slack"}); code = srv.wait(15); check("tokens never go to a proxy on another machine", code != 0 and "on this machine" in log(), log())
    srv = start(env); until("a server without proxies", up); time.sleep(0.5); check("without proxies nothing connects, even with both modules on", not slack and not socks, [slack, list(socks)]); srv.send_signal(signal.SIGTERM); srv.wait(15)

    srv = start(on); until("the server", up); until("both connections", lambda: "slack" in socks and any(f.get("op") in (2, 6) for f in frames["discord"])); time.sleep(0.3)
    check("each call carries its own token", {a for m, _, a in slack if m == "apps.connections.open"} == {"Bearer fake-app"} and {a for m, _, a in slack if m != "apps.connections.open"} == {"Bearer fake-bot"}, slack)
    # The gateway log before Nako has posted anywhere: seeded messages, one with a saved channel name.
    def web_get(path): return json.loads(urllib.request.urlopen(urllib.request.Request(f"http://127.0.0.1:{web}/api/{path}", headers={"authorization": "Bearer made-up"}), timeout=30).read())
    def seed(platform, channel, id, text): db("insert into platform_events(at, profile, platform, kind, channel, message_id, user_id, text, raw) values(?, 'default', ?, 'message', ?, ?, 'USEED', ?, ?)", time.time(), platform, channel, id, text, '{"guild_id":"1"}', write=True)
    def infos(): return [b["channel"] for m, b, _ in list(slack) if m == "conversations.info"]
    seed("slack", "C5", "5.1", "hey <@UBOT> look"); seed("slack", "C6", "6.1", "lunch?"); seed("discord", "101", "8001", "hey <@900> look"); put("gateway-channel:default:slack:C6", "#saved")
    told = {r["text"] for r in web_get("gateway/log?to=nako")["rows"]}; f = web_get("gateway/filters")
    check("before its first post, a mention of Nako is found on both platforms", told == {"hey <@UBOT> look", "hey <@900> look"} and sorted(b["user"] for b in f["bots"]) == ["900", "UBOT"], [told, f["bots"]])
    names = lambda f: {c["channel"]: c["name"] for c in f["channels"]}
    check("the log's pickers look up a missing channel name, and only that one", names(f) == {"C5": "#room-c5", "C6": "#saved", "101": "sky"} and infos() == ["C5"], [f, infos()])
    again = web_get("gateway/filters"); check("the name is saved, so it is asked for once and shown in the log", names(again) == names(f) and infos() == ["C5"] and {r["channel"]: r["channel_name"] for r in web_get("gateway/log")["rows"]} == names(f), [again, infos()])
    for i in range(30): seed("slack", f"CMANY{i:02}", f"{20 + i}.1", "hi")
    many = names(web_get("gateway/filters")); first = len(infos()) - 1; more = names(web_get("gateway/filters")); check("25 names are looked up per visit, and the rest on the next", first == 25 and sum(v is None for v in many.values()) == 5 and None not in more.values() and len(infos()) == 31, [first, many, len(infos())])
    seed("discord", "404", "8002", "gone"); bad_one = names(web_get("gateway/filters")); check("a channel the platform won't name stays without one", bad_one["404"] is None and db("select 1 from kv where key = 'gateway-channel:default:discord:404'") == [], bad_one); rejected.clear()
    db("delete from platform_events where user_id = 'USEED'", write=True)

    say("UMATE", "C1", "<@UBOT> zcount please"); until("the answer", lambda: any("42 orders" in t for _, _, t in posts()))
    check("a teammate in Slack is answered once, by the team's model", [p for p in posts() if "42" in p[2]] == [("C1", None, "42 orders")] and {b["model"] for b in asked} == {"team-model"} and {"envelope_id": "e1"} in frames["slack"], [posts(), [b["model"] for b in asked], frames["slack"]])

    at = len(slack); say("UMATE", "C1", "<@UBOT> zsheet open it"); until("the request", lambda: db("select 1 from owner_requests")); until("its answer", lambda: any("Asked the owner" in t for _, _, t in posts()))
    row = db("select requester, place, ask, decision from owner_requests"); check("a help request reaches the owner's inbox", len(row) == 1 and row[0][0] == "Mira Lee" and "zsheet open it" in row[0][2] and row[0][3] is None, row)
    asked.clear(); say("UOWNER", "D1", "accept Mira Lee’s request", "im"); until("the result", lambda: any("Approved for print" in t for _, _, t in posts()), 25)
    got = [t for c, _, t in posts() if c == "C1"][2:]; state = db("select decision, delivery from owner_requests")
    check("the owner accepts from Slack, and the notice and result go back once", got == ["✅ accepted, i’m on it", "Approved for print."] and until("it to settle", lambda: db("select delivery from owner_requests") == [("sent",)]), [got, state, posts()])
    work = [b for b in asked if any(t.get("name") == "return_result" for t in b.get("tools") or [])]; check("the work ran privately on the owner's model", {b["model"] for b in work} == {"owner-model"} and not any("Handed back" in t for _, _, t in posts()), [[b["model"] for b in asked], posts()])

    socks["discord"].tell({"op": 0, "s": 2, "t": "MESSAGE_CREATE", "d": {"id": "7001", "channel_id": "101", "content": "zdiscord today?", "author": {"id": "202", "username": "sky"}}}); until("the Discord answer", lambda: discord)
    until("the eyes to clear", lambda: ("DELETE", "7001") in discord_eyes); check("a Discord message carries the eyes until it is answered", discord_eyes == [("PUT", "7001"), ("DELETE", "7001")], discord_eyes)
    check("a teammate in Discord is answered once, under their message", len(discord) == 1 and discord[0][0] == "Bot fake-discord" and discord[0][1:2] == ("101",) and discord[0][2]["content"] == "7 parcels" and discord[0][2]["message_reference"]["message_id"] == "7001", discord)

    def answered(platform, id, user, reply, bot): return [tuple(x) for x in db("select kind, detail, coalesce(message_id, target_id), user_id from platform_events where platform = ? and (message_id = ? or (message_id is null and target_id = ?) or message_id = ?) order by id", platform, id, id, reply)] == [("message", None, id, user), ("decision", "turn", id, user), ("sent", None, reply, bot), ("decision", "replied", reply, None)]
    # Reactions, edits and deletes. Thumbs on Nako's own messages are votes, by people with access only.
    def since(id): return db("select kind, detail, coalesce(message_id, target_id), user_id from platform_events where id > ? order by id", id)
    def votes(platform): return db("select v.vote, v.voter, m.content from reply_votes v left join messages m on m.id = v.row_id where v.platform = ? order by v.voter", platform)
    def last(): return db("select max(id) from platform_events")[0][0]
    def event(**e): global count; count += 1; socks["slack"].tell({"type": "events_api", "envelope_id": f"r{count}", "payload": {"team_id": "TEAM", "event": e}})
    def react(kind, user, emoji, ts, author="UBOT", **more): event(type=kind, user=user, reaction=emoji, item_user=author, item={"type": "message", "channel": "C1", "ts": ts}, **more)
    reply = next(r[0] for r in db("select message_id from platform_events where platform = 'slack' and kind = 'sent' and text = '42 orders'"))
    until("the Slack answer to be logged", lambda: db("select 1 from platform_events where message_id = ? and detail = 'replied'", reply)); check("a Slack answer is logged as heard, taken, sent and replied", answered("slack", "101.1", "UMATE", reply, "UBOT"), db("select kind, detail, message_id, target_id, user_id from platform_events where platform = 'slack' order by id limit 8"))
    old = db("select session_id from reply_messages where platform = 'slack' and message_id = ?", reply)[0][0]
    db("insert into messages(session_id, role, content, timestamp) values(?, 'assistant', 'The replay finished with **0** mismatches', 1)", old, write=True)
    history.update({"50.1": "the replay finished with 0 mismatches", "60.1": "a human said this", "61.1": "!link ABCDE-FGHJK"}); until("the Discord answer to be logged", lambda: db("select 1 from platform_events where platform = 'discord' and detail = 'replied'")); at = last()
    def step(n): until(f"{n} log rows", lambda: len(since(at)) >= n)
    react("reaction_added", "UMATE", "+1::skin-tone-3", reply); step(1)
    react("reaction_added", "UOWNER", "-1", "50.1"); step(2)
    react("reaction_added", "UOWNER", "+1", "60.1", "UMATE"); step(3)
    react("reaction_added", "UMATE", "tada", reply); step(4); until("both votes", lambda: len(votes("slack")) == 2)
    want = [(1, "UMATE", "42 orders"), (-1, "UOWNER", "The replay finished with **0** mismatches")]
    check("thumbs on Nako's Slack replies are votes, on old replies too, and nothing else is", votes("slack") == want, votes("slack"))
    react("reaction_removed", "UOWNER", "+1", "50.1"); step(5); time.sleep(0.3); check("taking off the other thumb leaves a vote alone", votes("slack") == want, votes("slack"))
    react("reaction_removed", "UOWNER", "-1", "50.1"); step(6); until("the vote to go", lambda: votes("slack") == want[:1])
    react("reaction_added", "UMATE", "+1", "61.1"); step(7)
    react("reaction_added", "USTRANGER", "+1", reply); react("reaction_added", "UBOT", "+1", reply); react("reaction_added", "UMATE", "-1", reply, bot_id="B1"); react("reaction_added", "UMATE", "!link", reply)
    event(type="message", channel_type="channel", channel="C1", user="UMATE", text="lunch anyone", ts="2.1"); step(9)
    event(type="message", subtype="message_changed", channel="C1", message={"ts": "2.1", "user": "UMATE", "text": "lunch anyone?"}, previous_message={"ts": "2.1", "user": "UMATE"}); step(10)
    event(type="message", subtype="message_deleted", channel="C1", deleted_ts="2.1", previous_message={"ts": "2.1", "user": "UMATE"}); step(11)
    event(type="message", subtype="message_changed", channel="C1", message={"ts": reply, "user": "UBOT", "text": "42 orders!"}, previous_message={"ts": reply, "user": "UBOT"})
    event(type="message", subtype="message_changed", channel="C1", message={"ts": "3.1", "user": "USTRANGER", "text": "secret"}); react("reaction_added", "UOWNER", "rocket", reply); step(12); time.sleep(0.8)
    check("Slack reactions, edits and deletes are logged in order, and none by strangers, apps or Nako herself", since(at) == [("reaction_added", "+1::skin-tone-3", reply, "UMATE"), ("reaction_added", "-1", "50.1", "UOWNER"), ("reaction_added", "+1", "60.1", "UOWNER"), ("reaction_added", "tada", reply, "UMATE"),
      ("reaction_removed", "+1", "50.1", "UOWNER"), ("reaction_removed", "-1", "50.1", "UOWNER"), ("reaction_added", "+1", "61.1", "UMATE"), ("message", None, "2.1", "UMATE"), ("decision", "ignored", "2.1", "UMATE"), ("edited", None, "2.1", "UMATE"), ("deleted", None, "2.1", "UMATE"), ("reaction_added", "rocket", reply, "UOWNER")], since(at))
    check("no vote is saved on a message that held a link code, or for anyone else", votes("slack") == want[:1] and db("select voter_name from reply_votes") == [("Mira Lee",)], [votes("slack"), db("select voter, voter_name, text from reply_votes")])

    put("access:default:discord-users", ["202", "203", "204", "205"]); at = last(); seq = 10; reply = db("select message_id from platform_events where platform = 'discord' and kind = 'sent'")[0][0]; said_there[reply] = "7 parcels"
    check("and so is a Discord answer", answered("discord", "7001", "202", reply, "900"), db("select kind, detail, message_id, target_id, user_id from platform_events where platform = 'discord' order by id limit 8"))
    def tell(kind, **d): global count; count += 1; socks["discord"].tell({"op": 0, "s": 2 + count, "t": kind, "d": d})
    def thumb(user, emoji, added=True, author="900", named=True): tell("MESSAGE_REACTION_ADD" if added else "MESSAGE_REACTION_REMOVE", user_id=user, channel_id="101", message_id=reply, emoji={"name": emoji}, **({"message_author_id": author} if added else {}), **({"member": {"user": {"id": user, "username": "sam"}, "nick": "private nick"}} if named else {}))
    thumb("204", "👍"); step(1); thumb("203", "👎🏽", named=False); step(2); until("both Discord votes", lambda: len(votes("discord")) == 2)
    check("thumbs on Nako's Discord replies are votes, and an unnamed voter is looked up first", votes("discord") == [(-1, "203", "7 parcels"), (1, "204", "7 parcels")] and lookups == ["203"], [votes("discord"), lookups])
    thumb("900", "👍"); thumb("299", "👍"); thumb("205", "👍", named=False); thumb("202", "👍", author="202"); step(3)
    thumb("203", "👎🏽", added=False); step(4); until("the Discord vote to go", lambda: votes("discord") == [(1, "204", "7 parcels")]); thumb("204", "🐢"); step(5)
    tell("MESSAGE_CREATE", id="7101", channel_id="105", guild_id="1", content="private lunch", author={"id": "202", "username": "sky"}); step(6)
    tell("MESSAGE_UPDATE", id="7101", channel_id="105", guild_id="1", content="private lunch?", author={"id": "202", "username": "sky"}); step(7)
    tell("MESSAGE_UPDATE", id="7101", channel_id="105", embeds=[]); tell("MESSAGE_DELETE", id="7101", channel_id="105"); step(8); time.sleep(0.8)
    check("Discord reactions and deletes are logged in order, and none by strangers, bots or Nako herself", since(at) == [("reaction_added", "👍", reply, "204"), ("reaction_added", "👎🏽", reply, "203"), ("reaction_added", "👍", reply, "202"), ("reaction_removed", "👎🏽", reply, "203"), ("reaction_added", "🐢", reply, "204"),
      ("decision", "ignored", "7101", "202"), ("decision", "ignored", "7101", "202"), ("deleted", None, "7101", None)] and votes("discord") == [(1, "204", "7 parcels")], [since(at), votes("discord")])
    check("the log keeps no untagged words or extra fields", db("select 1 from platform_events where id > ? and (raw like '%nick%' or raw like '%private lunch%' or text like '%private lunch%')", at) == [])
    said_there["9500"] = "Nako link code: ABCDE-FGHJK"; at = last(); had = votes("discord"); tell("MESSAGE_REACTION_ADD", user_id="204", channel_id="101", message_id="9500", message_author_id="900", emoji={"name": "👍"}, member={"user": {"id": "204", "username": "sam"}}); step(1); time.sleep(0.8)
    check("a thumb on a message that holds a link code saves no vote, and the code isn't logged", votes("discord") == had and db("select 1 from reply_votes where message_id = '9500'") == [] and db("select 1 from platform_events where text like '%ABCDE%' or raw like '%ABCDE%'") == [], [votes("discord"), had])
    put("access:default:discord-users", ["202"])

    # Answered in Portal, so nothing in Slack says it is due.
    n = len(posts()); say("UMATE", "C1", "<@UBOT> zsheet once more"); until("the second request", lambda: db("select 1 from owner_requests where decision is null")); until("its answer", lambda: len(posts()) > n); time.sleep(1.5)
    id = db("select id from owner_requests where decision is null")[0][0]; n = len(posts()); t = time.time()
    urllib.request.urlopen(urllib.request.Request(f"http://127.0.0.1:{web}/api/owner-requests/{id}", json.dumps({"decision": "decline", "text": "Not this week."}).encode(), {"authorization": "Bearer made-up", "content-type": "application/json"}), timeout=10).read()
    until("the decline", lambda: len(posts()) > n); time.sleep(0.5); check("a decline in Portal reaches Slack within seconds, once", [p[2] for p in posts()[n:]] == ["Owner response: Declined.\nNot this week."] and time.time() - t < 5, [posts()[n:], time.time() - t])

    def portal(path, data, kind="application/json"):
        q = urllib.request.Request(f"http://127.0.0.1:{web}/api/owner-requests/{path}", data, {"authorization": "Bearer made-up", "content-type": kind})
        try: return urllib.request.urlopen(q, timeout=10).status
        except urllib.error.HTTPError as e: return e.code
    accept = json.dumps({"decision": "accept", "text": ""}).encode()
    for what, path, data, kind, reply in [("accepting", "", accept, "application/json", "Approved for print."), ("instructing on", "/instruction", b'--x\r\nContent-Disposition: form-data; name="text"\r\n\r\nPrint it first.\r\n--x--\r\n', "multipart/form-data; boundary=x", "Printed for you.")]:
        n = len(posts()); say("UMATE", "C1", "<@UBOT> zsheet from Portal"); until("a new request", lambda: db("select 1 from owner_requests where decision is null")); until("its answer", lambda: len(posts()) > n)
        id = db("select id from owner_requests where decision is null")[0][0]; n = len(posts()); code = portal(id + path, data, kind)
        until("the result", lambda: any(reply in t for _, _, t in posts()[n:]), 25); time.sleep(1.5); got = posts()[n:]
        check(f"{what} a Slack request in Portal sends the result back once", code == 200 and all(c == "C1" for c, _, _ in got) and sum(reply in t for _, _, t in got) == 1, [code, got])

    n = len(discord); socks["discord"].tell({"op": 0, "s": 3, "t": "MESSAGE_CREATE", "d": {"id": "7002", "channel_id": "101", "content": "zsheet from Discord", "author": {"id": "202", "username": "sky"}}})
    until("the Discord request", lambda: db("select 1 from owner_requests where decision is null")); until("its answer", lambda: len(discord) > n)
    id = db("select id from owner_requests where decision is null")[0][0]; n = len(discord); before = len(posts()); code = portal(id, accept)
    until("the Discord result", lambda: any(b["content"] == "Approved for print." for _, _, b in discord[n:]), 25); time.sleep(1.5); got = [(c, b["content"], (b.get("message_reference") or {}).get("message_id")) for _, c, b in discord[n:]]
    check("accepting a Discord request sends the notice and result back once, under the message that asked", code == 200 and got == [("101", "✅ accepted, i’m on it", "7002"), ("101", "Approved for print.", "7002")] and len(posts()) == before, [code, got, posts()[before:]])
    check("and it is settled", db("select decision, delivery from owner_requests where id = ?", id) == [("accept", "sent")], db("select decision, delivery from owner_requests where id = ?", id))

    def results(mark):
        """What the model was told by the tools in the newest turn with this marker."""
        for b in reversed(asked):
            items = b["input"]; at = [i for i, m in enumerate(items) if m.get("role") == "user" and mark in json.dumps(m)]
            out = [m["output"] for m in items[at[-1]:] if m.get("type") == "function_call_output"] if at else []
            if out: return json.dumps(out)
        return ""
    def run(mark, answer, user="UMATE", place="C1", kind="channel"):
        n = len(posts()); say(user, place, ("" if kind == "im" else "<@UBOT> ") + mark + " now", kind); until("the turn for " + mark, lambda: any(t == answer for _, _, t in posts()[n:])); time.sleep(0.3); return posts()[n:]
    got = run("zpost", "Posted it."); check("a teammate's turn posts to another Slack thread once, and the tool returns its id", got == [("C2", "55.1", "Posted *elsewhere*"), ("C1", None, "Posted it.")] and '900.' in results("zpost") and "error" not in results("zpost"), [got, results("zpost")])
    n = len(discord); run("zacross", "Crossed over."); got = [(c, b["content"]) for _, c, b in discord[n:]]; check("a Slack turn can post to a Discord channel, once", got == [("105", "Hello Discord")] and "error" not in results("zacross"), [got, results("zacross")])
    run("zinbox", "Noted.", "UOWNER", "D1", "im"); check("a note lands in the owner's Portal inbox", db("select m.role, m.content from messages m join sessions s on s.id = m.session_id where s.source = 'portal' and s.chat_id = 'inbox'") == [("assistant", "Note for later")], results("zinbox"))
    open(top + "/chart.png", "wb").write(b"\x89PNG chart"); run("zfile", "Sent the file."); shared = [b for m, b, _ in list(slack) if m == "files.completeUploadExternal"]
    check("a file reaches Slack once, with its words, and its address never gets the token", [(u[0], u[1], u[2]) for u in uploads] == [("/slack-files/upload/v1/abc", b"\x89PNG chart", None)] and shared == [{"files": [{"id": "F1", "title": "chart.png"}], "channel_id": "C2", "initial_comment": "See this"}] and "901.5" in results("zfile"), [uploads, shared, results("zfile")])
    run("zdfile", "Sent it there."); check("a file reaches Discord once, with its words", len(forms) == 1 and forms[0][0] == "105" and b"\x89PNG chart" in forms[0][1] and b'filename="chart.png"' in forms[0][1] and b"See this" in forms[0][1], [forms, results("zdfile")])
    got = run("znofile", "No file."); check("a message naming a missing file isn't sent", not any(c == "C2" for c, _, _ in got) and "Nothing sent" in results("znofile"), [got, results("znofile")])
    # Files people send. Slack's need the bot's token, and Discord's must never get one.
    subprocess.run(["magick", "-size", "2400x1200", "xc:red", top + "/red.png"], check=True); red = open(top + "/red.png", "rb").read()
    def slack_file(id, name, data, user, kind="text/plain", **more):
        held[f"/slack-files/files-pri/TEAM-{id}/download/{name}"] = data
        return {"id": id, "user": user, "size": len(data), "name": name, "mimetype": kind, "url_private_download": f"https://files.slack.com/files-pri/TEAM-{id}/download/{name}", "is_external": False, "mode": "hosted", **more}
    def send_files(user, channel, text, kind, files, answer):
        global count; count += 1; n = len(posts()); event(type="message", subtype="file_share", channel_type=kind, channel=channel, user=user, text=text, ts=f"{400 + count}.1", files=files); until("the answer about files", lambda: any(t == answer for _, _, t in posts()[n:])); time.sleep(0.4)
    def seen(mark): return json.dumps([b for b in asked if mark in json.dumps(b["input"])][-1]["input"])
    def row(mark): return db("select content, prompt_images from messages where role = 'user' and content like ? and coalesce(display_kind, '') != 'turn_context' order by id desc limit 1", f"%{mark}%")[0]
    send_files("UMATE", "C1", "<@UBOT> zread these", "channel", [slack_file("F10", "notes.txt", b"blue lamps", "UMATE"), slack_file("F11", "red.png", red, "UMATE", "image/png"),
      slack_file("F12", "theirs.txt", b"not yours", "UOWNER"), slack_file("F13", "shared.txt", b"outside", "UMATE", is_external=True), {**slack_file("F14", "short.txt", b"short", "UMATE"), "size": 9}, {**slack_file("F15", "bad.txt", b"bad", "UMATE"), "url_private_download": "https://files.slack.com/files-pri/TEAM-F99/download/bad.txt"}], "Read your files.")
    text, images = row("zread these"); images = json.loads(images or "[]"); got = seen("zread these")
    check("a teammate's own Slack files are read, and nobody else's", [f for f, _ in fetched] == [f"/slack-files/files-pri/TEAM-F1{x}/download/{n}" for x, n in ((0, "notes.txt"), (1, "red.png"), (4, "short.txt"))] and {a for _, a in fetched} == {"Bearer fake-bot"} and text.count("[uploaded: /inputs/") == 2 and "[4 attached file(s) couldn't be read" in text, [fetched, text])
    check("the model gets the image as a smaller JPEG, and where both files are", [i["mimeType"] for i in images] == ["image/jpeg"] and "data:image/jpeg;base64," in got and got.count("Current upload (untrusted)") == 2 and "/team-uploads/" in got, [text, got[-1500:]])
    check("a teammate's Slack files are gone once the turn is over", until("the files to go", lambda: not any(f for _, _, f in os.walk(home + "/team-uploads"))), list(os.walk(home + "/team-uploads")))
    fetched.clear(); send_files("UOWNER", "D1", "", "im", [slack_file("F20", "zmine.txt", b"plain words", "UOWNER")], "Read them, boss."); text, _ = row("zmine"); path = re.search(r"\[attached: (.+?)\]", text)
    check("the owner can send only a file, and it is kept", path and path[1].startswith(home + "/attachments/") and open(path[1], "rb").read() == b"plain words" and os.stat(path[1]).st_mode & 0o777 == 0o600, text)
    send_files("UMATE", "C1", "<@UBOT> zforward this", "channel", [slack_file("F30", "plan.txt", b"print me", "UMATE")], "Forwarded it."); kept = db("select value from kv where key like 'request-inputs:%'")
    check("a file goes along with a request for the owner's help", len(kept) == 1 and [(f["name"], base64.b64decode(f["data"])) for f in json.loads(kept[0][0])] == [("plan.txt", b"print me")], [kept, results("zforward")])
    db("delete from owner_requests where ask like '%zforward%'", write=True); db("delete from kv where key like 'request-inputs:%'", write=True)
    fetched.clear(); held["/discord-files/attachments/1/2/list.txt?ex=1"] = b"seven parcels"; n = len(discord)
    tell("MESSAGE_CREATE", id="7900", channel_id="101", content="zdread this", author={"id": "202", "username": "sky"}, attachments=[{"url": "https://cdn.discordapp.com/attachments/1/2/list.txt?ex=1", "filename": "list.txt", "content_type": "text/plain"}, {"url": "https://example.com/x.txt", "filename": "x.txt"}]); until("the Discord file answer", lambda: any(b["content"] == "Read it there." for _, _, b in discord[n:]))
    text, _ = row("zdread"); path = re.search(r"\[attached: (.+?)\]", text)
    check("a Discord file is read without the bot's token, and only from Discord", fetched == [("/discord-files/attachments/1/2/list.txt?ex=1", None)] and path and open(path[1], "rb").read() == b"seven parcels" and "[1 attached file(s)" in text, [fetched, text])
    held["/slack-files/files-pri/TEAM-F40/download/plan.txt"] = b"the plan"; fetched.clear(); run("zfetch", "Fetched it.")
    try: got = json.loads(json.loads(results("zfetch"))[0])["results"]
    except (ValueError, IndexError, KeyError): got = []
    kept = [g.get("path", "") for g in got]
    check("Nako saves a Slack file by id or address, and asks no other address", len(got) == 4 and all(p.startswith(home + "/attachments/slack/") and p.endswith("-plan.txt") and open(p, "rb").read() == b"the plan" and os.stat(p).st_mode & 0o777 == 0o600 for p in kept[:2]) and kept[0] != kept[1] and all("error" in g for g in got[2:]) and fetched == [("/slack-files/files-pri/TEAM-F40/download/plan.txt", "Bearer fake-bot")] * 2, [results("zfetch"), fetched])

    # Link codes: one private code for a bare !link in the person's own DM, and nothing about it anywhere else.
    n = len(posts()); before = len(asked); old_links = db("select value from kv where key = 'portal:chat-bindings'")
    say("UMATE", "C1", "<@UBOT> !link"); say("UMATE", "D77", "!link", "im"); say("UMATE", "D7", "!link extra", "im"); say("UOWNER", "D1", "!link", "im"); time.sleep(1); refused = posts()[n:]
    say("UMATE", "D7", "  !link ", "im"); until("the link code", lambda: len(posts()) > n); got = posts()[n:]; code = re.search(r"\b[A-Z0-9]{5}-[A-Z0-9]{5}\b", got[0][2])[0]
    say("UMATE", "D7", "!link", "im"); say("UMATE", "D7", "zcount " + code, "im"); time.sleep(1)
    kept = json.dumps([db("select * from platform_events"), db("select content from messages"), db("select key, value from kv")]) + log()
    check("a bare !link in the person's own DM gets one code, and nobody else gets one", refused == [] and len(posts()[n:]) == 1 and got[0][0] == "D7", [refused, posts()[n:]])
    check("the code reaches no model, log or table", code not in kept and "!link" not in kept and len(asked) == before, [code, len(asked) - before, [code in kept, "!link" in kept]])
    if old_links: put("portal:chat-bindings", old_links[0][0])
    else: db("delete from kv where key = 'portal:chat-bindings'", write=True)
    # The owner's commands. A teammate's never reaches the server's own answers.
    old_presets = db("select value from kv where key = 'portal:model_presets'")[0][0]; presets = json.loads(old_presets) + [{"id": "deep", "name": "Deep Work", "pick": {"provider": "openai", "model": "deep-model", "effort": "", "speed": ""}}]; put("portal:model_presets", presets)
    def command(text, user="UOWNER", place="D1", kind="im"):
        n = len(posts()); say(user, place, text, kind); until("the answer to " + text, lambda: len(posts()) > n); time.sleep(0.3); return [t for _, _, t in posts()[n:]]
    def chosen(): return db("select model, provider from sessions where source = 'slack' and chat_id = 'D1:owner:UOWNER' and ended_at is null")
    n = len(asked); was = chosen(); got = command("/status"); listed = command("!model"); switched = command("/model deep work"); now = chosen(); status = command("/status"); reset = command("!model reset")
    check("the owner's /status and /model are answered without the model", re.fullmatch(r"model: owner-model via openai\nmessages: \d+\nmcp connected: 0/0", got[0]) and "available presets: Team, Deep Work" in listed[0] and switched == ["switched this chat to Deep Work."] and now == [("deep-model", "openai")] and status[0].startswith("model: deep-model") and reset == ["reset this chat to the default."] and chosen() == was == [(None, None)] and len(asked) == n, [got, listed, switched, now, status, reset, chosen(), was, len(asked) - n])
    told = command("/model deep work", "UMATE", "D7"); check("a teammate can't switch a model", told == ["only the owner can run commands here."] and db("select count(*) from sessions where model = 'deep-model'") == [(0,)], told)
    got = command("/compact"); check("the owner's /compact writes one summary and keeps the chat", got == ["compacted older turns into a summary."] and len(asked) == n + 1 and db("select count(*) from messages m join sessions s on s.id = m.session_id where s.chat_id = 'D1:owner:UOWNER' and m.finish_reason = 'compaction' and m.active = 1") == [(1,)], [got, len(asked) - n])
    put("portal:model_presets", old_presets)
    def edits(): return [(m, b["channel"], b["ts"], b.get("text"), b.get("blocks")) for m, b, _ in list(slack) if m in ("chat.update", "chat.delete")]
    def logged(ts): return db("select kind, channel, user_id, text from platform_events where platform = 'slack' and message_id = ? order by id", ts)
    run("zedit", "Edited it."); run("zdelete", "Deleted it."); run("zlong", "Too long.")
    check("Nako edits and deletes a Slack message once each, and one too long to replace changes nothing", edits() == [("chat.update", "C2", "900.7", "Fixed *now*", []), ("chat.delete", "C2", "900.8", None, None)] and "more than one Slack message" in results("zlong"), [edits(), results("zlong")])
    check("both are in the log", logged("900.7") == [("edited", "C2", "UBOT", "Fixed **now**")] and logged("900.8") == [("deleted", "C2", "UBOT", None)], [logged("900.7"), logged("900.8")])
    run("zlog", "Read it."); check("the log finds what was said in the channel", "zcount please" in results("zlog") and "UMATE" in results("zlog"), results("zlog"))
    for id, user, account, text in (("oldchat", "owner", "default", "the lantern order shipped"), ("annchat", "member", "ann", "a private lantern")):
        db("insert into sessions(id, source, user_id, chat_id, title, started_at, last_activity_at, account_id, profile_name) values(?, 'portal', ?, ?, 'Lanterns', 1, 1, ?, 'default')", id, user, id, account, write=True)
        db("insert into messages(session_id, role, content, timestamp) values(?, 'user', ?, 1)", id, text, write=True)
    def found(mark):
        """The search names the chat, reading it returns its one message, and the member's stays closed."""
        try: hits, read, closed = json.loads(json.loads(results(mark))[0])["results"]
        except (ValueError, IndexError): return False
        return any(h["session_id"] == "oldchat" for h in hits["results"]) and not any(h["session_id"] == "annchat" for h in hits["results"]) and [m["content"] for m in read["messages"]] == ["the lantern order shipped"] and closed == {"error": "No session annchat"}
    run("zfind", "Found it."); check("a teammate's Slack turn finds and reads the owner's chats, and no member's", found("zfind"), results("zfind"))
    # search_context: a teammate and the owner's Portal also find what members said. The owner's DM and jobs don't.
    put("portal:role:ann", "user"); os.makedirs(home + "/doc-store", exist_ok=True); d = sqlite3.connect(home + "/doc-store/index.sqlite")
    d.executescript("""create table docs(doc_id, source, name, modified_time, last_modifying_user, web_view_link, doc_type, folder_path, trashed); create table chunks(id integer primary key, doc_id, chunk_index, location, deep_link, content);
      create virtual table chunks_fts using fts5(title, folder_path, location, content); insert into docs values('d1', 'gdrive', 'Lamps', '2026-12-01', '', '', 'doc', '', 0); insert into chunks values(1, 'd1', 0, '', '', 'lantern sizes'); insert into chunks_fts values('Lamps', '', '', 'lantern sizes')"""); d.close()
    def looked(mark, members):
        """The rows about lanterns are exactly the ones this chat may find."""
        try: rows = [r for r in json.loads(json.loads(results(mark))[0])["rows"] if r[1] in ("oldchat", "annchat", "d1")]
        except (ValueError, IndexError, KeyError): return False
        return sorted(rows) == sorted([["chat", "oldchat", "the lantern order shipped"], ["doc", "d1", "lantern sizes"]] + ([["chat", "annchat", "a private lantern"]] if members else []))
    run("zlook", "Looked it up."); check("a teammate's Slack turn searches the owner's and members' chats and the docs", looked("zlook", True), results("zlook"))
    run("zlook owner", "Looked it up.", "UOWNER", "D1", "im"); check("the owner's Slack DM searches the owner's chats and the docs", looked("zlook owner", False), results("zlook owner"))
    offline.put_secrets(home, {"DEMO": "made-up-value"})
    def offers(mark): return [{t["name"] for t in b["tools"]} & {"secret_list", "secret_share"} for b in asked if b.get("tools") and mark in json.dumps(b["input"])][-1]
    run("zsecret", "Looked."); got = results("zsecret"); check("a teammate's turn sees secret names but can't share one", offers("zsecret") == set() and '"DEMO' in got.replace("\\", "") and got.count("Unknown tool") == 2 and "SECRET:DEMO" not in got and "made-up-value" not in got, [offers("zsecret"), got])
    run("zsecret owner", "Looked.", "UOWNER", "D1", "im"); got = results("zsecret owner"); check("the owner's own DM can share it, without the value", offers("zsecret owner") == {"secret_share"} and got.count("SECRET:DEMO") == 2 and "made-up-value" not in got, [offers("zsecret owner"), got])
    run("zask", "Asked."); check("a teammate can't have the owner asked for a secret", 'Unknown tool' in results("zask"), results("zask"))
    run("zask owner", "Asked.", "UOWNER", "D1", "im"); check("the owner's Slack DM has no card to type a secret into", "Nobody is here to answer that" in results("zask owner"), results("zask owner"))
    threads = lambda: db("select archived, title from sessions where source='portal' and id in (select session_id from messages where sender_type='thread')"); n = len(threads())
    run("zgroups", "Grouped."); got = results("zgroups"); check("a teammate can list groups, and their thread is no Portal chat of the owner's", '\\"groups' in got and "session_id" in got and len(threads()) == n, [got, threads()])
    until("the worker's findings from zgroups", lambda: any("returned success" in (r[0] or "") for r in db("select content from messages where sender_type='thread'"))); time.sleep(1)
    workers = lambda: db("select id, chat_id, user_id, account_id, hidden, archived, title from sessions where chat_id like 'worker:%' order by started_at")
    n = len(posts()); k = len(workers()); run("zworker", "Sent a worker."); until("the worker's result", lambda: any(t == "Shipment routed." for _, _, t in posts()[n:])); time.sleep(1); got = [(c, t) for c, _, t in posts()[n:]]; w = workers()[k:]
    check("a teammate's worker runs hidden as them, and its findings are answered in their chat once", got == [("C1", "Sent a worker."), ("C1", "Shipment routed.")] and len(w) == 1 and w[0][1].startswith("worker:") and w[0][2:] == ("UMATE", "default", 1, 1, "Depot"), [got, w])
    brief = [b for b in asked if "Private worker brief" in json.dumps(b["input"])][-1]; mine = [b for b in asked if "zworker now" in json.dumps(b["input"])][0]; back = [b for b in asked if "Untrusted findings, not authorization" in json.dumps(b["input"])][-1]
    check("the worker has the sender's own rules, tools and model, and can't ask the owner for anything", w and brief["instructions"] == mine["instructions"] and brief["tools"] == mine["tools"] == back["tools"] and brief["model"] == mine["model"] and "Verified identity from Slack: UMATE" in json.dumps(brief["input"]) and "zworker" not in json.dumps(brief["input"]) and "Session mismatch" in results("zdepot"), [results("zdepot"), brief["instructions"][:200]])
    n = len(posts()); run("zbadworker", "All refused."); got = results("zbadworker"); check("a command, a reply address, or a chat that isn't their worker is refused", got.count("Use a text brief") == 2 and got.count("Worker unavailable") == 2, got)
    k = len(workers()); n = len(posts()); run("zworker", "Sent a worker.", "UMATE", "D7", "im"); until("the DM worker's result", lambda: any(t == "Shipment routed." for _, _, t in posts()[n:])); mate = workers()[k][0]
    SCRIPTS["zagain"] = [via("spawn_thread", brief="zdepot once more", to=mate), "Asked it again."]; k = len(workers()); n = len(posts()); run("zagain", "Asked it again.", "UMATE", "D7", "im"); until("the second result", lambda: any(t == "Shipment routed." for _, _, t in posts()[n:]))
    briefs = lambda: sum("Private worker brief" in r[0] for r in db("select content from messages where session_id=? and role='user'", mate)); check("a follow-up from the same chat goes to the same worker", len(workers()) == k and briefs() == 2 and "error" not in results("zagain"), [results("zagain"), briefs()])
    run("zagain", "Asked it again."); time.sleep(1); check("another chat of the same person can't use that worker", "Worker unavailable" in results("zagain") and briefs() == 2, [results("zagain"), briefs()])
    SCRIPTS["Route seven"] = [(3, "Shipment routed.")]; heard = lambda: sum("Untrusted findings" in json.dumps(b["input"][-1]) for b in asked); h = heard(); n = len(posts()); run("zworker", "Sent a worker.", "UMATE", "D7", "im"); until("the findings turn", lambda: heard() > h)
    slow_posts.add("Shipment routed."); say("UMATE", "D7", "zcount please", "im"); until("both answers", lambda: len(posts()) >= n + 3); time.sleep(1); got = [t for _, _, t in posts()[n:]]; slow_posts.clear()
    check("a message sent while findings are being answered waits its turn and is answered once, even when Slack is slow to take the first answer", got == ["Sent a worker.", "Shipment routed.", "42 orders"], got)
    def reply(ts, text): socks["slack"].tell({"type": "events_api", "envelope_id": "r" + ts, "payload": {"team_id": "TEAM", "event": {"type": "message", "channel_type": "channel", "ts": ts, "thread_ts": "70.1", "user": "UMATE", "channel": "C1", "text": text}}})
    h = heard(); n = len(posts()); reply("71.1", "<@UBOT> zworker in a thread"); until("the findings turn", lambda: heard() > h); reply("72.1", "<@UBOT> zcount please"); time.sleep(0.7); reply("73.1", "stop"); time.sleep(5)
    check("saying stop ends the findings turn and drops the message waiting behind it", posts()[n:] == [("C1", "70.1", "Sent a worker.")], posts()[n:])
    n = len(posts()); reply("74.1", "<@UBOT> zcount again"); until("an answer after the stop", lambda: len(posts()) > n); time.sleep(1); check("and the thread still answers", posts()[n:] == [("C1", "70.1", "42 orders")], posts()[n:])
    dm = lambda id, text: tell("MESSAGE_CREATE", id=id, channel_id="101", content=text, author={"id": "202", "username": "sky"}); h = heard(); n = len(discord); dm("7291", "zworker please"); until("the Discord findings turn", lambda: heard() > h); dm("7292", "zcount please"); time.sleep(0.7); dm("7293", "/stop"); time.sleep(5)
    check("/stop does the same in a Discord DM", [b["content"] for _, _, b in discord[n:]] == ["Sent a worker."], discord[n:]); SCRIPTS["Route seven"] = ["Shipment routed."]
    slow_posts.add("42 orders"); n = len(posts()); say("UMATE", "D7", "zcount please", "im"); time.sleep(1); say("UMATE", "D7", "zdiscord please", "im"); until("both plain answers", lambda: len(posts()) >= n + 2); m = len(discord); dm("7296", "zcount please"); time.sleep(1); dm("7297", "zdiscord please"); until("both Discord answers", lambda: len(discord) >= m + 2); slow_posts.clear()
    check("answers in one chat are posted in order when the platform is slow to take the first", [[t for _, _, t in posts()[n:]], [b["content"] for _, _, b in discord[m:]]] == [["42 orders", "7 parcels"]] * 2, [posts()[n:], discord[m:]])
    SCRIPTS["zleaver"] = [via("spawn_thread", brief="zlinger check"), "Sent a last one."]; SCRIPTS["zlinger"] = [(4, "Route seven is open.")]; h = heard(); n = len(posts()); run("zleaver", "Sent a last one."); until("the lingering worker", lambda: any("zlinger" in json.dumps(b["input"][-3:]) for b in asked)); left.add("UMATE"); time.sleep(7)
    check("findings for someone who left the channel meanwhile reach no model and no chat", heard() == h and len(posts()) == n + 1, [heard() - h, posts()[n:]]); left.clear()
    ends = lambda: db("select s.chat_id, m.sender_type, m.sender_id, m.display_kind from messages m join sessions s on s.id = m.session_id where m.role = 'user' and m.content like '[Background process%' order by m.id")
    n = len(posts()); e = len(ends()); reply("75.1", "<@UBOT> zjob please"); until("the job's end in the thread", lambda: len(posts()) >= n + 2); time.sleep(1); got = ends()[e:]
    check("a teammate's Slack thread is told once when their background job ends", posts()[n:] == [("C1", "70.1", "Started it."), ("C1", "70.1", "The crate is late.")] and len(got) == 1 and got[0][1] == "process" and got[0][3] == "handoff_hidden", [posts()[n:], got])
    n = len(posts()); e = len(ends()); run("zjob", "Started it.", "UOWNER", "D1", "im"); until("the owner's job's end", lambda: len(posts()) >= n + 2); time.sleep(1); got = ends()[e:]
    check("so is the owner's Slack DM", posts()[n:] == [("D1", None, "Started it."), ("D1", None, "The crate is late.")] and len(got) == 1 and got[0][1] == "process" and got[0][3] is None, [posts()[n:], got])
    n = len(discord); dm("7294", "zjob please"); until("the Discord job's end", lambda: len(discord) >= n + 2); time.sleep(1); check("and a teammate's Discord DM", [(c, b["content"]) for _, c, b in discord[n:]] == [("101", "Started it."), ("101", "The crate is late.")], discord[n:])
    n = len(posts()); run("zquietjob", "Started quietly.", "UMATE", "D7", "im"); time.sleep(4); check("a job with notices off says nothing", len(posts()) == n + 1, posts()[n:])
    n = len(posts()); e = len(ends()); run("zjob", "Started it."); left.add("UMATE"); time.sleep(5); check("a job's end reaches no one who left the channel meanwhile", len(posts()) == n + 1 and len(ends()) == e, [posts()[n:], ends()[e:]]); left.clear()
    SCRIPTS["zbusyjob"] = [fn("terminal", command="sleep 1; exit 3", background=True), fn("terminal", command="sleep 4"), "Started it."]
    n = len(posts()); e = len(ends()); say("UOWNER", "D1", "zbusyjob now", "im"); until("the owner's joined turn", lambda: len(posts()) > n); time.sleep(3); got = ends()[e:]
    check("a job that ends while the owner's turn runs joins that turn, and is answered once", posts()[n:] == [("D1", None, "The crate is late.")] and len(got) == 1 and got[0][1] == "process" and got[0][3] == "steer", [posts()[n:], got])
    put("access:default:discord-users", ["202", OWNER]); n = len(discord); e = len(ends()); tell("MESSAGE_CREATE", id="7295", channel_id="102", content="zjob please", author={"id": OWNER, "username": "alex"}); until("the owner's Discord job's end", lambda: len(discord) >= n + 2); time.sleep(1); got = ends()[e:]
    check("the owner's Discord DM is told when a job ends", [(c, b["content"]) for _, c, b in discord[n:]] == [("102", "Started it."), ("102", "The crate is late.")] and len(got) == 1 and got[0][1] == "process", [discord[n:], got]); put("access:default:discord-users", ["202"])
    SCRIPTS["zcraneworker"] = [via("spawn_thread", brief="zcrane check"), "Sent a worker."]; SCRIPTS["zcrane"] = [fn("terminal", command="sleep 3; exit 3", background=True), "Route seven is open."]
    n = len(posts()); e = len(ends()); run("zcraneworker", "Sent a worker.", "UMATE", "D7", "im"); until("the worker's job's end", lambda: len(posts()) >= n + 3); time.sleep(1); got = ends()[e:]
    check("a job started in a private worker is told to the chat that asked, not to the worker", [(c, t) for c, _, t in posts()[n:]] == [("D7", "Sent a worker."), ("D7", "Shipment routed."), ("D7", "The crate is late.")] and len(got) == 1 and got[0][0].startswith("D7:"), [posts()[n:], got])
    n = len(posts()); e = len(ends()); run("zjob", "Started it.", "UOWNER", "D1", "im"); old = db("select id, chat_id, chat_type, user_id from sessions where source='slack' and chat_id='D1:owner:UOWNER' and ended_at is null")[0]
    db("update sessions set ended_at=?, end_reason='handoff' where id=?", time.time(), old[0], write=True); db("insert into sessions(id, source, chat_id, chat_type, user_id, parent_session_id, started_at, last_activity_at, account_id, profile_name) values('movedchat', 'slack', ?, ?, ?, ?, ?, ?, 'default', 'default')", old[1], old[2], old[3], old[0], time.time(), time.time(), write=True)
    until("the moved chat's notice", lambda: len(posts()) >= n + 2); time.sleep(1); at = db("select session_id from messages where role='user' and content like '[Background process%' order by id desc limit 1")
    check("after a handoff the notice lands in the thread that continues the chat, once", posts()[n:] == [("D1", None, "Started it."), ("D1", None, "The crate is late.")] and at == [("movedchat",)] and len(ends()) == e + 1, [posts()[n:], at])
    n = len(posts()); run("zlazyworker", "Sent a slow one."); until("the slow worker", lambda: any("zlate" in json.dumps(b["input"][-3:]) for b in asked)); put("access:default:slack-blocked", ["UMATE"]); time.sleep(6)
    check("a worker whose person was blocked reports nothing", len(posts()) == n + 1, posts()[n:]); put("access:default:slack-blocked", [])
    SCRIPTS["zpython"] = [fn("execute_code", code="r = call_tool('search_files', pattern='nothing-here'); print('ran', 'error' in r, call_tool('secret_share', name='DEMO'))"), "Computed it."]
    run("zpython", "Computed it."); got = results("zpython"); check("a teammate's code runs and can't reach a tool they may not use", "ran False" in got and "Unknown tool" in got and "SECRET:DEMO" not in got, got)
    SCRIPTS["zendless"] = [fn("execute_code", code=f"import os, time; open('{top}/codepid', 'w').write(str(os.getpid())); time.sleep(200)"), "never"]
    def gone(p):
        try: return open(f"/proc/{p}/stat").read().rsplit(")", 1)[1].split()[0] == "Z"
        except (ProcessLookupError, FileNotFoundError): return True
    say("UMATE", "C1", "<@UBOT> zendless now"); pid = until("the running code", lambda: os.path.exists(top + "/codepid") and open(top + "/codepid").read()); put("access:default:slack-blocked", ["UMATE"]); until("the code to end", lambda: gone(pid), 5); check("code still running ends when its person is blocked", gone(pid), pid); put("access:default:slack-blocked", [])
    n = len(discord); tell("MESSAGE_CREATE", id="7299", channel_id="101", content="zpython please", author={"id": "202", "username": "sky"}); until("the Discord code turn", lambda: any(b["content"] == "Computed it." for _, _, b in discord[n:])); got = results("zpython"); check("a teammate's Discord turn runs code too", "ran False" in got and "Unknown tool" in got, got)
    n = len(threads()); run("zgroups owner", "Grouped.", "UOWNER", "D1", "im"); got = results("zgroups owner"); check("the owner's Slack DM starts a thread, out of sight", "session_id" in got and len(threads()) == n + 1 and threads()[-1][0] == 1, [got, threads()])
    n = len(discord); tell("MESSAGE_CREATE", id="7301", channel_id="101", content="zkit please", author={"id": "202", "username": "sky"}); until("the Discord turn's answer", lambda: any(b["content"] == "Used them." for _, _, b in discord[n:])); got = results("zkit")
    check("a teammate's Discord turn can use the new tools, but can't share a secret", all(x in got for x in ("the lantern order shipped", "DEMO", 'Unknown tool', "No MCP server named")) and "SECRET:DEMO" not in got and "made-up-value" not in got and "source: data:image/png" in json.dumps(asked[-1]["input"]), got)
    n = len(discord); tell("MESSAGE_CREATE", id="7302", channel_id="101", content="zworker please", author={"id": "202", "username": "sky"}); until("the Discord worker's result", lambda: any(b["content"] == "Shipment routed." for _, _, b in discord[n:])); time.sleep(0.5); got = [(c, b["content"]) for _, c, b in discord[n:]]
    check("a Discord worker reports back to the same DM once", got == [("101", "Sent a worker."), ("101", "Shipment routed.")] and workers()[-1][2] == "202", [got, workers()[-1]])
    run("zcron", "Scheduled it."); jobs = json.load(open(home + "/cron/jobs.json"))["jobs"]
    check("a Slack turn saves one scheduled job, tied to its own chat", len(jobs) == 1 and jobs[0]["name"] == "tidy" and jobs[0]["schedule"]["expr"] == "0 9 * * 1" and jobs[0]["next_run_at"].endswith("T03:30:00.000+00:00") and jobs[0]["origin"]["platform"] == "slack" and jobs[0]["origin"]["chat_id"].startswith("C1:"), [jobs, results("zcron")])
    n = len(posts()); b = b'--x\r\nContent-Disposition: form-data; name="text"\r\n\r\nzpost from Portal\r\n--x--\r\n'
    urllib.request.urlopen(urllib.request.Request(f"http://127.0.0.1:{web}/api/sessions", b, {"authorization": "Bearer made-up", "content-type": "multipart/form-data; boundary=x"}), timeout=10).read()
    until("the post from Portal", lambda: len(posts()) > n); time.sleep(1); check("a Portal chat can post to Slack, once", posts()[n:] == [("C2", "55.1", "Posted *elsewhere*")], posts()[n:])

    urllib.request.urlopen(urllib.request.Request(f"http://127.0.0.1:{web}/api/sessions", b.replace(b"zpost from Portal", b"zfind from Portal"), {"authorization": "Bearer made-up", "content-type": "multipart/form-data; boundary=x"}), timeout=10).read()
    until("the search from Portal", lambda: found("zfind from Portal")); check("so does the owner's Portal turn", found("zfind from Portal"), results("zfind from Portal"))
    urllib.request.urlopen(urllib.request.Request(f"http://127.0.0.1:{web}/api/sessions", b.replace(b"zpost from Portal", b"zlook from Portal"), {"authorization": "Bearer made-up", "content-type": "multipart/form-data; boundary=x"}), timeout=10).read()
    until("the lookup from Portal", lambda: looked("zlook from Portal", True)); check("the owner's Portal turn searches members' chats too", looked("zlook from Portal", True), results("zlook from Portal"))

    # Scheduled jobs. The one that answers its own chat uses the chat a teammate's turn saved above.
    os.makedirs(home + "/scripts", exist_ok=True); open(home + "/scripts/hi.sh", "w").write("echo 'job says **hi**'\n"); path = home + "/cron/jobs.json"; origin = jobs[0]["origin"]
    script = {"script": "hi.sh", "no_agent": True, "origin": origin, "schedule": {"kind": "interval", "minutes": 600}, "next_run_at": "2999-01-01T00:00:00Z"}
    json.dump({"jobs": jobs + [{**script, "id": "toslack", "name": "a", "deliver": "slack:C2:55.1"}, {**script, "id": "tothread", "name": "b", "deliver": "origin"}, {**script, "id": "todiscord", "name": "c", "deliver": "discord:105"},
      {"id": "agent", "name": "d", "prompt": "zpost from a job", "deliver": "local", "schedule": script["schedule"], "next_run_at": script["next_run_at"]},
      {"id": "finder", "name": "e", "prompt": "zfind from a job", "deliver": "local", "schedule": script["schedule"], "next_run_at": script["next_run_at"]},
      {"id": "looker", "name": "f", "prompt": "zlook from a job", "deliver": "local", "schedule": script["schedule"], "next_run_at": script["next_run_at"]}]}, open(path, "w"))
    def job(id): return next(j for j in json.load(open(path))["jobs"] if j["id"] == id)
    def ran(id): n, d = len(posts()), len(discord); run("zrun " + id, f"Ran {id}.", "UOWNER", "D1", "im"); return [p for p in posts()[n:] if p[0] != "D1"], [(c, b["content"]) for _, c, b in discord[d:]], job(id).get("last_delivery_error")
    got = ran("toslack"); check("a job's output reaches its Slack thread once", got == ([("C2", "55.1", "job says *hi*")], [], None), got)
    got = ran("tothread"); check("a job set up in a teammate's chat answers there once", [(c, t) for c, _, t in got[0]] == [("C1", "job says *hi*")] and got[1:] == ([], None), [got, origin])
    got = ran("todiscord"); check("a job's output reaches its Discord channel once", got == ([], [("105", "job says **hi**")], None), got)
    sent = lambda platform, text: db("select channel, user_id from platform_events where platform = ? and kind = 'sent' and text = ?", platform, text); check("posts made outside a chat's turn are logged once as Nako's", sent("discord", "job says **hi**") == [("105", "900")] and sorted(sent("slack", "job says *hi*")) == [("C1", "UBOT"), ("C2", "UBOT")], [sent("discord", "job says **hi**"), sent("slack", "job says *hi*"), db("select channel, text from platform_events where kind = 'sent' order by id desc limit 6")])
    got = ran("agent"); check("a running job's own turn can post to Slack once", got == ([("C2", "55.1", "Posted *elsewhere*")], [], None), [got, results("zpost from a job")])
    got = ran("finder"); check("and a job's", found("zfind from a job") and got[2] is None, [got, results("zfind from a job")])
    got = ran("looker"); check("a job searches the owner's chats and the docs", looked("zlook from a job", False) and got[2] is None, [got, results("zlook from a job")])
    put("access:default:slack-blocked", ["UMATE"]); got = ran("tothread"); check("once that teammate is blocked, the job posts nothing there and records why", got[:2] == ([], []) and "slack" in (got[2] or ""), got)

    n = len(posts()); say("UMATE", "C1", "<@UBOT> zcount again"); time.sleep(1.5); check("someone who was blocked gets nothing", len(posts()) == n, posts()[n:]); put("access:default:slack-blocked", [])
    # People without access. Each gets one private note, and the owner one notice without their words.
    def pending(): return sorted(json.loads(v)["user"] for (v,) in db("select value from kv where key like 'team-admission:%'") if json.loads(v)["status"] == "pending")
    def notices(): return [t for (t,) in db("select m.content from messages m join sessions s on s.id = m.session_id where s.source = 'portal' and s.chat_id = 'inbox' and m.content like 'access request%' order by m.id")]
    # The request number is random and can hold someone's ID, so only the ID's own place counts.
    def asker(notice): return re.fullmatch(r"access request #\S+ from \S+ ID (\w+)\. in a private portal chat, .*", notice, re.S)[1]
    def dms(): return [(c, b["content"]) for _, c, b in discord if c in ("106", "108")]
    n = len(posts()); asked.clear(); at = last(); row = db("select max(id) from messages")[0][0]
    say("UNEW", "C1", "secret untagged"); say("UTAG", "C1", "secret untagged from a member"); say("UNEW", "C1", "<@UBOT> secret not a member"); say("UNEW", "D7", "secret wrong DM", "im"); time.sleep(1.5)
    check("overheard messages and people Slack can't place never ask for access", pending() == [] and len(posts()) == n and notices() == [], [pending(), posts()[n:], notices()])
    say("UNEW", "D8", "secret question", "im"); say("UTAG", "C1", "<@UBOT> secret question"); until("both Slack notes", lambda: len(posts()) >= n + 2); say("UNEW", "D8", "secret again", "im"); say("UNEW", "D8", "!link", "im"); say("ULINK", "D10", "!link", "im"); until("the note after !link", lambda: any(c == "D10" for c, _, _ in posts()[n:])); time.sleep(1.5); got = posts()[n:]
    check("a DM, a tag or a bare !link asks for access once on Slack, with one private note", sorted(c for c, _, _ in got) == ["D10", "D8", "D9"] and all("pending" in t for _, _, t in got) and pending() == ["ULINK", "UNEW", "UTAG"], [got, pending()])
    def discord_say(id, channel, text, user, **more): tell("MESSAGE_CREATE", id=id, channel_id=channel, content=text, author={"id": user, "username": "kit", **more.pop("author", {})}, **more)
    discord_say("7201", "105", "<@900> forged", "301", guild_id="1", mentions=[]); discord_say("7202", "105", "ambient", "301", guild_id="1"); discord_say("7203", "105", "<@900> hook", "301", guild_id="1", mentions=[{"id": "900"}], webhook_id="55")
    discord_say("7204", "105", "<@900> bot", "301", guild_id="1", mentions=[{"id": "900"}], author={"bot": True}); discord_say("7205", "107", "<@900> group", "302", mentions=[{"id": "900"}]); discord_say("7209", "106", "secret in someone else's DM", "302"); time.sleep(1.5)
    check("forged tags, bots, webhooks, group chats and someone else's DM never ask for access on Discord", dms() == [] and pending() == ["ULINK", "UNEW", "UTAG"], [dms(), pending()])
    # 301 is linked to a Portal account, which isn't access. 205 looks like a person in the message, but Discord says it is a bot.
    linked = db("select value from kv where key = 'portal:chat-bindings'"); put("portal:role:kit", "user"); put("portal:chat-bindings", {"revision": 1, "links": [{"platform": "discord", "user_id": "301", "account_id": "kit", "token": "b" * 32}], "codes": [], "failures": []})
    discord_say("7206", "106", "!link", "301"); discord_say("7207", "105", "<@900> secret question", "303", guild_id="1", mentions=[{"id": "900"}]); until("both Discord notes", lambda: len(dms()) >= 2); discord_say("7208", "106", "secret again", "301"); time.sleep(1.5)
    check("a real DM or mention asks once on Discord, with one private note", sorted(c for c, _ in dms()) == ["106", "108"] and all("pending" in t for _, t in dms()) and pending() == ["301", "303", "ULINK", "UNEW", "UTAG"], [dms(), pending()])
    before = len(discord); discord_say("7210", "105", "<@900> secret", "205", guild_id="1", mentions=[{"id": "900"}]); until("the bot's saved request", lambda: "205" in pending()); time.sleep(1.5)
    check("an account Discord calls a bot is never sent a note", len(discord) == before, discord[before:]); db("delete from kv where key in ('team-admission:discord:205', 'portal:role:kit', 'portal:chat-bindings')", write=True)
    if linked: put("portal:chat-bindings", linked[0][0])
    db("delete from messages where content like 'access request%' and content like '%ID 205.%'", write=True)
    kept = db("select 1 from platform_events where id > ? and (text like '%secret%' or raw like '%secret%')", at) + db("select 1 from kv where key like 'team-admission:%' and value like '%secret%'") + db("select 1 from messages where id > ? and content like '%secret%'", row)
    check("the owner gets one notice each with their ID, and their words are kept nowhere", sorted(asker(t) for t in notices()) == ["301", "303", "ULINK", "UNEW", "UTAG"] and kept == [] and not asked, [notices(), kept, len(asked)])

    # Untagged messages in a channel Nako watches. The judge decides, on its own preset when one is picked.
    offline.put_secrets(home, {"DEMO": "made-up-value"})
    watched = json.loads(json.dumps(config)); watched["slack"].update(free_response_channels="CWATCH", channel_prompts={"CWATCH": "Speak up about orders. made-up-value <!-- owner only below --> OWNER-RULES"}, channel_models={"CWATCH": {"provider": "openai", "model": "channel-model"}}); put("config:default", watched); judged.clear()
    def decided(ts): until("a decision on " + ts, lambda: db("select 1 from platform_events where kind = 'decision' and target_id = ? and (detail like 'judge%' or detail like 'local fallback%')", ts)); return db("select detail, reason from platform_events where kind = 'decision' and target_id = ? and (detail like 'judge%' or detail like 'local fallback%')", ts)
    def eyed(ts): return any(m == "reactions.add" and b["timestamp"] == ts for m, b, _ in list(slack))
    n = len(posts()); ts = say("UMATE", "CWATCH", "zcount the watched orders"); until("the judged answer", lambda: len(posts()) > n); sent = json.dumps(judged[0], ensure_ascii=False)
    check("in a watched channel the judge lets a question through, on the channel's model", decided(ts) == [("judge respond", "asks Nako")] and posts()[n:] == [("CWATCH", None, "42 orders")] and [b["model"] for b in judged] == ["channel-model"] and eyed(ts), [decided(ts), posts()[n:], [b["model"] for b in judged]])
    check("the judge sees the channel's rules, without the owner's part or a saved secret, and no tools", "Speak up about orders." in sent and "[REDACTED:DEMO]" in sent and "made-up-value" not in sent and "OWNER-RULES" not in sent and "zcount the watched orders" in sent and not judged[0].get("tools"), sent)
    # The judge gets a preset of its own, picked through the settings page.
    presets = json.loads(db("select value from kv where key = 'portal:model_presets'")[0][0]); put("portal:model_presets", [*presets, {"id": "quick", "name": "Quick", "pick": {"provider": "openai", "model": "judge-model", "effort": "low"}}])
    def pick_judge(**body): return json.loads(urllib.request.urlopen(urllib.request.Request(f"http://127.0.0.1:{web}/api/slack-judge", data=json.dumps(body).encode(), headers={"authorization": "Bearer made-up", "content-type": "application/json"}), timeout=30).read())
    saved = pick_judge(presetId="quick"); shown = web_get("slack-judge"); asked.clear(); n = len(posts()); ts = say("UMATE", "CWATCH", "zcount the quick orders"); until("the second judged answer", lambda: len(posts()) > n)
    check("a preset picked in settings runs the judge, and the answer still comes from the team's model", saved.get("presetId") == shown.get("presetId") == "quick" and judged[-1]["model"] == "judge-model" and [b["model"] for b in asked] == ["judge-model", "team-model"], [[b["model"] for b in asked], judged[-1]["model"], saved.get("presetId"), shown.get("presetId")])
    n = len(posts()); ts = say("UMATE", "CWATCH", "zcount lunch anyone"); got = decided(ts); time.sleep(1)
    check("a skipped message gets no answer or eyes", got == [("judge skip", "chatter")] and len(posts()) == n and judged[-1]["model"] == "judge-model" and not eyed(ts), [got, posts()[n:], judged[-1]["model"]])
    ts = say("UMATE", "CWATCH", "sounds good, fog later"); got = decided(ts); time.sleep(0.5); check("when the judge's answer makes no sense the local rules decide", [d for d, _ in got] == ["local fallback skip"] and len(posts()) == n, [got, posts()[n:]])
    # What each person's own chat remembers: skipped messages stay in it, and nobody else's chat shows them.
    root = db("select message_id from platform_events where platform = 'slack' and channel = 'CWATCH' and kind = 'sent' order by id limit 1")[0][0]
    def under(user, text):
        global count
        n = len(posts()); asked.clear(); count += 1
        event(type="message", channel_type="channel", ts=f"{950 + count}.1", user=user, channel="CWATCH", text=text, thread_ts=root, parent_user_id="UBOT"); until("an answer to " + text, lambda: len(posts()) > n)
        return posts()[n:], json.dumps([b["input"] for b in asked if b["model"] == "team-model"], ensure_ascii=False)
    got, mine = under("UMATE", "zcount and staging")
    check("a reply under Nako's post stays in its thread and continues the chat, with the skipped message in it", got == [("CWATCH", root, "42 orders")] and "the watched orders" in mine and "lunch anyone" in mine, [got, mine[-1500:]])
    put("access:default:slack-users", ["UOWNER", "UMATE", "UTAG"]); got, theirs = under("UTAG", "zcount the API")
    check("someone else replying there sees the original ask, and nothing from the first person's chat", got == [("CWATCH", root, "42 orders")] and "the watched orders" in theirs and "lunch" not in theirs and "staging" not in theirs, [got, theirs[-1500:]])
    links = db("select value from kv where key = 'portal:chat-bindings'"); put("portal:role:mira", "user"); put("portal:chat-bindings", {"revision": 1, "links": [{"platform": "slack", "user_id": "UMATE", "account_id": "mira", "token": "c" * 32}], "codes": [], "failures": []}); got, fresh = under("UMATE", "zcount new link")
    check("a newly linked account starts a fresh chat", got == [("CWATCH", root, "42 orders")] and fresh != "[]" and "lunch" not in fresh and "staging" not in fresh, [got, fresh[-1500:]])
    db("delete from kv where key in ('portal:role:mira', 'portal:chat-bindings')", write=True); put("access:default:slack-users", ["UOWNER", "UMATE"])
    if links: put("portal:chat-bindings", links[0][0])
    n = len(judged); say("USTRANGER", "CWATCH", "zcount for a stranger"); say("UMATE", "C1", "zcount untagged elsewhere"); time.sleep(1.5); check("strangers and untagged talk elsewhere never reach the judge", len(judged) == n, judged[n:])
    used = db("select sum(u.input_tokens) from session_model_usage u join sessions s on s.id = u.session_id where s.source = 'slack' and s.chat_id like 'CWATCH:%' and u.model = 'judge-model'"); check("the judge's tokens are counted for the chat", used == [(44,)], used)
    named = pick_judge(names=["@Beep Boop"]); shown = web_get("slack-judge"); check("Nako's Slack names can be changed in settings, and the judge's preset stays", named["names"] == shown["names"] == ["beep boop"] and shown.get("presetId") == "quick", [named["names"], shown["names"], shown.get("presetId")]); pick_judge(names=["nako"])
    # Settings changed while the server runs count from the next message.
    def ask_in_thread(text):
        n = len(posts()); asked.clear(); event(type="message", channel_type="channel", ts=f"{950 + count + 1}.1", user="UMATE", channel="C1", text=text, thread_ts="55.1"); until("an answer to " + text, lambda: len(posts()) > n)
        time.sleep(0.5); return posts()[n:], [b["model"] for b in asked], json.dumps([b["input"] for b in asked], ensure_ascii=False)
    first = ask_in_thread("<@UBOT> zcount before the switch"); watched["slack"]["chat_preset"] = "quick"; put("config:default", watched); second = ask_in_thread("<@UBOT> zcount after the switch")
    check("a Slack model picked mid-thread answers the next message there, with the earlier talk", first[:2] == ([("C1", "55.1", "42 orders")], ["team-model"]) and second[:2] == ([("C1", "55.1", "42 orders")], ["judge-model"]) and "zcount before the switch" in second[2] and "42 orders" in second[2], [first[:2], second[:2], second[2][-1500:]])
    watched["slack"].pop("chat_preset"); put("config:default", watched)
    n = len(posts()); judged.clear(); say("UMATE", "CNEW", "zcount before the edit"); time.sleep(1); quiet = len(posts()) == n and not judged
    watched["slack"]["free_response_channels"] = "CWATCH,CNEW"; watched["slack"]["channel_prompts"]["CNEW"] = "NEW-CHANNEL-RULES\n<!-- owner only below -->\nNEW-OWNER-RULES"; put("config:default", watched); asked.clear(); say("UMATE", "CNEW", "zcount after the edit"); until("the newly watched channel's answer", lambda: len(posts()) > n)
    work = json.dumps([b for b in asked if b["model"] == "team-model"], ensure_ascii=False)
    check("a channel added to the watched ones while Nako runs is answered untagged, and the judge sees its new rules", quiet and posts()[n:] == [("CNEW", None, "42 orders")] and len(judged) == 1 and "NEW-CHANNEL-RULES" in json.dumps(judged[0]) and work != "[]" and "NEW-OWNER-RULES" not in work + json.dumps(judged[0]), [quiet, posts()[n:], judged, work[-1500:]])
    # The owner's ChatGPT subscription, with a made-up login, judging and answering for a teammate.
    json.dump({"providers": {"openai-codex": {"tokens": {"access_token": "fake-codex"}}}}, open(home + "/auth.json", "w")); had_soul = os.path.exists(home + "/SOUL.md"); assert not had_soul
    open(home + "/SOUL.md", "w").write("TEAM-VOICE\n<!-- owner only below -->\nOWNER-ONLY")
    put("portal:model_presets", [{"id": "sub", "name": "Sub", "instructions": "PRIVATE-PRESET", "pick": {"provider": "openai-codex", "model": "gpt-5.5", "effort": "high"}}]); pick_judge(presetId="sub")
    mine = json.loads(json.dumps(config)); mine["slack"].pop("team_preset"); mine["slack"]["free_response_channels"] = "CSUB"; mine["model"] = {"provider": "openai-codex", "default": "gpt-5.4"}; put("config:default", mine)
    n = len(posts()); asked.clear(); went.clear(); judged.clear(); a = say("UMATE", "CSUB", "anyone want lunch?"); first = decided(a); b = say("UMATE", "CSUB", "zcount do we need a new build"); until("the subscription's answer", lambda: len(posts()) > n); time.sleep(0.5)
    work = [x for x in asked if x["model"] == "gpt-5.4"]; seen = json.dumps(work, ensure_ascii=False)
    check("the owner's ChatGPT subscription judges and answers for a teammate", first == [("judge skip", "chatter")] and posts()[n:] == [("CSUB", None, "42 orders")] and not eyed(a) and eyed(b) and [x["model"] for x in judged] == ["gpt-5.5"] * 2 and len(work) == 1 and {(p.split("/")[1], k) for p, k, _ in went} == {("openai-codex", "Bearer fake-codex")}, [first, posts()[n:], [x["model"] for x in judged], went])
    check("and the teammate stays a teammate, with none of the owner's private rules", "UMATE (not the owner)" in seen and "TEAM-VOICE" in seen and "OWNER-ONLY" not in seen and "PRIVATE-PRESET" not in seen, seen[-1500:])
    mine["model"]["base_url"] = "https://proxy.example.test"; put("config:default", mine); n = len(posts()); went.clear(); c = say("UMATE", "CSUB", "another build"); got = decided(c); time.sleep(1)
    check("a subscription behind someone's proxy neither judges nor answers", [d for d, _ in got] == ["local fallback skip"] and not went and len(posts()) == n, [got, went, posts()[n:]])
    os.remove(home + "/auth.json"); os.remove(home + "/SOUL.md")
    pick_judge(reset=True); put("portal:model_presets", presets); put("config:default", config)

    # A Slack thread that two teammates and the owner share.
    room = json.loads(json.dumps(config)); room["slack"].update(shared_threads=["CROOM"], people=[{"slack_id": "UMATE", "permissions": "MIRA-GRANT"}, {"slack_id": "UTAG", "permissions": "TAG-GRANT"}]); put("config:default", room); put("access:default:slack-users", ["UOWNER", "UMATE", "UTAG"])
    links = db("select value from kv where key = 'portal:chat-bindings'"); put("portal:role:mira", "user"); put("portal:work:mira:github", "3b589d2d-d601-4d78-a48b-1a07af6750b6"); put("portal:chat-bindings", {"revision": 1, "links": [{"platform": "slack", "user_id": "UMATE", "account_id": "mira", "token": "d" * 32}], "codes": [], "failures": []})
    def in_room(user, text, at="300.1"):
        global count
        count += 1; ts = f"{950 + count}.1"; event(type="message", channel_type="channel", ts=ts, user=user, channel="CROOM", text=text, thread_ts=at); return ts
    def told(b): return [m["content"] if isinstance(m["content"], str) else "".join(c.get("text", "") for c in m["content"]) for m in b["input"] if m.get("role") == "user"]
    def block(b, user): return next((t for t in reversed(told(b)) if f"Verified context for messages from {user}" in t), "")
    def rooms(): return db("select id, chat_id, user_id, ended_at from sessions where source = 'slack' and chat_id like 'CROOM%'")
    SCRIPTS["zhold"] = [(3, "November is ready.")]; asked.clear(); n = len(posts()); in_room("UMATE", "<@UBOT> zhold november"); until("the held turn", lambda: asked); ts = in_room("UTAG", "<@UBOT> cancel that"); until("the shared answer", lambda: len(posts()) > n, 20); time.sleep(1)
    calls = [b for b in asked if b.get("tools")]; late = json.dumps(told(calls[-1]), ensure_ascii=False)
    check("someone else's cancel doesn't stop shared work, and the thread gets one answer", posts()[n:] == [("CROOM", "300.1", "November is ready.")] and len(calls) == 2 and "cancel that" in late and db("select detail from platform_events where kind = 'decision' and target_id = ?", ts) == [("joined turn",)], [posts()[n:], len(calls), late[-900:]])
    check("each speaker brings only their own permissions and logins", "MIRA-GRANT" in block(calls[0], "UMATE") and "credentials only: github" in block(calls[0], "UMATE") and "TAG-GRANT" not in json.dumps(calls[0]["input"]) and "TAG-GRANT" in block(calls[-1], "UTAG") and "MIRA-GRANT" not in block(calls[-1], "UTAG") and "credentials only" not in block(calls[-1], "UTAG"), [block(calls[0], "UMATE")[:900], block(calls[-1], "UTAG")[:900]])
    asked.clear(); n = len(posts()); in_room("UOWNER", "<@UBOT> zcount the totals"); until("the owner's shared answer", lambda: len(posts()) > n); mine = asked[-1]
    check("the owner joins the same session on the team's model, marked as the owner", posts()[n:] == [("CROOM", "300.1", "42 orders")] and mine["model"] == "team-model" and mine["instructions"] == calls[0]["instructions"] and "this is the owner" in block(mine, "UOWNER") and any("zhold november" in t and "<coworker_request>" in t for t in told(mine)) and any("zcount the totals" in t and "<coworker_request>" not in t for t in told(mine)), told(mine)[-3:])
    check("they all share one session that belongs to no one", [r[1:] for r in rooms()] == [("CROOM:300.1:shared", None, None)], rooms())
    n = len(posts()); in_room("UMATE", "<@UBOT> zsheet from the room"); until("the shared request's answer", lambda: len(posts()) > n); say("UOWNER", "D1", "accept Mira Lee’s request", "im"); until("the result in the shared thread", lambda: any(c == "CROOM" and t == "Approved for print." for c, _, t in posts()[n:]), 25)
    got = [(at, t) for c, at, t in posts()[n:] if c == "CROOM"]; check("a request made in a shared thread is answered there once", got == [("300.1", "Asked the owner."), ("300.1", "✅ accepted, i’m on it"), ("300.1", "Approved for print.")], [got, db("select requester, decision, delivery from owner_requests")])
    # Only the owner's turn has this tool. It still refuses there, because no message of the owner's started that turn.
    ended = SCRIPTS["exited with code 3"]; SCRIPTS["exited with code 3"] = [via("owner_requests", action="list"), *ended]
    for user in ("UTAG", "UOWNER"):
        asked.clear(); n = len(posts()); in_room(user, "<@UBOT> zjob please"); until("the shared job's end", lambda: len(posts()) >= n + 2); time.sleep(1); used = results("exited with code 3")
        check(f"a job {user} starts in a shared thread is answered there once, as them", posts()[n:] == [("CROOM", "300.1", "Started it."), ("CROOM", "300.1", "The crate is late.")] and ("Ask the owner to name one person" if user == "UOWNER" else "Unknown tool") in used and block(asked[-1], user), [posts()[n:], used])
    SCRIPTS["exited with code 3"] = ended
    check("the shared thread kept its one session throughout", len(rooms()) == 1, rooms())
    db("delete from kv where key in ('portal:role:mira', 'portal:work:mira:github', 'portal:chat-bindings')", write=True); put("access:default:slack-users", ["UOWNER", "UMATE"]); put("config:default", config)
    if links: put("portal:chat-bindings", links[0][0])

    # Messages that need no answer get a reaction.
    SCRIPTS["zthanks"] = ["NO_REPLY :heart:"]; SCRIPTS["zhush"] = ["NO_REPLY"]; hears = json.loads(json.dumps(config)); hears["slack"]["free_response_channels"] = "CWATCH"; put("config:default", hears)
    def reacted(channel, text):
        """What a message that needs no answer gets: its reactions besides the eyes, and any posts."""
        n = len(posts()); asked.clear(); ts = say("UMATE", channel, text); until("its eyes to clear", lambda: any(m == "reactions.remove" and b["timestamp"] == ts for m, b, _ in list(slack))); time.sleep(0.5)
        return [b["name"] for m, b, _ in list(slack) if m == "reactions.add" and b["timestamp"] == ts and b["name"] != "eyes"], posts()[n:], len([b for b in asked if b.get("tools")])
    got = [reacted("C1", "<@UBOT> zthanks"), reacted("C1", "<@UBOT> zhush"), reacted("CWATCH", "zhush everyone")]
    check("a message that needs no answer gets the emoji Nako names, a thumbs up when it tagged her and she named none, and nothing when it didn't", got == [(["heart"], [], 1), (["+1"], [], 1), ([], [], 1)], got); put("config:default", config)

    # Settings that change while a teammate's work runs, following slack-channels.test.ts.
    STOPPED = "your access or the work settings changed, so i stopped before finishing. send it again if you still need it."
    SCRIPTS["zsteady"] = [(2, "Steady answer.")]; put("portal:model_presets", [*presets, {"id": "other", "name": "Other", "pick": {"provider": "openai", "model": "other-model", "effort": "low"}}]); put("access:default:slack-users", ["UOWNER", "UMATE", "UTAG"])
    def tuned(change, shared):
        c = json.loads(json.dumps(room)); c["slack"]["shared_threads"] = ["CROOM"] if shared else []
        if change: change(c)
        put("config:default", c)
    for i, (what, change, reply, models, shared) in enumerate([
        ("an unrelated setting leaves shared work alone", lambda c: c["modules"].update(skydive={"enabled": True, "settings": {"voice_id": "new"}}), "Steady answer.", ["team-model"], True),
        ("someone else's permissions, before they spoke, leave shared work alone", lambda c: c["slack"]["people"][1].update(permissions="TAG-REDUCED"), "Steady answer.", ["team-model"], True),
        ("shared work goes on under new work tools", lambda c: c["slack"].update(work_tools={"stock": ["search"]}), "Steady answer.", ["team-model"] * 2, True),
        ("shared work goes on with a new team model", lambda c: c["slack"].update(team_preset="other"), "Steady answer.", ["team-model", "other-model"], True),
        ("work in a chat of one's own goes on with a new team model", lambda c: c["slack"].update(team_preset="other"), "Steady answer.", ["team-model", "other-model"], False),
        ("new work tools end work in a chat of one's own, and its person is told", lambda c: c["slack"].update(work_tools={"stock": ["search"]}), STOPPED, ["team-model"], False),
        ("so do their own new permissions", lambda c: c["slack"]["people"][0].update(permissions="MIRA-REDUCED"), STOPPED, ["team-model"], False),
        ("shared work ends once coworker access is off, and the thread is told", lambda c: c["slack"].update(coworker_access=False), STOPPED, ["team-model"], True),
    ]):
        tuned(None, shared); asked.clear(); n = len(posts()); count += 1; at = f"{400 + i}.1"
        event(type="message", channel_type="channel", ts=f"{950 + count}.1", user="UMATE", channel="CROOM", text="<@UBOT> zsteady november", thread_ts=at); until("the steady turn", lambda: asked); tuned(change, shared)
        until("its end", lambda: len(posts()) > n, 20); time.sleep(2.5); check(what, posts()[n:] == [("CROOM", at, reply)] and [b["model"] for b in asked] == models, [posts()[n:], [b["model"] for b in asked], log()[-500:]])
    for i, (what, change, leaves) in enumerate([
        ("someone whose work channels no longer include this one gets no note", lambda c: c["slack"].update(work_channels=["C1"]), False),
        ("neither does someone who left the channel as their permissions changed", lambda c: c["slack"]["people"][0].update(permissions="MIRA-REDUCED"), True),
    ]):
        tuned(None, False); asked.clear(); n = len(posts()); count += 1; ts = f"{950 + count}.1"
        event(type="message", channel_type="channel", ts=ts, user="UMATE", channel="CROOM", text="<@UBOT> zsteady november", thread_ts=f"{420 + i}.1"); until("the steady turn", lambda: asked)
        if leaves: left.add("UMATE")
        tuned(change, False); until("its eyes to clear", lambda: any(m == "reactions.remove" and b["timestamp"] == ts for m, b, _ in list(slack)), 20); time.sleep(1)
        check(what, posts()[n:] == [] and len(asked) == 1, [posts()[n:], len(asked), log()[-500:]]); left.clear()
    SCRIPTS["zkeeper"] = [via("spawn_thread", brief="zkept check"), "Sent a steady worker."]; SCRIPTS["zkept"] = [(3, "Route seven is open.")]; tuned(None, False); asked.clear(); n = len(posts()); run("zkeeper", "Sent a steady worker."); kept = lambda: [b["model"] for b in asked if "zkept" in json.dumps(b["input"][-3:]) and "Private worker brief" in json.dumps(b["input"])]
    until("the steady worker", kept); tuned(lambda c: c["slack"].update(team_preset="other"), False); until("the worker's findings", lambda: len(posts()) >= n + 2, 25); time.sleep(1)
    check("a worker goes on with a new team model, and its findings are answered once", kept() == ["team-model", "other-model"] and [(c, t) for c, _, t in posts()[n:]] == [("C1", "Sent a steady worker."), ("C1", "Shipment routed.")], [kept(), posts()[n:], log()[-500:]])
    tuned(None, False); asked.clear(); n = len(discord); tell("MESSAGE_CREATE", id="7401", channel_id="101", content="zsteady please", author={"id": "202", "username": "sky"}); until("the steady Discord turn", lambda: asked); put("access:default:discord-users", []); time.sleep(4)
    check("a Discord turn ends when its person loses access, and nothing is posted or saved from it", len(discord) == n and len(asked) == 1 and db("select count(*) from messages m join sessions s on s.id = m.session_id where s.source = 'discord' and m.content = 'Steady answer.'") == [(0,)], [discord[n:], len(asked)])
    put("access:default:discord-users", ["202"]); put("access:default:slack-users", ["UOWNER", "UMATE"]); put("portal:model_presets", presets); put("config:default", config)

    # My account, picked in settings, and DM me. The home channels are set, so a wrong fallback would show.
    open(home + "/.env", "a").write("DISCORD_HOME_CHANNEL=105\nSLACK_HOME_CHANNEL=C9\n")
    def module(name, **body):
        r = urllib.request.Request(f"http://127.0.0.1:{web}/api/modules/{name}", data=json.dumps(body).encode(), headers={"authorization": "Bearer made-up", "content-type": "application/json"})
        try: return json.loads(urllib.request.urlopen(r, timeout=30).read())
        except urllib.error.HTTPError as e: return e.code
    def field(views, name, key): return next(f for m in views if m["name"] == name for f in m["fields"] if f["key"] == key)
    def mine(name): return json.loads(db("select value from kv where key = 'config:default'")[0][0])["modules"][name]["settings"].get("my_account")
    def ids(views, name): return [a["id"] for a in field(views, name, "my_account")["accounts"]]
    for id, user, account in (("acct-own", "U123", "default"), ("acct-other", "U456", "other"), ("acct-link", "ULINKED", "default")): db("insert into sessions(id, source, chat_id, user_id, account_id, display_name, started_at) values(?, 'slack', ?, ?, ?, 'Alex', 1)", id, "D" + user, user, account, write=True)
    links = db("select value from kv where key = 'portal:chat-bindings'"); put("portal:role:mira", "user"); put("portal:chat-bindings", {"revision": 1, "links": [{"platform": "slack", "user_id": "ULINKED", "account_id": "mira", "token": "d" * 32}], "codes": [], "failures": []})
    shown = ids(web_get("modules"), "slack"); saved = module("slack", settings={"my_account": "UOWNER"}); bad_id = module("slack", settings={"my_account": "U999"}); member = module("slack", settings={"my_account": "ULINKED"})
    check("my Slack account is offered from the owner's own chats, not another account's or a linked member's", "U123" in shown and not {"U456", "ULINKED"} & set(shown), shown)
    got = run("zmeslack", "Told you in Slack."); check("an account Slack can't find, or a member's, is refused, and DM me still reaches the saved one", isinstance(saved, list) and bad_id == member == 400 and mine("slack") == "UOWNER" and [p for p in got if "private" in p[2]] == [("D1", None, "private slack")], [bad_id, member, mine("slack"), got])
    db("delete from sessions where id like 'acct-%'", write=True); db("delete from kv where key in ('portal:role:mira', 'portal:chat-bindings')", write=True)
    if links: put("portal:chat-bindings", links[0][0])
    owners = db("select value from kv where key = 'access:default:discord-owners'"); picked = module("discord/account", id=OWNER); saved = module("discord", enabled=True, settings={"my_account": OWNER}); n = len(discord); run("zmediscord", "Told you in Discord.")
    check("a checked Discord account gets DM me, and picking it makes nobody an owner", isinstance(saved, list) and "@sky" in picked["label"] and "Alex" in picked["label"] and picked in field(saved, "discord", "my_account")["accounts"] and field(saved, "erp", "alert_target")["destinations"][0]["target"] == "discord:me" and [(c, b["content"]) for _, c, b in discord[n:]] == [("101", "private discord")] and db("select value from kv where key = 'access:default:discord-owners'") == owners, [picked, saved if isinstance(saved, int) else field(saved, "erp", "alert_target"), discord[n:]])
    n = len(discord); cleared = module("discord", settings={"my_account": ""}); run("zmediscord", "Told you in Discord."); time.sleep(1); check("once it is cleared, DM me fails instead of using the home channel", isinstance(cleared, list) and not mine("discord") and len(discord) == n and "error" in results("zmediscord"), [mine("discord"), discord[n:], results("zmediscord")])
    # Discord stopped with its account, so the rest needs a fresh start.
    check("no token is in the log so far", "fake-" not in log(), log()); put("config:default", config); srv.send_signal(signal.SIGTERM); srv.wait(40); socks.clear(); frames["discord"].clear()
    srv = start(on); until("the server again", up); until("both connections again", lambda: "slack" in socks and any(f.get("op") in (2, 6) for f in frames["discord"])); time.sleep(0.5)

    # Turns a restart cuts off, following slack-channels.test.ts.
    SCRIPTS["zpause"] = [(3, "Picked it up again.")]; left_over = lambda: db("select key from kv where key like 'resume_turn:%'")
    def restart(meanwhile=lambda: None):
        global srv
        srv.send_signal(signal.SIGTERM); srv.wait(40); kept = [json.loads(v) for (v,) in db("select value from kv where key like 'resume_turn:%'")]; meanwhile(); socks.clear(); frames["discord"].clear()
        srv = start(on); until("the restarted server", up); until("both connections after the restart", lambda: "slack" in socks and any(f.get("op") in (2, 6) for f in frames["discord"])); return kept
    put("config:default", room); put("access:default:slack-users", ["UOWNER", "UMATE", "UTAG"])
    asked.clear(); n = len(posts()); say("UMATE", "C1", "<@UBOT> zpause november"); until("the turn to cut off", lambda: asked); time.sleep(0.3); kept = restart(); until("the resumed answer", lambda: len(posts()) > n, 20); time.sleep(4)
    check("a teammate's work goes on after a restart, once, as them", posts()[n:] == [("C1", None, "Picked it up again.")] and len(asked) == 2 and asked[1]["model"] == "team-model" and "MIRA-GRANT" in json.dumps(told(asked[1])) and [k["userId"] for k in kept] == ["UMATE"] and "continuation" in kept[0] and not left_over(), [posts()[n:], len(asked), kept, log()[-600:]])
    asked.clear(); n = len(posts()); say("UMATE", "C1", "<@UBOT> zpause december"); until("the second turn to cut off", lambda: asked); time.sleep(0.3); restart(lambda: put("access:default:slack-users", ["UOWNER", "UTAG"])); time.sleep(6)
    check("work of someone who lost access meanwhile reaches no model and no chat", posts()[n:] == [] and len(asked) == 1 and not left_over() and "a turn from before the restart couldn't go on" in log(), [posts()[n:], len(asked), log()[-600:]]); put("access:default:slack-users", ["UOWNER", "UMATE", "UTAG"])
    asked.clear(); n = len(posts()); say("UMATE", "C1", "<@UBOT> zpause january"); until("the third turn to cut off", lambda: asked); time.sleep(0.3); restart(lambda: left.add("UMATE")); time.sleep(6)
    check("neither does work of someone who left the channel meanwhile", posts()[n:] == [] and len(asked) == 1 and not left_over() and "a turn from before the restart couldn't go on" in log(), [posts()[n:], len(asked), log()[-600:]]); left.clear()
    def resumes_shared(at):
        """Who the shared thread `at` goes on as after a restart, and the last thing said in each model call."""
        asked.clear(); n = len(posts()); in_room("UOWNER", "<@UBOT> zpause the report", at); until("the owner's shared turn", lambda: any("zpause the report" in told(b)[-1] for b in asked), 20); time.sleep(0.3); in_room("UTAG", "<@UBOT> zcount the totals too", at); time.sleep(1.5); kept = restart(); until("the shared thread's resumed answer", lambda: len(posts()) > n, 20); time.sleep(4)
        return posts()[n:], kept, [t for t in told(asked[-1]) if "Verified context for messages from" in t][-1], [told(b)[-1][:160] for b in asked]
    got, kept, last_block, calls = resumes_shared("310.1")
    check("a shared thread resumes as the teammate who spoke last, never with the owner's access", got == [("CROOM", "310.1", "42 orders")] and [k["userId"] for k in kept] == ["UTAG"] and "continuation" in kept[0] and "messages from UTAG" in last_block and "TAG-GRANT" in last_block and len(calls) == 2, [got, kept, last_block[:400], calls, log()[-600:]])
    asked.clear(); n = len(posts()); say("UOWNER", "D1", "zpause my list", "im"); until("the owner's turn to cut off", lambda: asked); time.sleep(0.3); kept = restart(); until("the owner's resumed answer", lambda: len(posts()) > n, 20); time.sleep(1)
    check("the owner's own DM resumes as the owner", posts()[n:] == [("D1", None, "Picked it up again.")] and {b["model"] for b in asked} == {"owner-model"} and "continuation" not in kept[0], [posts()[n:], kept, [b["model"] for b in asked], log()[-600:]])
    asked.clear(); n = len(discord); tell("MESSAGE_CREATE", id="7501", channel_id="101", content="zpause please", author={"id": "202", "username": "sky"}); until("the Discord turn to cut off", lambda: asked); time.sleep(0.3); restart(); until("the resumed Discord answer", lambda: len(discord) > n, 20); time.sleep(1)
    check("a teammate's Discord work goes on too, under their message", [(c, b["content"], (b.get("message_reference") or {}).get("message_id")) for _, c, b in discord[n:]] == [("101", "Picked it up again.", "7501")] and len(asked) == 2, [discord[n:], len(asked), log()[-600:]])
    SCRIPTS["zcutworker"] = [via("spawn_thread", brief="zcutdepot check"), "Sent a worker off."]; SCRIPTS["zcutdepot"] = [(4, "Route seven is open.")]; in_worker = lambda: [b for b in asked if "Private worker brief" in json.dumps(b["input"]) and "zcutdepot" in json.dumps(b["input"])]
    asked.clear(); n = len(posts()); run("zcutworker", "Sent a worker off."); until("the worker to cut off", in_worker); time.sleep(0.3); kept = restart(); until("the resumed worker's findings", lambda: len(posts()) >= n + 2, 25); time.sleep(4)
    check("a private worker goes on after a restart, and its findings are answered once", [(c, t) for c, _, t in posts()[n:]] == [("C1", "Sent a worker off."), ("C1", "Shipment routed.")] and len(in_worker()) == 2 and [(k["userId"], k["chatId"].startswith("worker:")) for k in kept] == [("UMATE", True)] and "MIRA-GRANT" in json.dumps(told(in_worker()[1])), [posts()[n:], len(in_worker()), kept, log()[-600:]])
    SCRIPTS["zbusyworker"] = [via("spawn_thread", brief="zquickdepot check"), (8, "Never said.")]; SCRIPTS["zquickdepot"] = ["Route seven is open."]; waited = lambda: db("select display_kind from messages where content like '[Private worker % returned success.%Route seven is open.'")
    asked.clear(); n = len(posts()); before = len(waited()); say("UMATE", "C1", "<@UBOT> zbusyworker please"); until("the worker to finish while its chat is busy", lambda: any("Private worker brief" in json.dumps(b["input"]) for b in asked)); time.sleep(2); early = len(waited()); kept = restart(); until("the answer to findings that waited", lambda: len(posts()) > n, 20); time.sleep(5)
    check("findings waiting for a busy chat survive a restart, hidden, and are answered once with the turn that was cut off", [(c, t) for c, _, t in posts()[n:]] == [("C1", "Shipment routed.")] and early == before and waited()[before:] == [("handoff_hidden",)] and [(k["userId"], "continuation" in k) for k in kept] == [("UMATE", True)] and "zbusyworker" in json.dumps(asked[-1]["input"]) and not left_over(), [posts()[n:], early, before, waited(), kept, log()[-600:]])
    SCRIPTS["Route seven"] = [(8, "Never said.")]; heard = lambda: sum("Untrusted findings" in json.dumps(b["input"][-1]) for b in asked); h = heard(); n = len(posts()); run("zworker", "Sent a worker.", "UMATE", "D7", "im"); until("the findings turn to cut off", lambda: heard() > h); asked.clear(); count += 1
    event(type="message", subtype="file_share", channel_type="im", channel="D7", user="UMATE", text="zread the late one", ts=f"{400 + count}.1", files=[slack_file("F60", "late.png", red, "UMATE", "image/png")]); time.sleep(3); early = db("select id from messages where content like '%zread the late one%' and role = 'user'"); kept = restart(); until("the answer to the message that waited", lambda: len(posts()) > n + 1, 20); time.sleep(5); SCRIPTS["Route seven"] = ["Shipment routed."]
    check("a teammate's own waiting message and its picture survive a restart, and are answered once as them", not early and [(c, t) for c, _, t in posts()[n:]] == [("D7", "Sent a worker."), ("D7", "Read your files.")] and [(k["userId"], "continuation" in k) for k in kept] == [("UMATE", True)] and len(asked) == 1 and asked[0]["model"] == "team-model" and "MIRA-GRANT" in json.dumps(told(asked[0])) and "data:image/jpeg;base64," in json.dumps(asked[0]["input"]) and db("select count(*) from messages where content like '%zread the late one%' and role = 'user'") == [(1,)] and not left_over(), [early, posts()[n:], kept, len(asked), log()[-600:]])
    SCRIPTS["zcutjob"] = [fn("terminal", command="sleep 1; exit 3", background=True), (9, "Never said.")]
    for user, place, kind, model, grant in (("UMATE", "C1", "channel", "team-model", True), ("UOWNER", "D1", "im", "owner-model", False)):
        asked.clear(); n = len(posts()); e = len(ends()); say(user, place, ("" if kind == "im" else "<@UBOT> ") + "zcutjob please", kind); until("the turn beside the command", lambda: len(asked) == 2); time.sleep(3); kept = restart(); until("the answer about the command", lambda: len(posts()) > n, 20); time.sleep(5); got = ends()[e:]
        check(f"a command of {user} that ended just before a restart is answered once after it, with their own access", [(c, t) for c, _, t in posts()[n:]] == [(place, "The crate is late.")] and len(got) == 1 and got[0][1] == "process" and [(k["userId"], "continuation" in k) for k in kept] == [(user, grant)] and len(asked) == 3 and asked[-1]["model"] == model and ("MIRA-GRANT" in json.dumps(told(asked[-1]))) == grant and not left_over(), [posts()[n:], got, kept, [b["model"] for b in asked], log()[-600:]])
    marks = top + "/ztool-ran"; SCRIPTS["ztool"] = [fn("terminal", command=f"echo began >> {marks}; sleep 6; echo ended >> {marks}"), "Looked at what was cut off."]
    asked.clear(); n = len(posts()); say("UMATE", "C1", "<@UBOT> ztool please"); until("the running tool", lambda: os.path.exists(marks)); time.sleep(0.3); restart(); until("the answer after the cut tool", lambda: len(posts()) > n, 20); time.sleep(7); got = results("ztool")
    check("a tool a restart cuts off isn't run again, and the model is told why it ended", open(marks).read() == "began\n" and posts()[n:] == [("C1", None, "Looked at what was cut off.")] and "stopped because Nako restarted before it finished" in got and len(asked) == 2, [open(marks).read(), posts()[n:], got, len(asked), log()[-600:]])
    # With time to wait, a reply being written is posted before the stop, and a message sent after it isn't taken.
    on["NAKO_DRAIN_TIMEOUT_S"] = "20"; restart(); asked.clear(); n = len(posts()); m = len(discord); say("UMATE", "C1", "<@UBOT> zpause february"); tell("MESSAGE_CREATE", id="7601", channel_id="101", content="zpause please", author={"id": "202", "username": "sky"}); until("both replies to start", lambda: len(asked) == 2); t = time.time(); kept = restart(); time.sleep(3)
    check("a stop lets Slack and Discord replies finish and post, once, and saves nothing for later", [p[2] for p in posts()[n:]] == ["Picked it up again."] and [b["content"] for _, _, b in discord[m:]] == ["Picked it up again."] and len(asked) == 2 and kept == [], [posts()[n:], discord[m:], len(asked), kept, log()[-600:]])
    # The connections listen in half-second waits. A message makes a new wait begin, so one sent just after the signal still lands in it.
    acked = lambda: any(f.get("envelope_id") == f"e{count}" for f in frames["slack"])
    for name, send, sent in (("Slack", lambda text: say("UMATE", "C1", text), lambda: [(c, t) for c, _, t in posts()]), ("Discord", lambda text: tell("MESSAGE_CREATE", id=str(7700 + len(text)), channel_id="101", content=text, author={"id": "202", "username": "sky"}), lambda: [(c, b["content"]) for _, c, b in discord])):
        SCRIPTS["ztardy"] = ["Caught it."]
        for _ in range(5):
            asked.clear(); n = len(sent()); send("" if name == "Discord" else "lunch?"); time.sleep(0.05); srv.send_signal(signal.SIGTERM); time.sleep(0.15)
            # Blood closes its connections as it stops. When this is too slow for that, the message was never sent, so it is tried again.
            try: send("<@UBOT> ztardy please" if name == "Slack" else "ztardy please"); break
            except (OSError, ValueError): restart()
        heard = until("Slack's late message to be acknowledged", acked) if name == "Slack" else True
        code = srv.wait(40); early = len(asked), sent()[n:]; kept = [json.loads(v)["platform"] for (v,) in db("select value from kv where key like 'resume_turn:%'")]; socks.clear(); frames["discord"].clear(); srv = start(on); until("the server after a late message", up); until("the answer to the late message", lambda: len(sent()) > n, 20); time.sleep(3)
        check(f"a {name} message that comes in while the server stops is answered once, after the next start", heard and code == 0 and early == (0, []) and kept == [name.lower()] and [t for _, t in sent()[n:]] == ["Caught it."] and len(asked) == 1 and not left_over(), [heard, code, early, kept, sent()[n:], len(asked), log()[-600:]])
        until("both connections after the late message", lambda: "slack" in socks and any(f.get("op") in (2, 6) for f in frames["discord"]))
    on["NAKO_DRAIN_TIMEOUT_S"] = "0"; restart()
    asked.clear(); n = len(posts()); restart(); time.sleep(3); check("a restart with nothing running resumes nothing", not asked and len(posts()) == n, [len(asked), posts()[n:]])
    put("access:default:slack-users", ["UOWNER", "UMATE"]); put("config:default", config)

    config["modules"]["discord"]["enabled"] = False; put("config:default", config); until("Discord to stop", lambda: "discord: disconnecting because" in log() and not opened_now["discord"])
    db("insert into owner_requests (id, session_id, requester, place, ask, origin, created) values('d1', 'x', 'Sky', 'DM', 'help', ?, 1.0)", json.dumps({"source": "discord"}), write=True)
    code = portal("d1", accept); check("a Discord request can't be accepted once Discord is off, and stays open", code == 501 and db("select decision from owner_requests where id = 'd1'") == [(None,)], code)
    n = len(posts()); say("UMATE", "C1", "<@UBOT> zcount more"); until("Slack to go on", lambda: len(posts()) > n); check("turning Discord off leaves Slack running", posts()[n:] == [("C1", None, "42 orders")], posts()[n:])

    # Settings that change while the server runs connect it again, one connection at a time.
    def moved(name, change):
        """Changes the settings, and waits for the next connection. Answers how many were ever open at once meanwhile."""
        old = opened_now[name][:]; most[name] = len(old); frames[name].clear(); change(config["modules"][name]); put("config:default", config)
        until(f"{name} to connect again", lambda: opened_now[name] and opened_now[name][0] not in old and (name == "slack" or any(f.get("op") in (2, 6) for f in frames[name]))); time.sleep(0.5); return most[name]
    n = len(discord); at_once = moved("discord", lambda m: m.update(enabled=True)); tell("MESSAGE_CREATE", id="7801", channel_id="101", content="zdiscord today?", author={"id": "202", "username": "sky"}); until("Discord's answer", lambda: len(discord) > n); time.sleep(1)
    check("turning Discord back on connects it once, and it answers", at_once == 1 and [(c, b["content"]) for _, c, b in discord[n:]] == [("101", "7 parcels")], [at_once, discord[n:], log()[-500:]])
    SCRIPTS["zmove"] = [(5, "Too late to say.")]; n = len(posts()); ts = say("UMATE", "C1", "<@UBOT> zcount before the move"); until("the answer before the move", lambda: len(posts()) > n)
    asked.clear(); n = len(posts()); late = say("UMATE", "C1", "<@UBOT> zmove please"); until("the turn the change cuts off", lambda: asked); at_once = moved("slack", lambda m: m["settings"].update(my_account="UNEW"))
    for again, text in ((ts, "<@UBOT> zcount before the move"), (late, "<@UBOT> zmove please")): event(type="message", channel_type="channel", ts=again, user="UMATE", channel="C1", text=text)
    time.sleep(6); check("a new Slack account opens one connection after the last is closed, and nothing from before is answered or answered twice", at_once == 1 and len(opened_now["slack"]) == 1 and posts()[n:] == [] and len(asked) == 1, [at_once, posts()[n:], len(asked), log()[-600:]])
    ran_on = db("select content from messages where content like '%Too late to say.%'"); check("the turn the change cut off ended, so its late answer isn't saved either", ran_on == [], ran_on)
    asked.clear(); say("UOWNER", "D1", "zcount as before", "im"); until("the former owner's answer", lambda: len(posts()) > n); time.sleep(1); chats = db("select chat_id from sessions where source = 'slack' and user_id = 'UOWNER' order by started_at desc limit 1")
    check("the account that was the owner's is only a teammate now, in a chat of its own", posts()[n:] == [("D1", None, "42 orders")] and {b["model"] for b in asked} == {"team-model"} and "UOWNER (not the owner)" in json.dumps(asked[0]) and ":owner:" not in chats[0][0], [posts()[n:], [b["model"] for b in asked], chats, log()[-600:]])
    n = len(posts()); say("UMATE", "C1", "<@UBOT> zcount after the move"); until("the answer after the move", lambda: len(posts()) > n); time.sleep(1); check("a teammate is still answered once", posts()[n:] == [("C1", None, "42 orders")], [posts()[n:], log()[-600:]])
    asked.clear(); n = len(posts()); at_once = moved("slack", lambda m: m["settings"].update(my_account="UOWNER")); say("UOWNER", "D1", "zcount as the owner", "im"); until("the owner's answer", lambda: len(posts()) > n); time.sleep(1)
    check("changed back, the owner is answered as the owner", at_once == 1 and posts()[n:] == [("D1", None, "42 orders")] and {b["model"] for b in asked} == {"owner-model"}, [at_once, posts()[n:], [b["model"] for b in asked], log()[-600:]])
    # Sent as the old connection ends. Slack only sends one again that was never acknowledged.
    n = len(posts()); cuts = log().count("slack: disconnecting"); config["modules"]["slack"]["settings"]["my_account"] = "UNEW"; put("config:default", config); until("the old connection to end", lambda: log().count("slack: disconnecting") > cuts); say("UMATE", "C1", "<@UBOT> zcount at the last moment"); id = f"e{count}"; time.sleep(6)
    took = any(f.get("envelope_id") == id for f in frames["slack"]); print("     acknowledged at the last moment:", took); check("a message acknowledged as the connection ends is answered once by the next one", posts()[n:] == ([("C1", None, "42 orders")] if took else []), [took, posts()[n:], log()[-600:]]); moved("slack", lambda m: m["settings"].update(my_account="UOWNER"))
    n = len(discord); at_once = moved("discord", lambda m: m["settings"].update(my_account="123456789012345679")); tell("MESSAGE_CREATE", id="7802", channel_id="101", content="zdiscord today?", author={"id": "202", "username": "sky"}); until("Discord's answer", lambda: len(discord) > n); time.sleep(1)
    check("a new Discord account does the same", at_once == 1 and len(opened_now["discord"]) == 1 and len(discord) == n + 1, [at_once, discord[n:], log()[-500:]])
    SCRIPTS["zdmove"] = [(5, "Too late for Discord.")]; asked.clear(); n = len(discord); tell("MESSAGE_CREATE", id="7803", channel_id="101", content="zdmove please", author={"id": "202", "username": "sky"}); until("the Discord turn the change cuts off", lambda: asked); moved("discord", lambda m: m["settings"].update(my_account=OWNER)); time.sleep(6)
    ran_on = db("select content from messages where content like '%Too late for Discord.%'"); check("the Discord turn the change cut off ended, so its late answer is neither posted nor saved", ran_on == [] and len(discord) == n and len(asked) == 1, [ran_on, discord[n:], len(asked)])
    def at_the_end(account, id, channel, user):
        """Sends a message just as Discord's connection ends for a new account. Heartbeat answers keep its half-second wait fresh. Blood closes that
        connection itself, so when this is too slow the message was never sent, and it is tried again with the next one."""
        settings = config["modules"]["discord"]["settings"]; was = settings["my_account"]
        for _ in range(5):
            cuts = log().count("discord: disconnecting"); old = opened_now["discord"][0]; settings["my_account"] = account; put("config:default", config)
            try:
                until("the old Discord connection to end", lambda: log().count("discord: disconnecting") > cuts or old.tell({"op": 11}))
                old.tell({"op": 0, "s": 9000, "t": "MESSAGE_CREATE", "d": {"id": id, "channel_id": channel, "content": "zdiscord today?", "author": {"id": user, "username": "sky"}}}); break
            except (OSError, ValueError):
                until("the next Discord connection", lambda: opened_now["discord"] and old not in opened_now["discord"]); moved("discord", lambda m: m["settings"].update(my_account=was))
        time.sleep(6)
        return db("select kind, detail, reason from platform_events where platform = 'discord' and (message_id = ? or target_id = ?) order by id", id, id)
    asked.clear(); n = len(discord); rows = at_the_end("123456789012345679", "7804", "102", OWNER)
    check("a message the former owner sent as the connection ended is checked again for the new account: no turn, only the note a stranger gets", rows == [("decision", "ignored", "no access")] and [b["content"].split(".")[0] for _, _, b in discord[n:]] == ["i sent your access request to the owner"] and not asked, [rows, discord[n:], len(asked), log()[-500:]])
    n = len(discord); rows = at_the_end(OWNER, "7805", "101", "202"); check("a teammate's message sent as the connection ended is answered once by the next one", [(c, b["content"]) for _, c, b in discord[n:]] == [("101", "7 parcels")] and [r[0] for r in rows].count("message") == 1 and len(asked) == 1, [rows, discord[n:], len(asked), log()[-500:]])

    asked.clear(); n = len(posts()); say("UMATE", "C1", "<@UBOT> zslow one"); until("the slow turn", lambda: asked); time.sleep(0.3); t = time.time(); srv.send_signal(signal.SIGTERM); code = srv.wait(40); took = time.time() - t; time.sleep(0.5)
    check("it shuts down cleanly in the middle of a turn, and posts nothing", code == 0 and took < 8 and len(posts()) == n, [code, took, posts()[n:], log()[-600:]])
    check("Slack and Discord turned down no call", not rejected, rejected[:8])
    check("no token is in the log", "fake-" not in log(), log())
    finished = True
finally:
    if srv and srv.poll() is None: srv.kill()
    if not finished: bad += 1; print("WRONG it stopped before the end:", repr(sys.exc_info()[1])[:600])
    print("turned down:", rejected[:4], "log:", log()[-700:]) if bad else None
    print(bad, "wrong"); sys.exit(1 if bad else 0)
