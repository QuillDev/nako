/** Voice parity cases: parity_driver.py runs them through voice.py, voice.test.ts through voice.ts.
 * Each case is one Store and one clips folder; `responses` are the recorded provider replies, served
 * in order by a loopback server on each side. Every name, key and host here is made up. */

import { createHash } from "node:crypto";
import { pyJson } from "../store/python.ts";

type Reply = { status: number; type: string; body: string };
export type VoiceCase = {
  name: string;
  seed?: Array<[string, unknown]>;
  clips?: Record<string, string>;
  secrets?: Record<string, string>;
  responses?: Reply[];
  ops: Array<{ op: string; args?: unknown[] }>;
};

const json = (status: number, value: unknown, type = "application/json"): Reply => ({ status, type, body: JSON.stringify(value) });
/** ElevenLabs' with-timestamps answer for `text`: each character takes `step` seconds. */
const said = (text: string, step = 0.1, audio = `mp3:${text}`) => json(200, {
  audio_base64: Buffer.from(audio, "latin1").toString("base64"),
  alignment: {
    characters: Array.from(text),
    character_start_times_seconds: Array.from(text, (_, i) => i * step),
    character_end_times_seconds: Array.from(text, (_, i) => (i + 1) * step),
  },
});
/** voice.py's clip id for `spoken` in Fiona's voice on the default model. */
const clipOf = (spoken: string) => createHash("sha256").update(pyJson(["elevenlabs", "fiona-id", "eleven_v3_conversational", spoken])).digest("hex");
const KEY = { ELEVENLABS_API_KEY: "sk-made-up" };
const fiona = { kind: "elevenlabs", voice: "fiona-id", voice_name: "Fiona" };
const on = (extra: Record<string, unknown> = {}) => ({ op: "put_provider", args: [{ ...fiona, ...extra }] });
const REPLY = "Hey **Sam**, CI went green.\n\n```sh\ngh pr merge\n```\n\nMEDIA:/tmp/shot.png\n<signoff>done</signoff>";

const TEXTS = [
  REPLY,
  "",
  "   \n\n  \t",
  "## Fixed\n\nThe **build** passes now, see [the run](https://ci.example.test/run).\nMEDIA:/tmp/shot.png\n`git push` next.",
  "# h1\n###### h6\n####### seven\n#nospace\n  ## indented",
  "- one\n* two\n+ three\n1. four\n2) five\n١. arabic digit\n10.no space\n  - nested",
  "| a | b |\n|---|---|\n| 1 | 2 |\nafter the table\n  | indented table",
  "see https://a.example.test/x. and <https://b.example.test/y>, or (https://c.example.test/z) then http://d.example.test/w?q=1!",
  "trailing https://e.example.test/path.\nnext line https://f.example.test/end",
  "![image](https://g.example.test/i.png) and [link **bold**](x) and [empty]() and [unclosed](",
  "```\nunclosed fence till the end",
  "```py\ncode\n```\ntext ```inline``` more\n```\nlast",
  "media: lowercase tag\nSecret: SAM\nſecret: long s\nNOTMEDIA: kept\n  MEDIA: indented",
  "<signoff>one</signoff> mid <SIGNOFF>two\nlines</SignOff> end <signoff>open",
  "*~_`>marks>`_~* and > quote\n>> deeper",
  "para one\n \n\u3000\npara two\u00a0with\u2003spaces\n\n\n\npara three",
  "line\u2028sep\u0085next\r\nwindows\rcr",
  "emoji 😀 **bold** 𝔘𝔫𝔦",
  "1.5 is a number\n3) item\n  ٣) arabic",
  "end with newline https://h.example.test/a\n",
];

