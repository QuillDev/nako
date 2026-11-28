import asyncio

import aiohttp
import pytest
from conftest import ORIGIN, ROOT, Authenticator, next_message, until

pytestmark = pytest.mark.asyncio


async def test_a_setup_link_makes_one_passkey_and_only_that_passkey_signs_in(world):
    signed_out = await world.http.get(world.url("/api/sessions"))
    assert signed_out.status == 401

    used = world.store.new_setup_link()
    options = await (await world.post("/api/register/options", {"setup": used})).json()
    phone = Authenticator()
    finished = await world.post(
        "/api/register/finish", {"challenge_id": options["challenge_id"], "credential": phone.create(options)}
    )
    assert finished.status == 200
    assert (await world.http.get(world.url("/api/sessions"))).status == 200

    # The link is spent: a stranger holding it gets nothing.
    stranger = await world.http.post(world.url("/api/logout"), headers={"Origin": ORIGIN})
    assert stranger.status == 200
    reuse = await world.post("/api/register/options", {"setup": used})
    assert reuse.status == 403
    assert len(world.store.credentials()) == 1

    # Signing back in with the registered passkey works; an unknown passkey doesn't.
    for authenticator, status in ((Authenticator(), 403), (phone, 200)):
        options = await (await world.post("/api/login/options")).json()
        response = await world.post(
            "/api/login/finish", {"challenge_id": options["challenge_id"], "credential": authenticator.get(options)}
        )
        assert response.status == status
    assert (await world.http.get(world.url("/api/sessions"))).status == 200


async def test_forged_sign_ins_are_refused(world):
    phone = await world.sign_up()
    await world.post("/api/logout")

    # A replayed counter (a cloned key), a ceremony run on another site, and a stale challenge.
    options = await (await world.post("/api/login/options")).json()
    cloned = await world.post(
        "/api/login/finish", {"challenge_id": options["challenge_id"], "credential": phone.get(options, count=1)}
    )
    assert cloned.status == 400

    setup = world.store.new_setup_link()
    options = await (await world.post("/api/register/options", {"setup": setup})).json()
    phished = await world.post(
        "/api/register/finish",
        {"challenge_id": options["challenge_id"], "credential": Authenticator().create(options, origin="https://evil.test")},
    )
    assert phished.status == 400
    assert world.store.setup_link_valid(setup)

    options = await (await world.post("/api/login/options")).json()
    first = await world.post("/api/login/finish", {"challenge_id": options["challenge_id"], "credential": phone.get(options)})
    replay = await world.post("/api/login/finish", {"challenge_id": options["challenge_id"], "credential": phone.get(options)})
    assert (first.status, replay.status) == (200, 400)
    assert len(world.store.credentials()) == 1


async def test_writes_from_another_site_are_refused_even_when_signed_in(world):
    await world.sign_up()
    world.hermes.add_session("20261024_010101_aaaaaa", "build the thing")
    forged = await world.post(
        "/api/sessions/20261024_010101_aaaaaa/archive", {"archived": True}, origin="https://evil.test"
    )
    assert forged.status == 403
    assert not world.hermes.sessions["20261024_010101_aaaaaa"].get("archived")
    with pytest.raises(aiohttp.WSServerHandshakeError) as refused:
        await world.http.ws_connect(world.url("/ws"), headers={"Origin": "https://evil.test"})
    assert refused.value.status == 403


async def test_stale_origin_can_sign_out_and_learns_where_the_portal_moved(world):
    sid = world.hermes.add_session("20261024_010102_bbbbbb", "domain switch")
    await world.sign_up()

    me = await (await world.http.get(world.url("/api/me"))).json()
    assert me["origin"] == ORIGIN

    stale = {"Host": "old.portal.test", "Origin": "http://old.portal.test"}
    blocked = await world.http.post(world.url(f"/api/sessions/{sid}/archive"), json={"archived": True}, headers=stale)
    assert blocked.status == 403
    assert (await blocked.json())["origin"] == ORIGIN
    assert not world.hermes.sessions[sid].get("archived")
    with pytest.raises(aiohttp.WSServerHandshakeError) as refused:
        await world.http.ws_connect(world.url("/ws"), headers=stale)
    assert refused.value.status == 403

    # Cross-site logout is still blocked even when aimed at the old host.
    forged_logout = await world.http.post(
        world.url("/api/logout"), headers={"Host": "old.portal.test", "Origin": "https://evil.test"}
    )
    assert forged_logout.status == 403
    assert (await forged_logout.json()) == {"error": "bad origin"}
    assert (await world.http.get(world.url("/api/sessions"))).status == 200

    # Same-origin logout from the stale host works and revokes the session.
    signed_out = await world.http.post(world.url("/api/logout"), headers=stale)
    assert signed_out.status == 200
    assert (await world.http.get(world.url("/api/sessions"))).status == 401


async def test_https_logout_deletes_host_cookie_with_secure_attribute(world):
    from aiohttp.test_utils import TestServer
    from portal.server import Portal

    portal = Portal(world.hub, world.store, origin="https://portal.test", web_root=ROOT / "dashboard" / "web")
    server = TestServer(portal.app())
    await server.start_server()
    try:
        async with aiohttp.ClientSession() as http:
            response = await http.post(
                str(server.make_url("/api/logout")),
                headers={"Host": "old.portal.test", "Origin": "https://old.portal.test"},
            )
            assert response.status == 200
            set_cookie = response.headers.get("Set-Cookie", "")
            assert "__Host-portal=" in set_cookie
            assert "Max-Age=0" in set_cookie
            assert "Secure" in set_cookie
    finally:
        await server.close()


async def test_a_multi_line_message_is_saved_with_the_line_breaks_it_was_typed_with(world):
    sid = world.hermes.add_session("20261024_030303_cccccc", "plans")
    await world.sign_up()
    # Browsers send every line break in a form field as \r\n.
    sent = await world.http.post(world.url(f"/api/sessions/{sid}/messages"), data={"text": "merge it\r\n\r\ndon't hand over"}, headers={"Origin": ORIGIN})
    assert sent.status == 200
    assert world.hermes.received[-1][1] == "merge it\n\ndon't hand over"
    opened = await (await world.http.get(world.url(f"/api/sessions/{sid}"))).json()
    assert [m["text"] for m in opened["messages"] if m["role"] == "user"] == ["merge it\n\ndon't hand over"]


