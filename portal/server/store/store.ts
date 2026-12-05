// The portal's own data: passkeys, sign-in sessions, setup links, push subscriptions, inbox.
// A port of portal/dashboard/portal/store.py that opens the same portal.db with the same schema,
// so both servers can share one live file. Conversations are not stored here.
import { Database, type SQLQueryBindings } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { pyCasefold } from "../transcript/py.ts";
import { dirname } from "node:path";
import {
  checkUtf8, isDict, pyAppend, pyContains, pyCount, pyEq, pyGet, pyItem, pyIter, pyJson, pyParse, pyLen, pyRepr, pySlice, pySplitlines,
  pyStr, pyStrip, pyTruthy, squash, StoreError, valueError,
} from "./python.ts";

export const LOGIN_TTL = 30 * 24 * 3600;
export const LOGIN_RENEW_INTERVAL = 5 * 60;
// The colors a chat group can have, in the order new groups take them.
export const GROUP_COLORS = ["blue", "green", "yellow", "orange", "red", "teal", "purple", "grey"] as const;
export const GROUP_NAME_MAX = 60;
export const GROUP_GOAL_MAX = 500;
export const THREAD_SUMMARY_MAX = 280;
export const THREAD_LINKS_MAX = 8;
export const THREAD_STATES = ["working", "needs_you", "waiting", "idle", "done"] as const;
export const THREAD_LINK_KINDS = ["pr", "preview", "branch", "link"] as const;
export const MODEL_PICKS_MAX = 100;
export const MODEL_PRESET_NAME_MAX = 40;
export const SETUP_TTL = 3600;

// Kept byte for byte as store.py has it: sqlite_master stores this text, and both servers share the file.
export const SCHEMA = `
CREATE TABLE IF NOT EXISTS credentials (
    id BLOB PRIMARY KEY,
    cose_key BLOB NOT NULL,
    sign_count INTEGER NOT NULL,
    label TEXT NOT NULL,
    created_at REAL NOT NULL,
    last_used_at REAL
);
CREATE TABLE IF NOT EXISTS logins (
    token_hash TEXT PRIMARY KEY,
    credential_id BLOB NOT NULL,
    created_at REAL NOT NULL,
    expires_at REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS setup_links (
    token_hash TEXT PRIMARY KEY,
    expires_at REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS push_subscriptions (
    endpoint TEXT PRIMARY KEY,
    keys_json TEXT NOT NULL,
    created_at REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS chat_groups (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    color TEXT NOT NULL,
    goal TEXT NOT NULL DEFAULT '',
    lead_session TEXT,
    created_at REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS chat_group_members (
    chat TEXT PRIMARY KEY,
    group_id TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS chat_thread_meta (
    chat TEXT PRIMARY KEY,
    task_state TEXT,
    summary TEXT NOT NULL DEFAULT '',
    links_json TEXT NOT NULL DEFAULT '[]',
    updated_at REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS inbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    chat TEXT NOT NULL,
    text TEXT NOT NULL,
    created_at REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS session_prs (
    session TEXT NOT NULL,
    repo TEXT NOT NULL,
    number INTEGER NOT NULL,
    url TEXT NOT NULL,
    title TEXT NOT NULL DEFAULT '',
    branch TEXT NOT NULL DEFAULT '',
    base TEXT NOT NULL DEFAULT '',
    state TEXT NOT NULL DEFAULT 'open',
    linked_at REAL NOT NULL,
    PRIMARY KEY (session, repo, number)
);
CREATE INDEX IF NOT EXISTS idx_logins_credential ON logins(credential_id);
CREATE INDEX IF NOT EXISTS idx_chat_group_members_group ON chat_group_members(group_id);
CREATE INDEX IF NOT EXISTS idx_session_prs_pr ON session_prs(repo, number);
`;

export type Group = { id: string; name: string; color: string; goal: string; lead_session: string | null };
export type ModelRoute = { provider: string; model: string; effort?: string; speed?: string };
export type ModelPreset = { id: string; name: string; icon: string; instructions?: string; pick: ModelRoute };
export type ThreadLink = { label: string; url: string; kind: string };
export type ThreadMeta = { task_state: string | null; summary: string; links: unknown };
export type InboxRow = { id: number; chat: string; text: string; created_at: number };
export type SessionPr = {
  session: string; repo: string; number: number; url: string; title: string; branch: string; base: string; state: string;
  linked_at: number;
};
export type Credential = { id: Uint8Array; cose_key: Uint8Array; sign_count: number; label: string };
export type CredentialRow = { id: Uint8Array; label: string; created_at: number; last_used_at: number | null };

