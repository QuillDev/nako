// Plain integers and byte ranges for sqlite.blood. Handles travel as int64; 0 means none.
#if !__has_include("sqlite3.c")
#error "The SQLite source is missing. Run blood/sqlite/fetch.sh once, then build again."
#endif
// fetch.sh builds SQLite itself into libnako_sqlite3.a, because Blood would compile it again for every test binary.
#include "sqlite3.h"
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <time.h>
#define DB ((sqlite3 *)(intptr_t)db)
#define ST ((sqlite3_stmt *)(intptr_t)st)

static int64_t now_ms(void) { struct timespec t; clock_gettime(CLOCK_MONOTONIC, &t); return (int64_t)t.tv_sec * 1000 + t.tv_nsec / 1000000; }

// Opens with the settings of BunSqliteDriver in agent/src/db/database.ts, or only for reading. Answers a result code below 0 on failure.
int64_t nsq_open(const uint8_t *path, size_t n, int32_t busy_ms, int32_t read_only) {
    char *p = malloc(n + 1);
    if (!p) return -SQLITE_NOMEM;
    memcpy(p, path, n); p[n] = 0;
    sqlite3 *db = 0;
    int file = strcmp(p, ":memory:") != 0;
    int rc = sqlite3_open_v2(p, &db, (read_only ? SQLITE_OPEN_READONLY : SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE) | SQLITE_OPEN_FULLMUTEX, 0);
    if (!rc && file && !read_only) chmod(p, 0600);
    free(p);
    if (!rc) sqlite3_extended_result_codes(db, 1);
    if (!rc && read_only) rc = sqlite3_exec(db, "PRAGMA query_only = ON", 0, 0, 0);
    if (!rc && file && !read_only) {
        // SQLite can answer busy here without waiting, so this loop does all the waiting while its own timeout is still 0.
        for (int64_t end = now_ms() + busy_ms; ; sqlite3_sleep(20)) {
            rc = sqlite3_exec(db, "PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL", 0, 0, 0);
            if ((rc & 0xff) != SQLITE_BUSY || now_ms() >= end) break;
        }
    }
    if (!rc) rc = sqlite3_busy_timeout(db, busy_ms);
    if (!rc) rc = sqlite3_exec(db, "PRAGMA foreign_keys = ON", 0, 0, 0);
    if (rc) { sqlite3_close_v2(db); return -(int64_t)rc; }
    return (int64_t)(intptr_t)db;
}
// Holds the file's write lock until nsq_close, as the TypeScript's `exclusive` does. Never waits, and leaves the journal mode alone.
int64_t nsq_lock(const uint8_t *path, size_t n) {
    char *p = malloc(n + 1);
    if (!p) return -SQLITE_NOMEM;
    memcpy(p, path, n); p[n] = 0;
    sqlite3 *db = 0;
    int rc = sqlite3_open_v2(p, &db, SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_FULLMUTEX, 0);
    free(p);
    if (!rc) rc = sqlite3_exec(db, "BEGIN IMMEDIATE", 0, 0, 0);
    if (rc) { sqlite3_close_v2(db); return -(int64_t)rc; }
    return (int64_t)(intptr_t)db;
}
int32_t nsq_close(int64_t db) { return sqlite3_close_v2(DB); }
// 0 with nsq_code() at 0 means empty text; anything after the first statement is refused as misuse (-1).
int64_t nsq_prepare(int64_t db, const uint8_t *s, size_t n) {
    sqlite3_stmt *st = 0; const char *tail = 0;
    if (n > 0x7fffffff || sqlite3_prepare_v2(DB, (const char *)s, (int)n, &st, &tail)) return 0;
    for (const char *end = (const char *)s + n; tail < end; tail++)
        if (!strchr(" \t\r\n;", *tail)) { sqlite3_finalize(st); return -1; }
    return (int64_t)(intptr_t)st;
}
int32_t nsq_exec(int64_t db, const uint8_t *s, size_t n) {
    char *p = malloc(n + 1);
    if (!p) return SQLITE_NOMEM;
    memcpy(p, s, n); p[n] = 0;
    int rc = sqlite3_exec(DB, p, 0, 0, 0);
    free(p);
    return rc;
}
int32_t nsq_code(int64_t db) { return sqlite3_extended_errcode(DB); }
int32_t nsq_error_at(int64_t db) { return sqlite3_error_offset(DB); }
int32_t nsq_params(int64_t st) { return sqlite3_bind_parameter_count(ST); }
int32_t nsq_bind_null(int64_t st, int32_t i) { return sqlite3_bind_null(ST, i); }
int32_t nsq_bind_int(int64_t st, int32_t i, int64_t v) { return sqlite3_bind_int64(ST, i, v); }
int32_t nsq_bind_real(int64_t st, int32_t i, double v) { return sqlite3_bind_double(ST, i, v); }
int32_t nsq_bind_text(int64_t st, int32_t i, const uint8_t *s, size_t n) { return sqlite3_bind_text64(ST, i, n ? (const char *)s : "", n, SQLITE_TRANSIENT, SQLITE_UTF8); }
int32_t nsq_bind_blob(int64_t st, int32_t i, const uint8_t *s, size_t n) { return n ? sqlite3_bind_blob64(ST, i, s, n, SQLITE_TRANSIENT) : sqlite3_bind_zeroblob(ST, i, 0); }
int32_t nsq_step(int64_t st) { return sqlite3_step(ST); }
int32_t nsq_finalize(int64_t st) { return sqlite3_finalize(ST); }
int32_t nsq_columns(int64_t st) { return sqlite3_column_count(ST); }
int32_t nsq_type(int64_t st, int32_t c) { return sqlite3_column_type(ST, c); }
int64_t nsq_int(int64_t st, int32_t c) { return sqlite3_column_int64(ST, c); }
double nsq_real(int64_t st, int32_t c) { return sqlite3_column_double(ST, c); }
int64_t nsq_size(int64_t st, int32_t c) { return sqlite3_column_bytes(ST, c); }
// Reads a text or blob cell in its own encoding, so its size is what nsq_size said.
void nsq_copy(int64_t st, int32_t c, uint8_t *out, size_t n) { const void *p = sqlite3_column_blob(ST, c); if (n && p) memcpy(out, p, n); }
int64_t nsq_name_size(int64_t st, int32_t c) { const char *p = sqlite3_column_name(ST, c); return p ? (int64_t)strlen(p) : 0; }
void nsq_name(int64_t st, int32_t c, uint8_t *out, size_t n) { const char *p = sqlite3_column_name(ST, c); if (n && p) memcpy(out, p, n); }
int32_t nsq_autocommit(int64_t db) { return sqlite3_get_autocommit(DB); }
int64_t nsq_changes(int64_t db) { return sqlite3_changes64(DB); }
int64_t nsq_total_changes(int64_t db) { return sqlite3_total_changes64(DB); }

