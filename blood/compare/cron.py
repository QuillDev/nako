"""Runs scheduled jobs in the built server, in a made-up home with a scripted model: python3 cron.py <server binary>. Takes about two minutes, because the clock ticks every 30 seconds."""
import os, sys; sys.path.insert(0, os.path.dirname(os.path.abspath(__file__))); import offline
import datetime, http.server, json, os, signal, socket, sqlite3, subprocess, sys, tempfile, threading, time, urllib.request
here = os.path.dirname(os.path.abspath(__file__)); top = tempfile.mkdtemp(prefix="nako-cron-"); home = top + "/home"; bad = 0; seen = []
for d in ("cron", "scripts"): os.makedirs(f"{home}/{d}")
path = home + "/cron/jobs.json"
def stamp(secs): return datetime.datetime.fromtimestamp(time.time() + secs, datetime.timezone.utc).isoformat()
class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["content-length"])))
        if "You name chats" in json.dumps(body): self.send_response(400); self.send_header("content-length", "0"); self.end_headers(); return
        seen.append(body); ms = body["messages"]
        at = max(i for i, m in enumerate(ms) if m["role"] == "user"); said = json.dumps(ms[at]["content"]); told = any(m["role"] == "tool" for m in ms[at:]); why = "stop"
        delta = {"content": "Report ready" if "write the report" in said else "Told you"}
        if "run job" in said and not told:
            why = "tool_calls"; args = {"calls": [{"name": "cronjob_manage", "arguments": {"action": "run", "job_id": said.split("run job ")[1].split()[0].strip('"\\')}}]}
            delta = {"tool_calls": [{"index": 0, "id": "a", "type": "function", "function": {"name": "tool_call", "arguments": json.dumps(args)}}]}
        self.send_response(200); self.send_header("content-type", "text/event-stream"); self.send_header("connection", "close"); self.end_headers(); self.close_connection = True
        for c in ({"index": 0, "delta": delta}, {"index": 0, "delta": {}, "finish_reason": why}): self.wfile.write(f"data: {json.dumps({'choices': [c]})}\n\n".encode())
        self.wfile.write(b"data: [DONE]\n\n")
model = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H); model.daemon_threads = True; threading.Thread(target=model.serve_forever, daemon=True).start()
with socket.socket() as s: s.bind(("127.0.0.1", 0)); port = s.getsockname()[1]
env = {"NAKO_DRAIN_TIMEOUT_S": "0", "NAKO_BLOOD_BACKGROUND": "1", "PATH": os.environ["PATH"], "HOME": top, "TZ": "UTC", "NAKO_BLOOD_PORT": str(port), "NAKO_BLOOD_DB": home + "/nako.db", "NAKO_BLOOD_TOKEN": "made-up", "NAKO_BLOOD_MODEL_URL": f"http://127.0.0.1:{model.server_port}/v1", "NAKO_BLOOD_MODEL": "fake"}
def check(what, ok, got=""):
    global bad
    if not ok: bad += 1
    print("ok   " if ok else "WRONG", what, "" if ok else json.dumps(got, default=str)[:1800], flush=True)
def until(what, f, secs=15):
    end = time.time() + secs
    while time.time() < end:
        if v := f(): return v
        time.sleep(0.05)
    check("waited for " + what, False, log()[-900:])
def log(): return open(top + "/log").read()
def write(*jobs): open(path, "w").write(json.dumps({"jobs": jobs, "kept": 1}))
def read(): return open(path).read()
def job(id): return next(j for j in json.loads(read())["jobs"] if j["id"] == id)
def ran(id): return os.path.exists(f"{top}/{id}") and open(f"{top}/{id}").read().count("x")
def script(id, more=""): open(f"{home}/scripts/{id}.sh", "w").write(f"echo x >> {top}/{id}\n{more}\necho '{id} says hi'\n"); return {"id": id, "name": id, "script": f"{id}.sh", "no_agent": True, "deliver": "portal", "schedule": {"kind": "interval", "minutes": 600}}
def db(q):
    d = sqlite3.connect(home + "/nako.db", timeout=10); r = d.execute(q).fetchall(); d.close(); return r
def inbox(): return [r[0] for r in db("select m.content from messages m join sessions s on s.id = m.session_id where s.chat_id = 'inbox' order by m.id")]
def answers(): return [json.dumps(m["content"]) for b in seen for m in b["messages"] if m["role"] == "tool"]
def up():
    try: urllib.request.urlopen(urllib.request.Request(f"http://127.0.0.1:{port}/api/me", headers={"authorization": "Bearer made-up"}), timeout=5); return True
    except OSError: return False
def start(**more):
    p = subprocess.Popen([sys.argv[1]], env={**env, **more}, cwd=top, stderr=open(top + "/log", "w")); until("the server", up); time.sleep(1); return p
def stop(p): p.send_signal(signal.SIGTERM); return p.wait(20)
def chat(text):
    b = f'--x\r\nContent-Disposition: form-data; name="text"\r\n\r\n{text}\r\n--x--\r\n'.encode()
    urllib.request.urlopen(urllib.request.Request(f"http://127.0.0.1:{port}/api/sessions", b, {"authorization": "Bearer made-up", "content-type": "multipart/form-data; boundary=x"}), timeout=10).read()
