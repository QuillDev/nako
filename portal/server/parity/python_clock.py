"""Runs `dashboard/serve.py` with `time.time` moved by the seconds in $PORTAL_PARITY_CLOCK_FILE.

Only the parity harness starts Python this way, so it can move both servers' clocks together
(a sign-in left past its five minutes), shortens the agent call timeout to $PORTAL_PARITY_CALL_TIMEOUT, and serves a made-up web app from the config's `web_root`. Portal and Store take `time.time` when they're imported,
so it's replaced before serve.py loads.
"""

import json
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
web_root = json.loads(Path(sys.argv[1]).read_text()).get("web_root")
if web_root:
    sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "dashboard"))
    from portal import server

    built = server.Portal.__init__
    server.Portal.__init__ = lambda self, *args, **kwargs: built(self, *args, **{**kwargs, "web_root": web_root})
serve = Path(__file__).resolve().parents[2] / "dashboard" / "serve.py"
sys.path.insert(0, str(serve.parent))
sys.argv = [str(serve), *sys.argv[1:]]
runpy.run_path(str(serve), run_name="__main__")
