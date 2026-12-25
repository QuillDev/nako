"""Checks that the proxy passes the Portal's connections on unchanged, also while Nako is away: python3 relay.py <server binary>. Nako is a made-up server here."""
import os, sys; sys.path.insert(0, os.path.dirname(os.path.abspath(__file__))); import offline
import hashlib, shutil, socket, subprocess, tempfile, threading, time
bad = 0; top = tempfile.mkdtemp(prefix="nako-relay-"); os.makedirs(top + "/home")
def check(what, ok, got=""):
    global bad
    bad += not ok; print("ok   " if ok else "WRONG", what, "" if ok else str(got)[:900], flush=True)
def free():
    with socket.socket() as s: s.bind(("127.0.0.1", 0)); return s.getsockname()[1]
door, portal, main = free(), free(), free()
def read_all(c):
    out = b""
    while b := c.recv(65536): out += b
    return out
def serve(c):
    """`sum` answers with the hash of all that came, `big` sends 20 MB, `echo` repeats each part, `drop` hangs up."""
    try:
        kind = c.recv(4)
        if kind == b"sum ": c.sendall(hashlib.sha256(read_all(c)).hexdigest().encode())
        if kind == b"big ": c.sendall(b"z" * 20_000_000)
        if kind == b"echo":
            while b := c.recv(65536): c.sendall(b)
    except OSError: pass
    c.close()
def nako():
    s = socket.socket(); s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1); s.bind(("127.0.0.1", main)); s.listen(64)
    def run():
        while True:
            try: c, _ = s.accept()
            except OSError: return
            threading.Thread(target=serve, args=(c,), daemon=True).start()
    threading.Thread(target=run, daemon=True).start(); return s
def close(s): s.shutdown(socket.SHUT_RDWR); s.close()
def dial(first=b""):
    c = socket.create_connection(("127.0.0.1", portal), timeout=20); c.sendall(first); return c
def cpu(p): f = open(f"/proc/{p.pid}/stat").read().split(); return (int(f[13]) + int(f[14])) / os.sysconf("SC_CLK_TCK")
def fds(p): return len(os.listdir(f"/proc/{p.pid}/fd"))
env = {"PATH": "/usr/bin:/bin", "HOME": top, "NAKO_BLOOD_PORT": str(main), "NAKO_BLOOD_DB": top + "/home/nako.db", "NAKO_BLOOD_TOKEN": "made-up", "NAKO_BLOOD_FRONT_PORT": str(door), "NAKO_BLOOD_FRONT_PORTAL_PORT": str(portal)}
srv = nako(); front = subprocess.Popen([sys.argv[1], "front"], env=env, cwd=top, stderr=open(top + "/log", "w"))
try:
    for _ in range(100):
        try: dial().close(); break
        except OSError: time.sleep(0.05)
    time.sleep(0.3); start = fds(front)
    data = os.urandom(30_000_000); c = dial(b"sum " + data); c.shutdown(socket.SHUT_WR)
    check("a large upload arrives whole, and its answer comes back after the caller stopped sending", read_all(c) == hashlib.sha256(data).hexdigest().encode()); c.close()
    c = dial(b"big "); time.sleep(1); got = read_all(c); check("a large answer reaches a slow reader whole", got == b"z" * 20_000_000, len(got)); c.close()
    live = dial(b"echo"); times = []
    for i in range(50): t = time.time(); live.sendall(b"%03d" % i); ok = live.recv(3) == b"%03d" % i; times.append(time.time() - t if ok else 9)
    check("a live connection carries messages both ways without delay", sorted(times)[25] < 0.01 and max(times) < 0.1, times)
    was = cpu(front); time.sleep(3); used = cpu(front) - was; check("an idle connection costs nothing", used < 0.15, used)
    many = [dial(b"sum " + bytes([i]) * 1000) for i in range(100)]; [c.shutdown(socket.SHUT_WR) for c in many]
    check("a hundred at once each get their own answer", all(read_all(c) == hashlib.sha256(bytes([i]) * 1000).hexdigest().encode() for i, c in enumerate(many))); [c.close() for c in many]
    close(srv); late = dial(b"sum late"); late.shutdown(socket.SHUT_WR); time.sleep(1.5); live.sendall(b"on?"); check("a connection already open goes on after Nako stops listening", live.recv(3) == b"on?")
    was = cpu(front); time.sleep(2); used = cpu(front) - was; check("waiting for Nako costs little", used < 0.2, used)
    srv = nako(); check("a call made while Nako is away is answered by the next one", read_all(late) == hashlib.sha256(b"late").hexdigest().encode()); late.close()
    c = dial(b"drop"); check("Nako hanging up reaches the caller", read_all(c) == b""); c.close(); live.close()
    for _ in range(40): dial(b"echo").close()
    time.sleep(1.5); check("finished connections are let go", fds(front) <= start, [start, fds(front)])
    check("the proxy is still up", front.poll() is None, open(top + "/log").read())
finally:
    front.kill(); front.wait(); shutil.rmtree(top, ignore_errors=True)
print(bad, "wrong"); sys.exit(bad > 0)
