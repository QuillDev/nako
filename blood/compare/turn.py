"""Runs whole turns with both loops against one scripted model: python3 turn.py <compare binary>."""
import os, sys; sys.path.insert(0, os.path.dirname(os.path.abspath(__file__))); import offline
import http.server, json, os, shutil, subprocess, sys, tempfile, threading, time
here = os.path.dirname(os.path.abspath(__file__))
def call(i, id, name, args): return {"tool_calls": [{"index": i, "id": id, "type": "function", "function": {"name": name, "arguments": json.dumps(args)}}]}
use = {"prompt_tokens": 100, "completion_tokens": 10}
# One list of deltas per model call; a number is a pause in seconds.
SCRIPTS = {
 "tools": (0, [[{"content": "Looking."}, call(0, "a", "terminal", {"command": "sleep 1; echo one"}), call(1, "b", "terminal", {"command": "sleep 1; echo two"}), call(2, "c", "read_file", {"path": "f.txt"})],
   [call(0, "d", "patch", {"path": "f.txt", "old_string": "x", "new_string": "y"}), call(1, "e", "nope", {})], [{"content": "Done "}, {"content": "here"}]]),
 "stop reply": (600, [[{"content": "Half"}, 5, {"content": " more"}]]),
 "stop tool": (800, [[call(0, "a", "terminal", {"command": "sleep 20; echo late"})]]),
 "same error": (0, [[call(0, "a", "read_file", {"path": "missing"})]] * 5),
 "empty": (0, [[]]),
 "handoff asked": (0, [[{"content": "NOTE"}]], "now"),
 "handoff tool": (0, [[{"content": "Moving."}, call(0, "a", "thread_handoff", {"goal": "tests"})], [{"content": "NOTE"}]], "on"),
 "handoff empty note": (0, [[], [{"content": "Stayed"}]], "now"),
 "handoff old prompt": (0, [[{"content": "NOTE"}]], "upgrade"),
 "handoff old prompt, no note": (0, [[]], "upgrade"),
 "handoff not needed": (0, [[{"content": "Hi"}]], "on"),
 "two routes down": (0, [[{"content": "hello from backup"}]], "-", "down,limited,up"),
 "refused": (0, [], "-", "bad,up"),
}
# A Slack thread the owner and a teammate share, as the TypeScript saves it: the owner spoke first, so their file is in it.
def layer(key, text): return {"role": "user", "content": f"<verified_turn_context>\n{text}\n</verified_turn_context>", "type": "agent", "id": f"turn_context:{key}", "kind": "turn_context"}
def said(who, text): return {"role": "user", "content": text, "type": "user", "id": who} if who else {"role": "assistant", "content": text, "type": "agent", "id": None}
PLACE, FILE = "Rules for this Slack chat.", "From the owner. OWNER-FILE"
thread = [layer("place", PLACE), layer("person:UOWNER", "this is the owner"), layer("owner", FILE), said("UOWNER", "start the report")]
for n in range(6): thread += [said(None, f"answer {n} " + "lorem ipsum " * 150), said("UMATE" if n % 2 else "UOWNER", f"question {n} " + "dolor sit " * 150)]
rooms = tempfile.mkdtemp(prefix="nako-turn-chat-")
def room(name, who, window, prompts=None):
    layers = [{"key": "place", "text": PLACE}, {"key": f"person:{who}", "text": f"rules for {who}"}] + ([{"key": "owner", "text": FILE + " changed"}] if who == "UOWNER" else [])
    path = f"{rooms}/{name}.json"; json.dump({"rows": thread + [said(who, "and now?")], "layers": layers, "coworker": who != "UOWNER", "owner": "UOWNER", "window": window, "prompts": prompts or {}}, open(path, "w")); return path
for who in ("UMATE", "UOWNER"):
    SCRIPTS[f"shared {who} plain"] = (0, [[{"content": "Hi"}]], "-", "up", room(f"plain-{who}", who, 1_000_000))
    SCRIPTS[f"shared {who} summary"] = (0, [[{"content": "SUMMARY"}], [{"content": "Hi"}]], "-", "up", room(f"summary-{who}", who, 6000))
    SCRIPTS[f"shared {who} handoff"] = (0, [[{"content": "NOTE"}]], "now", "up", room(f"handoff-{who}", who, 1_000_000))
    SCRIPTS[f"shared {who} old prompt"] = (0, [[{"content": "NOTE"}]], "upgrade", "up", room(f"upgrade-{who}", who, 1_000_000))
