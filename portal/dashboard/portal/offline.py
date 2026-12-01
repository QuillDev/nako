"""A chat's transcript read straight from Hermes's session store, for when no gateway is connected.

The gateway is what normally reads transcripts (`HermesBackend.thread`). When it's down (it
crashed, an update stopped it, it was never started), the portal server still has to show what a
chat did: the person reading it in the app, or another machine's agent following a task it handed
over. So the server reads `state.db` itself.

Hermes's own display projection is used when Hermes can be imported, in a short-lived child
process (the server never imports Hermes, and a half-updated Hermes can't break it). If that
fails, the rows are projected here from the table alone: prompts, replies and tool calls with
their results, in the same shape.

Run as `python offline.py <hermes home> <session>`: prints the transcript as JSON.
"""

from __future__ import annotations

import json
import os
import sqlite3
import subprocess
import sys
from contextlib import closing
from pathlib import Path

# A tool result kept with its call, for readers that ask for results (an agent following a task).
RESULT_CHARS = 2000
CONTEXT_CHARS = 80
READ_TIMEOUT = 60


def with_results(messages, history):
    """Tool rows of a projected transcript, each with the start of its result from the raw history."""
    results = {}
    for row in history or []:
        if isinstance(row, dict) and row.get("role") == "tool" and row.get("tool_call_id"):
            content = row.get("content")
            if not isinstance(content, str):
                content = json.dumps(content, default=str)
            results[row["tool_call_id"]] = content[:RESULT_CHARS]
    out = []
    for message in messages:
        if message.get("role") == "tool" and message.get("tool_call_id") in results and "result" not in message:
            message = {**message, "result": results[message["tool_call_id"]]}
        out.append(message)
    return out


def original_user_messages(home, history):
    """A model turn can join several user-role messages, including posts from different senders.
    Show their original rows instead, but only if they account for the entire joined text."""
    bundles = [(i, r) for i, r in enumerate(history) if r.get("role") == "user" and not r.get("display_kind")
               and r.get("_absorbed_message_uids")]
    if not bundles:
        return history
    positions = {r["message_uid"]: i for i, r in enumerate(history) if r.get("role") == "user" and r.get("message_uid")
                 and not r.get("_absorbed_message_uids")}
    slots = [[row] for row in history]
    restored = set()
    for index, bundle in bundles:
        uids = [bundle.get("message_uid"), *bundle["_absorbed_message_uids"]]
        parts = {u: history[positions[u]] for u in uids if u in positions}
        missing = [u for u in uids if u not in parts]
        if missing and bundle.get("_row_id"):
            # Older generations keep the originals only as inactive rows. Only look up members
            # named by this visible bundle, in its own session; never replay inactive history.
            rows = _query(home, "SELECT m.message_uid, m.id, m.content, m.timestamp, m.display_kind, m.display_metadata "
                          "FROM messages AS b JOIN messages AS m ON m.session_id=b.session_id WHERE b.id=? "
                          "AND m.role='user' AND m.message_uid IN (SELECT value FROM json_each(?)) "
                          "AND m.absorbed_message_uids IS NULL AND m.id<b.id AND (m.display_metadata IS NULL OR json_valid(m.display_metadata)) ORDER BY m.id",
                          (bundle["_row_id"], json.dumps(missing)))
            for uid, row_id, content, timestamp, kind, metadata in rows:
                parts.setdefault(uid, {"role": "user", "content": content, "_row_id": row_id, "timestamp": timestamp,
                                       "message_uid": uid, "display_kind": kind, "display_metadata": json.loads(metadata) if metadata else None})
        if not all(isinstance(parts.get(u, {}).get("content"), str) for u in uids):
            continue
        if "\n\n".join(parts[u]["content"] for u in uids) != bundle["content"]:
            continue
        slots[index] = []
        pending, anchor = [], None
        for uid in uids:
            if uid in positions:
                anchor = positions[uid]
                slots[anchor][:0] = pending
                pending = []
            elif parts[uid]["_row_id"] not in restored:
                restored.add(parts[uid]["_row_id"])
                pending.append(parts[uid])
        slots[index if anchor is None else anchor].extend(pending)
    return [row for slot in slots for row in slot]


