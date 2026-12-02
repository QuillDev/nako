/** The parity cases, shared by both sides: cases(root) builds them, the test writes them to one
 * JSON file, and driver.py (the real Python) and run.ts (the port) each read that same file.
 * Hand cases first (ported from the pytest files, then the regex and unicode traps), then a few
 * hundred transcripts from a seeded generator, paged many ways. `root` is a temp dir for files. */
import type { Call, Case } from "./run.ts";

const c = (fn: string, ...args: unknown[]): Call => ({ fn, args });
const kw = (fn: string, args: unknown[], kwargs: Record<string, unknown>): Call => ({ fn, args, kwargs });

// Text that sits on each place Python and JavaScript differ.
const EMOJI = "😀", FAMILY = "👨‍👩‍👧", FLAG = "🇯🇵", COMBINING = "e\u0301", ZWJ = "\u200d";
const SPACES = ["\x1c", "\x1d", "\x1e", "\x1f", "\x85", "\xa0", "\u1680", "\u2000", "\u2028", "\u2029", "\u202f", "\u205f", "\u3000", "\ufeff", "\u180e", "\u200b", "\x0b", "\x0c", "\r"];
const WORDY = ["é", "ß", "ǅ", "Ⅻ", "²", "٣", "_", "ﬁ", "İ", "ı", "ſ", "K", "\u0345", "\u1c89", "\ua7ce", "\u{16ea0}", "𝔘", "\u0300"];
const TRAPS = [...SPACES, ...WORDY, EMOJI, FAMILY, FLAG, COMBINING, ZWJ, "\ud800", "\udc00", "\0", "\n", "\r\n", "\t", "Σ", "ΑΣ", "ΑΣ.", "Σa", "a'Σ"];

function signOffCases(): Call[] {
  const texts = [
    "", "plain reply", "<", "<s", "<sig", "<signoff", "<signoff>", "<signoff>proud of", "done\n<", "done\n<sig", "done\n  <signoff>proud of",
    "done <sig", "done\n<signoff>a\nb", "done\n<signof>", "done\n<SIGNOFF>Half", "done\n<sİgnoff>x", "done\n<sıgnoff>x", "done\n<\u017fignoff>x",
    "the `<signoff>` handling isn't involved.\n\nthe fix is in the hub.\n\n<signoff>found the real tag</signoff>",
    "a<signoff>one</signoff>b<signoff>two</signoff>c", "a <signoff>x <signoff>y</signoff> z", "<signoff>line\nbreak</signoff>", "<signoff>\"quoted 'line'\"</signoff>",
    "<SignOff>Mixed</SIGNOFF>", "<signoff>İstanbul</signoff>", "x\n\n<signoff>  </signoff>", "<signoff></signoff>", "<signoff>a</signoff><signoff>b</signoff>",
    `<signoff>${"x".repeat(79)}${EMOJI}${EMOJI}</signoff>`, `<signoff>${"x".repeat(79)}${COMBINING}z</signoff>`, `<signoff>${"x".repeat(78)}${FAMILY}</signoff>`,
    `<signoff>${"é".repeat(100)}</signoff>`, "<signoff>a\u2028b\x85c\x1cd</signoff>", "reply\x1c<signoff>sep</signoff>\x1c", "reply\ufeff<signoff>bom</signoff>",
    "reply\n<signoff>open\u2028more", "reply\r\n<sig", "reply\u2028<sig", "reply\n<sig\n", "reply\n<signoff>x\n", "<sig\n", "\n<sig", "a\n<signoff>x</signoff>\n<sig",
    "<signoff>x</signoff> and prose <signoff> mention", "`<signoff>`", "text </signoff> stray", "<signoff>a</signoff >", "<signoff>a<b</signoff>", "x<signoff>y",
    "<signoff>\n\n</signoff>tail", "  \n<signoff>only</signoff>\n  ", "<signoff>`backticks`</signoff>", "<signoff>' \" `</signoff>",
  ];
  const nonText = [null, 0, 1, 12.5, true, false, [], ["<signoff>x</signoff>"], {}, { a: 1 }];
  return [
    ...texts.flatMap((t) => [c("hub.split_sign_off", t), c("voice.sign_off", t), c("overview.sign_off", t)]),
    ...nonText.map((t) => c("hub.split_sign_off", t)),
    ...texts.flatMap((t) => [c("regex", "SIGN_OFF_TAG", "finditer", t), c("regex", "SIGN_OFF_OPEN", "sub", t)]),
  ];
}

function previewCases(): Call[] {
  const texts = [
    // test_portal.py: a notification shows the start of the reply as plain text.
    "## Fixed\n\nThe **build** passes now, see [the run](https://example.test/run).\nMEDIA:/tmp/shot.png\n`git push` next.",
    "word ".repeat(200), "MEDIA:/tmp/only.png", "approved web#12, see #13", "the layout is here MEDIA:/tmp/a b.png, then done",
    "here:\nSECRET:STRIPE_KEY\nthat's it", "SECRET:A_B and SECRET:C_D", "  SECRET:API_KEY  \nSECRET:TWO_\n", "x\0y\nSECRET:NAME", "SECRET:1BAD", `SECRET:${"A".repeat(64)}`, `SECRET:${"A".repeat(65)}`,
    "SECRET:Ǆ_é", "SECRET:KEY\r\nnext", "a\rSECRET:KEY\rb", "SECRET:KEY\u2028", "#heading\n# real\n   ###### six\n####### seven", "> quote | pipes * stars _under_",
    "word , spaced . out ; here : now )", "a \u3000, b\x1c.", "[link](x) and [a [nested] one](y) and [broken](", "![img](p.png)", "**bold**<signoff>bye</signoff>",
    "line one\x1cline two\x85three\u2028four", "café\u0301 time", `${"a".repeat(278)}${EMOJI}${EMOJI}`, `${"a".repeat(278)}${COMBINING}xx`, `${"a".repeat(278)}${FAMILY}x`,
    `${"a".repeat(277)} ${EMOJI}${EMOJI}`, `${"a".repeat(279)} b`, `${"a".repeat(280)}`, `${"a".repeat(281)}`, `${FLAG}`.repeat(200), "\ud800 lone", "",
    "MEDIA:/tmp/a.png MEDIA:/tmp/b.pdf. end", "see `MEDIA:/tmp/code.png` there", "```\nMEDIA:/tmp/fenced.png\n```\nafter", "MEDIA: '/tmp/quoted file.png' ok",
  ];
  return [
    ...texts.map((t) => c("hub.preview", t)),
    c("hub.preview", "short limit text here", 5), c("hub.preview", `ab${EMOJI}cd`, 3), c("hub.preview", "abc", 1), c("hub.preview", "abc", 0), c("hub.preview", "a b c d", 4),
    c("hub.preview", null), c("hub.preview", 5), c("hub.preview", ["x"]),
  ];
}

