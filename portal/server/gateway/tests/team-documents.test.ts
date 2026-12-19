import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AppConfigSchema } from "../../../../agent/src/config/index.ts";
import { openDatabase } from "../../../../agent/src/db/database.ts";
import { publishTeamFiles, stageFile } from "../../../../agent/src/tools/team-workspace.ts";
import { ToolRegistry } from "../../../../agent/src/tools/registry.ts";
import { teamDocumentTools } from "../delegation/team-documents.ts";
import { createAgentFacade } from "../facade.ts";
import { directoryServer } from "./slack-host.ts";
import { personProfile, teamDiscordToken } from "../delegation/people.ts";
import { profileScope } from "../delegation/slack-profiles.ts";
import { turnPolicy } from "../policy.ts";
import { NakoRuntime, type TurnRequest } from "../runtime.ts";

const doc = "https://docs.google.com/document/d/shared_notes/edit?usp=sharing";
const sheet = "https://docs.google.com/spreadsheets/d/shared_cells/edit#gid=4";
const email = "writer@example.org";
const denied = { error: expect.any(String) };
const direct = { type: "user", emailAddress: email, role: "writer" };
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()?.(); });

type GridState = { size: { rowCount: number; columnCount: number }; extra: Map<string, unknown>; revision: string; loseReply: boolean };

function sheetRange({ size, extra }: GridState, range: string) {
  const [, first, start, last, end] = /^([A-Z])(\d+):([A-Z])(\d+)$/.exec(range)!;
  const column = first.charCodeAt(0) - 64;
  if (column > size.columnCount || Number(start) > size.rowCount) return new Response("outside grid", { status: 400 });
  const values = [];
  for (let y = Number(start); y <= Math.min(Number(end), size.rowCount); y++) {
    const row = [];
    for (let x = column; x <= Math.min(last.charCodeAt(0) - 64, size.columnCount); x++) row.push(extra.get(`${String.fromCharCode(64 + x)}${y}`));
    values.push(row);
  }
  return Response.json({ values });
}

function updateSheet(state: GridState, requests: Array<{ appendDimension?: { sheetId: number; dimension: string; length: number };
  updateCells?: { start: { sheetId: number; rowIndex: number; columnIndex: number };
    rows: { values: { userEnteredValue: { stringValue?: string; numberValue?: number; formulaValue?: string } }[] }[] } }>,
  setCell: (value: { stringValue?: string; formulaValue?: string }) => void) {
  const size = { ...state.size };
  for (const { appendDimension, updateCells } of requests) {
    if (appendDimension?.sheetId === 4) size[appendDimension.dimension === "ROWS" ? "rowCount" : "columnCount"] += appendDimension.length;
    if (!updateCells) continue;
    const { start, rows } = updateCells;
    if (start.sheetId !== 4 || start.rowIndex + rows.length > size.rowCount || start.columnIndex + rows[0].values.length > size.columnCount) {
      return new Response("outside grid", { status: 400 });
    }
    if (start.rowIndex === 1 && start.columnIndex === 1) setCell(rows[0].values[0].userEnteredValue);
    else {
      rows.forEach((row, y) => row.values.forEach(({ userEnteredValue: cell }, x) => {
        state.extra.set(`${String.fromCharCode(65 + start.columnIndex + x)}${start.rowIndex + y + 1}`, cell.stringValue ?? cell.numberValue);
      }));
      state.revision = String(Number(state.revision) + 1);
    }
  }
  state.size = size;
  if (state.loseReply) throw Error("reply lost");
  return Response.json({ spreadsheetId: "shared_cells" });
}

