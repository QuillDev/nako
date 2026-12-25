"""Replaces a running server with a second one behind the proxy while made-up messages arrive: python3 handover.py <server binary>."""
import os, sys
here = os.path.dirname(os.path.abspath(__file__)); sys.path.insert(0, here); import offline
# The fakes and helpers are the ones of connectors.py, up to where its own run begins.
exec(open(here + "/connectors.py").read().split("\nsrv = None; finished = False\n")[0])
import datetime, shutil
def free():
    with socket.socket() as s: s.bind(("127.0.0.1", 0)); return s.getsockname()[1]
SCRIPTS["zlinger"] = [(24, "slow answer")]; SCRIPTS["zportal"] = [(26, "portal answer")]; SCRIPTS["zhalt"] = [(60, "never said")]
door = free(); said = 7000; logs = []
on.update({"NAKO_SHARED_HOME": "1", "NAKO_BLOOD_FRONT_PORT": str(door), "NAKO_BLOOD_FRONT_PORTAL_PORT": str(web), "NAKO_DRAIN_TIMEOUT_S": "20", "NAKO_BLOOD_CRON": "1"})
def dsay(text):
    global said
    said += 1; socks["discord"].tell({"op": 0, "s": said, "t": "MESSAGE_CREATE", "d": {"id": str(said), "channel_id": "101", "content": text, "author": {"id": "202", "username": "sky"}}})
def server():
    logs.append(f"{top}/server-{len(logs)}"); return subprocess.Popen([sys.argv[1]], env={**on, "NAKO_BLOOD_SERVE_PORT": str(free())}, cwd=top + "/w", stderr=open(logs[-1], "w"))
def log(): return "\n".join(f"== {l}\n" + open(l).read()[-900:] for l in logs)
def works(i): return "does the home's work now" in open(logs[i]).read()
def sposts(text): return [t for _, _, t in posts()].count(text)
def dcount(text): return [b["content"] for _, _, b in discord].count(text)
def call(path, body=None):
    head = {"authorization": "Bearer made-up", "content-type": "application/json"}
    if isinstance(body, str): head["content-type"] = "multipart/form-data; boundary=x"; body = f'--x\r\nContent-Disposition: form-data; name="text"\r\n\r\n{body}\r\n--x--\r\n'.encode()
    elif body is not None: body = json.dumps(body).encode()
    with urllib.request.urlopen(urllib.request.Request(f"http://127.0.0.1:{web}/api{path}", body, head), timeout=30) as a: return json.loads(a.read())
def told(chat): return [t for t, in db("select content from messages where session_id=? and role='assistant' order by id", chat)]
def heard(chat): return [t for t, in db("select content from messages where session_id=? and role='user' order by id", chat)]
def stamp(secs): return datetime.datetime.fromtimestamp(time.time() + secs, datetime.timezone.utc).isoformat()
def job(id, secs, more=""):
    open(f"{home}/scripts/{id}.sh", "w").write(f"echo x >> {top}/{id}\n{more}\necho '{id} says hi'\n"); return {"id": id, "name": id, "script": f"{id}.sh", "no_agent": True, "deliver": "portal", "schedule": {"kind": "interval", "minutes": 600}, "next_run_at": stamp(secs)}