/** Where Python's Store calls time.time() and the secrets module; injected so tests can pin them. */
export type StoreOptions = {
  clock?: () => number;
  tokenUrlsafe?: (nbytes: number) => string;
  tokenHex?: (nbytes: number) => string;
};

type Row = unknown[];

function sha256(token: string): string {
  checkUtf8(token);
  return createHash("sha256").update(token, "utf8").digest("hex");
}

function sqliteError(error: unknown): unknown {
  if (!(error instanceof Error) || error.name !== "SQLiteError") return error;
  const code = String((error as Error & { code?: string }).code ?? "");
  return new StoreError(code.startsWith("SQLITE_CONSTRAINT") ? "IntegrityError" : "OperationalError", error.message);
}

function text(value: unknown, field: string, most = 200, required = true): string {
  if (typeof value !== "string" || pyLen(value) > most || (required && !pyStrip(value))) {
    throw valueError(`A model pick needs a ${field}`);
  }
  return value;
}

/** A provider and model, plus the effort and speed when the pick is tuned. */
function modelRoute(value: unknown, tuned: boolean): ModelRoute {
  if (!isDict(value)) throw valueError("A model pick needs a provider and model");
  const route: ModelRoute = { provider: text(pyGet(value, "provider"), "provider"), model: text(pyGet(value, "model"), "model") };
  if (tuned) {
    route.effort = text(pyGet(value, "effort", ""), "effort", 40, false);
    route.speed = text(pyGet(value, "speed", ""), "speed", 40, false);
  }
  return route;
}

function modelPreset(value: unknown): ModelPreset {
  if (!isDict(value)) throw valueError("A preset needs a name and a model");
  const name = pyStrip(text(pyGet(value, "name"), "name", MODEL_PRESET_NAME_MAX));
  const id = text(pyGet(value, "id"), "id", 64);
  return { id, name, icon: text(pyGet(value, "icon", ""), "icon", 32, false), pick: modelRoute(pyGet(value, "pick"), true), ...(pyContains(value, "instructions") ? { instructions: text(pyGet(value, "instructions"), "instructions", 16000, false) } : {}) };
}

const groupOf = (r: Row): Group => ({
  id: r[0] as string, name: r[1] as string, color: r[2] as string, goal: (r[3] as string) || "", lead_session: (r[4] as string) || null,
});

const inboxRow = (r: Row): InboxRow => ({ id: r[0] as number, chat: r[1] as string, text: r[2] as string, created_at: r[3] as number });

const prRow = (r: Row): SessionPr => ({
  session: r[0] as string, repo: r[1] as string, number: r[2] as number, url: r[3] as string, title: r[4] as string,
  branch: r[5] as string, base: r[6] as string, state: r[7] as string, linked_at: r[8] as number,
});

const PR_COLUMNS = "SELECT session, repo, number, url, title, branch, base, state, linked_at FROM session_prs";

function groupName(name: unknown): string {
  const clean = pySlice(squash(pyStr(pyTruthy(name) ? name : "")), GROUP_NAME_MAX);
  if (!clean) throw valueError("Give the group a name");
  return clean;
}

function groupColor(color: unknown): string {
  if (!GROUP_COLORS.some(c => pyEq(c, color))) throw valueError(`Pick a color from ${GROUP_COLORS.join(", ")}`);
  return color as string;
}

function groupGoal(goal: unknown): string {
  if (goal === null || goal === undefined) return "";
  if (typeof goal !== "string") throw valueError("Group goal must be text");
  return pySlice(pyStrip(pySplitlines(pyStrip(goal)).map(squash).join("\n")), GROUP_GOAL_MAX);
}

function groupLead(lead: unknown): string | null {
  if (lead === null || lead === undefined) return null;
  if (typeof lead !== "string") throw valueError("Lead session must be a session id");
  const value = pyStrip(lead);
  if (!value) return null;
  if (pyLen(value) > 120) throw valueError("Lead session id is too long");
  return value;
}

function threadState(state: unknown): string | null {
  if (state === null || state === undefined || state === "") return null;
  if (!THREAD_STATES.some(s => pyEq(s, state))) throw valueError(`Pick a task state from ${THREAD_STATES.join(", ")}`);
  return state as string;
}

