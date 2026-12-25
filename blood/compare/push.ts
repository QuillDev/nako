/**
 * Checks alerts to subscribed browsers with two Blood servers on one made-up home: bun compare/push.ts <server binary>.
 * The push service, the model, the subscriptions and the key are all made up, and nothing leaves this machine.
 */
import "./offline.ts";
import { Database } from "bun:sqlite";
import { createDecipheriv, createECDH, createHash, createPublicKey, generateKeyPairSync, hkdfSync, randomBytes, verify } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
const top = mkdtempSync(join(tmpdir(), "nako-push-")), home = top + "/home"; mkdirSync(home); mkdirSync(top + "/w");
let bad = 0; const check = (what: string, ok: boolean, got: unknown = "") => { if (!ok) bad++; console.log(ok ? "ok   " : "WRONG", what, ok ? "" : JSON.stringify(got)?.slice(0, 1200)); };
const sh = (...a: string[]) => { const r = Bun.spawnSync(a, { cwd: top }); if (r.exitCode) throw new Error(r.stderr.toString()); };
sh("openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "ca.key", "-out", "ca.crt", "-days", "2", "-subj", "/CN=made up");
writeFileSync(top + "/ext", "subjectAltName=DNS:localhost");
sh("openssl", "req", "-newkey", "rsa:2048", "-nodes", "-keyout", "s.key", "-out", "s.csr", "-subj", "/CN=x");
sh("openssl", "x509", "-req", "-in", "s.csr", "-CA", "ca.crt", "-CAkey", "ca.key", "-CAcreateserial", "-out", "s.crt", "-days", "2", "-extfile", "ext");
const vapid = generateKeyPairSync("ec", { namedCurve: "P-256" }); writeFileSync(top + "/vapid.pem", vapid.privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
const browser = createECDH("prime256v1"); browser.generateKeys(); const auth = randomBytes(16), keys = { p256dh: browser.getPublicKey().toString("base64url"), auth: auth.toString("base64url") };
const hk = (salt: Buffer, ikm: Buffer, info: Buffer | string, n: number) => Buffer.from(hkdfSync("sha256", ikm, salt, info, n));
type Got = { path: string; title?: string; body?: string; session?: string; login: string; headers: Record<string, string> }; const got: Got[] = [];
const push = Bun.serve({ port: 0, hostname: "127.0.0.1", idleTimeout: 60, tls: { key: readFileSync(top + "/s.key"), cert: readFileSync(top + "/s.crt") }, async fetch(req) {
  const path = new URL(req.url).pathname, b = Buffer.from(await req.arrayBuffer()), salt = b.subarray(0, 16), from = b.subarray(21, 86), sealed = b.subarray(86);
  const ikm = hk(auth, browser.computeSecret(from), Buffer.concat([Buffer.from("WebPush: info\0"), browser.getPublicKey(), from]), 32);
  const d = createDecipheriv("aes-128-gcm", hk(salt, ikm, "Content-Encoding: aes128gcm\0", 16), hk(salt, ikm, "Content-Encoding: nonce\0", 12)); d.setAuthTag(sealed.subarray(-16));
  const plain = Buffer.concat([d.update(sealed.subarray(0, -16)), d.final()]);
  got.push({ path, ...JSON.parse(plain.subarray(0, -1).toString()), login: req.headers.get("authorization")!, headers: Object.fromEntries(req.headers) });
  if (path === "/slow") await Bun.sleep(40_000);
  return new Response(null, { status: path === "/gone" ? 410 : path === "/err" ? 500 : 201 });
} });
const model = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(req) {
  const b = await req.json() as any, last = JSON.stringify(b.messages?.at(-1) ?? ""), naming = JSON.stringify(b).includes("You name chats for a sidebar");
  if (!naming && last.includes("FAIL NOW")) return new Response('{"error":{"message":"made-up refusal"}}', { status: 400, headers: { "content-type": "application/json" } });
  if (!naming && last.includes("NEED A KEY")) return new Response(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "k", type: "function", function: { name: "secret_request", arguments: JSON.stringify({ name: "MADE_UP_KEY", note: "for a test" }) } }] } }] })}\n\ndata: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
  return new Response('data: {"choices":[{"delta":{"content":"The boxes are here."}}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', { headers: { "content-type": "text/event-stream" } }); } });
