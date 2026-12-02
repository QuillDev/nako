"""Runs machine parity cases through the real Python portal modules and prints one JSON line per case.

    portal/.venv/bin/python -I driver.py <cases.json> <root>

Each case runs in <root>/<index>; the Bun side (machine.test.ts) runs the same cases in the same
directories afterwards and compares the lines as text. Values are tagged so nothing is lost on the
way: ints are {"int": str}, floats {"float": repr}. An exception is {"error": [class name, str()]}.
"""

import asyncio
import json
import os
import shutil
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / "dashboard"))

from portal import environments, machine_load  # noqa: E402


def encode(value):
    if isinstance(value, bool) or value is None or isinstance(value, str):
        return value
    if isinstance(value, int):
        return {"int": str(value)}
    if isinstance(value, float):
        return {"float": repr(value)}
    if isinstance(value, dict):
        return {k: encode(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [encode(v) for v in value]
    raise TypeError(f"can't encode {type(value).__name__}")


def put(base, files):
    """Write, replace or remove the files a step names. A str is text, {"hex"} bytes, {"dir"} a folder, None removes."""
    for name, spec in files.items():
        path = base / name
        if path.is_dir() and not path.is_symlink():
            shutil.rmtree(path)
        elif path.exists() or path.is_symlink():
            path.unlink()
        if spec is None:
            continue
        path.parent.mkdir(parents=True, exist_ok=True)
        if isinstance(spec, str):
            path.write_bytes(spec.encode("utf-8", "surrogatepass"))
        elif "hex" in spec:
            path.write_bytes(bytes.fromhex(spec["hex"]))
        elif "dir" in spec:
            path.mkdir()


def attempt(call):
    try:
        return {"ok": encode(call())}
    except Exception as error:  # noqa: BLE001 - the class and message are what's compared
        return {"error": [type(error).__name__, str(error)]}


class Clock:
    def __init__(self):
        self.now = 0.0
        self.calls = 0

    def __call__(self):
        self.calls += 1
        return self.now


def run_load(case, base):
    clock = Clock()
    load = None
    out = []
    for step in case["steps"]:
        op = step["op"]
        if "now" in step:
            # time.monotonic() gives a float; JSON would hand a whole number over as an int.
            clock.now = float(step["now"])
        if op == "files":
            put(base, step["files"])
            out.append(None)
        elif op == "new":
            kwargs = {"window": step["window"]} if "window" in step else {}
            proc = str(base / step.get("proc", "proc"))

            def make(proc=proc, kwargs=kwargs):
                nonlocal load
                load = machine_load.MachineLoad(proc, clock=clock, **kwargs)
                return load.available

            out.append(attempt(make))
        elif op == "available":
            out.append(attempt(lambda: load.available))
        elif op == "read":
            out.append(attempt(lambda: load.read()))
        elif op == "samples":
            out.append(attempt(lambda: [list(s) for s in load.samples]))
        else:
            raise SystemExit(f"unknown op {op}")
    return {"steps": out, "clock_calls": clock.calls, "consts": encode([machine_load.WARN_AT, machine_load.WINDOW])}


def sub(value, base):
    """$BASE is the case's folder, $PY the Python running this driver."""
    if isinstance(value, str):
        return value.replace("$BASE", str(base)).replace("$PY", sys.executable)
    if isinstance(value, list):
        return [sub(v, base) for v in value]
    if isinstance(value, dict):
        return {k: sub(v, base) for k, v in value.items()}
    return value


async def attempt_async(make):
    try:
        return {"ok": encode(await make())}
    except Exception as error:  # noqa: BLE001 - the class and message are what's compared
        return {"error": [type(error).__name__, str(error)]}


async def wait_file(path):
    for _ in range(500):
        if os.path.exists(path):
            return True
        await asyncio.sleep(0.02)
    return False


def run_env(case, base):
    return asyncio.run(_run_env(case, base))


async def _run_env(case, base):
    clock = Clock()
    env = None
    tasks = {}
    out = []

    async def call(step):
        nonlocal env
        op = step["op"]
        if op == "new":
            # Seconds are floats in the real server (the defaults); JSON would hand a whole number over as an int.
            kwargs = {k: float(step[k]) for k in ("ttl", "timeout", "stop_timeout") if k in step}
            if "stop_command" in step:
                kwargs["stop_command"] = step["stop_command"]

            async def make():
                nonlocal env
                env = environments.Environments(step["command"], clock=clock, **kwargs)
                return [env.args, env.stop_args, env.ttl, env.timeout, env.stop_timeout]

            return await attempt_async(make)
        if op == "read":
            return await attempt_async(lambda: env.read())
        if op == "stop":
            return await attempt_async(lambda: env.stop(step["name"]))
        if op == "parse":
            return await attempt_async(lambda: asyncio.sleep(0, environments.parse(step["raw"])))
        if op == "exec":
            return await attempt_async(lambda: environments._exec(step["argv"], float(step["timeout"])))
        raise SystemExit(f"unknown op {op}")

    for raw in case["steps"]:
        step = sub(raw, base)
        op = step["op"]
        if "now" in step:
            clock.now = float(step["now"])
        if op == "files":
            put(base, step["files"])
            out.append(None)
        elif op == "start":
            tasks[step["id"]] = asyncio.ensure_future(call(step["call"]))
            await asyncio.sleep(0)
            out.append(None)
        elif op == "await":
            out.append(await tasks.pop(step["id"]))
        elif op == "wait_file":
            out.append(await wait_file(step["path"]))
        elif op == "text":
            path = Path(step["path"])
            out.append(path.read_text() if path.exists() else None)
        elif op == "state":
            out.append(encode([env.cached is None, env.generation, env.running is None]))
        else:
            out.append(await call(step))
    return {"steps": out, "clock_calls": clock.calls, "consts": encode([environments.MAX_ITEMS, environments.MAX_LINKS, list(environments.STATUSES)])}


RUNNERS = {"machine_load": run_load, "environments": run_env}


def main():
    cases = json.loads(Path(sys.argv[1]).read_text())
    root = Path(sys.argv[2])
    for i, case in enumerate(cases):
        base = root / str(i)
        shutil.rmtree(base, ignore_errors=True)
        base.mkdir(parents=True)
        result = {"case": case["name"], **RUNNERS[case["module"]](case, base)}
        sys.stdout.write(json.dumps(result, separators=(",", ":")) + "\n")


if __name__ == "__main__":
    main()
