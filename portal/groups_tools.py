"""The agent's tools for chat groups: named, colored sets of portal chats the sidebar shows together.

Groups live with the portal server (its store), so they survive restarts and every device sees
the same ones. These tools reach it over the loopback API, like the mesh tools.
"""

from __future__ import annotations

import urllib.parse

try:
    from nako_portal_runtime import toolset  # installed plugin, loaded by file path
except ModuleNotFoundError:
    from pathlib import Path
    from runpy import run_path

    toolset = run_path(str(Path(__file__).with_name("plugin_runtime.py")))["toolset"]

TOOLSET = "groups"
COLORS = ["blue", "green", "yellow", "orange", "red", "teal", "purple", "grey"]
TASK_STATES = ["working", "needs_you", "waiting", "idle", "done"]
# Set by the plugin: the loopback API call (method, path, body) -> parsed JSON, raising RuntimeError.
def CALL(method, path, body=None):
    raise RuntimeError("the portal plugin hasn't loaded the group tools")


def _q(value):
    return urllib.parse.quote(str(value), safe="")


def _sessions(args, current):
    sessions = args.get("sessions") or ([current] if current else [])
    if isinstance(sessions, str):
        sessions = [sessions]
    if not sessions:
        raise RuntimeError("say which chats (session ids)")
    return [str(s) for s in sessions]


def group_list(args, current):
    groups = CALL("GET", "/groups")
    return {"groups": groups, "this_chat": current}


def _group_fields(args, name):
    return {"name": name, "color": args.get("color"), **{k: args[k] for k in ("goal", "lead_session") if k in args}}


def group_create(args, current):
    return CALL("POST", "/groups", _group_fields(args, args.get("name")))


def group_update(args, current):
    return CALL("POST", f"/groups/{_q(args.get('group'))}", _group_fields(args, args.get("name")))


def group_overview(args, current):
    group = args.get("group")
    if not group:
        raise RuntimeError("say which group")
    return CALL("GET", f"/groups/{_q(group)}")


def group_thread_update(args, current):
    session = args.get("session") or current
    if not session:
        raise RuntimeError("say which chat (session id)")
    body = {}
    for key in ("task_state", "summary", "links"):
        if key in args:
            body[key] = args.get(key)
    return CALL("POST", f"/sessions/{_q(session)}/meta", body)


def group_delete(args, current):
    return {"deleted": CALL("POST", f"/groups/{_q(args.get('group'))}/remove", {}), "note": "its chats are kept, just ungrouped"}


def group_add(args, current):
    group = args.get("group")
    if not group:
        raise RuntimeError("say which group")
    if args.get("create"):
        known = CALL("GET", "/groups")
        if str(group).lower() not in {g["name"].lower() for g in known} | {g["id"] for g in known}:
            CALL("POST", "/groups", _group_fields(args, group))
    return {"added": [CALL("POST", f"/sessions/{_q(s)}/group", {"group": group}) for s in _sessions(args, current)]}


def group_remove(args, current):
    return {"removed": [CALL("POST", f"/sessions/{_q(s)}/group", {"group": None}) for s in _sessions(args, current)]}


GROUP = {"type": "string", "description": "The group's id or name (name is matched ignoring case)."}
COLOR = {"type": "string", "enum": COLORS, "description": "Default for a new group: the least used color."}
GOAL = {"type": "string", "description": "Optional short shared goal or brief for the group (empty string clears it)."}
LEAD = {
    "type": ["string", "null"],
    "description": "Optional main (lead) chat session id for this group (null or empty clears it).",
}
SESSIONS = {
    "type": "array",
    "items": {"type": "string"},
    "description": "Portal chat session ids. Leave out to mean this chat.",
}

TOOLS = [
    (
        "group_list",
        group_list,
        ("List the chat groups in the user's portal sidebar, each with its id, name, color, lead_session, goal, counts and chats "
        "(session id and title). Also returns this chat's own session id. Check here before creating a group, "
        "so related work lands in the group that already exists."),
        {},
        [],
    ),
    (
        "group_overview",
        group_overview,
        "Inspect a chat group's live progress: lead chat, child/worker thread states, summaries, and extracted artifacts.",
        {"group": GROUP},
        ["group"],
    ),
    (
        "group_create",
        group_create,
        "Create a chat group in the portal sidebar, optionally with a lead_session (main chat) and shared goal. Names are unique ignoring case.",
        {"name": {"type": "string"}, "color": COLOR, "lead_session": LEAD, "goal": GOAL},
        ["name"],
    ),
    (
        "group_update",
        group_update,
        "Rename a chat group, change its color, set/clear its lead_session (main chat), or set/clear its shared goal.",
        {"group": GROUP, "name": {"type": "string"}, "color": {**COLOR, "description": "The new color."}, "lead_session": LEAD, "goal": GOAL},
        ["group"],
    ),
    (
        "group_thread_update",
        group_thread_update,
        "Update a portal thread's explicit task_state, short summary, or attached artifact links shown in its group overview.",
        {
            "session": {"type": "string", "description": "Portal chat session id. Leave out to mean this chat."},
            "task_state": {
                "type": ["string", "null"],
                "enum": [*TASK_STATES, None],
                "description": "Explicit task state, or null to let Portal infer it.",
            },
            "summary": {"type": ["string", "null"], "description": "Short one-line progress or deliverable summary."},
            "links": {
                "type": "array",
                "items": {
                    "type": "object",
                    "properties": {
                        "label": {"type": "string"},
                        "url": {"type": "string"},
                        "kind": {"type": "string", "enum": ["pr", "preview", "branch", "link"]},
                    },
                    "required": ["label", "url"],
                },
                "description": "Optional artifact links (PRs, previews, docs) to show inline on this thread.",
            },
        },
        [],
    ),
    (
        "group_delete",
        group_delete,
        "Delete a chat group. Its chats stay; they just show ungrouped again.",
        {"group": GROUP},
        ["group"],
    ),
    (
        "group_add",
        group_add,
        ("Put portal chats in a group, moving each out of any group it was in (a chat is in one group at most). "
        "Use it to keep related chats together, e.g. every chat about one PR or project."),
        {
            "group": GROUP,
            "sessions": SESSIONS,
            "create": {"type": "boolean", "description": "Create the group first if no group has this name."},
            "color": {**COLOR, "description": "With create: the new group's color."},
            "lead_session": {**LEAD, "description": "With create: the new group's main (lead) chat session id."},
            "goal": {**GOAL, "description": "With create: the new group's shared goal."},
        },
        ["group"],
    ),
    (
        "group_remove",
        group_remove,
        "Take portal chats out of their group.",
        {"sessions": SESSIONS},
        [],
    ),
]


TOOL_HANDLERS, register = toolset(TOOLSET, TOOLS, "🗂️")
