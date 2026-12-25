"""Compares vision_analyze in both versions on made-up images, by their pixels: python3 vision.py <compare binary>. Needs ImageMagick."""
import os, sys; sys.path.insert(0, os.path.dirname(os.path.abspath(__file__))); import offline
import base64, json, os, re, shutil, subprocess, sys, tempfile
root = os.path.realpath(os.path.dirname(os.path.abspath(__file__)) + "/../.."); top = tempfile.mkdtemp(prefix="nako-vision-"); sys.argv[1] = os.path.abspath(sys.argv[1]); os.makedirs(top + "/w"); os.makedirs(top + "/home")
def mk(name, *a): subprocess.run(["magick", *a, f"{top}/w/{name}"], check=True)
mk("s.png", "-size", "40x30", "gradient:red-blue"); mk("s.jpg", "-size", "40x30", "gradient:red-blue"); mk("s.webp", "-size", "40x30", "gradient:red-blue"); mk("s.bmp", "-size", "40x30", "gradient:red-blue")
mk("anim.gif", "-size", "20x10", "xc:red", "xc:blue"); mk("wide.png", "-size", "2600x400", "gradient:red-blue"); mk("dense.png", "-size", "1250x1250", "-depth", "8", "xc:", "+noise", "Random")
# Still too large as its first JPEG, so it has to be shrunk again.
mk("denser.jpg", "-size", "2000x2000", "-depth", "8", "xc:", "+noise", "Random", "-sampling-factor", "4:4:4", "-quality", "92")
open(top + "/w/note.png", "w").write("not an image"); open(top + "/w/cut.png", "wb").write(open(top + "/w/s.png", "rb").read()[:40]); open(top + "/w/empty.png", "w")
b = base64.b64encode(open(top + "/w/s.png", "rb").read()).decode()
C = [{"image_url": n} for n in ("s.png", "s.jpg", "s.webp", "s.bmp", "anim.gif", "wide.png", "dense.png", "denser.jpg", "note.png", "cut.png", "empty.png", "missing.png", " s.png ", top + "/w/s.png", "", "data:image/png;base64," + b, "data:image/png;base64", "data:,GIF89a", "data:,%zz", "data:image/png;base64,!!")]
C += [{"image_url": "s.png", "region": r} for r in ([5, 5, 20, 15], [0, 0, 400, 400], [10, 10, 5, 5], [1, 2, 3], [1, 2, 3, 4, 5], [1, 2, 3, "x"], [1.5, 2, 3, 4], ["a", "b", 3, 4], [], "no", None, {}, [-5, -5, 10, 10], [100, 100, 120, 120])]
C += [{"image_url": "wide.png", "region": [0, 0, 2500, 300], "question": "What colour?"}, {}]
json.dump([["vision_analyze", c] for c in C], open(top + "/c.json", "w"))
open(top + "/t.ts", "w").write(f'''import {{ ToolRegistry }} from "{root}/agent/src/tools/registry.ts"; import {{ registerBuiltinTools }} from "{root}/agent/src/tools/core.ts"; import {{ createVisionTools }} from "{root}/agent/src/tools/vision.ts";
const r = new ToolRegistry(); registerBuiltinTools(r, createVisionTools());
for (const [n, a] of await Bun.file("{top}/c.json").json()) console.log(JSON.stringify([n, await r.call(n, a, {{ sessionId: "s", accountId: "default", rootHome: "{top}/home", cwd: "{top}/w" }} as any)]));''')
def run(a): 
    p = subprocess.run(a, capture_output=True, text=True, cwd=top)
    if p.returncode: sys.exit(p.stderr[-1500:])
    return [json.loads(l) for l in p.stdout.splitlines()]
ts = run(["bun", top + "/t.ts"]); bl = run([sys.argv[1], "tools", top + "/c.json", top + "/home", top + "/w"])[1:]
def pixels(v):
    parts = v[1].get("content") if isinstance(v[1], dict) else None
    # ImageMagick names its input file, and each version has its own.
    if not parts: return re.sub(r"file `[^']*'", "file", json.dumps(v))
    raw = base64.b64decode(parts[1]["base64"]); sig = subprocess.run(["magick", "-", "-format", "%m %w %h %# ", "info:"], input=raw, capture_output=True).stdout.decode()
    return [parts[0]["text"], parts[1]["mimeType"], sig, len(parts[1]["base64"]) <= 4_500_000]
bad = 0
for c, x, y in zip(C, map(pixels, ts), map(pixels, bl), strict=True):
    if x != y: bad += 1; print("DIFF", json.dumps(c)[:90], "\n  ts   ", json.dumps(x)[:400], "\n  blood", json.dumps(y)[:400])
left = os.listdir(top + "/home/cache/scratch"); bad += bool(left); shutil.rmtree(top, ignore_errors=True)
print(len(C), "calls,", sum("content" in t[1] for t in ts), "images,", bad, "different", left or ""); sys.exit(bool(bad))
