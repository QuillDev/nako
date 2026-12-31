"""Restarts and kills the built server behind its front while made-up Slack, Discord and GitHub messages arrive: python3 front.py <server binary>."""
import os, sys
here = os.path.dirname(os.path.abspath(__file__)); sys.path.insert(0, here); import offline
# The fakes and helpers are the ones of connectors.py, up to where its own run begins.
exec(open(here + "/connectors.py").read().split("\nsrv = None; finished = False\n")[0])
import hmac, shutil
with socket.socket() as s: s.bind(("127.0.0.1", 0)); door = s.getsockname()[1]
on["NAKO_BLOOD_FRONT_PORT"] = str(door); on["NAKO_DRAIN_TIMEOUT_S"] = "20"; on["NAKO_BLOOD_CRON"] = "0"
config["modules"]["review"] = {"enabled": True, "settings": {"webhook_secret": "HOOK", "preset": "tp", "me": ["nako-bot"], "owner_id": "501"}}
said = 7000; number = 10
def dsay(text):
    global said
    said += 1; socks["discord"].tell({"op": 0, "s": said, "t": "MESSAGE_CREATE", "d": {"id": str(said), "channel_id": "101", "content": text, "author": {"id": "202", "username": "sky"}}})
def hook():
    global number
    number += 1; raw = json.dumps({"action": "created", "repository": {"full_name": "acme/app"}, "sender": {"login": "sam", "id": 7, "type": "User"}, "issue": {"number": number, "title": f"t{number}", "pull_request": {"url": "x"}}, "comment": {"id": number, "body": f"note {number}", "user": {"login": "sam", "id": 7, "type": "User"}}}).encode()
    r = urllib.request.Request(f"http://127.0.0.1:{door}/modules/review/github", raw, {"content-type": "application/json", "x-github-event": "issue_comment", "x-github-delivery": f"d{number}", "x-hub-signature-256": "sha256=" + hmac.new(b"made-up-hook", raw, hashlib.sha256).hexdigest()})
    t = time.time()
    with urllib.request.urlopen(r, timeout=5) as a: return a.status, time.time() - t
