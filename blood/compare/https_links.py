"""Checks Slack, Discord, MCP servers and a browser's cdp_url over https and wss at their own names, in a sandbox with no network where those names mean this machine:
python3 https_links.py <server binary>. Every token, person, authority and server is made up. Needs bwrap, openssl and cc."""
import base64, hashlib, http.server, json, os, shutil, socket, sqlite3, ssl, struct, subprocess, sys, tempfile, threading, time, urllib.error, urllib.parse, urllib.request
NAMES = ["slack.com", "files.slack.com", "wss-primary.slack.com", "discord.com", "cdn.discordapp.com", "gateway.discord.gg", "gateway-us-1.discord.gg", "mcp.example", "new.example", "auth.example", "cdp.example", "landed.example", "evil.example"]
ROOTS = os.path.realpath("/etc/ssl/certs/ca-certificates.crt"); ON = {"NAKO_BLOOD_HTTPS": "1"}; CA = {"NAKO_BLOOD_TEST_CA": "/w/good.crt"}; OWNER = "123456789012345678"; SLUG = "custom-" + "a" * 20
# Each case: the certificate, whether the machine trusts its authority, the server's settings, and how the servers behave.
CASES = {"on": ("ok", True, ON, ""), "redirect": ("ok", True, ON, "redirect"), "sockets elsewhere": ("ok", True, ON, "elsewhere"), "host": ("host", True, ON, ""), "unknown": ("unknown", True, ON, ""),
  "off": ("ok", True, {}, ""), "set to 'true'": ("ok", True, {"NAKO_BLOOD_HTTPS": "true"}, ""), "test authority": ("ok", False, {**ON, **CA}, ""), "test authority, off": ("ok", False, CA, "")}
