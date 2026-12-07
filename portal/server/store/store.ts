// The portal's own data: passkeys, sign-in sessions, setup links, push subscriptions, inbox, groups, and model picks.
import { Database, type SQLQueryBindings } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { BadRequestError, isRecord, squash, trimLines } from "../errors.ts";

export const LOGIN_TTL = 30 * 24 * 3600;
export const LOGIN_RENEW_INTERVAL = 5 * 60;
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
export type ThreadMeta = { task_state: string | null; summary: string; links: ThreadLink[] };
export type InboxRow = { id: number; chat: string; text: string; created_at: number };
export type SessionPr = {
  session: string; repo: string; number: number; url: string; title: string; branch: string; base: string; state: string;
  linked_at: number;
};
export type Credential = { id: Uint8Array; cose_key: Uint8Array; sign_count: number; label: string };
export type CredentialRow = { id: Uint8Array; label: string; created_at: number; last_used_at: number | null };

export type StoreOptions = {
  clock?: () => number;
  tokenUrlsafe?: (nbytes: number) => string;
  tokenHex?: (nbytes: number) => string;
};

type Row = unknown[];

const sha256 = (token: string) => createHash("sha256").update(token, "utf8").digest("hex");
const sliceChars = (s: string, max: number) => Array.from(s).slice(0, max).join("");
const charLen = (s: string) => Array.from(s).length;

function text(value: unknown, field: string, most = 200, required = true): string {
  if (typeof value !== "string" || charLen(value) > most || (required && !value.trim())) {
    throw new BadRequestError(`A model pick needs a ${field}`);
  }
  return value;
}

function modelRoute(value: unknown, tuned: boolean): ModelRoute {
  if (!isRecord(value)) throw new BadRequestError("A model pick needs a provider and model");
  const route: ModelRoute = { provider: text(value.provider, "provider"), model: text(value.model, "model") };
  if (tuned) {
    route.effort = text(value.effort ?? "", "effort", 40, false);
    route.speed = text(value.speed ?? "", "speed", 40, false);
  }
  return route;
}

function sameRoute(a: unknown, b: ModelRoute): boolean {
  if (!isRecord(a)) return false;
  return a.provider === b.provider && a.model === b.model && a.effort === b.effort && a.speed === b.speed;
}

function modelPreset(value: unknown): ModelPreset {
  if (!isRecord(value)) throw new BadRequestError("A preset needs a name and a model");
  const name = text(value.name, "name", MODEL_PRESET_NAME_MAX).trim();
  const id = text(value.id, "id", 64);
  return {
    id,
    name,
    icon: text(value.icon ?? "", "icon", 32, false),
    pick: modelRoute(value.pick, true),
    ...(Object.hasOwn(value, "instructions") ? { instructions: text(value.instructions, "instructions", 16000, false) } : {}),
  };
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
  const clean = sliceChars(squash(name ? String(name) : ""), GROUP_NAME_MAX);
  if (!clean) throw new BadRequestError("Give the group a name");
  return clean;
}

function groupColor(color: unknown): string {
  if (typeof color !== "string" || !(GROUP_COLORS as readonly string[]).includes(color)) {
    throw new BadRequestError(`Pick a color from ${GROUP_COLORS.join(", ")}`);
  }
  return color;
}

function groupGoal(goal: unknown): string {
  if (goal === null || goal === undefined) return "";
  if (typeof goal !== "string") throw new BadRequestError("Group goal must be text");
  return sliceChars(trimLines(goal.trim()).map(squash).join("\n").trim(), GROUP_GOAL_MAX);
}

function groupLead(lead: unknown): string | null {
  if (lead === null || lead === undefined) return null;
  if (typeof lead !== "string") throw new BadRequestError("Lead session must be a session id");
  const value = lead.trim();
  if (!value) return null;
  if (charLen(value) > 120) throw new BadRequestError("Lead session id is too long");
  return value;
}

function threadState(state: unknown): string | null {
  if (state === null || state === undefined || state === "") return null;
  if (typeof state !== "string" || !(THREAD_STATES as readonly string[]).includes(state)) {
    throw new BadRequestError(`Pick a task state from ${THREAD_STATES.join(", ")}`);
  }
  return state;
}

