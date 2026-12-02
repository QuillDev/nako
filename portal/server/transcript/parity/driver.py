"""Runs parity cases through the real Python portal modules and prints one JSON line per case.

    portal/.venv/bin/python -I driver.py setup <cases.json>       build the file fixtures
    portal/.venv/bin/python -I driver.py run <cases.json>         print each case's result

The Bun side (parity.test.ts) runs the same cases file through the port and compares each line
as text, so floats, key order and escapes must match too. Outputs are normalized the same way on
both sides: tuples are lists, sets are sorted lists, bytes are {"bytes": hex}, paths are str.
Errors: a ValueError keeps its message (the app shows it); a ValueError raised inside a library
(json, int, codecs) keeps only its kind; an OSError keeps its errno; TypeError, AttributeError,
KeyError, IndexError and RuntimeError are all "crash" (a failed request either way).
"""

import hashlib
import json
import os
import shutil
import sqlite3
import stat
import sys
import unicodedata
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / "dashboard"))

from portal import attachments, group_overview, hub, media, search, voice  # noqa: E402

REGEXES = {
    "CRON_DELIVERY": hub.CRON_DELIVERY,
    "STEER_ORIGIN": hub.STEER_ORIGIN,
    "RESTATED": hub.RESTATED,
    "FROM_THREAD": hub.FROM_THREAD,
    "FROM_THREAD_PREVIEW": hub.FROM_THREAD_PREVIEW,
    "SESSION_ID": hub.SESSION_ID,
    "SECRET_LINE": hub.SECRET_LINE,
    "SETUP_STEP": hub.SETUP_STEP,
    "SIGN_OFF_TAG": hub.SIGN_OFF_TAG,
    "SIGN_OFF_OPEN": hub.SIGN_OFF_OPEN,
    "MEDIA": media.MEDIA,
    "USER_IMAGE": media.USER_IMAGE,
}


def regex(name, mode, text):
    pattern = REGEXES[name]
    if mode == "match":
        m = pattern.match(text)
        return None if m is None else [m.group(0), *m.groups()]
    if mode == "finditer":
        return [[m.group(0), *m.groups()] for m in pattern.finditer(text)]
    return pattern.sub("<X>", text)


def shown_messages(messages, posts=False, results=False):
    """Hub.open's message steps, in its order (hub.py, `open`)."""
    if not results:
        messages = [{k: v for k, v in m.items() if k != "result"} if "result" in m else m for m in messages]
    if posts:
        messages = hub._mark_posts(messages)
    messages = hub._mark_turn_ends(hub._without_quiet_replies(messages))
    return hub._without_restated([hub._without_sign_off(hub._as_notification(hub._from_thread(hub._without_steer_origin(m)))) for m in messages if hub._is_shown(m)])


def app_page(messages, posts=False, before=None, since=None, limit=hub.PAGE_MESSAGES):
    """What GET /api/sessions/<id> returns for these rows: the shown messages, one page, for the app."""
    window = {k: v for k, v in (("before", before), ("since", since)) if v is not None}
    start, shown = hub.page(shown_messages(messages, posts), **window, limit=limit)
    return [start, [hub.for_app(m) for m in shown]]


state = {}


def new_attachments(root):
    state["attachments"] = attachments.Attachments(root)


def constants():
    """The limits other modules read from these (mesh.py caps deliveries at MAX_FILES), compared as values."""
    return {
        "attachments.MAX_FILE": attachments.MAX_FILE,
        "attachments.MAX_FILES": attachments.MAX_FILES,
        "media.EXTS": media.EXTS,
        "media.IMAGE_EXTS": sorted(media.IMAGE_EXTS),
        "search._PAGE_LIMIT": search._PAGE_LIMIT,
        "hub.PREVIEW_CHARS": hub.PREVIEW_CHARS,
        "hub.PAGE_MESSAGES": hub.PAGE_MESSAGES,
        "hub.SHOWN_FIELDS": list(hub.SHOWN_FIELDS),
        "hub.SILENCE_MARKERS": sorted(hub.SILENCE_MARKERS),
        "hub.ANSWERABLE": sorted(hub.ANSWERABLE),
    }


def digest_read(item):
    return [item["path"], len(item["data"]), hashlib.sha256(item["data"].encode()).hexdigest()]


def digest_decoded(pair):
    return [pair[0], len(pair[1]), hashlib.sha256(pair[1]).hexdigest()]


def with_home(fn):
    def run(*args, home):
        os.environ["HOME"] = home
        return fn(*args)

    return run


