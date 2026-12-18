import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AppConfigSchema } from "../../../../agent/src/config/index.ts";
import { openDatabase } from "../../../../agent/src/db/database.ts";
import { publicationKey } from "../../../../agent/src/db/sessions.ts";
import { ToolRegistry } from "../../../../agent/src/tools/registry.ts";
import { teamDocumentTools } from "../delegation/team-documents.ts";
import { teamDiscordToken } from "../delegation/people.ts";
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

async function setup() {
  const rootHome = mkdtempSync(join(tmpdir(), "team-docs-"));
  const runtime = new NakoRuntime({ rootHome, database: await openDatabase(":memory:") });
  cleanup.push(async () => { await runtime.close(); rmSync(rootHome, { recursive: true, force: true }); });
  mkdirSync(join(rootHome, "google_tokens"));
  writeFileSync(join(rootHome, "google_token.json"), JSON.stringify({ token: "personal" }));
  const work = () => writeFileSync(join(rootHome, "google_tokens/work.json"), JSON.stringify({ token: "work" }));
  const config = AppConfigSchema.parse({ slack: { default_profile: { team: "TTEST", permissions: "Edit documents" },
    people: [{ portal_account: "writer", slack_id: "UWRITER", discord_id: "120", google_email: email }] } });
  const state = {
    missing: false, text: "notes\n", value: "old", revision: "1", protected: false, canEdit: true, active: true, loseReply: false,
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
    return { id, copyRequiresWriterPermission: state.readerLimit,
      downloadRestrictions: { effectiveDownloadRestrictionWithContext: { restrictedForWriters: state.writerLimit, restrictedForReaders: state.readerLimit } },
      name: state.catalog.find(f => f.id === id)?.name ?? "Week's plan", permissions: state.permissions,
      mimeType: `application/vnd.google-apps.${id === "shared_cells" ? "spreadsheet" : "document"}`,
      version: state.revision, trashed: state.trashed, capabilities: { canCopy: true, canModifyContent: state.canEdit } };
  }
  function drive(route: string, query: string | null) {
    if (route === "www.googleapis.com/drive/v3/files") {
      const literal = /name contains '((?:\\.|[^'\\])*)'/.exec(query ?? "")?.[1]?.replace(/\\(.)/g, "$1");
      if (!literal) throw Error("missing filename");
      const files = state.catalog.filter(f => f.name.toLowerCase().startsWith(literal.toLowerCase()));
      return Response.json({ files: files.map(f => metadata(f.id)), incompleteSearch: state.incomplete });
    }
    const match = /^www.googleapis.com\/drive\/v3\/files\/([\w-]+)$/.exec(route);
    if (match) {
      const id = match[1];
      if (state.missing) return new Response("missing", { status: 404 });
      state.files.add(id);
      return Response.json(metadata(id));
    }
  }
  async function google(target: string | URL, init: RequestInit = {}) {
    const { hostname, pathname, searchParams } = new URL(target);
    const auth = new Headers(init.headers).get("Authorization")!;
    state.credentials.add(auth);
    if (auth !== "Bearer work" || init.redirect !== "error") throw Error();
    const body = JSON.parse(String(init.body ?? "{}"));
    const route = hostname + decodeURIComponent(pathname);
    const response = drive(route, searchParams.get("q"));
    if (response) return response;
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
          { properties: { sheetId: 4, sheetType: "GRID", title: "Week's plan" }, protectedRanges: state.protected ? [{ protectedRangeId: 1 }] : [] },
          { properties: { sheetId: 5, sheetType: "GRID", title: "Hidden", hidden: true } },
        ] });
      case "sheets.googleapis.com/v4/spreadsheets/shared_cells/values/'Week''s plan'!B2:B2":
        return Response.json({ values: [[state.value]] });
      case "sheets.googleapis.com/v4/spreadsheets/shared_cells:batchUpdate": {
        const { start, rows } = body.requests[0].updateCells;
        if (start.sheetId === 4 && start.rowIndex === 1 && start.columnIndex === 1) state.value = rows[0].values[0].userEnteredValue.stringValue;
        return Response.json({ spreadsheetId: "shared_cells" });
      }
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
        publish: () => runtime.store.setKv(publicationKey(session), "1"),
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
  expect(await slack.read(sheet)).toEqual({ sheets: [{ sheetId: 4, sheetType: "GRID", title: "Week's plan" }] });
  expect([...state.files]).toEqual(["shared_cells"]);
});

test("work edits need no sender grant, but unlisted links cannot expose content in channels", async () => {
  const { state, work, turn } = await setup();
  work();
  state.permissions = [{ type: "anyone", role: "reader", allowFileDiscovery: false }];
  const room = await (await turn("slack", `<${doc}>`, "channel"))();
  const guest = await (await turn("discord", `append ! to ${doc}`, "dm", true))();
  expect(await room.read(doc)).toMatchObject(denied);
  expect(await guest.read(doc, undefined, true)).toEqual({ tabs: [{ text: "notes\n", title: "Main", tabId: "t.0" }] });
  expect(await guest.edit(doc, append)).toEqual({ edited: true });
  expect(state.text).toBe("notes!\n");
});

