"""Checks the ERP application's login and tools over https at the ERP's own name, in the sandbox of https_links.py: python3 erp_https.py <server binary> [case...].
The ERP, the model, the authority and every login are made up."""
import base64, http.server, json, os, signal, socket, sqlite3, ssl, subprocess, sys, threading, time, urllib.error, urllib.request
ON = {"NAKO_BLOOD_HTTPS": "1"}; CA = {"NAKO_BLOOD_TEST_CA": "/w/good.crt"}; ERP = "erp-api.example.test"; NAMES = [ERP, "landed.example"]; SLUG = "custom-" + "a" * 20
# Each case: the certificate, whether the machine trusts its authority, the server's settings, and where a redirect is answered.
CASES = {"on": ("ok", True, ON, ""), "login redirect": ("ok", True, ON, "/auth/token/application"), "tool redirect": ("ok", True, ON, "/erp-gpt/mcp"),
  "host": ("host", True, ON, ""), "unknown": ("unknown", True, ON, ""), "off": ("ok", True, {}, ""), "test authority": ("ok", False, {**ON, **CA}, "")}
def inside(case):
    crt, _, more, moved = CASES[case]; bad = []; seen = []; dialed = []; token = "h." + base64.urlsafe_b64encode(json.dumps({"exp": time.time() + 3600}).encode()).decode().rstrip("=") + ".made-up-app"
    def check(what, ok, got=""):
        if not ok: bad.append(what)
        print("ok   " if ok else "WRONG", f"[{case}]", what, "" if ok else json.dumps(got, default=str)[:1500], flush=True)
    try: socket.create_connection(("1.1.1.1", 443), 2); check("the sandbox has no network", False); return 1
    except OSError: pass
    class H(http.server.BaseHTTPRequestHandler):
        def log_message(self, *a): pass
        def give(self, v, code=200, **head):
            raw = v if isinstance(v, bytes) else json.dumps(v).encode(); self.send_response(code); self.send_header("content-type", "application/json"); self.send_header("content-length", str(len(raw)))
            for k, x in head.items(): self.send_header(k, x)
            self.end_headers(); self.wfile.write(raw)
        def go(self):
            raw = self.rfile.read(int(self.headers.get("content-length") or 0)); host = self.headers["host"].split(":")[0]; p = self.path; b = json.loads(raw) if raw else {}
            if p == "/model/chat/completions": return self.model(b)
            seen.append((host, p, self.headers.get("authorization"), raw.decode()))
            if moved and moved in p and host != "landed.example": return self.give({}, 307, location="https://landed.example" + p)
            if p == "/auth/token/application": return self.give({"data": {"token": token, "sessionTtlSeconds": 1800}})
            if self.headers.get("authorization") != "Bearer " + token: return self.give({}, 401)
            if "id" not in b: return self.give(b"", 202)
            self.give({"jsonrpc": "2.0", "id": b["id"], "result": {"initialize": {"protocolVersion": "2025-06-18", "capabilities": {}, "serverInfo": {"name": "erp", "version": "1"}}, "tools/list": {"tools": [{"name": "lookup", "description": "x", "inputSchema": {"type": "object"}}]}, "tools/call": {"content": [{"type": "text", "text": "found it"}]}}[b["method"]]})
        do_GET = do_POST = go
        def model(self, b):
            last = b["messages"][-1]
            d, why = ({"content": "Done."}, "stop") if last["role"] != "user" else ({"tool_calls": [{"index": 0, "id": "a", "type": "function", "function": {"name": "mcp__erp__lookup", "arguments": "{}"}}]}, "tool_calls")
            self.give(f"data: {json.dumps({'choices': [{'index': 0, 'delta': d, 'finish_reason': why}]})}\n\ndata: [DONE]\n\n".encode())
    class S(http.server.ThreadingHTTPServer):
        daemon_threads = True
        def handle_error(self, *a): pass
        def get_request(self): r = super().get_request(); dialed.append(self.server_port); return r
    for port in (9443, 9444):
        s = S(("127.0.0.1", port), H)
        if port == 9443: c = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER); c.load_cert_chain(f"/w/{crt}.crt", f"/w/{crt}.key"); s.socket = c.wrap_socket(s.socket, server_side=True, do_handshake_on_connect=False)
        threading.Thread(target=s.serve_forever, daemon=True).start()
    os.remove("/w/home/.env")
    config = {"model": {"provider": SLUG, "default": "m"}, "custom_providers": [{"slug": SLUG, "label": "Box", "base_url": "http://127.0.0.1:9444/model", "models": ["m"], "icon": ""}], "modules": {}}
    def db(q, *a): d = sqlite3.connect("/w/home/nako.db", timeout=10); r = d.execute(q, a).fetchall(); d.commit(); d.close(); return r
    db("create table if not exists kv(key text primary key, value text not null)"); db("insert into kv values('config:default', ?)", json.dumps(config))
    p = subprocess.Popen(["/app"], env={"PATH": "/usr/bin:/bin", "HOME": "/w/home", "TMPDIR": "/tmp", "LD_PRELOAD": "/w/to443.so", "NAKO_BLOOD_BACKGROUND": "1", "NAKO_BLOOD_PORT": "9001", "NAKO_BLOOD_DB": "/w/home/nako.db", "NAKO_BLOOD_TOKEN": "made-up", **more}, cwd="/w/home", stderr=open("/w/log", "w"))
    def call(path, body=None, kind="application/json"):
        try:
            with urllib.request.urlopen(urllib.request.Request("http://127.0.0.1:9001/api" + path, body if isinstance(body, bytes) else body and json.dumps(body).encode(), {"authorization": "Bearer made-up", "content-type": kind}), timeout=40) as r: return json.loads(r.read())
        except urllib.error.HTTPError as e: return {"http": e.code, "said": e.read().decode()[:300]}
    def turn(text):
        s = call("/sessions", f'--zz\r\nContent-Disposition: form-data; name="text"\r\n\r\n{text}\r\n--zz--\r\n'.encode(), "multipart/form-data; boundary=zz")["session"]; end = time.time() + 60
        while call("/sessions/" + s)["running"] and time.time() < end: time.sleep(.05)
        return " ".join(r[0] for r in db("select content from messages where session_id=? and role='tool'", s))
    log = lambda: open("/w/log").read(); to = lambda host: [x for x in seen if x[0] == host]
    try:
        for _ in range(200):
            try: call("/health"); break
            except OSError: time.sleep(.05)
        made = [call(f"/secrets/{k}/create", {"value": v}) for k, v in (("ERP_ID", "made-up-id"), ("ERP_SECRET", "made-up-secret"))]
        made += [call("/modules/erp", {"enabled": True, "settings": {"api_url": "https://" + ERP, "session_cookie": "erp-session", "client_id": "ERP_ID", "client_secret": "ERP_SECRET", "sync_enabled": False}})]
        check("the module is set up", all("http" not in m for m in made), made); end = time.time() + (15 if case == "on" else 5)
        while time.time() < end and not any("tools/list" in x[3] for x in seen): time.sleep(.1)
        time.sleep(.5); looked = turn("look it up"); logins = [x for x in to(ERP) if x[1] == "/auth/token/application"]
        if case == "on":
            check("the ERP signs the application in and its tool answers", "found it" in looked and len(logins) == 1 and logins[0][2] is None and json.loads(logins[0][3]) == {"clientId": "made-up-id", "clientSecret": "made-up-secret"} and {x[2] for x in to(ERP) if x not in logins} == {"Bearer " + token}, [looked, seen])
        if moved:
            check("the redirect isn't followed, though its target can be reached", any(moved in x[1] for x in seen) and not to("landed.example") and subprocess.run(["curl", "-s", "-o", "/dev/null", "https://landed.example/x"], env={"PATH": "/usr/bin:/bin", "LD_PRELOAD": "/w/to443.so"}).returncode == 0 and len(to("landed.example")) == 1, seen); check("and the ERP's tool gives no answer", "found it" not in looked, looked)
        elif case != "on":
            check("no request or login is sent", not seen, seen); check("the tool doesn't work", "found it" not in looked, looked)
            if case not in ("host", "unknown"): check("nothing is even dialed", 9443 not in dialed, dialed)
        words = log() + json.dumps(db("select content from messages")); check("no login is in the log or a chat", not any(k in words for k in ("made-up-app", "made-up-secret")), words[-900:])
        p.send_signal(signal.SIGTERM); code = p.wait(30); check("it stops cleanly", code == 0, [code, log()[-400:]])
    finally:
        if p.poll() is None: p.kill()
    return len(bad)
if __name__ == "__main__":
    if sys.argv[1] == "--inside": sys.exit(bool(inside(sys.argv[2])))
    import https_links; sys.exit(https_links.main(__file__, CASES, NAMES))
