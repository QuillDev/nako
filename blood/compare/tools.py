"""Runs both tool sets over identical fixtures: python3 tools.py <compare binary>. Prints every differing result."""
import os, sys; sys.path.insert(0, os.path.dirname(os.path.abspath(__file__))); import offline
import json, os, re, shutil, sqlite3, subprocess, sys, tempfile
here = os.path.dirname(os.path.abspath(__file__))
top = tempfile.mkdtemp(prefix="nako-tools-")
def fixtures():
    # Same path for both, because results name it.
    shutil.rmtree(top); os.makedirs(top + "/w"); os.makedirs(top + "/home")
    f = {"a.txt": "one\ntwo\nthree\nfour\nfive\n", "b.txt": "no newline", "empty.txt": "", "crlf.txt": "a\r\nb\r\n", "long.txt": "é" * 3000 + "\nend\n",
         "big.txt": "".join(f"{i} " + "y" * 90 + "\n" for i in range(3000)), "code.txt": "x\nif  (a) {\n\tb();\n}\ny\n", "unseen.txt": "u", "emoji.txt": "a 😀 b\n"}
    for n, t in f.items(): open(f"{top}/w/{n}", "w", newline="").write(t)
    open(top + "/w/bin.dat", "wb").write(b"a\0b"); open(top + "/w/pic.png", "wb").write(b"\x89PNG"); open(top + "/w/bad-utf8.txt", "wb").write(b"ok \xff\xfe\xe2\x82 end\n")
    open(top + "/w/tiny.pdf", "wb").write(b"%PDF-1.4 broken")
    d = sqlite3.connect(top + "/w/db.sqlite"); d.executescript("create table t(id integer primary key, n text, b blob, r real); insert into t values(1,'x',x'0102',1.5),(2,null,null,2.0); create index ti on t(n);"); d.close()
    # Stands in for cua-driver, so nothing here can reach a real screen.
    open(top + "/driver", "w").write(DRIVER); os.chmod(top + "/driver", 0o755)
DRIVER = r"""#!/usr/bin/env python3
import sys, json, os
a = sys.argv[1:]
if a[0] == "list-tools": print("click\\nscroll\\n")
elif a[0] == "describe": print("about", a[1]) if a[1] != "bad" else sys.exit("no tool bad")
elif a[1] == "fail": print("it broke", file=sys.stderr); print("Cua Driver sends content-free usage data", file=sys.stderr); sys.exit(3)
elif a[1] == "silent": sys.exit(4)
else:
    if a[1] == "get_desktop_state": open(a[-1], "wb").write(b"\\x89PNGfake")
    print(a[0], a[1], json.dumps(json.loads(a[2]), sort_keys=True), a[3]); print("Cua Driver sends content-free usage data. See docs")
"""
def clean(v):
    if isinstance(v, str): return re.sub(r"(terminal-)[\w-]+(\.txt)", r"\1N\2", v)
    if isinstance(v, list): return [clean(x) for x in v]
    if isinstance(v, dict): return {k: 0 if k == "uptime_s" else clean(x) for k, x in v.items()}
    return int(v) if isinstance(v, float) and v.is_integer() else v
def run(argv):
    fixtures()
    p = subprocess.run(argv, capture_output=True, text=True, timeout=240, cwd=top, env={**os.environ, "CUA_DRIVER_PATH": top + "/driver"})
    if p.returncode: sys.exit(f"{argv[0]} exited {p.returncode}: {p.stderr[-1500:]}")
    return [clean(json.loads(l)) for l in p.stdout.splitlines()]
try:
    ts = run(["bun", here + "/tools.ts", top + "/home", top + "/w"])
    blood = run([sys.argv[1], "tools", here + "/tool-cases.json", top + "/home", top + "/w"])
finally: shutil.rmtree(top, ignore_errors=True)
cases = [["specs", None]] + json.load(open(here + "/tool-cases.json"))
if not len(ts) == len(blood) == len(cases): sys.exit(f"DIFFERENT: {len(cases)} cases, {len(ts)} ts, {len(blood)} blood")
bad = [i for i in range(len(ts)) if json.dumps(ts[i]) != json.dumps(blood[i])]
for i in bad: print(i, json.dumps(cases[i], ensure_ascii=False)[:160], "\n   ts   ", json.dumps(ts[i], ensure_ascii=False)[:600], "\n   blood", json.dumps(blood[i], ensure_ascii=False)[:600])
print(len(ts), "results,", len(bad), "different"); sys.exit(bool(bad))