async function setup() {
  const rootHome = mkdtempSync(join(tmpdir(), "team-docs-"));
  const runtime = new NakoRuntime({ rootHome, database: await openDatabase(":memory:") });
  cleanup.push(async () => { await runtime.close(); rmSync(rootHome, { recursive: true, force: true }); });
  mkdirSync(join(rootHome, "google_tokens"));
  writeFileSync(join(rootHome, "google_token.json"), JSON.stringify({ token: "personal" }));
  const work = () => writeFileSync(join(rootHome, "google_tokens/work.json"), JSON.stringify({ token: "work" }));
  const config = AppConfigSchema.parse({ slack: { coworker_access: true, default_profile: { team: "TTEST", permissions: "Edit documents" },
    people: [{ portal_account: "writer", slack_id: "UWRITER", discord_id: "120", google_email: email }] } });
  const state = {
    size: { rowCount: 607, columnCount: 7 }, extra: new Map<string, unknown>(),
    canShare: true, hidden: true, missing: false, text: "notes\n", value: "old", revision: "1", protected: false, canEdit: true, active: true, loseReply: false,
    uploads: [] as { name: string; parents: string[]; mimeType: string; bytes: Buffer<ArrayBuffer> }[], copies: [] as object[],
    created: [] as object[], protections: [] as object[], formula: "", verified: undefined as string | undefined,
    catalog: [{ id: "shared_notes", name: "Shipping notes west" }], readerLimit: false, writerLimit: false, trashed: false, incomplete: false,
    permissions: [direct] as object[], files: new Set<string>(), writes: 0, credentials: new Set<string>(),
  };
  function apply(deleteContentRange: { range: { startIndex: number; endIndex: number } }, insertText: { location?: { index: number }; text: string }) {
    if (deleteContentRange) {
      const { startIndex, endIndex } = deleteContentRange.range;
      state.text = state.text.slice(0, startIndex - 1) + state.text.slice(endIndex - 1);
    } else {
      const index = insertText.location ? insertText.location.index - 1 : state.text.length - 1;
      state.text = state.text.slice(0, index) + insertText.text + state.text.slice(index);
    }
  }
  function metadata(id: string) {
    return { id, parents: ["shared_folder"], copyRequiresWriterPermission: state.readerLimit,
      downloadRestrictions: { effectiveDownloadRestrictionWithContext: { restrictedForWriters: state.writerLimit, restrictedForReaders: state.readerLimit } },
      name: state.catalog.find(f => f.id === id)?.name ?? "Week's plan", permissions: state.permissions,
      mimeType: id === "shared_report" ? "text/csv" : `application/vnd.google-apps.${id === "shared_cells" ? "spreadsheet" : id === "shared_folder" ? "folder" : "document"}`,
      version: state.revision, trashed: state.trashed, capabilities: { canShare: state.canShare, canRename: state.canEdit, canAddChildren: state.canEdit, canListChildren: true, canDownload: true, canCopy: id !== "shared_folder", canModifyContent: state.canEdit } };
  }
  function drive(route: string, params: URLSearchParams, method: string | undefined, body: { name: string; mimeType: string }) {
    if (route === "www.googleapis.com/drive/v3/files") {
      if (method === "POST") {
        if (params.get("ignoreDefaultVisibility") !== "true") throw Error("unexpected domain visibility");
        return create(body);
      }
      const query = params.get("q");
      if (query?.includes("'shared_folder' in parents")) return Response.json({ files: state.catalog.map(f => metadata(f.id)) });
      const literal = /name contains '((?:\\.|[^'\\])*)'/.exec(query ?? "")?.[1]?.replace(/\\(.)/g, "$1");
      if (!literal) throw Error("missing filename");
      const files = state.catalog.filter(f => f.name.toLowerCase().startsWith(literal.toLowerCase()));
      return Response.json({ files: files.map(f => metadata(f.id)), incompleteSearch: state.incomplete });
    }
    if (route === "www.googleapis.com/drive/v3/files/shared_cells/export" &&
        params.get("mimeType") === "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet") return new Response("workbook");
    const match = /^www.googleapis.com\/drive\/v3\/files\/([\w-]+)$/.exec(route);
    if (match) {
      const id = match[1];
      if (state.missing) return new Response("missing", { status: 404 });
      state.files.add(id);
      if (params.get("alt") === "media") return new Response(state.uploads[0]?.bytes ?? "orders");
      if (method === "PATCH") Object.assign(state.catalog.find(f => f.id === id)!, body);
      return Response.json(metadata(id));
    }
  }
  function create(body: { name: string; mimeType: string }) {
    state.created.push(body);
    if (state.loseReply) throw Error("lost creation response");
    const id = body.mimeType.endsWith("spreadsheet") ? "shared_cells" : body.mimeType.endsWith("folder") ? "shared_folder" : "shared_notes";
    state.catalog = [...state.catalog.filter(f => f.id !== id), { id, name: body.name }];
    return Response.json({ id, name: body.name, mimeType: body.mimeType });
  }
  function setCell(entered: { formulaValue?: string; stringValue?: string }) {
    state.formula = entered.formulaValue ?? "";
    state.value = entered.stringValue ?? "calculated";
    state.revision = String(Number(state.revision) + 1);
  }
  function render(params: URLSearchParams) { return params.get("valueRenderOption") === "FORMULA" && state.formula || state.value; }
  async function fileRequest(route: string, searchParams: URLSearchParams, init: RequestInit) {
    if (route === "www.googleapis.com/upload/drive/v3/files" && searchParams.get("uploadType") === "multipart" &&
        searchParams.get("ignoreDefaultVisibility") === "true" && init.method === "POST") {
      const headers = new Headers(init.headers);
      if (!headers.get("Content-Type")?.startsWith("multipart/related;")) throw Error();
      const raw = Buffer.from(await new Response(init.body).arrayBuffer()).toString("latin1");
      const parts = raw.split("--" + headers.get("Content-Type")!.split("boundary=")[1]);
      const file = JSON.parse(parts[1].split("\r\n\r\n")[1]);
      const bytes = Buffer.from(parts[2].slice(parts[2].indexOf("\r\n\r\n") + 4, -2), "latin1");
      state.uploads.push({ ...file, bytes });
      return Response.json({ ...file, id: "shared_report" });
    }
    const body = JSON.parse(String(init.body ?? "{}"));
    if (route === "www.googleapis.com/drive/v3/about") return Response.json({ user: { emailAddress: "work@example.org" } });
    if (/^www\.googleapis\.com\/drive\/v3\/files\/[\w-]+\/permissions$/.test(route)) {
      if (init.method !== "POST") return Response.json({ permissions: state.permissions });
      state.writes++;
      if (state.loseReply) throw Error("uncertain grant");
      const grant = { id: "123", ...body };
      state.permissions.push(grant);
      return Response.json(grant);
    }
    if (route === "www.googleapis.com/drive/v3/files/shared_notes/copy" && init.method === "POST" && searchParams.get("ignoreDefaultVisibility") === "true") {
      state.copies.push({ ...body, text: state.text });
      if (state.loseReply) throw Error("lost reply");
      return Response.json({ ...metadata("copied_notes"), ...body });
    }
    return drive(route, searchParams, init.method, body) ?? new Response(null, { status: 404 });
  }
  async function google(target: string | URL, init: RequestInit = {}) {
    const { hostname, pathname, searchParams } = new URL(target);
    const auth = new Headers(init.headers).get("Authorization")!;
    state.credentials.add(auth);
    if (auth !== "Bearer work" || init.redirect !== "error") throw Error();
    const route = hostname + decodeURIComponent(pathname);
    if (hostname === "www.googleapis.com") return fileRequest(route, searchParams, init);
    const range = route.split("sheets.googleapis.com/v4/spreadsheets/shared_cells/values/'Week''s plan'!")[1];
    if (range && range !== "B2:B2") return sheetRange(state, range);
    const body = JSON.parse(String(init.body ?? "{}"));
    if (init.method === "POST") state.writes++;
    switch (route) {
      case "docs.googleapis.com/v1/documents/shared_notes":
        return Response.json({ documentId: "shared_notes", revisionId: "rev" + state.revision,
          tabs: [{ tabProperties: { tabId: "t.0", title: "Main" }, documentTab: { body: { content: [{ paragraph: { elements: [
            { startIndex: 1, textRun: { content: state.text, textStyle: { link: { url: "private" } } } },
          ] } }] } } }] });
      case "docs.googleapis.com/v1/documents/shared_notes:batchUpdate": {
        if (body.writeControl?.requiredRevisionId !== "rev" + state.revision) return new Response("stale", { status: 400 });
        for (const { deleteContentRange, insertText } of body.requests) {
          apply(deleteContentRange, insertText);
        }
        if (state.loseReply) throw Error(`lost response with ${auth}`);
        return Response.json({ documentId: "shared_notes" });
      }
      case "sheets.googleapis.com/v4/spreadsheets/shared_cells":
        return Response.json({ spreadsheetId: "shared_cells", sheets: [
          { properties: { sheetId: 4, sheetType: "GRID", title: "Week's plan", gridProperties: state.size }, protectedRanges: state.protected ? [{ protectedRangeId: 1 }] : state.protections },
          { properties: { sheetId: 5, sheetType: "GRID", title: "Hidden", hidden: state.hidden } },
        ] });
      case "sheets.googleapis.com/v4/spreadsheets/shared_cells/values/'Week''s plan'!B2:B2":
        return Response.json({ values: [[render(searchParams)]] });
      case "sheets.googleapis.com/v4/spreadsheets/shared_cells:batchUpdate": return updateSheet(state, body.requests, setCell);
      default: throw Error("unexpected Google endpoint");
    }
  }
  const check = async () => { if (!state.active) throw Error("revoked"); };
  async function turn(platform: "portal" | "slack" | "discord", said: string, chatType = "dm", asGuest = false) {
    const accountId = platform === "portal" ? "writer" : "default";
    const userId = platform === "portal" ? "member" : platform === "slack" ? "UWRITER" : asGuest ? "121" : "120";
    const session = await runtime.ensureChat(platform, crypto.randomUUID(), { accountId, userId, chatType });
    const sessionId = session.id;
    const text = platform === "portal" ? said : `[Earlier messages]\n${doc}\n[Current message]\n${said}`;
    const row = await runtime.store.appendMessage({ sessionId, role: "user", content: text, sender: { type: "user", id: userId } });
    const ctx = { runtime, requester: `${platform}:${userId}`, sessionId, grant: {}, teamWorkspace: true, check };
    return async (freshHuman = true) => {
      const registry = new ToolRegistry();
      registry.registerAll(await teamDocumentTools(ctx, {
        session, freshHuman, history: [row], text, requesterId: userId, accountId, signal: new AbortController().signal, attachments: [], rootHome,
        platformMessage: platform === "portal" ? undefined : { id: "1234", text: said, rawText: said, bot: "123", workspace: null },
      }, config, { send: google }));
      const call = { platform, sessionId, chatId: session.chat_id!, accountId, restricted: true, rootHome, cwd: "/work" };
      return {
        create: (input: object) => registry.call("team_create_drive", input, call),
        read: (url: string, grid?: object, forEdit = false) => registry.call("team_read_document", { url, grid, forEdit }, call),
        edit: (url: string, change: object) => registry.call("team_edit_document", { url, change }, call),
      };
    };
  }
  return { turn, state, work, google, runtime };
}

