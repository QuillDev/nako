"""This machine's gateway restarted or updated by its own portal server (`machine_ops.MachineOps`)."""

from __future__ import annotations

import json
import os
import sys
from pathlib import Path

import pytest
from conftest import LOCAL_TOKEN, SERVER_CODE, until
from portal.machine_ops import MachineOps


@pytest.fixture
def fake_hermes(tmp_path, monkeypatch, world):
    """This machine's Hermes as the portal server drives it: v0.22.2 installed, v0.22.5 available."""
    state = tmp_path / "fake-hermes"
    state.mkdir()
    (state / "version").write_text(json.dumps({"version": "v0.22.2", "date": "2026.9.1", "channel": "stable", "commit": "1111aaaa2222"}))
    (state / "next").write_text(json.dumps({"version": "v0.22.5", "date": "2026.9.24", "channel": "stable", "commit": "3333bbbb4444"}))
    script = Path(__file__).with_name("fake_machine.py")
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    schtasks = bin_dir / "schtasks"
    schtasks.write_text(f'#!/bin/sh\nexec "{sys.executable}" "{script}" schtasks "$@"\n')
    schtasks.chmod(0o755)
    monkeypatch.setenv("PATH", f"{bin_dir}{os.pathsep}{os.environ.get('PATH', '')}")
    monkeypatch.setenv("FAKE_HERMES_DIR", str(state))
    monkeypatch.setenv("FAKE_HERMES_TOKEN", LOCAL_TOKEN)
    monkeypatch.setenv("FAKE_HERMES_CODE", SERVER_CODE)
    monkeypatch.setenv("FAKE_HERMES_LINK", str(world.local.make_url("/gateway")))
    yield [sys.executable, str(script), "hermes"]
    try:
        os.kill(int((state / "gateway.pid").read_text()), 15)
    except (OSError, ValueError):
        pass


async def _finished(ops):
    await until(lambda: ops.job()["job"]["status"] not in ("starting", "running") and ops.job()["gateway"], timeout=20)
    return ops.job()


async def test_an_update_installs_the_new_version_and_brings_the_gateway_back(world, fake_hermes, tmp_path):
    ops = MachineOps(tmp_path / "data", tmp_path / "home", fake_hermes, world.hub, python=sys.executable, platform="posix")
    assert (await ops.refresh())["version"] == "v0.22.2"
    # The update stops the gateway on its way, like the gateway the user lost.
    await world.gateway.stop(world.hub)
    await ops.start("update")
    state = await _finished(ops)
    job = state["job"]
    assert job["status"] == "done"
    assert (job["old"]["version"], job["new"]["version"]) == ("v0.22.2", "v0.22.5")
    assert "Updating Hermes Agent v0.22.2 -> v0.22.5" in job["log_tail"]
    await until(lambda: (ops.info or {}).get("commit") == "3333bbbb4444")


async def test_a_restart_on_windows_brings_a_dead_gateway_back_through_its_scheduled_task(world, fake_hermes, tmp_path, monkeypatch):
    # On Windows the gateway may only start through its scheduled task: a direct start fails here.
    monkeypatch.setenv("FAKE_HERMES_NO_DIRECT", "1")
    ops = MachineOps(tmp_path / "data", tmp_path / "home", fake_hermes, world.hub, python=sys.executable, platform="windows")
    await world.gateway.stop(world.hub)
    await ops.start("restart")
    state = await _finished(ops)
    assert state["job"]["status"] == "done"
