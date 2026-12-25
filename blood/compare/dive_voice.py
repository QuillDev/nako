"""Checks Nako's live voice on a Dive call over ws and wss, in the sandbox of https_links.py: python3 dive_voice.py <server binary> [case...].
The desktop, Freefall, the model, the voice service at ElevenLabs' own name, its authority and its key are all made up."""
import base64, hashlib, http.server, json, os, signal, socket, sqlite3, ssl, struct, subprocess, sys, threading, time, urllib.error, urllib.request
ON = {"NAKO_BLOOD_HTTPS": "1"}; PROXY = {"NAKO_BLOOD_PROVIDER_PROXY": "http://127.0.0.1:9444"}; NAMES = ["api.elevenlabs.io", "landed.example"]
# Each case: the certificate, whether the machine trusts its authority, the server's settings, and how the voice service behaves.
CASES = {"ws through the proxy": ("ok", True, PROXY, ""), "wss": ("ok", True, ON, ""), "proxy before wss": ("ok", True, {**ON, **PROXY}, ""), "host": ("host", True, ON, ""), "unknown": ("unknown", True, ON, ""),
  "off": ("ok", True, {}, ""), "test authority": ("ok", False, {**ON, "NAKO_BLOOD_TEST_CA": "/w/good.crt"}, ""), "redirect": ("ok", True, ON, "redirect"), "closes": ("ok", True, ON, "closes")}
