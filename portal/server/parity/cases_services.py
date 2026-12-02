"""This machine's services (routes/services.ts): the environments command and the release update job.

Both servers run the same fakes: an environments command and stop command in a shared temp dir,
and per side a `bash` link plus a fake `systemctl` on PATH and an installed release under
$XDG_DATA_HOME/nako whose install script prints whatever version the test sets. Nothing real runs.
"""

from __future__ import annotations

import json
import os
import shutil

from harness import Harness

ELSEWHERE = "https://elsewhere.example.test"


def script(path, body):
    path.write_text("#!/bin/bash\n" + body)
    path.chmod(0o755)


def listing(*envs, **extra):
    return json.dumps({"title": "Stacks", "environments": list(envs), **extra})


async def guarded(h: Harness, method, path, **options):
    await h.same(f"401 {method} {path} signed out", method, path, headers=h.headers(cookie=False), **options)
    await h.same(f"401 {method} {path} unknown login", method, path, headers=h.headers(cookie=False, extra={"Cookie": "__Host-portal=nope"}), **options)
    if method == "POST":
        await h.same(f"403 {method} {path} bad origin", method, path, headers=h.headers(origin=ELSEWHERE), **options)
        await h.same(f"403 {method} {path} no origin", method, path, headers=h.headers(origin=None), **options)
    else:
        await h.same(f"HEAD {path}", "HEAD", path, headers=h.headers(origin=None))


async def environments(h: Harness):
    fakes = h.a.root.parent / "fakes"
    fakes.mkdir(exist_ok=True)
    out = fakes / "envs.out"
    # The listing comes from envs.out; "exit N" in envs.fail makes it fail with that code and stderr.
    script(fakes / "envs.sh", f'f="{fakes}/envs.fail"; if [[ -s $f ]]; then read -r code msg < "$f"; [[ -n $msg ]] && echo "$msg" >&2; exit "$code"; fi; printf "%s" "$(<{out})"\n')
    script(fakes / "envs-stop.sh", 'if [[ $1 == gamma ]]; then echo "first line" >&2; echo "gamma would not stop" >&2; exit 3; fi; exit 0\n')
    path = "/api/environments"
    out.write_text(listing(
        {"name": "alpha", "status": "running", "memory": 1024, "detail": "  two   words ", "session": "chat-1", "links": [{"label": "app", "url": "https://alpha.example.test"}, {"url": "ftp://x.example.test"}]},
        {"name": "beta", "status": "stopped"},
        {"name": "gamma", "status": "partial"},
        {"name": "delta", "status": "odd", "memory": -1},
        {"status": "running"},
        links=[{"url": "https://signin.example.test/x"}],
    ))
    await h.same(f"GET {path}", "GET", path, headers=h.headers(origin=None))
    await guarded(h, "GET", path)
    stop = "/api/environments/{}/stop"
    await guarded(h, "POST", stop.format("alpha"))
    await h.same("404 stop a stopped environment", "POST", stop.format("beta"), headers=h.headers())
    await h.same("404 stop an unknown environment", "POST", stop.format("nope"), headers=h.headers())
    await h.same("404 stop an escaped name", "POST", stop.format("al%70ha%20x"), headers=h.headers())
    await h.same("502 stop command fails", "POST", stop.format("gamma"), headers=h.headers())
    await h.same("POST stop a running environment", "POST", stop.format("alpha"), headers=h.headers())
    # Each stop drops the cached listing, and failures aren't cached, so every case below runs the command.
    fails = {
        "not JSON": ("", "{nope"),
        "no environments list": ("", json.dumps({"environments": {}})),
        "a list at the top": ("", "[]"),
        "exit 1 with stderr": ("1 it broke", ""),
        "exit 2 without stderr": ("2", ""),
    }
    for label, (fail, text) in fails.items():
        (fakes / "envs.fail").write_text(fail)
        out.write_text(text)
        await h.same(f"502 GET {path} command {label}", "GET", path, headers=h.headers(origin=None))
    (fakes / "envs.fail").write_text("")
    out.write_text(listing(*({"name": f"e{i}", "status": "running"} for i in range(205))))
    await h.same(f"GET {path} over 200 environments", "GET", path, headers=h.headers(origin=None))


async def release(h: Harness):
    for side in (h.a, h.b):
        os.symlink(shutil.which("bash"), side.root / "bin" / "bash")
        # `systemctl --user is-active` prints the state file; `start` exits with start.code and prints start.out.
        script(side.root / "bin" / "systemctl", f'd="{side.root}/release"; if [[ $2 == start ]]; then printf "%s" "$(<$d/start.out)"; exit "$(<$d/start.code)"; fi; printf "%s\\n" "$(<$d/state)"\n')
        state = side.root / "release"
        state.mkdir()
        (state / "start.out").write_text("")
        (state / "start.code").write_text("0")
        (state / "state").write_text("inactive")
        (state / "latest").write_text("1.2.3")
    path, update = "/api/release", "/api/release/update"
    await h.same(f"404 GET {path} with no installed release", "GET", path, headers=h.headers(origin=None))
    await h.same(f"404 POST {update} with no installed release", "POST", update, headers=h.headers())
    for side in (h.a, h.b):
        current = side.root / "xdg" / "nako" / "current"
        (current / "scripts").mkdir(parents=True)
        (current / "VERSION").write_text("1.2.3\n")
        # No repo= line: the release notes would ask GitHub, so they stay unknown (null).
        script(current / "scripts" / "install.sh", f'echo "checking"; printf "%s\\n" "$(<{side.root}/release/latest)"\n')
    await h.same(f"GET {path} up to date", "GET", path, headers=h.headers(origin=None))
    await guarded(h, "GET", path)
    await guarded(h, "POST", update)
    await h.same(f"409 POST {update} up to date", "POST", update, headers=h.headers())
    for side in (h.a, h.b):
        (side.root / "release" / "latest").write_text("1.3.0")
    await h.same(f"GET {path} cached check", "GET", path, headers=h.headers(origin=None))
    await h.same(f"GET {path}?check=0 still cached", "GET", path + "?check=0", headers=h.headers(origin=None))
    await h.same(f"GET {path}?check=1 newer release", "GET", path + "?check=1", headers=h.headers(origin=None))
    for side in (h.a, h.b):
        (side.root / "release" / "start.code").write_text("1")
        (side.root / "release" / "start.out").write_text("  no user bus  \n")
    await h.same(f"409 POST {update} job won't start", "POST", update, headers=h.headers())
    for side in (h.a, h.b):
        (side.root / "release" / "start.out").write_text("")
    await h.same(f"409 POST {update} job won't start, no output", "POST", update, headers=h.headers())
    for side in (h.a, h.b):
        (side.root / "release" / "start.code").write_text("0")
    await h.same(f"POST {update} starts the job", "POST", update, headers=h.headers())
    await h.same(f"GET {path} while updating", "GET", path, headers=h.headers(origin=None))
    await h.same(f"POST {update} while updating", "POST", update, headers=h.headers())


async def run(h: Harness):
    await environments(h)
    await release(h)
