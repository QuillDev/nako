"""Checks https to model providers at their real addresses, in a sandbox with no network where those names mean this machine: python3 https.py <server binary>.
Every login, authority and provider is made up. A small library moves port 443 to the fake provider's port, since the sandbox can't listen on 443, and one public address to this machine. Needs bwrap, openssl, cc and bun."""
import base64, hashlib, http.server, json, os, shutil, socket, sqlite3, ssl, subprocess, sys, tempfile, threading, time, urllib.error, urllib.request
NAMES = ["chatgpt.com", "openrouter.ai", "api.elevenlabs.io", "api.anthropic.com", "box.example", "landed.example", "api.search.brave.com", "api.tavily.com", "html.duckduckgo.com"]; PUBLIC = ["public.example", "mixed.example"]; ROOTS = os.path.realpath("/etc/ssl/certs/ca-certificates.crt")
SLUG = "custom-" + "a" * 20; ON = {"NAKO_BLOOD_HTTPS": "1"}; CA = {"NAKO_BLOOD_TEST_CA": "/w/good.crt"}; PROXY = {"NAKO_BLOOD_PROVIDER_PROXY": "http://127.0.0.1:9444"}
# Each case: the provider's certificate, whether the machine trusts its authority, the server's settings, and whether every answer is a redirect.
CASES = {"on": ("ok", True, ON, False), "redirect": ("ok", True, ON, True), "proxy": ("ok", True, {**ON, **PROXY}, False), "host": ("host", True, ON, False), "unknown": ("unknown", True, ON, False),
  "off": ("ok", True, {}, False), **{f"set to {v!r}": ("ok", True, {"NAKO_BLOOD_HTTPS": v}, False) for v in ("", "0", "true", "2")},
  "test authority": ("ok", False, {**ON, **CA}, False), "no test authority": ("ok", False, ON, False), "test authority, off": ("ok", False, CA, False)}
