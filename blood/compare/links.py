"""Has the built server's agent open image links and web pages, and search, in real turns, over plain http with https off: python3 links.py <server binary>. Everything is on this machine and made up. Needs ImageMagick and bun."""
import os, sys; sys.path.insert(0, os.path.dirname(os.path.abspath(__file__))); import offline
import gzip, http.server, json, os, re, shutil, socket, sqlite3, subprocess, sys, tempfile, threading, time, urllib.request, zlib
root = os.path.realpath(os.path.dirname(os.path.abspath(__file__)) + "/../.."); top = tempfile.mkdtemp(prefix="nako-links-"); home = top + "/home"; os.makedirs(home); bad = 0; seen = []; dropped = []
png = subprocess.run(["magick", "-size", "40x30", "gradient:red-blue", "png:-"], capture_output=True, check=True).stdout
def check(what, ok, got=""):
    global bad
    if not ok: bad += 1
    print("ok   " if ok else "WRONG", what, "" if ok else json.dumps(got, default=str)[:900], flush=True)
def pdf(words):
    """A one-page PDF with these words."""
    body = f"BT /F1 12 Tf 72 700 Td ({words}) Tj ET"; parts = ["<</Type/Catalog/Pages 2 0 R>>", "<</Type/Pages/Kids[3 0 R]/Count 1>>", "<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>", f"<</Length {len(body)}>>stream\n{body}\nendstream", "<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>"]
    out = "%PDF-1.4\n"; at = []
    for i, x in enumerate(parts): at.append(len(out)); out += f"{i + 1} 0 obj{x}endobj\n"
    return (out + f"xref\n0 6\n0000000000 65535 f \n" + "".join(f"{a:010} 00000 n \n" for a in at) + f"trailer<</Size 6/Root 1 0 R>>\nstartxref\n{len(out)}\n%%EOF").encode()
PAGE = "<html><title>A &amp; B</title><body><h1>Hi</h1><p>one <a href='next?x=1'>two</a> \u00e9 \U0001f600</p></body></html>".encode(); HTML = {"content-type": "text/html; charset=utf-8"}
WEB = {"/w/page": (PAGE, HTML), "/w/gzip": (gzip.compress(PAGE), {**HTML, "content-encoding": "gzip"}), "/w/deflate": (zlib.compress(PAGE), {**HTML, "content-encoding": "deflate"}), "/w/broken": (b"not gzip", {**HTML, "content-encoding": "gzip"}),
  "/w/bom": (b"\xef\xbb\xbf" + PAGE, HTML), "/w/none": (PAGE, {}), "/w/text": (b"<b>plain</b> \xff", {"content-type": "text/plain"}), "/w/json": (b'{"a":1}', {"content-type": "application/json"}), "/w/empty": (b"", HTML), "/w/long": (b"<p>" + "\u00e9\U0001f600 word ".encode() * 9000, HTML), "/w/huge": (b"x" * 12_000_000, {"content-type": "text/plain"}),
  "/w/doc": (pdf("Made up words"), {"content-type": "application/pdf"}), "/w/doc.pdf": (pdf("By its name"), {"content-type": "application/octet-stream"}), "/w/bad.pdf": (b"%PDF-1.4 broken", {})}
