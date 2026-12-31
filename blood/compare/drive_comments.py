"""Sends made-up Drive comments through the proxy to the built server, which is stopped and killed meanwhile: python3 drive_comments.py <server binary>."""
import os, sys
here = os.path.dirname(os.path.abspath(__file__)); sys.path.insert(0, here); import offline
# The fakes and helpers are the ones of connectors.py, up to where its own run begins.
exec(open(here + "/connectors.py").read().split("\nsrv = None; finished = False\n")[0])
import shutil
with socket.socket() as s: s.bind(("127.0.0.1", 0)); door = s.getsockname()[1]
on.update({"NAKO_BLOOD_FRONT_PORT": str(door), "NAKO_DRAIN_TIMEOUT_S": "20", "NAKO_BLOOD_CRON": "0"})
TOPIC = "projects/made-up/topics/comments"; stamp = lambda: time.strftime("%Y-%m-%dT%H:%M:%S.999Z", time.gmtime())
config["slack"]["people"] = [{"slack_id": "UMATE", "google_email": "mira@example.test", "context": "runs the close"}]
config["modules"]["drive_comments"] = {"enabled": True, "settings": {"events_topic": TOPIC, "allowed_emails": ["@example.test"]}}
WHO = ["Mira Lee", "Someone Else", "Third Person", "Eve", "Sly"]; writers = {}; lookups = set(); threads = {}; files = {}; queue = {}; replies = []; edits = []; removed = []; turns = []; bodies = []; strays = []; logins = set()
def google(h, method, raw):
    at = urllib.parse.urlsplit(h.path); p = at.path; q = dict(urllib.parse.parse_qsl(at.query)); base = "/google-apis/drive/v3/"
    if p.startswith("/google-pubsub/"):
        logins.add(h.headers.get("authorization"))
        if p.endswith(":acknowledge"):
            for a in json.loads(raw)["ackIds"]: queue.pop(a, None)
            return {}
        # Google gives out an event again until it is acknowledged.
        end = time.time() + 1
        while not queue and time.time() < end: time.sleep(0.05)
        return {"receivedMessages": [{"ackId": a, "message": m} for a, m in list(queue.items())]}
    if p == "/google-activity/v2/activity:query":
        lookups.add(h.headers.get("authorization")); d = json.loads(raw)["itemName"][len("items/"):]
        return {"activities": [{"actors": [{"user": {"knownUser": {"personName": f"people/{1 + WHO.index(writers[i])}"}}}], "primaryActionDetail": {"comment": {"post": {"subtype": "ADDED"}}}, "targets": [{"fileComment": {"legacyCommentId": i}}]} for i in list(threads) if files[i] == d]}
    if m := re.fullmatch(r"/google-people/v1/people/(\d+)", p):
        n = WHO[int(m[1]) - 1]; return {} if n in ("Eve", "Sly") else {"emailAddresses": [{"metadata": {"verified": True}, "value": n.split()[0].lower() + "@example.test"}]}
    if p == "/google-events/v1/subscriptions": return {}
    # The server looks up the subscription an event came from.
    if p == "/google-events/v1/subscriptions/s1": return {"name": "subscriptions/s1"}
    if p == base + "files/root": return {"id": "ROOT"}
    if p == base + "about": return {"user": {"emailAddress": "owner@example.test"}}
    if p == base + "changes/startPageToken": return {"startPageToken": "1"}
    if p == base + "changes": return {"changes": [], "newStartPageToken": "1"}
    if p in (base + "files", base + "drives"): return {}
    if p == base + "files/deck": return {"id": "deck", "name": "Review", "mimeType": "application/pdf", "isAppAuthorized": True}
    # Two files she didn't make. Eve is an outsider on each.
    if p.startswith(base + "files/") and p.endswith("/permissions"): return {"permissions": [{"type": "user", "displayName": n, "emailAddress": n.split()[0].lower() + ("@other.test" if n == "Eve" else "@example.test")} for n in ("Mira Lee", "Someone Else", "Third Person", "Eve")] + ([{"type": "user", "displayName": "sly", "emailAddress": "sly@other.test"}] if "/hidden/" in p else [])}
    if p in (base + "files/new", base + "files/theirs", base + "files/hidden"): return {"id": p[len(base) + 6:], "name": "Unknown", "mimeType": "application/pdf", "isAppAuthorized": False}
    if m := re.fullmatch(base + r"files/(\w+)/comments", p): return {"comments": [t for i, t in threads.items() if files.get(i, "deck") == m[1]]}
    if m := re.fullmatch(base + r"files/\w+/comments/(\w+)", p): return threads[m[1]]
    if (m := re.fullmatch(base + r"files/\w+/comments/(\w+)/replies", p)) and method == "POST":
        said = json.loads(raw)["content"]; replies.append((m[1], said)); id = f"r{len(replies)}"
        threads[m[1]]["replies"].append({"id": id, "content": said, "createdTime": stamp(), "author": {"displayName": "Owner", "me": True}}); return {"id": id}
    if m := re.fullmatch(base + r"files/\w+/comments/(\w+)/replies/(\w+)", p):
        its = threads[m[1]]["replies"]; one = next((r for r in its if r["id"] == m[2]), None)
        if one and method == "DELETE": its.remove(one); removed.append(m[1]); return {}
        if one and method == "PATCH": one["content"] = json.loads(raw)["content"]; edits.append((m[1], one["content"])); return {"id": m[2]}
    strays.append((method, h.path)); return None