PNG = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==")
# Image links, each a picture or a redirect.
LINKS = {"/pic": "", "/moved": "https://landed.example/pic", "/up": "https://box.example/pic", "/down": "http://127.0.0.1:9444/pic"}
SEARCH = {"/res/v1/web/search": "brave", "/search": "tavily", "/html/": "ddg"}
def inside(case):
    crt, _, more, redirect = CASES[case]; seen = []; names = []; bad = []
    class H(http.server.BaseHTTPRequestHandler):
        def log_message(self, *a): pass
        def go(self):
            said = self.rfile.read(int(self.headers.get("content-length") or 0)); p = self.path
            if p.startswith("/local/"): return self.look(json.loads(said)["messages"][-1])
            # Naming a new chat is a call of its own, which can come before or after the turn's.
            (names if b"You name chats for a sidebar" in said else seen).append([self.server.name, self.command, self.headers["host"] + p.split("?")[0], self.headers.get("authorization") or self.headers.get("xi-api-key") or self.headers.get("x-subscription-token")])
            if p.split("?")[0] in SEARCH and not (redirect and "landed" not in self.headers["host"]): return self.search(p, said)
            if p in LINKS: self.send_response(302 if LINKS[p] else 200); self.send_header("location", LINKS[p] or "/"); self.send_header("content-length", str(len(PNG))); self.end_headers(); self.wfile.write(PNG); return
            if redirect: self.send_response(307); self.send_header("location", "https://landed.example" + p); self.send_header("content-length", "0"); self.end_headers(); return
            kind = "application/json"; b = json.dumps({"character_count": 500, "character_limit": 1000} if "subscription" in p else {"data": {"total_credits": 10, "total_usage": 4}} if p.endswith("/credits") else {"data": {"usage": 4}} if p.endswith("/key") else {"code": "reset"} if p.endswith("/consume") else {"data": [{"id": "listed-model"}]} if p.endswith("/models") else {"models": [{"slug": "listed-codex"}]} if "/codex/models?" in p
              else {"rate_limit": {"primary_window": {"used_percent": 100, "limit_window_seconds": 18000}}, "rate_limit_reset_credits": {"available_count": 1}} if p.endswith("/wham/usage") else {}).encode()
            if p.endswith("/chat/completions"): kind = "text/event-stream"; b = b'data: {"choices":[{"delta":{"content":"Over TLS"}}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'
            self.send_response(200); self.send_header("content-type", kind); self.send_header("content-length", str(len(b))); self.end_headers(); self.wfile.write(b)
        def search(self, p, said):
            """Brave fails for "two" and "three", and Tavily for "three"."""
            who = SEARCH[p.split("?")[0]]; q = json.loads(said)["query"] if said else p; fail = (who == "brave" and ("two" in q or "three" in q)) or (who == "tavily" and "three" in q); r = {"url": "https://r.example/", "title": "From <b>" + who + "</b>", "description": "a &amp; b", "content": "a &amp; b"}
            b = b'<div class="result x"><a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fr.example%2F">From <b>ddg</b></a><a class="result__snippet">a &amp; b</a></div>' if who == "ddg" else json.dumps({"web": {"results": [r]}} if who == "brave" else {"results": [r]}).encode()
            self.send_response(500 if fail else 200); self.send_header("content-length", str(len(b))); self.end_headers(); self.wfile.write(b)
        def look(self, last):
            """A model on this machine that opens the image link it is sent."""
            d, why = ({"content": "done"}, "stop") if last["role"] == "tool" else ({"tool_calls": [{"index": 0, "id": "a", "type": "function", "function": {"name": "web_search", "arguments": json.dumps({"query": last["content"][7:]})} if last["content"].startswith("SEARCH ") else {"name": "vision_analyze", "arguments": json.dumps({"image_url": last["content"]})}}]}, "tool_calls")
            b = f"data: {json.dumps({'choices': [{'index': 0, 'delta': d, 'finish_reason': why}]})}\n\ndata: [DONE]\n\n".encode(); self.send_response(200); self.send_header("content-type", "text/event-stream"); self.send_header("content-length", str(len(b))); self.end_headers(); self.wfile.write(b)
        do_GET = do_POST = go
    for name, port in (("https", 9443), ("proxy", 9444)):
        s = http.server.ThreadingHTTPServer(("127.0.0.1", port), H); s.name = name; s.handle_error = lambda *a: None
        if name == "https": c = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER); c.load_cert_chain(f"/w/{crt}.crt", f"/w/{crt}.key"); s.socket = c.wrap_socket(s.socket, server_side=True, do_handshake_on_connect=False)
        threading.Thread(target=s.serve_forever, daemon=True).start()
    def check(what, ok, got=""):
        if not ok: bad.append(what)
        print("ok   " if ok else "WRONG", f"[{case}]", what, "" if ok else json.dumps(got, default=str)[:900], flush=True)
    try: socket.create_connection(("1.1.1.1", 443), 2); check("the sandbox has no network", False); return 1
    except OSError: pass
    db = lambda f="nako.db": sqlite3.connect("/w/home/" + f, timeout=10, isolation_level=None)
    def config(provider, model, url): d = db(); d.execute("create table if not exists kv(key text primary key, value text not null)"); d.execute("insert or replace into kv values('config:default', ?)", (json.dumps({"model": {"provider": provider, "default": model}, "custom_providers": [{"slug": SLUG, "label": "Box", "base_url": url, "models": ["m"], "icon": ""}]}),)); d.close()
    near = not CASES[case][1]; box = "https://localhost:9443/v1" if near else "https://box.example/v1"; config("openrouter", "made/up", box)
    p = subprocess.Popen(["/app"], env={"PATH": "/w/bin:/usr/bin:/bin", "HOME": "/w/home", "TMPDIR": "/tmp", "LD_PRELOAD": "/w/to443.so", "NAKO_BLOOD_PORT": "9001", "NAKO_BLOOD_DB": "/w/home/nako.db", "NAKO_BLOOD_TOKEN": "made-up", **more}, cwd="/w/home", stderr=open("/w/log", "w"))
    def call(path, body=None, member="", form=False):
        head = {"content-type": "multipart/form-data; boundary=zz" if form else "application/json", "origin": "http://127.0.0.1:9001", **({"cookie": "portal=login-" + member} if member else {"authorization": "Bearer made-up"})}
        try:
            with urllib.request.urlopen(urllib.request.Request("http://127.0.0.1:9001" + path, body if form else body and json.dumps(body).encode(), head), timeout=40) as r: return json.loads(r.read())
        except urllib.error.HTTPError as e: return {"http": e.code, "body": e.read().decode()}
    def turn(text="hi", role="assistant", member=""):
        s = call("/api/sessions", f'--zz\r\nContent-Disposition: form-data; name="text"\r\n\r\n{text}\r\n--zz--\r\n'.encode(), member, form=True)["session"]; end = time.time() + 40
        while call("/api/sessions/" + s, member=member)["running"] and time.time() < end: time.sleep(.05)
        d = db(); r = d.execute("select content from messages where session_id=? and role=? order by id desc", (s, role)).fetchone(); d.close(); return r[0] if r else ""
    def until(done):
        end = time.time() + 10
        while not done() and time.time() < end: time.sleep(.05)
        return done()
    def took(work): seen.clear(); got = work(); return got, [list(x) for x in seen]
    lists = lambda: [r[0] for r in db().execute("select value from kv where key like 'model_catalog:%'")]
    save = lambda **more: call("/api/providers/custom", {"label": "New", "base_url": box, "models": [], "icon": "", "api_key": "made-up-key"}, **more)
    try:
        for _ in range(200):
            try: call("/api/health"); break
            except OSError: time.sleep(.05)
        built = took(turn); config(SLUG, "m", box); own = took(turn); listed = took(save); kept = lists(); fresh = took(lambda: call("/api/model/refresh", {})); saved = lists()
        usage = {x: took(lambda: call("/api/usage?provider=" + x)) for x in ("openai-codex", "openrouter", "elevenlabs", "claude-subscription")}; text = {k: json.dumps(v[0]) for k, v in usage.items()}
        d = db("portal.db")
        for n, who in enumerate(("ann", "bob", "cat"), 1): d.execute("insert into members(profile, name, role, status) values(?, ?, 'user', 'active')", (who, who)); d.execute("insert into member_credentials(id, cose_key, sign_count, label, created_at, profile) values(?, x'00', 0, 'x', 1, ?)", (bytes([n]), who)); d.execute("insert into logins values(?, ?, 1, ?)", (hashlib.sha256(f"login-{who}".encode()).hexdigest(), bytes([n]), time.time() + 9999))
        d.close(); d = db(); [d.execute("insert into kv values(?, 'user')", ("portal:role:" + who,)) for who in ("ann", "bob", "cat")]; d.close()
        # Ann's address is public. Bob's name leads to this machine, and Cat's to both.
        for who, at in (("ann", "public.example"), ("bob", "box.example"), ("cat", "mixed.example")):
            add = lambda m: call("/api/providers/custom", {"label": who, "base_url": f"https://{at}/v1", "models": m, "icon": "", "api_key": who + "-key"}, who)
            asked, typed, said = took(lambda: add([])), took(lambda: add(["typed"])), took(lambda: turn(member=who)); again = took(lambda: call("/api/model/refresh", {}, who)); got = [asked, typed, said, again]; sent = [h for x in got for h in x[1]]
            ask, post = ["https", "GET", at + "/v1/models", f"Bearer {who}-key"], ["https", "POST", at + "/v1/chat/completions", f"Bearer {who}-key"]
            if who == "ann" and case in ("on", "proxy"): check("a member's public custom provider is asked and answers, directly and with their key only", asked == ({"ok": True}, [ask]) and typed == ({"ok": True}, [ask]) and said == ("Over TLS", [post]), got); check("the refresh button asks each of their providers again, with their key only", again[1] == [ask, ask] and "listed-model" in json.dumps(again[0]), again)
            elif who == "ann" and case == "redirect": check("a member's provider can't send their key on with a redirect", sent == [ask, ask, post, ask] and asked[0].get("http") == 400 and said[0] != "Over TLS", got)
            else: check(f"nothing is sent for {who}, whose provider can't be reached safely", sent == [] and asked[0].get("http") == 400 and typed[0] == {"ok": True} and said[0] not in ("", "Over TLS") and "-key" not in said[0], got)
        every = [built, own, listed, fresh, *usage.values()]; hits = [h for x in every for h in x[1]]
        named = lambda *want: until(lambda: all(w in names for w in want)) and all(n in want for n in names)
        if case == "on":
            check("a new chat's name is asked for at the same address, with the same key", named(["https", "POST", "openrouter.ai/api/v1/chat/completions", "Bearer made-up-router"], ["https", "POST", "box.example/v1/chat/completions", None]), names)
            check("a turn runs over https, with the provider's own key", built == ("Over TLS", [["https", "POST", "openrouter.ai/api/v1/chat/completions", "Bearer made-up-router"]]), built); check("so does one on the owner's custom provider", own == ("Over TLS", [["https", "POST", "box.example/v1/chat/completions", None]]), own)
            check("a custom model list is read, with its key", listed == ({"ok": True}, [["https", "GET", "box.example/v1/models", "Bearer made-up-key"]]) and "listed-model" in str(kept), [listed, kept]); where = {h[2]: h[3] for h in hits}
            check("each usage service is asked at its own address with its own login", where.get("chatgpt.com/backend-api/wham/usage", "").startswith("Bearer x.") and where.get("openrouter.ai/api/v1/credits") == "Bearer made-up-router" and where.get("api.elevenlabs.io/v1/user/subscription") == "made-up-voice" and where.get("api.anthropic.com/api/oauth/usage") == "Bearer c-one", hits)
            check("refreshing asks each provider at its own address, with its own login only", sorted(map(str, fresh[1])) == sorted(map(str, [["https", "GET", "chatgpt.com/backend-api/codex/models", where.get("chatgpt.com/backend-api/wham/usage")], ["https", "GET", "openrouter.ai/api/v1/models", None], ["https", "GET", "box.example/v1/models", None], ["https", "GET", "box.example/v1/models", "Bearer made-up-key"]])) and "listed-codex" in str(saved), [fresh, saved])
            check("and the page shows it", "Current session" in text["openai-codex"] and "Credit balance $6.00" in text["openrouter"] and "500 of 1,000" in text["elevenlabs"], text)
            got, asked = took(lambda: call("/api/usage/reset", {"provider": "openai-codex", "account": usage["openai-codex"][0]["providers"][0]["accounts"][0]["resets"]["account"], "force": False})); check("a reset is spent once", "ChatGPT limits reset." in json.dumps(got) and [h[2] for h in asked if h[1] == "POST"] == ["chatgpt.com/backend-api/wham/rate-limit-reset-credits/consume"], [got, asked])
        elif case == "redirect":
            check("the redirect's target can be reached and is trusted", subprocess.run(["curl", "-s", "-o", "/dev/null", "https://landed.example/x"], env={"PATH": "/usr/bin:/bin", "LD_PRELOAD": "/w/to443.so"}).returncode == 0 and seen[-1][2] == "landed.example/x", seen)
            check("every request was answered with a redirect", all(x[1] for x in every), every); check("none is followed, so no login goes to another host", names and not [h for h in hits + names if h[2].startswith("landed")], hits)
            check("the turns fail, no list is saved, and usage says it couldn't be read", "failed" in built[0] and "failed" in own[0] and listed[0].get("http") == 400 and not kept and not saved and all("could not be read" in text[k] for k in ("openai-codex", "openrouter", "elevenlabs")), [built, own, listed, kept, text])
        elif case == "proxy":
            check("with a proxy set, everything goes through it and nothing over https", hits and names and all(h[0] == "proxy" for h in hits + names) and built[0] == own[0] == "Over TLS" and "500 of 1,000" in text["elevenlabs"], [built, own, listed, hits]); check("and a new https address isn't asked for its models", listed[1] == [] and listed[0].get("http") == 400, listed)
        elif case == "test authority":
            check("the test authority works on this machine", own == ("Over TLS", [["https", "POST", "localhost:9443/v1/chat/completions", None]]) and listed[0] == {"ok": True}, [own, listed]); check("and then no other name is asked", built[1] == [] and "directly" in built[0] and not [h for x in usage.values() for h in x[1]] and named(["https", "POST", "localhost:9443/v1/chat/completions", None]), [built, usage, names])
        else:
            check("no request and no login is sent", hits == names == [], [hits, names]); check("the turns fail and no list is saved", "failed" in built[0] and "failed" in own[0] and listed[0].get("http") == 400 and not kept and not saved, [built, own, listed, kept, saved])
        # Image links follow the same setting, and unlike provider requests they follow redirects.
        config(SLUG, "m", "http://127.0.0.1:9444/local/v1"); far = "https://localhost:9443" if near else "https://box.example"; plain = "http://127.0.0.1:9444"; host = far[8:]
        def look(url): got, asked = took(lambda: turn(url, "tool")); return "image/png" in got, got[:300], [h[2] for h in asked], [h[3] for h in asked if h[3]]
        def find(q):
            got, asked = took(lambda: turn("SEARCH " + q, "tool")); return json.loads(got), [[h[1], h[2], h[3]] for h in asked]
        B, T, D = ["GET", "api.search.brave.com/res/v1/web/search", "made-up-brave"], ["POST", "api.tavily.com/search", "Bearer made-up-tavily"], ["GET", "html.duckduckgo.com/html/", None]
        said = lambda who, title, about: {"provider": who, "data": {"web": [{"url": "https://r.example/", "title": title, "description": about}]}}
        if case in ("on", "proxy"):
            for q, want, asked in (("one", said("brave", "From brave", "a & b"), [B]), ("two", said("tavily", "From <b>tavily</b>", "a &amp; b"), [B, T]), ("three", said("duckduckgo", "From ddg", "a & b"), [B, T, D])): r = find(q); check(f"search {q!r} asks each service in turn, with its own key only", r == (want, asked), r)
        elif case == "redirect": r = find("one"); check("a search service's key never follows a redirect to another host", r == (said("brave", "From brave", "a & b"), [B, ["GET", "landed.example/res/v1/web/search", None]]), r)
        else: r = find("one"); check("a search that can't be made safely asks nobody and says why", r[1] == [] and "Every search provider failed. brave: " in r[0].get("error", "") and ("https is turned off" in r[0]["error"]) == (more.get("NAKO_BLOOD_HTTPS") != "1"), r)
        r = look(plain + "/pic"); check("a plain http link opens", r[0] and not r[3], r)
        if case in ("on", "redirect", "proxy"):
            for path, want in (("/pic", [host + "/pic"]), ("/moved", [host + "/moved", "landed.example/pic"]), ("/down", [host + "/down", "127.0.0.1:9444/pic"])): r = look(far + path); check(f"an https link opens: {path}, with no login", r[0] and r[2] == want and not r[3], r)
            r = look(plain + "/up"); check("so does an http link that moves to https", r[0] and r[2] == ["127.0.0.1:9444/up", "box.example/pic"] and not r[3], r)
        elif more.get("NAKO_BLOOD_HTTPS") != "1":
            r = look(far + "/pic"); check("an https link is refused, and says why", not r[0] and "https is turned off" in r[1] and not r[2], r)
            r = look(plain + "/up"); check("and so is an http link that moves to https", not r[0] and "redirects" in r[1] and "https is turned off" in r[1] and r[2] == ["127.0.0.1:9444/up"], r)
        elif case == "test authority":
            r = look(far + "/pic"); check("an https link on this machine opens", r[0] and r[2] == [host + "/pic"], r)
            for url, want in ((far + "/moved", [host + "/moved"]), (plain + "/up", ["127.0.0.1:9444/up"]), ("http://box.example:9444/pic", []), ("https://box.example/pic", [])): r = look(url); check(f"but no other name is dialed: {url}", not r[0] and "can't be opened" in r[1] and r[2] == want, r)
        else: r = look(far + "/pic"); check("an https link with a certificate that can't be trusted is refused", not r[0] and "Couldn't open" in r[1] and not r[2], r)
    finally: p.terminate(); p.wait(15)
    return len(bad)