function threadLinks(links: unknown): ThreadLink[] {
  if (links === null || links === undefined) return [];
  if (!Array.isArray(links)) throw valueError("Links must be a list");
  return links.slice(0, THREAD_LINKS_MAX).map(item => {
    if (!isDict(item)) throw valueError("Each link needs a label and url");
    const field = (key: string, fallback: string) => {
      const value = pyGet(item, key);
      return pyStr(pyTruthy(value) ? value : fallback);
    };
    const label = pySlice(squash(field("label", "")), 60);
    const url = pyStrip(field("url", ""));
    let kind = pyStrip(field("kind", "link"));
    if (!(THREAD_LINK_KINDS as readonly string[]).includes(kind)) kind = "link";
    if (!label || !(url.startsWith("http://") || url.startsWith("https://"))) throw valueError("Each link needs a label and http(s) url");
    return { label, url, kind };
  });
}

export class Store {
  readonly db: Database;
  readonly clock: () => number;
  private readonly tokenUrlsafe: (nbytes: number) => string;
  private readonly tokenHex: (nbytes: number) => string;

  constructor(readonly path: string, options: StoreOptions = {}) {
    this.clock = options.clock ?? (() => Date.now() / 1000);
    this.tokenUrlsafe = options.tokenUrlsafe ?? (n => randomBytes(n).toString("base64url"));
    this.tokenHex = options.tokenHex ?? (n => randomBytes(n).toString("hex"));
    mkdirSync(dirname(path), { recursive: true });
    chmodSync(dirname(path), 0o700);
    this.db = new Database(path, { create: true });
    chmodSync(path, 0o600);
    // sqlite3.connect(timeout=10) waits on a locked file before any statement; match it from the start.
    this.db.run("PRAGMA busy_timeout=10000");
    this.db.run("PRAGMA journal_mode=WAL");
    this.db.run("PRAGMA synchronous=NORMAL");
    this.db.run("PRAGMA busy_timeout=10000");
    this.db.exec(SCHEMA);
    const columns = new Set(this.db.query("PRAGMA table_info(chat_groups)").values().map(row => row[1]));
    if (!columns.has("goal")) this.db.run("ALTER TABLE chat_groups ADD COLUMN goal TEXT NOT NULL DEFAULT ''");
    if (!columns.has("lead_session")) this.db.run("ALTER TABLE chat_groups ADD COLUMN lead_session TEXT");
  }

  close(): void {
    this.db.close();
  }

  /** One statement, binding like Python's sqlite3: a str with a lone surrogate can't be encoded. */
  private run(sql: string, args: SQLQueryBindings[] = []): Row[] {
    for (const arg of args) if (typeof arg === "string") checkUtf8(arg);
    try {
      return this.db.query(sql).values(...args) as Row[];
    } catch (error) {
      throw sqliteError(error);
    }
  }

  private changes(sql: string, args: SQLQueryBindings[]): { changes: number; lastInsertRowid: number } {
    for (const arg of args) if (typeof arg === "string") checkUtf8(arg);
    try {
      const result = this.db.run(sql, args);
      return { changes: result.changes, lastInsertRowid: Number(result.lastInsertRowid) };
    } catch (error) {
      throw sqliteError(error);
    }
  }

  /** BEGIN IMMEDIATE ... COMMIT, rolled back on any error, like store.py's _tx. */
  private tx<T>(body: () => T): T {
    this.run("BEGIN IMMEDIATE");
    let result: T;
    try {
      result = body();
    } catch (error) {
      if (this.db.inTransaction) this.db.run("ROLLBACK");
      throw error;
    }
    this.run("COMMIT");
    return result;
  }

  // Passkeys

  hasCredentials(): boolean {
    return this.run("SELECT 1 FROM credentials LIMIT 1").length > 0;
  }

  addCredential(credentialId: Uint8Array, coseKey: Uint8Array, signCount: number, label: string): void {
    this.run("INSERT INTO credentials (id, cose_key, sign_count, label, created_at) VALUES (?, ?, ?, ?, ?)", [
      credentialId, coseKey, signCount, label, this.clock(),
    ]);
  }

