"""Looking after this machine's Hermes from its portal server: its version, restarting its gateway,
and updating it.

The server outlives the gateway, so it's the one part of a machine that can still act when the
gateway is down.
Restarts and updates run as a detached job (`machine_job.py`), so they finish even if the gateway
they stop, or a server replaced by an updated plugin, goes away under them.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import subprocess
import sys
import time
import uuid
from pathlib import Path

from .machine_job import hermes_version

log = logging.getLogger("hermes.portal")

JOB_FILE = "mesh-job.json"
JOB_SCRIPT = Path(__file__).resolve().parent / "machine_job.py"
KINDS = ("restart", "start", "update")
# A job that never wrote a result this long after it started is taken as dead.
JOB_STALE = 45 * 60
UPSTREAM = "hermes"


def _task_name(home, agent=UPSTREAM):
    """The Windows scheduled task the agent installs for this home's gateway."""
    home = Path(home)
    task = f"{agent.capitalize()}_Gateway"
    if home.parent.name == "profiles":
        return f"{task}_{home.name}"
    return task


def _platform():
    return "windows" if os.name == "nt" else "posix"


class MachineOps:
    """`hub` is this server's own hub (its `connected` says whether a gateway is dialed in).
    `hermes` is the command that runs the agent here (argv), or None when it wasn't found.
    `agent` is what that agent calls itself."""

    def __init__(self, data, home, hermes, hub, *, agent=UPSTREAM, python=None, platform=None, clock=time.time):
        self.data = Path(data)
        self.home = Path(home)
        self.hermes = list(hermes) if hermes else None
        self.agent = agent or UPSTREAM
        self.hub = hub
        self.python = python or sys.executable
        self.platform = platform or _platform()
        self.clock = clock
        self.info = None
        self._waiting = None

    # Version

    async def refresh(self):
        if self.hermes is None:
            return None
        info = await asyncio.to_thread(hermes_version, self.hermes)
        if info is not None:
            self.info = info
        return self.info

    # Jobs

    @property
    def job_path(self):
        return self.data / JOB_FILE

    def _read_job(self):
        try:
            return json.loads(self.job_path.read_text())
        except (OSError, ValueError):
            return None

    def running(self):
        job = self._read_job()
        return bool(job) and job.get("status") in ("starting", "running") and self.clock() - (job.get("started_at") or 0) < JOB_STALE

    def job(self):
        """The last restart or update and how it went, with whether the gateway is up now."""
        job = self._read_job()
        if job is None:
            return {"job": None, "gateway": bool(self.hub.connected), "hermes": self.info}
        status = job.get("status")
        if status in ("starting", "running") and self.clock() - (job.get("started_at") or 0) >= JOB_STALE:
            status = "lost"
        view = {k: job.get(k) for k in ("id", "kind", "channel", "step", "old", "new", "update_exit", "started_gateway", "started_at", "finished_at", "log_tail")}
        if status in ("starting", "running"):
            try:
                view["log_tail"] = Path(job["log"]).read_text(encoding="utf-8", errors="replace")[-2000:]
            except (OSError, KeyError):
                pass
        return {"job": {**view, "status": status}, "gateway": bool(self.hub.connected), "hermes": self.info}

    async def start(self, kind, channel=None):
        if kind not in KINDS:
            raise ValueError(f"unknown job {kind!r}")
        if self.hermes is None:
            raise ValueError(f"Can't find the {self.agent} command on this machine")
        if channel is not None and not (isinstance(channel, str) and channel.replace("-", "").replace(".", "").isalnum() and len(channel) < 40):
            raise ValueError("bad channel name")
        if self.running():
            current = self._read_job() or {}
            raise ValueError(f"A {current.get('kind')} is already running here (started {int(self.clock() - current.get('started_at', 0))}s ago)")
        self.data.mkdir(parents=True, exist_ok=True)
        job_id = uuid.uuid4().hex[:12]
        log_path = self.data / f"mesh-job-{kind}.log"
        log_path.write_text("")
        state = {
            "id": job_id,
            "kind": kind,
            "channel": channel,
            "status": "starting",
            "step": "starting",
            "started_at": self.clock(),
            "hermes": self.hermes,
            "platform": self.platform,
            "task": _task_name(self.home, self.agent),
            "log": str(log_path),
        }
        temp = self.job_path.with_suffix(".tmp")
        temp.write_text(json.dumps(state, indent=2))
        os.replace(temp, self.job_path)
        await asyncio.to_thread(self._spawn)
        log.info("portal: started a %s job (%s)", kind, job_id)
        if self._waiting is None or self._waiting.done():
            self._waiting = asyncio.get_running_loop().create_task(self._until_done(job_id))
        return self.job()

    def _spawn(self):
        command = [self.python, "-I", str(JOB_SCRIPT), str(self.job_path)]
        with open(self.data / "mesh-job.out", "ab") as out:
            if os.name == "nt":
                flags = subprocess.DETACHED_PROCESS | subprocess.CREATE_NEW_PROCESS_GROUP | subprocess.CREATE_NO_WINDOW
                subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=out, stderr=subprocess.STDOUT, creationflags=flags, close_fds=True)
            else:
                subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=out, stderr=subprocess.STDOUT, start_new_session=True, close_fds=True)

    async def _until_done(self, job_id):
        while True:
            await asyncio.sleep(1)
            job = self._read_job() or {}
            if job.get("id") != job_id or not self.running():
                break
        await self.refresh()

    # The gateway

    def gateway_changed(self, connected):
        """The gateway connected: read the version it brought."""
        if connected:
            asyncio.get_running_loop().create_task(self.refresh())
