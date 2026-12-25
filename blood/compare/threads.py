"""Runs connectors.py, server.py, one_stop.py, no_threads.py, long_reads.py and code.py against a server that systemd limits to few tasks: python3 threads.py <server binary>. Needs a systemd user session.
A server that starts more workers than it has threads for connects and then never answers, without an error."""
import os, sys; sys.path.insert(0, os.path.dirname(os.path.abspath(__file__))); import offline
import os, subprocess, sys, tempfile
here = os.path.dirname(os.path.abspath(__file__)); top = tempfile.mkdtemp(prefix="nako-threads-"); bad = 0; server = os.path.abspath(sys.argv[1])
run = f"/run/user/{os.getuid()}"
def capped(most, background=True, private=False):
    """The server under a limit, as one file the other checks can start. With `private`, its private API is on too."""
    local = 'd=$(dirname "${NAKO_BLOOD_PORTAL_DB:-$NAKO_BLOOD_DB}")\n(umask 077; echo made-up-private > "$d/local-token")\nexport NAKO_BLOOD_LOCAL_PORT=$(/usr/bin/python3 -c "import socket; s = socket.create_server((\'127.0.0.1\', 0)); print(s.getsockname()[1])")\n' if private else ""
    path = f"{top}/server-{most}-{background}-{private}"; off = "" if background else "unset NAKO_BLOOD_BACKGROUND\n"
    open(path, "w").write(f'#!/bin/bash\nexport XDG_RUNTIME_DIR={run} DBUS_SESSION_BUS_ADDRESS=unix:path={run}/bus\n{off}{local}exec systemd-run --user --scope -q -p TasksMax={most} "{server}" "$@"\n'); os.chmod(path, 0o755); return path
def check(what, ok, got=""):
    global bad
    if not ok: bad += 1
    print("ok   " if ok else "WRONG", what, "" if ok else got, flush=True)
def failed(name, code, out):
    """What went wrong, cut short, and the file that keeps all of it."""
    path = f"{top}/{name}.txt"; open(path, "w").write(out)
    return "\n".join([str(code)] + [l[:400] for l in out.splitlines() if l.startswith("WRONG")][:5] + ["full output: " + path])
def passes(most, script, background, *more, private=False):
    """At 200 tasks there are too few workers for 20 long commands and another chat, so it gets 10."""
    try: p = subprocess.run([sys.executable, f"{here}/{script}", capped(most, background, private), *more], capture_output=True, text=True, timeout=400); out, code = p.stdout + p.stderr, p.returncode
    except subprocess.TimeoutExpired as e: out, code = ((e.stdout or b"") + (e.stderr or b"")).decode(), "timeout"
    check(f"{most} tasks, background {'on' if background else 'off'}{', private API on' if private else ''}: {script} passes", code == 0, "" if code == 0 else failed(f"{script}-{most}-{'on' if background else 'off'}{'-private' if private else ''}", code, out))
for most in (200, 300, 400, 900):
    many = "10" if most == 200 else "20"
    passes(most, "server.py", False, "off", many); passes(most, "server.py", True, many); passes(most, "connectors.py", True)
    for background in (False, True): passes(most, "one_stop.py", background, {200: "5", 300: "20", 400: "20", 900: "40"}[most])
    passes(most, "no_threads.py", False, "4" if most == 900 else "14")
passes(200, "long_reads.py", False)
passes(200, "code.py", False)
# The private API takes one more thread, only when it has a port. server.py always turns it on by itself.
passes(300, "connectors.py", True, private=True); passes(300, "one_stop.py", True, "20", private=True); passes(200, "no_threads.py", False, "14", private=True)
p = subprocess.run([sys.executable, here + "/slow_starts.py", server], capture_output=True, text=True, timeout=200)
check("with no limit, hung MCP servers and slow Claude logins hold nothing up", p.returncode == 0, "" if p.returncode == 0 else failed("slow_starts.py", p.returncode, p.stdout + p.stderr))
home = top + "/home"; os.makedirs(home)
import json, sqlite3
d = sqlite3.connect(home + "/nako.db"); d.execute("create table kv(key text primary key, value text)")
d.execute("insert into kv values('config:default', ?)", (json.dumps({"modules": {n: {"enabled": True, "settings": {"my_account": a}} for n, a in (("slack", "UOWNER"), ("discord", "123456789012345678"))}}),)); d.commit(); d.close()
open(home + "/.env", "w").write("SLACK_BOT_TOKEN=fake-bot\nSLACK_APP_TOKEN=fake-app\nDISCORD_BOT_TOKEN=fake-discord\n")
env = {"PATH": "/usr/bin:/bin", "HOME": top, "NAKO_BLOOD_PORT": "9", "NAKO_BLOOD_DB": home + "/nako.db", "NAKO_BLOOD_TOKEN": "made-up", "NAKO_BLOOD_BACKGROUND": "1", "NAKO_BLOOD_CRON": "1",
  "NAKO_BLOOD_SLACK_API": "http://127.0.0.1:9/slack", "NAKO_BLOOD_DISCORD_API": "http://127.0.0.1:9/discord", "NAKO_BLOOD_DISCORD_GATEWAY": "ws://127.0.0.1:9/socket"}
try: p = subprocess.run([capped(150)], env=env, capture_output=True, text=True, timeout=20); got = (p.returncode, p.stderr)
except subprocess.TimeoutExpired: got = ("still running", "")
check("with too few tasks it refuses to start and says why", got[0] == 1 and "too few threads" in got[1] and "TasksMax to at least" in got[1] and "slack:" not in got[1] and "cron: running" not in got[1], got)
print(bad, "wrong"); sys.exit(1 if bad else 0)