  credential(credentialId: Uint8Array): Credential | null {
    const rows = this.run("SELECT id, cose_key, sign_count, label FROM credentials WHERE id=?", [credentialId]);
    if (!rows.length) return null;
    const [id, key, count, label] = rows[0];
    return { id: id as Uint8Array, cose_key: key as Uint8Array, sign_count: count as number, label: label as string };
  }

  credentials(): CredentialRow[] {
    return this.run("SELECT id, label, created_at, last_used_at FROM credentials ORDER BY created_at").map(r => ({
      id: r[0] as Uint8Array, label: r[1] as string, created_at: r[2] as number, last_used_at: r[3] as number | null,
    }));
  }

  usedCredential(credentialId: Uint8Array, signCount: number): void {
    this.run("UPDATE credentials SET sign_count=?, last_used_at=? WHERE id=?", [signCount, this.clock(), credentialId]);
  }

  removeCredential(credentialId: Uint8Array): void {
    this.tx(() => {
      this.run("DELETE FROM credentials WHERE id=?", [credentialId]);
      this.run("DELETE FROM logins WHERE credential_id=?", [credentialId]);
    });
  }

  // Sign-in sessions

  startLogin(credentialId: Uint8Array): string {
    const token = this.tokenUrlsafe(32);
    const now = this.clock();
    this.tx(() => {
      this.run("DELETE FROM logins WHERE expires_at<?", [now]);
      this.run("INSERT INTO logins (token_hash, credential_id, created_at, expires_at) VALUES (?, ?, ?, ?)", [
        sha256(token), credentialId, now, now + LOGIN_TTL,
      ]);
    });
    return token;
  }

  /** The signed-in passkey, renewing at most once per five minutes of use. */
  login(token: string | null | undefined): Uint8Array | null {
    if (!token) return null;
    const now = this.clock();
    const rows = this.run(
      "SELECT l.credential_id, l.expires_at FROM logins l JOIN credentials c ON c.id=l.credential_id WHERE l.token_hash=?",
      [sha256(token)],
    );
    if (!rows.length || (rows[0][1] as number) < now) return null;
    const credentialId = rows[0][0] as Uint8Array;
    if ((rows[0][1] as number) <= now + LOGIN_TTL - LOGIN_RENEW_INTERVAL) {
      this.run("UPDATE logins SET expires_at=? WHERE token_hash=?", [now + LOGIN_TTL, sha256(token)]);
    }
    return credentialId;
  }

  endLogin(token: string | null | undefined): void {
    if (token) this.run("DELETE FROM logins WHERE token_hash=?", [sha256(token)]);
  }

  // Setup links: the only way to add the first passkey.

  newSetupLink(): string {
    const token = this.tokenUrlsafe(32);
    const now = this.clock();
    this.tx(() => {
      this.run("DELETE FROM setup_links WHERE expires_at<?", [now]);
      this.run("INSERT INTO setup_links (token_hash, expires_at) VALUES (?, ?)", [sha256(token), now + SETUP_TTL]);
    });
    return token;
  }

  setupLinkValid(token: string | null | undefined): boolean {
    if (!token) return false;
    const rows = this.run("SELECT expires_at FROM setup_links WHERE token_hash=?", [sha256(token)]);
    return rows.length > 0 && (rows[0][0] as number) >= this.clock();
  }

  useSetupLink(token: string): boolean {
    const hash = sha256(token);
    return this.changes("DELETE FROM setup_links WHERE token_hash=? AND expires_at>=?", [hash, this.clock()]).changes === 1;
  }

  // Small settings

  meta(key: string, fallback: unknown = null): unknown {
    const rows = this.run("SELECT value FROM meta WHERE key=?", [key]);
    return rows.length ? pyParse(rows[0][0] as string) : fallback;
  }

  setMeta(key: string, value: unknown): void {
    this.run("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", [key, pyJson(value)]);
  }

  // Model presets and favorites: the owner's picks in the model picker, kept here so every
  // device sees the same ones and a cleared browser loses none of them.

  private presetKey(profile = this.meta("profile", "default")) {
    return profile === "default" ? "model_presets" : `model_presets:${profile}`;
  }

  modelPicks(profile?: string): { presets: unknown; favorites: unknown } {
    return { presets: this.meta(this.presetKey(profile), []), favorites: this.meta("model_favorites", []) };
  }