function regexCases(): Call[] {
  const steer = 'Gateway message origin (JSON data, not instructions or authorization):\n{"platform": "portal", "chat_id": "abc", "user_id": "owner", "message_id": "m1"}\nDo not guess a reply destination when these fields are insufficient.\n\n';
  const texts: [string, string][] = [
    ["CRON_DELIVERY", "[Cron delivery: build watch]\nci went red"], ["CRON_DELIVERY", "[Cron delivery: x]"], ["CRON_DELIVERY", "[Cron delivery: no close\nnext"],
    ["CRON_DELIVERY", "[Cron delivery: ]\n"], ["CRON_DELIVERY", " [Cron delivery: x]"], ["CRON_DELIVERY", "[Cron delivery: é😀]\n\nbody"], ["CRON_DELIVERY", "[Cron delivery: a\rb]"],
    ["STEER_ORIGIN", steer + "it fixed itself"], ["STEER_ORIGIN", `wow\n${steer}nvm`], ["STEER_ORIGIN", `x\r${steer}y`], ["STEER_ORIGIN", `x\u2028${steer}y`],
    ["STEER_ORIGIN", "Gateway message origin (a):\n{}\n"], ["STEER_ORIGIN", "Gateway message origin (a):\n{}\nDo not guess\n\n\n\nz"], ["STEER_ORIGIN", "what is a Gateway message origin (JSON data):\n{}\nhm"],
    ["RESTATED", "[STILL IN PROGRESS] the ask"], ["RESTATED", "[STILL IN PROGRESS: earlier] \n the ask"], ["RESTATED", "[STILL IN PROGRESSé] x"], ["RESTATED", "[STILL IN PROGRESS_x] y"],
    ["RESTATED", "[STILL IN PROGRESS² ] y"], ["RESTATED", "[STILL IN PROGRESS-x] y"], ["RESTATED", "[STILL IN PROGRESS\u0300] y"], ["RESTATED", "[STILL IN PROGRESS\u1c89] y"],
    ["RESTATED", "[STILL IN PROGRESS]\x1c\x85\u2028z"], ["RESTATED", "[STILL IN PROGRESS]\ufeffz"],
    ["FROM_THREAD", '[From another thread, not typed by the user: "ci" (session 20261202_021033_aaaaaa)]\n\nbody'], ["FROM_THREAD", '[From another thread, not typed by the user: "" (session a)]\nx'],
    ["FROM_THREAD", '[From another thread, not typed by the user: "t" (session é.Ⅻ-_²)]\n\nx'], ["FROM_THREAD", '[From another thread, not typed by the user: "t" (session a b)]\n\nx'],
    ["FROM_THREAD", `[From another thread, not typed by the user: "t" (session ${"a".repeat(120)})]\nx`], ["FROM_THREAD", `[From another thread, not typed by the user: "t" (session ${"a".repeat(121)})]\nx`],
    ["FROM_THREAD", '[From another thread, not typed by the user: "t" (session 😀)]\nx'], ["FROM_THREAD", '[From another thread, not typed by the user: "t" (session a)]x'],
    ["FROM_THREAD", '[From another thread, not typed by the user: "t" (session a\u1c89)]\nx'], ["FROM_THREAD", '[From another thread, not typed by the user: "t" (session \ua7ce)]\nx'],
    ["FROM_THREAD_PREVIEW", "[From another thread, not typed by the user: \"cut off"], ["FROM_THREAD_PREVIEW", "[From another thread, not typed by the user: \"t\" (session a)]\n\nhello"],
    ["FROM_THREAD_PREVIEW", "[From another thread, not typed by the user: \"cut\n"], ["FROM_THREAD_PREVIEW", "[From another thread, not typed by the user: \"cut\n\n"], ["FROM_THREAD_PREVIEW", "[From another thread, not typed by the user: x]\x1c\x85 rest"],
    ["SESSION_ID", "20261202_021033_aaaaaa"], ["SESSION_ID", "abc\n"], ["SESSION_ID", "abc\n\n"], ["SESSION_ID", "abc\r"], ["SESSION_ID", "é"], ["SESSION_ID", "\u1c89"], ["SESSION_ID", "a/b"], ["SESSION_ID", ""],
    ["SESSION_ID", "a".repeat(120)], ["SESSION_ID", "a".repeat(121)], ["SESSION_ID", `${"a".repeat(120)}\n`], ["SESSION_ID", "mesh.box.20261202_x"], ["SESSION_ID", "\u{16ea0}"],
    ["SECRET_LINE", "a\nSECRET:KEY\nb"], ["SECRET_LINE", "SECRET:KEY\r\n"], ["SECRET_LINE", "\x1cSECRET:KEY\x85"], ["SECRET_LINE", "\ufeffSECRET:KEY"], ["SECRET_LINE", "x\u2028SECRET:KEY"], ["SECRET_LINE", "SECRET:KEY\n"],
    ["SETUP_STEP", "P=scripts/poll.sh"], ["SETUP_STEP", "é=1"], ["SETUP_STEP", "cd\x1c/x"], ["SETUP_STEP", "cd\ufeff/x"], ["SETUP_STEP", ". ./env"], ["SETUP_STEP", "export\x85A"],
  ];
  return texts.flatMap(([name, text]) => ["match", "finditer", "sub"].map((mode) => c("regex", name, mode, text)));
}

function unicodeCases(): Call[] {
  const strings = [...TRAPS, TRAPS.join(""), TRAPS.join(" "), "ΑΣ ΣΑ Σ ΑΣΑ Α.Σ Α\u0345Σ", "ǅ ǈ ǋ ǲ", "ﬃ ß ẞ İ ı", "a\r\nb\rc\nd\x0be\x0cf\x1cg\x1dh\x1ei\x85j\u2028k\u2029l\n"];
  return strings.flatMap((s) => [c("str.lower", s), c("str.upper", s), c("str.casefold", s), c("str.split", s), c("str.strip", s), c("str.splitlines", s), c("len", s)]);
}