async def test_a_message_goes_to_the_gateway_and_its_reply_streams_back(world):
    sid = world.hermes.add_session(
        "20261024_020202_bbbbbb", "fix the build", messages=[("user", "why is ci red"), ("assistant", "lint failed")]
    )
    await world.sign_up()

    listed = await (await world.http.get(world.url("/api/sessions"))).json()
    assert [row["id"] for row in listed] == [sid]
    opened = await (await world.http.get(world.url(f"/api/sessions/{sid}"))).json()
    assert [(m["role"], m["text"]) for m in opened["messages"]] == [("user", "why is ci red"), ("assistant", "lint failed")]

    ws = await world.http.ws_connect(world.url("/ws"), headers={"Origin": ORIGIN})
    await ws.send_json({"watch": sid})
    await asyncio.sleep(0.05)
    sent = await world.http.post(world.url(f"/api/sessions/{sid}/messages"), data={"text": "ship it"}, headers={"Origin": ORIGIN})
    assert sent.status == 200
    assert world.hermes.received == [(f"chat-{sid}", "ship it", [])]

    await next_message(ws, lambda m: m.get("type") == "message.start")
    shown = await next_message(ws, lambda m: m.get("type") == "gateway.message")
    assert (shown["session"], shown["payload"]["text"]) == (sid, "hello from hermes")
    await next_message(ws, lambda m: m.get("type") == "message.complete")
    texts = [row["text"] for row in world.hermes.sessions[sid]["rows"]]
    assert texts[-2:] == ["ship it", "hello from hermes"]
    # A finished reply says so with its start, on push and on every open socket.
    assert [alert[2] for alert in world.alerts] == ["hello from hermes"]
    listed = await (await world.http.get(world.url("/api/sessions"))).json()
    assert listed[0]["status"] == "done"
    await ws.close()


async def test_no_alert_for_a_chat_open_in_front_of_you(world):
    sid = world.hermes.add_session("20261024_030303_cccccc", "ci")
    other = world.hermes.add_session("20261024_040404_dddddd", "plans")
    await world.sign_up()
    ws = await world.http.ws_connect(world.url("/ws"), headers={"Origin": ORIGIN})

    async def reply_in(session):
        # Another tab that only listens (never in front of you) sees the turn end.
        listener = await world.http.ws_connect(world.url("/ws"), headers={"Origin": ORIGIN})
        await listener.send_json({"watch": session})
        await asyncio.sleep(0.05)
        await world.http.post(world.url(f"/api/sessions/{session}/messages"), data={"text": "go"}, headers={"Origin": ORIGIN})
        await next_message(listener, lambda m: m.get("session") == session and m.get("type") == "message.complete")
        await listener.close()

    await ws.send_json({"watch": sid, "looking": True})
    await asyncio.sleep(0.05)
    await reply_in(sid)
    assert world.alerts == []

    # Looking away from the page brings alerts back.
    await ws.send_json({"looking": False})
    await asyncio.sleep(0.05)
    await reply_in(sid)
    assert [alert[0] for alert in world.alerts] == [sid]

    # So does a reply in a chat you aren't showing, even with the page in front of you.
    await ws.send_json({"watch": other, "looking": True})
    await asyncio.sleep(0.05)
    await reply_in(sid)
    assert [alert[0] for alert in world.alerts] == [sid, sid]

    # Closing the page closes its view too.
    await ws.close()
    await asyncio.sleep(0.05)
    ws = await world.http.ws_connect(world.url("/ws"), headers={"Origin": ORIGIN})
    await ws.send_json({"watch": other})
    await asyncio.sleep(0.05)
    await reply_in(other)
    assert [alert[0] for alert in world.alerts] == [sid, sid, other]
    await ws.close()


async def test_a_new_portal_chat_is_a_new_gateway_thread(world):
    await world.sign_up()
    created = await world.http.post(world.url("/api/sessions"), data={"text": "plan my week"}, headers={"Origin": ORIGIN})
    assert created.status == 200
    session = (await created.json())["session"]
    stored = world.hermes.sessions[session]
    assert stored["rows"][0]["text"] == "plan my week"
    # Each new chat is its own thread; the gateway names it after the first answer.
    assert world.hermes.received[0][0] == stored["chat"]
    assert stored["title"] == ""


async def test_the_chat_list_picks_up_a_title_the_gateway_gave_a_chat_after_it_was_listed(world):
    session = world.hermes.add_session("20261025_050505_eeeeee", "")
    await world.sign_up()
    listed = await (await world.http.get(world.url("/api/sessions"))).json()
    assert [r["title"] for r in listed if r["id"] == session] == ["untitled"]
    ws = await world.http.ws_connect(world.url("/ws"), headers={"Origin": ORIGIN})
    await asyncio.sleep(0.05)

    world.hermes.set_title(session, "Plan the week")
    opened = await (await world.http.get(world.url(f"/api/sessions/{session}"))).json()
    assert opened["title"] == "Plan the week"
    await next_message(ws, lambda m: m.get("kind") == "sessions.changed")
    listed = await (await world.http.get(world.url("/api/sessions"))).json()
    assert [r["title"] for r in listed if r["id"] == session] == ["Plan the week"]
    await ws.close()


async def test_a_post_outside_a_turn_lands_in_the_chat_and_alerts(world):
    inbox = world.hermes.add_session("20261024_040404_dddddd", "Notifications", chat="inbox")
    await world.sign_up()
    ws = await world.http.ws_connect(world.url("/ws"), headers={"Origin": ORIGIN})
    await ws.send_json({"watch": inbox})
    await asyncio.sleep(0.05)

    await world.hermes.post(inbox, "[Cron delivery: build watch]\nci went red")
    shown = await next_message(ws, lambda m: m.get("type") == "gateway.message")
    assert shown["payload"]["text"] == "[Cron delivery: build watch]\nci went red"
    await next_message(ws, lambda m: m.get("type") == "message.complete")
    await next_message(ws, lambda m: m.get("kind") == "sessions.changed")
    assert [alert[2] for alert in world.alerts] == ["[Cron delivery: build watch] ci went red"]
    await ws.close()