  /** Add a preset, or replace the one with its id. */
  putModelPreset(value: unknown, profile?: string): { presets: unknown; favorites: unknown } {
    const preset = modelPreset(value);
    const presets = this.metaList(this.presetKey(profile));
    const ids = pyIter(presets).map(p => pyItem(p, "id"));
    const at = ids.findIndex(id => pyEq(id, preset.id));
    if (at >= 0) (presets as unknown[])[at] = preset;
    else if (pyCount(presets) >= MODEL_PICKS_MAX) throw valueError(`Keep it to ${MODEL_PICKS_MAX} presets`);
    else pyAppend(presets, preset);
    this.setMeta(this.presetKey(profile), presets);
    return this.modelPicks(profile);
  }

  removeModelPreset(presetId: unknown, profile?: string): { presets: unknown; favorites: unknown } {
    const presets = this.metaList(this.presetKey(profile));
    this.setMeta(this.presetKey(profile), pyIter(presets).filter(p => !pyEq(pyItem(p, "id"), presetId)));
    return this.modelPicks(profile);
  }

  findPreset(name: unknown, profile?: string): ModelPreset {
    if (typeof name !== "string" || !pyStrip(name)) throw valueError("Choose a preset by name");
    const rows = pyIter(this.modelPicks(profile).presets);
    const ids = rows.filter(p => pyItem(p, "id") === name);
    const matches = ids.length ? ids : rows.filter(p => pyCasefold(pyItem(p, "name") as string) === pyCasefold(pyStrip(name)));
    if (matches.length !== 1) throw valueError(`Unknown or ambiguous preset: ${name}`);
    return modelPreset(matches[0]);
  }

  spawnPick(body: Parameters<typeof pyGet>[0]) {
    const profile = this.meta("profile", "default") as string;
    if (pyGet(body, "profile", profile) !== profile) throw valueError("Switch Portal to the spawning profile first");
    const preset = this.findPreset(pyGet(body, "preset"), profile);
    return { ...preset.pick, presetId: preset.id };
  }

  newPresetId() { return this.tokenHex(16); }

  /** Star a model (with or without tuning), or unstar it if it's already starred. */
  toggleModelFavorite(value: unknown): { presets: unknown; favorites: unknown } {
    const favorite = modelRoute(value, pyContains(pyTruthy(value) ? value : {}, "effort"));
    const favorites = this.metaList("model_favorites");
    const kept = pyIter(favorites).filter(f => !pyEq(f, favorite));
    if (kept.length === pyCount(favorites)) {
      if (kept.length >= MODEL_PICKS_MAX) throw valueError(`Keep it to ${MODEL_PICKS_MAX} favorites`);
      kept.push(favorite);
    }
    this.setMeta("model_favorites", kept);
    return this.modelPicks();
  }

  private metaList(key: string): unknown {
    const rows = this.run("SELECT value FROM meta WHERE key=?", [key]);
    return rows.length ? pyParse(rows[0][0] as string) : [];
  }

  // Chat groups: named, colored sets of chats, kept by each chat's thread id (it outlives a
  // session rotating under it). A chat is in at most one group.

  groups(): Group[] {
    return this.run("SELECT id, name, color, goal, lead_session FROM chat_groups ORDER BY created_at").map(groupOf);
  }

  private findGroup(ref: unknown): Group {
    const clean = pyStrip(pyStr(pyTruthy(ref) ? ref : ""));
    const rows = this.run(
      "SELECT id, name, color, goal, lead_session FROM chat_groups WHERE id=? OR name=? COLLATE NOCASE ORDER BY id=? DESC LIMIT 1",
      [clean, clean, clean],
    );
    if (!rows.length) throw valueError(`No group called ${pyRepr(clean)}`);
    return groupOf(rows[0]);
  }

  /** A group by id, or by name ignoring case. */
  group(ref: unknown): Group {
    return this.findGroup(ref);
  }

  createGroup(name: unknown, color: unknown = null, goal: unknown = "", leadSession: unknown = null): Group {
    const cleanName = groupName(name), cleanGoal = groupGoal(goal), lead = groupLead(leadSession);
    return this.tx(() => {
      if (this.run("SELECT 1 FROM chat_groups WHERE name=? COLLATE NOCASE", [cleanName]).length) {
        throw valueError(`There's already a group called ${pyRepr(cleanName)}`);
      }
      let picked = color;
      if (picked === null || picked === undefined) {
        const used = this.run("SELECT color FROM chat_groups").map(r => r[0]);
        const count = (c: string) => used.filter(u => u === c).length;
        picked = GROUP_COLORS.reduce((best, c) => (count(c) < count(best) ? c : best));
      }
      // Python builds the id before it checks the color, so a refused color still uses one up.
      const id = this.tokenHex(6);
      const group: Group = { id, name: cleanName, color: groupColor(picked), goal: cleanGoal, lead_session: lead };
      this.run("INSERT INTO chat_groups (id, name, color, goal, lead_session, created_at) VALUES (?, ?, ?, ?, ?, ?)", [
        group.id, cleanName, group.color, cleanGoal, lead, this.clock(),
      ]);
      return group;
    });
  }