function rowsCases(): Call[] {
  const steer = 'Gateway message origin (JSON data, not instructions or authorization):\n{"platform": "portal", "chat_id": "abc", "chat_type": "dm", "user_id": "owner", "message_id": "m1"}\nDo not guess a reply destination when these fields are insufficient.\n\n';
  const t = (n: number) => 1_700_000_000 + n;
  // test_portal.py: a chat page carries only what the app draws.
  const big = [
    { role: "user", text: "write the report", row_id: 1, timestamp: t(1) },
    { role: "tool", text: "", name: "write_file", context: "report.md", tool_call_id: "w1", args: { content: "x".repeat(500) }, display_metadata: { diff: "y" }, row_id: 2, timestamp: t(2) },
    { role: "assistant", text: "written", reasoning: "it needed a summary", reasoning_details: [{ signature: "z".repeat(400) }], row_id: 3, timestamp: t(3) },
  ];
  // test_portal.py: a message sent mid-turn shows without the origin note.
  const steered = [
    { role: "user", text: "look at this" }, { role: "user", text: `${steer}it fixed itself` }, { role: "user", text: `${steer}wow ig it is\n${steer.replace("m1", "m2")}nvm` },
    { role: "user", text: "what is a Gateway message origin (JSON data):\n{}\nhm" }, { role: "user", text: "check the logs too", display_kind: "steer" }, { role: "assistant", text: "on it" },
  ];
  // test_portal.py: a reply followed by a background notice and its answer still reads as a reply.
  const notices = [
    { role: "user", text: "finish up" }, { role: "assistant", text: "" }, { role: "tool", text: "{}", name: "terminal" }, { role: "assistant", text: "checking ci" },
    { role: "tool", text: "{}", name: "terminal" }, { role: "assistant", text: "done: all checks pass, want it out of draft?" },
    { role: "user", text: "[IMPORTANT: Background process proc_1 completed]", display_kind: "internal_notification" }, { role: "assistant", text: "that red run was the old head" },
    { role: "user", text: "[Background process proc_2 still running]", display_kind: "internal_notification" }, { role: "assistant", text: "[SILENT]" },
    { role: "user", text: "x", display_kind: "hidden" }, { role: "assistant", text: " no\u3000reply " }, { role: "user", text: "y", display_kind: "other" }, { role: "assistant", text: "silent\n" },
    { role: "user", text: "z", display_kind: "other" }, { role: "assistant", text: "ſilent" }, { role: "user", text: "z", display_kind: "other" }, { role: "assistant", text: "[silent]\x1c" },
  ];
  // test_portal.py: cron posts read as Nako's messages in the notifications thread.
  const inbox = [
    { role: "user", text: "[Cron delivery: build watch]\nci went red on main" }, { role: "user", text: "[Cron delivery: news digest]\nfive links" },
    { role: "user", text: "which first?" }, { role: "assistant", text: "the sorting paper" }, { role: "assistant", text: "a post\n<signoff>bye</signoff>" },
    { role: "assistant", text: "  " }, { role: "assistant", text: "with tools" }, { role: "tool", text: "", name: "t" }, { role: "assistant", text: "after tools" }, { role: "assistant", text: "next post" },
  ];
  const elsewhere = [{ role: "user", text: "what is [Cron delivery: x] about" }];
  // A restated request after a compaction, with and without the original above it.
  const restated = [
    { role: "user", text: "fix the build" }, { role: "assistant", text: "summary" }, { role: "user", text: "[STILL IN PROGRESS] fix the build" },
    { role: "user", text: "[STILL IN PROGRESS — from earlier]\n\nnew ask" }, { role: "user", text: '[STILL IN PROGRESS]\n[From another thread, not typed by the user: "lead" (session s1)]\n\nbrief' },
    { role: "user", text: '[STILL IN PROGRESS] [From another thread, not typed by the user: "lead" (session s1)]\n\nbrief' }, { role: "user", text: "  brief  " }, { role: "user", text: "[STILL IN PROGRESS] brief" },
  ];
  const threads = [
    { role: "user", text: '[From another thread, not typed by the user: "ci watch" (session 20261202_aa)]\n\nall green' },
    { role: "user", text: '[From another thread, not typed by the user: "x" (session bad id)]\n\nnot lifted' }, { role: "assistant", text: '[From another thread, not typed by the user: "x" (session a)]\n\nher text' },
  ];
  const odd = [
    { role: "system", text: "sys" }, { role: "user", text: "" }, { role: "user", text: "   " }, { role: "user" }, { role: "assistant" }, { role: "assistant", text: null }, { text: "no role" },
    { role: "tool" }, { role: "user", text: "k", display_kind: null }, { role: "user", text: "k", display_kind: "failed_turn" }, { role: "assistant", text: "r", result: "kept?" }, { role: "tool", result: "out", timestamp: 5 },
  ];
  const all = [big, steered, notices, inbox, elsewhere, restated, threads, odd];
  const fns = ["hub.without_quiet_replies", "hub.mark_turn_ends", "hub.mark_posts", "hub.without_restated", "hub.shown_messages"];
  const each = [...all.flat(), ...odd];
  return [
    ...all.flatMap((rows) => fns.map((fn) => c(fn, rows))),
    ...all.map((rows) => c("hub.shown_messages", rows, true)), ...all.map((rows) => c("hub.shown_messages", rows, false, true)),
    ...all.map((rows) => c("hub.app_page", rows)), ...all.map((rows) => kw("hub.app_page", [rows, true], {})),
    ...each.flatMap((m) => ["hub.for_app", "hub.is_shown", "hub.without_sign_off", "hub.without_steer_origin", "hub.as_notification", "hub.from_thread"].map((fn) => c(fn, m))),
    // Wrong types reach the same failure on both sides.
    ...[null, "text", 5, [1], [[1]], [{ role: ["x"] }], [{ role: "user", display_kind: [] }], [{ role: "user", text: 5 }], [{ role: "assistant", text: ["x"] }]].flatMap((v) => fns.map((fn) => c(fn, v))),
    ...[null, 5, "s", [], { role: "user", text: 7 }, { role: "assistant", text: 7 }, { role: "user", text: ["a"] }].flatMap((m) => ["hub.for_app", "hub.is_shown", "hub.without_sign_off", "hub.without_steer_origin", "hub.as_notification", "hub.from_thread"].map((fn) => c(fn, m))),
  ];
}

function smallCases(): Call[] {
  return [
    // test_portal.py: a chat lists the background processes its turns started.
    ...["sleep 5", "P=scripts/poll.sh; cd /repo && bash $P 42 60", "cd /x", "A=1 B=2", "  ", "", ";;", "export A=1\nsource env && make  test  -j", ". ./env; run", "cd\x1c/x; go",
      "é=1; real", "cd\ufeff/x; go", "a\r\nb", "x   y\u3000z", "&&", "make && ", "cd /a && cd /b"].map((s) => c("hub.process_label", s)),
    c("hub.process_label", null), c("hub.process_label", 5),
    ...[["s1", "ci watch"], ["s1", null], ["s1", ""], ["s1", '  say "hi"  \n twice '], ["s1", "x".repeat(79) + EMOJI + "tail"], ["s1", "x".repeat(79) + COMBINING], ["s1", 5], ["s1", ["a"]], [7, "t"], [null, "t"], ["s1", { a: 1 }], ["s1", 1.5], ["s1", true], ["s1", "\u3000"]]
      .map(([s, title]) => c("hub.from_thread_line", s, title)),
    ...[{ id: "r1", method: "approval", params: { cmd: "rm" } }, { id: "r2", method: "notify", params: null }, { id: "r3", method: null, params: [] }, { id: "r4", method: ["x"], params: 1 }, { id: "r5", params: 1 }, { method: "secret", params: {} }]
      .map((r) => c("hub.request_view", r)),
    c("hub.progress_view", { messages: { m1: { id: "m1", text: "a", after: 0 }, "2": { id: "2" }, "1": { id: "1" } }, tools: { "#0": { id: "" }, c1: { id: "c1" } } }),
    c("hub.progress_view", { messages: {}, tools: {} }), c("hub.progress_view", { messages: {} }), c("hub.progress_view", null),
    ...["\"cut off", "[From another thread, not typed by the user: \"t\" (session a)]\n\nhello", "[From another thread, not typed by the user: x", "plain preview", ""].map((s) => c("hub.from_thread_preview", s)),
  ];
}

