"""Compares both provider clients: python3 providers.py <compare binary>. Checks each request sent, the events read and the error."""
import os, sys; sys.path.insert(0, os.path.dirname(os.path.abspath(__file__))); import offline
import http.server, json, os, subprocess, sys, threading
here = os.path.dirname(os.path.abspath(__file__))
cases = json.load(open(here + "/provider-cases.json"))
KEEP = ["authorization", "x-api-key", "x-goog-api-key", "anthropic-version", "anthropic-beta", "originator", "session_id", "http-referer", "x-title", "content-type"]
sent = {}
class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_POST(self):
        i, path = self.path[1:].split("/", 1)
        body = json.loads(self.rfile.read(int(self.headers["content-length"])))
        sent[int(i)] = ["POST", "/" + path, {k: self.headers[k] for k in KEEP if self.headers[k]}, body]
        c = cases[int(i)]; reply = c["reply"].encode()
        self.send_response(c.get("status", 200)); self.send_header("content-type", "text/event-stream"); self.send_header("content-length", str(len(reply)))
        for k, v in c.get("headers", {}).items(): self.send_header(k, v)
        self.end_headers(); self.wfile.write(reply)
server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H)
threading.Thread(target=server.serve_forever, daemon=True).start()
def run(argv):
    p = subprocess.run(argv, capture_output=True, text=True, timeout=120)
    if p.returncode: sys.exit(f"{argv[0]} exited {p.returncode}: {p.stderr[-1500:]}")
    return [json.loads(l) for l in p.stdout.splitlines()]
ts = run(["bun", here + "/providers.ts"])
blood = run([sys.argv[1], "providers", here + "/provider-cases.json", f"http://127.0.0.1:{server.server_port}"])
if not len(ts) == len(blood) == len(cases) == len(sent): sys.exit(f"DIFFERENT: {len(cases)} cases, {len(ts)} ts, {len(blood)} blood, {len(sent)} requests")
bad = 0
for i, (a, b) in enumerate(zip(ts, blood)):
    for what, x, y in (("sent", a[1], sent[i]), ("events", a[2], b[1]), ("error", a[3], b[2])):
        # Only the wording differs here: the TypeScript quotes its JSON parser.
        if a[0] == "chat bad json" and what == "error" and x and y and x[0] == y[0] == 0: continue
        if x != y: bad += 1; print(a[0], what, "\n   ts   ", json.dumps(x, ensure_ascii=False)[:1500], "\n   blood", json.dumps(y, ensure_ascii=False)[:1500])
print(len(cases), "cases,", bad, "differences"); sys.exit(bool(bad))