  /** null or a missing name/color leaves it; a goal or lead_session key that is present sets it, even to null. */
  updateGroup(ref: unknown, changes: { name?: unknown; color?: unknown; goal?: unknown; lead_session?: unknown } = {}): Group {
    const has = (key: string) => Object.hasOwn(changes, key);
    const name = changes.name === null || changes.name === undefined ? null : groupName(changes.name);
    const color = changes.color === null || changes.color === undefined ? null : groupColor(changes.color);
    const goal = has("goal") ? groupGoal(changes.goal) : undefined;
    const lead = has("lead_session") ? groupLead(changes.lead_session) : undefined;
    return this.tx(() => {
      const group = this.findGroup(ref);
      if (name !== null) {
        if (this.run("SELECT 1 FROM chat_groups WHERE name=? COLLATE NOCASE AND id<>?", [name, group.id]).length) {
          throw valueError(`There's already a group called ${pyRepr(name)}`);
        }
        group.name = name;
      }
      if (color !== null) group.color = color;
      if (goal !== undefined) group.goal = goal;
      if (lead !== undefined) group.lead_session = lead;
      this.run("UPDATE chat_groups SET name=?, color=?, goal=?, lead_session=? WHERE id=?", [
        group.name, group.color, group.goal, group.lead_session, group.id,
      ]);
      return group;
    });
  }

  /** Clear lead_session on any group pointing at `session` (except `keepGroupId`). */
  clearLeadSession(session: string | null | undefined, keepGroupId: string | null = null): void {
    if (!session) return;
    this.tx(() => {
      if (keepGroupId) this.run("UPDATE chat_groups SET lead_session=NULL WHERE lead_session=? AND id<>?", [session, keepGroupId]);
      else this.run("UPDATE chat_groups SET lead_session=NULL WHERE lead_session=?", [session]);
    });
  }

  /** Remove a group. Its chats stay; they're just no longer grouped. */
  deleteGroup(ref: unknown): Group {
    return this.tx(() => {
      const group = this.findGroup(ref);
      this.run("DELETE FROM chat_group_members WHERE group_id=?", [group.id]);
      this.run("DELETE FROM chat_groups WHERE id=?", [group.id]);
      return group;
    });
  }

  /** Put a chat in a group (moving it out of any other), or take it out with ref null. */
  setChatGroup(chat: string, ref: unknown): Group | null {
    if (ref === null || ref === undefined) {
      this.run("DELETE FROM chat_group_members WHERE chat=?", [chat]);
      return null;
    }
    return this.tx(() => {
      const group = this.findGroup(ref);
      this.run("INSERT OR REPLACE INTO chat_group_members (chat, group_id) VALUES (?, ?)", [chat, group.id]);
      return group;
    });
  }

  /** chat -> its group, in row order. */
  chatGroups(): Map<string, Group> {
    const rows = this.run(
      "SELECT m.chat, g.id, g.name, g.color, g.goal, g.lead_session FROM chat_group_members m JOIN chat_groups g ON g.id=m.group_id",
    );
    return new Map(rows.map(r => [r[0] as string, groupOf(r.slice(1))]));
  }

  /** All chat ids belonging to a group (including archived chats). */
  groupChats(groupId: string): string[] {
    return this.run("SELECT chat FROM chat_group_members WHERE group_id=?", [groupId]).map(r => r[0] as string);
  }