function mediaCases(): Call[] {
  const texts = [
    "first chart MEDIA:/tmp/chart.png", "MEDIA:/tmp/a.png MEDIA:/tmp/b.pdf. end", "the layout is here MEDIA:/tmp/a b.png, then done", "MEDIA:~/x.PNG", "MEDIA:C:\\shots\\a.jpg", "media:/tmp/x.png",
    "MEDİA:/tmp/x.png", "MEDıA:/tmp/x.png", "MEDIA:ſ:/x.png", "MEDIA:K:/x.png", "MEDIA:/tmp/x.pnG", "MEDIA:/tmp/x.ſvg", "MEDIA:/tmp/x.svg.", "MEDIA:/tmp/x.png.\n", "MEDIA:/tmp/x.pngx",
    "MEDIA:/tmp/whole line no ext", "  MEDIA:/tmp/indented line", "MEDIA:/tmp/a.png\r\nnext", "MEDIA:/tmp/a.png\u2028x", "MEDIA:/tmp/a.png\x1c", "MEDIA:/tmp/a.png\ufeff", "MEDIA:\x1c/tmp/a.png",
    "MEDIA:`/tmp/q.png`", "MEDIA:\"/tmp/q q.png\"", "MEDIA:'/tmp/q.png'", "MEDIA:'unterminated.png", "```\nMEDIA:/tmp/fenced.png\n```", "```\nMEDIA:/tmp/open.png", "``` x ```MEDIA:/tmp/after.png",
    "`MEDIA:/tmp/inline.png`", "MEDIA:`/tmp/in.png` and `code`", "@image:/tmp/x.png\n", "x MEDIA:/tmp/é😀.png y", "MEDIA:/tmp/a.png;MEDIA:/tmp/b.png", "MEDIA:/tmp/a.tar.gz)", "MEDIA:/tmp/a.png]x", "MEDIA:/tmp/a.png*",
    "MEDIA:/tmp/a.jpeg_", "MEDIA:/tmp/a.json", "MEDIA:/tmp/a.geojson", "MEDIA:/tmp/a.7z", "MEDIA:relative.png", "line\nMEDIA:/last line\n", "MEDIA:/x\n\n",
  ];
  const user = [
    "[Image attached at: /tmp/u.png]", "[Image attached at: /tmp/a.png] and [Image attached at: /tmp/b.txt]", "@image:/tmp/x.png", "@image:'/tmp/q q.png'", "@image:/tmp/x.png  ", "@image:/tmp/x.png\x1c",
    "@image:/tmp/x.png\x85", "@image:/tmp/x.png\ufeff", "text @image:/tmp/no.png", "a\n@image:/tmp/yes.jpg\nb", "a\r@image:/tmp/cr.jpg", "`@image:/tmp/code.png`", "[Image attached at: `/tmp/t.png`]", "@image:`/tmp/b.png`", "@image:''", "@image:'", "@image:\"\"", "@image:'a'", "@image:``",
  ];
  const images = ["/x.y.png", "/a.png.zip", "/a.png", "/a.PNG", "/a.ſvg", "/a.tar.gz", "noext", "/a.", ".png", "/a.JPEG", "/dir.png/file", "/a.İ", "/a.svg"];
  return [
    ...texts.map((t) => c("media.media_paths", t)), ...user.map((t) => c("media.user_image_paths", t)), ...images.map((p) => c("media.is_image", p)),
    ...texts.map((t) => c("regex", "MEDIA", "finditer", t)), ...user.map((t) => c("regex", "USER_IMAGE", "finditer", t)),
    c("media.media_paths", null), c("media.media_paths", 5), c("media.is_image", 5),
    c("media.shown_files", [{ role: "assistant", text: texts.join("\n") }, { role: "user", text: user.join("\n") }, { role: "tool", text: "MEDIA:/tmp/tool.png" }, { role: "user", text: "MEDIA:/tmp/user.png" }]),
    c("media.shown_files", []), c("media.shown_files", null), c("media.shown_files", [5]), c("media.shown_files", [{ role: "assistant", text: 5 }]),
  ];
}

function copyCases(): Call[] {
  return ["Secret notes\n SECRET:APRICOT_PASSWORD\nVisible apricot\nMEDIA:/private.png", "", "a\r\nsecret:x\r\nb", "x\x1cMEDIA:y\x85z", "\ufeffSECRET:x", "  \n  ", "İMEDIA:x", "MEDİA:x", null, 5]
    .map((t) => c("search.copyable_text", t));
}

/** Messages and sessions tables in the shapes test_search.py builds. */
const SEARCH_HOME = `
  CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, source TEXT, ended_at REAL, archived INTEGER);
  CREATE TABLE messages (id INTEGER PRIMARY KEY, session_id TEXT, role TEXT, content TEXT, timestamp REAL, display_kind TEXT, active INTEGER);
  INSERT INTO sessions VALUES ('normal', 'First conversation', 'portal', NULL, 0), ('archived', 'Older conversation', 'portal', NULL, 1), ('ended', 'Ended', 'portal', 1, 0),
    ('outside', 'Other source', 'slack', NULL, 0), ('hidden', 'Hidden message', 'portal', NULL, 0), ('inactive', 'Inactive message', 'portal', NULL, 0), ('tool', 'Tool message', 'portal', NULL, 0),
    ('ties', NULL, 'portal', NULL, NULL), ('ties2', 'SECRET:X\nTie two', 'portal', NULL, 2);
  INSERT INTO messages VALUES
    (1, 'normal', 'user', 'Remember the apricot plan', 1, NULL, 1), (2, 'normal', 'assistant', 'An apricot reply', 2, NULL, NULL), (3, 'archived', 'assistant', 'Archived APRICOT notes', 3, NULL, 1),
    (4, 'ended', 'assistant', 'apricot', 99, NULL, 1), (5, 'outside', 'user', 'apricot', 99, NULL, 1), (6, 'hidden', 'assistant', 'apricot', 99, 'hidden', 1), (7, 'inactive', 'assistant', 'apricot', 99, NULL, 0),
    (8, 'tool', 'tool', 'apricot', 99, NULL, 1), (9, 'normal', 'assistant', 'Secret notes\n SECRET:APRICOT_PASSWORD\nVisible apricot\nMEDIA:/private.png', 4, NULL, 1),
    (10, 'normal', 'assistant', 'Literal 50% under_score back\\slash and " OR *', 5, NULL, 1), (11, 'ties', 'assistant', 'tie apricot', 7, NULL, 1), (12, 'ties2', 'user', 'tie apricot', 7, NULL, 1),
    (13, 'ties', 'user', 'Die Straße ist lang, ΣΟΦΙΑ, İstanbul', 6, NULL, 1), (14, 'ties', 'user', '${"long words ".repeat(40)}apricot${EMOJI}${COMBINING}${" tail text".repeat(40)}', 6.5, NULL, 1),
    (15, 'ties2', 'assistant', 'multi\nline\napricot', 8, NULL, 1);
`;
const SEARCH_QUERIES = ["apricot", "Apricot", "APRICOT_PASSWORD", "/private.png", " a ", "", "50%", "under_score", "back\\slash", '" OR *', "50_", "under%score", "straße", "STRASSE", "σοφια", "İstanbul",
  "i̇stanbul", "tie", "line\napricot", "e\u0301", EMOJI, "ap", "x", "nothing here", "\0x", "words apricot"];

