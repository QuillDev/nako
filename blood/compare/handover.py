"""Replaces a running server with a second one behind the proxy while made-up messages arrive: python3 handover.py <server binary>."""
import os, sys
here = os.path.dirname(os.path.abspath(__file__)); sys.path.insert(0, here); import offline
# The fakes and helpers are the ones of connectors.py, up to where its own run begins.
exec(open(here + "/connectors.py").read().split("\nsrv = None; finished = False\n")[0])
import shutil
def free():
    with socket.socket() as s: s.bind(("127.0.0.1", 0)); return s.getsockname()[1]
SCRIPTS["zlinger"] = [(8, "slow answer")]
door = free(); said = 7000; logs = []
on.update({"NAKO_SHARED_HOME": "1", "NAKO_BLOOD_FRONT_PORT": str(door), "NAKO_BLOOD_FRONT_PORTAL_PORT": str(web), "NAKO_DRAIN_TIMEOUT_S": "20", "NAKO_BLOOD_CRON": "0"})
def dsay(text):
    global said
    said += 1; socks["discord"].tell({"op": 0, "s": said, "t": "MESSAGE_CREATE", "d": {"id": str(said), "channel_id": "101", "content": text, "author": {"id": "202", "username": "sky"}}})
def server():
    logs.append(f"{top}/server-{len(logs)}"); return subprocess.Popen([sys.argv[1]], env={**on, "NAKO_BLOOD_SERVE_PORT": str(free())}, cwd=top + "/w", stderr=open(logs[-1], "w"))
def log(): return "\n".join(f"== {l}\n" + open(l).read()[-900:] for l in logs)
def works(i): return "does the home's work now" in open(logs[i]).read()
def sposts(text): return [t for _, _, t in posts()].count(text)
def dcount(text): return [b["content"] for _, _, b in discord].count(text)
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
    say("UMATE", "C2", "<@UBOT> zlinger"); until("the slow turn", lambda: any("zlinger" in json.dumps(a) for a in asked)); began = time.time()
    servers.append(server()); sent = 1; down = 0
    while not works(1) and time.time() < began + 25:
        sent += 1; say("UMATE", "C1", f"<@UBOT> zcount {sent}"); dsay(f"zdiscord {sent}"); down += not up(); time.sleep(0.4)
    check("the new server takes over while the old one still works", works(1) and sposts("slow answer") == 0 and servers[0].poll() is None, [time.time() - began, log()])
    for _ in range(3): sent += 1; say("UMATE", "C1", f"<@UBOT> zcount {sent}"); dsay(f"zdiscord {sent}"); down += not up(); time.sleep(0.4)
    until("the slow answer", lambda: sposts("slow answer")); check("the old server finishes its own turn", sposts("slow answer") == 1, log())
    try: servers[0].wait(30)
    except subprocess.TimeoutExpired: pass
    check("the old server then stops by itself", servers[0].poll() == 0, [servers[0].poll(), log()])
    time.sleep(4); read = dict(db("select platform, count(*) from platform_events where kind='message' group by 1"))
    check("every message was read once", read == {"slack": sent + 1, "discord": sent}, [read, sent])
    check("none was answered twice", sposts("42 orders") <= sent and dcount("7 parcels") <= sent and sposts("slow answer") == 1, [sposts("42 orders"), dcount("7 parcels"), sent])
    check("the Portal answered the whole time", down == 0, down)
    check("one connection each the whole time", most == {"slack": 1, "discord": 1}, most)
    a = sposts("42 orders"), dcount("7 parcels"); say("UMATE", "C1", "<@UBOT> zcount after"); dsay("zdiscord after"); until("answers from the new server", lambda: (sposts("42 orders"), dcount("7 parcels")) == (a[0] + 1, a[1] + 1))
    # A next server that dies while it takes over.
    servers.append(server()); until("the old one easing", lambda: "the next server is up" in open(logs[1]).read()); servers[2].kill(); servers[2].wait()
    a = sposts("42 orders"), dcount("7 parcels"); say("UMATE", "C1", "<@UBOT> zcount kept"); dsay("zdiscord kept"); until("answers after the next one died", lambda: (sposts("42 orders"), dcount("7 parcels")) == (a[0] + 1, a[1] + 1), 25)
    check("a next server that dies leaves this one working", servers[1].poll() is None and (sposts("42 orders"), dcount("7 parcels")) == (a[0] + 1, a[1] + 1) and up(), [servers[1].poll(), a, log()])
    check("no token is in a log", not any("fake-" in open(l).read() for l in [*logs, top + "/front-log"]))
finally:
    for p in (*servers, front):
        if p and p.poll() is None: p.kill(); p.wait()
    shutil.rmtree(top, ignore_errors=True)
print(bad, "wrong"); sys.exit(bool(bad))