async def test_approvals_are_answered_from_the_portal(world):
    sid = world.hermes.add_session("20261024_040404_dddddd", "cleanup")
    world.hermes.ask_approval = True
    await world.sign_up()
    ws = await world.http.ws_connect(world.url("/ws"), headers={"Origin": ORIGIN})
    await world.http.get(world.url(f"/api/sessions/{sid}"))
    await ws.send_json({"watch": sid})
    await asyncio.sleep(0.05)
    await world.http.post(world.url(f"/api/sessions/{sid}/messages"), data={"text": "clean up"}, headers={"Origin": ORIGIN})

    card = await next_message(ws, lambda m: m.get("kind") == "request")
    assert card["request"]["params"]["command"] == "rm -rf build"
    assert ("needs your ok" in [alert[2] for alert in world.alerts])

    bogus = await world.post("/api/requests/req-1", {"result": {"choice": "always"}})
    assert bogus.status == 400
    assert world.hermes.answers == []

    answered = await world.post("/api/requests/req-1", {"result": {"choice": "once"}})
    assert answered.status == 200
    assert world.hermes.answers == [{"id": "req-1", "private": {"session_key": f"key-chat-{sid}"}, "result": {"choice": "once"}}]
    closed = await next_message(ws, lambda m: m.get("kind") == "request.closed")
    assert closed["id"] == "req-1"
    again = await world.post("/api/requests/req-1", {"result": {"choice": "once"}})
    assert again.status == 400
    await ws.close()


async def test_only_files_the_agent_delivered_can_be_downloaded(world, tmp_path):
    report = tmp_path / "report.txt"
    report.write_text("quarterly numbers")
    secret = tmp_path / "secret.txt"
    secret.write_text("do not leak")
    sid = world.hermes.add_session(
        "20261024_050505_eeeeee",
        "report",
        messages=[("user", f"is {secret} there?"), ("assistant", f"here you go\nMEDIA:{report}\nalso see {secret}")],
    )
    await world.sign_up()

    delivered = await world.http.get(world.url("/api/file"), params={"session": sid, "path": str(report)})
    assert (delivered.status, await delivered.text()) == (200, "quarterly numbers")
    # The browser keeps it for this signed-in user instead of fetching it every time the chat opens.
    assert delivered.headers["Cache-Control"] == "private, max-age=86400"
    for path in (secret, "/etc/passwd"):
        refused = await world.http.get(world.url("/api/file"), params={"session": sid, "path": str(path)})
        assert refused.status == 404


async def test_a_file_a_newer_reply_delivers_opens_right_after_an_older_one(world, tmp_path):
    first, second = tmp_path / "first.png", tmp_path / "second.png"
    for path in (first, second):
        path.write_bytes(b"x")
    sid = world.hermes.add_session("20261024_050505_ababab", "charts", messages=[("assistant", f"MEDIA:{first}")])
    await world.sign_up()

    async def status(path):
        return (await world.http.get(world.url("/api/file"), params={"session": sid, "path": str(path)})).status

    assert (await status(first), await status(second)) == (200, 404)
    world.hermes._row(sid, "assistant", f"and another MEDIA:{second}")
    assert (await status(second), await status(first)) == (200, 200)


async def test_a_delivered_picture_opens_in_place_and_saves_under_its_name_on_download(world, tmp_path):
    logo = tmp_path / "logo 640.png"
    logo.write_bytes(b"png")
    sid = world.hermes.add_session("20261024_050505_acacac", "logo", messages=[("assistant", f"here you go\nMEDIA:{logo}")])
    await world.sign_up()

    async def get(**extra):
        response = await world.http.get(world.url("/api/file"), params={"session": sid, "path": str(logo), **extra})
        return response.status, response.headers["Content-Disposition"], await response.read()

    shown = await get()
    saved = await get(download="1")
    assert shown[0] == saved[0] == 200 and shown[2] == saved[2] == b"png"
    assert shown[1].startswith("inline;")
    assert saved[1] == "attachment; filename=\"logo 640.png\"; filename*=UTF-8''logo%20640.png"


async def test_a_delivered_html_file_opens_inline_in_sandbox_and_downloads_as_attachment(world, tmp_path):
    page = tmp_path / "receipt.html"
    page.write_text("<!doctype html><h1>Order #42</h1><script>document.title='ok'</script>", encoding="utf-8")
    gone = tmp_path / "gone.html"
    sid = world.hermes.add_session(
        "20261024_050505_adadad",
        "email preview",
        messages=[("assistant", f"here is the rendered email\nMEDIA:{page}\nMEDIA:{gone}")],
    )
    await world.sign_up()

    shown = await world.http.get(world.url("/api/file"), params={"session": sid, "path": str(page)})
    assert shown.status == 200
    assert shown.headers["Content-Type"] == "text/html; charset=utf-8"
    assert shown.headers["Content-Disposition"].startswith("inline;")
    csp = shown.headers["Content-Security-Policy"]
    assert "sandbox" in csp and "allow-scripts" in csp and "allow-same-origin" not in csp
    assert "frame-ancestors 'self'" in csp
    assert "Order #42" in await shown.text()

    saved = await world.http.get(world.url("/api/file"), params={"session": sid, "path": str(page), "download": "1"})
    assert saved.status == 200
    assert saved.headers["Content-Disposition"].startswith("attachment;")

    head_ok = await world.http.head(world.url("/api/file"), params={"session": sid, "path": str(page)})
    head_gone = await world.http.head(world.url("/api/file"), params={"session": sid, "path": str(gone)})
    assert (head_ok.status, head_gone.status) == (200, 404)


async def test_built_files_are_kept_by_the_browser_and_the_page_is_always_checked(world):
    built = next((ROOT / "dashboard" / "web" / "assets").iterdir()).name
    asset = await world.http.get(world.url(f"/assets/{built}"))
    assert (asset.status, asset.headers["Cache-Control"]) == (200, "public, max-age=31536000, immutable")
    # The page and the service worker name the current build, so they're checked on every load.
    for path in ("/", "/sw.js", "/c/some-chat"):
        assert (await world.http.get(world.url(path))).headers["Cache-Control"] == "no-cache", path
    # The head's scripts run from the copy the browser has while it checks for a newer one.
    for path in ("/theme.js", "/early.js"):
        response = await world.http.get(world.url(path))
        assert (response.status, response.headers["Cache-Control"]) == (200, "max-age=0, stale-while-revalidate=604800"), path