# The TypeScript's own lock, as its gateway takes it.
open(top + "/hold.ts", "w").write(f'import {{ lockSupervisor }} from {json.dumps(os.path.abspath(here + "/../../portal/server/gateway/control.ts"))};\ntry {{ const free = lockSupervisor(process.argv[2]!); console.log("held"); await Bun.stdin.text(); free(); }} catch {{ console.log("refused"); }}\n')
def hold(): return subprocess.Popen(["bun", top + "/hold.ts", home], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
srv = None; finished = False
try:
    write({**script("old"), "next_run_at": stamp(-9000)}); before = read()
    srv = start(); chat("run job old please"); until("the refusal", lambda: any("Nothing ran" in a for a in answers()))
    time.sleep(1); check("off by default: nothing fires, the file is untouched and run is refused", read() == before and not ran("old"), [answers(), log()]); stop(srv)

    other = hold(); other.stdout.readline(); srv = subprocess.Popen([sys.argv[1]], env={**env, "NAKO_BLOOD_CRON": "1"}, cwd=top, stderr=open(top + "/log", "w"))
    check("it refuses to start while a TypeScript Nako holds the lock", srv.wait(15) == 1 and read() == before and not ran("old") and "another Nako" in log(), log()); other.communicate()

    slow = script("slow", "sleep 60; echo late >> " + top + "/late")
    write({**script("old"), "next_run_at": stamp(-9000)}, {**script("gone"), "schedule": {"kind": "once", "run_at": stamp(-9000)}}, {**script("soon"), "next_run_at": stamp(10)}, slow | {"next_run_at": stamp(90000)},
      {"id": "agent", "name": "agent", "prompt": "write the report", "deliver": "portal", "schedule": {"kind": "interval", "minutes": 600}, "next_run_at": stamp(10), "mine": {"a": 1}})
    srv = start(NAKO_BLOOD_CRON="1"); time.sleep(2)
    check("the first time it is on, nothing overdue fires", not ran("old") and not ran("gone") and job("gone")["state"] == "paused" and job("old")["next_run_at"] > stamp(0), [read(), log()])
    late = hold(); check("a TypeScript Nako can't start meanwhile", late.communicate()[0].strip() == "refused")
    until("the due jobs", lambda: job("soon").get("last_run_at") and job("agent").get("last_run_at"), 45); time.sleep(1)
    check("due script and agent jobs each run once and reach the inbox", ran("soon") == 1 and inbox() == ["soon says hi", "Report ready"] and job("agent")["last_status"] == "ok" and job("agent")["mine"] == {"a": 1}, [inbox(), read(), log()])
    check("an agent job has its own chat", db("select source, title from sessions where source = 'cron'") == [("cron", "agent")], db("select source, title from sessions"))
    chat("run job old please"); until("the run", lambda: any("old says hi" in a for a in answers())); check("run works now, and tells the chat its output", ran("old") == 1 and inbox()[-1] == "old says hi", answers())
    chat("run job slow please"); until("the slow job", lambda: ran("slow")); t = time.time(); code = stop(srv)
    check("stopping with no time to wait ends a running script at once and records it", code == 0 and time.time() - t < 10 and job("slow")["last_status"] == "error" and not subprocess.run(["pgrep", "-f", top + "/late"], capture_output=True).stdout, [code, time.time() - t, read(), log()])

    write({**script("missed"), "next_run_at": stamp(-9000)}); srv = start(NAKO_BLOOD_CRON="1"); until("the missed job", lambda: job("missed").get("last_run_at")); time.sleep(1)
    check("a job missed while it was stopped runs once at the next start", ran("missed") == 1 and job("missed")["next_run_at"] > stamp(0), read())
    stop(srv); write({**script("brief", f"sleep 4; echo done >> {top}/brief-done"), "next_run_at": stamp(90000)}, {**script("due"), "next_run_at": stamp(90000)}); srv = start(NAKO_BLOOD_CRON="1", NAKO_DRAIN_TIMEOUT_S="20")
    chat("run job brief please"); until("the brief job", lambda: ran("brief")); t = time.time(); code = stop(srv); took = time.time() - t
    check("a stop with time to wait lets a running job finish, and records and delivers it", code == 0 and 2 < took < 15 and os.path.exists(top + "/brief-done") and ran("brief") == 1 and job("brief")["last_status"] == "ok" and inbox().count("brief says hi") == 1 and not ran("due"), [code, took, read(), inbox(), log()])
    write({**script("first", "sleep 4"), "next_run_at": stamp(-5)}, {**script("second"), "next_run_at": stamp(-5)}); srv = start(NAKO_BLOOD_CRON="1", NAKO_DRAIN_TIMEOUT_S="20"); until("the first of two due jobs", lambda: ran("first")); code = stop(srv); early = ran("second"), dict(job("second")); srv = start(NAKO_BLOOD_CRON="1"); until("the second due job", lambda: job("second").get("last_run_at")); time.sleep(1); stop(srv)
    check("a job whose turn comes while the server stops waits, unfailed, and the next start runs it once", code == 0 and not early[0] and "last_status" not in early[1] and ran("first") == ran("second") == 1 and job("first")["last_status"] == job("second")["last_status"] == "ok", [code, early, read(), log()])
    srv = start(NAKO_BLOOD_CRON="1"); srv.kill(); srv.wait(); free = hold(); check("a killed server leaves no lock behind", free.stdout.readline().strip() == "held"); free.communicate()
    finished = True
finally:
    if srv and srv.poll() is None: srv.kill()
    if not finished: bad += 1; print("WRONG it stopped before the end:", repr(sys.exc_info()[1])[:600])
    print(bad, "wrong"); sys.exit(1 if bad else 0)