const append = { tabId: "t.0", append: "!" };
test("quoted context, nested URLs and resumed turns cannot access work or personal OAuth", async () => {
  const { state, work, turn } = await setup();
  const slack = await (await turn("slack", `look at <${sheet}|sheet> https://example.org/?next=${doc} <https://example.org|see ${doc}>`))();
  expect(await slack.read(sheet)).toMatchObject(denied);
  expect(state.credentials.size).toBe(0);
  work();
  const resumed = await (await turn("portal", doc))(false);
  expect(await resumed.read(doc)).toMatchObject(denied);
  expect(await slack.read(doc)).toMatchObject(denied);
  expect(await slack.read(sheet.replace("shared_cells", "other_file"))).toMatchObject(denied);
  expect(state.files.size).toBe(0);
  expect(await slack.read(sheet)).toEqual({ sheets: [{ sheetId: 4, sheetType: "GRID", title: "Week's plan", gridProperties: { rowCount: 607, columnCount: 7 } }] });
  expect([...state.files]).toEqual(["shared_cells"]);
});

test("work edits need no sender grant or public listing, including a link provided in a channel", async () => {
  const { state, work, turn } = await setup();
  work();
  state.permissions = [{ type: "anyone", role: "reader", allowFileDiscovery: false }];
  const room = await (await turn("slack", `<${doc}>`, "channel"))();
  const guest = await (await turn("discord", `append ! to ${doc}`, "dm", true))();
  expect(await room.read(doc)).toMatchObject({ tabs: [{ text: "notes\n" }] });
  expect(await guest.read(doc, undefined, true)).toEqual({ tabs: [{ text: "notes\n", title: "Main", tabId: "t.0" }] });
  expect(await guest.edit(doc, append)).toEqual({ edited: true });
  expect(state.text).toBe("notes!\n");
});

test("creating work items uses only the work account, with no sharing changes, and a new Doc can be filled immediately", async () => {
  const { state, work, turn } = await setup();
  work();
  const retry = await turn("portal", "create a folder, doc and sheet for Shipping");
  const writer = await retry();
  const folder = { kind: "folder", name: "Shipping" };
  expect(await writer.create({ ...folder, permissions: [direct] })).toMatchObject(denied);
  expect(await writer.create(folder)).toMatchObject({ url: "https://drive.google.com/drive/folders/shared_folder" });
  const item = { kind: "doc", name: "Notes", parent: "shared_folder" };
  const result = { url: "https://docs.google.com/document/d/shared_notes/edit" };
  expect(await writer.create(item)).toMatchObject(result);
  expect(await (await retry()).create(item)).toMatchObject(result);
  await writer.read(result.url, undefined, true);
  expect(await writer.edit(result.url, append)).toEqual({ edited: true });
  expect(state.text).toBe("notes!\n");
  const url = "https://docs.google.com/spreadsheets/d/shared_cells/edit";
  expect(await writer.create({ kind: "sheet", name: "Weekly" })).toMatchObject({ url });
  await writer.read(url, { sheetId: 4, start: "B2", rows: 1, columns: 1 }, true);
  expect(await writer.edit(url, { sheetId: 4, start: "B2", values: [["Shipping"]] })).toEqual({ edited: true });
  expect(state.value).toBe("Shipping");
  expect(state.created).toEqual([
    { name: "Shipping", mimeType: "application/vnd.google-apps.folder" },
    { name: "Notes", mimeType: "application/vnd.google-apps.document", parents: ["shared_folder"] },
    { name: "Weekly", mimeType: "application/vnd.google-apps.spreadsheet" },
  ]);
  expect([...state.credentials]).toEqual(["Bearer work"]);
});

test("a lost Drive creation receipt is never retried, and revoked or resumed requests cannot create", async () => {
  const { state, work, turn } = await setup();
  work();
  const retry = await turn("discord", "make a doc", "channel", true);
  const input = { name: "Shipping", kind: "doc" };
  expect(await (await retry(false)).create(input)).toMatchObject(denied);
  state.loseReply = true;
  expect(await (await retry()).create(input)).toMatchObject(denied);
  state.loseReply = false;
  expect(await (await retry()).create(input)).toMatchObject(denied);
  state.active = false;
  expect(await (await retry()).create({ ...input, name: "Other" })).toMatchObject(denied);
  expect(state.created).toEqual([{ name: "Shipping", mimeType: "application/vnd.google-apps.document" }]);
});

test("doc edits require a current read and live work access, and a lost append response cannot duplicate the text", async () => {
  const { state, work, turn } = await setup();
  work();
  const retry = await turn("portal", `edit ${doc}`);
  const writer = await retry();
  expect(await writer.edit(doc, append)).toMatchObject(denied);
  await writer.read(doc, undefined, true);
  state.revision = "2";
  expect(await writer.edit(doc, append)).toMatchObject(denied);
  await writer.read(doc, undefined, true);
  state.canEdit = false;
  expect(await writer.edit(doc, append)).toMatchObject(denied);
  state.canEdit = true;
  state.active = false;
  expect(await writer.edit(doc, append)).toMatchObject(denied);
  state.active = true;
  expect(state.writes).toBe(0);
  expect(await writer.edit(doc, { tabId: "t.0", before: "notes", after: "done" })).toEqual({ edited: true });
  expect(state.text).toBe("done\n");
  await writer.read(doc, undefined, true);
  state.loseReply = true;
  const outcome = await writer.edit(doc, append);
  expect(outcome).toMatchObject(denied);
  expect(JSON.stringify(outcome)).not.toContain("Bearer");
  const restarted = await retry();
  await restarted.read(doc, undefined, true);
  expect(await restarted.edit(doc, append)).toMatchObject(denied);
  expect(state.text).toBe("done!\n");
  expect(state.writes).toBe(2);
});

