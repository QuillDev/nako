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

from portal import environments, machine_job, machine_load, machine_ops, release_update  # noqa: E402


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


class Hub:
    connected = False


def run_job(case, base):
    """machine_job.Job and machine_ops.MachineOps with the clock, pid, ids and log stamps injected."""
    clock = Clock()
    stamps = [0]

    def stamp(_fmt):
        stamps[0] += 1
        return f"00:00:{stamps[0]:02d}"

    saved_update = machine_job.UPDATE_TIMEOUT
    saved = machine_job.time.strftime, machine_job.time.time, machine_job.os.getpid, machine_ops.uuid.uuid4
    ids = [0]

    class Id:
        def __init__(self):
            ids[0] += 1
            self.hex = f"{ids[0]:04d}" + "a" * 28

    machine_job.time.strftime = stamp
    machine_job.time.time = clock
    machine_job.os.getpid = lambda: 4242
    machine_ops.uuid.uuid4 = Id
    saved_path = os.environ["PATH"]
    hub = Hub()
    ops = None
    spawned = []
    out = []
    try:
        loop = asyncio.new_event_loop()
        for raw in case["steps"]:
            step = sub(raw, base)
            op = step["op"]
            if "now" in step:
                clock.now = float(step["now"])
            if op == "files":
                put(base, step["files"])
                out.append(None)
            elif op == "text":
                path = Path(step["path"])
                out.append(path.read_bytes().decode("utf-8", "replace") if path.is_file() else None)
            elif op == "parse_version":
                out.append(attempt(lambda step=step: machine_job.parse_version(step["text"])))
            elif op == "version":
                out.append(attempt(lambda step=step: machine_job.hermes_version(step["agent"])))
            elif op == "job":
                out.append(attempt(lambda step=step: machine_job.Job(step["path"]).main()))
            elif op == "ops":
                kwargs = {k: step[k] for k in ("agent", "platform") if k in step}
                # The default clock is bound when the module loads, so it is passed in.
                kwargs["clock"] = clock

                def make(step=step, kwargs=kwargs):
                    nonlocal ops
                    ops = machine_ops.MachineOps(step["data"], step["home"], step.get("hermes"), hub, **kwargs)
                    ops._spawn = lambda: spawned.append(str(ops.job_path))
                    return [ops.hermes, ops.agent, ops.platform, str(ops.job_path)]

                out.append(attempt(make))
            elif op == "path":
                os.environ["PATH"] = step["value"]
                out.append(None)
            elif op == "chmod":
                os.chmod(step["path"], 0o755)
                out.append(None)
            elif op == "patch_timeout":
                machine_job.UPDATE_TIMEOUT = step["value"]
                out.append(None)
            elif op == "connected":
                hub.connected = step["value"]
                out.append(None)
            elif op == "ops_job":
                out.append(attempt(ops.job))
            elif op == "ops_running":
                out.append(attempt(ops.running))
            elif op == "ops_refresh":
                out.append(attempt(lambda: loop.run_until_complete(ops.refresh())))
            elif op == "ops_start":
                out.append(attempt(lambda step=step: loop.run_until_complete(ops.start(step["kind"], step.get("channel")))))
            elif op == "spawned":
                out.append(list(spawned))
            elif op == "task_name":
                out.append(attempt(lambda step=step: machine_ops._task_name(step["home"], step["agent"])))
            else:
                raise SystemExit(f"unknown op {op}")
        for task in asyncio.all_tasks(loop):
            task.cancel()
        loop.close()
    finally:
        os.environ["PATH"] = saved_path
        machine_job.UPDATE_TIMEOUT = saved_update
        machine_job.time.strftime, machine_job.time.time, machine_job.os.getpid, machine_ops.uuid.uuid4 = saved
    consts = [saved_update, machine_job.STEP_TIMEOUT, machine_job.LOG_TAIL, machine_ops.JOB_FILE, list(machine_ops.KINDS), machine_ops.JOB_STALE, machine_ops.UPSTREAM]
    return {"steps": out, "clock_calls": clock.calls, "consts": encode(consts)}


class FakeWorld:
    """The service manager and GitHub as a case scripts them: each command or url answers from a table
    (the last answer repeats), and every call is recorded."""

    def __init__(self):
        self.answers = {}
        self.calls = []

    def run(self, argv):
        key = " ".join(argv)
        self.calls.append(key)
        for prefix, answers in self.answers.items():
            if key.endswith(prefix) or prefix in key:
                answer = answers.pop(0) if len(answers) > 1 else answers[0]
                if answer.get("files"):
                    put(self.base, answer["files"])
                return answer["code"], answer["out"]
        raise AssertionError(key)

    def fetch(self, url):
        self.calls.append(url)
        answer = self.answers.get("fetch", [{"body": {}}])[0]
        if "error" in answer:
            kind, text = answer["error"]
            raise {"OSError": OSError, "ValueError": ValueError, "KeyError": KeyError, "TypeError": TypeError}[kind](text)
        return answer["body"]


def run_release(case, base):
    return asyncio.run(_run_release(case, base))


async def _run_release(case, base):
    clock = Clock()
    world = FakeWorld()
    world.base = base
    update = None
    out = []
    for raw in case["steps"]:
        step = sub(raw, base)
        op = step["op"]
        if "now" in step:
            clock.now = float(step["now"])
        if op == "files":
            put(base, step["files"])
            out.append(None)
        elif op == "answer":
            world.answers[step["key"]] = step["answers"]
            out.append(None)
        elif op == "new":
            update = release_update.ReleaseUpdate(step.get("root", str(base)), run=world.run, fetch=world.fetch, platform=step.get("platform", "linux"), clock=clock)
            out.append(None)
        elif op == "view":
            out.append(await attempt_async(lambda step=step, update=update: update.view(step.get("fresh", False))))
        elif op == "start":
            out.append(await attempt_async(update.start))
        elif op == "calls":
            out.append(list(world.calls))
            world.calls.clear()
        elif op == "ref":
            out.append(attempt(lambda step=step: release_update._ref(step["version"])))
        elif op == "state":
            out.append(encode([update.latest, update.checked, update.error, update.target, update.started]))
        else:
            raise SystemExit(f"unknown op {op}")
    consts = [release_update.CHECK_EVERY, release_update.START_GRACE]
    return {"steps": out, "clock_calls": clock.calls, "consts": encode(consts)}


RUNNERS = {"machine_load": run_load, "environments": run_env, "machine_job": run_job, "release_update": run_release}


def main():
    cases = json.loads(Path(sys.argv[1]).read_text())
    root = Path(sys.argv[2])
    keep = sys.argv[3:] == ["--keep"]
    for i, case in enumerate(cases):
        base = root / str(i)
        if not keep:
            shutil.rmtree(base, ignore_errors=True)
        base.mkdir(parents=True, exist_ok=True)
        result = {"case": case["name"], **RUNNERS[case["module"]](case, base)}
        sys.stdout.write(json.dumps(result, separators=(",", ":")) + "\n")


if __name__ == "__main__":
    main()
