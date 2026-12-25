"""Checks the private local API's own files and its two refused routes, in made-up homes: python3 local_api.py <server binary>. Run it where there is no network."""
import http.client, json, os, shutil, signal, socket, subprocess, sys, tempfile, time
here = os.path.dirname(os.path.abspath(__file__)); top = tempfile.mkdtemp(prefix="nako-local-api-"); bad = 0; running = []; n = 0
def check(what, ok, got=""):
    global bad; bad += not ok; print("ok   " if ok else "WRONG", what, "" if ok else json.dumps(got, default=str)[:1200], flush=True)
def free():
    with socket.socket() as s: s.bind(("127.0.0.1", 0)); return s.getsockname()[1]
class Home:
    def __init__(self, token=None, url=None, mode=0o600):
        global n; n += 1; self.dir = f"{top}/{n}"; os.makedirs(self.dir); self.logs = 0
        if token is not None: self.put("local-token", token, mode)
        if url is not None: self.put("local-url", url)
    def put(self, name, text, mode=0o600): open(f"{self.dir}/{name}", "w").write(text); os.chmod(f"{self.dir}/{name}", mode)
    def read(self, name): p = f"{self.dir}/{name}"; return open(p).read() if os.path.exists(p) else None
    def start(self, wait=True, **more):
        self.logs += 1; self.port, self.local = free(), free(); log = f"{self.dir}/log{self.logs}"
        p = subprocess.Popen([sys.argv[1]], env={"PATH": "/usr/bin:/bin", "HOME": self.dir, "NAKO_BLOOD_PORT": str(self.port), "NAKO_BLOOD_DB": self.dir + "/nako.db", "NAKO_BLOOD_TOKEN": "made-up-main", "NAKO_BLOOD_LOCAL_PORT": str(self.local), **more}, cwd=self.dir, stderr=open(log, "w")); p.log = lambda: open(log).read(); running.append(p)
        end = time.time() + 15
        while wait and time.time() < end and p.poll() is None and "private API on" not in p.log(): time.sleep(.05)
        if wait: time.sleep(.5)
        return p
    def ask(self, method, path, token=None, body=None):
        c = http.client.HTTPConnection("127.0.0.1", self.local, timeout=10); c.request(method, path, body, {"Authorization": "Bearer " + token} if token else {}); r = c.getresponse(); out = r.status, r.read().decode(); c.close(); return out