async def test_a_tab_hears_live_events_only_for_the_chat_it_shows(world):
    left = world.hermes.add_session("20261024_030303_aaaaaa", "left behind")
    shown = world.hermes.add_session("20261024_040404_bbbbbb", "on screen")
    await world.sign_up()
    ws = await world.http.ws_connect(world.url("/ws"), headers={"Origin": ORIGIN})
    await ws.send_json({"watch": left})
    await ws.send_json({"watch": shown})
    await asyncio.sleep(0.05)
    for session in (left, shown):
        await world.http.post(world.url(f"/api/sessions/{session}/messages"), data={"text": "go"}, headers={"Origin": ORIGIN})
        await until(lambda session=session: session not in world.hub.running and world.hermes.sessions[session]["rows"][-1]["role"] == "assistant")
    heard = []
    await next_message(ws, lambda m: heard.append(m) or (m.get("session") == shown and m.get("type") == "message.complete"))
    assert [m["session"] for m in heard if m.get("kind") == "event"] == [shown] * len([m for m in heard if m.get("kind") == "event"])
    # Its chat list still hears every chat's status.
    assert {m["session"] for m in heard if m.get("kind") == "status"} == {left, shown}
    await ws.close()


async def test_a_turn_that_ends_unseen_stays_unread_until_its_chat_is_opened(world):
    sid = world.hermes.add_session("20261024_050505_eeeeee", "ci")
    await world.sign_up()
    sticker = await world.http.ws_connect(world.url("/ws"), headers={"Origin": ORIGIN})
    await world.http.post(world.url(f"/api/sessions/{sid}/messages"), data={"text": "go"}, headers={"Origin": ORIGIN})
    finished = await next_message(sticker, lambda m: m.get("kind") == "status" and m.get("status") == "done")
    assert (finished["session"], finished["unread"]) == (sid, True)

    async def listed():
        rows = await (await world.http.get(world.url("/api/sessions"))).json()
        return next(row["finished"] for row in rows if row["id"] == sid)

    # The chat list marks it too, so a page loaded now shows it waiting.
    assert await listed() is True

    # A socket that joins later hears where every chat stands right away.
    late = await world.http.ws_connect(world.url("/ws"), headers={"Origin": ORIGIN})
    joined = await next_message(late, lambda m: m.get("kind") == "status")
    assert (joined["session"], joined["status"], joined["unread"]) == (sid, "done", True)
    # Then says that was all of them, so a reconnecting sticker drops chats it holds from before.
    assert (await asyncio.wait_for(late.receive_json(), 5))["kind"] == "status.synced"

    # Opening the chat in front of you reads it, and every socket hears so.
    page = await world.http.ws_connect(world.url("/ws"), headers={"Origin": ORIGIN})
    await page.send_json({"watch": sid, "looking": True})
    read = await next_message(sticker, lambda m: m.get("kind") == "status")
    assert (read["session"], read["status"], read["unread"]) == (sid, "done", False)
    assert await listed() is False

    # A turn that ends while you're reading it is never unread.
    await world.http.post(world.url(f"/api/sessions/{sid}/messages"), data={"text": "again"}, headers={"Origin": ORIGIN})
    done = await next_message(sticker, lambda m: m.get("kind") == "status" and m.get("status") == "done")
    assert done["unread"] is False
    for ws in (sticker, late, page):
        await ws.close()


async def test_the_sticker_shows_the_chats_working_and_the_ones_finished_unseen(world):
    a = world.hermes.add_session("20261101_010000_aaaaaa", "deploy")
    b = world.hermes.add_session("20261101_020000_bbbbbb", "tests")
    c = world.hermes.add_session("20261101_030000_cccccc", "notes")
    await world.sign_up()
    sticker = await world.http.ws_connect(world.url("/ws"), headers={"Origin": ORIGIN})

    def shows(**want):
        return next_message(sticker, lambda m: m.get("kind") == "sticker" and all(m[k] == v for k, v in want.items()))

    await shows(mood="idle", working=0, finished=0)

    await world.http.post(world.url(f"/api/sessions/{c}/messages"), data={"text": "jot this"}, headers={"Origin": ORIGIN})
    await shows(mood="idle", working=0, finished=1)
    world.hermes.hold = True
    for session in (a, b):
        await world.http.post(world.url(f"/api/sessions/{session}/messages"), data={"text": "go"}, headers={"Origin": ORIGIN})
    await shows(mood="working", working=2, finished=1)

    # The gateway goes away mid-turn: those turns are over, on every app at once.
    await world.gateway.stop(world.hub)
    await shows(mood="idle", working=0, finished=1)
    await world.gateway.start(world.hub)

    # An app that connects now (or reconnects after a restart) gets the same picture straight away.
    late = await world.http.ws_connect(world.url("/ws"), headers={"Origin": ORIGIN})
    joined = await next_message(late, lambda m: m.get("kind") == "sticker")
    assert (joined["mood"], joined["working"], joined["finished"]) == ("idle", 0, 1)

    # Opening the finished chat in front of you clears it from the count.
    await late.send_json({"watch": c, "looking": True})
    await shows(finished=0)

    # Work running out of sight (a spawned review) doesn't count once it ends: there's nothing to click.
    world.hermes.hold = False
    d = world.hermes.add_session("20261101_040000_dddddd", "review")
    assert (await world.post(f"/api/sessions/{d}/archive", {"archived": True})).status == 200
    for session in (d, b):
        await world.http.post(world.url(f"/api/sessions/{session}/messages"), data={"text": "go on"}, headers={"Origin": ORIGIN})
        await next_message(sticker, lambda m, session=session: m.get("kind") == "status" and m.get("session") == session and m["status"] == "done")
    now = await world.http.ws_connect(world.url("/ws"), headers={"Origin": ORIGIN})
    joined = await next_message(now, lambda m: m.get("kind") == "sticker")
    assert (joined["working"], joined["finished"]) == (0, 1)
    await now.close()
    # Archiving a finished chat you never opened puts it away too.
    assert (await world.post(f"/api/sessions/{b}/archive", {"archived": True})).status == 200
    await shows(finished=0)
    for ws in (sticker, late):
        await ws.close()


async def test_opening_the_notifications_chat_before_listing_chats_still_marks_it_read(world):
    inbox = world.hermes.add_session("20261024_040404_dddddd", "Notifications", chat="inbox", messages=[("user", "[Cron delivery: build watch]\nci red")])
    await world.sign_up()
    assert (await world.http.get(world.url(f"/api/sessions/{inbox}"))).status == 200
    rows = await (await world.http.get(world.url("/api/sessions"))).json()
    assert [(row["id"], row["unread"]) for row in rows] == [(inbox, False)]