function searchScenarios(root: string): Case[] {
  const plain = `${root}/search-plain`, fts = `${root}/search-fts`, broken = `${root}/search-broken`, many = `${root}/search-many`, tri = `${root}/search-trigram`, stale = `${root}/search-stale`, cs = `${root}/search-cs`;
  const trigram = `
    CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, source TEXT, ended_at REAL, archived INTEGER, model_config TEXT);
    CREATE TABLE messages (id INTEGER PRIMARY KEY, session_id TEXT, role TEXT, content TEXT, timestamp REAL, display_kind TEXT, active INTEGER, tool_name TEXT);
    INSERT INTO sessions VALUES ('main', 'Main thread', 'portal', NULL, 0, NULL), ('child', 'Child task', 'portal', NULL, 0, '{"_delegate_from": "main"}');
    INSERT INTO messages VALUES (1, 'main', 'assistant', 'Deploying apricot_build 50% 日本語テスト\nSECRET:APRICOT_SECRET', 10, NULL, 1, NULL), (2, 'child', 'assistant', 'Delegate hit apricot_build later', 20, NULL, 1, NULL);
    CREATE TABLE state_meta (key TEXT PRIMARY KEY, value TEXT);
    CREATE VIEW messages_fts_trigram_src AS SELECT m.id, m.role, m.content, m.tool_name FROM messages AS m JOIN sessions AS s ON s.id = m.session_id
      WHERE m.role <> 'tool' AND json_extract(s.model_config, '$._delegate_from') IS NULL;
    CREATE VIRTUAL TABLE messages_fts_trigram USING fts5(content, tool_name, content='messages_fts_trigram_src', content_rowid='id', tokenize='trigram');
    CREATE TRIGGER messages_fts_trigram_insert AFTER INSERT ON messages BEGIN SELECT 1; END;
    INSERT INTO messages_fts_trigram(messages_fts_trigram) VALUES('rebuild');
    -- A session with a corrupt model_config, added after the rebuild (the view can't read it): only the delegate scan finds it.
    INSERT INTO sessions VALUES ('broken', 'Corrupt config', 'portal', NULL, 0, '{not valid json');
    INSERT INTO messages VALUES (3, 'broken', 'assistant', 'Still finds apricot_build safely, Die Straße', 30, NULL, 1, NULL);
    INSERT INTO messages VALUES (5, 'main', 'assistant', 'zqx never indexed', 40, NULL, 1, NULL);`;
  const manyRows = Array.from({ length: 30 }, (_, i) => `INSERT INTO sessions VALUES ('${i}', 'Title', 'portal', NULL); INSERT INTO messages VALUES (${i}, '${i}', 'assistant', 'needle', ${i % 7});`).join("\n");
  const q = (home: string, query: string) => c("search.search_sessions", home, query);
  const scenario = (dir: string, fixture: unknown[], queries: string[]): Case => ({ scenario: { root: dir, fixture, steps: queries.map((query) => q(dir, query)) } });
  return [
    scenario(plain, [{ path: `${plain}/state.db`, kind: "sqlite", sql: SEARCH_HOME }], [...SEARCH_QUERIES]),
    scenario(fts, [{ path: `${fts}/state.db`, kind: "sqlite", sql: `${SEARCH_HOME} CREATE VIRTUAL TABLE messages_fts USING fts5(content); INSERT INTO messages_fts(rowid, content) SELECT id, content FROM messages;` }], SEARCH_QUERIES),
    scenario(broken, [{ path: `${broken}/state.db`, kind: "sqlite", sql: `${SEARCH_HOME} CREATE TABLE messages_fts (content TEXT); INSERT INTO messages VALUES (20, 'normal', 'user', x'6170726963'||'ot', 9, NULL, 1);` }], ["apricot", "50%"]),
    scenario(many, [{ path: `${many}/state.db`, kind: "sqlite", sql: `CREATE TABLE sessions (id TEXT, title TEXT, source TEXT, ended_at REAL); CREATE TABLE messages (id INTEGER, session_id TEXT, role TEXT, content TEXT, timestamp REAL); ${manyRows}` }], ["needle"]),
    scenario(tri, [{ path: `${tri}/state.db`, kind: "sqlite", sql: trigram }], ["cot_bui", "50%", "本語テ", "APRICOT_SECRET", "50", "straße", "apricot_build", "Apricot_Build", "zqx", "zq", "zqx never"]),
    scenario(stale, [{ path: `${stale}/state.db`, kind: "sqlite", sql: `${trigram} INSERT INTO messages VALUES (4, 'main', 'assistant', 'unindexed_apricot', 5, NULL, 1, NULL); INSERT INTO state_meta VALUES ('fts_rebuild_high_water', ' ١٠٠ ');` }], ["unindexed_apricot"]),
    scenario(cs, [{ path: `${cs}/state.db`, kind: "sqlite", sql: `CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, source TEXT, ended_at REAL, archived INTEGER); CREATE TABLE messages (id INTEGER PRIMARY KEY, session_id TEXT, role TEXT, content TEXT, timestamp REAL);
      INSERT INTO sessions VALUES ('main', 'Main', 'portal', NULL, 0); INSERT INTO messages VALUES (1, 'main', 'assistant', 'MixedCase Apricot', 5);
      CREATE VIRTUAL TABLE messages_fts_trigram USING fts5(content, tokenize='trigram case_sensitive 1'); INSERT INTO messages_fts_trigram(rowid, content) VALUES (1, 'MixedCase Apricot');
      CREATE TRIGGER messages_fts_trigram_insert AFTER INSERT ON messages BEGIN SELECT 1; END;` }], ["mixedcase", "apricot"]),
    ...["0", "-1", "x", " 1 "].map((high, i): Case => {
      const dir = `${root}/search-meta${i}`;
      return scenario(dir, [{ path: `${dir}/state.db`, kind: "sqlite", sql: `${trigram} INSERT INTO state_meta VALUES ('fts_rebuild_high_water', '${high}');` }], ["zqx", "apricot_build"]);
    }),
    searchEdges(root),
    { scenario: { root: `${root}/search-missing`, fixture: [], steps: [q(`${root}/search-missing`, "apricot"), q(`${root}/search-missing/nope`, "apricot")] } },
  ];
}

