"""Checks what pull request reviews ask of GitHub and Slack over https at their own names, in the sandbox of https_links.py: python3 reviews_https.py <server binary> [case...].
GitHub, Slack, `gh`, the authority and every login are made up."""
import hashlib, hmac, http.server, json, os, signal, socket, sqlite3, ssl, subprocess, sys, threading, time, urllib.error, urllib.request
ON = {"NAKO_BLOOD_HTTPS": "1"}; NAMES = ["api.github.com", "slack.com", "landed.example", "api.github.com.landed.example"]; HUB = "https://api.github.com"
CASES = {"on": ("ok", True, ON), "off": ("ok", True, {}), "unknown": ("unknown", True, ON)}
# Where GitHub sends each pull request's own request. Those in GOOD lead to the renamed repository.
GOOD = {1: (301, HUB + "/repositories/9/pulls/1"), 2: (302, "/repositories/9/pulls/2"), 3: (307, HUB + "/repositories/9/pulls/3"), 4: (308, HUB + "/repositories/9/pulls/4")}
BAD = {5: (301, "https://landed.example/x"), 6: (307, "//landed.example/x"), 7: (308, HUB + ".landed.example/x"), 8: (301, HUB + "@landed.example/x"), 9: (302, "http://api.github.com/x"), 10: (301, HUB + "/repos/acme/app/pulls/10"), 11: (301, HUB + "/repos/../x")}
def inside(case):
    crt, _, more = CASES[case]; bad = []; seen = []; dialed = []
    def check(what, ok, got=""):
        if not ok: bad.append(what)
        print("ok   " if ok else "WRONG", f"[{case}]", what, "" if ok else json.dumps(got, default=str)[:1500], flush=True)
    try: socket.create_connection(("1.1.1.1", 443), 2); check("the sandbox has no network", False); return 1
    except OSError: pass
    class H(http.server.BaseHTTPRequestHandler):
        def log_message(self, *a): pass
        def give(self, v, code=200, **head):
            raw = json.dumps(v).encode(); self.send_response(code); self.send_header("content-length", str(len(raw)))
            for k, x in head.items(): self.send_header(k, x)
            self.end_headers(); self.wfile.write(raw)
        def go(self):
            self.rfile.read(int(self.headers.get("content-length") or 0)); host = self.headers["host"].split(":")[0]; p = self.path.split("?")[0]; seen.append((host, p, self.headers.get("authorization")))
            if host == "slack.com": return self.give({"ok": True, "messages": [{"ts": "2.5", "user": "U1", "text": "private words"}]})
            if host != "api.github.com": return self.give({})
            if p == "/graphql": return self.give({"data": {"repository": {"pullRequest": {"commits": {"nodes": []}}}}})
            n = int(p.split("/")[-1]) if p.split("/")[-1].isdigit() else 0
            if n and p.startswith("/repos/"): code, to = {**GOOD, **BAD}[n]; return self.give({}, code, location=to)
            self.give({"number": n, "title": "t", "html_url": "u", "state": "open", "user": {"login": "sam", "id": 501, "type": "User"}, "author_association": "MEMBER", "head": {"sha": "aaaa", "ref": "x"}, "base": {"ref": "develop"}} if n else [])
        do_GET = do_POST = go
    class S(http.server.ThreadingHTTPServer):
        daemon_threads = True
        def handle_error(self, *a): pass
        def get_request(self): r = super().get_request(); dialed.append(1); return r
    s = S(("127.0.0.1", 9443), H); c = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER); c.load_cert_chain(f"/w/{crt}.crt", f"/w/{crt}.key"); s.socket = c.wrap_socket(s.socket, server_side=True, do_handshake_on_connect=False); threading.Thread(target=s.serve_forever, daemon=True).start()
    os.mkdir("/tmp/bin"); open("/tmp/bin/gh", "w").write("#!/bin/sh\necho made-up-gh\n"); os.chmod("/tmp/bin/gh", 0o755); prs = [*GOOD, *BAD]
    watch = lambda n: {"repo": "acme/app", "pr": n, "session": "s", "ask": "a", "head": "aaaa", "draft": False, "added": time.time(), "since": "2020-01-01T00:00:00Z", "slack_channel": "D1", "slack_user": "U1", "slack_ts": "1.0", "seen": [], "checks": [], "read_fails": 0}
    rows = {"config:default": {"modules": {"review": {"enabled": True, "settings": {"webhook_secret": "HOOK", "preset": "p1"}}}}, "portal:model_presets": [{"id": "p1", "name": "R", "icon": "", "pick": {"provider": "x", "model": "m", "effort": "", "speed": ""}}], **{f"module:review:default:watch:acme/app#{n}": watch(n) for n in prs}}
    def db(q, *a): d = sqlite3.connect("/w/home/nako.db", timeout=10); r = d.execute(q, a).fetchall(); d.commit(); d.close(); return r
    db("create table if not exists kv(key text primary key, value text not null)"); [db("insert into kv values(?, ?)", k, json.dumps(v)) for k, v in rows.items()]
    p = subprocess.Popen(["/app"], env={"PATH": "/tmp/bin:/usr/bin:/bin", "HOME": "/w/home", "TMPDIR": "/tmp", "LD_PRELOAD": "/w/to443.so", "NAKO_BLOOD_BACKGROUND": "1", "NAKO_BLOOD_PORT": "9001", "NAKO_BLOOD_DB": "/w/home/nako.db", "NAKO_BLOOD_TOKEN": "made-up", **more}, cwd="/w/home", stderr=open("/w/log", "w"))
    def call(path, raw=None, **head):
        try:
            with urllib.request.urlopen(urllib.request.Request("http://127.0.0.1:9001" + path, raw, {"content-type": "application/json", "authorization": "Bearer made-up", **head}), timeout=20) as r: return r.status
        except urllib.error.HTTPError as e: return e.code
        except OSError: return 0
    def until(done, secs):
        end = time.time() + secs
        while time.time() < end and not done(): time.sleep(.1)
        return done()
    def push(n):
        raw = json.dumps({"action": "edited", "repository": {"full_name": "acme/app"}, "sender": {"login": "sam", "id": 501, "type": "User"}, "pull_request": {"number": n}}).encode()
        return call("/modules/review/github", raw, **{"x-github-event": "pull_request", "x-github-delivery": f"d{n}", "x-hub-signature-256": "sha256=" + hmac.new(b"made-up-hook", raw, hashlib.sha256).hexdigest()})
    saved = lambda: {n: json.loads(db("select value from kv where key=?", f"module:review:default:watch:acme/app#{n}")[0][0]) for n in prs}; fails = lambda: {n: w["read_fails"] for n, w in saved().items()}; log = lambda: open("/w/log").read()
    try:
        until(lambda: call("/api/health"), 15); call("/api/secrets/HOOK/create", b'{"value":"made-up-hook"}'); until(lambda: push(1) == 200, 15); [push(n) for n in prs]
        want = {n: int(case != "on" or n in BAD) for n in prs}; until(lambda: fails() == want and (case != "on" or all(saved()[n]["seen"] for n in GOOD)), 120)
        if case == "on":
            check("a renamed repository's pull requests are read, whichever way GitHub sends on", {n: fails()[n] for n in GOOD} == {n: 0 for n in GOOD} and {f"/repositories/9/pulls/{n}" for n in GOOD} <= {x[1] for x in seen}, [fails(), seen, log()[-600:]])
            check("Slack is asked at its own address with its own login, and the reply is noted", {x[2] for x in seen if x[0] == "slack.com"} == {"Bearer fake-bot"} and all("slack:2.5" in saved()[n]["seen"] for n in GOOD), [seen, saved()[1]])
            check("a redirect anywhere else fails and is never asked", {x[0] for x in seen} == {"api.github.com", "slack.com"} and not any(x[1].endswith("/x") for x in seen) and {n: fails()[n] for n in BAD} == {n: 1 for n in BAD}, [fails(), seen])
            check("GitHub only gets its own login", {x[2] for x in seen if x[0] == "api.github.com"} == {"Bearer made-up-gh"}, seen); loops = len([x for x in seen if x[1].endswith("/pulls/10")]); check("a redirect that never ends is given up", loops == 6, loops)
        else:
            check("no request or login is sent, and each check counts as failed", not seen and fails() == want, [seen, fails(), log()[-600:]])
            if case == "off": check("nothing is even dialed", not dialed, dialed)
        check("no login or anyone's words are in the log", not any(k in log() for k in ("made-up-gh", "fake-bot", "private words")), log()[-900:]); p.send_signal(signal.SIGTERM); code = p.wait(30); check("it stops cleanly", code == 0, [code, log()[-400:]])
    finally:
        if p.poll() is None: p.kill()
    return len(bad)
if __name__ == "__main__":
    if sys.argv[1] == "--inside": sys.exit(bool(inside(sys.argv[2])))
    import https_links; sys.exit(https_links.main(__file__, CASES, NAMES))