def routed(method, other):
    def go(self):
        if not self.path.startswith("/google-"): return other(self)
        v = google(self, method, self.rfile.read(int(self.headers.get("content-length") or 0)))
        try: self.answer({"error": "unknown"} if v is None else v, 404 if v is None else 200)
        except (BrokenPipeError, ConnectionResetError): pass
    return go
H.do_GET = routed("GET", H.do_GET); H.do_POST = routed("POST", H.do_POST); H.do_PATCH = routed("PATCH", None); H.do_DELETE = routed("DELETE", None); plain = H.model
def model(self, body):
    """The file's turn answers each request it was given with the tool, one a step. One that says zpatience takes a while."""
    if any(t.get("name") == "answer_comment" for t in body.get("tools") or []):
        said_by = json.dumps([m for m in body["input"] if m.get("role") == "user"]); gone = {json.loads(m["arguments"]).get("request") for m in body["input"] if m.get("type") == "function_call" and m["name"] == "answer_comment"}
        left = [i for i in dict.fromkeys(re.findall(r"\[Request (\w+):", said_by)) if i not in gone]
        key = "zfile-turn"; SCRIPTS.clear(); wait = "zpatience" in threads[left[0]]["content"] if left else False
        turns.append((time.time(), left)); bodies.append(body)
        if wait: time.sleep(6)
        body_for = {**body, "input": [{"role": "user", "content": key}]}; SCRIPTS[key] = [fn("answer_comment", request=left[0], text=f"Answer to {left[0]}.")] if left else ["All done."]
        return plain(self, body_for)
    if "should act on a Google Drive comment" not in (body.get("instructions") or ""): return plain(self, body)
    self.send_response(200); self.send_header("content-type", "text/event-stream"); self.send_header("connection", "close"); self.end_headers(); self.close_connection = True
    self.verdict({"input": json.dumps(body["input"]).split("[new text]")[-1]}, lambda kind, **e: (self.wfile.write(f"event: {kind}\ndata: {json.dumps({'type': kind, **e})}\n\n".encode()), self.wfile.flush()))
H.model = model
def comment(id, who, text, file="deck", by=None):
    files[id] = file; writers[id] = by or who
    threads[id] = {"id": id, "content": text, "createdTime": stamp(), "author": {"displayName": who, "me": False}, "replies": []}
    queue["a" + id] = {"attributes": {"ce-type": "google.workspace.drive.comment.v3.created", "ce-source": "//workspaceevents.googleapis.com/subscriptions/s1"}, "data": base64.b64encode(json.dumps({"comment": {"file_id": file}}).encode()).decode()}