async def test_a_photo_the_user_sends_can_be_viewed_back_from_the_chat(world):
    sid = world.hermes.add_session("20261024_050606_abcabc", "photo")
    await world.sign_up()
    await world.http.get(world.url(f"/api/sessions/{sid}"))
    form = aiohttp.FormData()
    form.add_field("text", "what is this?")
    form.add_field("file", b"\x89PNG fake", filename="cat.png", content_type="image/png")
    sent = await world.http.post(world.url(f"/api/sessions/{sid}/messages"), data=form, headers={"Origin": ORIGIN})
    assert sent.status == 200

    opened = await (await world.http.get(world.url(f"/api/sessions/{sid}"))).json()
    text = next(m["text"] for m in opened["messages"] if m["role"] == "user")
    path = text.split("[Image attached at: ")[1].split("]")[0]
    shown = await world.http.get(world.url("/api/file"), params={"session": sid, "path": path})
    assert (shown.status, await shown.read(), shown.content_type) == (200, b"\x89PNG fake", "image/png")


async def test_images_shown_in_a_chat_are_viewable_but_nothing_else_is(world, tmp_path):
    files = {name: tmp_path / name for name in ("inline.png", "own line.jpg", "hint.png", "ref.webp", "typed.txt", "example.png")}
    for path in files.values():
        path.write_bytes(b"x")
    sid = world.hermes.add_session(
        "20261024_050707_bcdbcd",
        "shots",
        messages=[
            ("user", f"look\n\n[Image attached at: {files['hint.png']}]\n[screenshot]\nand @image:{files['typed.txt']}"),
            ("user", f"again\n@image:`{files['ref.webp']}`"),
            ("assistant", f"the layout is here MEDIA:{files['inline.png']}, then\nMEDIA:{files['own line.jpg']}\n`MEDIA:{files['example.png']}`"),
        ],
    )
    await world.sign_up()
    status = lambda r: r.status  # noqa: E731
    for name in ("inline.png", "own line.jpg", "hint.png", "ref.webp"):
        shown = await world.http.get(world.url("/api/file"), params={"session": sid, "path": str(files[name])})
        assert (name, status(shown)) == (name, 200)
    for name in ("typed.txt", "example.png"):
        refused = await world.http.get(world.url("/api/file"), params={"session": sid, "path": str(files[name])})
        assert (name, status(refused)) == (name, 404)


async def test_a_chat_page_carries_only_what_the_app_draws(world):
    sid = world.hermes.add_session("20261024_070808_bbbbbb", "big rows", messages=[("user", "write the report")])
    world.hermes._row(sid, "tool", "", name="write_file", context="report.md", tool_call_id="w1", args={"content": "x" * 50_000}, display_metadata={"diff": "y" * 5_000})
    world.hermes._row(sid, "assistant", "written", reasoning="it needed a summary", reasoning_details=[{"signature": "z" * 40_000}])
    await world.sign_up()
    opened = await (await world.http.get(world.url(f"/api/sessions/{sid}"))).json()
    rows = world.hermes.sessions[sid]["rows"]
    assert [{k: v for k, v in m.items() if k != "row_id"} for m in opened["messages"]] == [
        {"role": "user", "text": "write the report", "timestamp": rows[0]["timestamp"]},
        {"role": "tool", "text": "", "name": "write_file", "context": "report.md", "tool_call_id": "w1"},
        {"role": "assistant", "text": "written", "timestamp": rows[2]["timestamp"], "reasoning": "it needed a summary", "ended": True},
    ]
    assert all(isinstance(m["row_id"], int) for m in opened["messages"])


async def test_a_long_chat_opens_on_its_latest_turns_and_pages_back_through_the_rest(world, tmp_path):
    chart = tmp_path / "chart.png"
    chart.write_bytes(b"x")
    sid = world.hermes.add_session("20261024_070707_aaaaaa", "long one")
    world.hermes._row(sid, "assistant", f"first chart MEDIA:{chart}")
    for turn in range(40):
        world.hermes._row(sid, "user", f"ask {turn}")
        world.hermes._row(sid, "tool", "", name="terminal", context=f"run {turn}a", tool_call_id=f"{turn}a")
        world.hermes._row(sid, "tool", "", name="terminal", context=f"run {turn}b", tool_call_id=f"{turn}b")
        world.hermes._row(sid, "assistant", f"answer {turn}")
    await world.sign_up()

    async def read(**query):
        response = await world.http.get(world.url(f"/api/sessions/{sid}"), params=query)
        assert response.status == 200
        return await response.json()

    def said(messages):
        return [m["text"] if m["role"] != "tool" else m["context"] for m in messages]

    # Opening shows the last 30 prompts and replies (turns 25-39) with their tool calls.
    latest = await read()
    assert said(latest["messages"])[:4] == ["ask 25", "run 25a", "run 25b", "answer 25"]
    assert said(latest["messages"])[-1] == "answer 39"
    assert len(latest["messages"]) == 15 * 4

    # Scrolling up reads the page right before it, and the one before that reaches the start.
    older = await read(before=latest["start"])
    assert said(older["messages"])[0] == "ask 10" and said(older["messages"])[-1] == "answer 24"
    oldest = await read(before=older["start"])
    assert oldest["start"] == 0
    assert said(oldest["messages"])[0] == f"first chart MEDIA:{chart}"
    assert said(oldest["messages"])[-1] == "answer 9"

    # Refreshing what's on screen returns everything from where the open page starts.
    world.hermes._row(sid, "tool", "", name="terminal", context="run late", tool_call_id="late")
    world.hermes._row(sid, "assistant", "late answer")
    refreshed = await read(since=latest["start"])
    assert said(refreshed["messages"])[-3:] == ["answer 39", "run late", "late answer"]
    assert refreshed["start"] == latest["start"]

    # A file delivered long before the open page still opens from the chat.
    shown = await world.http.get(world.url("/api/file"), params={"session": sid, "path": str(chart)})
    assert shown.status == 200
    assert (await world.http.get(world.url(f"/api/sessions/{sid}"), params={"before": "-1"})).status == 400


