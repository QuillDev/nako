/** Bun equivalent of fake_gh.py for replay without a Python interpreter. */
import { appendFileSync, readFileSync } from "node:fs";
import { jsonDumps } from "../py.ts";

type Reply = { stdout?: string; stdout_b64?: string; stderr?: string; code?: number };
const args = process.argv.slice(2);
appendFileSync(process.env.FAKE_GH_LOG!, `${jsonDumps(args, false)}\n`);
const rules = JSON.parse(readFileSync(process.env.FAKE_GH_RULES!, "utf8")) as { when: string[]; reply: Reply }[];
const joined = args.join(" ");
const reply = rules.find(rule => rule.when.every(part => joined.includes(part)))?.reply ?? { code: 1, stderr: "fake gh: no rule matched" };
if (reply.stdout_b64 !== undefined) process.stdout.write(Buffer.from(reply.stdout_b64, "base64"));
else if (reply.stdout !== undefined) process.stdout.write(reply.stdout);
if (reply.stderr !== undefined) process.stderr.write(reply.stderr);
process.exitCode = reply.code ?? 0;
