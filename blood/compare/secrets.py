"""Runs commands that print made-up vault secrets through both terminals: python3 secrets.py <compare binary>."""
import os, sys; sys.path.insert(0, os.path.dirname(os.path.abspath(__file__))); import offline
import json, os, re, shutil, subprocess, sys, tempfile
here = os.path.dirname(os.path.abspath(__file__)); top = tempfile.mkdtemp(prefix="nako-secrets-")
SECRETS = {"FAKE_KEY": "fake_live_0123456789", "FAKE_ACCENT": "fake-é-value", "FAKE_LONG": "fake-" + "long" * 40, "SHORT": "abc12", "TWO_LINES": "fake line one\nfake line two",
  "PASSKEY_FAKE": json.dumps({"kind": "nako_passkey", "nako_passkey": 1, "privateKey": "fakePrivateKeyValue"})}
SECRETS["PASSKEY_FAKE"] = SECRETS["PASSKEY_FAKE"].replace('"kind": "nako_passkey", ', "")
k, long = SECRETS["FAKE_KEY"], SECRETS["FAKE_LONG"]; bg = {"background": True, "notify": False}
def poll(n, wait=0): return ["process_manage", {"action": "poll", "session_id": f"proc_{n}"}, wait]
CASES = [
  ["terminal", {"command": f"echo {k} {long}; echo fake-é-value; echo abc12; echo fakePrivateKeyValue; echo {k} >&2"}, 0],
  ["terminal", {"command": f"printf '%s' '{SECRETS['TWO_LINES']}'"}, 0],
  ["terminal", {"command": f"printf '%s' '{SECRETS['PASSKEY_FAKE']}'"}, 0],
  ["terminal", {"command": f"head -c 24995 /dev/zero | tr '\\0' x; echo {k}; head -c 60000 /dev/zero | tr '\\0' y; echo {k}"}, 0],
  # The key arrives in two halves, with a read in between.
  ["terminal", {"command": f"head -c 400 /dev/zero | tr '\\0' a; printf {k[:9]}; sleep 1.2; printf {k[9:]}; sleep 1.2; head -c 300 /dev/zero | tr '\\0' b; echo end", **bg}, 600],
  # Looking at the log in between must not take output from the reads.
  ["log", "proc_1"], poll(1, 1200), ["log", "proc_1"], poll(1, 1200), poll(1), ["log", "proc_1"],
  ["terminal", {"command": f"echo {k}; echo {long}", "background": True}, 700],
  ["terminal", {"command": f"echo ok; echo {k} >/dev/null; exit 3", "background": True}, 700],
  ["notices"],
  ["secret_list", {}, 0], *[["secret_share", {"name": n}, 0] for n in ("FAKE_KEY", "  SHORT\n", "fake_key", "MISSING", "1BAD", "A-B", "", "é", "A" * 64, "A" * 65)], ["secret_share", {}, 0],
  # Only the first of these three is news: the second asked for no notice and the third is killed.
  ["terminal", {"command": f"echo built {k}; exit 3", "background": True, "notify": True}, 700],
  ["terminal", {"command": "echo unwatched", **bg}, 700],
  ["terminal", {"command": "sleep 30", "background": True, "notify": True}, 0], ["process_manage", {"action": "kill", "session_id": "proc_6"}, 700], ["notices"],
  # Asked to run longer than a foreground call may, so it moves to the background.
  ["terminal", {"command": "echo long job done", "timeout": 3600}, 700], ["notices"], ["process_manage", {"action": "wait", "session_id": "proc_7", "timeout": 3600}, 0],
  ["terminal", {"command": "echo quick", "timeout": 600}, 0],
  # A chat keeps working while its job waits for input.
  ["terminal", {"command": "read line; echo finished $line", "background": True}, 300], ["terminal", {"command": "echo still free"}, 0],
  *[["process_manage", {"action": "wait", "session_id": "proc_8", "timeout": 600}, 0]] * 2, ["notices"], ["process_manage", {"action": "submit", "session_id": "proc_8", "data": "go"}, 700],
]
def clean(v):
    if isinstance(v, str): return re.sub(r"after \d+s", "after Ns", re.sub(r"(terminal-)[\w-]+(\.txt)", r"\1N\2", v))
    if isinstance(v, list): return [clean(x) for x in v]
    return {a: 0 if a == "uptime_s" else clean(b) for a, b in v.items()} if isinstance(v, dict) else v