const PIECE_TEXTS: Array<[string, number?]> = [
  ["One. Two! Three? Four.\n\nFive six."],
  ["a".repeat(4500)],
  ["a".repeat(4501)],
  ["b ".repeat(2300)],
  [`${"c".repeat(4499)} ${"d".repeat(10)}`],
  [`${"e".repeat(2000)}. ${"f".repeat(2499)}. ${"g".repeat(5)}.`],
  ["Short. Sentences. Here.", 10],
  ["para one\n\npara two\n\npara three", 12],
  ["word ".repeat(10), 7],
  ["😀".repeat(12), 5],
  ["x.\n\n", 3],
  ["", 5],
  ["aaaa. bbbb", 9],
  ["aaaa. bbbbb", 9],
  ["aaaa. bbb", 9],
];

const WORDS: Array<[unknown[], number?]> = [
  [[["H", 0, 0.1], ["i", 0.1, 0.2], [" ", 0.2, 0.3], ["y", 0.3, 0.4]]],
  [[["a", 0.0625, 0.12345], ["b", 1.0005, 2.6785]], 0],
  [[["a", -0.0625, -0.0001], [" ", 0, 0], ["c", 3, 4]], 1.5],
  [[["\u00a0", 0, 1], ["\u3000", 1, 2], ["x", 2, 3], ["", 3, 4], ["y", 4, 5]]],
  [[["a", true, 1], ["b", 1, false]]],
  [[]],
  [[[5, 0, 1]]],
  [[["a", "0", 1]]],
];