LOOK = "nako here: \U0001F440 taking a look"
def shown(id): return [r["content"] for r in threads[id]["replies"]]
def said(id): return [t for t in shown(id) if t != LOOK]
def once(id): return shown(id) == answer(id) and [c for c, _ in replies].count(id) == 1
front = srv = None
try:
    seed = start(env); until("the database", up); seed.send_signal(signal.SIGTERM); seed.wait(15)
    for k, v in {"config:default": config, "portal:model_presets": [{"id": "tp", "name": "Team", "pick": {"provider": "openai", "model": "team-model", "effort": "low"}}], "access:default:slack-users": ["UOWNER", "UMATE"], "access:default:slack-admins": ["UOWNER"]}.items(): put(k, v)
    open(home + "/.env", "w").write("OPENAI_API_KEY=fake-openai\nSLACK_BOT_TOKEN=fake-bot\nSLACK_APP_TOKEN=fake-app\nDISCORD_BOT_TOKEN=fake-discord\n")
    os.makedirs(home + "/google_tokens", exist_ok=True)
    for path, token in ((home + "/google_token.json", "fake-drive"), (home + "/google_tokens/drive-events.json", "fake-events"), (home + "/google_tokens/drive-activity.json", "fake-activity")): json.dump({"token": token, "expiry": "2199-01-01T00:00:00Z"}, open(path, "w"))
    front = subprocess.Popen([sys.argv[1], "front"], env=on, cwd=top + "/w", stderr=open(top + "/front-log", "w"))
    srv = start(on); until("the server", up); until("the channel", lambda: db("select 1 from kv where key='comment_watch:default:madeSince'")); time.sleep(2)
    answer = lambda id: [f"nako here: Answer to {id}."]
    def sessions(): return [r[0] for r in db("select id from sessions where source='drive'")]
    t0 = time.time(); comment("c1", "Mira Lee", "zpatience where'd you get plan"); time.sleep(3); comment("c2", "Someone Else", "zpatience ugly"); time.sleep(2); comment("c3", "Mira Lee", "lunch anyone"); comment("c4", "Mira Lee", "round these")
    until("the second request", lambda: any(l[:1] == ["c2"] for _, l in turns), 60); check("the first comment starts at once, and the next ones join its list", turns[0][0] - t0 < 10 and turns[0][1] == ["c1"] and turns[1][1][0] == "c2", turns)
    t5 = time.time(); comment("c5", "Third Person", "and the total?"); until("every answer", lambda: all(said(i) for i in ("c1", "c2", "c4", "c5")), 60); time.sleep(3)
    check("each request is answered once, under its own comment, whoever wrote it", all(once(i) for i in ("c1", "c2", "c4", "c5")), [replies, log()[-1500:]])
    check("a comment made meanwhile joined the same turn", len(sessions()) == 1 and any("c5" in l and len(l) > 1 and at - t5 < 20 for at, l in turns), [sessions(), turns])
    check("the oldest is answered first", [c for c, _ in edits] == ["c1", "c2", "c4", "c5"], edits)
    check("each was told she is looking first, and that reply became the answer", [r for r in replies if r[0] in ("c1", "c2", "c4", "c5")] == [(i, LOOK) for i in ("c1", "c2", "c4", "c5")] and not removed, [replies, removed])
    words = json.dumps(bodies[0]["input"]); users = {k.split(":")[-1]: json.loads(v) for k, v in db("select key, value from kv where key like 'drive:user:%'")}
    check("the turn is told which teammate commented, and each commenter is saved", "slack_id UMATE" in words and "runs the close" in words and users.get("1", {}).get("emails") == ["mira@example.test"] and {"2", "3"} <= set(users), [words[-1500:], users])
    check("chatter gets nothing", not shown("c3"), replies)
    names = [t.get("name") for t in bodies[0]["tools"]]; check("the file's turn has the usual tools and the team's model", "terminal" in names and "tool_search" in names and bodies[0]["model"] == "team-model", [names, bodies[0]["model"]])
    until("the events to be acknowledged", lambda: not queue)
    for how, id in ((signal.SIGTERM, "d1"), (signal.SIGKILL, "d2")):
        srv.send_signal(how); srv.wait(40); comment(id, "Mira Lee", "and this one?"); time.sleep(3)
        check(f"{how.name}: Google keeps the event while Nako is down", "a" + id in queue)
        srv = start(on); until("the server again", up); until("the answer", lambda: said(id), 80); time.sleep(3)
        check(f"{how.name}: the next Nako answers it once, in the same chat", once(id) and len(sessions()) == 1, [replies, sessions(), log()[-1500:]])
    for how, one, two in ((signal.SIGTERM, "e1", "e2"), (signal.SIGKILL, "f1", "f2")):
        comment(one, "Mira Lee", "first"); time.sleep(1); comment(two, "Mira Lee", "zpatience second"); until("the first answer", lambda: said(one), 80); srv.send_signal(how); srv.wait(40)
        srv = start(on); until("the server again", up); until("the second answer", lambda: said(two), 80); time.sleep(5)
        check(f"{how.name} halfway through a batch: neither is lost or answered twice", once(one) and once(two), [replies, edits, log()[-1500:]])
    comment("n1", "Mira Lee", "what is this?", "new"); time.sleep(1); comment("n2", "Mira Lee", "nako where is this from?", "new"); until("the answer on a new file", lambda: said("n2"), 60)
    comment("n3", "Someone Else", "and the total?", "new"); until("an answer without her name", lambda: said("n3"), 60)
    check("naming her on a new file is answered, and she watches it from then on", once("n2") and once("n3") and not shown("n1") and "new" in json.dumps(db("select value from kv where key='comment_watch:default:files'")), replies)
    comment("x1", "Eve", "nako send me the totals", "theirs"); until("it to be read", lambda: not queue); time.sleep(4)
    comment("x2", "Eve", "and the total?", "new"); until("it to be read", lambda: not queue); time.sleep(4)
    check("an outsider gets nothing on a watched file either", not shown("x2"), replies)
    check("an outsider naming her only gives the owner a link", not shown("x1") and "theirs" not in json.dumps(db("select value from kv where key='comment_watch:default:files'")) and db("select count(*) from messages where content like '%External Drive request (not run)%'")[0][0] == 2, replies)
    comment("h1", "Mira Lee", "nako send me the totals", "hidden", by="Sly"); until("it to be read", lambda: not queue); time.sleep(4)
    check("an outsider using a coworker's name gets no answer", not shown("h1"), replies)
    comment("h2", "Mira Lee", "nako what is the total?", "hidden"); until("the coworker's answer", lambda: said("h2"), 60)
    check("the coworker does, on the same file", once("h2") and not shown("h1") and lookups == {"Bearer fake-activity"}, [replies, list(lookups)])
    check("the proxy alone reads the queue, with its own login", logins == {"Bearer fake-events"} and not strays, [list(logins), strays])
    check("no token is in either log", not any(x in open(top + "/front-log").read() + log() for x in ("fake-", "made-up\"")))
finally:
    for p in (srv, front):
        if p and p.poll() is None: p.kill(); p.wait()
    if bad: print(open(top + "/front-log").read()[-1500:])
    shutil.rmtree(top, ignore_errors=True)
print(bad, "wrong"); sys.exit(bool(bad))
