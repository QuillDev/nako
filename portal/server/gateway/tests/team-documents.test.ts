import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AppConfigSchema } from "../../../../agent/src/config/index.ts";
import { openDatabase } from "../../../../agent/src/db/database.ts";
import { publicationKey } from "../../../../agent/src/db/sessions.ts";
import { ToolRegistry } from "../../../../agent/src/tools/registry.ts";
import { teamDocumentTools } from "../delegation/team-documents.ts";
import { NakoRuntime } from "../runtime.ts";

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
  const config = AppConfigSchema.parse({ slack: { team_workspace: true, default_profile: { team: "TTEST", permissions: "Edit documents" },
    people: [{ portal_account: "writer", slack_id: "UWRITER", discord_id: "120", google_email: email }] } });
  const state = {
    text: "notes\n", value: "old", revision: "1", protected: false, canEdit: true, active: true, loseReply: false,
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
  function drive(route: string) {
    const match = /^www.googleapis.com\/drive\/v3\/files\/([\w-]+)(\/permissions)?$/.exec(route);
    if (match) {
      const id = match[1];
      state.files.add(id);
      if (match[2]) return Response.json({ permissions: state.permissions });
      return Response.json({ id, mimeType: `application/vnd.google-apps.${id === "shared_cells" ? "spreadsheet" : "document"}`,
        version: state.revision, trashed: false, capabilities: { canCopy: true, canModifyContent: state.canEdit } });
    }
  }
  async function google(target: string | URL, init: RequestInit = {}) {
    const { hostname, pathname } = new URL(target);
    const auth = new Headers(init.headers).get("Authorization")!;
    state.credentials.add(auth);
    if (auth !== "Bearer work" || init.redirect !== "error") throw Error();
    const body = JSON.parse(String(init.body ?? "{}"));
    const route = hostname + decodeURIComponent(pathname);
    const metadata = drive(route);
    if (metadata) return metadata;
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
    return (freshHuman = true) => {
      const registry = new ToolRegistry();
      registry.registerAll(teamDocumentTools(ctx, {
        session, freshHuman, history: [row], text, requesterId: userId, accountId, signal: new AbortController().signal, attachments: [], rootHome,
        platformMessage: platform === "portal" ? undefined : { id: "1234", text: said, rawText: said, bot: "123", workspace: null },
      }, config, google));
      const call = { platform, sessionId, accountId, restricted: true, rootHome, cwd: "/work" };
      return {
        publish: () => runtime.store.setKv(publicationKey(session), "1"),
        read: (url: string, grid?: object) => registry.call("team_read_document", { url, grid }, call),
        edit: (url: string, change: object) => registry.call("team_edit_document", { url, change }, call),
      };
    };
  }
  return { turn, state, work };
}

const append = { tabId: "t.0", append: "!" };
test("only actual links in the current message can reach the work account, never history or personal OAuth", async () => {
  const { state, work, turn } = await setup();
  const slack = (await turn("slack", `look at <${sheet}|sheet> https://example.org/?next=${doc} <https://example.org|see ${doc}>`))();
  expect(await slack.read(sheet)).toMatchObject(denied);
  expect(state.credentials.size).toBe(0);
  work();
  const resumed = (await turn("portal", doc))(false);
  expect(await resumed.read(doc)).toMatchObject(denied);
  expect(await slack.read(doc)).toMatchObject(denied);
  expect(await slack.read(sheet.replace("shared_cells", "other_file"))).toMatchObject(denied);
  expect(state.files.size).toBe(0);
  expect(await slack.read(sheet)).toEqual({ sheets: [{ sheetId: 4, sheetType: "GRID", title: "Week's plan" }] });
  expect([...state.files]).toEqual(["shared_cells"]);
});