def inside(case):
    crt, _, more, how = CASES[case]; seen = []; frames = []; codes = {}; socks = {}; bad = []; dialed = []
    class H(http.server.BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"
        def log_message(self, *a): pass
        def give(self, v, code=200, kind="application/json", **head):
            raw = v if isinstance(v, bytes) else json.dumps(v).encode(); self.send_response(code); self.send_header("content-type", kind); self.send_header("content-length", str(len(raw)))
            for k, x in head.items(): self.send_header(k, x)
            self.end_headers(); self.wfile.write(raw)
        def go(self):
            raw = self.rfile.read(int(self.headers.get("content-length") or 0)); host = self.headers["host"].split(":")[0]; p = self.path.split("?")[0]
            if p == "/model/chat/completions": return self.model(json.loads(raw))
            seen.append((host + p, self.headers.get("authorization"), raw.decode(errors="replace")))
            if how == "redirect" and host != "landed.example": return self.give({}, 307, location="https://landed.example" + self.path)
            if (self.headers.get("upgrade") or "").lower() == "websocket": return self.socket(host)
            if host == "slack.com": return self.give({"ok": True, **self.slack(p.split("/")[-1])})
            if host == "files.slack.com": return self.give(b"slack words", kind="text/plain")
            if host == "cdn.discordapp.com": return self.give(b"discord words", kind="text/plain")
            if host == "discord.com": return self.give({"id": "102", "type": 1, "recipients": [{"id": OWNER, "username": "alex"}]} if self.command == "GET" else {"id": "9001"})
            if host == "auth.example" and p != "/token": return self.give({"client_id": "made-up-client"} if p == "/register" else {"issuer": "https://auth.example", "authorization_endpoint": "https://auth.example/authorize", "token_endpoint": "https://auth.example/token", "registration_endpoint": "https://auth.example/register", "response_types_supported": ["code"], "code_challenge_methods_supported": ["S256"]}, 201 if p == "/register" else 200)
            if host == "auth.example" and b"authorization_code" in raw:
                f = dict(urllib.parse.parse_qsl(raw.decode())); want = codes.pop(f.get("code"), {}); proof = base64.urlsafe_b64encode(hashlib.sha256(f.get("code_verifier", "").encode()).digest()).decode().rstrip("=")
                good = want.get("code_challenge") == proof and all(want[k] == f.get(k) for k in ("redirect_uri", "client_id", "resource")); return self.give({"access_token": "browser-login", "token_type": "Bearer", "expires_in": 3600} if good else {"error": "invalid_grant"}, 200 if good else 400)
            if host == "auth.example": return self.give({"access_token": "fresh-login", "token_type": "Bearer", "expires_in": 3600})
            if host == "cdp.example": return self.give({"Browser": "x"} if p == "/json/version" else [{"id": "T1", "type": "page", "url": "about:blank", "webSocketDebuggerUrl": "wss://cdp.example/page"}])
            if host == "new.example" and self.command == "GET": return self.give({"resource": "https://new.example/mcp", "authorization_servers": ["https://auth.example"]} if "oauth-protected-resource" in p else {}, 200 if "oauth-protected-resource" in p else 404)
            if host == "new.example" and self.headers.get("authorization") != "Bearer browser-login": return self.give({}, 401)
            if host in ("mcp.example", "new.example"):
                m = json.loads(raw); r = {"initialize": {"protocolVersion": "2025-11-25"}, "tools/list": {"tools": [{"name": "whoami", "inputSchema": {"type": "object"}}]}}
                return self.give({"jsonrpc": "2.0", "id": m["id"], "result": r.get(m["method"], {})} if "id" in m else b"", 200 if "id" in m else 202)
            self.give({}, 404)
        do_GET = do_POST = do_PUT = go
        def slack(self, method):
            user = {"id": "UOWNER", "name": "quinn", "real_name": "Quinn", "team_id": "TEAM", "is_bot": False, "deleted": False, "is_restricted": False, "is_ultra_restricted": False}
            return {"auth.test": {"team_id": "TEAM", "user_id": "UBOT", "bot_id": "BSELF"}, "apps.connections.open": {"url": "wss://evil.example/link?ticket=t" if how == "elsewhere" else "wss://wss-primary.slack.com/link?ticket=t"}, "users.info": {"user": user},
              "conversations.open": {"channel": {"id": "D1"}}, "conversations.history": {"messages": []}, "chat.postMessage": {"ts": "900.1"}}.get(method, {})
        def model(self, body):
            last = [m for m in body["messages"] if m["role"] != "system"][-1]; words = json.dumps(last)
            d, why = ({"tool_calls": [{"index": 0, "id": "a", "type": "function", "function": {"name": "browser_exec", "arguments": json.dumps({"code": "print('page says', js('6*7'))"})}}]}, "tool_calls") if "use the browser" in words and last["role"] == "user" else ({"content": "Answered safely"}, "stop")
            self.give(f"data: {json.dumps({'choices': [{'index': 0, 'delta': d, 'finish_reason': why}]})}\n\ndata: [DONE]\n\n".encode(), kind="text/event-stream")
        def socket(self, host):
            key = base64.b64encode(hashlib.sha1((self.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode()).digest()).decode(); self.close_connection = True; socks[host] = self
            self.wfile.write(f"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {key}\r\n\r\n".encode())
            if host.endswith("slack.com"): self.tell({"type": "hello"})
            if host.endswith("discord.gg"): self.tell({"op": 10, "d": {"heartbeat_interval": 41250}})
            try:
                while h := self.rfile.read(2):
                    n = h[1] & 127; n = struct.unpack(">H", self.rfile.read(2))[0] if n == 126 else n; mask = self.rfile.read(4); d = bytes(b ^ mask[i % 4] for i, b in enumerate(self.rfile.read(n)))
                    if h[0] & 15 == 8: return
                    if h[0] & 15 != 1: continue
                    v = json.loads(d); frames.append((host, v))
                    if v.get("op") == 2: self.tell({"op": 0, "s": 1, "t": "READY", "d": {"session_id": "S1", "resume_gateway_url": "wss://evil.example" if how == "elsewhere" else "wss://gateway-us-1.discord.gg", "user": {"id": "900"}}})
                    if v.get("op") == 6: self.tell({"op": 0, "s": 2, "t": "RESUMED", "d": {}})
                    if host == "cdp.example": self.tell({"id": v["id"], "result": {"result": {"value": 42}}})
            except (OSError, ValueError): pass
        def tell(self, v): d = json.dumps(v).encode(); self.wfile.write(bytes([0x81]) + (bytes([len(d)]) if len(d) < 126 else b"\x7e" + struct.pack(">H", len(d))) + d); self.wfile.flush()
    class S(http.server.ThreadingHTTPServer):
        daemon_threads = True
        def handle_error(self, *a): pass
        def get_request(self): r = super().get_request(); dialed.append(self.server_port); return r
    for port in (9443, 9444):
        s = S(("127.0.0.1", port), H)
        if port == 9443: c = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER); c.load_cert_chain(f"/w/{crt}.crt", f"/w/{crt}.key"); s.socket = c.wrap_socket(s.socket, server_side=True, do_handshake_on_connect=False)
        threading.Thread(target=s.serve_forever, daemon=True).start()
    def check(what, ok, got=""):
        if not ok: bad.append(what)
        print("ok   " if ok else "WRONG", f"[{case}]", what, "" if ok else json.dumps(got, default=str)[:1200], flush=True)
    try: socket.create_connection(("1.1.1.1", 443), 2); check("the sandbox has no network", False); return 1
    except OSError: pass
    config = {"model": {"provider": SLUG, "default": "m"}, "custom_providers": [{"slug": SLUG, "label": "Box", "base_url": "http://127.0.0.1:9444/model", "models": ["m"], "icon": ""}], "browser": {"cdp_url": "https://cdp.example", "chrome_path": "/nope"},
      "mcp_servers": {"far": {"url": "https://mcp.example/mcp", "auth": "oauth"}}, "modules": {"slack": {"enabled": True, "settings": {"my_account": "UOWNER"}}, "discord": {"enabled": True, "settings": {"my_account": OWNER}}}}
    d = sqlite3.connect("/w/home/nako.db"); d.execute("create table if not exists kv(key text primary key, value text not null)")
    for k, v in {"config:default": config, "access:default:slack-users": ["UOWNER"], "access:default:slack-admins": ["UOWNER"], "access:default:discord-owners": [OWNER]}.items(): d.execute("insert into kv values(?, ?)", (k, json.dumps(v)))
    d.commit(); d.close()
    p = subprocess.Popen(["/app"], env={"PATH": "/usr/bin:/bin", "HOME": "/w/home", "TMPDIR": "/tmp", "LD_PRELOAD": "/w/to443.so", "NAKO_BLOOD_BACKGROUND": "1", "NAKO_BLOOD_PORT": "9001", "NAKO_BLOOD_DB": "/w/home/nako.db", "NAKO_BLOOD_TOKEN": "made-up", **more}, cwd="/w/home", stderr=open("/w/log", "w"))
    log = lambda: open("/w/log").read(); hosts = lambda: {x[0].split("/")[0] for x in list(seen)}; sent = lambda place: [x for x in list(seen) if x[0].startswith(place)]
    def call(path, body=None, kind="application/json"):
        try:
            with urllib.request.urlopen(urllib.request.Request("http://127.0.0.1:9001" + path, body if isinstance(body, bytes) else body and json.dumps(body).encode(), {"authorization": "Bearer made-up", "content-type": kind}), timeout=40) as r: return json.loads(r.read())
        except urllib.error.HTTPError as e: return {"http": e.code}
    def until(done, secs=15):
        end = time.time() + secs
        while time.time() < end:
            if done(): return True
            time.sleep(.05)
        return False
    def browse():
        s = call("/api/sessions", b'--zz\r\nContent-Disposition: form-data; name="text"\r\n\r\nuse the browser\r\n--zz--\r\n', "multipart/form-data; boundary=zz")["session"]; until(lambda: not call("/api/sessions/" + s)["running"], 40)
        d = sqlite3.connect("/w/home/nako.db"); r = d.execute("select content from messages where session_id=? and role='tool'", (s,)).fetchone(); d.close(); return r[0] if r else ""
    server = lambda: call("/api/mcp")["servers"][0]
    try:
        for _ in range(200):
            try: call("/api/health"); break
            except OSError: time.sleep(.05)
        works = case in ("on", "sockets elsewhere")
        if works: until(lambda: server()["status"] == "connected")
        else: time.sleep(4)
        page = browse(); far = server(); kept = json.load(open("/w/home/mcp-tokens/far.json"))["access_token"]
        if works:
            check("a login is renewed at its own server, and the MCP server gets only the new one", far["status"] == "connected" and "refresh_token=made-up-refresh" in sent("auth.example/token")[0][2] and len(sent("auth.example/token")) == 1 and {x[1] for x in sent("mcp.example")} == {"Bearer fresh-login"} and kept == "fresh-login", [far, seen])
            check("each Slack call carries its own token", {x[1] for x in sent("slack.com/api/apps.connections.open")} == {"Bearer fake-app"} and {x[1] for x in sent("slack.com/api/") if "apps." not in x[0]} == {"Bearer fake-bot"}, seen)
        if case == "on":
            check("both sockets open at the platforms' own hosts", until(lambda: {"wss-primary.slack.com", "gateway.discord.gg"} <= set(socks) and any(v.get("op") == 2 for _, v in frames)), [list(socks), log()[-600:]])
            time.sleep(.5); f = {"id": "F1", "user": "UOWNER", "size": 11, "name": "a.txt", "mimetype": "text/plain", "url_private_download": "https://files.slack.com/files-pri/TEAM-F1/download/a.txt", "mode": "hosted", "is_external": False}
            socks["wss-primary.slack.com"].tell({"type": "events_api", "envelope_id": "e1", "payload": {"team_id": "TEAM", "event": {"type": "message", "subtype": "file_share", "channel_type": "im", "ts": "101.1", "user": "UOWNER", "channel": "D1", "text": "hello", "files": [f]}}})
            check("a Slack message is acknowledged and answered", until(lambda: any("Answered safely" in x[2] for x in sent("slack.com/api/chat.postMessage"))) and ("wss-primary.slack.com", {"envelope_id": "e1"}) in frames, [seen[-6:], frames, log()[-600:]])
            check("its file is read with the bot's token", [x[1] for x in sent("files.slack.com")] == ["Bearer fake-bot"], sent("files.slack.com"))
            tell = lambda id, **more: socks[max((h for h in socks if h.endswith("discord.gg")), key=lambda h: len(h))].tell({"op": 0, "s": 3, "t": "MESSAGE_CREATE", "d": {"id": id, "channel_id": "102", "content": "hello", "author": {"id": OWNER, "username": "alex"}, "mentions": [], "attachments": [], **more}})
            tell("700", attachments=[{"id": "1", "filename": "b.txt", "content_type": "text/plain", "size": 13, "url": "https://cdn.discordapp.com/attachments/1/2/b.txt"}]); answered = lambda: [x for x in sent("discord.com/api/v10/channels/102/messages") if "Answered safely" in x[2]]
            check("a Discord message is answered with the bot's token", until(answered) and {x[1] for x in sent("discord.com")} == {"Bot fake-discord"}, [seen[-6:], log()[-600:]]); check("its file is read with no token", [x[1] for x in sent("cdn.discordapp.com")] == [None], sent("cdn.discordapp.com"))
        if case == "on":
            call("/api/mcp/servers", {"name": "new", "url": "https://new.example/mcp", "auth": "oauth"}); new = lambda: next(x for x in call("/api/mcp")["servers"] if x["name"] == "new"); until(lambda: new()["status"] == "failed"); f = call("/api/mcp/servers/new/signin", {}); at = urllib.parse.urlsplit(f.get("authorization_url", "")); q = dict(urllib.parse.parse_qsl(at.query)); codes["c1"] = q
            check("a sign-in opens a page at the login's own server", (at.scheme, at.netloc, at.path) == ("https", "auth.example", "/authorize") and q["redirect_uri"] == "http://127.0.0.1:9001/api/mcp/oauth/callback/new", [f, new()])
            page2 = urllib.request.urlopen(f"http://127.0.0.1:9001/api/mcp/oauth/callback/new?code=c1&state={q.get('state')}", timeout=20).read().decode()
            check("the browser's return signs in over https, and only that server gets the login", "Signed in" in page2 and until(lambda: new()["status"] == "connected") and [x[0] for x in list(seen) if x[1] == "Bearer browser-login" and not x[0].startswith("new.example/")] == [] and codes == {}, [page2[:300], new(), seen[-6:]])
        if works:
            socks["gateway.discord.gg"].connection.shutdown(socket.SHUT_RDWR) if how == "" else None
            if how == "elsewhere": until(lambda: "gateway.discord.gg" in socks and any(v.get("op") == 2 for _, v in frames)); time.sleep(.5); socks["gateway.discord.gg"].tell({"op": 7}); want = "gateway.discord.gg"
            else: want = "gateway-us-1.discord.gg"
            check("a dropped Discord session resumes" + (" where Discord said" if how == "" else " at the usual host when told to go elsewhere"), until(lambda: any(h == want and v.get("op") == 6 and v["d"]["session_id"] == "S1" for h, v in frames), 20), [frames, log()[-600:]])
        if case == "on": check("a browser is driven at an https address", "page says 42" in page, [page, sent("cdp.example")])
        if case == "sockets elsewhere":
            check("a socket at any other host is never opened, so no ticket or token goes there", "evil.example" not in hosts() and "over https or through a proxy" in log(), [hosts(), log()[-600:]])
        if case == "redirect":
            check("the redirect's target can be reached and is trusted", subprocess.run(["curl", "-s", "-o", "/dev/null", "https://landed.example/x"], env={"PATH": "/usr/bin:/bin", "LD_PRELOAD": "/w/to443.so"}).returncode == 0 and seen[-1][0] == "landed.example/x", seen[-1:])
            check("every service was asked, and no redirect was followed", {"slack.com", "gateway.discord.gg", "auth.example", "cdp.example"} <= hosts() and len(sent("landed.example")) == 1, [hosts(), sent("landed.example")]); check("nothing connects and the saved login stays", not socks and far["status"] == "failed" and kept == "old-login" and "42" not in page, [far, kept, page])
        if case not in ("on", "sockets elsewhere", "redirect"):
            check("no request, login or token is sent", not seen and not frames, seen); check("nothing connects, and the saved login stays", far["status"] == "failed" and kept == "old-login" and "42" not in page, [far, kept, page])
            if "off" in case or "'" in case or case == "test authority": check("nothing is even dialed", 9443 not in dialed, dialed)
            if more.get("NAKO_BLOOD_HTTPS") != "1": check("the settings page and the browser say it is turned off", "turned off" in (far.get("error") or "") and "turned off" in page, [far, page])
        check("no token is in the log", not any(k in log() for k in ("fake-", "ticket=", "-login", "made-up-refresh", "code=c1")), log()[-900:])
        p.terminate(); code = p.wait(20); check("it stops cleanly", code == 0, [code, log()[-400:]])
    finally:
        if p.poll() is None: p.kill()
    return len(bad)
def main(script=__file__, cases=CASES, names=NAMES):
    path = os.environ["PATH"]; os.environ.clear(); os.environ["PATH"] = path  # Nothing else from the shell reaches what this starts.
    top = tempfile.mkdtemp(prefix="nako-https-links-"); clean = top + "/clean"; os.makedirs(clean + "/mcp-tokens"); sh = lambda *a: subprocess.run(a, cwd=top, check=True, capture_output=True); bad = 0
    for a in ("good", "other"): sh("openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", a + ".key", "-out", a + ".crt", "-days", "2", "-subj", "/CN=made up " + a)
    for n, ca, on in (("ok", "good", names), ("host", "good", ["elsewhere.example"]), ("unknown", "other", names)):
        open(f"{top}/{n}.ext", "w").write("subjectAltName=" + ",".join("DNS:" + x for x in on)); sh("openssl", "req", "-newkey", "rsa:2048", "-nodes", "-keyout", n + ".key", "-out", n + ".csr", "-subj", "/CN=x"); sh("openssl", "x509", "-req", "-in", n + ".csr", "-CA", ca + ".crt", "-CAkey", ca + ".key", "-CAcreateserial", "-out", n + ".crt", "-days", "2", "-extfile", n + ".ext")
    open(top + "/to443.c", "w").write("#define _GNU_SOURCE\n#include <dlfcn.h>\n#include <netinet/in.h>\n#include <arpa/inet.h>\nint connect(int f, const struct sockaddr *a, socklen_t n) { static int (*real)(int, const struct sockaddr *, socklen_t); if (!real) real = dlsym(RTLD_NEXT, \"connect\"); struct sockaddr_in s; if (a->sa_family == AF_INET && (s = *(const struct sockaddr_in *)a).sin_port == htons(443)) { s.sin_port = htons(9443); return real(f, (struct sockaddr *)&s, sizeof s); } return real(f, a, n); }\n"); sh("cc", "-shared", "-fPIC", "-o", "to443.so", "to443.c", "-ldl")
    open(top + "/hosts", "w").write("127.0.0.1 localhost " + " ".join(names) + "\n"); open(top + "/nsswitch", "w").write("hosts: files\n"); shutil.copy(script, top + "/me.py")
    open(clean + "/.env", "w").write("SLACK_BOT_TOKEN=fake-bot\nSLACK_APP_TOKEN=fake-app\nDISCORD_BOT_TOKEN=fake-discord\n")
    for kind, v in (("", {"access_token": "old-login", "refresh_token": "made-up-refresh", "expires_at": 1}), (".client", {"client_id": "c"}), (".meta", {"issuer": "https://auth.example", "token_endpoint": "https://auth.example/token"})): json.dump(v, open(f"{clean}/mcp-tokens/far{kind}.json", "w"))
    try:
        for case, (_, trusted, *_) in cases.items():
            if len(sys.argv) > 2 and case not in sys.argv[2:]: continue
            shutil.rmtree(top + "/home", ignore_errors=True); shutil.copytree(clean, top + "/home")
            r = subprocess.run(["bwrap", "--die-with-parent", "--unshare-all", "--ro-bind", "/usr", "/usr", "--ro-bind", "/etc", "/etc", *(["--ro-bind", top + "/good.crt", ROOTS] if trusted else []), "--ro-bind", top + "/hosts", os.path.realpath("/etc/hosts"), "--ro-bind", top + "/nsswitch", os.path.realpath("/etc/nsswitch.conf"), "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64", "--symlink", "usr/bin", "/bin", "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp", "--bind", top, "/w", "--ro-bind", os.path.abspath(sys.argv[1]), "/app", "--clearenv", "--setenv", "PATH", "/usr/bin:/bin", "/usr/bin/python3", "-I", "/w/me.py", "--inside", case], capture_output=True, text=True, timeout=300)
            print(r.stdout, r.stderr[-1500:], end="", sep="", flush=True); bad += r.returncode != 0
    finally: shutil.rmtree(top, ignore_errors=True)
    print(bad, "wrong"); return bool(bad)
if __name__ == "__main__": sys.exit(bool(inside(sys.argv[2])) if sys.argv[1] == "--inside" else main())
