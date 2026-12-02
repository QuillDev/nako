"""Runs `dashboard/serve.py` with `time.time` moved by the seconds in $PORTAL_PARITY_CLOCK_FILE.

Only the parity harness starts Python this way, so it can move both servers' clocks together
(a sign-in left past its five minutes), and shortens the agent call timeout to $PORTAL_PARITY_CALL_TIMEOUT. Portal and Store take `time.time` when they're imported,
so it's replaced before serve.py loads.
"""

import os
import runpy
import sys
import time
from pathlib import Path

real = time.time
offset = Path(os.environ["PORTAL_PARITY_CLOCK_FILE"])
time.time = lambda: real() + float(offset.read_text() or 0)
# The harness also shortens the agent call timeout here and in front-main.ts, so a slow answer can be checked.
if os.environ.get("PORTAL_PARITY_CALL_TIMEOUT"):
    sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "dashboard"))
    from portal import link

    link.Peer.call.__kwdefaults__ = {"timeout": float(os.environ["PORTAL_PARITY_CALL_TIMEOUT"])}
serve = Path(__file__).resolve().parents[2] / "dashboard" / "serve.py"
sys.path.insert(0, str(serve.parent))
sys.argv = [str(serve), *sys.argv[1:]]
runpy.run_path(str(serve), run_name="__main__")