def _homes(home):
    """The home and its profiles' homes: a chat may live in any profile the gateway served."""
    home = Path(home)
    profiles = home / "profiles"
    found = [home]
    if profiles.is_dir():
        found += sorted(p for p in profiles.iterdir() if (p / "state.db").is_file())
    return found


def _query(home, sql, args=()):
    state = Path(home) / "state.db"
    if not state.is_file():
        return []
    with closing(sqlite3.connect(f"file:{state}?mode=ro", uri=True, timeout=10)) as db:
        return db.execute(sql, args).fetchall()


def _context(args):
    """A one-line preview of a call's arguments, like the one the app shows beside the tool's name."""
    if not isinstance(args, dict):
        return ""
    preferred = ("command", "path", "query", "url", "code", "name", "action", "text")
    for key in (*preferred, *args):
        value = args.get(key)
        if isinstance(value, str) and value.strip():
            return value.strip().splitlines()[0][:CONTEXT_CHARS]
    return ""


def _lineage(home, session):
    """The session and the ones it continues (compaction starts a child), oldest first."""
    chain, seen = [], set()
    current = session
    while current and current not in seen:
        seen.add(current)
        chain.append(current)
        rows = _query(home, "SELECT parent_session_id FROM sessions WHERE id=?", (current,))
        current = rows[0][0] if rows else None
    return list(reversed(chain))


def raw_thread(home, session):
    """The transcript from the table alone, when Hermes can't be imported."""
    columns = {row[1] for row in _query(home, "PRAGMA table_info(messages)")}
    active = " AND COALESCE(active, 1)=1" if "active" in columns else ""
    kind = ", display_kind" if "display_kind" in columns else ", NULL"
    identity = ", message_uid, absorbed_message_uids" if {"message_uid", "absorbed_message_uids", "display_kind", "display_metadata"} <= columns else ", NULL, NULL"
    history, messages, calls = [], [], {}
    for sid in _lineage(home, session):
        rows = _query(
            home,
            f"SELECT id, role, content, tool_call_id, tool_calls, tool_name, timestamp{kind}{identity} FROM messages WHERE session_id=?{active} ORDER BY id",
            (sid,),
        )
        history.extend({"_row_id": row_id, "role": role, "content": content, "tool_call_id": call_id, "tool_calls": tool_calls,
                        "tool_name": tool_name, "timestamp": timestamp, "display_kind": display_kind, "message_uid": uid,
                        "_absorbed_message_uids": json.loads(absorbed) if absorbed else []}
                       for row_id, role, content, call_id, tool_calls, tool_name, timestamp, display_kind, uid, absorbed in rows)
    for row in original_user_messages(home, history):
        row_id, role, content = row["_row_id"], row["role"], row["content"]
        call_id, tool_calls, tool_name = row.get("tool_call_id"), row.get("tool_calls"), row.get("tool_name")
        timestamp, display_kind = row["timestamp"], row.get("display_kind")
        if display_kind == "hidden":
            continue
        if role == "assistant" and tool_calls:
            try:
                for call in json.loads(tool_calls) or []:
                    function = call.get("function") or {}
                    try:
                        args = json.loads(function.get("arguments") or "{}")
                    except (TypeError, ValueError):
                        args = {}
                    calls[call.get("id")] = (function.get("name"), args)
            except (TypeError, ValueError, AttributeError):
                pass
        if role == "tool":
            name, args = calls.get(call_id, (None, {}))
            tool = {"role": "tool", "name": name or tool_name or "tool", "context": _context(args), "timestamp": timestamp}
            if call_id:
                tool["tool_call_id"] = call_id
            if args:
                tool["args"] = args
            messages.append(tool)
            continue
        if role not in ("user", "assistant") or not isinstance(content, str) or not content.strip():
            continue
        messages.append({"role": role, "text": content, "row_id": row_id, "timestamp": timestamp,
                         **({"display_kind": display_kind} if display_kind else {})})
    title = _query(home, "SELECT title FROM sessions WHERE id=?", (session,))
    return {"title": (title[0][0] or "") if title else "", "messages": with_results(messages, history)}