# The owner's own wording for the note, the summary and why a full chat moves.
OWN = {"handoff": {"note": "OWN-NOTE because {reason}", "upgrade": "OWN-UPGRADE", "reason_full": "OWN-FULL"}, "agent": {"summarize": "OWN-SUMMARY"}}
SCRIPTS["own wording summary"] = (0, [[{"content": "SUMMARY"}], [{"content": "Hi"}]], "-", "up", room("own-summary", "UMATE", 6000, OWN))
SCRIPTS["own wording full"] = (0, [[{"content": "NOTE"}]], "on", "up", room("own-full", "UMATE", 6000, OWN))
SCRIPTS["own wording handoff"] = (0, [[{"content": "NOTE"}]], "now", "up", room("own-handoff", "UOWNER", 1_000_000, OWN))
SCRIPTS["own wording old prompt"] = (0, [[{"content": "NOTE"}]], "upgrade", "up", room("own-upgrade", "UMATE", 1_000_000, OWN))
class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["content-length"])))
        if "/down/" in self.path: self.send_response(503); self.send_header("content-length", "4"); self.end_headers(); self.wfile.write(b"down"); return
        for name, code, said in (("limited", 429, b"slow down"), ("bad", 400, b"unknown field")):
            if f"/{name}/" in self.path: self.send_response(code); self.send_header("retry-after", "30"); self.send_header("content-length", str(len(said))); self.end_headers(); self.wfile.write(said); return
        seen.append(body); deltas = script[len(seen) - 1]
        self.send_response(200); self.send_header("content-type", "text/event-stream"); self.send_header("connection", "close"); self.end_headers()
        try:
            for d in deltas:
                if isinstance(d, (int, float)): time.sleep(d); continue
                self.wfile.write(f"data: {json.dumps({'choices': [{'index': 0, 'delta': d}]})}\n\n".encode()); self.wfile.flush()
            why = "tool_calls" if any(isinstance(d, dict) and "tool_calls" in d for d in deltas) else "stop"
            self.wfile.write(f"data: {json.dumps({'choices': [{'index': 0, 'delta': {}, 'finish_reason': why}], 'usage': use})}\n\ndata: [DONE]\n\n".encode())
        except (BrokenPipeError, ConnectionResetError): pass
        self.close_connection = True
server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H); url = f"http://127.0.0.1:{server.server_port}"
threading.Thread(target=server.serve_forever, daemon=True).start()
top = tempfile.mkdtemp(prefix="nako-turn-"); bad = 0
def run(argv):
    global seen
    seen = []; shutil.rmtree(top); os.makedirs(top + "/w"); os.makedirs(top + "/home"); open(top + "/w/f.txt", "w").write("x\n")
    p = subprocess.run(argv, capture_output=True, text=True, timeout=60)
    if p.returncode or not p.stdout: sys.exit(f"{argv[0]} exited {p.returncode}: {p.stderr[-1500:]}")
    result, rows, ms, *saved = json.loads(p.stdout); return result, rows, ms, seen, saved
try:
    for name, (stop, script, *move) in SCRIPTS.items():
        tail = [url, top + "/home", top + "/w", str(stop), *move]
        a = run(["bun", here + "/turn.ts", top + "/t.db", *tail]); b = run([sys.argv[1], top + "/b.db", *tail])
        for what, x, y in (("result", a[0], b[0]), ("rows", a[1], b[1]), ("requests", a[3], b[3]), ("usage, errors and count", a[4], b[4])):
            if x != y: bad += 1; print(name, what, "\n   ts   ", json.dumps(x, ensure_ascii=False)[:1500], "\n   blood", json.dumps(y, ensure_ascii=False)[:1500])
        # A stop returns at once, even while a tool or the model hangs.
        if stop and b[2] - stop > 1000: bad += 1; print(name, "took", b[2] - stop, "ms to stop")
        if name.startswith("shared"): print("   the owner's file is in", [json.dumps(q).count("OWNER-FILE") for q in a[3]], "(ts) and", [json.dumps(q).count("OWNER-FILE") for q in b[3]], "(blood) places of each request")
        print(f"{name}: {a[0][0]}, {len(a[1])} rows, {len(a[3])} requests; ts {a[2]} ms, blood {b[2]} ms")
finally: shutil.rmtree(top, ignore_errors=True); shutil.rmtree(rooms, ignore_errors=True)
print(bad, "differences"); sys.exit(bool(bad))