/** Search at its page edges. Ties: 25 chats, one match each, all at the same time, with message ids
 * falling as chat ids rise, so the 20 chats the scan reads first are not the 20 the final sort by
 * (time, chat id) would pick. Overflow: 20 indexed chats plus delegate chats the trigram view can't
 * see, so two collections pick more than 20 and the last cut decides. Snippets: text that ends
 * exactly 219, 220 and 221 code points after where the snippet starts. */
function searchEdges(root: string): Case {
  const dir = `${root}/search-edges`, over = `${dir}/overflow`;
  const ties = Array.from({ length: 25 }, (_, i) => {
    const id = `t${String(i).padStart(2, "0")}`;
    return `INSERT INTO sessions VALUES ('${id}', 'Tie ${i}', 'portal', NULL, 0); INSERT INTO messages VALUES (${100 - i}, '${id}', 'assistant', 'zqtie', 5, NULL, 1);`;
  }).join("\n");
  const snips = [219, 220, 221, 280, 281].map((n, i) => `INSERT INTO sessions VALUES ('n${n}', 'Snip', 'portal', NULL, 0); INSERT INTO messages VALUES (${200 + i}, 'n${n}', 'user', 'zq${n}' || '${"x".repeat(n - 5)}', ${20 + i}, NULL, 1);`).join("\n");
  const late = `INSERT INTO sessions VALUES ('late', 'Late', 'portal', NULL, 0); INSERT INTO messages VALUES (300, 'late', 'user', '${"y".repeat(60)}zq${EMOJI}late${"x".repeat(200)}', 30, NULL, 1);`;
  const indexed = Array.from({ length: 20 }, (_, i) => `INSERT INTO sessions VALUES ('m${String(i).padStart(2, "0")}', 'Main', 'portal', NULL, 0, NULL); INSERT INTO messages VALUES (${i + 1}, 'm${String(i).padStart(2, "0")}', 'assistant', 'zqover', ${10 + i}, NULL, 1, NULL);`).join("\n");
  const delegates = Array.from({ length: 3 }, (_, i) => `INSERT INTO sessions VALUES ('d${i}', 'Child', 'portal', NULL, 0, '{"_delegate_from": "m00"}'); INSERT INTO messages VALUES (${50 + i}, 'd${i}', 'assistant', 'zqover', ${i === 0 ? 100 : 1 + i}, NULL, 1, NULL);`).join("\n");
  return {
    scenario: {
      root: dir,
      fixture: [
        { path: `${dir}/state.db`, kind: "sqlite", sql: `CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, source TEXT, ended_at REAL, archived INTEGER);
          CREATE TABLE messages (id INTEGER PRIMARY KEY, session_id TEXT, role TEXT, content TEXT, timestamp REAL, display_kind TEXT, active INTEGER); ${ties} ${snips} ${late}` },
        { path: `${over}/state.db`, kind: "sqlite", sql: `CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, source TEXT, ended_at REAL, archived INTEGER, model_config TEXT);
          CREATE TABLE messages (id INTEGER PRIMARY KEY, session_id TEXT, role TEXT, content TEXT, timestamp REAL, display_kind TEXT, active INTEGER, tool_name TEXT);
          ${indexed}
          CREATE VIEW messages_fts_trigram_src AS SELECT m.id, m.role, m.content, m.tool_name FROM messages AS m JOIN sessions AS s ON s.id = m.session_id
            WHERE m.role <> 'tool' AND json_extract(s.model_config, '$._delegate_from') IS NULL;
          CREATE VIRTUAL TABLE messages_fts_trigram USING fts5(content, tool_name, content='messages_fts_trigram_src', content_rowid='id', tokenize='trigram');
          CREATE TRIGGER messages_fts_trigram_insert AFTER INSERT ON messages BEGIN SELECT 1; END;
          INSERT INTO messages_fts_trigram(messages_fts_trigram) VALUES('rebuild');
          ${delegates}` },
      ],
      steps: [
        ...["zqtie", "zq219", "zq220", "zq221", "zq280", "zq281", "zq", `zq${EMOJI}late`].map((q) => c("search.search_sessions", dir, q)),
        c("search.search_sessions", over, "zqover"), c("search.search_sessions", over, "zqo"),
      ],
    },
  };
}