test("publishing a Portal chat cuts off private access, even after a successful read", async () => {
  const { state, work, turn } = await setup();
  work();
  const writer = await (await turn("portal", `edit ${doc}`))();
  expect(await writer.read(doc, undefined, true)).toMatchObject({ tabs: [{ text: "notes\n" }] });
  await writer.publish();
  expect(await writer.edit(doc, append)).toMatchObject(denied);
  expect(await writer.read(doc, undefined, true)).toMatchObject(denied);
  expect(state.writes).toBe(0);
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

test("Sheet edits only set literal values inside the read rectangle on an unprotected tab", async () => {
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

async function setupWorkspace() {
  const { runtime, google, state, work } = await setup();
  const original = globalThis.fetch;
  globalThis.fetch = Object.assign(async (url: RequestInfo | URL, init?: RequestInit) => google(String(url), init), { preconnect: original.preconnect });
  cleanup.push(async () => { globalThis.fetch = original; });
  const config = await runtime.config.set({
    slack: { default_profile: { team: "TTEST", permissions: "Help with shipping" } },
    modules: { slack: { enabled: true, settings: { my_account: "UOWNER" } }, discord: { enabled: true, settings: { my_account: "99" } } },
  });
  await runtime.access.add("slack-users", ["USTAFF"]);
  await runtime.access.add("discord-users", ["121"]);
  await runtime.store.setKv("portal:role:staff", "user");
  const inbox: string[] = [];
  const delivery = { revoke: false };
  let seq = 200;
  async function ask(platform: "portal" | "slack" | "discord", shared = false, said = "find shipping notes", reply?: string, id = String(++seq)) {
    const slack = platform === "slack";
    const user = slack ? "USTAFF" : "121";
    const channel = shared ? "CROOM" : "DCHAT";
    const scope = shared ? "team" : "dm";
    const workspace = { channel, user, verify: async () => true };
    let turn!: TurnRequest;
    runtime.facade.runTurn = async request => { turn = request; return { outcome: "success", text: "" }; };
    await runtime.handleInbound(platform === "portal" ? { platform, userId: "member", accountId: "staff", chatId: "work", text: said } : {
      platform, userId: user, ...audience(slack, shared),
      chatId: slack ? `${channel}${shared ? ":111.01" : ""}:guest${profileScope(config, config.slack!.default_profile, workspace, user)}:${scope}:${user}`
        : `${shared ? "222" : "333"}:${teamDiscordToken(config, user)}:${scope}:${user}`,
      text: slack ? `[Slack: from <@USTAFF>]\n${said}` : said,
      replyThread: slack ? reply : id,
      platformMessage: { id, replyTo: slack ? undefined : reply, bot: slack ? "UBOT" : "77", workspace: slack ? "TTEST" : shared ? "100" : null, text: said, rawText: said },
      slackEvent: slack ? { team: "TTEST", internal: true, bot: "UBOT", ts: id, length: said.length, workspace } : undefined,
    });
    const policy = await turnPolicy(runtime, turn, config, {
      prompt: async () => "", restricted: async () => false,
      async sendTeamDM(destination, recipient, text, _id, verify) {
        if (delivery.revoke) await runtime.access.remove(`${destination}-users`, [user]);
        if (!await verify()) throw Error();
        inbox.push(`${destination}:${recipient} ${text}`);
        if (state.loseReply) throw Error(`lost reply: ${text}`);
        return { channel: slack ? "DCHAT" : "333", id: String(443 + inbox.length) };
      },
    });
    if (!policy.teamWorkspace) throw Error("Missing workspace");
    const registry = new ToolRegistry();
    registry.registerAll(policy.turnTools);
    const { session, accountId } = turn;
    const call = { platform, sessionId: session.id, chatId: session.chat_id!, accountId, restricted: true, rootHome: "", cwd: "" };
    return {
      search: (query = "shipping notes", extra = {}) => registry.call("team_search_drive", { query, ...extra }, call),
      read: (url: string, grid?: object, forEdit = false) => registry.call("team_read_document", { url, grid, forEdit }, call),
      edit: (url: string, change: object = append) => registry.call("team_edit_document", { url, change }, call),
      confirmed: () => registry.call("team_confirmed_document", {}, call),
      publish: () => runtime.store.setKv(publicationKey(session), "1"),
    };
  }
  return { ask, inbox, state, work, runtime, delivery };
}

const found = "https://docs.google.com/document/d/shared_notes/edit";
const match = { name: "Shipping notes west", url: found };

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
  await portal.publish();
  expect(await portal.read(found)).toMatchObject(denied);
  expect(await portal.search()).toMatchObject({ files: [] });
  await runtime.config.set({ slack: { default_profile: { team: "TTEST", permissions: "No shipping" } } });
  expect(await portal.search()).toMatchObject(denied);
});

test("an unlisted link is DM-only in channels, once per request even on lost receipts; only public results are readable there", async () => {
  const { ask, state, work, inbox } = await setupWorkspace();
  work();
  const anyone = { type: "anyone", role: "reader", allowFileDiscovery: false };
  state.permissions = [anyone];
  state.loseReply = true;
  for (const platform of ["slack", "discord"] as const) {
    const chat = await ask(platform, true, undefined, undefined, "123");
    expect(await chat.search("shipping notes", { user: "UOTHER" })).toMatchObject(denied);
    expect(await chat.search()).toEqual({ files: [] });
    expect(await chat.read(found)).toMatchObject(denied);
    expect(await (await ask(platform, true, undefined, undefined, "123")).search()).toEqual({ files: [] });
  }
  expect(inbox).toEqual([expect.stringMatching(/^slack:USTAFF .*Shipping notes west.*shared_notes/s),
    expect.stringMatching(/^discord:121 .*Shipping notes west.*shared_notes/s)]);
  const channel = await ask("slack", true);
  state.permissions = [{ ...anyone, allowFileDiscovery: true }];
  expect(await channel.search()).toEqual({ files: [match] });
  expect(await channel.read(found)).toMatchObject({ tabs: [{ text: "notes\n" }] });
  state.permissions = [anyone];
  expect(await channel.read(found)).toMatchObject(denied);
});

test("broad, unrelated and ambiguous matches don't send private files and revocation stops a pending DM", async () => {
  const { ask, state, work, inbox, delivery } = await setupWorkspace();
  work();
  const channel = await ask("slack", true);
  expect(await channel.search("shipping")).toEqual({ files: [] });
  state.catalog.push({ id: "another_file", name: "Shipping notes east" });
  expect(await channel.search()).toEqual({ files: [] });
  expect(await channel.search("shipping notes east")).toEqual({ files: [] });
  state.catalog.pop();
  state.incomplete = true;
  expect(await channel.search()).toEqual({ files: [] });
  state.incomplete = false;
  delivery.revoke = true;
  expect(await channel.search()).toMatchObject(denied);
  expect(inbox).toEqual([]);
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
  state.revision = "2";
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

test("a channel edit continues only on a verified reply to the private DM, once and on that file", async () => {
  for (const platform of ["slack", "discord"] as const) {
    const { ask, inbox, state, work } = await setupWorkspace();
    work();
    const said = "append ! to shipping notes";
    const room = await ask(platform, true, said);
    expect(await room.search("shipping notes", { forEdit: true })).toEqual({ files: [] });
    expect(await room.read(found, undefined, true)).toMatchObject(denied);
    expect(inbox).toEqual([expect.stringMatching(/shared_notes.*reply.*yes/is)]);
    for (const reply of [undefined, "555"]) {
      const unrelated = await ask(platform, false, "yes", reply);
      expect(await unrelated.confirmed()).toMatchObject(denied);
      await unrelated.search();
      await unrelated.read(found, undefined, true);
      expect(await unrelated.edit(found)).toMatchObject(denied);
    }
    const dm = await ask(platform, false, "yes", "444");
    expect(await dm.confirmed()).toMatchObject({ request: said, url: found });
    expect(await dm.edit(found)).toMatchObject(denied);
    await dm.read(found, undefined, true);
    expect(await dm.edit(found)).toEqual({ edited: true });
    expect(await (await ask(platform, false, "yes", "444")).confirmed()).toMatchObject(denied);
    expect(state.text).toBe("notes!\n");
  }
});

test("a private confirmation cannot edit a changed file or continue a superseded request", async () => {
  const { ask, state, work } = await setupWorkspace();
  work();
  const prepare = async (reply: string) => {
    const room = await ask("slack", true, `append ! to ${doc}`);
    expect(await room.read(doc, undefined, true)).toMatchObject(denied);
    return ask("slack", false, "yes", reply);
  };
  const stale = await prepare("444");
  state.revision = "2";
  expect(await stale.confirmed()).toMatchObject(denied);
  const stopped = await prepare("445");
  expect(await stopped.confirmed()).toMatchObject({ url: found });
  await stopped.read(found, undefined, true);
  await ask("slack", true, "never mind");
  expect(await stopped.edit(found)).toMatchObject(denied);
  expect(state.writes).toBe(0);
});

test("a private match stays out of the channel on an edit follow-up without the name or link", async () => {
  const { ask, state, work, inbox } = await setupWorkspace();
  work();
  const room = await ask("slack", true);
  expect(await room.search()).toEqual({ files: [] });
  const followup = await ask("slack", true, "append ! to that doc");
  expect(await followup.search("shipping notes", { forEdit: true })).toEqual({ files: [] });
  expect(inbox).toHaveLength(2);
  const dm = await ask("slack", false, "yes", "445");
  expect(await dm.confirmed()).toMatchObject({ request: "append ! to that doc", url: found });
  await dm.read(found, undefined, true);
  await dm.edit(found);
  expect(state.text).toBe("notes!\n");
});

test("viewer-only copy limits permit private work by a writer, never a channel copy or a writer-restricted edit", async () => {
  const { ask, state, work } = await setupWorkspace();
  work();
  state.permissions = [{ type: "anyone", allowFileDiscovery: true, role: "reader" }];
  state.readerLimit = true;
  const room = await ask("slack", true);
  expect(await room.search()).toEqual({ files: [] });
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
