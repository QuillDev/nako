// Shared parity cases: driver.py runs each through the Python module, run.ts through the port.
// A file spec is text, {hex} bytes, {dir: true} a folder, or null to remove it.
export type FileSpec = string | { hex: string } | { dir: true } | null;
export type Step = { op: string; now?: number; [key: string]: unknown };
export type Case = { name: string; module: string; steps: Step[] };

const KB_PER_GIB = 1024 * 1024;
const meminfo = (totalGib: number, availableGib: number) =>
  `MemTotal:       ${totalGib * KB_PER_GIB} kB\nMemFree:         ${KB_PER_GIB} kB\nMemAvailable:   ${availableGib * KB_PER_GIB} kB\n`;
/** /proc/stat with the busy jiffies split between user and system, as the pytest FakeProc writes it. */
const stat = (busy: number, idle: number) => `cpu  ${Math.floor(busy / 2)} 0 ${busy - Math.floor(busy / 2)} ${idle} 0 0 0 0 0 0\ncpu0 1 2 3 4\n`;
const files = (f: Record<string, FileSpec>, now?: number): Step => ({ op: "files", files: f, ...(now === undefined ? {} : { now }) });
const proc = (mem: FileSpec, st: FileSpec) => files({ "proc/meminfo": mem, "proc/stat": st });
const load = (name: string, steps: Step[]): Case => ({ name, module: "machine_load", steps });
const read = (now?: number): Step => ({ op: "read", ...(now === undefined ? {} : { now }) });
const samples: Step = { op: "samples" };
const fresh = (now = 1000): Step => ({ op: "new", now });
const memOnly = (text: string) => [proc(text, stat(0, 0)), fresh(), read(1001)];
const statOnly = (text: string) => [proc(meminfo(8, 4), text), fresh(), read(1001), samples];

