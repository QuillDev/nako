"""Public miscellaneous routes through the two listeners; misc_driver.py supplies fake /proc and voice HTTP."""

import json

from harness import CHAT, Store


async def run(h):
    # Model and sign-off read the current selection and catalog concurrently. Compare that
    # request's link frames without requiring a thread scheduling order, then leave the
    # shared log as it was for the secrets tests (which compare the whole log in order).
    async def same(name, method, path, **kwargs):
        mark = {side.name: len(side.frames) for side in (h.a, h.b)}
        answers = await h.same(name, method, path, **kwargs)
        frames = []
        for side in (h.a, h.b):
            start = mark[side.name]
            frames.append(sorted(map(repr, side.frames[start:])))
            del side.frames[start:]
        h.result(f"{name}: agent link frames", [] if frames[0] == frames[1] else [
            f"python {frames[0]!r:.500} | front {frames[1]!r:.500}",
        ])
        return answers

    model, signoff, prs, load = "/api/model", "/api/signoff", "/api/prs", "/api/machine-load"
    meta = f"/api/sessions/{CHAT}/meta"
    valid_writes = [
        (model, {"effort": "high"}),
        (signoff, {"on": False}),
        (meta, {"summary": "check logs"}),
    ]
    for path in (model, signoff, prs, load):
        await same(f"misc {path} signed out", "GET", path, headers=h.headers(cookie=False))
    for path, body in valid_writes:
        await same(f"misc POST {path} signed out", "POST", path, headers=h.headers(cookie=False), json=body)
        await same(f"misc POST {path} wrong origin", "POST", path,
                     headers=h.headers(origin="https://elsewhere.example.test"), json=body)

    # Signed-in PR/machine results with a stable collector and /proc fixture are in misc_driver.py.
    # The main harness's clocks and real /proc counters are not stable across requests.
    for path in (model, signoff):
        await same(f"misc GET {path}", "GET", path, headers=h.headers(origin=None))
        await same(f"misc HEAD {path}", "HEAD", path, headers=h.headers(origin=None))
    await same("misc picks a profile model", "POST", model, headers=h.headers(),
                 json={"provider": "big", "model": "large", "effort": "high"})
    await same("misc profile model readback", "GET", model, headers=h.headers())
    await same("misc refuses an unknown profile model", "POST", model, headers=h.headers(),
                 json={"provider": "big", "model": "missing"})
    await same("misc sign-off saves toggle before refusing model", "POST", signoff, headers=h.headers(),
                 json={"on": False, "provider": "fast", "model": "missing"})
    await same("misc sign-off reads back refused write's toggle", "GET", signoff, headers=h.headers())
    await same("misc re-enables sign-off and changes its model", "POST", signoff, headers=h.headers(),
                 json={"on": True, "provider": "fast", "model": "small"})
    await same("misc public thread records metadata", "POST", meta, headers=h.headers(),
                 json={"task_state": "waiting", "summary": "Check logs"})
    answers = await same("misc public thread partial edit", "POST", meta, headers=h.headers(),
                           json={"summary": "Checked logs"})
    h.result("misc public thread retains state during partial edit", [] if all(
        status == 200 and json.loads(body)["task_state"] == "waiting" for status, _, body in answers
    ) else ["expected waiting metadata"])
    await same("misc public thread rejects a list", "POST", meta, headers=h.headers(), json=[])
    for side in (h.a, h.b):
        store = Store(side.data / "portal.db")
        try:
            store.set_thread_meta(side.fake.chat_of(CHAT), task_state=None, summary="", links=[])
        finally:
            store.db.close()
        side.fake.profile_models.pop(side.fake.profile, None)
        side.fake.sign_off_route = {"provider": "auto", "model": ""}
