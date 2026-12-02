"""A stand-in `gh` for the PR tracker parity run. Never talks to GitHub.

FAKE_GH_RULES names a JSON list of {"when": [substrings], "reply": {...}}; the first rule whose substrings
all appear in the space-joined argv answers. A reply has stdout (or stdout_b64), stderr, code. Each call's
argv is appended as one JSON line to FAKE_GH_LOG.
"""

import base64
import json
import os
import sys

args = sys.argv[1:]
with open(os.environ["FAKE_GH_LOG"], "a", encoding="utf-8") as fh:
    fh.write(json.dumps(args) + "\n")
with open(os.environ["FAKE_GH_RULES"], encoding="utf-8") as fh:
    rules = json.load(fh)
joined = " ".join(args)
reply = {"code": 1, "stderr": "fake gh: no rule matched"}
for rule in rules:
    if all(part in joined for part in rule["when"]):
        reply = rule["reply"]
        break
out = base64.b64decode(reply["stdout_b64"]) if "stdout_b64" in reply else reply.get("stdout", "").encode()
sys.stdout.buffer.write(out)
sys.stderr.buffer.write(reply.get("stderr", "").encode())
sys.exit(reply.get("code", 0))