test("Sheet edits reject implicit formulas, out-of-bounds cells and unknown protections", async () => {
  const { state, work, turn } = await setup();
  work();
  const writer = await (await turn("discord", `update ${sheet}`))();
  const grid = { sheetId: 4, start: "B2", rows: 1, columns: 1 };
  const change = { sheetId: 4, start: "B2", values: [["new"]] };
  state.protected = true;
  expect(await writer.read(sheet, grid, true)).toMatchObject({ values: [["old"]] });
  expect(await writer.edit(sheet, change)).toMatchObject(denied);
  state.protected = false;
  await writer.read(sheet, grid, true);
  state.protected = true;
  expect(await writer.edit(sheet, change)).toMatchObject(denied);
  state.protected = false;
  expect(await writer.edit(sheet, { ...change, values: [[" =IMPORTDATA(A1)"]] })).toMatchObject(denied);
  expect(await writer.edit(sheet, { ...change, values: [["new", "other"]] })).toMatchObject(denied);
  expect(await writer.edit(sheet, { ...change, start: "B3" })).toMatchObject(denied);
  expect(state.writes).toBe(0);
  expect(await writer.edit(sheet, change)).toEqual({ edited: true });
  expect(await writer.read(sheet, grid, true)).toMatchObject({ values: [["new"]] });
  expect(state.writes).toBe(1);
});

function audience(slack: boolean, shared: boolean) {
  return { chatType: shared ? slack ? "thread" : "channel" : "dm", channelType: slack ? shared ? "channel" : "im" : undefined };
}

async function setupWorkspace(sharing?: { permissions?: string; directory: Record<string, unknown> }) {
  const { runtime, google, state, work } = await setup();
  const original = globalThis.fetch;
  globalThis.fetch = Object.assign(async (url: RequestInfo | URL, init?: RequestInit) => google(String(url), init), { preconnect: original.preconnect });
  cleanup.push(async () => { globalThis.fetch = original; });
  const config = await runtime.config.set({
    model: { provider: "openai", default: "gpt-5.4" },
    slack: { coworker_access: true, default_profile: { team: "TTEST", permissions: sharing ? allowSharing : "Help with shipping" },
      people: sharing && [{ slack_id: "USTAFF", permissions: sharing.permissions, context: allowSharing }] },
    modules: { slack: { enabled: true, settings: { my_account: "UOWNER" } }, discord: { enabled: true, settings: { my_account: "99" } } },
  });
  await runtime.access.add("slack-users", ["USTAFF"]);
  await runtime.access.add("discord-users", ["121"]);
  await runtime.store.setKv("portal:role:staff", "user");
  const inbox: string[] = [];
  const servers = sharing && directoryServer(sharing.directory);
  if (sharing) {
    writeFileSync(join(runtime.rootHome, ".env"), "OPENAI_API_KEY=sk-test\n");
    runtime.facade = createAgentFacade(runtime, { connectMcp: false, agyCommand: null, fetch: async (_, init) => {
      const body = JSON.parse(String(init?.body));
      const prompt = body.input.at(-1).content[0].text;
      const delta = [allowSharing, "Help with shipping. " + allowSharing].includes(prompt) ? "ALLOW" : "DENY";
      return new Response(`data: ${JSON.stringify({ type: "response.output_text.delta", delta })}\n\ndata: {"type":"response.completed","response":{}}\n\n`,
        { headers: { "content-type": "text/event-stream" } });
    } });
  }
  let seq = 200;
  async function ask(platform: "portal" | "slack" | "discord", shared = false, said = "find shipping notes", reply?: string, id = String(++seq), files?: { filename: string; data: Uint8Array }[]) {
    const slack = platform === "slack";
    const user = slack ? "USTAFF" : "121";
    const channel = shared ? "CROOM" : "DCHAT";
    const scope = shared ? "team" : "dm";
    const workspace = { channel, user, confirmedEmail: () => state.verified, verify: async () => true };
    let turn!: TurnRequest;
    runtime.facade.runTurn = async request => { turn = request; return { outcome: "success", text: "" }; };
    await runtime.handleInbound(platform === "portal" ? { platform, userId: "member", accountId: "staff", chatId: "work", text: said } : {
      platform, userId: user, files, ...audience(slack, shared),
      chatId: slack ? `${channel}${shared ? ":111.01" : ""}:guest${profileScope(config, personProfile(config, "slack", user), workspace, user)}:${scope}:${user}`
        : `${shared ? "222" : "333"}:${teamDiscordToken(config, user)}:${scope}:${user}`,
      text: slack ? `[Slack: from <@USTAFF>]\n${said}` : said,
      replyThread: slack ? reply : id,
      platformMessage: { id, replyTo: slack ? undefined : reply, bot: slack ? "UBOT" : "77", workspace: slack ? "TTEST" : shared ? "100" : null, text: said, rawText: said },
      slackEvent: slack ? { team: "TTEST", internal: true, bot: "UBOT", ts: id, fileCount: files?.length, length: said.length, workspace } : undefined,
    });
    const policy = await turnPolicy(runtime, turn, config, {
      prompt: async () => "", restricted: async () => false,
      async sendTeamDM(destination, recipient, text, _id, verify) {
        if (!await verify()) throw Error();
        inbox.push(`${destination}:${recipient} ${text}`);
        if (state.loseReply) throw Error(`lost reply: ${text}`);
        return { channel: slack ? "DCHAT" : "333", id: String(443 + inbox.length) };
      },
    }, undefined, servers);
    if (!policy.teamWorkspace) throw Error("Missing workspace");
    const registry = new ToolRegistry();
    registry.registerAll(policy.turnTools);
    const { session, accountId } = turn;
    const call = { platform, sessionId: session.id, chatId: session.chat_id!, accountId, restricted: true, rootHome: "", cwd: "" };
    const outputs = new Map<string, Buffer<ArrayBuffer>>();
    const stage = stageFile(turn, outputs);
    return {
      turn, policy, registry, call, outputs,
      share: (args: object) => registry.call("team_share_drive", args, call),
      drive: (action: object) => registry.call("team_drive_file", { action }, { ...call, stageFile: stage }),
      search: (query = "shipping notes") => registry.call("team_search_drive", { query }, call),
      read: (url: string, grid?: object, forEdit = false) => registry.call("team_read_document", { url, grid, forEdit }, call),
      edit: (url: string, change: object = append) => registry.call("team_edit_document", { url, change }, call),
      create: (input: object) => registry.call("team_create_drive", input, call),
    };
  }
  return { ask, inbox, state, work, runtime };
}

const found = "https://docs.google.com/document/d/shared_notes/edit";
const match = { name: "Shipping notes west", url: found };

const allowSharing = "May share work Drive files with internal employees.";
const recipient = "jules@example.org";
const grant = { url: doc, recipient, role: "viewer" };
async function sharingWorkspace(permissions?: string) {
  const user = { email: recipient, name: "Jules Lee" };
  const worker = { id: crypto.randomUUID(), fullName: user.name, ripplingId: "r1", status: "ACTIVE", deletedAt: null };
  const alias = { workerId: worker.id, value: recipient, source: "RIPPLING", deletedAt: null, removedAt: null as string | null };
  const users = [user];
  const directory = { "/erp-users": users, "/workers": [worker], [`/workers/${worker.id}`]: { ...worker, aliases: [alias] } };
  const world = await setupWorkspace({ permissions, directory });
  world.work();
  return { ...world, users, worker, alias, request: (role = "viewer", who = recipient, url = doc) =>
    world.ask("slack", false, `share ${url} with ${who} as ${role}`) };
}

