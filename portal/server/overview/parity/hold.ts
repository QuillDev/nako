// A separate connection keeps the real WAL or exclusive lock held until stdin closes.
import { Database } from "bun:sqlite";

using db = new Database(process.argv[2]!);
if (process.argv[3] === "wal") {
  db.run("INSERT INTO messages (session_id, role, content, timestamp) VALUES ('s-wal', 'assistant', 'committed while held', 50)");
  db.run("BEGIN IMMEDIATE");
  db.run("INSERT INTO messages (session_id, role, content, timestamp) VALUES ('s-wal', 'assistant', 'never committed?', 60)");
} else {
  db.run("BEGIN EXCLUSIVE");
}
process.stdout.write("ready\n");
await Bun.stdin.text();
db.run("ROLLBACK");
