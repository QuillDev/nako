"""Write only the fixture rows the request scenarios need, not production store logic."""

import hashlib
import json
import secrets
import sqlite3
import time


class Store:
    def __init__(self, path):
        self.db = sqlite3.connect(path, isolation_level=None, timeout=10)

    def add_credential(self, credential_id, cose_key, count, label):
        self.db.execute(
            "INSERT INTO credentials (id, cose_key, sign_count, label, created_at) VALUES (?, ?, ?, ?, ?)",
            (credential_id, cose_key, count, label, 1_700_000_000),
        )

    def start_login(self, credential_id):
        token = secrets.token_urlsafe(32)
        now = time.time()
        self.db.execute("DELETE FROM logins WHERE expires_at < ?", (now,))
        self.db.execute(
            "INSERT INTO logins (token_hash, credential_id, created_at, expires_at) VALUES (?, ?, ?, ?)",
            (hashlib.sha256(token.encode()).hexdigest(), credential_id, now, now + 30 * 24 * 3600),
        )
        return token

    def set_meta(self, key, value):
        self.db.execute("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", (key, json.dumps(value)))