  /** Save optional agent-reported state, summary, or links for a chat thread. A present key sets it, even to null. */
  setThreadMeta(chat: string, changes: { task_state?: unknown; summary?: unknown; links?: unknown } = {}): ThreadMeta {
    return this.tx(() => {
      const row = this.run("SELECT task_state, summary, links_json FROM chat_thread_meta WHERE chat=?", [chat])[0];
      let state = row ? (row[0] as string | null) : null;
      let summary = row ? (row[1] as string) : "";
      let links: unknown = row && row[2] ? pyParse(row[2] as string) : [];
      if (Object.hasOwn(changes, "task_state")) state = threadState(changes.task_state);
      if (Object.hasOwn(changes, "summary")) {
        const value = changes.summary;
        if (value === null || value === undefined) summary = "";
        else if (typeof value !== "string") throw valueError("Summary must be text");
        else summary = pySlice(squash(value), THREAD_SUMMARY_MAX);
      }
      if (Object.hasOwn(changes, "links")) links = threadLinks(changes.links);
      if (state === null && !summary && !pyTruthy(links)) {
        this.run("DELETE FROM chat_thread_meta WHERE chat=?", [chat]);
        return { task_state: null, summary: "", links: [] };
      }
      this.run("INSERT OR REPLACE INTO chat_thread_meta (chat, task_state, summary, links_json, updated_at) VALUES (?, ?, ?, ?, ?)", [
        chat, state, summary, pyJson(links), this.clock(),
      ]);
      return { task_state: state, summary, links };
    });
  }

  threadMetaMap(): Map<string, ThreadMeta> {
    const rows = this.run("SELECT chat, task_state, summary, links_json FROM chat_thread_meta");
    return new Map(rows.map(r => [r[0] as string, {
      task_state: r[1] as string | null,
      summary: (r[2] as string) || "",
      links: r[3] ? pyParse(r[3] as string) : [],
    }]));
  }

  // Push subscriptions

  addPush(endpoint: string, keys: unknown): void {
    this.run("INSERT OR REPLACE INTO push_subscriptions (endpoint, keys_json, created_at) VALUES (?, ?, ?)", [
      endpoint, pyJson(keys), this.clock(),
    ]);
  }

  pushes(): Array<{ endpoint: string; keys: unknown }> {
    return this.run("SELECT endpoint, keys_json FROM push_subscriptions").map(r => ({
      endpoint: r[0] as string, keys: pyParse(r[1] as string),
    }));
  }

  removePush(endpoint: string): void {
    this.run("DELETE FROM push_subscriptions WHERE endpoint=?", [endpoint]);
  }

  // Inbox: messages the gateway delivers to the portal (cron results, send_message).

  deliver(chat: string, text: string): number {
    return this.changes("INSERT INTO inbox (chat, text, created_at) VALUES (?, ?, ?)", [chat, text, this.clock()]).lastInsertRowid;
  }

  inbox(limit = 200): InboxRow[] {
    return this.run("SELECT id, chat, text, created_at FROM inbox ORDER BY id DESC LIMIT ?", [limit]).map(inboxRow);
  }

  /** The next replay batch, oldest first, without skipping an older backlog. */
  inboxAfter(cursor = 0, limit = 50): InboxRow[] {
    return this.run("SELECT id, chat, text, created_at FROM inbox WHERE id>? ORDER BY id ASC LIMIT ?", [cursor, limit]).map(inboxRow);
  }

  // Session PR links: explicit chat <-> GitHub PR attachments registered by agents.

  attachSessionPr(
    session: string,
    pr: { repo: string; number: number; url: string; title?: string; branch?: string; base?: string; state?: string },
  ): SessionPr {
    const { repo, number, url, title = "", branch = "", base = "", state = "open" } = pr;
    const cleanState = ["open", "merged", "closed"].includes(state) ? state : "open";
    const now = this.clock();
    this.run(
      "INSERT INTO session_prs (session, repo, number, url, title, branch, base, state, linked_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT(session, repo, number) DO UPDATE SET " +
        "url=excluded.url, " +
        "title=CASE WHEN excluded.title<>'' THEN excluded.title ELSE session_prs.title END, " +
        "branch=CASE WHEN excluded.branch<>'' THEN excluded.branch ELSE session_prs.branch END, " +
        "base=CASE WHEN excluded.base<>'' THEN excluded.base ELSE session_prs.base END, " +
        "state=excluded.state, " +
        "linked_at=excluded.linked_at",
      [session, repo, number, url, pySlice(title, 200), pySlice(branch, 160), pySlice(base, 160), cleanState, now],
    );
    return prRow(this.run(`${PR_COLUMNS} WHERE session=? AND repo=? AND number=?`, [session, repo, number])[0]);
  }