function threadLinks(links: unknown): ThreadLink[] {
  if (links === null || links === undefined) return [];
  if (!Array.isArray(links)) throw new BadRequestError("Links must be a list");
  return links.slice(0, THREAD_LINKS_MAX).map((item) => {
    if (!isRecord(item)) throw new BadRequestError("Each link needs a label and url");
    const label = sliceChars(squash(item.label ? String(item.label) : ""), 60);
    const url = (item.url ? String(item.url) : "").trim();
    let kind = (item.kind ? String(item.kind) : "link").trim();
    if (!(THREAD_LINK_KINDS as readonly string[]).includes(kind)) kind = "link";
    if (!label || !(url.startsWith("http://") || url.startsWith("https://"))) {
      throw new BadRequestError("Each link needs a label and http(s) url");
    }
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
    this.tokenUrlsafe = options.tokenUrlsafe ?? ((n) => randomBytes(n).toString("base64url"));
    this.tokenHex = options.tokenHex ?? ((n) => randomBytes(n).toString("hex"));
    mkdirSync(dirname(path), { recursive: true });
    chmodSync(dirname(path), 0o700);
    this.db = new Database(path, { create: true });
    chmodSync(path, 0o600);
    this.db.run("PRAGMA busy_timeout=10000");
    this.db.run("PRAGMA journal_mode=WAL");
    this.db.run("PRAGMA synchronous=NORMAL");
    this.db.exec(SCHEMA);
    const columns = new Set(this.db.query("PRAGMA table_info(chat_groups)").values().map((row) => row[1]));
    if (!columns.has("goal")) this.db.run("ALTER TABLE chat_groups ADD COLUMN goal TEXT NOT NULL DEFAULT ''");
    if (!columns.has("lead_session")) this.db.run("ALTER TABLE chat_groups ADD COLUMN lead_session TEXT");
  }

  close(): void {
    this.db.close();
  }

  private run(sql: string, args: SQLQueryBindings[] = []): Row[] {
    return this.db.query(sql).values(...args) as Row[];
  }

  private changes(sql: string, args: SQLQueryBindings[]): { changes: number; lastInsertRowid: number } {
    const result = this.db.run(sql, args);
    return { changes: result.changes, lastInsertRowid: Number(result.lastInsertRowid) };
  }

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
    const [id, key, count, label] = rows[0]!;
    return { id: id as Uint8Array, cose_key: key as Uint8Array, sign_count: count as number, label: label as string };
  }

  credentials(): CredentialRow[] {
    return this.run("SELECT id, label, created_at, last_used_at FROM credentials ORDER BY created_at").map((r) => ({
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

  login(token: string | null | undefined): Uint8Array | null {
    if (!token) return null;
    const now = this.clock();
    const rows = this.run(
      "SELECT l.credential_id, l.expires_at FROM logins l JOIN credentials c ON c.id=l.credential_id WHERE l.token_hash=?",
      [sha256(token)],
    );
    if (!rows.length || (rows[0]![1] as number) < now) return null;
    const credentialId = rows[0]![0] as Uint8Array;
    if ((rows[0]![1] as number) <= now + LOGIN_TTL - LOGIN_RENEW_INTERVAL) {
      this.run("UPDATE logins SET expires_at=? WHERE token_hash=?", [now + LOGIN_TTL, sha256(token)]);
    }
    return credentialId;
  }

  endLogin(token: string | null | undefined): void {
    if (token) this.run("DELETE FROM logins WHERE token_hash=?", [sha256(token)]);
  }

  // Setup links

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
    return rows.length > 0 && (rows[0]![0] as number) >= this.clock();
  }

  useSetupLink(token: string): boolean {
    const hash = sha256(token);
    return this.changes("DELETE FROM setup_links WHERE token_hash=? AND expires_at>=?", [hash, this.clock()]).changes === 1;
  }

  // Small settings

  meta(key: string, fallback: unknown = null): unknown {
    const rows = this.run("SELECT value FROM meta WHERE key=?", [key]);
    return rows.length ? JSON.parse(rows[0]![0] as string) : fallback;
  }

  setMeta(key: string, value: unknown): void {
    this.run("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", [key, JSON.stringify(value)]);
  }

  // Model presets and favorites

  private presetKey(profile = this.meta("profile", "default")) {
    return profile === "default" ? "model_presets" : `model_presets:${profile}`;
  }

  modelPicks(profile?: string): { presets: unknown[]; favorites: unknown[] } {
    return { presets: this.metaList(this.presetKey(profile)), favorites: this.metaList("model_favorites") };
  }

  putModelPreset(value: unknown, profile?: string): { presets: unknown[]; favorites: unknown[] } {
    const preset = modelPreset(value);
    const presets = this.metaList(this.presetKey(profile));
    const at = presets.findIndex((p) => isRecord(p) && p.id === preset.id);
    if (at >= 0) presets[at] = preset;
    else if (presets.length >= MODEL_PICKS_MAX) throw new BadRequestError(`Keep it to ${MODEL_PICKS_MAX} presets`);
    else presets.push(preset);
    this.setMeta(this.presetKey(profile), presets);
    return this.modelPicks(profile);
  }

  removeModelPreset(presetId: unknown, profile?: string): { presets: unknown[]; favorites: unknown[] } {
    const presets = this.metaList(this.presetKey(profile));
    this.setMeta(this.presetKey(profile), presets.filter((p) => !(isRecord(p) && p.id === presetId)));
    return this.modelPicks(profile);
  }

  findPreset(name: unknown, profile?: string): ModelPreset {
    if (typeof name !== "string" || !name.trim()) throw new BadRequestError("Choose a preset by name");
    const rows = this.modelPicks(profile).presets;
    const ids = rows.filter((p) => isRecord(p) && p.id === name);
    const needle = name.trim().toLowerCase();
    const matches = ids.length ? ids : rows.filter((p) => isRecord(p) && typeof p.name === "string" && p.name.toLowerCase() === needle);
    if (matches.length !== 1) throw new BadRequestError(`Unknown or ambiguous preset: ${name}`);
    return modelPreset(matches[0]);
  }

  spawnPick(body: Record<string, unknown>) {
    const profile = this.meta("profile", "default") as string;
    const requested = Object.hasOwn(body, "profile") ? body.profile : profile;
    if (requested !== profile) throw new BadRequestError("Switch Portal to the spawning profile first");
    const preset = this.findPreset(body.preset, profile);
    return { ...preset.pick, presetId: preset.id };
  }

  newPresetId() {
    return this.tokenHex(16);
  }

  toggleModelFavorite(value: unknown): { presets: unknown[]; favorites: unknown[] } {
    const favorite = modelRoute(value, isRecord(value) && Object.hasOwn(value, "effort"));
    const favorites = this.metaList("model_favorites");
    const kept = favorites.filter((f) => !sameRoute(f, favorite));
    if (kept.length === favorites.length) {
      if (kept.length >= MODEL_PICKS_MAX) throw new BadRequestError(`Keep it to ${MODEL_PICKS_MAX} favorites`);
      kept.push(favorite);
    }
    this.setMeta("model_favorites", kept);
    return this.modelPicks();
  }

  private metaList(key: string): unknown[] {
    const rows = this.run("SELECT value FROM meta WHERE key=?", [key]);
    if (!rows.length) return [];
    const parsed: unknown = JSON.parse(rows[0]![0] as string);
    return Array.isArray(parsed) ? parsed : [];
  }

  // Chat groups

  groups(): Group[] {
    return this.run("SELECT id, name, color, goal, lead_session FROM chat_groups ORDER BY created_at").map(groupOf);
  }

  private findGroup(ref: unknown): Group {
    const clean = (ref ? String(ref) : "").trim();
    const rows = this.run(
      "SELECT id, name, color, goal, lead_session FROM chat_groups WHERE id=? OR name=? COLLATE NOCASE ORDER BY id=? DESC LIMIT 1",
      [clean, clean, clean],
    );
    if (!rows.length) throw new BadRequestError(`No group called ${JSON.stringify(clean)}`);
    return groupOf(rows[0]!);
  }

  group(ref: unknown): Group {
    return this.findGroup(ref);
  }

  createGroup(name: unknown, color: unknown = null, goal: unknown = "", leadSession: unknown = null): Group {
    const cleanName = groupName(name), cleanGoal = groupGoal(goal), lead = groupLead(leadSession);
    return this.tx(() => {
      if (this.run("SELECT 1 FROM chat_groups WHERE name=? COLLATE NOCASE", [cleanName]).length) {
        throw new BadRequestError(`There's already a group called ${JSON.stringify(cleanName)}`);
      }
      let picked = color;
      if (picked === null || picked === undefined) {
        const used = this.run("SELECT color FROM chat_groups").map((r) => r[0]);
        const count = (c: string) => used.filter((u) => u === c).length;
        picked = GROUP_COLORS.reduce((best, c) => (count(c) < count(best) ? c : best));
      }
      const id = this.tokenHex(6);
      const group: Group = { id, name: cleanName, color: groupColor(picked), goal: cleanGoal, lead_session: lead };
      this.run("INSERT INTO chat_groups (id, name, color, goal, lead_session, created_at) VALUES (?, ?, ?, ?, ?, ?)", [
        group.id, cleanName, group.color, cleanGoal, lead, this.clock(),
      ]);
      return group;
    });
  }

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
          throw new BadRequestError(`There's already a group called ${JSON.stringify(name)}`);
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

  clearLeadSession(session: string | null | undefined, keepGroupId: string | null = null): void {
    if (!session) return;
    this.tx(() => {
      if (keepGroupId) this.run("UPDATE chat_groups SET lead_session=NULL WHERE lead_session=? AND id<>?", [session, keepGroupId]);
      else this.run("UPDATE chat_groups SET lead_session=NULL WHERE lead_session=?", [session]);
    });
  }

  deleteGroup(ref: unknown): Group {
    return this.tx(() => {
      const group = this.findGroup(ref);
      this.run("DELETE FROM chat_group_members WHERE group_id=?", [group.id]);
      this.run("DELETE FROM chat_groups WHERE id=?", [group.id]);
      return group;
    });
  }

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

  chatGroups(): Map<string, Group> {
    const rows = this.run(
      "SELECT m.chat, g.id, g.name, g.color, g.goal, g.lead_session FROM chat_group_members m JOIN chat_groups g ON g.id=m.group_id",
    );
    return new Map(rows.map((r) => [r[0] as string, groupOf(r.slice(1))]));
  }

  groupChats(groupId: string): string[] {
    return this.run("SELECT chat FROM chat_group_members WHERE group_id=?", [groupId]).map((r) => r[0] as string);
  }

  setThreadMeta(chat: string, changes: { task_state?: unknown; summary?: unknown; links?: unknown } = {}): ThreadMeta {
    return this.tx(() => {
      const row = this.run("SELECT task_state, summary, links_json FROM chat_thread_meta WHERE chat=?", [chat])[0];
      let state = row ? (row[0] as string | null) : null;
      let summary = row ? (row[1] as string) : "";
      let links: ThreadLink[] = row && row[2] ? (JSON.parse(row[2] as string) as ThreadLink[]) : [];
      if (Object.hasOwn(changes, "task_state")) state = threadState(changes.task_state);
      if (Object.hasOwn(changes, "summary")) {
        const value = changes.summary;
        if (value === null || value === undefined) summary = "";
        else if (typeof value !== "string") throw new BadRequestError("Summary must be text");
        else summary = sliceChars(squash(value), THREAD_SUMMARY_MAX);
      }
      if (Object.hasOwn(changes, "links")) links = threadLinks(changes.links);
      if (state === null && !summary && !links.length) {
        this.run("DELETE FROM chat_thread_meta WHERE chat=?", [chat]);
        return { task_state: null, summary: "", links: [] };
      }
      this.run("INSERT OR REPLACE INTO chat_thread_meta (chat, task_state, summary, links_json, updated_at) VALUES (?, ?, ?, ?, ?)", [
        chat, state, summary, JSON.stringify(links), this.clock(),
      ]);
      return { task_state: state, summary, links };
    });
  }

  threadMetaMap(): Map<string, ThreadMeta> {
    const rows = this.run("SELECT chat, task_state, summary, links_json FROM chat_thread_meta");
    return new Map(rows.map((r) => [r[0] as string, {
      task_state: r[1] as string | null,
      summary: (r[2] as string) || "",
      links: r[3] ? (JSON.parse(r[3] as string) as ThreadLink[]) : [],
    }]));
  }

  // Push subscriptions

  addPush(endpoint: string, keys: unknown): void {
    this.run("INSERT OR REPLACE INTO push_subscriptions (endpoint, keys_json, created_at) VALUES (?, ?, ?)", [
      endpoint, JSON.stringify(keys), this.clock(),
    ]);
  }

  pushes(): Array<{ endpoint: string; keys: unknown }> {
    return this.run("SELECT endpoint, keys_json FROM push_subscriptions").map((r) => ({
      endpoint: r[0] as string, keys: JSON.parse(r[1] as string),
    }));
  }

  removePush(endpoint: string): void {
    this.run("DELETE FROM push_subscriptions WHERE endpoint=?", [endpoint]);
  }

  // Inbox

  deliver(chat: string, text: string): number {
    return this.changes("INSERT INTO inbox (chat, text, created_at) VALUES (?, ?, ?)", [chat, text, this.clock()]).lastInsertRowid;
  }

  inbox(limit = 200): InboxRow[] {
    return this.run("SELECT id, chat, text, created_at FROM inbox ORDER BY id DESC LIMIT ?", [limit]).map(inboxRow);
  }

  inboxAfter(cursor = 0, limit = 50): InboxRow[] {
    return this.run("SELECT id, chat, text, created_at FROM inbox WHERE id>? ORDER BY id ASC LIMIT ?", [cursor, limit]).map(inboxRow);
  }

  // Session PR links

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
      [session, repo, number, url, sliceChars(title, 200), sliceChars(branch, 160), sliceChars(base, 160), cleanState, now],
    );
    return prRow(this.run(`${PR_COLUMNS} WHERE session=? AND repo=? AND number=?`, [session, repo, number])[0]!);
  }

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