test("individual sharing grants one employee the requested file role without a sender Google login", async () => {
  for (const [role, googleRole] of [["viewer", "reader"], ["commenter", "commenter"], ["editor", "writer"]]) {
    const { request, state } = await sharingWorkspace("Help with shipping. " + allowSharing);
    const who = role === "viewer" ? "Jules Lee" : recipient;
    state.hidden = false;
    const url = role === "editor" ? sheet : doc;
    const chat = await request(role, who, role === "commenter" ? "Shipping notes west" : url);
    if (role === "commenter") await chat.search("Shipping notes west");
    const input = { url, recipient: who, role };
    expect(await chat.share(input)).toMatchObject({ shared: true, role });
    await chat.share(input);
    expect(state.permissions).toEqual([direct, { id: "123", type: "user", emailAddress: recipient, role: googleRole }]);
    expect(state.writes).toBe(1);
  }
});

for (const [source, address] of [["MANUAL", recipient], ["RIPPLING", "jules@another.example"]]) {
  test(`a Slack DM can share a Sheet with a verified employee at ${address} (${source})`, async () => {
    const { request, state, users, alias } = await sharingWorkspace(allowSharing);
    users[0].email = alias.value = address;
    alias.source = source;
    state.hidden = false;
    const chat = await request("editor", address, sheet);
    expect(await chat.share({ url: sheet, recipient: address, role: "editor" })).toMatchObject({ shared: true });
    expect(state.permissions).toEqual([direct, { id: "123", type: "user", emailAddress: address, role: "writer" }]);
  });
}

test("individual sharing cannot come from defaults, context, a denial, another grant or a revoked prompt", async () => {
  for (const permissions of [undefined, "May edit Sheets.", "Never share work Drive files with internal employees.", allowSharing]) {
    const { request, state, runtime } = await sharingWorkspace(permissions);
    const chat = await request();
    if (permissions === allowSharing) await runtime.config.update(c => { c.slack!.people = []; });
    expect(await chat.share(grant)).toMatchObject(denied);
    expect(state.permissions).toEqual([direct]);
    expect(state.writes).toBe(0);
  }
});

test("individual sharing rejects unverified recipients, substituted roles, protected files and existing access", async () => {
  const { request, state, worker, alias, users, ask } = await sharingWorkspace(allowSharing);
  const chat = await request();
  expect(await chat.share({ ...grant, role: "editor" })).toMatchObject(denied);
  expect(await chat.share({ ...grant, role: "owner" })).toMatchObject(denied);
  expect(await chat.share({ ...grant, type: "anyone" })).toMatchObject(denied);
  alias.removedAt = "2026-01-01";
  expect(await chat.share(grant)).toMatchObject(denied);
  alias.removedAt = null;
  worker.status = "INACTIVE";
  expect(await chat.share(grant)).toMatchObject(denied);
  worker.status = "ACTIVE";
  users.push(users[0]);
  expect(await chat.share(grant)).toMatchObject(denied);
  users.pop();
  state.canShare = false;
  expect(await chat.share(grant)).toMatchObject(denied);
  state.canShare = true;
  const unrelated = await ask("slack", false, `share the team forecast with ${recipient} as viewer`);
  await unrelated.search("shipping notes");
  expect(await unrelated.share(grant)).toMatchObject(denied);
  const similar = await request("viewer", recipient, "Shipping notes western");
  await similar.search("Shipping notes west");
  expect(await similar.share(grant)).toMatchObject(denied);
  const folder = "https://drive.google.com/drive/folders/shared_folder";
  expect(await (await request("viewer", recipient, folder)).share({ ...grant, url: folder })).toMatchObject(denied);
  const external = "jules@elsewhere.example";
  expect(await (await request("viewer", external)).share({ ...grant, recipient: external })).toMatchObject(denied);
  users[0].email = external;
  expect(await (await request("viewer", external)).share({ ...grant, recipient: external })).toMatchObject(denied);
  const connected = "work@example.org";
  users[0].email = alias.value = connected;
  expect(await (await request("viewer", connected)).share({ ...grant, recipient: connected })).toMatchObject(denied);
  users[0].email = alias.value = recipient;
  state.hidden = false;
  state.protected = true;
  expect(await (await request("viewer", recipient, sheet)).share({ ...grant, url: sheet })).toMatchObject(denied);
  state.protected = false;
  state.permissions = [{ ...direct, emailAddress: recipient }];
  expect(await (await request()).share(grant)).toMatchObject(denied);
  expect(state.writes).toBe(0);
});

test("individual sharing never resends an uncertain grant", async () => {
  const { request, state } = await sharingWorkspace(allowSharing);
  const chat = await request();
  state.loseReply = true;
  expect(await chat.share(grant)).toMatchObject(denied);
  state.loseReply = false;
  expect(await chat.share(grant)).toMatchObject(denied);
  expect(state.writes).toBe(1);
  expect(state.permissions).toEqual([direct]);
});

test("a private retry after sharing can read the same sheet without link parameters, not a different file", async () => {
  const { ask, work, state } = await setupWorkspace();
  work();
  const url = sheet.split("#")[0];
  state.missing = true;
  const first = await ask("portal", false, `${url}?usp=sharing`);
  expect(await first.read(sheet)).toMatchObject({ error: expect.stringContaining("work Google account") });
  state.missing = false;
  const retry = await ask("portal", false, "try again");
  expect(await retry.read(url)).toMatchObject({ sheets: [{ sheetId: 4 }] });
  expect(await retry.read(found)).toMatchObject(denied);
});

test("work lookup needs no Google assignment, but only live results can be read and a normal read is not an edit request", async () => {
  const { ask, state, work, runtime } = await setupWorkspace();
  const portal = await ask("portal");
  expect(await portal.search()).toMatchObject(denied);
  expect(await portal.create({ kind: "doc", name: "Notes" })).toMatchObject(denied);
  expect(state.credentials.size).toBe(0);
  work();
  state.permissions = [];
  for (const chat of [portal, await ask("discord"), await ask("slack", false, `find shipping notes and edit ${sheet}`)]) {
    expect(await chat.read(found)).toMatchObject(denied);
    expect(await chat.search()).toEqual({ files: [match] });
    expect(await chat.read(found)).toMatchObject({ tabs: [{ text: "notes\n" }] });
    state.permissions = [{ type: "anyone", role: "writer" }];
    expect(await chat.read(found)).toMatchObject({ tabs: [{ text: "notes\n" }] });
    expect(await chat.edit(found)).toMatchObject(denied);
    state.permissions = [];
  }
  expect(state.writes).toBe(0);
  expect([...state.credentials]).toEqual(["Bearer work"]);
  const folder = await ask("portal", false, "find the shipping folder");
  state.catalog = [{ name: "Shipping", id: "shared_folder" }];
  expect(await folder.search("shipping")).toEqual({ files: [{ name: "Shipping", url: "https://drive.google.com/drive/folders/shared_folder" }] });
  await runtime.config.set({ slack: { coworker_access: true, default_profile: { team: "TTEST", permissions: "No shipping" } } });
  expect(await folder.search("shipping")).toMatchObject(denied);
});