FUNCTIONS = {
    "unicode_version": lambda: unicodedata.unidata_version,
    "constants": constants,
    "regex": regex,
    "str.lower": str.lower,
    "str.upper": str.upper,
    "str.casefold": str.casefold,
    "str.split": lambda s: s.split(),
    "str.strip": lambda s, chars=None: s.strip(chars),
    "str.splitlines": str.splitlines,
    "len": len,
    "hub.process_label": hub.process_label,
    "hub.page": lambda messages, **kw: hub.page(messages, **kw),
    "hub.for_app": hub.for_app,
    "hub.without_quiet_replies": hub._without_quiet_replies,
    "hub.is_shown": hub._is_shown,
    "hub.request_view": hub._request_view,
    "hub.split_sign_off": hub.split_sign_off,
    "hub.without_sign_off": hub._without_sign_off,
    "hub.preview": hub._preview,
    "hub.without_steer_origin": hub._without_steer_origin,
    "hub.without_restated": hub._without_restated,
    "hub.mark_turn_ends": hub._mark_turn_ends,
    "hub.mark_posts": hub._mark_posts,
    "hub.progress_view": hub._progress_view,
    "hub.as_notification": hub._as_notification,
    "hub.from_thread_line": hub.from_thread_line,
    "hub.from_thread": hub._from_thread,
    "hub.shown_messages": shown_messages,
    "hub.app_page": app_page,
    "hub.from_thread_preview": lambda text: hub.FROM_THREAD_PREVIEW.sub("", text),
    "voice.sign_off": lambda text: voice._SIGN_OFF.sub(" ", text),
    "overview.sign_off": lambda text: group_overview.SIGN_OFF.sub("", text),
    "media.media_paths": media.media_paths,
    "media.user_image_paths": media.user_image_paths,
    "media.is_image": media.is_image,
    "media.shown_files": media.shown_files,
    "search.copyable_text": search.copyable_text,
    "search.search_sessions": search.search_sessions,
    "attachments.valid_path": attachments.valid_path,
    "attachments.decode_attachment": attachments.decode_attachment,
    "attachments.read_attachment": with_home(attachments.read_attachment),
    # Files at the 25 MiB edge: compared by length and digest instead of 35 MB of text.
    "attachments.read_attachment_digest": with_home(lambda raw: digest_read(attachments.read_attachment(raw))),
    "attachments.decode_attachment_digest": lambda entry: digest_decoded(attachments.decode_attachment(entry)),
    "Attachments": new_attachments,
    "Attachments.view": lambda *a: state["attachments"].view(*a),
    "Attachments.sessions": lambda: list(state["attachments"].sessions()),
    "Attachments.save": lambda *a, **kw: state["attachments"].save(*a, **kw),
    "Attachments.file": lambda *a: state["attachments"].file(*a),
    "Attachments.delivered": lambda *a: state["attachments"].delivered(*a),
}


def norm(value):
    if isinstance(value, dict):
        return {k: norm(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [norm(v) for v in value]
    if isinstance(value, (set, frozenset)):
        return sorted(norm(v) for v in value)
    if isinstance(value, bytes):
        return {"bytes": value.hex()}
    if isinstance(value, Path):
        return str(value)
    return value


def call(case):
    try:
        kwargs = dict(case.get("kwargs") or {})
        if "home" in case:
            kwargs["home"] = case["home"]
        return {"ok": norm(FUNCTIONS[case["fn"]](*case.get("args", []), **kwargs))}
    except OSError as error:
        return {"error": "OSError", "errno": error.errno}
    except ValueError as error:
        if type(error) is ValueError:
            return {"error": "ValueError", "message": str(error)}
        return {"error": "ValueError", "library": True}
    except (TypeError, AttributeError, KeyError, IndexError, RuntimeError):
        return {"error": "crash"}


def build(fixture):
    """Make one scenario's files: dirs, files (text or hex), links, fifos and SQLite databases."""
    for entry in fixture:
        path = Path(entry["path"])
        path.parent.mkdir(parents=True, exist_ok=True)
        kind = entry["kind"]
        if kind == "dir":
            path.mkdir(exist_ok=True)
        elif kind == "file":
            data = bytes.fromhex(entry["hex"]) if "hex" in entry else entry.get("text", "").encode()
            path.write_bytes(data)
            if "size" in entry:
                os.truncate(path, entry["size"])
        elif kind == "symlink":
            path.symlink_to(entry["target"])
        elif kind == "fifo":
            os.mkfifo(path)
        elif kind == "sqlite":
            with sqlite3.connect(path) as db:
                db.executescript(entry["sql"])
            db.close()
        if "mode" in entry:
            path.chmod(entry["mode"])


def snapshot(root):
    """Every entry under a scenario's directory after its steps: what a reader of the disk would see."""
    out = []
    for dirpath, dirnames, filenames in os.walk(root):
        for name in sorted(dirnames + filenames):
            path = os.path.join(dirpath, name)
            info = os.lstat(path)
            rel = os.path.relpath(path, root)
            if stat.S_ISLNK(info.st_mode):
                out.append([rel, "link", os.readlink(path)])
            elif stat.S_ISDIR(info.st_mode):
                out.append([rel, "dir", info.st_mode & 0o777])
            elif stat.S_ISREG(info.st_mode):
                # A file nobody may read (a fixture) or a big one shows only its mode and size.
                data = b"" if info.st_size > 1 << 20 or not info.st_mode & 0o400 else Path(path).read_bytes()
                out.append([rel, "file", info.st_mode & 0o777, info.st_size, data.hex()])
            else:
                out.append([rel, "other"])
    return sorted(out)


def main():
    os.umask(0o022)
    mode, cases_path = sys.argv[1], sys.argv[2]
    cases = json.loads(Path(cases_path).read_text(encoding="utf-8"))
    out = sys.stdout
    for case in cases:
        if "scenario" in case:
            root = case["scenario"]["root"]
            if mode == "setup":
                shutil.rmtree(root, ignore_errors=True)
                Path(root).mkdir(parents=True)
                build(case["scenario"]["fixture"])
                continue
            state.clear()
            steps = [call(step) for step in case["scenario"]["steps"]]
            out.write(json.dumps({"steps": steps, "disk": snapshot(root)}) + "\n")
        elif mode == "run":
            out.write(json.dumps(call(case)) + "\n")


if __name__ == "__main__":
    main()
