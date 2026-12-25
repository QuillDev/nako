"""Runs code change requests in a Slack draft channel against a pretend Slack, model and GitHub on this machine: python3 drafts.py <server binary>.
Every person, repo, key and token is made up. Needs openssl. Run it where there is no network."""
import base64, hashlib, http.server, json, os, re, shutil, signal, socket, sqlite3, struct, subprocess, sys, tempfile, threading, time, urllib.parse, urllib.request
top = tempfile.mkdtemp(prefix="nako-drafts-"); home = top + "/home"; os.makedirs(home); os.makedirs(top + "/w"); lock = threading.Lock(); bad = 0
sh = lambda *a, **k: subprocess.run(a, check=True, capture_output=True, **k).stdout
sh("openssl", "genrsa", "-traditional", "-out", top + "/app.pem", "2048"); sh("openssl", "rsa", "-in", top + "/app.pem", "-pubout", "-out", top + "/pub.pem")
PEM = {"PKCS1": open(top + "/app.pem").read(), "PKCS8": sh("openssl", "pkcs8", "-topk8", "-nocrypt", "-in", top + "/app.pem").decode()}
SHA, HEAD, TREE = "a" * 40, "b" * 40, "c" * 40; SOURCE = "const privateMarker = ['name'];"; ASK = "Asked for that earlier this week too! <@UBOT> - get on it."
asked = []; slack = []; hub = []; stray = []; socks = {}; left = set(); shared = [False]; fault = {}; wait = threading.Event(); wait.set()
class H(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    def log_message(self, *a): pass
    def answer(self, v, code=200): raw = json.dumps(v).encode(); self.send_response(code); self.send_header("content-type", "application/json"); self.send_header("content-length", str(len(raw))); self.end_headers(); self.wfile.write(raw)
    def do_GET(self):
        if self.headers.get("upgrade", "").lower() == "websocket": return self.socket()
        if self.path.startswith("/github/"): return self.github(None)
        stray.append(self.path); self.answer({}, 404)
    def do_POST(self):
        raw = self.rfile.read(int(self.headers.get("content-length") or 0)).decode()
        if self.path.startswith("/github/"): return self.github(json.loads(raw))
        if self.path.startswith("/slack/"):
            form = (self.headers.get("content-type") or "").startswith("application/x-www"); return self.answer(self.slack(self.path.split("/")[-1], dict(urllib.parse.parse_qsl(raw)) if form else json.loads(raw or "{}")))
        self.model(json.loads(raw))
    def do_PUT(self): stray.append("PUT " + self.path); self.answer({}, 404)
    do_PATCH = do_DELETE = do_PUT
    def slack(self, method, b):
        with lock: slack.append((method, b)); n = len(slack)
        user = b.get("user") or b.get("users"); who = {"id": user, "name": "x", "real_name": "Sky Lee", "team_id": "TOTHER" if user == "UOUT" else "TEAM", "is_bot": False, "deleted": False, "is_restricted": False, "is_ultra_restricted": False}
        return {"ok": True, **{"auth.test": {"team_id": "TEAM", "user_id": "UBOT", "bot_id": "BSELF"}, "apps.connections.open": {"url": f"ws://127.0.0.1:{port}/slack-socket"}, "users.info": {"user": who}, "conversations.open": {"channel": {"id": "D" + str(user)}},
          "conversations.info": {"channel": {"id": b.get("channel"), "is_member": True, "is_shared": shared[0], "is_ext_shared": False, "is_im": False, "is_mpim": False, "is_private": True, "is_channel": True}},
          "conversations.members": {"members": [m for m in ("UOWNER", "UMATE", "UGUEST", "UOUT", "USTAFF") if m not in left]}, "conversations.history": {"messages": []},
          "conversations.replies": {"messages": [{"ts": b.get("ts"), "bot_id": "BREPORT", "text": "show quantity on items"}] if b.get("ts") == "40.0" else []}, "chat.postMessage": {"ts": f"{count[0]}.{n:06}"}}.get(method, {})}
    def github(self, b):
        path = self.path[len("/github"):]; token = (self.headers.get("authorization") or "").removeprefix("Bearer "); route = path.replace("/repos/example/shop", "", 1)
        with lock: hub.append((self.command, path, token, b))
        repo = {"id": 1, "full_name": "example/shop", "default_branch": "develop", "visibility": "private", "private": True, **fault.get("repo", {})}
        if path == "/app/installations/2/access_tokens": return self.answer({"token": "ghs_" + b["permissions"]["contents"], "permissions": {**b["permissions"], "metadata": "read", **fault.get("grant", {})}, "repositories": [repo, *fault.get("repos", [])]}, 201)
        if route == "": return self.answer({**repo, **fault.get("now", {})}) if "redirect" not in fault else self.moved()
        if route == "/git/ref/heads/develop": return self.answer({"ref": "refs/heads/develop", "object": {"type": "commit", "sha": SHA}})
        if route == f"/git/commits/{SHA}": return self.answer({"sha": SHA, "tree": {"sha": TREE}})
        if route == f"/git/trees/{TREE}?recursive=1": return self.answer({"truncated": fault.get("cut", False), "tree": [{"path": p, "type": "blob", "mode": m, "sha": SHA, "size": 55} for p, m in (("src/items.ts", "100644"), ("infra/access.ts", "100644"), ("src/link.ts", "120000"), ("src/app.config.ts", "100644"))]})
        if route == f"/git/blobs/{SHA}": fault.get("blob", lambda: None)(); return self.answer({"encoding": "base64", "content": base64.encodebytes((fault.get("source") or SOURCE).encode()).decode()})
        if route == "/git/trees": return self.answer({"sha": TREE}, 201)
        if route == "/git/commits": wait.wait(20); return self.answer({"sha": HEAD}, 201)
        if route == "/git/refs": return self.answer({"ref": b["ref"], "object": {"sha": HEAD}}, 201)
        if route.startswith("/pulls?"): fault.get("look", lambda: None)(); return self.answer([{"title": "Update translations"}])
        if route == "/pulls" and b: return self.answer({}, 502) if "lose" in fault else self.answer({"number": 42, "state": "open", "draft": True, "head": {"repo": repo, "ref": b["head"], "sha": HEAD}, "base": {"repo": repo, "ref": b["base"], "sha": SHA}}, 201)
        stray.append(self.command + " " + path); self.answer({}, 404)
    def moved(self): self.send_response(302); self.send_header("location", f"http://127.0.0.1:{port}/elsewhere"); self.send_header("content-length", "0"); self.end_headers()
    def model(self, body):
        """The chat's model asks for the change and reports what came of it. The author reads one file and proposes one edit, unless told to choose."""
        with lock: asked.append(body)
        items = body["input"]; tools = [t["name"] for t in body.get("tools") or []]; last = json.dumps(items[-1], ensure_ascii=False); done = items[-1].get("type") == "function_call_output"; whole = json.dumps(items, ensure_ascii=False)
        if "read_source" in tools:
            path = "infra/access.ts" if "outside scope" in whole else "src/app.config.ts" if "build setup" in whole else "src/items.ts"; n = sum(x.get("type") == "function_call_output" for x in items)
            if "choose a quantity" in whole and "available units" not in whole: step = "PRIVATE author words"
            elif n == 0: step = ("read_source", {"path": path})
            elif n == 1: step = ("propose_edits", {"title": "Show item quantity", "edits": [{"path": path, "before": "['name']", "after": "['name', 'quantity']"}]})
            else: step = "PRIVATE author words"
        elif not done:
            step = "that change is blocked. would you like me to ask the owner for help?" if "blocked" in last else ("request_code_change", {}) if "request_code_change" in tools and not "just chat" in last else ("tool_call", {"calls": [{"name": "request_code_change", "arguments": {}}]}) if "tool_call" in tools and "choose a quantity" in last else "hello"
        else:
            url = re.search(r"https://github\.com/example/shop/pull/\d+", last); step = url[0] if url else "which quantity?" if "No draft. Clarify" in last else "couldn't: " + re.sub(r"[\"\\{}]", "", items[-1]["output"])
        self.send_response(200); self.send_header("content-type", "text/event-stream"); self.send_header("connection", "close"); self.end_headers(); self.close_connection = True
        send = lambda kind, **e: self.wfile.write(f"event: {kind}\ndata: {json.dumps({'type': kind, **e})}\n\n".encode())
        try:
            if isinstance(step, str): send("response.output_text.delta", output_index=0, content_index=0, delta=step)
            else:
                item = {"type": "function_call", "id": "f1", "call_id": f"c{time.time_ns()}", "name": step[0], "arguments": ""}; args = json.dumps(step[1])
                send("response.output_item.added", output_index=0, item=item); send("response.function_call_arguments.delta", output_index=0, delta=args); send("response.output_item.done", output_index=0, item={**item, "arguments": args})
            send("response.completed", response={"status": "completed", "output": [], "usage": {"input_tokens": 1, "output_tokens": 1}})
        except OSError: pass
    def socket(self):
        key = base64.b64encode(hashlib.sha1((self.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode()).digest()).decode(); self.wfile.write(f"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {key}\r\n\r\n".encode()); self.close_connection = True; socks["slack"] = self; self.tell({"type": "hello"})
        try:
            while h := self.rfile.read(2):
                n = h[1] & 127; n = struct.unpack(">H", self.rfile.read(2))[0] if n == 126 else n; self.rfile.read(4 + n)
                if h[0] & 15 == 8: return
        except OSError: pass
    def tell(self, v): d = json.dumps(v).encode(); self.wfile.write(bytes([0x81]) + (bytes([len(d)]) if len(d) < 126 else bytes([126]) + struct.pack(">H", len(d))) + d); self.wfile.flush()
fake = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H); fake.daemon_threads = True; fake.handle_error = lambda *a: None; port = fake.server_port; threading.Thread(target=fake.serve_forever, daemon=True).start()
with socket.socket() as s: s.bind(("127.0.0.1", 0)); web = s.getsockname()[1]
base = f"http://127.0.0.1:{port}"; env = {"NAKO_DRAIN_TIMEOUT_S": "0", "NAKO_BLOOD_BACKGROUND": "1", "PATH": "/usr/bin:/bin", "HOME": top, "NAKO_BLOOD_PORT": str(web), "NAKO_BLOOD_DB": home + "/nako.db", "NAKO_BLOOD_TOKEN": "made-up", "NAKO_BLOOD_PROVIDER_PROXY": base, "NAKO_BLOOD_SLACK_API": base + "/slack"}
def check(what, ok, got=""):
    global bad; bad += not ok; print("ok   " if ok else "WRONG", what, "" if ok else json.dumps(got, default=str)[:1800], flush=True)
def db(q, *a, write=False):
    d = sqlite3.connect(home + "/nako.db", timeout=10); r = d.execute(q, a).fetchall()
    if write: d.commit()
    d.close(); return r
def put(k, v): db("insert or replace into kv values(?, ?)", k, json.dumps(v), write=True)
def log(): return open(top + "/log").read()
def until(f, secs=20):
    end = time.time() + secs
    while time.time() < end:
        if v := f(): return v
        time.sleep(.05)
def call(path, body=None):
    with urllib.request.urlopen(urllib.request.Request(f"http://127.0.0.1:{web}{path}", body and json.dumps(body).encode(), {"authorization": "Bearer made-up", "content-type": "application/json"}), timeout=10) as r: return json.loads(r.read())
def up():
    try: return call("/api/me")
    except OSError: return False
def start():
    socks.clear(); p = subprocess.Popen([sys.argv[1]], env=env, cwd=top + "/w", stderr=open(top + "/log", "a")); until(up); until(lambda: "slack" in socks); time.sleep(.5); return p
posts = lambda: [(b["channel"], b.get("thread_ts"), b["text"]) for m, b in list(slack) if m == "chat.postMessage"]
count = [100]
def say(user, text, thread=None, channel="C1"):
    count[0] += 1; ts = f"{count[0]}.0"; e = {"type": "message", "channel_type": "im" if channel[0] == "D" else "channel", "ts": ts, "user": user, "channel": channel, "text": text, **({"thread_ts": thread} if thread else {})}
    socks["slack"].tell({"type": "events_api", "envelope_id": ts, "payload": {"team_id": "TEAM", "event": e}}); return ts
def reply(user, text, thread=None, channel="C1", secs=20):
    """What was posted in answer, or None."""
    n = len(posts()); say(user, text, thread, channel); until(lambda: len(posts()) > n, secs); time.sleep(.4); got = posts()[n:]; return got[0] if len(got) == 1 else got or None
def quiet(user, text, thread=None, channel="C1"): n, a, h = len(posts()), len(asked), len(hub); say(user, text, thread, channel); time.sleep(1.2); return [posts()[n:], len(asked) - a, len(hub) - h] == [[], 0, 0]
made = lambda: [b for m, p, _, b in hub if p.endswith("/pulls") and b]
wrote = lambda at: [(m, p) for m, p, _, b in hub[at:] if b and "access_tokens" not in p]
grants = lambda at: [b["permissions"] for _, p, _, b in hub[at:] if "access_tokens" in p]
target = {"team": "TEAM", "feedback_bot": "BREPORT", "requesters": ["UMATE"], "draft_only": ["UGUEST", "UOUT"], "repo": "example/shop", "id": 1, "base": "develop", "roots": ["src/"], "app_id": 123, "installation": 2, "key": "SHOP_KEY", "preset": "author", "allow_same_repo": True}
def configure(more={}, **t): put("config:default", {"model": {"provider": "openai", "default": "owner-model"}, "slack": {"coworker_access": True, "team_preset": "tp", "default_profile": {"team": "TEAM", "permissions": "TEAM PERMISSIONS"}, "profile_instructions": "TEAM NOTES", "channel_prompts": {"C1": "CHANNEL NOTES"}, "draft_channels": {"C1": {**target, **t}}, **more}, "modules": {"slack": {"enabled": True, "settings": {"my_account": "UOWNER"}}}})
srv = None
try:
    open(home + "/.env", "w").write("OPENAI_API_KEY=fake-openai\nSLACK_BOT_TOKEN=fake-bot\nSLACK_APP_TOKEN=fake-app\n"); open(home + "/SOUL.md", "w").write("Shared voice\n<!-- owner only below -->\nOWNER SECRETS")
    d = sqlite3.connect(home + "/nako.db"); d.execute("create table if not exists kv(key text primary key, value text not null)"); d.commit(); d.close(); configure()
    put("portal:model_presets", [{"id": i, "name": i, "pick": {"provider": "openai", "model": m, "effort": "low"}} for i, m in (("tp", "team-model"), ("author", "author-model"))]); put("access:default:slack-users", ["UOWNER", "UMATE", "USTAFF"]); put("access:default:slack-admins", ["UOWNER"])
    srv = start(); call("/api/secrets/SHOP_KEY/create", {"value": PEM["PKCS1"].replace("\n", " ").strip()})
    # Who gets nothing at all.
    n = len(slack); check("a draft-only guest who doesn't address Nako is ignored, and isn't even looked up", quiet("UGUEST", "get on it", "40.0") and len(slack) == n, slack[n:]); n = len(posts()); say("UGUEST", ASK, "40.0", "C2"); time.sleep(1.5); got = posts()[n:]; check("in another channel they only get the usual private note about access", len(got) == 1 and got[0][0] == "DUGUEST" and "access request" in got[0][2] and not hub and not asked, [got, len(hub), len(asked)])
    check("someone from another workspace is ignored, though listed", quiet("UOUT", ASK, "40.0")); left.add("UGUEST"); check("so is a guest who isn't in the channel", quiet("UGUEST", ASK, "40.0")); left.clear()
    shared[0] = True; check("and everyone once outsiders can see the channel", quiet("UGUEST", ASK, "40.0")); shared[0] = False
    # A guest's one draft.
    a = len(asked); at = len(hub); got = reply("UGUEST", ASK, "40.0"); mine = [b for b in asked[a:] if b["model"] == "team-model"]; theirs = [b for b in asked[a:] if b["model"] == "author-model"]; wire = json.dumps(mine)
    check("a guest's tagged request becomes one draft PR, linked in its thread", got == ("C1", "40.0", "https://github.com/example/shop/pull/42") and len(made()) == 1, [got, made(), log()[-900:]])
    check("their turn has one tool", mine and all([t["name"] for t in b["tools"]] == ["request_code_change"] for b in mine), [[t["name"] for t in b.get("tools") or []] for b in mine])
    check("and nothing of the owner's or the team's", not re.search("OWNER SECRETS|TEAM PERMISSIONS|TEAM NOTES|CHANNEL NOTES|" + re.escape(top), wire) and "Shared voice" in wire, wire)
    check("the author has its own tools and model, and knows what the thread is about", theirs and all([t["name"] for t in b["tools"]] == ["find_source", "read_source", "propose_edits"] for b in theirs) and "show quantity on items" in json.dumps(theirs[0]["input"]) and "Update translations" in json.dumps(theirs[0]["input"]), theirs[:1])
    saved = json.dumps(db("select content, tool_calls from messages")); check("nothing of the private transcript reaches the chat or its history", not re.search("privateMarker|PRIVATE author|src/items", wire + saved + json.dumps(posts())), saved)
    calls = hub[at:]; order = [b["permissions"] for _, p, _, b in calls if "access_tokens" in p]; first_write = next(i for i, c in enumerate(calls) if c[3] and c[3].get("permissions", {}).get("contents") == "write"); blob = next(i for i, c in enumerate(calls) if "/blobs/" in c[1])
    check("read access comes first, and write access only after the source was read", order == [{"contents": "read", "pull_requests": "read"}, {"contents": "write", "pull_requests": "write"}] and blob < first_write and all(b["repository_ids"] == [1] for _, p, _, b in calls if "access_tokens" in p), calls)
    check("nothing is written with the read token", {t for _, p, t, b in calls if b and "access_tokens" not in p} == {"ghs_write"} and [p.split("/")[-1] for _, p, _, b in calls if b and "access_tokens" not in p] == ["trees", "commits", "refs", "pulls"], calls)
    jwt = calls[0][2].split("."); un = lambda s: base64.urlsafe_b64decode(s + "=" * (-len(s) % 4)); open(top + "/sig", "wb").write(un(jwt[2])); open(top + "/said", "w").write(".".join(jwt[:2])); claims = json.loads(un(jwt[1]))
    check("the app proves itself with its own key, for five minutes", b"Verified OK" in sh("openssl", "dgst", "-sha256", "-verify", top + "/pub.pem", "-signature", top + "/sig", top + "/said") and json.loads(un(jwt[0]))["alg"] == "RS256" and claims["iss"] == "123" and abs(claims["exp"] - time.time() - 300) < 60, claims)
    pull = made()[0]; tree = next(b for _, p, _, b in calls if p.endswith("/git/trees")); commit = next(b for _, p, _, b in calls if p.endswith("/git/commits") and b); check("it is a draft on a new branch, with only the edited file, and starts no CI", pull["draft"] is True and pull["base"] == "develop" and re.fullmatch(r"delegated/[0-9a-f-]{36}", pull["head"]) and tree["tree"] == [{"path": "src/items.ts", "content": "const privateMarker = ['name', 'quantity'];", "type": "blob", "mode": "100644"}] and tree["base_tree"] == TREE and commit["message"].endswith("\n\n[skip ci]") and commit["parents"] == [SHA], [pull, tree, commit])
    at = len(hub); got = reply("UMATE", ASK, "40.0"); check("a second request in the thread gets the same link and touches nothing", got and got[2].endswith("/pull/42") and len(made()) == 1 and len(hub) == at, [got, hub[at:]])
    # A teammate, and the key as GitHub's other format.
    call("/api/secrets/SHOP_KEY", {"value": PEM["PKCS8"]}); a = len(asked); got = reply("UMATE", "<@UBOT> get on it"); names = {t["name"] for b in asked[a:] if b["model"] == "team-model" for t in b["tools"]}; ts = f"{count[0]}.0"
    check("a teammate can ask at the top level, keeps their other tools and is answered in a thread", got == ("C1", ts, "https://github.com/example/shop/pull/42") and {"request_code_change", "terminal"} <= names and len(made()) == 2, [got, sorted(names)])
    at = len(hub); a = len(asked); got = reply("USTAFF", "<@UBOT> get on it", "41.0"); check("a teammate who isn't listed never sees the tool", got and "pull" not in got[2] and not hub[at:] and all("request_code_change" not in json.dumps(b["tools"]) for b in asked[a:]), got)
    # A question, its answer, and a restart between them.
    for who, thread in (("UGUEST", "50.0"), ("UMATE", "51.0")):
        n = len(made()); at = len(hub); got = reply(who, "<@UBOT> get on it, choose a quantity", thread); check(f"{who}: with nothing proposed Nako asks, and no write access is requested", got == ("C1", thread, "which quantity?") and grants(at) == [{"contents": "read", "pull_requests": "read"}] and not wrote(at), [got, hub[at:]])
        srv.send_signal(signal.SIGTERM); srv.wait(20); srv = start()
        if who == "UGUEST": check("someone else's answer doesn't count", quiet("UOUT", "available units", thread)); check("nor one in another thread", quiet(who, "available units", "52.0"))
        a = len(asked); got = reply(who, "available units", thread); said = next((json.dumps(b["input"][0]) for b in asked[a:] if b["model"] == "author-model"), ""); check(f"{who}: their untagged answer after a restart makes the draft", got and got[2].endswith("/pull/42") and len(made()) == n + 1 and "which quantity?" in said and "choose a quantity" in said, [got, said])
        check(f"{who}: the question is used up", who != "UGUEST" or quiet(who, "available units", thread))
    reply("UGUEST", "<@UBOT> get on it, choose a quantity", "53.0"); check("a posted question is kept", len(db("select 1 from kv where key like 'module:slack:default:question:C1:53.0%'")) == 1); db("update kv set value = json_set(value, '$.expires', 1) where key like 'module:slack:default:question:%'", write=True); check("a question older than an hour admits nobody", quiet("UGUEST", "available units", "53.0"))
    # A teammate's offer to ask the owner.
    reply("UMATE", "<@UBOT> get on it, choose a quantity", "54.0"); got = reply("UMATE", "available units, blocked", "54.0"); a = len(asked); at = len(hub); got = reply("UMATE", "yes, please", "54.0"); row = db("select ask, requester from owner_requests")
    check("a yes to asking the owner puts the exchange in their inbox, with no model or GitHub", got and "inbox" in got[2] and len(row) == 1 and all(x in row[0][0] for x in ("choose a quantity", "which quantity?", "available units, blocked", "yes, please")) and len(asked) == a and len(hub) == at, [got, row])
    reply("UGUEST", "<@UBOT> get on it, choose a quantity", "55.0"); reply("UGUEST", "<@UBOT> blocked", "55.0"); got = reply("UGUEST", "<@UBOT> yes, please", "55.0"); n = len(row); check("a guest can't ask the owner", len(db("select 1 from owner_requests")) == n and got and "inbox" not in got[2], got)
    # Someone else joins in a shared thread, where the tool is only found through search. The one answer is logged under the first message, as in the TypeScript.
    configure({"shared_threads": "all"}, requesters=["UMATE", "USTAFF"]); go = threading.Event(); fault["look"] = lambda: go.wait(15); n = len(posts()); at = len(hub); first = say("UMATE", "<@UBOT> get on it, choose a quantity", "56.0"); until(lambda: any("/pulls?" in p for _, p, _, _ in hub[at:])); say("USTAFF", "<@UBOT> just chat", "56.0"); time.sleep(1.5); go.set(); until(lambda: len(posts()) > n); time.sleep(.6); fault.clear()
    row = db("select target_id, raw from platform_events where detail = 'replied' and thread_id = '56.0'"); check("after a second speaker the answer keeps the first one's draft stamp", [x[2] for x in posts()[n:]] == ["hello"] and len(row) == 1 and row[0][0] == first and json.loads(row[0][1] or "{}").get("question") is True, [posts()[n:], row])
    got = reply("USTAFF", "<@UBOT> try again", "56.0"); check("so the second speaker is asked what they want instead of a guess", got and "couldn’t verify the earlier exchange" in got[2], got); configure()
    # What the author may touch.
    for words, thread in (("outside scope", "60.0"), ("build setup", "61.0")): at = len(hub); got = reply("UMATE", f"<@UBOT> get on it, {words}", thread); check(f"a file {'outside the allowed folders' if 'scope' in words else 'that sets up the build'} is never read or changed", got and "/pull/" not in got[2] and not wrote(at) and not any("/blobs/" in p for _, p, _, _ in hub[at:]), [got, hub[at:]])
    t = 62
    def refused(what, **f):
        global t
        fault.clear(); fault.update(f); at = len(hub); t += 1; got = reply("UGUEST", "<@UBOT> get on it", f"{t}.0"); fault.clear(); check(what, got and "/pull/" not in got[2] and not wrote(at), [got, hub[at:]])
    refused("a repo that is public now is refused", repo={"private": False, "visibility": "public"}); refused("so is another repo id", repo={"id": 9}); refused("and another id once the token is issued", now={"id": 9}); refused("and another base branch", repo={"default_branch": "main"}); refused("a token with more access than asked is refused", grant={"actions": "write"}); refused("one with another level is too", grant={"contents": "admin"}); refused("and one for a second repo", repos=[{"id": 2, "full_name": "example/other"}])
    refused("a list of files that was cut short is refused", cut=True); refused("a redirect isn't followed", redirect=True); refused("source holding a key is refused", source="const k = 'ghp_" + "a1" * 12 + "['name']';"); check("and never reaches a model", "ghp_a1a1" not in json.dumps(asked))
    # Changes while it works. Nobody is told anything once they lost the channel.
    def lost(what, change, back):
        global t
        t += 1; at = len(hub); n = len(posts()); seen = []; fault["blob"] = lambda: (change(), seen.append(len(asked))); say("UGUEST", "<@UBOT> get on it", f"{t}.0"); until(lambda: any("/blobs/" in p for _, p, _, _ in hub[at:])); time.sleep(2.5); fault.clear(); back(); check(what, seen and not [b for b in asked[seen[0]:] if b["model"] == "author-model"] and grants(at) == [{"contents": "read", "pull_requests": "read"}] and not wrote(at) and not any("/pull/" in x[2] for x in posts()[n:]), [posts()[n:], hub[at:]])
    lost("a channel shared with outsiders meanwhile stops the draft", lambda: shared.__setitem__(0, True), lambda: shared.__setitem__(0, False)); lost("so does the person leaving it", lambda: left.add("UGUEST"), left.clear); lost("and the channel's settings changing", lambda: configure(roots=["lib/"]), configure); lost("and the person being taken off the list", lambda: configure(draft_only=["UOUT"]), configure)
    # Two people ask in one thread at once, and both are past the first look for an earlier draft.
    both = threading.Barrier(2); fault["look"] = lambda: both.wait(15); n = len(made()); k = len(posts()); say("UGUEST", "<@UBOT> get on it", "79.0"); say("UMATE", "<@UBOT> get on it", "79.0"); until(lambda: len(posts()) >= k + 2, 30); time.sleep(.5); fault.clear(); got = sorted(x[2] for x in posts()[k:])
    check("two requests at once in a thread make one draft", not both.broken and len(made()) == n + 1 and len(got) == 2 and "may already be in progress" in got[0] and got[1].endswith("/pull/42"), [got, len(made()) - n, both.broken])
    # An unknown outcome.
    fault["lose"] = True; n = len(made()); got = reply("UGUEST", "<@UBOT> get on it", "80.0"); fault.clear(); at = len(hub); again = reply("UGUEST", "<@UBOT> get on it", "80.0"); check("when GitHub's answer is lost, it says a draft may exist and never tries again", got and "may already be in progress" in got[2] and again and "may already be in progress" in again[2] and len(made()) == n + 1 and len(hub) == at, [got, again, hub[at:]])
    wait.clear(); at = len(hub); say("UGUEST", "<@UBOT> get on it", "81.0"); until(lambda: any(p.endswith("/git/commits") and b for _, p, _, b in hub[at:])); srv.kill(); srv.wait(); wait.set(); time.sleep(.5); srv = start(); at = len(hub); got = reply("UGUEST", "<@UBOT> get on it", "81.0"); check("the same after a crash partway", got and "may already be in progress" in got[2] and len(hub) == at, [got, hub[at:]])
    check("nothing else was asked of GitHub: no merge, no deployment", not stray and {p.split("?")[0] for _, p, _, b in hub if b} <= {"/app/installations/2/access_tokens", *("/repos/example/shop" + x for x in ("/git/trees", "/git/commits", "/git/refs", "/pulls"))}, stray)
    check("no key or token is in the log", not re.search("ghs_|PRIVATE KEY|eyJ|fake-", log()), log()[-900:]); srv.send_signal(signal.SIGTERM); check("it stops cleanly", srv.wait(20) == 0)
finally:
    wait.set()
    if srv and srv.poll() is None: srv.kill()
    shutil.rmtree(top, ignore_errors=True)
print(bad, "wrong"); sys.exit(bool(bad))
