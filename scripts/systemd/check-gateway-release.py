"""Refuse legacy ExecStart overrides before they can start a second transport listener."""
import re
import subprocess
import sys
from pathlib import Path

unit = sys.argv[1]
command = subprocess.check_output(["systemctl", "--user", "show", unit, "-p", "ExecStart", "--value"], text=True)
entry = re.search(r"argv\[\]=\S+ (/.+?)/bin/nako-bun\.ts (?:serve|handoff)(?=\s|;)", command)
if not entry or not (Path(entry[1]) / "src/gateway/worker.ts").is_file():
    sys.exit("Selected release does not support gateway handoff. The current gateway is still serving.")