const freePort = () => new Promise<number>(r => { const s = createServer().listen(0, "127.0.0.1", () => { const p = (s.address() as { port: number }).port; s.close(() => r(p)); }); });
const base = `https://localhost:${push.port}`;
async function start(name: string, more: Record<string, string>) {
  const port = await freePort(), log = `${top}/${name}.log`;
  const p = Bun.spawn([process.argv[2]!], { cwd: top + "/w", stdout: "ignore", stderr: Bun.file(log), env: { HOME: top, TMPDIR: top, PATH: "/usr/bin:/bin", NAKO_BLOOD_PORT: String(port), NAKO_BLOOD_DB: home + "/nako.db", NAKO_BLOOD_PORTAL_DB: top + "/portal.db", NAKO_BLOOD_TOKEN: "made-up", NAKO_SHARED_HOME: "1", NAKO_BLOOD_PROVIDER_PROXY: `http://127.0.0.1:${model.port}`, NAKO_BLOOD_CONTACT: "mailto:made-up@example.test", NAKO_BLOOD_TEST_CA: top + "/ca.crt", ...more } });
  const call = async (path: string, body?: unknown, member = false) => {
    const form = typeof body === "string" ? new FormData() : null; form?.set("text", body as string);
    const r = await fetch(`http://127.0.0.1:${port}/api${path}`, { method: body === undefined ? "GET" : "POST", body: form ?? (body === undefined ? undefined : JSON.stringify(body)), headers: { origin: `http://127.0.0.1:${port}`, ...(form ? {} : { "content-type": "application/json" }), ...(member ? { cookie: "portal=login-ann" } : { authorization: "Bearer made-up" }) } });
    const t = await r.text(); let v: any = t; try { v = JSON.parse(t); } catch {} return { status: r.status, v };
  };
  for (let i = 0; i < 200; i++) { try { await call("/health"); break; } catch { await Bun.sleep(50); } }
  return { p, call, log: () => readFileSync(log, "utf8") };
}
const sql = (path: string, q: string, ...a: any[]) => { const d = new Database(path); d.run("pragma busy_timeout=10000"); const r = d.query(q).all(...a); d.close(); return r as any[]; };
const P = top + "/portal.db", N = home + "/nako.db";
const until = async (f: () => boolean, ms = 10_000) => { const end = Date.now() + ms; while (!f() && Date.now() < end) await Bun.sleep(30); return f(); };
const settled = async (n: number) => { await until(() => got.length >= n); await Bun.sleep(1200); };
writeFileSync(home + "/.env", "OPENROUTER_API_KEY=made-up\n");
{ const d = new Database(N, { create: true }); d.run("create table kv(key text primary key, value text not null)"); d.query("insert into kv values('config:default', ?)").run(JSON.stringify({ model: { provider: "openrouter", default: "made/up" } })); d.close(); }
const procs: Awaited<ReturnType<typeof start>>[] = [];
try {
  const a = await start("a", { NAKO_BLOOD_HTTPS: "1", NAKO_BLOOD_BACKGROUND: "1" }); procs.push(a);
  const b = await start("b", { NAKO_BLOOD_HTTPS: "1" }); procs.push(b);
  const cred = Buffer.from([1, 1, 1]);
  sql(P, "insert into members(profile, name, role, status) values('ann','Ann','user','active')"); sql(P, "insert into member_credentials(id, cose_key, sign_count, label, created_at, profile) values(?, x'00', 0, 'x', 1, 'ann')", cred);
  sql(P, "insert into logins values(?, ?, 1, ?)", createHash("sha256").update("login-ann").digest("hex"), cred, Date.now() / 1000 + 9999); sql(N, "insert into kv values('portal:role:ann','user')");
  const subs = () => sql(P, "select endpoint from push_subscriptions order by endpoint").map(r => r.endpoint.replace(base, ""));
  const refused = await a.call("/push/subscribe", { endpoint: base + "/member", keys }, true); check("a member can't subscribe", refused.status === 403 && !subs().length, refused);
  for (const path of ["/ok", "/two", "/gone", "/err"]) await a.call("/push/subscribe", { endpoint: base + path, keys });
  const one = (await a.call("/sessions", "Count the boxes")).v.session; await settled(4);
  check("a finished turn alerts each browser once, with its title and reply", got.length === 4 && ["/ok", "/two", "/gone", "/err"].every(p => got.filter(g => g.path === p).length === 1) && got.every(g => g.session === one && g.body === "The boxes are here." && !!g.title), got);
  const g = got[0]!, [, head, claims, sig, k] = g.login.match(/^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/)!, c = JSON.parse(Buffer.from(claims!, "base64url").toString());
  check("it is signed with the home's key for that push service, for 12 hours", verify("sha256", Buffer.from(`${head}.${claims}`), { key: vapid.publicKey, dsaEncoding: "ieee-p1363" }, Buffer.from(sig!, "base64url")) && c.aud === base && c.sub === "mailto:made-up@example.test" && Math.abs(c.exp - Date.now() / 1000 - 43200) < 60 && Buffer.from(k!, "base64url").subarray(1, 33).toString("base64url") === createPublicKey(vapid.privateKey).export({ format: "jwk" }).x, [c, k]);
  check("with the headers the TypeScript sends", g.headers["content-encoding"] === "aes128gcm" && g.headers["content-type"] === "application/octet-stream" && g.headers.ttl === "86400" && g.headers.urgency === "high", g.headers);
  check("only the ended subscription is removed", JSON.stringify(subs()) === JSON.stringify(["/err", "/ok", "/two"]), subs());
  got.length = 0; sql(P, "delete from push_subscriptions where endpoint <> ?", base + "/ok");
  const two = (await b.call("/sessions", "Count again")).v.session; await settled(1); check("a turn on the other server alerts once", got.length === 1 && got[0]!.session === two, got);
  got.length = 0; const wants = (await a.call("/sessions", "NEED A KEY")).v.session; await settled(1);
  check("a question alerts once, while the turn waits", got.length === 1 && got[0]!.session === wants && got[0]!.body === "needs MADE_UP_KEY", got); await a.call(`/sessions/${wants}/stop`, {});
  await Bun.sleep(1200); got.length = 0; const broken = (await a.call("/sessions", "FAIL NOW")).v.session; await settled(1);
  check("a failed turn alerts once and says so", got.length === 1 && got[0]!.session === broken && got[0]!.body === "hit an error", got);
  got.length = 0; const m = await a.call("/sessions", "A member's boxes", true); await until(() => sql(N, "select 1 from messages where role='assistant' and session_id=?", m.v.session).length > 0); await Bun.sleep(1200);
  check("a member's chat alerts nobody", !!m.v.session && got.length === 0 && sql(N, "select 1 from messages where role='assistant' and session_id=?", m.v.session).length === 1, [m, got]);
  sql(N, "update sessions set snoozed_until = ? where id = ?", Date.now() / 1000 - 1, one); await settled(1); check("an ended snooze alerts once with both servers up", got.length === 1 && got[0]!.body === "Snooze ended" && got[0]!.session === one, got);
  got.length = 0; await a.call("/push/subscribe", { endpoint: base + "/slow", keys }); await a.call("/sessions", "Slow one"); await until(() => got.length === 2);
  const t0 = Date.now(); await a.call("/sessions"); check("a silent push service doesn't hold up the server", Date.now() - t0 < 1000, Date.now() - t0);
  const dropped = await until(() => a.log().includes("couldn't be sent to a browser"), 20_000); check("and is given up on after about 15 seconds", dropped && Date.now() - t0 > 12_000 && Date.now() - t0 < 18_000, [Date.now() - t0, a.log()]);
  check("its subscription is kept", subs().includes("/slow"), subs());
  got.length = 0; const off = await start("off", {}); procs.push(off); await off.call("/sessions", "Off"); await Bun.sleep(2500);
  check("with https off nothing is sent, and the log says so at start", got.length === 0 && off.log().includes("alerts: browsers get none"), [got, off.log()]);
  const logs = procs.map(p => p.log()).join("\n"); check("no log holds a subscription's address or keys", !logs.includes("localhost:" + push.port) && !logs.includes(keys.p256dh) && !logs.includes(keys.auth), logs);
  got.length = 0; const ro = await start("ro", { NAKO_BLOOD_HTTPS: "1", NAKO_BLOOD_READ_ONLY: "1", NAKO_SHARED_HOME: "" }); procs.push(ro);
  check("a read-only server starts and changes no subscription", ro.p.exitCode === null && subs().length === 2, [ro.log(), subs()]);
} finally { for (const p of procs) { p.p.kill(); await p.p.exited; } push.stop(true); model.stop(true); if (!bad) rmSync(top, { recursive: true, force: true }); }
console.log(bad, "wrong"); process.exit(bad ? 1 : 0);
