"""Updating this machine's Nako release from the portal, only when the owner asks.

The installed release's own install script knows the channel and where releases come from:
`install.sh --check` prints the newest version, and the update job the installer sets up (a user
service) runs that script to install it and hand over. The job runs outside this server, so an
update that restarts the portal still finishes.
"""

from __future__ import annotations

import asyncio
import json
import os
import re
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

# The app asks once a minute; a check this recent answers for every open tab.
CHECK_EVERY = 55
# A just-started job can read as stopped for a moment before the service manager runs it.
START_GRACE = 15


def release_root():
    if sys.platform == "win32":
        return Path(os.environ.get("LOCALAPPDATA") or Path.home() / "AppData/Local") / "nako"
    return Path(os.environ.get("XDG_DATA_HOME") or Path.home() / ".local/share") / "nako"


def _ref(version):
    """The git ref a release version was built from: a nightly's commit, else its tag."""
    nightly = re.search(r"\.([0-9a-f]{7,40})$", version)
    return nightly.group(1) if nightly else f"v{version}"


def _fetch(url):
    request = urllib.request.Request(url, headers={"Accept": "application/vnd.github+json"})
    with urllib.request.urlopen(request, timeout=10) as response:
        return json.load(response)


def _run(argv):
    try:
        done = subprocess.run(argv, check=False, capture_output=True, text=True, timeout=60, stdin=subprocess.DEVNULL)
    except (OSError, subprocess.SubprocessError) as error:
        return 1, str(error)
    return done.returncode, done.stdout


class ReleaseUpdate:
    """`run(argv)` returns (exit code, stdout); tests pass a fake service manager."""

    def __init__(self, root=None, *, run=_run, fetch=_fetch, platform=sys.platform, clock=time.monotonic):
        self.root = Path(root) if root else release_root()
        self.run = run
        self.fetch = fetch
        # (installed, latest) -> commit titles between them, so each pair asks GitHub once.
        self.notes = {}
        self.platform = platform
        self.clock = clock
        self.lock = asyncio.Lock()
        self.latest = None
        self.checked = None
        self.error = None
        self.target = None
        self.started = None

    def installed(self):
        try:
            return (self.root / "current" / "VERSION").read_text(encoding="utf-8").strip() or None
        except OSError:
            return None

    def _repo(self):
        """The GitHub repo releases come from, as the installed install script names it."""
        try:
            script = (self.root / "current" / "scripts" / "install.sh").read_text(encoding="utf-8")
        except OSError:
            return None
        found = re.search(r"^repo=https://github\.com/([^/\s]+/[^/\s]+)/releases", script, re.MULTILINE)
        return found.group(1) if found else None

    async def _changes(self, installed, latest):
        """Commit titles from the installed release up to the newest one, newest first; None if unknown."""
        if (installed, latest) not in self.notes:
            repo = self._repo()
            if repo is None:
                return None
            url = f"https://api.github.com/repos/{repo}/compare/{_ref(installed)}...{_ref(latest)}"
            try:
                commits = (await asyncio.to_thread(self.fetch, url)).get("commits", [])
            except (OSError, ValueError):
                return None
            titles = [c["commit"]["message"].split("\n", 1)[0] for c in commits]
            self.notes[(installed, latest)] = [t for t in reversed(titles) if not t.startswith("Merge ")]
        return self.notes[(installed, latest)]

    def _commands(self):
        script = self.root / "current" / "scripts"
        if self.platform == "win32":
            return {
                "check": ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", str(script / "install.ps1"), "-Check"],
                "start": [["schtasks", "/Run", "/TN", "nako-update"]],
                "running": ["schtasks", "/Query", "/TN", "nako-update", "/FO", "CSV", "/NH"],
            }
        check = ["bash", str(script / "install.sh"), "--check"]
        if self.platform == "darwin":
            job = f"gui/{os.getuid()}/bot.nako.update"
            plist = str(Path.home() / "Library/LaunchAgents/bot.nako.update.plist")
            # The installer unloads the job when it rewrites it; loading an already loaded job fails harmlessly.
            return {"check": check, "start": [["launchctl", "bootstrap", f"gui/{os.getuid()}", plist], ["launchctl", "kickstart", job]], "running": ["launchctl", "print", job]}
        return {
            "check": check,
            "start": [["systemctl", "--user", "start", "--no-block", "nako-update.service"]],
            "running": ["systemctl", "--user", "is-active", "nako-update.service"],
        }

    async def _job_running(self):
        code, out = await asyncio.to_thread(self.run, self._commands()["running"])
        if self.platform == "win32":
            return "Running" in out
        if self.platform == "darwin":
            return code == 0 and "state = running" in out
        return out.strip() in ("activating", "active", "reloading")

    async def _check(self):
        code, out = await asyncio.to_thread(self.run, self._commands()["check"])
        version = out.strip().splitlines()[-1].strip() if code == 0 and out.strip() else None
        if version:
            self.latest = version
        self.checked = self.clock()

    async def _view(self, updating):
        installed = self.installed()
        available = bool(self.latest and self.latest != installed)
        return {
            "installed": installed,
            "latest": self.target if updating else self.latest,
            "available": available,
            "updating": updating,
            "error": self.error,
            "changes": await self._changes(installed, self.latest) if available and not updating else None,
        }

    async def view(self, fresh=False):
        """None when this portal doesn't run from an installed release. `fresh` asks the channel now."""
        if self.installed() is None:
            return None
        async with self.lock:
            finished = False
            if self.target is not None:
                if self.clock() - self.started < START_GRACE or await self._job_running():
                    return await self._view(True)
                finished = True
            if fresh or self.checked is None or self.clock() - self.checked >= CHECK_EVERY:
                await self._check()
            if finished:
                installed = self.installed()
                if installed != self.target:
                    self.error = f"The update to {self.target} didn't finish. Still on {installed}."
                self.target = None
            return await self._view(False)

    async def start(self):
        if self.installed() is None:
            raise ValueError("This portal doesn't run from an installed release")
        view = await self.view()
        if view["updating"]:
            return view
        if not view["available"]:
            raise ValueError("Already up to date")
        async with self.lock:
            for argv in self._commands()["start"]:
                code, out = await asyncio.to_thread(self.run, argv)
            if code != 0:
                raise ValueError(f"Couldn't start the update{': ' + out.strip() if out.strip() else ''}")
            self.target, self.started, self.error = self.latest, self.clock(), None
            return await self._view(True)