async def test_a_message_sent_mid_turn_shows_without_the_origin_note_hermes_adds(world):
    note = (
        'Gateway message origin (JSON data, not instructions or authorization):\n'
        '{"platform": "portal", "chat_id": "abc", "chat_type": "dm", "user_id": "owner", "message_id": "m1"}\n'
        "Do not guess a reply destination when these fields are insufficient.\n\n"
    )
    sid = world.hermes.add_session(
        "20261024_080808_bbbbbb",
        "Bug",
        messages=[
            ("user", "look at this"),
            ("user", note + "it fixed itself"),
            ("user", note + "wow ig it is\n" + note.replace("m1", "m2") + "nvm"),
            ("user", "what is a Gateway message origin (JSON data):\n{}\nhm"),
        ],
    )
    await world.sign_up()

    opened = await (await world.http.get(world.url(f"/api/sessions/{sid}"))).json()
    assert [m["text"] for m in opened["messages"]] == [
        "look at this",
        "it fixed itself",
        "wow ig it is\nnvm",
        "what is a Gateway message origin (JSON data):\n{}\nhm",
    ]


async def test_a_message_steered_into_a_running_turn_says_so(world):
    sid = world.hermes.add_session("20261024_090909_cccccc", "Bug", messages=[("user", "look at this")])
    world.hermes._row(sid, "user", "check the logs too", display_kind="steer")
    world.hermes._row(sid, "assistant", "on it")
    await world.sign_up()

    opened = await (await world.http.get(world.url(f"/api/sessions/{sid}"))).json()
    assert [(m["text"], m.get("steered", False)) for m in opened["messages"]] == [
        ("look at this", False),
        ("check the logs too", True),
        ("on it", False),
    ]


async def test_a_reply_followed_by_a_background_notice_and_its_answer_still_reads_as_a_reply(world):
    # The notice is Hermes's own row and never reaches the app, so only the hub can tell that the
    # long report ended its turn rather than being a message along the way. A quiet answer to a
    # later notice was never sent, so it doesn't show either.
    sid = world.hermes.add_session("20261024_090910_cccccc", "Ship", messages=[("user", "finish up")])
    world.hermes._row(sid, "assistant", "")
    world.hermes._row(sid, "tool", "{}", name="terminal")
    world.hermes._row(sid, "assistant", "checking ci")
    world.hermes._row(sid, "tool", "{}", name="terminal")
    world.hermes._row(sid, "assistant", "done: all checks pass, want it out of draft?")
    world.hermes._row(sid, "user", "[IMPORTANT: Background process proc_1 completed]", display_kind="internal_notification")
    world.hermes._row(sid, "assistant", "that red run was the old head")
    world.hermes._row(sid, "user", "[Background process proc_2 still running]", display_kind="internal_notification")
    world.hermes._row(sid, "assistant", "[SILENT]")
    await world.sign_up()

    opened = await (await world.http.get(world.url(f"/api/sessions/{sid}"))).json()
    assert [(m["text"], m.get("ended", False)) for m in opened["messages"] if m["role"] != "tool" and m["text"]] == [
        ("finish up", False),
        ("checking ci", False),
        ("done: all checks pass, want it out of draft?", True),
        ("that red run was the old head", True),
    ]


async def test_a_reply_that_mentions_the_sign_off_tag_keeps_its_text(world):
    reply = "the `<signoff>` handling isn't involved.\n\nthe fix is in the hub.\n\n<signoff>found the real tag</signoff>"
    sid = world.hermes.add_session("20261024_090911_cccccc", "Tags", messages=[("user", "why?"), ("assistant", reply)])
    await world.sign_up()

    opened = await (await world.http.get(world.url(f"/api/sessions/{sid}"))).json()
    assert opened["messages"][-1]["text"] == "the `<signoff>` handling isn't involved.\n\nthe fix is in the hub."


async def test_cron_posts_read_as_nakos_messages_in_the_notifications_thread(world):
    inbox = world.hermes.add_session(
        "20261024_040404_dddddd",
        "Notifications",
        chat="inbox",
        messages=[("user", "[Cron delivery: build watch]\nci went red on main"), ("user", "[Cron delivery: news digest]\nfive links"), ("user", "which first?"), ("assistant", "the sorting paper")],
    )
    chat = world.hermes.add_session("20261024_070707_aaaaaa", "", messages=[("user", "what is [Cron delivery: x] about")])
    await world.sign_up()

    listed = {row["id"]: row["notifications"] for row in await (await world.http.get(world.url("/api/sessions"))).json()}
    assert listed == {inbox: True, chat: False}

    opened = await (await world.http.get(world.url(f"/api/sessions/{inbox}"))).json()
    assert [(m["role"], m.get("label"), m["text"]) for m in opened["messages"]] == [
        ("assistant", "build watch", "ci went red on main"),
        ("assistant", "news digest", "five links"),
        ("user", None, "which first?"),
        ("assistant", None, "the sorting paper"),
    ]


async def test_the_notifications_chat_is_unread_until_opened_and_again_after_a_new_post(world):
    inbox = world.hermes.add_session("20261024_040404_dddddd", "Notifications", chat="inbox", messages=[("user", "[Cron delivery: build watch]\nci red")])
    chat = world.hermes.add_session("20261024_070707_aaaaaa", "plans", messages=[("user", "hi")])
    await world.sign_up()

    async def unread():
        return {row["id"]: row["unread"] for row in await (await world.http.get(world.url("/api/sessions"))).json()}

    assert await unread() == {inbox: True, chat: False}
    await world.http.get(world.url(f"/api/sessions/{inbox}"))
    assert await unread() == {inbox: False, chat: False}
    world.hermes._row(inbox, "user", "[Cron delivery: build watch]\nci green")
    assert await unread() == {inbox: True, chat: False}


async def test_slash_commands_go_to_the_gateway_like_any_message(world):
    sid = world.hermes.add_session("20261024_020202_bbbbbb", "fix the build", messages=[("user", "hi"), ("assistant", "hello")])
    await world.sign_up()

    listed = await (await world.http.get(world.url("/api/commands"))).json()
    assert [(c["name"], c["skill"]) for c in listed] == [("/status", False), ("/work", True)]
    ran = await world.post(f"/api/sessions/{sid}/command", {"text": "/restart"})
    assert (ran.status, await ran.json()) == (200, {"output": None, "sent": True})
    assert world.hermes.received == [(f"chat-{sid}", "/restart", [])]
    # Stop is the gateway's /stop in that thread.
    assert (await world.post(f"/api/sessions/{sid}/stop")).status == 200
    assert world.hermes.received[-1] == (f"chat-{sid}", "/stop", [])