def main():
    path = os.environ["PATH"]; os.environ.clear(); os.environ["PATH"] = path  # Nothing else from the shell reaches what this starts.
    here = os.path.dirname(os.path.abspath(__file__)); top = tempfile.mkdtemp(prefix="nako-https-"); clean = top + "/clean"; os.makedirs(clean + "/claude-logins/one"); os.makedirs(top + "/bin"); sh = lambda *a: subprocess.run(a, cwd=top, check=True, capture_output=True)
    for a in ("good", "other"): sh("openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", a + ".key", "-out", a + ".crt", "-days", "2", "-subj", "/CN=made up " + a)
    for n, ca, names in (("ok", "good", [*NAMES, *PUBLIC, "localhost"]), ("host", "good", ["elsewhere.example"]), ("unknown", "other", NAMES + PUBLIC)):
        open(f"{top}/{n}.ext", "w").write("subjectAltName=" + ",".join("DNS:" + x for x in names)); sh("openssl", "req", "-newkey", "rsa:2048", "-nodes", "-keyout", n + ".key", "-out", n + ".csr", "-subj", "/CN=x"); sh("openssl", "x509", "-req", "-in", n + ".csr", "-CA", ca + ".crt", "-CAkey", ca + ".key", "-CAcreateserial", "-out", n + ".crt", "-days", "2", "-extfile", n + ".ext")
    open(top + "/to443.c", "w").write("#define _GNU_SOURCE\n#include <dlfcn.h>\n#include <netinet/in.h>\n#include <arpa/inet.h>\nint connect(int f, const struct sockaddr *a, socklen_t n) { static int (*real)(int, const struct sockaddr *, socklen_t); if (!real) real = dlsym(RTLD_NEXT, \"connect\"); struct sockaddr_in s; if (a->sa_family == AF_INET && (s = *(const struct sockaddr_in *)a).sin_port == htons(443)) { s.sin_port = htons(9443); if (s.sin_addr.s_addr == htonl(0x08080808)) s.sin_addr.s_addr = htonl(INADDR_LOOPBACK); return real(f, (struct sockaddr *)&s, sizeof s); } return real(f, a, n); }\n"); sh("cc", "-shared", "-fPIC", "-o", "to443.so", "to443.c", "-ldl")
    open(top + "/hosts", "w").write("127.0.0.1 localhost " + " ".join(NAMES) + "\n8.8.8.8 public.example mixed.example\n127.0.0.1 mixed.example\n"); open(top + "/nsswitch", "w").write("hosts: files\n"); shutil.copy(__file__, top + "/me.py")
    tok = "x." + base64.urlsafe_b64encode(json.dumps({"exp": 4000000000, "sub": "u", "https://api.openai.com/auth": {"chatgpt_account_id": "org"}}).encode()).decode().rstrip("=") + ".y"
    json.dump({"version": 1, "providers": {"openai-codex": {"tokens": {"access_token": tok, "refresh_token": "r"}}}}, open(clean + "/auth.json", "w")); open(clean + "/.env", "w").write("OPENROUTER_API_KEY=made-up-router\nBRAVE_API_KEY=made-up-brave\nTAVILY_API_KEY=made-up-tavily\n")
    json.dump({"claudeAiOauth": {"accessToken": "c-one", "expiresAt": 4000000000000}}, open(clean + "/claude-logins/one/.credentials.json", "w")); json.dump({"oauthAccount": {"emailAddress": "me@x.test", "accountUuid": "u-one", "organizationUuid": "org-one"}}, open(clean + "/claude-logins/one/.claude.json", "w"))
    open(top + "/bin/claude", "w").write('#!/usr/bin/python3 -I\nimport json,sys\nif sys.argv[1:]==["--version"]: print("9.8.7 (Claude Code)"); sys.exit()\nq=json.loads(sys.stdin.readline()); print(json.dumps({"type":"control_response","response":{"request_id":q["request_id"],"response":{"rate_limits":{"five_hour":{"utilization":10}}}}}))\n'); os.chmod(top + "/bin/claude", 0o755)
    json.dump({"ELEVENLABS_API_KEY": "made-up-voice"}, open(top + "/s.json", "w")); bun = os.path.realpath(shutil.which("bun")); repo = os.path.dirname(os.path.dirname(here)); bad = 0
    # The TypeScript that writes the made-up vault sees no network, no home and no settings of ours.
    subprocess.run(["bwrap", "--die-with-parent", "--unshare-all", "--ro-bind", "/usr", "/usr", "--ro-bind", "/etc", "/etc", "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64", "--symlink", "usr/bin", "/bin", "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp", "--ro-bind", bun, "/bun", "--ro-bind", repo, "/repo", "--bind", top, "/w", "--clearenv", "--setenv", "HOME", "/tmp", "--setenv", "PATH", "/usr/bin:/bin", "/bun", "/repo/blood/compare/secrets.ts", "make", "/w/s.json", "/w/clean"], check=True)
    try:
        for case, (_, trusted, *_) in CASES.items():
            shutil.rmtree(top + "/home", ignore_errors=True); shutil.copytree(clean, top + "/home")
            r = subprocess.run(["bwrap", "--die-with-parent", "--unshare-all", "--ro-bind", "/usr", "/usr", "--ro-bind", "/etc", "/etc", *(["--ro-bind", top + "/good.crt", ROOTS] if trusted else []), "--ro-bind", top + "/hosts", os.path.realpath("/etc/hosts"), "--ro-bind", top + "/nsswitch", os.path.realpath("/etc/nsswitch.conf"), "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64", "--symlink", "usr/bin", "/bin", "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp", "--bind", top, "/w", "--ro-bind", os.path.abspath(sys.argv[1]), "/app", "--clearenv", "--setenv", "PATH", "/usr/bin:/bin", "/usr/bin/python3", "-I", "/w/me.py", "--inside", case], capture_output=True, text=True, timeout=300)
            print(r.stdout, r.stderr[-1500:], end="", sep="", flush=True); bad += r.returncode != 0
    finally: shutil.rmtree(top, ignore_errors=True)
    print(bad, "wrong"); return bool(bad)
sys.exit(bool(inside(sys.argv[2])) if sys.argv[1] == "--inside" else main())