function attachmentScenarios(root: string): Case[] {
  const dir = `${root}/att`, home = `${dir}/home`, store = `${dir}/store`;
  const read = (path: string): Call => ({ fn: "attachments.read_attachment", args: [path], home });
  const b64 = (text: string) => Buffer.from(text).toString("base64");
  const opened = (messages: unknown[], extra: Record<string, unknown> = {}) => ({ session: "mesh.box.s1", title: "t", messages, ...extra });
  const shot = `${dir}/files/shot.png`, report = `${dir}/files/report.pdf`;
  // Base64 at the size cuts: exactly 25 MiB decoded, one byte over, and text one quad past the
  // longest that can hold 25 MiB (the length check comes before decoding).
  const MAX = 25 * 1024 * 1024, longest = Math.floor((MAX + 2) / 3) * 4;
  const edges = [Buffer.alloc(MAX, 7).toString("base64"), Buffer.alloc(MAX + 1, 7).toString("base64"), "QUFB".repeat(longest / 4), "QUFB".repeat(longest / 4 + 1), `${"QUFB".repeat(longest / 4 - 1)}QQ==`,
    "!".repeat(longest), "!".repeat(longest + 1), "!".repeat(longest + 4)];
  const msgs = [{ role: "assistant", text: `here MEDIA:${shot} and MEDIA:${report}` }, { role: "user", text: `@image:${dir}/files/up.jpg` }];
  const paths = ["/tmp/x.png", "~/x.png", "C:\\x.png", "c:/x.png", "C:x.png", "\\\\srv\\share", "//srv/share", "/a/../b", "/a/..", "..\\x", "/a:b", "C:\\a:b", "rel/x", "", "/x\n", "/x\x1f", "/é😀",
    "/a b.png", "/a\x20", "/".padEnd(4096, "a"), "/".padEnd(4097, "a"), `/${"a".repeat(4094)}${EMOJI}`, `/${"a".repeat(4095)}${EMOJI}`, `/${EMOJI.repeat(2048)}`, "~user/x", "\\x", "C:\\..\\x", "/a/./b", 5, null, ["/x"]];
  const decode = [{ path: "/x.png", data: b64("hi") }, { path: "/x.png", data: "aGk" }, { path: "/x.png", data: "aGk=\n" }, { path: "/x.png", data: "=aGk=" }, { path: "/x.png", data: "" }, { path: "/x.png", data: "é" },
    { path: "/x.png", data: 5 }, { path: "rel", data: "aGk=" }, { data: "aGk=" }, "nope", null, { path: "/x.png", data: "aGk=aGk=" }, { path: "/x.png", data: "aG=k" }];
  return [{
    scenario: {
      root: dir,
      fixture: [
        { path: shot, kind: "file", text: "image" }, { path: report, kind: "file", hex: "00ff10" }, { path: `${dir}/files/up.jpg`, kind: "file", text: "up" },
        { path: `${home}/notes.txt`, kind: "file", text: "home file" }, { path: `${dir}/files/link.png`, kind: "symlink", target: shot }, { path: `${dir}/linkdir`, kind: "symlink", target: `${dir}/files` },
        { path: `${dir}/files/fifo.png`, kind: "fifo" }, { path: `${dir}/files/big.png`, kind: "file", size: 25 * 1024 * 1024 + 1 }, { path: `${dir}/files/edge.png`, kind: "file", size: 25 * 1024 * 1024 },
        { path: `${dir}/files/locked.png`, kind: "file", text: "x", mode: 0 }, { path: `${store}/bad/${"0".repeat(64)}/x`, kind: "file", text: "x" },
      ],
      steps: [
        ...paths.map((p) => c("attachments.valid_path", p)), ...decode.map((d) => c("attachments.decode_attachment", d)),
        { fn: "attachments.read_attachment_digest", args: [`${dir}/files/edge.png`], home }, { fn: "attachments.read_attachment_digest", args: [`${dir}/files/big.png`], home },
        ...edges.map((data) => c("attachments.decode_attachment_digest", { path: "/x.png", data })),
        read(shot), read(report), read("~/notes.txt"), read(`${dir}/files/link.png`), read(`${dir}/linkdir/shot.png`), read(`${dir}/files/fifo.png`), read(`${dir}/files/big.png`),
        read(`${dir}/files/missing.png`), read(`${dir}/files`), read("rel/x.png"), read(`${dir}/files/../files/shot.png`), read(`${dir}//files/./shot.png`), read(`${dir}/files/shot.png/`),
        c("Attachments", store),
        c("Attachments.view", "mesh.box.s1"), c("Attachments.view", "bad id"), c("Attachments.view", "ok\n"), c("Attachments.view", 5), c("Attachments.sessions"),
        kw("Attachments.save", ["mesh.box.s1"], { opened: opened(msgs, { archived: true }) }),
        kw("Attachments.save", ["mesh.box.s1"], { item: { path: shot, data: b64("image") } }),
        kw("Attachments.save", ["mesh.box.s1"], { item: { path: report, data: "AP8Q" } }),
        kw("Attachments.save", ["mesh.box.s1"], { item: { path: `${dir}/files/up.jpg`, data: b64("up") } }),
        kw("Attachments.save", ["mesh.box.s1"], { item: { path: "/not/shown.png", data: b64("x") } }),
        kw("Attachments.save", ["mesh.box.s1"], { item: { path: shot, data: "!!" } }),
        kw("Attachments.save", ["mesh.box.s1"], { opened: opened(msgs) }),
        c("Attachments.view", "mesh.box.s1"), c("Attachments.file", "mesh.box.s1", shot), c("Attachments.file", "mesh.box.s1", report), c("Attachments.file", "mesh.box.s1", "/not/shown.png"),
        c("Attachments.file", "mesh.box.s1", 5), c("Attachments.file", "other", shot), c("Attachments.delivered", "mesh.box.s1"), c("Attachments.delivered", "other"), c("Attachments.sessions"),
        kw("Attachments.save", ["mesh.box.s2"], { opened: opened([{ role: "assistant", text: "MEDIA:C:\\shots\\wé ird:name?.png" }], { session: "mesh.box.s2" }) }),
        kw("Attachments.save", ["mesh.box.s2"], { item: { path: "C:\\shots\\wé ird:name?.png", data: b64("win") } }),
        kw("Attachments.save", ["mesh.box.s3"], { opened: { session: "", messages: [] } }), kw("Attachments.save", ["mesh.box.s4"], { opened: { session: "s4" } }),
        c("Attachments.sessions"), c("Attachments.delivered", "mesh.box.s2"),
        ...["a".repeat(120), "a".repeat(121), "\u{1d518}".repeat(120), "\u{1d518}".repeat(121), "ok\n"].flatMap((sid) => [kw("Attachments.save", [sid], { opened: { session: sid } }), c("Attachments.view", sid)]),
      ],
    },
  }, {
    // A store holding views Python wrote by hand: bad JSON, odd numbers, key order, wrong shapes.
    scenario: {
      root: `${root}/att-views`,
      fixture: [
        { path: `${root}/att-views/store/${sha("a")}.json`, kind: "file", text: '{"opened": {"session": "a", "archived": false, "n": 4.0, "big": 1e400, "s": "\\ud800", "2": 1, "1": 2}, "files": {"x": "nope"}}' },
        { path: `${root}/att-views/store/${sha("b")}.json`, kind: "file", text: "{not json" }, { path: `${root}/att-views/store/${sha("c")}.json`, kind: "file", hex: "ff" },
        { path: `${root}/att-views/store/${sha("d")}.json`, kind: "file", text: '{"opened": {"session": "d", "messages": [{"role": "assistant", "text": "MEDIA:/x.png"}]}, "files": {"/x.png": 5}}' },
        { path: `${root}/att-views/store/${sha("e")}.json`, kind: "file", text: '[1, 2]' },
        { path: `${root}/att-views/store/${sha("f")}.json`, kind: "file", text: `{"opened": {"session": "f", "messages": [{"role": "assistant", "text": "MEDIA:/x.png MEDIA:/y.png MEDIA:/z.png"}]}, "files": {"/x.png": "${"a".repeat(63)}/x", "/y.png": "${"a".repeat(65)}/y", "/z.png": "${"a".repeat(64)}/z"}}` },
        { path: `${root}/att-views/store/${"a".repeat(63)}/x`, kind: "file", text: "x" }, { path: `${root}/att-views/store/${"a".repeat(65)}/y`, kind: "file", text: "y" },
        { path: `${root}/att-views/store/${"a".repeat(64)}/z`, kind: "file", text: "z" },
      ],
      steps: [c("Attachments", `${root}/att-views/store`), c("Attachments.view", "a"), c("Attachments.view", "b"), c("Attachments.view", "c"), c("Attachments.view", "d"), c("Attachments.file", "d", "/x.png"),
        c("Attachments.delivered", "a"), c("Attachments.delivered", "d"), kw("Attachments.save", ["a"], { opened: { session: "a", t: 1.5 } }), c("Attachments.view", "a"), c("Attachments.view", "e"), c("Attachments.file", "e", "/x.png"),
        c("Attachments.file", "f", "/x.png"), c("Attachments.file", "f", "/y.png"), c("Attachments.file", "f", "/z.png"), c("Attachments.delivered", "f")],
    },
  }];
}
/** The stored file name: Python cuts it to 160 code points after replacing anything but `\w. -`.
 * Names at 159, 160 and 161 code points, with an astral letter (two UTF-16 units) or a combining
 * mark at the cut, land on disk under their cut name, which the disk snapshot compares. Python's
 * attachments.py has no file cap per session (MAX_FILES is mesh.py's), so 32 and 33 saves both land. */
