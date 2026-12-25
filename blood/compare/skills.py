"""Compares skills, their tools and the system prompt on made-up skills: python3 skills.py <compare binary>. A second argument reads a copy of a real home instead."""
import os, sys; sys.path.insert(0, os.path.dirname(os.path.abspath(__file__))); import offline
import json, os, shutil, subprocess, sys, tempfile
here = os.path.dirname(os.path.abspath(__file__)); top = tempfile.mkdtemp(prefix="nako-skills-"); home = top + "/home"
FILES = {
  "a/SKILL.md": "---\nname: alpha\ndescription: \"First: one\"\n---\n\n# Alpha\nsame same\n", "a/references/x.md": "ref\n", "a/scripts/deep/run.sh": "#!/bin/sh\n", "a/.hidden": "h",
  "tools/b-two/SKILL.md": "---\r\nname: b-two\r\ndescription: 'It''s two'\r\n---\r\nbody\r\n", "tools/b_two/SKILL.md": "---\nname: b_two\ndescription: >\n  folded\n  text\nmetadata:\n  tags: [x, y]\n---\nbody\n",
  "tools/deeper/c/SKILL.md": "---\nname: c\ndescription: deep é界\n---\n", "plain/SKILL.md": "no header\n", "bad/SKILL.md": "---\nname: [oops\n---\nx\n", "num/SKILL.md": "---\nname: 12\ndescription: true\n---\n",
  "dup/SKILL.md": "---\nname: one\nname: two\n---\n", "Upper/SKILL.md": "---\ndescription: |\n  line one\n  line two\n---\n", "a10/SKILL.md": "---\nname: a10\n---\n", "a2/SKILL.md": "---\nname: a2\n---\n", ".git/SKILL.md": "x", "empty/readme.txt": "x",
}
def ops(*o): return ["skill_manage", {"operations": list(o)}]
def op(action, name, **k): return {"action": action, "name": name, **k}
new = "---\nname: new-one\ndescription: Made here\n---\nbody\n"
CASES = [
  ["skills_list", {}], ["skills_list", {"category": "tools"}], ["skills_list", {"category": "none"}], ["skill_view", {"name": "alpha"}], ["skill_view", {"name": "alpha", "file_path": "references/x.md"}],
  ["skill_view", {"name": "alpha", "file_path": "../plain/SKILL.md"}], ["skill_view", {"name": "alpha", "file_path": "nope.md"}], ["skill_view", {"name": "gone"}], ["skill_view", {}], ["skill_view", {"name": ""}], ["skill_view", {"name": "c"}], ["skill_view", {"name": "b-two"}],
  ops(op("create", "new-one", content=new, category="tools")), ["skill_view", {"name": "new-one"}], ops(op("create", "new-one", content=new)), ops(op("create", "Bad Name", content="x")),
  ops(op("patch", "alpha", old_string="# Alpha", new_string="# Alpha $1")), ops(op("patch", "alpha", old_string="same", new_string="x")), ops(op("patch", "alpha", old_string="same", new_string="new", replace_all=True)), ops(op("patch", "alpha", old_string="zzz", new_string="x")),
  ops(op("patch", "alpha", old_string="ref", new_string="REF", file_path="references/x.md")), ops(op("patch", "alpha", old_string="ref", new_string="x", file_path="../plain/SKILL.md")), ops(op("patch", "alpha", old_string="r", new_string="x", file_path="references/none.md")), ["skill_view", {"name": "alpha"}],
  ops(op("write_file", "alpha", file_path="assets/new/deep.txt", file_content="deep")), ops(op("write_file", "alpha", file_path="elsewhere/x", file_content="x")), ops(op("write_file", "alpha", file_path="assets/../../plain/x", file_content="x")), ops(op("remove_file", "alpha", file_path="references/x.md"), op("remove_file", "alpha", file_path="references/none.md")), ["skill_view", {"name": "alpha"}],
  # All or nothing: a later failure restores what came before it.
  ops(op("delete", "c"), op("create", "late", content="x"), op("patch", "alpha", content="wiped"), op("delete", "gone")), ["skills_list", {}], ["skill_view", {"name": "alpha"}],
  ops(op("delete", "c")), ops(op("patch", "plain", content="---\nname: plain\n---\nnow\n")), ["skill_view", {"name": "plain"}], ops(), ["skill_manage", {}], ops({"action": "nope", "name": "x"}), ops({"action": "create", "name": "x"}), ops(op("create", "x", content="")), ops({"action": "patch", "name": "alpha"}), ["skills_list", {}],
  ["terminal", {"command": "find / -path '*/alpha/SKILL.md'"}], ["terminal", {"command": "find ~ -xdev -path \"*/b-two/scripts/x.sh\" 2>/dev/null"}],
]
def fixtures():
    shutil.rmtree(top); os.makedirs(top + "/w"); os.makedirs(home)
    if len(sys.argv) > 2:
        shutil.copytree(sys.argv[2] + "/skills", home + "/skills", symlinks=True); shutil.copy(sys.argv[2] + "/SOUL.md", home); return
    for n, t in FILES.items():
        p = f"{home}/skills/{n}"; os.makedirs(os.path.dirname(p), exist_ok=True); open(p, "w", newline="").write(t)
    os.chmod(home + "/skills/a/scripts/deep/run.sh", 0o755); open(home + "/SOUL.md", "w").write("\n I am made up. \n\n")
def tree(): return {os.path.relpath(os.path.join(d, f), home): (os.stat(os.path.join(d, f)).st_mode & 0o777, open(os.path.join(d, f), "rb").read()) for d, _, fs in os.walk(home + "/skills") for f in fs}
def run(argv):
    fixtures(); json.dump(CASES if len(sys.argv) < 3 else [["skills_list", {}]], open(top + "/c.json", "w"))
    p = subprocess.run([*argv, top + "/c.json", home, top + "/w"], capture_output=True, text=True, timeout=60)
    if p.returncode: sys.exit(f"{argv[0]} exited {p.returncode}: {p.stderr[-1500:]}")
    left = os.listdir(home + "/cache/scratch") if os.path.isdir(home + "/cache/scratch") else []
    return [json.loads(l) for l in p.stdout.splitlines()], tree(), left
try: (ts, a, _), (blood, b, left) = run(["bun", here + "/skills.ts"]), run([sys.argv[1], "skills"])
finally: shutil.rmtree(top, ignore_errors=True)
bad = 0; names = ["specs", "prompt", *CASES]
for i, (x, y) in enumerate(zip(ts, blood, strict=True)):
    # Key order matters to the model's cache, so compare the text.
    if json.dumps(x) != json.dumps(y): bad += 1; print(i, json.dumps(names[i])[:200], "\n   ts   ", json.dumps(x, ensure_ascii=False)[:900], "\n   blood", json.dumps(y, ensure_ascii=False)[:900])
if a != b: bad += 1; print("files differ:", [(k, *(v and (oct(v[0]), v[1][:80]) for v in (a.get(k), b.get(k)))) for k in {*a, *b} if a.get(k) != b.get(k)])
if left: bad += 1; print("left behind:", left)
print(len(ts), "results,", bad, "different"); sys.exit(bool(bad))