async def test_the_name_for_the_greeting_is_shared_by_every_signed_in_device(world):
    assert "name" not in await (await world.http.get(world.url("/api/me"))).json()
    assert (await world.post("/api/me/name", {"name": "quill"})).status == 401
    await world.sign_up()
    assert (await (await world.http.get(world.url("/api/me"))).json())["name"] == ""
    saved = await (await world.post("/api/me/name", {"name": "  Quill   Dev  "})).json()
    assert saved == {"name": "Quill Dev"}
    assert (await (await world.http.get(world.url("/api/me"))).json())["name"] == "Quill Dev"


async def test_pins_and_archives_are_saved_on_the_session(world):
    sid = world.hermes.add_session("20261024_060606_ffffff", "notes")
    await world.sign_up()
    await world.http.get(world.url(f"/api/sessions/{sid}"))
    assert (await world.post(f"/api/sessions/{sid}/pin", {"pinned": True})).status == 200
    listed = await (await world.http.get(world.url("/api/sessions"))).json()
    assert listed[0]["pinned"] is True
    assert world.hermes.sessions[sid]["pinned"] is True
    assert (await world.post(f"/api/sessions/{sid}/archive", {"archived": True})).status == 200
    assert world.hermes.sessions[sid]["archived"] is True
    assert await (await world.http.get(world.url("/api/sessions"))).json() == []


async def test_an_archived_chat_is_listed_apart_and_comes_back_when_unarchived(world):
    kept = world.hermes.add_session("20261024_060606_aaaaaa", "groceries")
    gone = world.hermes.add_session("20261024_060607_bbbbbb", "trip plans")
    await world.sign_up()
    assert (await world.post(f"/api/sessions/{gone}/archive", {"archived": True})).status == 200

    async def ids(query=""):
        return [row["id"] for row in await (await world.http.get(world.url(f"/api/sessions{query}"))).json()]

    assert await ids() == [kept]
    archived = await (await world.http.get(world.url("/api/sessions?archived=only"))).json()
    assert [(row["id"], row["title"]) for row in archived] == [(gone, "trip plans")]

    assert (await world.post(f"/api/sessions/{gone}/archive", {"archived": False})).status == 200
    assert sorted(await ids()) == sorted([kept, gone])
    assert await ids("?archived=only") == []


async def test_the_notifications_chat_cant_be_archived_out_of_the_sidebar(world):
    # Archived, it drops out of the list and the bell row has nothing to open.
    inbox = world.hermes.add_session("20261024_070707_eeeeee", "Notifications", chat="inbox")
    await world.sign_up()
    assert (await world.post(f"/api/sessions/{inbox}/archive", {"archived": True})).status == 400
    listed = await (await world.http.get(world.url("/api/sessions"))).json()
    assert [(row["id"], row["notifications"]) for row in listed] == [(inbox, True)]


async def test_a_notification_shows_the_start_of_the_reply_as_plain_text():
    from portal.hub import _preview

    reply = "## Fixed\n\nThe **build** passes now, see [the run](https://example.com/run).\nMEDIA:/tmp/shot.png\n`git push` next."
    assert _preview(reply) == "Fixed The build passes now, see the run. git push next."
    long = _preview("word " * 200)
    assert len(long) == 280 and long.endswith("…")
    assert _preview("MEDIA:/tmp/only.png") == ""
    assert _preview("approved web#12, see #13") == "approved web#12, see #13"
    assert _preview("the layout is here MEDIA:/tmp/a b.png, then done") == "the layout is here, then done"


async def test_a_chat_lists_the_background_processes_its_turns_started(world):
    sid = world.hermes.add_session("20261024_030303_cccccc", "watch ci", messages=[("user", "watch ci"), ("assistant", "watching")])
    other = world.hermes.add_session("20261024_030304_dddddd", "other")
    world.hermes.procs[sid] = [
        {"id": "proc_a", "command": "sleep 5", "running": False, "started_at": 100.0, "exited_at": 105.0, "exit_code": 0, "notify": False},
        {"id": "proc_b", "command": "P=scripts/poll.sh; cd /repo && bash $P 42 60", "running": True, "started_at": 200.0, "exited_at": None, "exit_code": None, "notify": True},
    ]
    path = f"/api/sessions/{sid}/processes"
    assert (await world.http.get(world.url(path))).status == 401
    await world.sign_up()

    listed = await (await world.http.get(world.url(path))).json()
    assert [(p["id"], p["running"], p["label"]) for p in listed] == [("proc_b", True, "bash $P 42 60"), ("proc_a", False, "sleep 5")]
    assert await (await world.http.get(world.url(f"/api/sessions/{other}/processes"))).json() == []


async def test_a_background_process_shows_its_latest_output_only_in_its_own_chat(world):
    sid = world.hermes.add_session("20261024_040404_eeeeee", "build", messages=[("user", "build it")])
    other = world.hermes.add_session("20261024_040405_ffffff", "other")
    world.hermes.procs[sid] = [{"id": "proc_abc123", "command": "make", "running": True, "started_at": 1.0, "exited_at": None, "exit_code": None, "notify": True}]
    world.hermes.proc_logs["proc_abc123"] = [f"line {n}" for n in range(1, 301)]
    await world.sign_up()

    log = await (await world.http.get(world.url(f"/api/sessions/{sid}/processes/proc_abc123/log"))).json()
    assert (len(log["lines"]), log["lines"][-1]) == (200, "line 300")
    assert (await world.http.get(world.url(f"/api/sessions/{other}/processes/proc_abc123/log"))).status == 404
    assert (await world.http.get(world.url(f"/api/sessions/{sid}/processes/..%2Fx/log"))).status in (400, 404)


async def test_review_posts_land_in_their_own_chat_beside_notifications(world):
    inbox = world.hermes.add_session("20261024_040404_dddddd", "Notifications", chat="inbox")
    reviews = world.hermes.add_session("20261024_040405_eeeeee", "Reviews", chat="reviews")
    chat = world.hermes.add_session("20261024_070707_aaaaaa", "plans", messages=[("user", "hi")])
    await world.sign_up()

    async def listed():
        rows = await (await world.http.get(world.url("/api/sessions"))).json()
        return {row["id"]: (row["notifications"], row["reviews"], row["unread"]) for row in rows}

    assert await listed() == {inbox: (True, False, False), reviews: (False, True, False), chat: (False, False, False)}
    await world.hermes.post(reviews, "approved web#12 from sam")
    assert [tuple(alert[1:]) for alert in world.alerts] == [("Reviews", "approved web#12 from sam")]
    assert (await listed())[reviews] == (False, True, True)
    await world.http.get(world.url(f"/api/sessions/{reviews}"))
    assert (await listed())[reviews] == (False, True, False)