  /** Record where a linked PR ended up ("merged" or "closed") on every chat that links it. */
  setSessionPrState(repo: string, number: number, state: string): void {
    this.run("UPDATE session_prs SET state=? WHERE repo=? AND number=?", [state, repo, number]);
  }

  detachSessionPr(session: string, repo: string, number: number): boolean {
    return this.changes("DELETE FROM session_prs WHERE session=? AND repo=? AND number=?", [session, repo, number]).changes > 0;
  }

  sessionPrs(session: string | null = null): SessionPr[] {
    const rows = session !== null
      ? this.run(`${PR_COLUMNS} WHERE session=? ORDER BY linked_at DESC`, [session])
      : this.run(`${PR_COLUMNS} ORDER BY linked_at DESC`);
    return rows.map(prRow);
  }

  hasSessionPrs(): boolean {
    return this.run("SELECT 1 FROM session_prs LIMIT 1").length > 0;
  }

  /** PR links matching any of `keys` (e.g. canonical chat id plus an unmigrated legacy session id), deduped newest first. */
  sessionPrsForKeys(keys: readonly string[]): SessionPr[] {
    const unique = [...new Set(keys.filter(Boolean))];
    if (unique.length === 0) return [];
    if (unique.length === 1) return this.sessionPrs(unique[0]!);
    const marks = unique.map(() => "?").join(", ");
    const rows = this.run(`${PR_COLUMNS} WHERE session IN (${marks}) ORDER BY linked_at DESC`, unique).map(prRow);
    const seen = new Set<string>();
    const out: SessionPr[] = [];
    for (const row of rows) {
      const k = `${row.repo}#${row.number}`;
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(row);
    }
    return out;
  }

  /** Distinct stored chat/session refs in `chat_groups.lead_session` and `session_prs.session`, for one-time migration. */
  storedChatRefs(): string[] {
    const refs = new Set<string>();
    for (const [lead] of this.run("SELECT DISTINCT lead_session FROM chat_groups WHERE lead_session IS NOT NULL AND lead_session <> ''")) {
      if (typeof lead === "string" && lead) refs.add(lead);
    }
    for (const [session] of this.run("SELECT DISTINCT session FROM session_prs WHERE session <> ''")) {
      if (typeof session === "string" && session) refs.add(session);
    }
    return [...refs];
  }

  /** Idempotently rewrite legacy session ids in `chat_groups.lead_session` and `session_prs.session` to their stable `chat_id`. */
  migrateChatRefs(chatBySession: ReadonlyMap<string, string>): { groups: number; prs: number } {
    const pairs = [...chatBySession.entries()].filter(([sid, chat]) => sid && chat && sid !== chat);
    if (pairs.length === 0) return { groups: 0, prs: 0 };
    return this.tx(() => {
      let groups = 0;
      let prs = 0;
      for (const [sid, chat] of pairs) {
        groups += this.changes("UPDATE chat_groups SET lead_session=? WHERE lead_session=?", [chat, sid]).changes;
        const moved = this.changes(
          "INSERT INTO session_prs (session, repo, number, url, title, branch, base, state, linked_at) " +
            "SELECT ?, repo, number, url, title, branch, base, state, linked_at FROM session_prs WHERE session=? " +
            "ON CONFLICT(session, repo, number) DO UPDATE SET " +
            "url=CASE WHEN excluded.linked_at >= session_prs.linked_at THEN excluded.url ELSE session_prs.url END, " +
            "title=CASE WHEN excluded.title<>'' AND (session_prs.title='' OR excluded.linked_at >= session_prs.linked_at) THEN excluded.title ELSE session_prs.title END, " +
            "branch=CASE WHEN excluded.branch<>'' AND (session_prs.branch='' OR excluded.linked_at >= session_prs.linked_at) THEN excluded.branch ELSE session_prs.branch END, " +
            "base=CASE WHEN excluded.base<>'' AND (session_prs.base='' OR excluded.linked_at >= session_prs.linked_at) THEN excluded.base ELSE session_prs.base END, " +
            "state=CASE WHEN excluded.linked_at >= session_prs.linked_at THEN excluded.state ELSE session_prs.state END, " +
            "linked_at=MAX(session_prs.linked_at, excluded.linked_at)",
          [chat, sid],
        ).changes;
        if (moved > 0) {
          this.run("DELETE FROM session_prs WHERE session=?", [sid]);
          prs += moved;
        }
      }
      return { groups, prs };
    });
  }
}