test("a teammate can work on unlisted files in a channel without automatic DMs or a public share", async () => {
  for (const platform of ["slack", "discord"] as const) {
    const { ask, state, work, inbox } = await setupWorkspace();
    work();
    const chat = await ask(platform, true, "append ! to shipping notes and make a sheet called Week");
    state.incomplete = true;
    expect(await chat.search()).toMatchObject(denied);
    state.incomplete = false;
    expect(await chat.search()).toEqual({ files: [match] });
    expect(await chat.read(found, undefined, true)).toMatchObject({ tabs: [{ text: "notes\n" }] });
    expect(await chat.edit(found)).toEqual({ edited: true });
    expect(state.text).toBe("notes!\n");
    expect(await chat.create({ kind: "sheet", name: "Week" })).toMatchObject({ url: expect.stringContaining("shared_cells") });
    expect(inbox).toEqual([]);
  }
});

test("a literal Sheet lookup can edit by exact name without a link but cannot expose unsafe or stale results", async () => {
  const { ask, work, state } = await setupWorkspace();
  work();
  const url = "https://docs.google.com/spreadsheets/d/shared_cells/edit";
  const name = "Week's plan";
  state.catalog.push({ id: "shared_cells", name }, { id: "another_file", name: "Week's plan archive" });
  const dm = await ask("slack", false, `set B2 in ${name} to new`);
  const grid = { sheetId: 4, start: "B2", rows: 1, columns: 1 };
  expect(await dm.read(url, grid)).toMatchObject(denied);
  expect(await dm.search(name)).toEqual({ files: [{ name, url }] });
  expect(await dm.read(url, grid)).toMatchObject({ values: [["old"]] });
  const change = { sheetId: 4, start: "B2", values: [["new"]] };
  expect(await dm.edit(url, change)).toMatchObject(denied);
  await dm.read(url, grid, true);
  expect(await dm.edit(url, change)).toEqual({ edited: true });
  expect(state.value).toBe("new");
  state.value = "SECRET:example";
  expect(await dm.read(url, grid)).toMatchObject(denied);
  state.value = "new";
  state.revision = "3";
  expect(await dm.read(url, grid)).toMatchObject(denied);
  state.trashed = true;
  expect(await dm.search(name)).toEqual({ files: [] });
});

test("a named work edit needs one live target, a fresh request and a current read, including on follow-up", async () => {
  const { ask, work, state } = await setupWorkspace();
  work();
  state.permissions = [];
  const chat = await ask("slack", false, "append ! to shipping notes");
  expect(await chat.search()).toEqual({ files: [match] });
  expect(await chat.edit(found)).toMatchObject(denied);
  expect(await chat.read(found, undefined, true)).toMatchObject({ tabs: [{ text: "notes\n" }] });
  state.catalog.push({ name: "Shipping notes east", id: "another_file" });
  expect(await chat.edit(found)).toMatchObject(denied);
  await chat.search();
  await chat.read(found, undefined, true);
  state.catalog.pop();
  expect(await chat.edit(found)).toMatchObject(denied);
  await chat.search();
  await chat.read(found, undefined, true);
  state.canEdit = false;
  expect(await chat.edit(found)).toMatchObject(denied);
  state.canEdit = true;
  expect(await chat.edit(found)).toEqual({ edited: true });
  expect(state.text).toBe("notes!\n");
  state.revision = "2";
  const next = await ask("slack", false, "add another ! on that doc");
  expect(await next.edit(found)).toMatchObject(denied);
  expect(await next.read(found, undefined, true)).toMatchObject({ tabs: [{ text: "notes!\n" }] });
  await ask("slack", false, "stop");
  expect(await next.edit(found)).toMatchObject(denied);
  expect(state.writes).toBe(1);
  await ask("portal", false, `this one: ${doc}`);
  const followup = await ask("portal", false, "add another ! on this doc");
  await followup.read(doc, undefined, true);
  expect(await followup.edit(doc)).toEqual({ edited: true });
  expect(state.text).toBe("notes!!\n");
});

test("viewer-only copy limits permit work by a writer, never a writer-restricted edit", async () => {
  const { ask, state, work } = await setupWorkspace();
  work();
  state.permissions = [{ type: "anyone", allowFileDiscovery: true, role: "reader" }];
  state.readerLimit = true;
  const room = await ask("slack", true);
  expect(await room.search()).toEqual({ files: [match] });
  const dm = await ask("slack", false, `append ! to ${doc}`);
  state.canEdit = false;
  expect(await dm.read(doc)).toMatchObject(denied);
  state.canEdit = true;
  expect(await dm.search()).toEqual({ files: [match] });
  expect(await dm.read(doc, undefined, true)).toMatchObject({ tabs: [{ text: "notes\n" }] });
  state.writerLimit = true;
  expect(await dm.edit(doc)).toMatchObject(denied);
  expect(state.writes).toBe(0);
  state.writerLimit = false;
  expect(await dm.edit(doc)).toEqual({ edited: true });
  expect(state.text).toBe("notes!\n");
});

test("Slack adds adjacent columns and a row in place on a full sheet and can verify after a lost reply", async () => {
  const { ask, work, state } = await setupWorkspace();
  work();
  state.formula = "=SUM(A2:A5)";
  state.catalog = [{ id: "shared_cells", name: "Weekly report" }];
  const chat = await ask("slack", true, "add the change date and signed days to your weekly report and add the last row");
  const url = sheet.split("#")[0];
  expect(await chat.search("Weekly report")).toMatchObject({ files: [{ url }] });
  const grid = { sheetId: 4, start: "H1", rows: 2, columns: 2 };
  const values = [["Change date", "Signed days"], ["2026-02-04", -12]];
  expect(await chat.read(url, grid, true)).toMatchObject({ values: [] });
  expect(await chat.edit(url, { sheetId: 4, start: "H1", values })).toEqual({ edited: true });
  expect(await chat.read(url, grid)).toMatchObject({ values });
  const row = { sheetId: 4, start: "A608", rows: 1, columns: 1 };
  expect(await chat.read(url, row, true)).toMatchObject({ values: [] });
  state.loseReply = true;
  const change = { sheetId: 4, start: row.start, values: [["last"]] };
  expect(await chat.edit(url, change)).toMatchObject(denied);
  state.loseReply = false;
  await chat.search("Weekly report");
  expect(await chat.read(url, row, true)).toMatchObject({ values: [["last"]] });
  expect(await chat.edit(url, change)).toMatchObject(denied);
  expect(state.size).toEqual({ rowCount: 608, columnCount: 9 });
  expect(state.formula).toBe("=SUM(A2:A5)");
  expect(state.writes).toBe(2);
});

