"""Ordered, deterministic JSON lines of the Python observations, in a gzip stream."""

import base64
import gzip
import json
from contextlib import contextmanager
from pathlib import Path


def encode(value):
    def binary(value):
        if isinstance(value, bytes):
            return {"$bytes": base64.b64encode(value).decode("ascii")}
        raise TypeError(type(value))

    return json.dumps(value, default=binary, sort_keys=True, separators=(",", ":"))


def decode(value):
    return json.loads(value, object_hook=lambda item: base64.b64decode(item["$bytes"]) if item.keys() == {"$bytes"} else item)


class Recording:
    def __init__(self, *, record=None, expected=None, replay=False):
        self.record = record
        self.expected = expected
        self.replay = replay
        self.count = 0
        self.pending = []
        self.reading = None

    def begin(self, name):
        if self.reading is not None:
            raise RuntimeError(f"unfinished case before {name!r}")
        if self.expected is not None:
            line = self.expected.readline()
            entry = decode(line) if line else None
            if entry is None or entry["name"] != name:
                actual = None if entry is None else entry["name"]
                raise ValueError(f"parity fixture case {self.count + 1}: expected {name!r}, found {actual!r}")
            self.reading = iter(entry["python"])

    def baseline(self, kind, values):
        if self.expected is None and self.record is None:
            return values
        if not self.replay:
            self.pending.append([kind, values[0]])
            return values
        entry = next(self.reading, None)
        if entry is None or entry[0] != kind:
            raise ValueError(f"parity fixture case {self.count + 1}: missing {kind} observation")
        return (entry[1], *values)

    def finish(self, name):
        if self.expected is not None and self.reading is None:
            self.begin(name)
        if self.expected is not None:
            expected = list(self.reading)
            if self.replay:
                if expected:
                    raise ValueError(f"{name}: unused observations in parity fixture")
            elif encode(expected) != encode(self.pending):
                return self._reset(["Python answers changed from the fixture; re-record with --record"])
        if self.record is not None:
            self.record.write(encode({"name": name, "python": self.pending}).encode("ascii") + b"\n")
        return self._reset([])

    def _reset(self, diffs):
        self.count += 1
        self.reading = None
        self.pending = []
        return diffs

    def check_end(self):
        if self.expected is not None and self.expected.readline():
            raise ValueError(f"parity fixture has more than {self.count} cases")


def frame_diffs(a, b):
    diffs = [f"frame {i}: python {x!r:.300} | front {y!r:.300}"
             for i, (x, y) in enumerate(zip(a, b)) if encode(x) != encode(y)]
    if len(a) != len(b):
        diffs.append(f"frame count: python {len(a)} | front {len(b)}")
    return diffs


@contextmanager
def writer(path: Path):
    # No filename or timestamp in the gzip header. The caller publishes only a complete run.
    with path.open("wb") as raw, gzip.GzipFile(filename="", fileobj=raw, mode="wb", mtime=0) as stream:
        yield stream