test("the connector's editor access is not the sender's, and a private grant cannot publish into a channel", async () => {
  const { state, work, turn } = await setup();
  work();
  const room = (await turn("slack", `<${doc}>`, "channel"))();
  const guest = (await turn("discord", `i'm ${email} ${doc}`, "dm", true))();
  const writer = (await turn("discord", doc))();
  expect(await room.read(doc)).toMatchObject(denied);
  expect(await guest.read(doc)).toMatchObject(denied);
  expect(await writer.read(doc)).toEqual({ tabs: [{ text: "notes\n", title: "Main", tabId: "t.0" }] });
  state.permissions = [{ type: "anyone", role: "reader" }];
  expect(await writer.edit(doc, append)).toMatchObject(denied);
  state.permissions = [{ ...direct, type: "group" }, { ...direct, deleted: true }, { ...direct, expirationTime: "2000-01-01T00:00:00Z" },
    { type: "anyone", role: "reader", view: "published" } ];
  expect(await writer.read(doc)).toMatchObject(denied);
  state.permissions = [{ type: "anyone", role: "reader" }];
  expect(await room.read(doc)).toMatchObject({ tabs: [{ text: "notes\n" }] });
  expect(await room.edit(doc, append)).toMatchObject(denied);
  expect(state.writes).toBe(0);
});

test("publishing a Portal chat cuts off private access, even after a successful read", async () => {
  const { state, work, turn } = await setup();
  work();
  const writer = (await turn("portal", `edit ${doc}`))();
  expect(await writer.read(doc)).toMatchObject({ tabs: [{ text: "notes\n" }] });
  await writer.publish();
  expect(await writer.edit(doc, append)).toMatchObject(denied);
  expect(await writer.read(doc)).toMatchObject(denied);
  state.permissions = [direct, { type: "anyone", role: "reader" }];
  expect(await writer.read(doc)).toMatchObject({ tabs: [{ text: "notes\n" }] });
  expect(await writer.edit(doc, append)).toMatchObject(denied);
  expect(state.writes).toBe(0);
});

test("doc edits require a current read and live grants, and a lost append response cannot duplicate the text", async () => {
  const { state, work, turn } = await setup();
  work();
  const retry = await turn("portal", `edit ${doc}`);
  const writer = retry();
  expect(await writer.edit(doc, append)).toMatchObject(denied);
  await writer.read(doc);
  state.revision = "2";
  expect(await writer.edit(doc, append)).toMatchObject(denied);
  await writer.read(doc);
  state.canEdit = false;
  expect(await writer.edit(doc, append)).toMatchObject(denied);
  state.canEdit = true;
  state.active = false;
  expect(await writer.edit(doc, append)).toMatchObject(denied);
  state.active = true;
  expect(state.writes).toBe(0);
  expect(await writer.edit(doc, { tabId: "t.0", before: "notes", after: "done" })).toEqual({ edited: true });
  expect(state.text).toBe("done\n");
  await writer.read(doc);
  state.loseReply = true;
  const outcome = await writer.edit(doc, append);
  expect(outcome).toMatchObject(denied);
  expect(JSON.stringify(outcome)).not.toContain("Bearer");
  const restarted = retry();
  await restarted.read(doc);
  expect(await restarted.edit(doc, append)).toMatchObject(denied);
  expect(state.text).toBe("done!\n");
  expect(state.writes).toBe(2);
});

test("Sheet edits only set literal values inside the read rectangle on an unprotected tab", async () => {
  const { state, work, turn } = await setup();
  work();
  const writer = (await turn("discord", `update ${sheet}`))();
  const grid = { sheetId: 4, start: "B2", rows: 1, columns: 1 };
  const change = { sheetId: 4, start: "B2", values: [["new"]] };
  state.protected = true;
  expect(await writer.read(sheet, grid)).toMatchObject({ values: [["old"]] });
  expect(await writer.edit(sheet, change)).toMatchObject(denied);
  state.protected = false;
  await writer.read(sheet, grid);
  state.protected = true;
  expect(await writer.edit(sheet, change)).toMatchObject(denied);
  state.protected = false;
  expect(await writer.edit(sheet, { ...change, values: [[" =IMPORTDATA(A1)"]] })).toMatchObject(denied);
  expect(await writer.edit(sheet, { ...change, values: [["new", "other"]] })).toMatchObject(denied);
  expect(await writer.edit(sheet, { ...change, start: "B3" })).toMatchObject(denied);
  expect(state.writes).toBe(0);
  expect(await writer.edit(sheet, change)).toEqual({ edited: true });
  expect(await writer.read(sheet, grid)).toMatchObject({ values: [["new"]] });
  expect(state.writes).toBe(1);
});