FOUND = {"results": [{"url": f"http://r.example/{i}", "title": f"T{i} <b>x</b>", "content": "about &amp; more"} for i in range(8)] + [{"url": "http://r.example/9", "title": "no words"}]}
class Site(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def give(self, status, body=b"", **head):
        self.send_response(status); [self.send_header(k, v) for k, v in head.items()]; self.send_header("content-length", str(len(body))); self.end_headers(); self.wfile.write(body)
    def do_GET(self):
        seen.append((self.path, {k.lower(): v for k, v in self.headers.items()})); p = self.path; n = int(p.rsplit("-", 1)[1]) if p.startswith(("/hop-", "/code-")) else 0
        if p in WEB: return self.give(200, WEB[p][0], **WEB[p][1])
        if p in ("/tofile", "/todata"): return self.give(302, location="file:///etc/hostname" if p == "/tofile" else "data:,x")
        if p == "/w/deep/moved": return self.give(302, location="../page#part")
        if p.startswith("/search?"): return self.give(200, json.dumps(FOUND).encode(), **{"content-type": "application/json"}) if "broken" not in p else self.give(500)
        if p == "/pic": return self.give(200, png)
        if p.startswith("/hop-"): return self.give(302, location=f"/hop-{n - 1}" if n > 1 else "/pic")
        if p.startswith("/code-"): return self.give(n, b"" if n == 304 else png, location="/pic")
        if p == "/round": return self.give(302, location="/round")
        if p == "/noloc": return self.give(302, png)
        if p == "/ftp": return self.give(302, location="ftp://x.example/y")
        if p == "/secure": return self.give(302, location="https://127.0.0.1:1/pic")
        if p == "/words": return self.give(200, b"not an image")
        if p == "/slow":
            self.send_response(200); self.send_header("content-length", "999999"); self.end_headers(); self.wfile.write(png); self.wfile.flush(); began = time.time()
            # Sends a little at a time, so it notices when the other side hangs up.
            while time.time() - began < 15:
                try: self.wfile.write(b"x"); self.wfile.flush(); time.sleep(.1)
                except OSError: dropped.append(time.time()); return
            return
        self.give(404)
class Model(http.server.BaseHTTPRequestHandler):
    """Calls vision_analyze with the address in the newest message, or the tool it names, then stops."""
    def log_message(self, *a): pass
    def do_POST(self):
        last = json.loads(self.rfile.read(int(self.headers["content-length"])))["messages"][-1]
        ask = str(last["content"]); name, args = ask[5:].split(" ", 1) if ask.startswith("LOOK web_") else ("vision_analyze", json.dumps({"image_url": ask[5:]}))
        delta, why = ({"content": "done"}, "stop") if last["role"] == "tool" or not ask.startswith("LOOK ") else ({"tool_calls": [{"index": 0, "id": "a", "type": "function", "function": {"name": name, "arguments": args}}]}, "tool_calls")
        raw = "".join(f"data: {json.dumps({'choices': [{'index': 0, 'delta': d, 'finish_reason': w}]})}\n\n" for d, w in ((delta, None), ({}, why))).encode() + b"data: [DONE]\n\n"
        self.send_response(200); self.send_header("content-type", "text/event-stream"); self.send_header("content-length", str(len(raw))); self.end_headers(); self.wfile.write(raw)
def serve(kind): s = http.server.ThreadingHTTPServer(("127.0.0.1", 0), kind); s.daemon_threads = True; s.handle_error = lambda *a: None; threading.Thread(target=s.serve_forever, daemon=True).start(); return s.server_port
site, model = f"http://127.0.0.1:{serve(Site)}", serve(Model)
with socket.socket() as s: s.bind(("127.0.0.1", 0)); port = s.getsockname()[1]
open(home + "/.env", "w").write(f"SEARXNG_URL={site}/kept/out\n")
os.makedirs(top + "/bin"); open(top + "/bin/pdftotext", "w").write('#!/bin/sh\n[ "$1" = -layout ] && [ "$3" = - ] || { echo "wrong arguments" >&2; exit 9; }\ngrep -q startxref "$2" || { echo "Syntax Error: not a PDF" >&2; exit 1; }\nsed -n "s/.*Td (\\(.*\\)) Tj.*/\\1/p" "$2"\n'); os.chmod(top + "/bin/pdftotext", 0o755)
srv = subprocess.Popen([os.path.abspath(sys.argv[1])], cwd=top, stderr=open(top + "/log", "w"), env={"PATH": top + "/bin:/usr/bin:/bin", "HOME": top, "NAKO_BLOOD_PORT": str(port), "NAKO_BLOOD_DB": home + "/nako.db", "NAKO_BLOOD_TOKEN": "made-up", "NAKO_BLOOD_MODEL_URL": f"http://127.0.0.1:{model}/v1", "NAKO_BLOOD_MODEL": "fake"})
def call(path, body=None, kind="application/json"):
    with urllib.request.urlopen(urllib.request.Request(f"http://127.0.0.1:{port}/api{path}", body, {"authorization": "Bearer made-up", "content-type": kind}), timeout=15) as r: return json.loads(r.read())
def start(url): return call("/sessions", f'--zz\r\nContent-Disposition: form-data; name="text"\r\n\r\nLOOK {url}\r\n--zz--\r\n'.encode(), "multipart/form-data; boundary=zz")["session"]
def ended(s, secs=20):
    end = time.time() + secs
    while call("/sessions/" + s)["running"] and time.time() < end: time.sleep(.05)
def result(s): d = sqlite3.connect(f"file:{home}/nako.db?mode=ro", uri=True); r = d.execute("select content from messages where session_id=? and role='tool'", (s,)).fetchall(); d.close(); return r[-1][0] if r else ""
def look(url): s = start(url); ended(s); return result(s)
def picture(r):
    """The words and image a result holds, or its error."""
    try: v = json.loads(r)
    except ValueError: return r
    return [v["content"][0]["text"], v["content"][1]["mimeType"], v["content"][1]["base64"]] if "content" in v else v.get("error", v)
try:
    for _ in range(200):
        try: call("/me"); break
        except OSError: time.sleep(.05)
    # Every address both versions can open or refuse, with the TypeScript's own answers.
    paths = ["/pic", "/hop-1", "/hop-5", "/hop-126", "/hop-127", "/round", *[f"/code-{n}" for n in (300, 301, 302, 303, 304, 307, 308, 500)], "/noloc", "/ftp", "/words", "/missing"]
    open(top + "/t.ts", "w").write(f'import {{ createVisionTools }} from "{root}/agent/src/tools/vision.ts"; const t = createVisionTools()[0]!;\nfor (const p of {json.dumps(paths)}) console.log(JSON.stringify(await t.execute({{ image_url: "{site}" + p, question: "Describe this image." }}, {{ cwd: "/", rootHome: "/" }} as any).catch((e: Error) => ({{ error: e.message }}))));')
    p = subprocess.run(["bun", top + "/t.ts"], capture_output=True, text=True); ts = [picture(l) for l in p.stdout.splitlines()]
    if len(ts) != len(paths): sys.exit(p.stderr[-1500:])
    seen.clear(); blood = [picture(look(site + x)) for x in paths]; OWN = {"/hop-127", "/round", "/ftp"}
    for path, a, b in zip(paths, ts, blood):
        # A failed redirect is worded differently, but both must fail.
        check(f"{path} answers as in the TypeScript", (isinstance(a, str) and isinstance(b, str)) if path in OWN else a == b, [a, b])
    check("a link is opened as an image", isinstance(blood[0], list) and len(blood[0][2]) > 100, blood[0])
    check("no login, key or cookie is sent", seen and not any({"authorization", "cookie", "x-api-key", "x-goog-api-key", "proxy-authorization"} & set(h) or "made-up" in json.dumps(h) for _, h in seen), seen[:2])
    r = [picture(look("https://127.0.0.1:1/pic")), picture(look(site + "/secure"))]; check("https is refused while it is off, and so is a redirect to it", all("https is turned off" in x for x in r) and "redirects" in r[1], r)
    r = [picture(look(x)) for x in ("http://127.0.0.1:1/x", "http://no-such-host.invalid/x")]; check("a server that isn't there gives an error", all(isinstance(x, str) and "Couldn't open" in x for x in r), r)
    seen.clear(); s = start(site + "/slow"); end = time.time() + 10
    while not seen and time.time() < end: time.sleep(.05)
    time.sleep(.3); t = time.time(); call(f"/sessions/{s}/stop", b"{}"); ended(s); took = time.time() - t; check("stopping doesn't wait for a slow link", took < 2 and "interrupted" in result(s), [took, result(s)])
    while not dropped and time.time() - t < 8: time.sleep(.05)
    check("and the download itself is dropped", dropped and dropped[0] - t < 3, [d - t for d in dropped])
    r = picture(look(site + "/pic")); check("and the next turn can open one", isinstance(r, list), r)
    # Pages and searches, each against the TypeScript's own answer.
    login = site.replace("//", "//ann:p%40ss@"); many = [site + x for x in ("/w/text", "/missing", "/w/page")]
    asks = [["web_extract", {"urls": [site + x]}] for x in (*WEB, "/w/deep/moved", "/missing", "/hop-127", "/code-500")] + [["web_extract", a] for a in ({"urls": many}, {"urls": [login + "/w/page"]}, {"urls": [f" {site}/w/te\nxt "]}, {"urls": [site + "/w/long"], "char_limit": 2001}, {"urls": [site + "/w/long"], "char_limit": 1999}, {"urls": ["nope", "http://[x", 4]}, {"urls": []}, {"urls": [site] * 6}, {})]
    os.makedirs(top + "/f/dir"); put = lambda n, b: open(top + "/f/" + n, "wb").write(b); put("a.html", PAGE); put("sp ace \u00e9.txt", b"plain <b>x</b>"); put("q?.md", b"# q"); put("pc%41", b"pc"); put("doc.pdf", pdf("On this machine")); put("long.txt", b"word " * 9000); put("bad", b"\xff\xfe x"); put("shut", b"x"); put("wide.txt", "x\u00e9\U0001f600<b>".encode("utf-16")); put("wide.pdf", pdf("Wide")); [put("t." + e, b"<p>x</p> <b>y</b>") for e in ("htm", "shtml", "XHTML", "xht", "md", "json", "py")]; put(".html", b"<b>x</b>"); os.chmod(top + "/f/shut", 0); f = f"file://{top}/f/"
    asks += [["web_extract", {"urls": [u]}] for u in (*(f + x for x in ("a.html", "a.html?x=1#y", "a.html/", "sp%20ace%20%C3%A9.txt", "sp ace \u00e9.txt", "q%3F.md", "pc%2541", "doc.pdf", "doc.pdf?x", "long.txt", "bad", "wide.txt", "t.htm", "t.shtml", "t.XHTML", "t.xht", "t.md", "t.json", "t.py", ".html", "shut", "dir", "none", "%zz", "a%00b", "%ff", "../f/a.html", "%2e%2e/f/bad")), "file:" + top + "/f/a.html", "file:" + top[1:] + "/f/a.html", "FILE://" + top + "/f/a.html", f"file://localhost{top}/f/a.html", f"file://other{top}/f/a.html", "file:///", "file://", "file:///proc/version",
      "data:,", "data:", "data:x", "DATA:,x", "data:text/html,<title>T</title><p>a%20b <a href='x'>l</a> <a href='HTTP://A.example'>m</a>", "data:text/html;base64,PHA+aGk8L3A+", "data:;base64,aGk", "data:;base64,aGk%3D", "data:;base64,a G k=", "data:;base64,a", "data:;base64,!!!", "data:;base64,aGk-_w", "data:;base64,aG=k", "data:;base64,", "data:;base64,=", "data:;base64,aGl=", "data:;base64,aGk==", "data:text/html;BASE64,PHA+", "data:text/html;base64;x,PHA+", "data:,%zz", "data:,%ff", "data:,a#b?c", "data:,a%0Ab", "data:application/pdf,abc", "data:/x,.pdf", "data:text/plain,<b>x</b>", "data://x,y", *(f"data:{m},<b>x</b>" for m in ("x/y;html", "text/plain;a=html", "text/html;pdf", "application/pdf;html", "application/json;html", "TEXT/HTML", "APPLICATION/PDF", "foohtml", "//html", " ", ";base64;html", "text/html ", "image/png")), *("data:;base64," + b for b in ("==", "aG", "aG=", "aG==", "aGm=", "aGkh", "aGkh=", "aGkha", "aGkhaG", "aGk-", "aGk_", "+/+/", "%2B/+/", "//54AA==", "//4=", "//54", "aG%0Ak=")), "data:text/plain,%ff%fex%00", "data:,%C3%A9%f", "data:text/html;charset=latin1,%e9", site + "/tofile", site + "/todata")] + [["web_extract", {"urls": [f + "none", site + "/w/text", "data:,x", site + "/w/page"]}]]
    asks += [["web_search", a] for a in ({"query": "a b!'()*~\u00e9&+/-._"}, {"query": "x", "limit": 2}, {"query": "x", "limit": 50}, {"query": "x", "limit": 51}, {"query": ""})]
    open(top + "/w.ts", "w").write(f'import {{ createWebTools }} from "{root}/agent/src/tools/web.ts"; import {{ ToolRegistry }} from "{root}/agent/src/tools/registry.ts"; const r = new ToolRegistry(), local = (u: any, i: any) => {{ if (!/^(data:|[fF][iI][lL][eE]:)/.test(String(u)) && new URL(String(u)).hostname !== "127.0.0.1") throw new Error("only this machine may be asked"); return fetch(u, i); }}; for (const t of createWebTools({{ rootHome: "{top}/ts", env: {{ SEARXNG_URL: "{site}/kept/out" }}, fetch: local }})) r.register(t);\nfor (const [n, a] of {json.dumps(asks)}) console.log(JSON.stringify(await r.call(n, a, {{ cwd: "/", rootHome: "/" }} as any)));process.exit(0)')
    seen.clear(); p = subprocess.run(["bun", top + "/w.ts"], capture_output=True, text=True, env={**os.environ, "PATH": top + "/bin:" + os.environ["PATH"]}); ts = [json.loads(l) for l in p.stdout.splitlines()]; theirs = [(a, h.get("user-agent"), h.get("accept"), h.get("authorization")) for a, h in seen]
    if len(ts) != len(asks): sys.exit(p.stderr[-1500:])
    def web(name, args): s = start(name + " " + json.dumps(args)); ended(s); r = result(s); return json.loads(r) if r else r
    # Each runtime names itself where the tool names no browser.
    plain = lambda xs: sorted(str((a, None if u and u.startswith(("Bun/", "blood")) else u, *more)) for a, u, *more in xs)
    def same(v): return re.sub(r"/[^ \";]*web-extract-[\w-]+\.txt", "SAVED", json.dumps(v))
    seen.clear(); blood = [web(*a) for a in asks]; ours = [(a, h.get("user-agent"), h.get("accept"), h.get("authorization")) for a, h in seen]
    for ask, a, b in zip(asks, ts, blood):
        # A page that couldn't be fetched at all is worded differently, but both must say so.
        if any(x in str(ask) for x in ("/hop-127", "/w/broken", "a%00b", "DATA:", "/tofile", "/todata", "a.html/")): a, b = ([[r["content"], r["title"], bool(r["error"])] for r in v["results"]] for v in (a, b))
        check(f"{ask[0]} {json.dumps(ask[1])[:90]} answers as in the TypeScript", same(a) == same(b), [same(a)[:400], same(b)[:400]])
    check("a page is asked for with the same browser name, accepted types and login", plain(theirs) == plain(ours), [[x for x in theirs if x not in ours][:4], [x for x in ours if x not in theirs][:4]])
    saved = next(r["results"][0] for a, r in zip(asks, blood) if "/w/long" in str(a) and "results" in r); check("a long page is saved whole", len(open(saved["full_text_path"]).read()) > 60_000, saved["content"][:200])
    check("a PDF is read, whether the page or its name says it is one", [r["results"][0]["content"].strip() for a, r in zip(asks, blood) if str(a).endswith(("/w/doc']}]", "/w/doc.pdf']}]", "/f/doc.pdf']}]"))] == ["Made up words", "By its name", "On this machine"], blood[11:14])
    check("no downloaded PDF is left behind", not [f for f in os.listdir(home + "/cache/scratch") if f.endswith(".pdf")], os.listdir(home + "/cache/scratch"))
    r = web("web_extract", {"urls": ["https://127.0.0.1:1/x", site + "/secure", site + "/w/text"]})["results"]; check("https pages are refused while it is off, and the others still open", "https is turned off" in r[0]["error"] and "redirects" in r[1]["error"] and r[2]["error"] is None, r)
    seen.clear(); r = web("web_search", {"query": "broken"}); check("a failed search service moves on, and every reason is given", "searxng: SearXNG search failed: HTTP 500; duckduckgo: " in r.get("error", "") and "https is turned off" in r["error"], r)
    dropped.clear(); seen.clear(); s = start("web_extract " + json.dumps({"urls": [site + "/slow", site + "/slow"]})); end = time.time() + 10
    while len(seen) < 2 and time.time() < end: time.sleep(.05)
    check("pages are fetched side by side", len(seen) == 2, seen); t = time.time(); call(f"/sessions/{s}/stop", b"{}"); ended(s); took = time.time() - t; check("stopping drops them all", took < 2 and "interrupted" in result(s), [took, result(s)])
finally: srv.terminate(); srv.wait(20); shutil.rmtree(top, ignore_errors=True)
print(bad, "wrong"); sys.exit(bool(bad))
