"""Checks search and the errors page on made-up chats, and that slow ones hold nothing else up: python3 long_reads.py <server binary>."""
import os, sys; sys.path.insert(0, os.path.dirname(os.path.abspath(__file__))); import offline
import collections, json, os, shutil, socket, sqlite3, subprocess, sys, tempfile, threading, time, urllib.error, urllib.request
top = tempfile.mkdtemp(prefix="nako-long-"); home = top + "/home"; os.makedirs(home); os.makedirs(top + "/w"); bad = 0
with socket.socket() as s: s.bind(("127.0.0.1", 0)); port = s.getsockname()[1]
env = {"PATH": "/usr/bin:/bin", "HOME": top, "NAKO_BLOOD_PORT": str(port), "NAKO_BLOOD_DB": home + "/nako.db", "NAKO_BLOOD_TOKEN": "made-up", "NAKO_BLOOD_MODEL_URL": "http://127.0.0.1:1/v1", "NAKO_BLOOD_MODEL": "fake"}
def check(what, ok, got=""):
    global bad
    if not ok: bad += 1
    print("ok   " if ok else "WRONG", what, "" if ok else json.dumps(got, default=str)[:900])
def call(path, token="made-up"):
    r = urllib.request.Request(f"http://127.0.0.1:{port}/api{path}", None, {"authorization": "Bearer " + token})
    try:
        with urllib.request.urlopen(r, timeout=30) as a: return a.status, json.loads(a.read())
    except urllib.error.HTTPError as e: return e.code, e.read().decode()
def start():
    p = subprocess.Popen([os.path.abspath(sys.argv[1])], env=env, cwd=top + "/w", stderr=open(top + "/log", "a"))
    for _ in range(400):
        try:
            if call("/me")[0] == 200: return p
        except OSError: time.sleep(.05)
    p.kill(); sys.exit(open(top + "/log").read()[-600:])
srv = start()
try:
    srv.terminate(); srv.wait(20); d = sqlite3.connect(home + "/nako.db"); d.execute("pragma synchronous=off"); pad = "made up words about posters " * 20
    for c in range(800):
        user = "member" if c == 1 else "owner"; account = "ann" if c == 1 else "default"
        d.execute("insert into sessions(id, source, user_id, chat_id, title, started_at, last_activity_at, account_id, profile_name) values(?, 'portal', ?, ?, ?, ?, ?, ?, 'default')", (f"s{c}", user, f"c{c}", f"Chat {c}", c, c, account))
        d.executemany("insert into messages(session_id, role, content, timestamp) values(?, ?, ?, ?)", [(f"s{c}", "assistant" if i % 2 else "user", f"{pad} {'needle' if c < 4 and i < 3 else ''}", c + i / 1000) for i in range(100)])
    d.execute("insert into messages(session_id, role, content, finish_reason, timestamp) values('s2', 'assistant', 'made-up failure', 'error', 9000)"); d.commit(); d.close(); srv = start()
    st, hits = call("/search?q=needle"); check("search lists the owner's chats once each, newest first", st == 200 and [h["id"] for h in hits] == ["s3", "s2", "s0"], [st, hits])
    st, page = call("/errors"); check("the errors page lists a failed turn", st == 200 and [e["detail"] for e in page["errors"]] == ["made-up failure"], [st, page])
    refused = [call("/search?q=needle", "wrong")[0], call("/errors", "wrong")[0], call("/errors?before=x")[0]]; check("someone signed out, or a bad cursor, is refused", refused == [401, 401, 400], refused)
    d = sqlite3.connect(home + "/nako.db"); d.execute("insert into messages(session_id, role, content, timestamp) values('s5', 'user', 'freshly saved', 9001)"); d.commit(); d.close()
    st, hits = call("/search?q=freshly"); check("a message saved a moment ago is found", st == 200 and [h["id"] for h in hits] == ["s5"], [st, hits])
    # The app sends a search for every letter from the second on, without waiting for the last. These all match every message.
    word = "abcdefghij"; d = sqlite3.connect(home + "/nako.db"); d.execute("pragma synchronous=off")
    d.executemany("insert into messages(session_id, role, content, timestamp) values(?, 'user', ?, ?)", [(f"s{c}", " ".join(word[:n] for n in range(2, 11)) + " " + pad, c + i * 1000) for c in range(800) for i in range(300)]); d.commit(); d.close()
    want = {n: call(f"/search?q={word[:n]}") for n in range(2, 11)}; newest = [f"s{c}" for c in range(799, 779, -1)]; got = {}; waits = []; typing = []
    def ask(run, n): got[run, n] = call(f"/search?q={word[:n]}")
    for run in range(3):
        for n in range(2, 11): typing.append(threading.Thread(target=ask, args=(run, n))); typing[-1].start(); t = time.time(); call("/me"); waits.append(time.time() - t); time.sleep(.03)
    while any(t.is_alive() for t in typing): t = time.time(); call("/me"); waits.append(time.time() - t); time.sleep(.01)
    wrong = [(k, v[0]) for k, v in got.items() if v != want[k[1]] or v[0] != 200 or [h["id"] for h in v[1]] != newest]
    check("typing a 10 letter word fast three times answers every search, with the right chats", len(got) == 27 and not wrong, [len(got), wrong]); check("a tiny request beside it stays fast", max(waits) < .2, max(waits))
    seen = collections.Counter(); stop = []
    def flood():
        while not stop: st = call("/search?q=posters")[0]; seen[st] += 1; time.sleep(.02 if st != 200 else 0)
    ts = [threading.Thread(target=flood) for _ in range(40)]; [t.start() for t in ts]; time.sleep(1); others = collections.Counter(); worst = 0
    for _ in range(30):
        for path in ("/me", "/docs", "/providers"): t = time.time(); others[call(path)[0]] += 1; worst = max(worst, time.time() - t)
    stop.append(1); [t.join() for t in ts]
    check("40 people searching at once leave other pages working", set(others) == {200} and worst < 1 and set(seen) == {200}, [others, worst, seen])
    check("search works again afterwards", call("/search?q=needle")[0] == 200 and call("/errors")[0] == 200)
finally: srv.kill(); srv.wait(); shutil.rmtree(top, ignore_errors=True)
print(bad, "wrong"); sys.exit(bool(bad))