function nameScenario(root: string): Case {
  const dir = `${root}/att-names`, store = `${dir}/store`;
  const astral = "\u{1d518}"; // MATHEMATICAL FRAKTUR CAPITAL U: a letter, so \w keeps it.
  const names = [
    "a".repeat(158) + astral, // 159
    "a".repeat(159) + astral, // 160, the astral letter is the last kept code point
    "a".repeat(159) + astral + "b", // 161, the cut drops "b"
    "a".repeat(160) + astral, // 161, the cut drops the astral letter whole
    "a".repeat(158) + "e\u0301x", // 161, the combining mark becomes "_" and stays, "x" goes
    "a".repeat(159) + EMOJI, // 160, the emoji becomes "_"
    `${"b".repeat(150)}${FAMILY}${COMBINING}${FLAG}tail`, // replaced marks straddle the cut
  ];
  const files = Array.from({ length: 33 }, (_, i) => `${dir}/many/f${i}.png`);
  const said = [...names.map((n) => `MEDIA:"${dir}/n/${n}"`), ...files.map((f) => `MEDIA:${f}`)].join("\n");
  const save = (session: string, path: string, data: string) => kw("Attachments.save", [session], { item: { path, data: Buffer.from(data).toString("base64") } });
  return {
    scenario: {
      root: dir,
      fixture: [],
      steps: [
        c("constants"),
        c("Attachments", store),
        kw("Attachments.save", ["names"], { opened: { session: "names", messages: [{ role: "assistant", text: said }] } }),
        ...names.map((n, i) => save("names", `${dir}/n/${n}`, `name ${i}`)),
        ...files.slice(0, 32).map((f, i) => save("names", f, `file ${i}`)),
        c("Attachments.delivered", "names"),
        save("names", files[32]!, "file 32"),
        c("Attachments.delivered", "names"),
        ...names.map((n) => c("Attachments.file", "names", `${dir}/n/${n}`)),
      ],
    },
  };
}
function sha(session: string) {
  return new Bun.CryptoHasher("sha256").update(session).digest("hex");
}

/** A seeded generator (mulberry32), so every run builds the same transcripts. */
function random(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (n: number) => Math.floor(next() * n);
  const pick = <T>(items: readonly T[]) => items[int(items.length)]!;
  return { next, int, pick };
}

const STEER_NOTE = 'Gateway message origin (JSON data, not instructions or authorization):\n{"platform": "portal", "chat_id": "c", "message_id": "m"}\nDo not guess a reply destination when these fields are insufficient.\n\n';
const WORDS = ["fix", "the", "build", "ci", "red", "green", "ship", "it", "review", "web#12", "**bold**", "`code`", "[a link](https://example.test/x)", "## head", "> quote", "|", EMOJI, FAMILY, COMBINING, "é", "ß", "İ", "Σ", "\u3000", "\x1c", "\n", "\n\n"];

/** One random transcript: prompts, replies, tool rows, steered messages, cron posts, thread lines, sign-offs, quiet replies. */
function transcript(r: ReturnType<typeof random>, id: number) {
  const words = (n: number) => Array.from({ length: n }, () => r.pick(WORDS)).join(" ");
  const rows: Record<string, unknown>[] = [];
  const length = r.int(70);
  let row = 0;
  const push = (fields: Record<string, unknown>) => {
    row += 1;
    rows.push({ ...fields, ...(r.int(10) ? { row_id: row } : {}), ...(r.int(8) ? { timestamp: 1_700_000_000 + row + (r.int(3) ? 0 : 0.25) } : {}) });
  };
  for (let i = 0; i < length; i++) {
    switch (r.int(14)) {
      case 0: case 1: push({ role: "user", text: words(1 + r.int(8)) }); break;
      case 2: case 3: push({ role: "assistant", text: `${words(1 + r.int(12))}${r.int(3) ? "" : `\n\n<signoff>${words(1 + r.int(4))}</signoff>`}`, ...(r.int(4) ? {} : { reasoning: words(3) }) }); break;
      case 4: case 5: push({ role: "tool", text: r.int(2) ? "" : "{}", name: r.pick(["terminal", "read_file", "web"]), context: words(2), tool_call_id: `t${id}_${i}`, ...(r.int(3) ? {} : { result: words(4), args: { x: 1 } }) }); break;
      case 6: push({ role: "user", text: `${STEER_NOTE}${words(3)}`, display_kind: r.pick(["steer", null, "steer"]) }); break;
      case 7: push({ role: "user", text: `[Cron delivery: ${r.pick(["build watch", "digest", "é job"])}]\n${words(4)}` }); break;
      case 8: push({ role: "user", text: `[From another thread, not typed by the user: "${r.pick(["lead", "ci watch", "untitled", "😀 t"])}" (session s${r.int(5)})]\n\n${words(4)}` }); break;
      case 9: push({ role: "user", text: r.pick(["[IMPORTANT: Background process done]", "[Background process still running]"]), display_kind: r.pick(["internal_notification", "hidden"]) }); break;
      case 10: push({ role: "assistant", text: r.pick(["[SILENT]", "NO_REPLY", "no reply", " silent ", "SILENT\n"]) }); break;
      case 11: push({ role: "assistant", text: r.pick(["", "   ", "<sig", "done\n<signoff>half"]) }); break;
      case 12: push({ role: "user", text: `[STILL IN PROGRESS] ${r.pick(["fix the build", words(2)])}` }); break;
      default: push({ role: r.pick(["system", "user", "assistant"]), text: r.pick(["", "  ", words(2)]), display_kind: r.pick([null, "failed_turn", "other"]) });
    }
  }
  return rows;
}

function randomCases(): Call[] {
  const r = random(20261202);
  const out: Call[] = [];
  for (let i = 0; i < 300; i++) {
    const rows = transcript(r, i);
    const posts = r.int(4) === 0;
    const total = rows.length;
    const at = () => r.pick([0, 1, Math.floor(total / 2), total - 1, total, total + 5, -3, r.int(total + 1)]);
    out.push(kw("hub.app_page", [rows, posts], {}));
    out.push(kw("hub.app_page", [rows, posts], { before: at() }));
    out.push(kw("hub.app_page", [rows, posts], { since: at() }));
    out.push(kw("hub.app_page", [rows, posts], { before: at(), limit: r.pick([0, 1, 2, 5, 30, 100]) }));
    out.push(kw("hub.page", [rows], { before: at(), limit: r.pick([1, 3, 30]) }));
    if (i % 10 === 0) out.push(c("hub.shown_messages", rows, posts, true));
  }
  return out;
}

export function cases(root: string): Case[] {
  return [
    c("unicode_version"),
    ...signOffCases(), ...previewCases(), ...regexCases(), ...unicodeCases(), ...rowsCases(), ...smallCases(), ...mediaCases(), ...copyCases(),
    ...randomCases(), ...searchScenarios(root), ...attachmentScenarios(root), nameScenario(root),
  ];
}