export const LOAD_CASES: Case[] = [
  // The pytest cases.
  load("memory in use leaves out what the kernel can reclaim", [proc(meminfo(125, 26), stat(0, 0)), fresh(), read()]),
  load("cpu is the busy share over the last minute (default window)", [
    proc(meminfo(128, 32), stat(0, 0)), fresh(1000),
    proc(meminfo(128, 32), stat(900, 100)), read(1030), samples,
    proc(meminfo(128, 32), stat(1150, 850)), read(1090), samples,
    read(1095), samples,
  ]),
  load("the first reading already has a cpu share", [proc(meminfo(128, 32), stat(0, 0)), fresh(1000), proc(meminfo(128, 32), stat(60, 40)), read(1002)]),
  load("no proc means nothing to read", [fresh(), { op: "available" }, samples, read()]),
  load("memory at 75 percent", [proc(meminfo(128, 32), stat(0, 0)), fresh(), read()]),

  // Availability: both files must be regular files.
  load("meminfo missing", [proc(null, stat(0, 0)), fresh(), samples, read()]),
  load("stat missing", [proc(meminfo(8, 4), null), fresh(), samples, read()]),
  load("meminfo is a folder", [files({ "proc/meminfo": { dir: true }, "proc/stat": stat(0, 0) }), fresh(), read()]),
  load("files appear after start, then go away", [
    fresh(), samples, proc(meminfo(8, 4), stat(3, 1)), { op: "available" }, read(1001), samples,
    files({ "proc/meminfo": null }), { op: "available" }, read(1002), samples,
  ]),
  load("stat turns into a folder", [proc(meminfo(8, 4), stat(1, 1)), fresh(), files({ "proc/stat": { dir: true } }), read(1001), samples]),
  load("a proc path given with a trailing slash and dot parts", [proc(meminfo(8, 2), stat(1, 3)), { op: "new", now: 5, proc: "./proc/./" }, read(6), files({ "proc/stat": null }), read(7)]),

  // Malformed meminfo.
  load("meminfo without MemTotal", memOnly("MemFree: 100 kB\nMemAvailable: 50 kB\n")),
  load("meminfo with a word for a number", memOnly("MemTotal: lots kB\n")),
  load("meminfo with only MemFree to go on", memOnly("MemTotal: 1000 kB\nMemFree: 250 kB\n")),
  load("meminfo with neither available nor free", memOnly("MemTotal: 1000 kB\n")),
  load("meminfo with a zero total", memOnly("MemTotal: 0 kB\nMemAvailable: 0 kB\n")),
  load("meminfo prefers MemAvailable over MemFree in any order", memOnly("MemAvailable: 100 kB\nMemTotal: 400 kB\nMemFree: 300 kB\n")),
  load("meminfo with lines lacking colons, values or a unit", memOnly("garbage line\n\nMemTotal:\nMemTotal: 200\nOdd: 1 2 3\n:\nMemAvailable:    \t 150 kB extra\n")),
  load("meminfo with a key repeated (the last wins)", memOnly("MemTotal: 100 kB\nMemTotal: 300 kB\nMemAvailable: 30 kB\nMemAvailable: 60 kB\n")),
  load("meminfo with unicode digits, signs and spaces", memOnly("MemTotal:\u3000\u0664\u0660\u0660 kB\nMemAvailable:\u2003+1_00\u00a0kB\n")),
  load("meminfo with a bad underscore", memOnly("MemTotal: 1__0 kB\n")),
  load("meminfo with carriage returns and form feeds", memOnly("MemTotal: 900 kB\rMemAvailable: 100 kB\r\nX\fMemFree: 3 kB\x1c\n")),
  load("meminfo that isn't UTF-8", [proc({ hex: "4d656d546f74616c3a2031ff206b420a" }, stat(0, 0)), fresh(), read(1001)]),
  load("meminfo with a negative available", memOnly("MemTotal: 100 kB\nMemAvailable: -100 kB\n")),
  load("memory percent halves round to even (2.5 down, 3.5 up, 0.5 down)", [
    proc("MemTotal: 200 kB\nMemAvailable: 195 kB\n", stat(0, 0)), fresh(), read(1001),
    proc("MemTotal: 200 kB\nMemAvailable: 193 kB\n", stat(0, 0)), read(1002),
    proc("MemTotal: 200 kB\nMemAvailable: 199 kB\n", stat(0, 0)), read(1003),
    proc("MemTotal: 3 kB\nMemAvailable: 1 kB\n", stat(0, 0)), read(1004),
  ]),
  load("memory past float precision", memOnly(`MemTotal: ${"9".repeat(40)} kB\nMemAvailable: ${"3".repeat(39)} kB\n`)),
  load("memory beyond the float range", memOnly(`MemTotal: 1 kB\nMemAvailable: -${"9".repeat(400)} kB\n`)),
  load("a number over 4300 digits", memOnly(`MemTotal: ${"1".repeat(4301)} kB\n`)),
  load("a 4300-digit number is still read", memOnly(`MemTotal: ${"1".repeat(4300)} kB\nMemAvailable: ${"1".repeat(4300)} kB\n`)),
  load("a negative total still divides", memOnly("MemTotal: -4 kB\nMemAvailable: 1 kB\n")),
  load("a result of exactly 4300 digits prints, 4301 does not", [
    proc(`MemTotal: ${"1".repeat(4297)} kB\nMemAvailable: 0 kB\n`, stat(0, 0)), fresh(), read(1001),
    proc(`MemTotal: ${"1".repeat(4298)} kB\nMemAvailable: 0 kB\n`, stat(0, 0)), read(1002),
  ]),
  load("a long bad literal is cut in the message", memOnly(`MemTotal: ${"x".repeat(300)} kB\n`)),

  // Malformed /proc/stat.
  load("stat without a cpu line", statOnly("cpu0 1 2 3 4\nintr 5\n")),
  load("stat with a tab after cpu", statOnly("cpu\t1 2 3 4\n")),
  load("stat with too few cpu values", [proc(meminfo(8, 4), "cpu  1 2 3\n"), fresh(), samples]),
  load("stat with exactly four values (no iowait)", [proc(meminfo(8, 4), "cpu 0 0 0 0\n"), fresh(), proc(meminfo(8, 4), "cpu 10 20 30 40\n"), read(1001), samples]),
  load("stat with five values counts iowait as idle", [proc(meminfo(8, 4), "cpu 0 0 0 0 0\n"), fresh(), proc(meminfo(8, 4), "cpu 10 0 0 40 50\n"), read(1001), samples]),
  load("stat with guest columns left out of the total", [
    proc(meminfo(8, 4), "cpu 0 0 0 0 0 0 0 0 0 0\n"), fresh(),
    proc(meminfo(8, 4), "cpu 1 2 3 4 5 6 7 8 900 1000\n"), read(1001), samples,
  ]),
  load("stat with a word among the numbers", statOnly("cpu 1 2 x 4\n")),
  load("stat where cpu0 comes first", [proc(meminfo(8, 4), "cpu0 9 9 9 9\ncpu  1 1 1 1\n"), fresh(), samples]),
  load("stat that isn't UTF-8", [proc(meminfo(8, 4), { hex: "6370752020c3" }), fresh(), samples]),

  // CPU share and the window.
  load("no jiffies spent means no cpu share", [proc(meminfo(8, 4), stat(5, 5)), fresh(), read(1001)]),
  load("counters that went backwards mean no cpu share", [proc(meminfo(8, 4), stat(50, 50)), fresh(), proc(meminfo(8, 4), "cpu 1 0 1 1 0 0 0 0\n"), read(1001)]),
  load("cpu percent halves round to even", [
    proc(meminfo(8, 4), stat(0, 0)), fresh(),
    proc(meminfo(8, 4), stat(5, 195)), read(1001),
    proc(meminfo(8, 4), stat(7, 393)), read(1002),
  ]),
  load("the window keeps exactly one sample at or before its start", [
    proc(meminfo(8, 4), stat(0, 0)), fresh(0),
    proc(meminfo(8, 4), stat(10, 10)), read(30), samples,
    proc(meminfo(8, 4), stat(20, 40)), read(60), samples,
    proc(meminfo(8, 4), stat(30, 50)), read(61), samples,
    proc(meminfo(8, 4), stat(60, 60)), read(90), samples,
    proc(meminfo(8, 4), stat(60, 100)), read(150), samples,
    read(150.5), samples, read(1000), samples,
  ]),
  load("a custom window", [
    proc(meminfo(8, 4), stat(0, 0)), { op: "new", now: 0, window: 10 },
    proc(meminfo(8, 4), stat(10, 0)), read(5), samples,
    proc(meminfo(8, 4), stat(10, 10)), read(15), samples,
    proc(meminfo(8, 4), stat(20, 10)), read(25), samples,
  ]),
  load("a zero window keeps the oldest two samples", [
    proc(meminfo(8, 4), stat(0, 0)), { op: "new", now: 0, window: 0 },
    proc(meminfo(8, 4), stat(10, 10)), read(1), samples,
    proc(meminfo(8, 4), stat(30, 10)), read(2), samples,
    read(2), samples,
  ]),
  load("a reading whose memory fails still keeps its cpu sample", [
    proc(meminfo(8, 4), stat(0, 0)), fresh(),
    proc("MemFree: 1 kB\n", stat(1, 1)), read(1001), samples,
    proc(meminfo(8, 4), stat(2, 2)), read(1002), samples,
  ]),
  load("huge jiffy counters", [
    proc(meminfo(8, 4), `cpu ${"1".repeat(30)} 0 0 0\n`), fresh(),
    proc(meminfo(8, 4), `cpu ${"1".repeat(30)}7 0 0 ${"3".repeat(31)}\n`), read(1001), samples,
  ]),
];

export const CASES: Case[] = [...LOAD_CASES];