test("a wide Sheet update fits in one edit and an oversized replacement leaves the rows intact", async () => {
  const { ask, work } = await setupWorkspace();
  work();
  const chat = await ask("slack", true, `add the review rows to ${sheet}`);
  const grid = { sheetId: 4, start: "H1", rows: 100, columns: 19 };
  const values = Array.from({ length: grid.rows }, (_, i) => Array.from({ length: grid.columns }, (_cell, j) => `Review item ${i}, field ${j}`));
  const change = { sheetId: 4, start: grid.start, values };
  await chat.read(sheet, grid, true);
  expect(await chat.edit(sheet, change)).toEqual({ edited: true });
  expect(await chat.read(sheet, grid, true)).toMatchObject({ values });
  const larger = values.map(row => row.map(value => value.repeat(3)));
  expect(await chat.edit(sheet, { ...change, values: larger })).toMatchObject({ error: expect.stringContaining("fewer rows") });
  expect(await chat.read(sheet, grid)).toMatchObject({ values });
});

test("Slack can extend a partially filled read but cannot grow a protected, stale or distant grid", async () => {
  const { ask, work, state } = await setupWorkspace();
  work();
  const chat = await ask("slack", true, `add days to ${sheet}`);
  const grid = { sheetId: 4, start: "A1", rows: 1, columns: 8 };
  const labels = ["Date", "Merchant", "Direction", "Count", "Old", "New", "Week"];
  labels.forEach((label, i) => state.extra.set(`${String.fromCharCode(65 + i)}1`, label));
  const change = { sheetId: 4, start: "A1", values: [[...labels, "Days"]] };
  expect(await chat.read(sheet, { ...grid, start: "Z1" }, true)).toMatchObject(denied);
  expect(await chat.read(sheet, grid, true)).toMatchObject({ values: [labels] });
  state.protections = [{ range: { sheetId: 4, startColumnIndex: 6 } }];
  expect(await chat.edit(sheet, change)).toMatchObject(denied);
  state.protections = [];
  state.size.columnCount++;
  expect(await chat.edit(sheet, change)).toMatchObject(denied);
  expect(state.writes).toBe(0);
  state.size.columnCount--;
  await chat.read(sheet, grid, true);
  expect(await chat.edit(sheet, change)).toEqual({ edited: true });
  expect(await chat.read(sheet, grid)).toMatchObject({ values: change.values });
  expect(state.size).toEqual({ rowCount: 607, columnCount: 8 });
});

const b2 = { sheetId: 4, start: "B2", rows: 1, columns: 1 };
const writeCell = (value: unknown) => ({ sheetId: 4, start: "B2", values: [[value]] });

test("a normal work request can set and verify explicit local finance formulas, never imports or hidden references", async () => {
  const { ask, work, state } = await setupWorkspace();
  work();
  const chat = await ask("slack", true, `calculate net present value in ${sheet.replace("/d/", "/u/0/d/")}`);
  expect(await chat.read(sheet, b2, true)).toMatchObject({ values: [["old"]] });
  const formula = `=IFERROR(XNPV($A$1,'Week''s plan'!C2:C20,D2:D20),0)`;
  for (const unsafe of [formula, ...["=IMPORTDATA(A1)", "=SUM(Hidden!A1)", "=SUM('Hidden'!A1)", "=SUM(A1)+INDIRECT(B3)", "=A1(B5)", "=MYFUNC(1)", "=IMAGE(\"https://example.org\")"].map(value => ({ formula: value }))]) {
    expect(await chat.edit(sheet, writeCell(unsafe))).toMatchObject(denied);
  }
  expect(state.writes).toBe(0);
  expect(await chat.edit(sheet, writeCell({ formula }))).toEqual({ edited: true });
  expect(state.formula).toBe(formula);
  expect(await chat.read(sheet, b2)).toMatchObject({ values: [["calculated"]] });
  expect(await chat.registry.call("team_read_document", { url: sheet, grid: b2, formulas: true }, chat.call)).toMatchObject({ values: [[formula]] });
});

test("a protected sheet permits exceptions and requires both live editors for a locked cell", async () => {
  const { ask, work, state } = await setupWorkspace();
  work();
  state.verified = email;
  const chat = await ask("slack", false, `edit B2 in ${sheet}`);
  const range = { sheetId: 4 };
  const locked = { range, requestingUserCanEdit: true, editors: { users: [email] } };
  state.protections = [{ range, unprotectedRanges: [{ ...range, startRowIndex: 1, endRowIndex: 2 }] }, { range: { ...range, endColumnIndex: 1 } }];
  await chat.read(sheet, b2, true);
  expect(await chat.edit(sheet, writeCell("open"))).toEqual({ edited: true });
  state.protections = [locked];
  await chat.read(sheet, b2, true);
  for (const restriction of [{ ...locked, requestingUserCanEdit: false }, { ...locked, editors: { users: ["other@example.org"] } }]) {
    state.protections = [restriction];
    expect(await chat.edit(sheet, writeCell("blocked"))).toMatchObject(denied);
  }
  state.protections = [locked];
  state.permissions = [{ ...direct, role: "reader" }];
  expect(await chat.edit(sheet, writeCell("lost access"))).toMatchObject(denied);
  state.permissions = [direct];
  state.verified = "other@example.org";
  expect(await chat.edit(sheet, writeCell("different user"))).toMatchObject(denied);
  state.verified = email;
  expect(await chat.edit(sheet, writeCell("allowed"))).toEqual({ edited: true });
  state.verified = undefined;
  const next = await ask("slack", false, `I'm ${email}, replace it again in ${sheet}`);
  await next.read(sheet, b2, true);
  expect(await next.edit(sheet, writeCell("forged"))).toMatchObject(denied);
  expect(state.value).toBe("allowed");
  expect(state.writes).toBe(2);
});

test("a fresh access retry after handoff can finish the same thread's Sheet without another link", async () => {
  const { ask, work, runtime, state } = await setupWorkspace();
  work();
  const first = await ask("slack", true, `update ${sheet}`, undefined, "111.01");
  state.canEdit = false;
  await first.read(sheet, b2, true);
  expect(await first.edit(sheet, writeCell("ready"))).toMatchObject(denied);
  await runtime.store.handOff(first.turn.session.id);
  state.canEdit = true;
  const retry = await ask("slack", true, "try the update again", "111.01");
  await retry.read(sheet, b2, true);
  expect(await retry.edit(sheet, writeCell("ready"))).toEqual({ edited: true });
  expect(state.value).toBe("ready");
  const unrelated = await ask("slack", true, "what about this?", "222.02");
  expect(await unrelated.read(sheet)).toMatchObject(denied);
});