def stop(p): p.send_signal(signal.SIGTERM); return p.wait(20)
ours = lambda h: f"http://127.0.0.1:{h.local}\n"
try:
    # The token
    h = Home(); p = h.start(); token = h.read("local-token") or ""
    check("a missing token is made: private, and 32 random bytes", len(token) == 64 and set(token) <= set("0123456789abcdef") and os.stat(h.dir + "/local-token").st_mode & 0o777 == 0o600, [token, p.log()]); check("it opens the API", h.ask("GET", "/health", token)[0] == 200, h.ask("GET", "/health", token))
    check("the address is written once the port is open", h.read("local-url") == ours(h), h.read("local-url")); check("nothing else is left behind", not [f for f in os.listdir(h.dir) if f.startswith("local-") and f not in ("local-token", "local-url")], os.listdir(h.dir)); check("the token isn't in the log", token not in p.log())
    # The refused routes
    for method, path, body in (("GET", "/gateway?code=auto", None), ("POST", "/front/handover", top + "/release")):
        got = [h.ask(method, path, t, body) for t in (None, "wrong", token)]; check(f"{path.split('?')[0]} checks the token before it answers 409", [g[0] for g in got] == [401, 401, 409], got)
    os.makedirs(top + "/release/portal/server"); open(top + "/release/portal/server/serve.ts", "w").write(f"require('fs').writeFileSync({json.dumps(top + '/launched')}, '')"); before = os.stat(top + "/release").st_atime_ns; check("the posted folder is never opened or run", h.ask("POST", "/front/handover", token, top + "/release")[0] == 409 and time.sleep(1) is None and not os.path.exists(top + "/launched") and os.stat(top + "/release").st_atime_ns == before)
    ran = subprocess.run(["bun", here + "/link_retry.ts", h.dir, "9"], capture_output=True, text=True, timeout=60); got = json.loads(ran.stdout.strip().split("\n")[-1]) if ran.returncode == 0 else {}; at = got.get("dials", []); gaps = [b - a for a, b in zip(at, at[1:])]
    check("the TypeScript's agent process keeps running after a 409 and waits longer each time", not got.get("connected", True) and len(gaps) == 3 and all(abs(g - want) < 500 for g, want in zip(gaps, (1000, 2000, 4000))), [got, ran.stderr[-600:]])
    stop(p); old = h.read("local-token"); p = h.start(); check("a token that is there stays, and the API opens with it", h.read("local-token") == old and h.ask("GET", "/health", old)[0] == 200); check("a new port doesn't change the address by itself, and says so once", h.read("local-url") != ours(h) and p.log().count("local-url") == 1, [h.read("local-url"), p.log()]); stop(p)
    for what, home in (("empty", Home("")), ("readable by others", Home("made-up", mode=0o644))): text = home.read("local-token"); p = home.start(); check(f"a token that is {what} still stops the start", p.poll() not in (None, 0) and home.read("local-token") == text and home.read("local-url") is None, p.log())
    h = Home("made-up-token\n"); p = h.start(); check("a token made elsewhere works unchanged", h.read("local-token") == "made-up-token\n" and h.ask("GET", "/health", "made-up-token")[0] == 200); stop(p)
    # Two servers starting at once on one folder
    same = 0
    for _ in range(8):
        h = Home(); a = h.start(wait=False); one = h.local; b = h.start(wait=False); two = h.local; end = time.time() + 15
        while time.time() < end and not all("private API on" in x.log() or x.poll() is not None for x in (a, b)): time.sleep(.02)
        token = h.read("local-token"); codes = []
        for port, x in ((one, a), (two, b)):
            if x.poll() is None: h.local = port; codes.append(h.ask("GET", "/health", token)[0])
        same += len(token or "") == 64 and codes and set(codes) == {200} and h.read("local-url") in (f"http://127.0.0.1:{one}\n", f"http://127.0.0.1:{two}\n")
        for x in (a, b):
            if x.poll() is None: stop(x)
    check("servers starting together use one token, and one address is kept", same == 8, same)
    # The address
    gone = f"http://127.0.0.1:{free()}\n"
    h = Home("t", gone); p = h.start(); check("another address is left alone", h.read("local-url") == gone and "names another address" in p.log(), p.log()); stop(p)
    for value in ("0", "true", ""): h = Home("t", gone); p = h.start(NAKO_BLOOD_LOCAL_URL=value); check(f"NAKO_BLOOD_LOCAL_URL={value!r} doesn't replace it", h.read("local-url") == gone, h.read("local-url")); stop(p)
    h = Home("t", gone); p = h.start(NAKO_BLOOD_LOCAL_URL="1"); check("1 replaces an address where nothing answers", h.read("local-url") == ours(h), [h.read("local-url"), p.log()]); stop(p)
    with socket.create_server(("127.0.0.1", 0)) as s:
        busy = f"http://127.0.0.1:{s.getsockname()[1]}\n"; h = Home("t", busy); p = h.start(NAKO_BLOOD_LOCAL_URL="1"); check("but never one where something still answers", h.read("local-url") == busy and "still answers" in p.log(), [h.read("local-url"), p.log()]); stop(p)
    for odd in ("http://192.0.2.1:8798\n", "https://127.0.0.1:1\n", "words\n"): h = Home("t", odd); p = h.start(NAKO_BLOOD_LOCAL_URL="1"); check(f"nor one it can't check: {odd.strip()}", h.read("local-url") == odd and "can't be checked" in p.log(), [h.read("local-url"), p.log()]); stop(p)
    # Off
    h = Home(); p = h.start(wait=False, NAKO_BLOOD_LOCAL_PORT="", NAKO_BLOOD_LOCAL_URL="1"); time.sleep(2); check("without its port no file is made", p.poll() is None and h.read("local-token") is None and h.read("local-url") is None, p.log()); stop(p)
    p = h.start(wait=False, NAKO_BLOOD_READ_ONLY="1", NAKO_BLOOD_LOCAL_URL="1"); time.sleep(2); check("nor on a read-only server", p.poll() is None and h.read("local-token") is None and h.read("local-url") is None, p.log())
    if p.poll() is None: stop(p)
    with socket.create_server(("127.0.0.1", 0)) as s: h = Home("t"); p = h.start(wait=False, NAKO_BLOOD_LOCAL_PORT=str(s.getsockname()[1])); time.sleep(3); check("a taken port stops the server before any address is written", p.poll() not in (None, 0) and h.read("local-url") is None, p.log())
finally:
    for p in running:
        if p.poll() is None: p.kill()
    shutil.rmtree(top, ignore_errors=True)
print(bad, "wrong"); sys.exit(bool(bad))