export function cases(): VoiceCase[] {
  return [
    { name: "speakable on every text shape", ops: TEXTS.map(t => ({ op: "speakable", args: [t] })) },
    { name: "pieces cut at paragraph, sentence and word breaks", ops: PIECE_TEXTS.map(([t, size]) => ({ op: "pieces", args: size === undefined ? [t] : [t, size] })) },
    { name: "words group characters and round their times", ops: WORDS.map(([chars, offset]) => ({ op: "words", args: offset === undefined ? [chars] : [chars, offset] })) },
    { name: "kinds and a fresh profile's defaults", ops: [{ op: "kinds" }, { op: "settings" }] },
    {
      name: "providers: add, update, refuse, remove, switch",
      ops: [
        on(),
        { op: "put_provider", args: [{ kind: "elevenlabs", voice: "kai-id", voice_name: "Kai", secret: "OTHER_KEY", model: "m2" }] },
        { op: "put_provider", args: [{ id: "000000000001", kind: "elevenlabs" }] },
        { op: "put_provider", args: [{ id: "000000000001", kind: "elevenlabs", voice: null, voice_name: 0, model: "" }] },
        { op: "put_provider", args: [{ id: "missing", kind: "elevenlabs" }] },
        { op: "put_provider", args: [{ id: 5, kind: "elevenlabs" }] },
        { op: "put_provider", args: [{ id: 0, kind: "elevenlabs" }] },
        { op: "put_provider", args: [{ kind: "other" }] },
        { op: "put_provider", args: [{}] },
        { op: "put_provider", args: [{ kind: ["elevenlabs"] }] },
        { op: "put_provider", args: [[]] },
        { op: "put_provider", args: [{ kind: "elevenlabs", secret: "1BAD" }] },
        { op: "put_provider", args: [{ kind: "elevenlabs", secret: "BAD-NAME" }] },
        { op: "put_provider", args: [{ kind: "elevenlabs", secret: "TRAILING\n" }] },
        { op: "put_provider", args: [{ kind: "elevenlabs", secret: `A${"b".repeat(63)}` }] },
        { op: "put_provider", args: [{ kind: "elevenlabs", secret: `A${"b".repeat(64)}` }] },
        { op: "put_provider", args: [{ kind: "elevenlabs", secret: "é" }] },
        { op: "put_provider", args: [{ kind: "elevenlabs", secret: "_" }] },
        { op: "set_active", args: ["missing"] },
        { op: "set_active", args: ["000000000002"] },
        { op: "set_active", args: [null] },
        { op: "remove_provider", args: ["000000000002"] },
        { op: "set_active", args: ["000000000001"] },
        { op: "remove_provider", args: ["000000000001"] },
        { op: "remove_provider", args: ["missing"] },
        on(),
        { op: "settings" },
      ],
    },
    {
      name: "speeds: every listed one and its neighbours",
      ops: [...[1, 1.25, 1.5, 2, 2.5, 3, 0.75, 1.2, 1.3, 1.75, 2.25, 2.75, 3.5, 0, -1, 1.0000001, "2.5", " 3 ", "1_0", "abc", "", "٢", true, false, "nan", "inf", "1e400"]
        .map(speed => ({ op: "set_speed", args: [speed] })), { op: "set_speed", args: [null] }, { op: "set_speed", args: [[2]] }, { op: "settings" }],
    },
    {
      name: "settings saved before voice was per profile belong to the default profile only",
      seed: [["voice", { active: "legacy", providers: [{ id: "legacy", kind: "elevenlabs", secret: "ELEVENLABS_API_KEY", model: "m", voice: "v", voice_name: "V" }], speed: 2 }]],
      ops: [{ op: "settings" }, { op: "set_speed", args: [1.5] }, { op: "settings" }],
    },
    {
      name: "another profile starts empty and keeps its own settings",
      seed: [["profile", "work"], ["voice", { active: "legacy", providers: [], speed: 3 }], ["voice:default", { active: null, providers: [], speed: 2.5 }]],
      ops: [{ op: "settings" }, on(), { op: "set_speed", args: [2] }, { op: "settings" }],
    },
    { name: "an empty profile name means default", seed: [["profile", ""], ["voice:default", { speed: 1.5 }]], ops: [{ op: "settings" }] },
    { name: "a profile that isn't a string", seed: [["profile", 5]], ops: [on(), { op: "settings" }] },
    { name: "odd stored settings: zero speed, null providers", seed: [["voice:default", { active: null, providers: null, speed: 0 }]], ops: [{ op: "settings" }] },
    { name: "a stored speed that isn't a number", seed: [["voice:default", { speed: "fast" }]], ops: [{ op: "settings" }, on()] },
    { name: "stored settings that are a list", seed: [["voice:default", [1]]], ops: [{ op: "settings" }] },
    { name: "stored settings that are an empty list", seed: [["voice:default", []]], ops: [{ op: "settings" }] },
    { name: "stored providers that are a string", seed: [["voice:default", { providers: "ab", active: "a" }]], ops: [{ op: "settings" }, { op: "set_active", args: ["a"] }, { op: "speak", args: ["hi"] }] },
    {
      name: "speaking: off, no voice, nothing to read, no key",
      ops: [
        { op: "speak", args: [REPLY] },
        { op: "put_provider", args: [{ kind: "elevenlabs" }] },
        { op: "speak", args: [REPLY] },
        { op: "put_provider", args: [{ id: "000000000001", kind: "elevenlabs", voice: "fiona-id" }] },
        { op: "speak", args: ["```only code```"] },
        { op: "speak", args: [REPLY] },
      ],
    },
    {
      name: "a reply is spoken once in the saved voice and replayed from the clip",
      secrets: KEY,
      responses: [said("Hey Sam, CI went green.")],
      ops: [on(), { op: "speak", args: [REPLY] }, { op: "speak", args: [REPLY] }, { op: "clip_path", args: ["$last"] }],
    },
    {
      name: "a clip missing its timing file, or its audio, is made again",
      secrets: KEY,
      clips: { [`${clipOf("Hello there.")}.mp3`]: "stale audio", [`${clipOf("Second one.")}.json`]: "[[\"stale\", 0.0, 1.0]]" },
      responses: [said("Hello there."), said("Second one.")],
      ops: [on(), { op: "speak", args: ["Hello there."] }, { op: "speak", args: ["Second one."] }],
    },
    {
      name: "the longest reply read is cut, then sent in pieces with times carried across them",
      secrets: KEY,
      responses: [json(200, { audio_base64: "QQ==" }), said("bb", 0.5), said("cc", 0.25), said("dd", 1), said("ee", 2)],
      ops: [on(), { op: "speak", args: ["x".repeat(20001)] }],
    },
    {
      name: "provider refusals and odd answers",
      secrets: KEY,
      responses: [
        json(401, { detail: { message: "invalid key" } }),
        json(500, { detail: { message: "quota used up" } }),
        json(422, { detail: "plain detail" }),
        json(503, { detail: ["a", 1] }),
        json(500, { detail: { message: "" } }),
        { status: 502, type: "text/html", body: "<h1>bad gateway</h1>" },
        { status: 500, type: "application/json", body: "{not json" },
        { status: 500, type: "application/json", body: "   " },
        { status: 500, type: "application/json", body: "[1]" },
        { status: 200, type: "application/json", body: "{\"alignment\": null}" },
        { status: 200, type: "application/json", body: "{\"audio_base64\": \"QQ=\"}" },
        { status: 200, type: "application/json", body: "{\"audio_base64\": \"Q\"}" },
        { status: 200, type: "application/json", body: "{\"audio_base64\": \"QQ==QU\"}" },
        { status: 200, type: "application/json", body: "{\"audio_base64\": \"QQ==\", \"alignment\": {\"characters\": \"ab\", \"character_start_times_seconds\": [0, 1, 2], \"character_end_times_seconds\": [1]}}" },
        { status: 200, type: "text/plain", body: "{}" },
        { status: 200, type: "application/json", body: "\"just a string\"" },
        { status: 201, type: "application/json", body: "{}" },
        { status: 200, type: "application/json", body: "\xff\xfe" },
      ],
      ops: [on(), ...Array.from({ length: 18 }, (_, i) => ({ op: "speak", args: [`Reply number ${i}.`] }))],
    },
    {
      name: "model and voice options for a key",
      secrets: { ELEVENLABS_API_KEY: "sk-made-up", OTHER: "sk-other" },
      responses: [
        json(200, [{ model_id: "m1", name: "Model One", can_do_text_to_speech: true }, { model_id: "m2", can_do_text_to_speech: false }, { model_id: "m3", name: "", can_do_text_to_speech: 1 }, { model_id: "m4" }]),
        json(200, { voices: [{ voice_id: "v1", name: "Fiona" }, { voice_id: "v2" }, { voice_id: "v3", name: null }] }),
        json(401, {}),
        json(200, [{ name: "no id", can_do_text_to_speech: true }]),
        json(200, []),
        json(200, [1]),
      ],
      ops: [
        { op: "options", args: ["missing"] },
        on(),
        { op: "options", args: ["000000000001"] },
        { op: "options", args: ["000000000001"] },
        { op: "options", args: ["000000000001"] },
        { op: "options", args: ["000000000001"] },
        { op: "put_provider", args: [{ id: "000000000001", kind: "elevenlabs", secret: "NOT_STORED" }] },
        { op: "options", args: ["000000000001"] },
      ],
    },
    {
      name: "a stored provider of a kind this build doesn't know",
      seed: [["voice:default", { active: "p", providers: [{ id: "p", kind: "gone", secret: "S", model: "m", voice: "v", voice_name: "" }] }]],
      clips: {},
      ops: [{ op: "speak", args: ["hello"] }, { op: "options", args: ["p"] }],
    },
    {
      name: "clip ids: only 64 lowercase hex digits with a file behind them",
      clips: {
        [`${"a".repeat(64)}.mp3`]: "mp3",
        [`${"b".repeat(63)}.mp3`]: "mp3",
        [`${"c".repeat(65)}.mp3`]: "mp3",
        [`${"D".repeat(64)}.mp3`]: "mp3",
      },
      ops: [
        { op: "clip_path", args: ["a".repeat(64)] },
        { op: "clip_path", args: ["b".repeat(63)] },
        { op: "clip_path", args: ["c".repeat(65)] },
        { op: "clip_path", args: ["D".repeat(64)] },
        { op: "clip_path", args: ["e".repeat(64)] },
        { op: "clip_path", args: [`${"a".repeat(64)}\n`] },
        { op: "clip_path", args: ["../x"] },
      ],
    },
  ];
}
