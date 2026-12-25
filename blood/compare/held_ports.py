"""Checks that a connection made while the server restarts waits and is answered, on ports held as systemd holds them: python3 held_ports.py <server binary>."""
import os, sys; sys.path.insert(0, os.path.dirname(os.path.abspath(__file__))); import offline
import http.client, signal, socket, subprocess, tempfile, threading, time
top = tempfile.mkdtemp(prefix="nako-held-"); bad = 0
def check(what, ok, got=""):
    global bad; bad += not ok; print("ok   " if ok else "WRONG", what, "" if ok else repr(got)[:1200], flush=True)
held = [socket.create_server(("127.0.0.1", 0), backlog=128) for _ in range(2)]
main, local = [s.getsockname()[1] for s in held]
env = {"PATH": "/usr/bin:/bin", "HOME": top, "NAKO_BLOOD_PORT": str(main), "NAKO_BLOOD_LOCAL_PORT": str(local), "NAKO_BLOOD_DB": top + "/nako.db", "NAKO_BLOOD_TOKEN": "made-up", "NAKO_DRAIN_TIMEOUT_S": "5"}
def start():
    # As systemd does it: the sockets on 3 and up, and the process id of the program itself.
    pid = os.fork()
    if pid == 0:
        raw = [os.dup(s.fileno()) for s in held]; raw = [os.dup2(r, 100 + i) for i, r in enumerate(raw)]
        for i, r in enumerate(raw): os.dup2(r, 3 + i, inheritable=True)
        os.dup2(os.open(top + "/log", os.O_WRONLY | os.O_CREAT | os.O_APPEND), 2)
        os.execve(sys.argv[1], [sys.argv[1]], {**env, "LISTEN_FDS": str(len(raw)), "LISTEN_PID": str(os.getpid())})
    return pid
def ask(port, path, token="made-up", timeout=30):
    c = http.client.HTTPConnection("127.0.0.1", port, timeout=timeout); c.request("GET", path, headers={"Authorization": "Bearer " + token}); r = c.getresponse(); r.read(); c.close(); return r.status
def log(): return open(top + "/log").read()
pid = 0
try:
    pid = start(); check("it serves on both held ports", ask(main, "/api/me") == 200 and ask(local, "/health", open(top + "/local-token").read().strip()) == 200, log())
    os.kill(pid, signal.SIGTERM); code = os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1]); pid = 0; check("it stops cleanly", code == 0, [code, log()])
    token = open(top + "/local-token").read().strip(); got = []
    asks = [threading.Thread(target=lambda p=p, u=u, t=t: got.append(ask(p, u, t))) for p, u, t in [(main, "/api/me", "made-up")] * 10 + [(local, "/health", token)] * 5]
    for a in asks: a.start()
    time.sleep(1); check("requests made while it is down wait", got == [], got)
    pid = start()
    for a in asks: a.join(30)
    check("all of them are answered after the start", got == [200] * 15, [got, log()])
except Exception as e: check("it ran to the end", False, [e, log() if os.path.exists(top + "/log") else ""])
finally:
    if pid: os.kill(pid, signal.SIGKILL)
print(bad, "wrong"); sys.exit(1 if bad else 0)