class DisplayReader:
    """Read the same display history from today's Hermes store or the older SessionDB."""

    def __init__(self, home, session, *, store=None, db=None):
        self.home = Path(home)
        self.session = session
        self.store = store
        self.db = db

    def revision(self):
        if self.store is not None:
            return self.store.messages.conversation_revision(self.session, include_lineage=True)
        if hasattr(self.db, "conversation_revision"):
            return self.db.conversation_revision(self.session, include_ancestors=True)
        return None

    def title(self):
        if self.store is None:
            return self.db.get_session_title(self.session) or ""
        record = self.store.sessions.get(self.session)
        return (record.title or "") if record is not None else ""

    def messages(self):
        from tui_gateway.server import _history_to_messages

        if self.store is None:
            read = self.db.get_messages_as_conversation
            try:
                history = read(self.session, include_ancestors=True, include_row_ids=True, include_compacted=True)
            except TypeError:  # older Hermes has no include_compacted option
                history = read(self.session, include_ancestors=True, include_row_ids=True)
        else:
            from persistence.conversation.messages import ConversationRequest, TranscriptView

            request = ConversationRequest(view=TranscriptView.DISPLAY, include_lineage=True, include_row_ids=True)
            history = [row.as_openai_message() for row in self.store.messages.read_conversation(self.session, request)]
        messages = _history_to_messages(original_user_messages(self.home, history), profile_home=self.home)
        return with_results(messages, history)


def hermes_thread(home, session, agent="hermes"):
    """Open Hermes read-only in the projection child, never in the server process."""
    os.environ[f"{agent.upper()}_HOME"] = str(home)
    try:
        from persistence_assembly import open_persistence_reader
    except ImportError:
        from hermes_state import SessionDB

        with closing(SessionDB(Path(home) / "state.db", read_only=True)) as db:
            reader = DisplayReader(home, session, db=db)
            messages = reader.messages()
            return {"title": reader.title(), "messages": messages}
    with open_persistence_reader(Path(home)) as store:
        reader = DisplayReader(home, session, store=store)
        return {"title": reader.title(), "messages": reader.messages()}


class Offline:
    """The hub backend's read calls, answered from the session store while no gateway is there."""

    def __init__(self, home, *, agent="hermes", python=None, projection=True):
        self._home_source = home
        self.agent = agent or "hermes"
        self.python = python or sys.executable
        # Off in tests that have no Hermes to import: the table projection alone.
        self.projection = projection

    @property
    def home(self) -> Path:
        raw = self._home_source() if callable(self._home_source) else self._home_source
        return Path(str(raw))

    def _home_of(self, session):
        for home in _homes(self.home):
            if _query(home, "SELECT 1 FROM sessions WHERE id=? AND source='portal'", (session,)):
                return home
        return None

    def search_sessions(self, query):
        from .search import search_sessions

        found = {}
        for home in _homes(self.home):
            for row in search_sessions(home, query):
                if row["id"] not in found or row["at"] > found[row["id"]]["at"]:
                    found[row["id"]] = row
        return sorted(found.values(), key=lambda row: (row["at"], row["id"]), reverse=True)[:20]

    def chat_of(self, session):
        home = self._home_of(session)
        rows = _query(home, "SELECT chat_id FROM sessions WHERE id=?", (session,)) if home else []
        return rows[0][0] if rows and rows[0][0] else None

    def title_of(self, session):
        for home in _homes(self.home):
            rows = _query(home, "SELECT title FROM sessions WHERE id=?", (session,))
            if rows:
                return rows[0][0] or ""
        return None

    def thread(self, session, cache=True):
        home = self._home_of(session)
        if home is None:
            return None
        if self.projection:
            try:
                done = subprocess.run(
                    [self.python, str(Path(__file__).resolve()), str(home), str(session), self.agent], check=False,
                    capture_output=True,
                    text=True,
                    timeout=READ_TIMEOUT,
                    stdin=subprocess.DEVNULL,
                    creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                )
                if done.returncode == 0:
                    return json.loads(done.stdout)
            except (OSError, subprocess.SubprocessError, ValueError):
                pass
        return raw_thread(home, session)


def main(argv):
    home, session = argv[1], argv[2]
    agent = argv[3] if len(argv) > 3 else "hermes"
    # This folder's modules (server, hub, link...) mustn't shadow Hermes's own on import.
    here = Path(__file__).resolve().parent
    sys.path[:] = [p for p in sys.path if Path(p or ".").resolve() != here]
    try:
        thread = hermes_thread(home, session, agent)
    except Exception:  # noqa: BLE001 - The parent falls back to raw history on any projection failure.
        return 1
    sys.stdout.write(json.dumps(thread, default=str))
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