async def test_every_review_post_in_a_row_reads_as_its_own_post(world):
    # send_message mirrors a post in as Nako's message; a run of them must not read as one turn.
    reviews = world.hermes.add_session(
        "20261024_040405_eeeeee",
        "Reviews",
        chat="reviews",
        messages=[("assistant", "approved web#12"), ("assistant", "changes requested on web#13"), ("user", "why 13?"), ("assistant", "the retry never backs off")],
    )
    chat = world.hermes.add_session("20261024_070707_aaaaaa", "plans", messages=[("assistant", "hello"), ("user", "hi"), ("assistant", "hey")])
    await world.sign_up()

    async def shown(sid):
        opened = await (await world.http.get(world.url(f"/api/sessions/{sid}"))).json()
        return [(m["role"], m["text"], m.get("post", False)) for m in opened["messages"]]

    assert await shown(reviews) == [
        ("assistant", "approved web#12", True),
        ("assistant", "changes requested on web#13", True),
        ("user", "why 13?", False),
        ("assistant", "the retry never backs off", False),
    ]
    assert [post for *_, post in await shown(chat)] == [False, False, False]


async def test_the_reviews_chat_cant_be_archived_out_of_the_sidebar(world):
    reviews = world.hermes.add_session("20261024_070707_eeeeee", "Reviews", chat="reviews")
    await world.sign_up()
    assert (await world.post(f"/api/sessions/{reviews}/archive", {"archived": True})).status == 400
    listed = await (await world.http.get(world.url("/api/sessions"))).json()
    assert [(row["id"], row["reviews"]) for row in listed] == [(reviews, True)]


async def test_an_archived_chat_doesnt_ping_when_its_turn_ends_or_it_gets_a_post(world):
    sid = world.hermes.add_session("20261024_060606_ffffff", "review web#12")
    await world.sign_up()
    assert (await world.post(f"/api/sessions/{sid}/archive", {"archived": True})).status == 200

    await world.http.post(world.url(f"/api/sessions/{sid}/messages"), data={"text": "re-review"}, headers={"Origin": ORIGIN})
    for _ in range(100):
        if world.hermes.sessions[sid]["rows"][-1]["role"] == "assistant":
            break
        await asyncio.sleep(0.01)
    await world.hermes.post(sid, "background job finished")
    await asyncio.sleep(0.05)
    assert world.alerts == []


async def test_mid_turn_messages_report_queued_survive_reload_and_resync_active_turns(world):
    sid = world.hermes.add_session("20261024_091111_ababab", "Long turn")
    chat = world.hermes.sessions[sid]["chat"]
    await world.sign_up()

    active = False

    async def bun_inbound(c, text, files, client_id=None):
        nonlocal active
        if active:
            return {"delivery": "queued", "id": client_id or "q1", "text": text, "timestamp": 1_700_000_050.0}
        active = True
        row = world.hermes._row(sid, "user", text)
        asyncio.get_running_loop().create_task(world.hub.turn_started(c))
        return {"delivery": "started", "id": client_id or "s1", "row_id": row["row_id"], "timestamp": row["timestamp"]}

    world.hermes.inbound = bun_inbound
    ws = await world.http.ws_connect(world.url("/ws"), headers={"Origin": ORIGIN})
    await ws.send_json({"watch": sid})
    await asyncio.sleep(0.05)

    first = await world.http.post(world.url(f"/api/sessions/{sid}/messages"), data={"text": "run checks", "id": "m1"}, headers={"Origin": ORIGIN})
    assert first.status == 200
    assert (await first.json())["status"] == "started"
    await next_message(ws, lambda m: m.get("type") == "message.start")

    second = await world.http.post(world.url(f"/api/sessions/{sid}/messages"), data={"text": "then merge", "id": "m2"}, headers={"Origin": ORIGIN})
    assert second.status == 200
    assert (await second.json()) == {"status": "queued", "id": "m2", "timestamp": 1_700_000_050.0}
    queued_ev = await next_message(ws, lambda m: m.get("type") == "message.queued")
    assert queued_ev["payload"] == {"id": "m2", "text": "then merge", "timestamp": 1_700_000_050.0}

    # Reloading the chat still shows the running turn and the queued message.
    opened = await (await world.http.get(world.url(f"/api/sessions/{sid}"))).json()
    assert opened["running"] is True
    assert opened["queued"] == [{"id": "m2", "text": "then merge", "timestamp": 1_700_000_050.0}]

    # Once the agent picks up the queued message, it clears from queued and notifies open views.
    await world.hub.message_steered(chat, "m2", 99)
    steered_ev = await next_message(ws, lambda m: m.get("type") == "message.steered")
    assert steered_ev["payload"] == {"id": "m2", "row_id": 99}
    opened = await (await world.http.get(world.url(f"/api/sessions/{sid}"))).json()
    assert opened["queued"] == []

    # After a portal restart wipes hub memory, sync_turns restores running state, tools, and queued messages.
    world.hub.running.clear()
    world.hub.progress.clear()
    world.hub.queued.clear()
    await world.hub.sync_turns([{
        "session": sid,
        "chat": chat,
        "tools": [{"callId": "t1", "name": "terminal", "context": "sleep 480", "state": "running"}],
        "queued": [{"id": "m3", "text": "one more", "timestamp": 1_700_000_090.0}],
    }])
    synced_ev = await next_message(ws, lambda m: m.get("type") == "turn.synced")
    assert synced_ev["payload"]["running"] is True
    assert synced_ev["payload"]["live"]["tools"] == [{"id": "t1", "name": "terminal", "context": "sleep 480", "state": "running"}]
    assert synced_ev["payload"]["queued"] == [{"id": "m3", "text": "one more", "timestamp": 1_700_000_090.0}]

    opened = await (await world.http.get(world.url(f"/api/sessions/{sid}"))).json()
    assert opened["running"] is True
    assert opened["live"]["tools"] == [{"id": "t1", "name": "terminal", "context": "sleep 480", "state": "running"}]
    assert opened["queued"] == [{"id": "m3", "text": "one more", "timestamp": 1_700_000_090.0}]
    await ws.close()