ID = "11111111-1111-4111-8111-111111111111"; KEY = "made-up-voice-key"; SLUG = "custom-" + "a" * 20
def inside(case):
    crt, _, more, how = CASES[case]; bad = []; upgrades = []; said = []; dialed = []; controls = []
    def check(what, ok, got=""):
        if not ok: bad.append(what)
        print("ok   " if ok else "WRONG", f"[{case}]", what, "" if ok else json.dumps(got, default=str)[:1200], flush=True)
    try: socket.create_connection(("1.1.1.1", 443), 2); check("the sandbox has no network", False); return 1
    except OSError: pass
    def accept(key): return base64.b64encode(hashlib.sha1(key.encode() + b"258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest()).decode()
    class H(http.server.BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"
        def log_message(self, *a): pass
        def do_POST(self):
            self.rfile.read(int(self.headers["content-length"])); self.close_connection = True; self.send_response(200); self.send_header("content-type", "text/event-stream"); self.send_header("connection", "close"); self.end_headers()
            for c in ({"index": 0, "delta": {"content": "Noted."}}, {"index": 0, "delta": {}, "finish_reason": "stop"}): self.wfile.write(f"data: {json.dumps({'choices': [c]})}\n\n".encode())
            self.wfile.write(b"data: [DONE]\n\n")
        def do_GET(self):
            self.close_connection = True; key = self.headers.get("sec-websocket-key")
            if not key: self.send_response(200); self.send_header("content-length", "2"); self.end_headers(); self.wfile.write(b"{}"); return
            upgrades.append((self.server.server_port, self.headers["host"].split(":")[0], self.path))
            if how == "redirect" and self.headers["host"] != "landed.example": self.send_response(307); self.send_header("location", "https://landed.example" + self.path); self.send_header("content-length", "0"); self.end_headers(); return
            self.wfile.write(f"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {accept(key)}\r\n\r\n".encode())
            def tell(v): d = json.dumps(v).encode(); self.wfile.write(bytes([129]) + (bytes([len(d)]) if len(d) < 126 else b"\x7e" + struct.pack(">H", len(d))) + d); self.wfile.flush()
            try:
                while h := self.rfile.read(2):
                    n = h[1] & 127; n = struct.unpack(">H", self.rfile.read(2))[0] if n == 126 else n; mask = self.rfile.read(4); d = bytes(b ^ mask[i % 4] for i, b in enumerate(self.rfile.read(n)))
                    if h[0] & 15 == 8: return
                    if h[0] & 15 != 1: continue
                    said.append(json.loads(d))
                    if "inputs" not in said[-1]: continue
                    if how == "closes": return
                    tell({"audio": base64.b64encode(bytes([1, 1]) * 9600).decode()}); tell({"is_final_audio_for_turn": True})
            except (OSError, ValueError): pass
    class S(http.server.ThreadingHTTPServer):
        daemon_threads = True
        def handle_error(self, *a): pass
        def get_request(self): r = super().get_request(); dialed.append(self.server_port); return r
    for at in (9443, 9444, 9445):
        s = S(("127.0.0.1", at), H)
        if at == 9443: c = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER); c.load_cert_chain(f"/w/{crt}.crt", f"/w/{crt}.key"); s.socket = c.wrap_socket(s.socket, server_side=True, do_handshake_on_connect=False)
        threading.Thread(target=s.serve_forever, daemon=True).start()
    # A hosted desktop: its viewer's socket, its files and the programs around it.
    def seat(c):
        try:
            h = b""
            while b"\r\n\r\n" not in h: h += c.recv(1)
            key = next(l.split(b":", 1)[1].strip() for l in h.split(b"\r\n") if l.lower().startswith(b"sec-websocket-key")).decode(); state = b'{"type":"control-state","state":"active"}'; first = b"/control" in h
            c.sendall(f"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {accept(key)}\r\n\r\n".encode())
            while c.recv(4096):
                if first: c.sendall(bytes([129, len(state)]) + state); first = False
        except OSError: pass
    ws = socket.create_server(("127.0.0.1", 9446)); threading.Thread(target=lambda: [threading.Thread(target=seat, args=(ws.accept()[0],), daemon=True).start() for _ in iter(int, 1)], daemon=True).start()
    def put(p, b, mode=0o600): os.makedirs(os.path.dirname(p), exist_ok=True); open(p, "w").write(b); os.chmod(p, mode)
    user = "/tmp/user"; run = "/tmp/run"; desks = user + "/.local/share/nako-desks"; w = run + "/nako-waydesk-work"; share = user + "/.local/share/nako-waydesk/"; own = user + "/.local/share/nako/skydive/"; socks = []
    for p in (w + "/wayland-1", w + "/hypr/sig1/.socket.sock"): os.makedirs(os.path.dirname(p), exist_ok=True); s = socket.socket(socket.AF_UNIX); s.bind(p); socks.append(s)
    put(w + "/hypr/sig1/hyprland.lock", "123\nwayland-1\n"); os.symlink(w, run + "/w7"); os.symlink(w + "/wayland-1", run + "/nako-waydesk-work-s"); put(run + "/nako-desk-work.wl", "nako-waydesk-work-s\n")
    put(w + "/identity", f"{ID} x 7 9446 9445\n"); put(w + "/privacy", f"{ID} shared {'a' * 32}\n"); put(desks + "/work/env", f"KIND=wayland\nTARGET=nako-private@work.service\nDESK_ID={ID}\nSTREAM_PORT=7\nVIEWER_PORT=9446\nCDP_PORT=9445\n")
    put(share + "capture", '#!/bin/sh\nwhile [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n', 0o755); put(share + "privacy", "#!/bin/sh\nexit 1\n", 0o755); put("/tmp/bin/systemctl", '#!/bin/sh\necho ActiveState=active\necho "ActiveEnterTimestamp=@1700000000"\n', 0o755)
    for u in ("private", "share"): put(user + f"/.config/systemd/user/nako-{u}@.service", "")
    for n in ("grim", "wtype", "codex", "node", "freefall-rtc", "freefall-signal"): put(own + n, "#!/bin/sh\nexit 1\n", 0o755)
    put(own + "hyprctl", "#!/bin/sh\necho '[{\"width\":1600,\"height\":1000,\"focused\":true}]'\n", 0o755)
    put(own + "freefall-text", '#!/usr/bin/python3 -I\nimport subprocess, sys, threading\nif "--mic" in sys.argv:\n    q = subprocess.Popen(["pacat", "--record"], stdout=subprocess.PIPE); threading.Thread(target=lambda: [None for _ in iter(lambda: q.stdout.read(1920), b"")], daemon=True).start()\nprint("[READY] go", flush=True)\nfor l in sys.stdin: pass\n', 0o755)
    config = {"model": {"provider": SLUG, "default": "m"}, "custom_providers": [{"slug": SLUG, "label": "Box", "base_url": "http://127.0.0.1:9444/v1", "models": ["m"], "icon": ""}], "desktops": {"root": desks},
      "modules": {"desktops": {"enabled": True}, "skydive": {"enabled": True, "settings": {"voice_key": "MADE_UP_VOICE", "voice_id": "abc", "voice_delivery": "calm"}}}}
    d = sqlite3.connect("/w/home/nako.db"); d.execute("create table if not exists kv(key text primary key, value text not null)"); d.execute("insert into kv values('config:default', ?)", (json.dumps(config),)); d.commit(); d.close()
    p = subprocess.Popen(["/app"], env={"PATH": "/tmp/bin:/usr/bin:/bin", "HOME": user, "TMPDIR": "/tmp", "XDG_RUNTIME_DIR": run, "LD_PRELOAD": "/w/to443.so", "NAKO_BLOOD_PORT": "9001", "NAKO_BLOOD_DB": "/w/home/nako.db", "NAKO_BLOOD_TOKEN": "made-up", **more}, cwd="/w/home", stderr=open("/w/log", "w"))
    def call(path, body=None):
        try:
            with urllib.request.urlopen(urllib.request.Request("http://127.0.0.1:9001" + path, body and json.dumps(body).encode(), {"authorization": "Bearer made-up", "content-type": "application/json"}), timeout=20) as r: return json.loads(r.read())
        except urllib.error.HTTPError as e: return {"http": e.code, "body": e.read().decode()}
    try:
        for _ in range(200):
            try: call("/api/health"); break
            except OSError: time.sleep(.05)
        r = call("/api/secrets/MADE_UP_VOICE/create", {"value": KEY}); view = call("/api/desktops/work/view", {"action": "open", "instance": ID}); check("the made-up desktop opens", "ticket" in view, [r, view]); rev = [0]; heard = []
        def tell(**dive): r = call("/api/desktops/work/view", {"action": "input", "ticket": view.get("ticket"), "events": [], "revision": rev[0], "skydive": dive}); rev[0] = r.get("revision", rev[0]); return r.get("skydive") or r
        def poll(**m): r = tell(kind="audio", pcm="", **m); heard.append(base64.b64decode(r.get("audio") or "")); return r
        def until(done, secs=15):
            end = time.time() + secs
            while time.time() < end:
                if done(): return True
                time.sleep(.05)
            return False
        r = tell(kind="call"); check("a spoken call starts", r.get("active"), [r, open("/w/log").read()[-600:]]); until(lambda: "audio" in poll()); poll(text="what is new?")
        sound = lambda: b"".join(heard); until(lambda: poll() and len(sound()) >= 9600, 20); lines = [m for m in said if "inputs" in m]
        if case in ("ws through the proxy", "proxy before wss", "wss"):
            want = (9443, "api.elevenlabs.io", "/v1/") if case == "wss" else (9444, "127.0.0.1", "/elevenlabs/v1/")
            check("it connects only where it should", upgrades and all(u[:2] == want[:2] and u[2].startswith(want[2] + "text-to-dialogue/stream-input?") for u in upgrades) and (case == "wss" or 9443 not in dialed), [upgrades, dialed])
            check("the key goes in the first message, and never in the address", said and said[0].get("xi_api_key") == KEY and KEY not in json.dumps(upgrades), [said[:1], upgrades])
            check("her words are sent, and only the voice's sound comes back", lines and "Noted." in lines[0]["inputs"][0]["text"] and set(sound()) == {1}, [lines, len(sound()), list(set(sound()))[:9]])
        else:
            check("the built-in voice says it instead", len(sound()) >= 9600 and len(set(sound())) > 9, [len(sound()), upgrades, open("/w/log").read()[-600:]])
            if how == "closes": check("a connection that closes got the line once", len(lines) == 1, lines)
            else: check("no key or words are sent", not said, said)
            if how == "redirect": check("a redirect isn't followed", upgrades and all(u[1] == "api.elevenlabs.io" for u in upgrades), upgrades)
            if case in ("host", "unknown"): check("the certificate is refused before any request", 9443 in dialed and not upgrades, [dialed, upgrades])
            if case in ("off", "test authority"): check("nothing is even dialed", 9443 not in dialed, dialed)
        check("the key isn't in the log", KEY not in open("/w/log").read()); tell(kind="stop"); p.send_signal(signal.SIGTERM); code = p.wait(20); check("it stops cleanly", code == 0, [code, open("/w/log").read()[-400:]])
    finally:
        if p.poll() is None: p.kill()
    return len(bad)
if __name__ == "__main__":
    if sys.argv[1] == "--inside": sys.exit(bool(inside(sys.argv[2])))
    import https_links; sys.exit(https_links.main(__file__, CASES, NAMES))
