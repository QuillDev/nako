"""Every method and path the Python portal serves, on its public and loopback listeners.

`.venv/bin/python server/parity/routes.py` prints them as JSON, in the order aiohttp matches them.
`--write` refreshes `routes.json` beside this file and keeps each route's mode (forwarded or
native); a route new to the list starts forwarded.
"""

import json
import re
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
sys.path.insert(0, str(ROOT / "dashboard"))

from portal.hub import Hub  # noqa: E402
from portal.link import GatewayLink  # noqa: E402
from portal.server import Portal  # noqa: E402
from portal.store import Store  # noqa: E402


def listed(listener, app):
    rows = []
    for route in app.router.routes():
        info = route.resource.get_info()
        path = info.get("formatter") or info.get("path")
        pattern = info["pattern"].pattern if "pattern" in info else re.escape(path)
        rows.append({"listener": listener, "method": route.method, "path": path, "pattern": pattern.replace("(?P<", "(?<")})
    return rows


def python_routes():
    with tempfile.TemporaryDirectory() as data:
        store = Store(Path(data) / "portal.db")
        link = GatewayLink("code", store=store)
        portal = Portal(Hub(link), store, origin="https://portal.example.test", web_root=ROOT / "dashboard" / "web")
        return listed("public", portal.app()) + listed("local", portal.local_app("token", link))


if __name__ == "__main__":
    rows = python_routes()
    if "--write" not in sys.argv:
        print(json.dumps(rows, indent=1))
        sys.exit()
    table = HERE / "routes.json"
    key = lambda row: (row["listener"], row["method"], row["path"])  # noqa: E731
    modes = {key(row): row["mode"] for row in json.loads(table.read_text())} if table.exists() else {}
    table.write_text(json.dumps([{**row, "mode": modes.get(key(row), "forwarded")} for row in rows], indent=1) + "\n")