def ran(id): return open(f"{top}/{id}").read().count("x") if os.path.exists(f"{top}/{id}") else 0
def inbox(id): return sum(f"{id} says hi" in (t or "") for t, in db("select m.content from messages m join sessions s on s.id = m.session_id where s.chat_id='inbox'"))
front = None; servers = []
try:
    seed = subprocess.Popen([sys.argv[1]], env=env, cwd=top + "/w", stderr=open(top + "/seed", "w")); until("the database", up); seed.send_signal(signal.SIGTERM); seed.wait(15)
    for k, v in {"config:default": config, "portal:model_presets": [{"id": "tp", "name": "Team", "pick": {"provider": "openai", "model": "team-model", "effort": "low"}}], "access:default:slack-users": ["UOWNER", "UMATE"],
                 "access:default:slack-admins": ["UOWNER"], "access:default:discord-users": ["202"], "access:default:discord-owners": [OWNER]}.items(): put(k, v)
    open(home + "/.env", "w").write("OPENAI_API_KEY=fake-openai\nSLACK_BOT_TOKEN=fake-bot\nSLACK_APP_TOKEN=fake-app\nDISCORD_BOT_TOKEN=fake-discord\n")
    front = subprocess.Popen([sys.argv[1], "front"], env=on, cwd=top + "/w", stderr=open(top + "/front-log", "w")); time.sleep(0.5)
    servers.append(server()); until("the first server through the proxy", up); until("both connections", lambda: "slack" in socks and any(f.get("op") == 2 for f in frames["discord"])); time.sleep(1)
    say("UMATE", "C1", "<@UBOT> zcount one"); dsay("zdiscord one"); until("the first answers", lambda: sposts("42 orders") == 1 and dcount("7 parcels") == 1)
    check("one server answers through the proxy", (sposts("42 orders"), dcount("7 parcels")) == (1, 1), log())
    # The clock looks every 30 seconds. `early` still runs when the next server comes, and `due` comes due after that.
    os.makedirs(home + "/scripts", exist_ok=True); os.makedirs(home + "/cron", exist_ok=True); open(home + "/cron/jobs.json", "w").write(json.dumps({"jobs": [job("early", 0, "sleep 14"), job("due", 45)]}))
    until("the first job", lambda: ran("early"), 40)
    talk, halt = call("/sessions", "zportal")["session"], call("/sessions", "zhalt")["session"]; until("the Portal's turns", lambda: all(any(w in json.dumps(a) for a in asked) for w in ("zportal", "zhalt")))
    say("UMATE", "C2", "<@UBOT> zlinger"); until("the slow turn", lambda: any("zlinger" in json.dumps(a) for a in asked)); began = time.time()
    servers.append(server()); sent = 1; down = 0
    port = lambda: open(home + "/servers/serving").read().split()[0]; was = port()
    until("new traffic on the next server", lambda: port() != was, 10); early_done = inbox("early"); fresh = call("/sessions", "zcount fresh")["session"]
    until("a new chat's answer", lambda: any("42 orders" in (t or "") for t in told(fresh)), 10)
    check("new traffic and turns go to the new server while a job still runs on the old one", port() != was and early_done == 0 and any("42 orders" in (t or "") for t in told(fresh)), [was, port(), early_done, told(fresh), log()])
    sent += 1; say("UMATE", "C1", f"<@UBOT> zcount {sent}"); dsay(f"zdiscord {sent}"); until("Slack on the new server", lambda: "hears Slack and Discord now" in open(logs[1]).read(), 10)
    check("Slack and Discord move before the job is over", "hears Slack and Discord now" in open(logs[1]).read() and inbox("early") == 0, log())
    while not works(1) and time.time() < began + 35:
        sent += 1; say("UMATE", "C1", f"<@UBOT> zcount {sent}"); dsay(f"zdiscord {sent}"); down += not up(); time.sleep(0.4)
    check("the new server takes over while the old one still works", works(1) and sposts("slow answer") == 0 and servers[0].poll() is None, [time.time() - began, log()])
    check("the job that ran was finished first, once", (ran("early"), inbox("early")) == (1, 1), [ran("early"), inbox("early"), log()])
    seen = call(f"/sessions/{talk}"); check("a chat the old server works in shows as running", seen["running"], seen)
    how = call(f"/sessions/{talk}/messages", "zcount as well"); check("a message for it reaches the old server's turn", how.get("status") == "queued", how)
    call(f"/sessions/{halt}/stop", {}); check("a stop reaches it too", until("the stop", lambda: not db("select 1 from kv where key like 'turn-claim:%' and key like ?", f"%{db('select chat_id from sessions where id=?', halt)[0][0]}%"), 5), log())
    for _ in range(3): sent += 1; say("UMATE", "C1", f"<@UBOT> zcount {sent}"); dsay(f"zdiscord {sent}"); down += not up(); time.sleep(0.4)
    until("the slow answer", lambda: sposts("slow answer")); check("the old server finishes its own turn", sposts("slow answer") == 1, log())
    until("the Portal's answers", lambda: any("42 orders" in (t or "") for t in told(talk)), 30); check("the Portal's chat gets both answers, and its message once", [sum(w in (t or "") for t in told(talk)) for w in ("portal answer", "42 orders")] == [1, 1] and sum("zcount as well" in t for t in heard(talk)) == 1, [told(talk), heard(talk), log()])
    check("the chat stops showing as running once it is done", until("the chat to end", lambda: not call(f"/sessions/{talk}")["running"], 10), call(f"/sessions/{talk}"))
    check("the stopped chat said nothing", not any("never said" in (t or "") for t in told(halt)), told(halt))
    try: servers[0].wait(30)
    except subprocess.TimeoutExpired: pass
    check("the old server then stops by itself", servers[0].poll() == 0, [servers[0].poll(), log()])
    time.sleep(4); read = dict(db("select platform, count(*) from platform_events where kind='message' group by 1"))
    check("every message was read once", read == {"slack": sent + 1, "discord": sent}, [read, sent])
    check("none was answered twice", sposts("42 orders") <= sent and dcount("7 parcels") <= sent and sposts("slow answer") == 1, [sposts("42 orders"), dcount("7 parcels"), sent])
    check("the Portal answered the whole time", down == 0, down)
    check("one connection each the whole time", most == {"slack": 1, "discord": 1}, most)
    until("the next job", lambda: inbox("due"), 70); check("the job that came due later ran once, on the new server", (ran("due"), inbox("due"), ran("early")) == (1, 1, 1), [ran("due"), inbox("due"), ran("early"), log()])
    a = sposts("42 orders"), dcount("7 parcels"); say("UMATE", "C1", "<@UBOT> zcount after"); dsay("zdiscord after"); until("answers from the new server", lambda: (sposts("42 orders"), dcount("7 parcels")) == (a[0] + 1, a[1] + 1))
    # A next server that dies while it takes over.
    servers.append(server()); until("the old one easing", lambda: "new work goes to the next server" in open(logs[1]).read()); servers[2].kill(); servers[2].wait()
    a = sposts("42 orders"), dcount("7 parcels"); say("UMATE", "C1", "<@UBOT> zcount kept"); dsay("zdiscord kept"); until("answers after the next one died", lambda: (sposts("42 orders"), dcount("7 parcels")) == (a[0] + 1, a[1] + 1), 25)
    check("a next server that dies leaves this one working", servers[1].poll() is None and (sposts("42 orders"), dcount("7 parcels")) == (a[0] + 1, a[1] + 1) and up(), [servers[1].poll(), a, log()])
    check("no token is in a log", not any("fake-" in open(l).read() for l in [*logs, top + "/front-log"]))
finally:
    for p in (*servers, front):
        if p and p.poll() is None: p.kill(); p.wait()
    shutil.rmtree(top, ignore_errors=True)
print(bad, "wrong"); sys.exit(bool(bad))