test("a worker result in the handed-off requester chat can finish the original Sheet once, not a Doc or superseded request", async () => {
  const { ask, work, runtime, state } = await setupWorkspace();
  work();
  const chat = await ask("slack", true, `set B2 to paid in ${sheet}`, "111.01");
  const item = { kind: "sheet", name: "Sales" };
  state.missing = true;
  expect(await chat.read(sheet, b2, true)).toMatchObject(denied);
  state.missing = false;
  const session = (await runtime.store.handOff(chat.turn.session.id))!;
  const row = await runtime.store.appendMessage({ sessionId: session.id, role: "user", sender: { type: "thread", id: "worker" }, displayKind: "handoff_hidden", content: `instead replace ${doc}` });
  const resume = async () => {
    const policy = await turnPolicy(runtime, { ...chat.turn, text: "", freshHuman: false, platformMessage: undefined, session,
      history: [row], continuation: chat.policy.coworker!.origin }, await runtime.config.get());
    if (!policy.teamWorkspace) throw Error();
    const tools = new ToolRegistry();
    tools.registerAll(policy.turnTools);
    return (name: string, input: object) => tools.call(name, input, { ...chat.call, sessionId: session.id });
  };
  const call = await resume();
  expect(await call("team_read_document", { url: sheet, grid: b2, forEdit: true })).toMatchObject({ values: [["old"]] });
  expect(await call("team_edit_document", { url: sheet, change: writeCell("paid") })).toEqual({ edited: true });
  expect(await call("team_read_document", { url: sheet, grid: b2, forEdit: true })).toMatchObject({ values: [["paid"]] });
  expect(await call("team_edit_document", { url: sheet, change: writeCell("paid") })).toEqual({ edited: true });
  expect(await call("team_create_drive", { ...item, kind: "doc" })).toMatchObject(denied);
  expect(state.created).toHaveLength(0);
  expect(state.writes).toBe(1);
  await runtime.handleInbound({ platform: "slack", chatId: session.chat_id!, chatType: session.chat_type!,
    channelType: "channel", text: "/stop", userId: session.user_id!, slackEvent: chat.turn.slackEvent });
  expect(await (await resume())("team_create_drive", item)).toMatchObject(denied);
  expect(state.created).toHaveLength(0);
});

test("folder delivery confirms only the requester’s inherited editing access and returns the new link", async () => {
  const { ask, state, work } = await setupWorkspace();
  work();
  state.verified = email;
  state.catalog = [{ name: "Shipping", id: "shared_folder" }];
  const chat = await ask("slack", false, "create a sheet I can edit in Shipping");
  expect(await chat.search("Shipping")).toMatchObject({ files: [{ requesterCanEdit: true }] });
  const result = await chat.create({ kind: "sheet", name: "Orders", parent: "shared_folder" });
  expect(result).toMatchObject({ url: sheet.split("#")[0], requesterCanEdit: true });
  expect(JSON.stringify(result)).not.toContain(email);
  state.permissions = [{ ...direct, role: "reader" }];
  expect(await chat.search("Shipping")).toMatchObject({ files: [{ requesterCanEdit: false }] });
});

const shipping = "https://drive.google.com/drive/folders/shared_folder";
const report = "https://drive.google.com/open?id=shared_report";

test("a work folder lists safe entries, renames the requested file and copies it in place once", async () => {
  const { ask, state, work } = await setupWorkspace();
  work();
  state.catalog.push({ id: "unsafe_notes", name: "SECRET:omit" });
  const chat = await ask("slack", false, `list <${shipping}?usp=sharing|Shipping>, rename ${doc} to West and copy it as Backup`);
  expect(await chat.drive({ kind: "list", url: shipping })).toEqual({ files: [match] });
  expect(await chat.drive({ kind: "rename", url: doc, name: "West" })).toMatchObject({ url: found, name: "West" });
  expect(state.catalog[0].name).toBe("West");
  const copy = { kind: "copy", url: found, name: "Backup" };
  expect(await chat.drive({ ...copy, parents: ["public_folder"] })).toMatchObject(denied);
  expect(state.copies).toHaveLength(0);
  expect(await chat.drive(copy)).toMatchObject({ url: "https://docs.google.com/document/d/copied_notes/edit" });
  expect(await chat.drive(copy)).toMatchObject({ name: "Backup" });
  expect(state.copies).toEqual([{ name: "Backup", parents: ["shared_folder"], text: "notes\n" }]);
  expect([...state.credentials]).toEqual(["Bearer work"]);
});

test("a private download delivers the initiating Slack attachment byte for byte, never a supplied path or another channel", async () => {
  const { ask, state, work } = await setupWorkspace();
  work();
  const data = Buffer.from("east,4\r\nwest,5\r\n");
  const filename = "orders.csv";
  state.catalog.push({ id: "shared_report", name: filename });
  const chat = await ask("slack", false, `upload orders to ${shipping} and send me the file`, undefined, "713", [{ filename, data }]);
  const upload = { kind: "upload", url: shipping, filename };
  expect(await chat.drive({ ...upload, filename: "/etc/passwd" })).toMatchObject(denied);
  expect(state.uploads).toHaveLength(0);
  expect(await chat.drive(upload)).toMatchObject({ url: report });
  expect(await chat.drive(upload)).toMatchObject({ url: report });
  expect(state.uploads).toEqual([{ name: filename, parents: ["shared_folder"], mimeType: "text/csv", bytes: data }]);
  const download = { kind: "download", url: report };
  const { media } = await chat.drive(download) as { media: string };
  expect(media).toEndWith("/orders.csv");
  expect([...publishTeamFiles(chat.turn, chat.outputs, media)!.values()]).toEqual([data]);
  const room = await ask("slack", true, `download ${report}`);
  expect(await room.drive(download)).toMatchObject(denied);
  expect(room.outputs.size).toBe(0);
});

test("work file changes reject unverified links, ambiguous results, revoked rights and lost-reply retries", async () => {
  const { ask, state, work } = await setupWorkspace();
  work();
  const chat = await ask("slack", false, `rename shipping notes to West <https://example.org|${doc}>`);
  const rename = { kind: "rename", url: found, name: "West" };
  expect(await chat.drive(rename)).toMatchObject(denied);
  await chat.search();
  state.catalog.push({ id: "another_file", name: "Shipping notes east" });
  expect(await chat.drive(rename)).toMatchObject(denied);
  state.catalog.pop();
  state.canEdit = false;
  expect(await chat.drive(rename)).toMatchObject(denied);
  expect(state.catalog).toEqual([{ id: "shared_notes", name: match.name }]);
  state.canEdit = true;
  expect(await chat.drive(rename)).toMatchObject({ name: "West" });
  const next = await ask("slack", false, `copy ${doc} as Backup`);
  const copy = { kind: "copy", url: doc, name: "Backup" };
  state.loseReply = true;
  expect(await next.drive(copy)).toMatchObject(denied);
  state.loseReply = false;
  expect(await next.drive(copy)).toMatchObject(denied);
  expect(state.copies).toHaveLength(1);
});

test("a private Sheets export cannot include hidden or protected cells or override Google download limits", async () => {
  const { ask, state, work } = await setupWorkspace();
  work();
  const chat = await ask("slack", false, `download ${sheet}`);
  const download = () => chat.drive({ kind: "download", url: sheet });
  expect(await download()).toMatchObject(denied);
  state.hidden = false;
  state.protected = true;
  expect(await download()).toMatchObject(denied);
  state.protected = false;
  state.readerLimit = true;
  expect(await download()).toMatchObject(denied);
  expect(chat.outputs.size).toBe(0);
  state.readerLimit = false;
  const { media } = await download() as { media: string };
  expect(media).toEndWith(".xlsx");
  expect([...publishTeamFiles(chat.turn, chat.outputs, media)!.values()]).toEqual([Buffer.from("workbook")]);
});