// For SQL someone else wrote. FTS5 reads data_version itself; every other PRAGMA, and opening or closing databases, is refused.
static int guard(void *none, int op, const char *a, const char *b, const char *db, const char *via) {
    (void)none; (void)b; (void)db; (void)via;
    if (op == SQLITE_ATTACH || op == SQLITE_DETACH) return SQLITE_DENY;
    return op == SQLITE_PRAGMA && (!a || strcmp(a, "data_version")) ? SQLITE_DENY : SQLITE_OK;
}
int32_t nsq_guard(int64_t db) { return sqlite3_set_authorizer(DB, guard, 0); }

static int past(void *end) { return now_ms() >= (int64_t)(intptr_t)end; }
// Stops whatever runs on this connection once `ms` have passed.
void nsq_stop_after(int64_t db, int64_t ms) { sqlite3_progress_handler(DB, 1000, past, (void *)(intptr_t)(now_ms() + ms)); }

// An empty database in memory that can attach files by URI.
int64_t nsq_scratch(int32_t busy_ms) {
    sqlite3 *db = 0;
    int rc = sqlite3_open_v2(":memory:", &db, SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_URI | SQLITE_OPEN_FULLMUTEX, 0);
    if (!rc) rc = sqlite3_busy_timeout(db, busy_ms);
    if (rc) { sqlite3_close_v2(db); return -(int64_t)rc; }
    return (int64_t)(intptr_t)db;
}
// The first statement. Anything after it is ignored, as Bun does.
int64_t nsq_prepare_first(int64_t db, const uint8_t *s, size_t n) {
    sqlite3_stmt *st = 0;
    if (n > 0x7fffffff || sqlite3_prepare_v2(DB, (const char *)s, (int)n, &st, 0)) return 0;
    return (int64_t)(intptr_t)st;
}
int64_t nsq_message_size(int64_t db) { return (int64_t)strlen(sqlite3_errmsg(DB)); }
void nsq_message(int64_t db, uint8_t *out, size_t n) { memcpy(out, sqlite3_errmsg(DB), n); }
