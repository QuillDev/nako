"""Sessions that came in another way (Slack, Discord, cron, the CLI) open read-only."""

from __future__ import annotations

import pytest
from conftest import ORIGIN

pytestmark = pytest.mark.asyncio

SLACK = "20261116_090000_slack1"
CRON = "local-cron0000000000000000"
DISCORD = "20261116_080000_disc01"


def _seed(hermes):
    hermes.add_session("20261116_100000_portal", "Trip budget", messages=[("user", "hi"), ("assistant", "hello")])
    hermes.add_session(DISCORD, "Book club picks", source="discord", last_active=1_000, messages=[("user", "picks?"), ("assistant", "three of them")])
    hermes.add_session(SLACK, "Shipping export", source="slack", last_active=3_000, messages=[("user", "is the export short?"), ("assistant", "4 orders moved to tonight")])
    hermes.add_session(CRON, "Morning digest", source="cron", last_active=2_000, messages=[("user", "digest"), ("assistant", "five links")])
    # A cron run with nothing saved yet still lists; a turn's helper session doesn't.
    hermes.add_session("local-empty000000000000000", "Inbox check", source="cron", last_active=4_000)
    hermes.add_session("20261116_110000_tool01", "helper", source="tool", last_active=5_000, messages=[("user", "x")])


async def test_a_session_from_elsewhere_opens_read_only(world):
    await world.sign_up()
    _seed(world.hermes)

    opened = await (await world.http.get(world.url(f"/api/sessions/{SLACK}"))).json()
    assert opened["source"] == "slack"
    assert [m["text"] for m in opened["messages"]] == ["is the export short?", "4 orders moved to tonight"]
    portal = await (await world.http.get(world.url("/api/sessions/20261116_100000_portal"))).json()
    assert portal["source"] == "portal"

    for path, body in (
        ("messages", None),
        ("stop", None),
        ("title", {"title": "mine now"}),
        ("pin", {"pinned": True}),
        ("archive", {"archived": True}),
    ):
        if body is None:
            response = await world.http.post(world.url(f"/api/sessions/{SLACK}/{path}"), data={"text": "take over"}, headers={"Origin": ORIGIN})
        else:
            response = await world.post(f"/api/sessions/{SLACK}/{path}", body)
        assert response.status == 400, (path, response.status, await response.text())

    session = world.hermes.sessions[SLACK]
    assert (session["title"], session["pinned"], session["archived"], len(session["rows"])) == ("Shipping export", False, False, 2)
    assert world.hermes.received == []


async def test_a_turns_helper_session_does_not_open(world):
    await world.sign_up()
    _seed(world.hermes)
    response = await world.http.get(world.url("/api/sessions/20261116_110000_tool01"))
    assert response.status >= 400
