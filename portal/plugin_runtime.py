"""Path-based sibling loading and optional Hermes APIs shared by the plugin modules.

Hermes can install this plugin in a directory containing hyphens. Private module
names keep sibling imports independent of that directory's Python package name.
"""

from __future__ import annotations

import importlib.util
import json
import os
import sys
from pathlib import Path

ROOT = Path(__file__).parent


def _load_sibling(name, filename):
    """Load a sibling once, publishing it before execution for recursive imports."""
    if name not in sys.modules:
        spec = importlib.util.spec_from_file_location(name, ROOT / filename)
        if spec is None or spec.loader is None:
            raise ImportError(f"Cannot load plugin sibling {filename}")
        loaded = importlib.util.module_from_spec(spec)
        sys.modules[name] = loaded
        try:
            spec.loader.exec_module(loaded)
        except BaseException:
            sys.modules.pop(name, None)
            raise
    return sys.modules[name]


def _agent_name():
    """What the agent this plugin is loaded into calls itself (its command, its toolset prefix).

    A rebranded build renames its core modules together with those, so the name is read off one."""
    try:
        import hermes_constants as constants
    except ImportError:  # no agent on the path (tests)
        return "hermes"
    return constants.__name__.partition("_")[0]


def _secrets_api():
    """The agent-secrets plugin's API when that plugin is loaded (it publishes it under this name)."""
    return sys.modules.get("agent_secrets")


def _need_secrets():
    api = _secrets_api()
    if api is None:
        raise ValueError("The agent-secrets plugin isn't installed")
    return api


AGENT = _agent_name()


def _wrap(fn):
    def handler(args, **kwargs):
        try:
            return json.dumps(fn(args or {}, kwargs.get("session_id") or os.environ.get("HERMES_SESSION_ID") or None))
        except Exception as error:  # noqa: BLE001 - Tool failures are returned to the agent as JSON.
            return json.dumps({"error": str(error)})

    return handler


def toolset(name, tools, emoji):
    """The agent calls each tool with JSON arguments and receives a JSON result or error."""
    handlers = {key: _wrap(fn) for key, fn, *_ in tools}

    def register(ctx):
        for key, _, description, properties, required in tools:
            ctx.register_tool(
                name=key, toolset=name, handler=handlers[key], emoji=emoji, description=description,
                schema={"name": key, "description": description,
                        "parameters": {"type": "object", "properties": properties, "required": required}},
            )

    return handlers, register