def answers(): return [t for _, _, t in posts()].count("42 orders"), [b["content"] for _, _, b in discord].count("7 parcels")
def rows(): return [r[0] for r in db("select thread_id from platform_events where platform='github' order by thread_id")]
def both_answered(n): return lambda: answers() == (n, n)
front = srv = None
try:
    db_seed = subprocess.Popen([sys.argv[1]], env=env, cwd=top + "/w", stderr=open(top + "/log", "w")); until("the database", up); db_seed.send_signal(signal.SIGTERM); db_seed.wait(15)
    for k, v in {"config:default": config, "portal:model_presets": [{"id": "tp", "name": "Team", "pick": {"provider": "openai", "model": "team-model", "effort": "low"}}], "access:default:slack-users": ["UOWNER", "UMATE"],
                 "access:default:slack-admins": ["UOWNER"], "access:default:discord-users": ["202"], "access:default:discord-owners": [OWNER]}.items(): put(k, v)
    open(home + "/.env", "w").write("OPENAI_API_KEY=fake-openai\nSLACK_BOT_TOKEN=fake-bot\nSLACK_APP_TOKEN=fake-app\nDISCORD_BOT_TOKEN=fake-discord\n")
    offline.put_secrets(home, {"HOOK": "made-up-hook"})
    front = subprocess.Popen([sys.argv[1], "front"], env=on, cwd=top + "/w", stderr=open(top + "/front-log", "w")); time.sleep(0.5)
    check("the front connects nothing until Nako asks", not socks, list(socks))
    srv = start(on); until("the server", up); until("both connections", lambda: "slack" in socks and any(f.get("op") == 2 for f in frames["discord"])); time.sleep(1)
    say("UMATE", "C1", "<@UBOT> zcount one"); dsay("zdiscord one"); hook()
    until("the first answers", both_answered(1)); until("the first webhook", lambda: len(rows()) == 1); check("with Nako up, messages are answered through the front", answers() == (1, 1), answers())
    try: urllib.request.urlopen(urllib.request.Request(f"http://127.0.0.1:{door}/news/slack/0", b"", {}), timeout=5); refused = False
    except urllib.error.HTTPError as e: refused = e.code == 401
    check("nobody reads the front's messages without the token", refused)
    n = 1
    for how in (signal.SIGTERM, signal.SIGKILL):
        srv.send_signal(how); srv.wait(40); n += 1
        say("UMATE", "C1", f"<@UBOT> zcount {n}"); dsay(f"zdiscord {n}"); status, took = hook(); time.sleep(1.5)
        check(f"{how.name}: while Nako is down, Slack hears back and GitHub gets its answer at once", {"envelope_id": f"e{count}"} in frames["slack"] and status == 200 and took < 1, [frames["slack"], status, took])
        srv = start(on); until("the server again", up); until("the answers", both_answered(n)); until("the webhook", lambda: len(rows()) == n); time.sleep(2)
        check(f"{how.name}: the next Nako answers each once", answers() == (n, n) and len(rows()) == n, [answers(), rows(), log()[-1500:]])
    for i in range(3):
        for _ in range(4): n += 1; say("UMATE", "C1", f"<@UBOT> zcount {n}"); dsay(f"zdiscord {n}"); time.sleep(0.15)
        srv.send_signal(signal.SIGTERM); say("UMATE", "C1", "<@UBOT> zcount during"); dsay("zdiscord during"); n += 1; srv.wait(40); srv = start(on); until("the server", up)
    # Messages that come together in one Discord chat can share an answer, so what was read is counted too.
    time.sleep(6); read = dict(db("select platform, count(*) from platform_events where kind='message' and platform!='github' group by 1"))
    check("messages sent right through three restarts are all read once, and none is answered twice", read == {"slack": n, "discord": n} and answers()[0] == n and answers()[1] <= n, [answers(), read, n])
    check("one connection each the whole time", most == {"slack": 1, "discord": 1} and sum(m == "apps.connections.open" for m, _, _ in slack) == 1, most)
    config["modules"]["slack"]["enabled"] = False; put("config:default", config); until("Slack to be left", lambda: not opened_now["slack"]); check("turning Slack off ends the front's connection, and only that one", len(opened_now["discord"]) == 1)
    config["modules"]["slack"]["enabled"] = True; put("config:default", config); until("Slack again", lambda: opened_now["slack"])
    a = answers(); opens = sum(m == "apps.connections.open" for m, _, _ in slack); others = opened_now["discord"][:]; held_by = opened_now["slack"][0]
    put("module:slack:default:tokens", "1"); until("a new Slack connection", lambda: opened_now["slack"] and opened_now["slack"][0] is not held_by); time.sleep(1.5)
    say("UMATE", "C1", "<@UBOT> zcount redialed"); until("the answer after it", lambda: answers()[0] == a[0] + 1)
    check("Slack connects again by itself, with the front, Nako and Discord left alone", answers()[0] == a[0] + 1 and front.poll() is None and srv.poll() is None and opened_now["discord"] == others and sum(m == "apps.connections.open" for m, _, _ in slack) == opens + 1, [answers(), a])
    front.kill(); front.wait(); time.sleep(1); front = subprocess.Popen([sys.argv[1], "front"], env=on, cwd=top + "/w", stderr=open(top + "/front-log", "w")); until("the front's own restart", lambda: opened_now["slack"] and opened_now["discord"]); time.sleep(1)
    a = answers(); say("UMATE", "C1", "<@UBOT> zcount last"); dsay("zdiscord last"); until("answers after the front restarted", lambda: answers() == (a[0] + 1, a[1] + 1)); check("Nako goes on after the front itself restarted", answers() == (a[0] + 1, a[1] + 1), answers())
    check("no token is in the front's log", not any(x in open(top + "/front-log").read() for x in ("fake-", "made-up")))
finally:
    for p in (srv, front):
        if p and p.poll() is None: p.kill(); p.wait()
    shutil.rmtree(top, ignore_errors=True)
print(bad, "wrong"); sys.exit(bool(bad))