def run(argv, env):
    p = subprocess.run(argv, capture_output=True, text=True, timeout=60, env={**os.environ, **env})
    if p.returncode: sys.exit(f"{argv[0]} exited {p.returncode}: {p.stderr[-1500:]}")
    return p.stdout
def leaks(s): return [n for n, v in [*SECRETS.items(), ("private key", "fakePrivateKeyValue"), ("half", k[:9]), ("half", k[9:])] if n not in ("SHORT", "PASSKEY_FAKE", "TWO_LINES") and v in s]
try:
    os.makedirs(top + "/w"); json.dump(SECRETS, open(top + "/s.json", "w")); json.dump(CASES, open(top + "/c.json", "w"))
    run(["bun", here + "/secrets.ts", "make", top + "/s.json", top + "/home"], {})
    ts = run(["bun", here + "/secrets.ts", "run", top + "/c.json", top + "/home", top + "/w"], {})
    blood = run([sys.argv[1], "secrets", top + "/c.json", top + "/home", top + "/w"], {"NAKO_BLOOD_TOKEN": "made-up-token"})
    a, b = ([clean(json.loads(l)) for l in x.splitlines()] for x in (ts, blood)); bad = 0
    # Commands show as they were typed in a job's own description, in both versions, so only output is searched.
    for i, (x, y) in enumerate(zip(a, b, strict=True)):
        if x != y: bad += 1; print(i, "\n   ts   ", json.dumps(x)[:900], "\n   blood", json.dumps(y)[:900])
        out = json.dumps(y.get("output") if isinstance(y, dict) else y, ensure_ascii=False)
        if leaks(out): bad += 1; print(i, "shows", leaks(out))
    for f in os.listdir(top + "/home/cache/scratch"):
        if f.endswith(".txt") and leaks(open(f"{top}/home/cache/scratch/{f}").read()): bad += 1; print("a saved output shows a secret")
    texts = ["", "x" * 15, "x" * 16, "two lines\nand é界😀", SECRETS["PASSKEY_FAKE"], "long" * 5000]
    open(top + "/sealed", "w").write(run([sys.argv[1], "seal", json.dumps(texts)], {}))
    if json.loads(run(["bun", here + "/secrets.ts", "open", top + "/sealed"], {})) != texts: bad += 1; print("TypeScript can't open what Blood sealed")
    json.dump([["terminal", {"command": "env | grep -c NAKO_BLOOD_"}, 0],
      ["terminal", {"command": f"head -c 100 /dev/zero | tr '\\0' z; printf {k}; head -c 1999990 /dev/zero | tr '\\0' z", **bg}, 1500], poll(1)], open(top + "/d.json", "w"))
    only = [json.loads(l) for l in run([sys.argv[1], "secrets", top + "/d.json", top + "/home", top + "/w"], {"NAKO_BLOOD_TOKEN": "made-up-token"}).splitlines()]
    if only[0]["output"] != "0\n": bad += 1; print("the server's token reached a command")
    if set(only[2]["output"]) != {"z"} or len(only[2]["output"]) != 1999990: bad += 1; print("skipped output left part of a secret", only[2]["output"][:40])
    os.remove(top + "/home/agent-secrets/vault.key")
    lost = run([sys.argv[1], "secrets", top + "/d.json", top + "/home", top + "/w"], {})
    if '"error"' not in lost.splitlines()[0]: bad += 1; print("a command ran without a readable vault")
finally: shutil.rmtree(top, ignore_errors=True)
print(len(a), "results,", bad, "wrong"); sys.exit(bool(bad))
