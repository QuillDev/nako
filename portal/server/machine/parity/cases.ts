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


// Environments. $BASE is the case's folder, $PY the Python running the driver (the fake commands
// are small Python scripts both sides run the same way).
const env = (name: string, steps: Step[]): Case => ({ name, module: "environments", steps });
const printer = (output: string, { exit = 0, stderr = "" } = {}) =>
  `import sys\nopen(${JSON.stringify("$BASE/runs")}, 'a').write('x')\nsys.stdout.write(${JSON.stringify(output)})\nsys.stderr.write(${JSON.stringify(stderr)})\nsys.exit(${exit})\n`;
const cmd = (script = "envs.py") => ["$PY", "-I", `$BASE/${script}`];
const script = (name: string, body: string) => files({ [name]: body });
const lists = (output: string, opts?: { exit?: number; stderr?: string }) => script("envs.py", printer(output, opts));
const listed = (envs: unknown[], extra: Record<string, unknown> = {}) => JSON.stringify({ environments: envs, ...extra });
const newEnv = (extra: Record<string, unknown> = {}): Step => ({ op: "new", command: cmd(), ...extra });
const readEnv = (now?: number): Step => ({ op: "read", ...(now === undefined ? {} : { now }) });
const parse = (raw: string): Step => ({ op: "parse", raw });
const runs: Step = { op: "text", path: "$BASE/runs" };
const stopper = "import sys\nopen(" + JSON.stringify("$BASE/stopped") + ", 'a').write(sys.argv[-1] + '\\n')\n";
const STOP = { stop_command: [...cmd("stop.py"), "--keep-data"] };
const many = (n: number, f: (i: number) => unknown) => Array.from({ length: n }, (_, i) => f(i));

export const ENV_CASES: Case[] = [
  // The pytest cases.
  env("the page lists what the command prints", [
    lists(JSON.stringify({
      title: "Stacks",
      environments: [
        { name: "feature-x", status: "running", session: "20261104_101500_ab12cd", links: [
          { label: "app", url: "https://feature-x.example.test/" },
          { label: "local file", url: "file:///etc/passwd" },
          { label: "script", url: "javascript:alert(1)" },
        ] },
        { name: "half-up", status: "partial", detail: "3 of 7 running", session: "../../etc" },
        { name: "odd", status: "exploded" },
        { status: "running" },
      ],
      links: [{ label: "sign in", url: "https://gate.example.test/key" }],
    })), newEnv(), readEnv(),
  ]),
  env("the title defaults when the command gives none", [lists(listed([])), newEnv(), readEnv()]),
  env("a failing command says why (its last stderr line)", [lists("", { exit: 3, stderr: "warming up\nstate dir missing\n" }), newEnv(), readEnv()]),
  env("output that isn't the expected JSON is an error", [lists("stack-a running\n"), newEnv(), readEnv()]),
  env("a missing program is an error, not a crash", [{ op: "new", command: ["$BASE/nope"] }, readEnv()]),
  env("reads close together run the command once", [lists(listed([])), newEnv({ ttl: 60 }), readEnv(), readEnv(), readEnv(), runs]),
  env("a slow command times out", [script("slow.py", "import time\ntime.sleep(5)\n"), { op: "new", command: cmd("slow.py"), timeout: 0.3 }, readEnv()]),
  env("memory shows only for a non-negative int", [lists(listed([
    { name: "big", status: "running", memory: 6_500_000_000 },
    { name: "odd", status: "running", memory: "lots" },
    { name: "negative", status: "running", memory: -1 },
    { name: "zero", status: "running", memory: 0 },
    { name: "bool", status: "running", memory: true },
    { name: "float", status: "running", memory: 1.5 },
    { name: "huge", status: "running", memory: 10n ** 30n },
  ].map(e => JSON.parse(JSON.stringify(e, (_k, v) => (typeof v === "bigint" ? Number(v) : v)))))), newEnv(), readEnv()]),
  env("stop runs the owner's command with the name last", [
    lists(listed([{ name: "old-feature", status: "running" }, { name: "done", status: "stopped" }])), script("stop.py", stopper),
    newEnv(STOP), { op: "stop", name: "old-feature" }, { op: "text", path: "$BASE/stopped" }, { op: "state" },
  ]),
  env("stop only runs for environments the list shows running or partial", [
    lists(listed([{ name: "done", status: "stopped" }, { name: "half", status: "partial" }])), script("stop.py", stopper),
    newEnv(STOP), { op: "stop", name: "done" }, { op: "stop", name: "made-up" }, { op: "text", path: "$BASE/stopped" },
    { op: "stop", name: "half" }, { op: "text", path: "$BASE/stopped" },
  ]),
  env("without a stop command nothing can be stopped", [lists(listed([{ name: "a", status: "running" }])), newEnv(), { op: "stop", name: "a" }]),
  env("a failing stop says why", [
    lists(listed([{ name: "a", status: "running" }])), script("fail.py", "import sys\nsys.stderr.write('unit is busy\\n')\nsys.exit(1)\n"),
    newEnv({ stop_command: cmd("fail.py") }), { op: "stop", name: "a" }, { op: "state" },
  ]),
  env("a stop after the cache expired re-reads the list first", [
    lists(listed([{ name: "a", status: "running" }])), script("stop.py", stopper), newEnv({ ...STOP, ttl: 5 }),
    readEnv(0), lists(listed([{ name: "a", status: "stopped" }])), { op: "stop", name: "a", now: 4.9 }, { op: "text", path: "$BASE/stopped" },
    readEnv(4.9), runs,
  ]),
  env("the cache lasts exactly ttl seconds", [
    lists(listed([{ name: "a", status: "running" }])), newEnv({ ttl: 5 }),
    readEnv(10), readEnv(14.999), runs, readEnv(15), runs,
  ]),
  env("a stop drops an in-flight read started before it finished", [
    files({ "state.json": listed([{ name: "a", status: "running" }]) }),
    script("list.py", [
      "import pathlib, sys, time",
      "base = pathlib.Path(" + JSON.stringify("$BASE") + ")",
      "state = (base / 'state.json').read_text()",
      "if (base / 'stop-started').exists() and not (base / 'release-poll').exists():",
      "    (base / 'poll-started').write_text('1')",
      "    while not (base / 'release-poll').exists(): time.sleep(0.02)",
      "sys.stdout.write(state)",
    ].join("\n") + "\n"),
    script("stop.py", [
      "import json, pathlib, time",
      "base = pathlib.Path(" + JSON.stringify("$BASE") + ")",
      "(base / 'stop-started').write_text('1')",
      "while not (base / 'release-stop').exists(): time.sleep(0.02)",
      "(base / 'state.json').write_text(json.dumps({'environments': [{'name': 'a', 'status': 'stopped'}]}))",
    ].join("\n") + "\n"),
    { op: "new", command: cmd("list.py"), stop_command: cmd("stop.py"), ttl: 5, now: 0 },
    readEnv(),
    { op: "start", id: "stop", call: { op: "stop", name: "a" } }, { op: "wait_file", path: "$BASE/stop-started" },
    { op: "start", id: "poll", call: { op: "read" }, now: 10 }, { op: "wait_file", path: "$BASE/poll-started" },
    files({ "release-stop": "1" }), { op: "await", id: "stop" }, { op: "state" },
    files({ "release-poll": "1" }), { op: "await", id: "poll" }, { op: "state" },
    readEnv(),
  ]),
  env("two reads at once share one run", [
    script("envs.py", "import sys, time\nopen(" + JSON.stringify("$BASE/runs") + ", 'a').write('x')\ntime.sleep(0.2)\nsys.stdout.write('{\"environments\": []}')\n"),
    newEnv(), { op: "start", id: "a", call: { op: "read" } }, { op: "start", id: "b", call: { op: "read" } },
    { op: "await", id: "a" }, { op: "await", id: "b" }, runs, { op: "state" },
  ]),
  env("a failed read is not cached", [lists("nope"), newEnv(), readEnv(), lists(listed([])), readEnv(), runs]),

  // Commands as text: shlex rules, ~ expansion, empty commands.
  env("a command string is split like a shell", [{ op: "new", command: `"$PY" -I '$BASE/envs.py' a\\ b "c d" 'e"f' "g\\"h" i\\\\j "\\k" ''`, stop_command: "stop --now x" }]),
  env("~ expands to HOME", [{ op: "new", command: "~/bin/envs --json", stop_command: ["~", "~nosuchuser-xyz/x", 3] }]),
  env("the defaults: 5s cache, 20s run, 60s stop", [{ op: "new", command: "x", stop_command: "y" }]),
  env("a session of exactly 120 and 1 characters", [parse(listed([{ name: "a", session: "s".repeat(120) }, { name: "b", session: "s" }, { name: "c", session: "s".repeat(121) }]))]),
  env("a name of exactly 120, a detail of 200, a label of 60, a title of 40", [parse(listed([{ name: "n".repeat(121), detail: "d".repeat(201), links: [{ label: "l".repeat(61), url: "https://x.example.test" }] }], { title: "t".repeat(41) }))]),
  env("an unclosed quote", [{ op: "new", command: "envs 'oops" }]),
  env("a trailing backslash", [{ op: "new", command: "envs \\" }]),
  env("an empty command", [{ op: "new", command: "" }]),
  env("a blank command", [{ op: "new", command: " \t\n" }]),
  env("an empty list", [{ op: "new", command: [] }]),
  env("an empty stop command means none", [{ op: "new", command: "x", stop_command: "" }, { op: "new", command: "x", stop_command: [] }]),
  env("a blank stop command is refused", [{ op: "new", command: "x", stop_command: "  " }]),
  env("an empty program name", [{ op: "new", command: [""] }, readEnv()]),
  env("a program that isn't executable", [files({ "plain.txt": "x" }), { op: "new", command: ["$BASE/plain.txt"] }, readEnv()]),
  env("a program that is a folder", [files({ folder: { dir: true } }), { op: "new", command: ["$BASE/folder"] }, readEnv()]),
  env("a bare name not on PATH", [{ op: "new", command: ["nako-no-such-command-xyz"] }, readEnv()]),
  env("a script with no interpreter line", [files({ "noshebang.sh": "echo hi\n" }), { op: "exec", argv: ["/bin/chmod", "+x", "$BASE/noshebang.sh"], timeout: 10 },
    { op: "new", command: ["$BASE/noshebang.sh"] }, readEnv()]),
  env("a null byte in an argument", [{ op: "exec", argv: ["/bin/echo", "a\u0000b"], timeout: 5 }]),

  // Exit codes, stderr and output decoding.
  env("a failure with empty stderr names the exit code", [lists("", { exit: 7 }), newEnv(), readEnv()]),
  env("a failure with blank stderr names the exit code", [lists("", { exit: 1, stderr: "  \n \n" }), newEnv(), readEnv()]),
  env("a killed command shows the negative signal", [script("kill.py", "import os, signal\nos.kill(os.getpid(), signal.SIGTERM)\n"), { op: "new", command: cmd("kill.py") }, readEnv()]),
  env("a long stderr line is cut at 200 characters", [lists("", { exit: 1, stderr: "é".repeat(150) + "x".repeat(100) + "\n" }), newEnv(), readEnv()]),
  env("stderr that isn't UTF-8 is replaced", [script("bad.py", "import sys\nsys.stderr.buffer.write(b'bad \\xff\\xfe byte\\r\\nlast \\xc3 line\\r')\nsys.exit(2)\n"), { op: "new", command: cmd("bad.py") }, readEnv()]),
  env("stdout that isn't UTF-8 is replaced before parsing", [script("bad.py", "import sys\nsys.stdout.buffer.write(b'{\"environments\": [{\"name\": \"a\\xff\", \"status\": \"running\"}]}')\n"), { op: "new", command: cmd("bad.py") }, readEnv()]),
  env("stdout with carriage returns is kept as is", [lists('{"environments":\r\n[{"name": "a\\r\\nb", "detail": "x\ry"}]}'), newEnv(), readEnv()]),
  env("a failure shows the program's base name", [script("fail.py", "import sys\nsys.exit(4)\n"), { op: "new", command: cmd("fail.py") }, readEnv()]),
  env("the timeout text uses :g", [
    script("slow.py", "import time\ntime.sleep(5)\n"),
    { op: "exec", argv: cmd("slow.py"), timeout: 0.25 }, { op: "exec", argv: cmd("slow.py"), timeout: 0.0001 },
    { op: "exec", argv: cmd("slow.py"), timeout: 0 }, { op: "exec", argv: cmd("slow.py"), timeout: -1 },
    // A timeout at or below zero fires at once on both sides, so these reach the :g edges.
    ...[-1234567.0, -123456.7, -999999.4, -999999.6, -0.00001, -0.0001234567, -1e16, -2.5].map(timeout => ({ op: "exec", argv: cmd("slow.py"), timeout })),
  ]),
  env("exec returns stdout as text", [{ op: "exec", argv: ["$PY", "-I", "-c", "print('hi é')"], timeout: 10 }]),

  // parse: refusals with Python's json error text.
  ...["", " ", "x", "{", '{"a"', '{"a":', '{"a":1,}', "[1,]", "[1 2]", '"ab', '"\\q"', '"\\u12"', "1 2", "\ufeff{}", "01", "[-]",
    "1".repeat(4301), "-Infinity", "NaN", "null", "[]", '"environments"', "3", '{"environments": {}}', '{"environments": null}',
    '{"Environments": []}', "[[" + "]]", '{"environments": [], "environments": "x"}', '{"environments": "x", "environments": []}']
    .map((raw, i) => env(`parse refusal ${i}: ${JSON.stringify(raw).slice(0, 40)}`, [parse(raw)])),

  // parse: the shapes kept.
  env("parse keeps the command's order and skips bad items", [parse(listed([
    "a string", 5, null, [], { name: "" }, { name: "   " }, { name: null }, { name: [] }, { name: {} },
    { name: "z" }, { name: "a", status: "partial" }, { name: "z", status: "running" }, { name: 0 }, { name: false }, { name: true },
    { name: 1.5 }, { name: 1e300 }, { name: -0.0 }, { name: 12345678901234567890 },
  ]))]),
  env("parse squashes and cuts text fields", [parse(listed([
    { name: " a \t b\n\u3000c\u0085d\u200be ", detail: "x".repeat(199) + "é😀z" },
    { name: "n".repeat(119) + "😀😀", detail: " ", status: "RUNNING" },
    { name: "é".repeat(130), detail: 7 },
  ], { title: "  T\u00a0i  t l e " + "t".repeat(40) }))]),
  env("parse title from other types", [parse(listed([], { title: 0 })), parse(listed([], { title: 12.5 })), parse(listed([], { title: true })), parse(listed([], { title: [] })), parse(listed([], { title: "" })), parse('{"environments": [], "title": 1e16}'), parse('{"environments": [], "title": 1.0}'), parse('{"environments": [], "title": 1E-7}')]),
  env("parse statuses are exact", [parse(listed(["running", "partial", "stopped", "Running", " running", null, 1, ["running"]].map((status, i) => ({ name: `e${i}`, status }))))]),
  env("parse sessions must be word characters, dots or dashes", [parse(listed([
    "20261104_101500_ab12cd", "a.b-c", "x".repeat(120), "x".repeat(121), "", "a b", "a/b", "../../etc", "ünï_çødé", "١٢٣", "a\n", "a\u00b2", "a\u2160",
    "ab😀", 5, null, "a\u0300", "\u00aa", "_", "a\u200c",
  ].map((session, i) => ({ name: `s${i}`, session }))))]),
  env("parse caps the list at 200 items before skipping", [parse(listed([...many(5, () => ({})), ...many(200, i => ({ name: `e${i}` }))]))]),
  env("parse keeps 200 items, not 201", [parse(listed(many(201, i => ({ name: `e${i}` }))))]),
  env("parse caps links at 20 counting only kept ones", [parse(listed([{ name: "a", links: [...many(3, () => ({ url: "ftp://x.example.test" })), ...many(21, i => ({ url: `https://h${i}.example.test` }))] }]))]),
  env("parse keeps 20 page links, not 21", [parse(listed([], { links: many(21, i => ({ label: `l${i}`, url: `http://p${i}.example.test` })) }))]),
  env("parse link labels and urls", [parse(listed([], { links: [
    { url: "https://Host.Example.Test:8443/x" }, { label: "", url: "HTTPS://UP.example.test" }, { label: "  ", url: "http://user:pw@Name.example.test" },
    { label: 5, url: "https://five.example.test" }, { label: "l".repeat(70), url: "https://long.example.test" }, { url: "  https://pad.example.test  " },
    { url: "https:no-slashes" }, { url: "https://" }, { url: "https://[::1]:80/" }, { url: "https://[FE80::1%Zone]/" }, { url: "http://ÉCOLE.example.test" },
    { url: "\u0001https://c0.example.test" }, { url: "ht\ttp://tab.example.test" }, { url: "javascript:alert(1)" }, { url: "mailto:a@example.test" },
    { url: "//no-scheme.example.test" }, { url: "1http://digit.example.test" }, { url: "https" }, { url: 0 }, { url: false }, { url: [] }, { url: null }, {},
    "https://plain-string.example.test", { url: 12 }, { url: "https://a.example.test#frag" }, { url: "https://a.example.test?q=1" }, { url: "https://@" },
    { url: "https://:8080" }, { url: "https://h.example.test:port" }, { label: null, url: "https://x" }, { label: [], url: "https://y" },
  ] }))]),
  env("parse links that aren't a list", [parse(listed([{ name: "a", links: { url: "https://x.example.test" } }], { links: "https://y.example.test" }))]),
  ...[
    "https://[::1", "https://::1]", "https://a[::1]", "https://[::1]x", "https://[1.2.3.4]", "https://[v1.x]", "https://[v1.]", "https://[vz.x]", "https://[nope]",
    "https://[::1%]", "https://[::1%a%b]", "https://[1::2::3]", "https://[1:2:3:4:5:6:7:8:9]", "https://[:1:2:3:4:5:6:7]", "https://[1:2:3:4:5:6:7:]",
    "https://[12345::]", "https://[::ffff:1.2.3.4]", "https://[::ffff:1.2.3.256]", "https://[::ffff:01.2.3.4]", "https://[1:2:3:4:5:6:7::]", "https://[::]",
    "https://u@[::1]:80", "https://[::1]@host", "https://ex\u2100ample.test", "https://ex\uff03ample.test", "https://exa\u00e9mple.test", "https://[::1]]",
    `https://[${"1:".repeat(30)}1]`, "https://[v1.x\n]",
  ].map((url, i) => env(`parse bracketed or odd host ${i}: ${url.slice(0, 30)}`, [parse(listed([], { links: [{ url }] }))])),
];

export const CASES: Case[] = [...LOAD_CASES, ...ENV_CASES];

// machine_job and machine_ops. The fake agent is a Python script that logs its argv to calls.jsonl
// and behaves as each case says; both sides run it with the same Python.
const job = (name: string, steps: Step[]): Case => ({ name, module: "machine_job", steps });
const fakeAgent = (behavior: string) => files({
  "agent.py": [
    "import json, pathlib, sys",
    `calls = pathlib.Path(${JSON.stringify("$BASE/calls.jsonl")})`,
    `state = pathlib.Path(${JSON.stringify("$BASE/ver")})`,
    "with calls.open('a') as f: f.write(json.dumps(sys.argv[1:]) + chr(10))",
  ].join("\n") + "\n" + behavior,
});
const AGENT = ["$PY", "$BASE/agent.py"];
const jobFile = (state: Record<string, unknown>, raw?: string) => files({
  "job.log": "",
  "job.json": raw ?? JSON.stringify({ id: "j1", status: "starting", hermes: AGENT, platform: "linux", log: "$BASE/job.log", ...state }),
});
const runJob: Step = { op: "job", path: "$BASE/job.json", now: 1764633600.5 };
const after: Step[] = [{ op: "text", path: "$BASE/job.json" }, { op: "text", path: "$BASE/calls.jsonl" }, { op: "text", path: "$BASE/job.log" }];
const version = (line: string) => `if sys.argv[1:] == ['--version']: print(${JSON.stringify(line)}); sys.exit(0)\n`;
const answer = (args: string[], out: string, code: number) => `if sys.argv[1:] == ${JSON.stringify(args)}: print(${JSON.stringify(out)}); sys.exit(${code})\n`;

export const JOB_CASES: Case[] = [
  // The pytest cases.
  job("parse_version reads standard, rebranded and minimal lines", [
    { op: "parse_version", text: "noise\nHermes Agent v0.22.5 (2026.9.24) · stable · commit 3333bbbb4444\n" },
    { op: "parse_version", text: "Nako Agent v1.2.0-rc1 (2026.11.01) · main · git deadbeef1234" },
    { op: "parse_version", text: "Hermes Agent v0.9.0" },
    { op: "parse_version", text: "" },
    { op: "parse_version", text: "not a version line" },
  ]),
  job("a start job runs gateway start without restarting", [
    fakeAgent(version("Hermes Agent v0.22.2 (2026.9.1) · stable · commit 1111aaaa") + "print('gateway started'); sys.exit(0)\n"),
    jobFile({ kind: "start", channel: null }), runJob, ...after,
  ]),
  job("a restart falls back to gateway start when restart fails", [
    fakeAgent(version("Hermes Agent v0.22.2") + answer(["gateway", "restart"], "not running", 1) + answer(["gateway", "start"], "started fresh", 0) + "sys.exit(2)\n"),
    jobFile({ kind: "restart", channel: null }), runJob, ...after,
  ]),
  job("an update passes the channel, records both versions and restarts", [
    files({ ver: "v0.22.2 · stable · commit 1111aaaa" }),
    fakeAgent("if sys.argv[1:] == ['--version']: print('Hermes Agent ' + state.read_text()); sys.exit(0)\n"
      + "if sys.argv[1:2] == ['update']: state.write_text('v0.23.0 · beta · commit 9999ffff'); print('updated'); sys.exit(0)\n"
      + answer(["gateway", "restart"], "restarted", 0) + "sys.exit(2)\n"),
    jobFile({ kind: "update", channel: "beta" }), runJob, ...after, { op: "timeouts" },
  ]),
  job("a failed update still starts the gateway and marks the job failed", [
    fakeAgent(version("Hermes Agent v0.22.2") + "if sys.argv[1:2] == ['update']: print('network error'); sys.exit(1)\n" + answer(["gateway", "restart"], "back up", 0) + "sys.exit(2)\n"),
    jobFile({ kind: "update", channel: null }), runJob, ...after,
  ]),
  job("a missing command marks the job failed cleanly", [
    files({ "job.log": "", "job.json": JSON.stringify({ id: "j1", kind: "restart", channel: null, status: "starting", hermes: ["$BASE/does-not-exist"], platform: "linux", log: "$BASE/job.log" }) }),
    runJob, { op: "text", path: "$BASE/job.json" }, { op: "text", path: "$BASE/job.log" },
  ]),
];

const ops = (extra: Record<string, unknown> = {}): Step => ({ op: "ops", data: "$BASE/data", home: "$BASE/home", hermes: AGENT, platform: "posix", ...extra });
const jobAt = (state: Record<string, unknown>) => files({ "data/mesh-job.json": JSON.stringify(state) });
const view: Step = { op: "ops_job" };
const start = (kind: unknown, channel?: unknown, now = 5000): Step => ({ op: "ops_start", kind, ...(channel === undefined ? {} : { channel }), now });
const jobText: Step = { op: "text", path: "$BASE/data/mesh-job.json" };

export const OPS_CASES: Case[] = [
  job("version: the first matching line wins, any agent name, odd separators", [
    ...[
      "Nako Agent v1 · x", "Nako Agent v1 · x · y", "Nako Agent v1 · git abcdef0", "Nako Agent v1 · git abcdef", "Nako Agent v1 · git ABCDEF0",
      "Nako Agent v1 (2026) · beta · sha " + "a".repeat(64), "Nako Agent v1 · sha " + "a".repeat(65), "Nako Agent  \tv2.0+local.3", "xNako Agent v1",
      "Nako Agentv1", "Nako Agent 1.0", "Ünï Agent v1", "_ Agent v1", "Nako Agent v1 (unclosed", "Nako Agent v1 ()", "Nako Agent v1 · main ·",
      "a\rNako Agent v9", "line one\u2028Nako Agent v3", "  Nako Agent v1   ", "Nako Agent v1\u00a0·\u00a0c", "Nako Agent v1 · ü",
    ].map(text => ({ op: "parse_version", text })),
    { op: "parse_version", text: 5 }, { op: "parse_version", text: null }, { op: "parse_version", text: ["Nako Agent v1"] },
  ]),
  job("version from a command: missing, failing, slow output, undecodable", [
    fakeAgent("sys.stdout.buffer.write(b'Nako Agent v1\\xff')\n"), { op: "version", agent: AGENT },
    fakeAgent("print('Nako Agent v2'); sys.exit(3)\n"), { op: "version", agent: AGENT },
    { op: "version", agent: ["$BASE/missing"] }, { op: "version", agent: ["$BASE"] },
  ]),
  job("the task name is the capitalized agent name, with the profile when home is one", [
    ...[["$BASE/home", "hermes"], ["/x/profiles/work", "nako"], ["/x/profiles/work/", "nako"], ["profiles/w", "NAKO"], ["/profiles", "ǆemo"],
      ["/x/profile/work", "ßeta"], ["/x/profiles/.", "fi"], ["/x/Profiles/w", "a b"], ["", "x"]]
      .map(([home, agent]) => ({ op: "task_name", home, agent })),
  ]),
  job("no job file yet: no job, the gateway flag and no version", [ops(), view, { op: "ops_running" }, { op: "connected", value: 1 }, view, { op: "connected", value: [] }, view]),
  job("a job file that isn't JSON, a list, or a folder", [
    ops(), files({ "data/mesh-job.json": "{nope" }), view, { op: "ops_running" },
    files({ "data/mesh-job.json": "[]" }), view, { op: "ops_running" },
    files({ "data/mesh-job.json": "[1]" }), view, { op: "ops_running" },
    files({ "data/mesh-job.json": "5" }), view,
    files({ "data/mesh-job.json": { hex: "7bff7d" } }), view,
    files({ "data/mesh-job.json": { dir: true } }), view,
  ]),
  job("a running job shows its live log tail, cut to the last 2000 characters", [
    ops(), files({ "data/run.log": "é".repeat(1500) + "x".repeat(600) + "\r\nend\r", "data/bad.log": { hex: "61ff62" } }),
    jobAt({ id: "a", kind: "update", status: "running", started_at: 1000, log: "$BASE/data/run.log", log_tail: "old" }), { ...view, now: 1000 },
    jobAt({ id: "a", kind: "update", status: "starting", started_at: 1000, log: "$BASE/data/bad.log" }), view,
    jobAt({ id: "a", kind: "update", status: "running", started_at: 1000, log: "$BASE/data/gone.log", log_tail: "kept" }), view,
    jobAt({ id: "a", kind: "update", status: "running", started_at: 1000, log_tail: "no log key" }), view,
    jobAt({ id: "a", kind: "update", status: "done", started_at: 1000, log: "$BASE/data/run.log", log_tail: "final" }), view,
  ]),
  job("a job goes lost exactly 45 minutes after it started", [
    ops(), files({ "data/run.log": "busy" }),
    jobAt({ id: "a", kind: "restart", status: "running", started_at: 1000, log: "$BASE/data/run.log" }),
    { ...view, now: 3699.5 }, { op: "ops_running", now: 3699.5 }, { ...view, now: 3700 }, { op: "ops_running", now: 3700 },
    jobAt({ id: "a", kind: "restart", status: "starting", started_at: null }), { ...view, now: 2699 }, { ...view, now: 2700 },
    jobAt({ id: "a", kind: "restart", status: "running", started_at: 0 }), { ...view, now: 100 },
    jobAt({ id: "a", kind: "restart", status: "running", started_at: "soon" }), view, { op: "ops_running" },
    jobAt({ id: "a", kind: "restart", status: "running", started_at: true }), { ...view, now: 2700 },
    jobAt({ id: "a", kind: "restart", status: "failed", started_at: 0 }), { ...view, now: 999999 },
    jobAt({ id: "a", kind: "restart", status: ["running"], started_at: 0 }), view,
    jobAt({}), view, { op: "ops_running" },
  ]),
  job("start refuses bad kinds, a missing agent and bad channels", [
    ops(), ...[["reboot"], [null], [["restart"]], [5]].map(([kind]) => start(kind)),
    ...["", "a".repeat(39), "a".repeat(40), "beta-1.2", "--", "a b", "é", "١", "a_b", 5, ["x"], "..a", "a/b", "ﬁ", "²"].map(c => start("update", c)),
    { op: "spawned" }, jobText,
    ops({ hermes: null, agent: "nako" }), start("restart"), ops({ hermes: [], agent: "" }), start("restart"), start("bogus"),
    { op: "spawned" },
  ]),
  job("start writes the job file, spawns the job and refuses a second while it runs", [
    ops({ agent: "nako", home: "$BASE/x/profiles/work" }), start("update", "beta", 5000), jobText, { op: "text", path: "$BASE/data/mesh-job-update.log" }, { op: "spawned" },
    start("restart", undefined, 5010.75), start("restart", undefined, 7700), jobText, { op: "spawned" },
    files({ "data/mesh-job.json": JSON.stringify({ kind: 5, status: "running", started_at: 9000 }) }), start("start", null, 9001),
    files({ "data/mesh-job.json": JSON.stringify({ status: "running", started_at: 9000 }) }), start("start", null, 9001.9),
  ]),
  job("start on windows records the platform and task", [ops({ platform: "windows", agent: "Nako" }), start("start", null, 1.5), jobText]),
  job("start when the data folder can't be made", [files({ data: "a file" }), ops(), start("restart")]),
  job("refresh keeps the last version when a read fails", [
    fakeAgent(version("Nako Agent v1.0 (2026.1.1) · stable · git abcdef01")), ops(), { op: "ops_refresh" }, view,
    fakeAgent("sys.exit(1)\n"), { op: "ops_refresh" }, view,
    ops({ hermes: null }), { op: "ops_refresh" },
  ]),
  job("a windows job installs the task, stops the gateway and runs the task", [
    fakeAgent(version("Nako Agent v1") + answer(["gateway", "install", "--if-missing", "--start-on-login", "--no-start-now"], "installed", 0) + "sys.exit(0)\n"),
    files({ "bin/schtasks": "#!/bin/sh\necho \"schtasks $*\" >> " + JSON.stringify("$BASE/calls.jsonl") + "\ncase \"$1\" in /Query) test -e " + JSON.stringify("$BASE/task") + " ;; /Run) exit 0 ;; esac\n" }),
    { op: "chmod", path: "$BASE/bin/schtasks" },
    { op: "path", value: "$BASE/bin:/usr/bin:/bin" },
    jobFile({ kind: "restart", channel: null, platform: "windows", task: "Nako_Gateway_work" }), runJob, ...after,
    files({ task: "" }), jobFile({ kind: "start", channel: null, platform: "windows" }), runJob, ...after,
    jobFile({ kind: "restart", channel: null, platform: "windows", task: "Nako_Gateway_work" }), runJob, ...after, { op: "timeouts" },
  ]),
  job("a windows job whose task never registers gives up", [
    fakeAgent(version("Nako Agent v1") + "sys.exit(0)\n"),
    files({ "bin/schtasks": "#!/bin/sh\nexit 1\n" }), { op: "chmod", path: "$BASE/bin/schtasks" },
    { op: "path", value: "$BASE/bin:/usr/bin:/bin" },
    jobFile({ kind: "update", channel: "", platform: "windows", task: "" }), runJob, ...after,
  ]),
  job("a windows job with no schtasks at all", [
    fakeAgent(version("Nako Agent v1") + "sys.exit(0)\n"), { op: "path", value: "$BASE/empty" },
    jobFile({ kind: "restart", channel: null, platform: "windows", task: "T" }), runJob, ...after,
  ]),
  job("job files the runner can't use", [
    files({ "job.json": "{" }), runJob,
    files({ "job.json": "[]" }), runJob,
    files({ "job.json": JSON.stringify({ hermes: AGENT }) }), runJob,
    files({ "job.json": JSON.stringify({ log: "$BASE/job.log" }) }), runJob,
    files({ "job.json": JSON.stringify({ log: 5, hermes: AGENT }) }), runJob,
    files({ "job.json": JSON.stringify({ log: "$BASE/job.log", hermes: 5 }) }), runJob,
    files({ "job.json": JSON.stringify({ log: "$BASE/job.log", hermes: AGENT }) }), runJob, { op: "text", path: "$BASE/job.json" },
    files({ "job.json": JSON.stringify({ log: "$BASE/nodir/job.log", hermes: AGENT, kind: "start" }) }), runJob, { op: "text", path: "$BASE/job.json" },
    { op: "job", path: "$BASE/missing.json" },
  ]),
  job("a job with odd argv items and a string agent", [
    fakeAgent(version("Nako Agent v1") + "sys.exit(0)\n"),
    files({ "job.log": "", "job.json": JSON.stringify({ kind: "update", channel: 7, hermes: AGENT, platform: "posix", log: "$BASE/job.log" }) }), runJob, ...after,
    files({ "job.log": "", "job.json": JSON.stringify({ kind: "restart", hermes: "$PY", platform: "posix", log: "$BASE/job.log" }) }), runJob, { op: "text", path: "$BASE/job.json" },
    files({ "job.log": "", "job.json": JSON.stringify({ kind: "restart", hermes: [], platform: "posix", log: "$BASE/job.log" }) }), runJob, { op: "text", path: "$BASE/job.json" },
  ]),
  job("a job keeps unknown fields and key order, and cuts the log tail at 4000", [
    fakeAgent(version("Nako Agent v1") + "print('é' * 5000); sys.exit(0)\n"),
    files({ "job.log": "", "job.json": JSON.stringify({ zz: { nested: [1, 2.5, null] }, kind: "start", log: "$BASE/job.log", hermes: AGENT, platform: "posix", id: "keep", started_at: 1.0, n: 10 ** 20 }) }),
    runJob, ...after,
  ]),
  job("a step that runs past its timeout gives up", [
    fakeAgent(version("Nako Agent v1") + "import time\nif sys.argv[1:2] == ['update']: time.sleep(5)\nsys.exit(0)\n"),
    jobFile({ kind: "update", channel: null }), { op: "patch_timeout", value: 0.3 }, runJob, ...after,
  ]),
];

export const ALL_CASES: Case[] = [...CASES, ...JOB_CASES, ...OPS_CASES];

// A job one side starts and runs, then reads back by each side.
const ROUND_AGENT = version("Nako Agent v1.0 (2026.1.1) · stable · git abcdef01")
  + "if sys.argv[1:2] == ['update']: print('updated é'); sys.exit(0)\n" + answer(["gateway", "restart"], "restarted", 0) + "sys.exit(2)\n";
export const ROUND_WRITE: Case[] = [
  job("start an update and run it", [fakeAgent(ROUND_AGENT), ops({ agent: "nako" }), start("update", "beta", 100.25), { op: "job", path: "$BASE/data/mesh-job.json", now: 160.5 }, jobText]),
  job("start a restart and leave it running", [fakeAgent(ROUND_AGENT), files({ "data/mesh-job-restart.log": "busy\r\n" }), ops(), start("restart", undefined, 200), jobText]),
];
export const ROUND_READ: Case[] = [
  job("read the update back", [ops({ agent: "nako" }), { ...view, now: 170 }, { op: "ops_running", now: 170 }, start("restart", undefined, 171), jobText]),
  job("read the running restart back", [ops(), { ...view, now: 210 }, { op: "ops_running", now: 210 }, start("update", undefined, 211), { ...view, now: 2900 }]),
];

// release_update. The service manager and GitHub answer from each case's table; installing a release
// moves the `current` files, as the real update job would.
const rel = (name: string, steps: Step[]): Case => ({ name, module: "release_update", steps });
const installed = (version: string | null, extra: Record<string, FileSpec> = {}) => files({ "current/VERSION": version === null ? null : version + "\n", ...extra });
const check = (...outs: Array<string | [number, string]>): Step => ({
  op: "answer", key: "--check", answers: outs.map(o => (typeof o === "string" ? { code: 0, out: o } : { code: o[0], out: o[1] })),
});
const service = (key: string, ...answers: Array<{ code: number; out: string; files?: Record<string, FileSpec> }>): Step => ({ op: "answer", key, answers });
const linuxStart = (installs: string | null, code = 0, out = "") =>
  service("start --no-block nako-update.service", { code, out, ...(installs === null ? {} : { files: { "current/VERSION": installs + "\n" } }) });
const inactive = service("is-active nako-update.service", { code: 3, out: "inactive\n" });
const relView = (now?: number, fresh?: unknown): Step => ({ op: "view", ...(now === undefined ? {} : { now }), ...(fresh === undefined ? {} : { fresh }) });
const relCalls: Step = { op: "calls" };
const relState: Step = { op: "state" };
const REPO_SCRIPT = { "current/scripts/install.sh": "#!/bin/bash\nrepo=https://github.com/example/nako/releases\n" };
const commits = (...messages: unknown[]) => ({ op: "answer", key: "fetch", answers: [{ body: { commits: messages.map(message => ({ commit: { message } })) } }] });

export const RELEASE_CASES: Case[] = [
  // The pytest cases.
  rel("an update runs only for a newer release and says when it failed", [
    installed("0.4.0-nightly.1"), check("0.4.0-nightly.1\n"), inactive, linuxStart("0.4.0-nightly.2"), { op: "new" },
    relView(0), { op: "start", now: 0 }, relCalls,
    check("0.4.0-nightly.2\n"), relView(60), { op: "start", now: 60 }, { op: "start", now: 61 }, relCalls,
    relView(120), relCalls,
    check("0.4.0-nightly.3\n"), linuxStart(null), relView(180), { op: "start", now: 180 }, relView(240), relState, relCalls,
  ]),
  rel("a waiting update lists the commits it brings, asking GitHub once per pair", [
    installed("0.4.0-nightly.1.aaaaaaa", REPO_SCRIPT), check("0.4.0-nightly.2.bbbbbbb\n"),
    commits("Fix the composer\n\nbody", "Merge branch x", "Add patch notes"), { op: "new" },
    relView(0), relView(1, true), relCalls,
  ]),

  // The view for each state.
  rel("no installed release: no view and no update", [{ op: "new" }, relView(), { op: "start" }, relCalls, installed("", {}), relView(), installed("  \n"), relView(), relCalls]),
  rel("an installed VERSION that is a folder or undecodable", [files({ "current/VERSION": { dir: true } }), { op: "new" }, relView(), files({ "current/VERSION": { hex: "31ff" } }), relView()]),
  rel("up to date", [installed("1.0.0"), check("1.0.0\n"), { op: "new" }, relView(0), { op: "start", now: 1 }, relCalls]),
  rel("the check is reused for 55 seconds, then asked again", [
    installed("1.0.0"), check("1.0.0\n", "1.0.1\n", "1.0.2\n"), { op: "new" },
    relView(10), relView(64.999), relCalls, relView(65), relCalls, relView(66, 1), relView(67, ""), relView(68, []), relCalls,
  ]),
  rel("the check takes the last non-blank line and ignores a failing or empty run", [
    installed("1.0.0"), { op: "new" },
    check("noise\n  1.0.5  \n\n"), relView(0), relState,
    check([1, "1.0.9\n"]), relView(100), relState,
    check("   \n"), relView(200), relState,
    check("a\rb\u2028c\n"), relView(300), relState,
  ]),
  rel("update available but no install script: no change list", [installed("1.0.0"), check("1.1.0\n"), { op: "new" }, relView(), relCalls]),
  rel("an install script without a GitHub repo line", [installed("1.0.0", { "current/scripts/install.sh": "repo=https://gitlab.example.test/a/b/releases\n repo=https://github.com/a/b/releases\nrepo=https://github.com/a b/c/releases\n" }), check("1.1.0\n"), { op: "new" }, relView(), relCalls]),
  rel("the repo line can sit anywhere in the script", [installed("1.0.0", { "current/scripts/install.sh": "x\r\nrepo=https://github.com/o/r/releases/x\n" }), check("1.1.0.abcdef0\n"), commits(), { op: "new" }, relView(), relCalls]),
  rel("GitHub failing leaves the change list unknown and asks again next time", [
    installed("1.0.0", REPO_SCRIPT), check("1.1.0\n"), { op: "new" },
    { op: "answer", key: "fetch", answers: [{ error: ["OSError", "offline"] }] }, relView(0),
    { op: "answer", key: "fetch", answers: [{ error: ["ValueError", "bad json"] }] }, relView(1, true),
    commits("One"), relView(2, true), relCalls,
  ]),
  rel("a malformed compare response", [
    installed("1.0.0", REPO_SCRIPT), check("1.1.0\n"), { op: "new" },
    { op: "answer", key: "fetch", answers: [{ body: [] }] }, relView(0),
    { op: "answer", key: "fetch", answers: [{ body: { commits: 5 } }] }, relView(1),
    { op: "answer", key: "fetch", answers: [{ body: { commits: [{}] } }] }, relView(2),
    { op: "answer", key: "fetch", answers: [{ body: { commits: [{ commit: { message: 5 } }] } }] }, relView(3),
    { op: "answer", key: "fetch", answers: [{ body: { other: 1 } }] }, relView(4), relCalls,
  ]),
  rel("change titles: first line only, merges dropped, newest first", [
    installed("1.0.0", REPO_SCRIPT), check("2.0.0\n"),
    commits("A\r\nbody", "Merge pull request #1", "Mergeable fix", "Merge", "merge lower", " Merge x", "", "B\n", "C\u2028D"), { op: "new" }, relView(),
  ]),
  rel("refs: a nightly's commit, else a v tag", [...["1.0.0", "0.4.0-nightly.2.bbbbbbb", "1.abcdef", "1.ABCDEF0", "1.0." + "a".repeat(41), "1.0." + "a".repeat(40), "1.abcdef0\n", "1.abcdef0\n\n", "abcdef0", ".abcdef0x"].map(version => ({ op: "ref", version }))]),
  rel("an update that is running: the grace period, then the service's word", [
    installed("1.0.0"), check("1.1.0\n"), linuxStart(null),
    service("is-active nako-update.service", { code: 0, out: "activating\n" }, { code: 0, out: " active \n" }, { code: 0, out: "reloading" }, { code: 3, out: "failed\n" }),
    { op: "new" }, relView(0), { op: "start", now: 0 }, relView(14.999), relCalls, relView(15), relView(16), relView(17), relCalls, relView(18), relState, relCalls,
  ]),
  rel("a failed job keeps its error until the next start clears it", [
    installed("1.0.0"), check("1.1.0\n"), linuxStart(null), inactive, { op: "new" },
    relView(0), { op: "start", now: 0 }, relView(100), relView(101), relState,
    linuxStart("1.1.0"), { op: "start", now: 102 }, relView(200), relState,
  ]),
  rel("the job finishing on another version than the target", [
    installed("1.0.0"), check("1.2.0\n"), linuxStart("1.1.0"), inactive, { op: "new" }, relView(0), { op: "start", now: 0 }, relView(100), relState,
  ]),
  rel("the release disappears while an update runs", [
    installed("1.0.0"), check("1.1.0\n"), linuxStart(null), inactive, { op: "new" }, relView(0), { op: "start", now: 0 },
    installed(null), relView(100), relState, { op: "start", now: 101 },
  ]),
  rel("a start the service refuses says why", [
    installed("1.0.0"), check("1.1.0\n"), { op: "new" },
    linuxStart(null, 1, "Unit nako-update.service not found.\n"), relView(0), { op: "start", now: 0 },
    linuxStart(null, 5, "  "), { op: "start", now: 1 }, relState, relCalls,
  ]),
  rel("macOS: bootstrap then kickstart, the last exit decides, running means 'state = running'", [
    installed("1.0.0"), check("1.1.0\n"), { op: "new", platform: "darwin" },
    service("bootstrap", { code: 5, out: "already loaded" }), service("kickstart", { code: 0, out: "" }),
    service("launchctl print", { code: 0, out: "state = running\n" }, { code: 1, out: "state = running" }, { code: 0, out: "state = waiting" }),
    relView(0), { op: "start", now: 0 }, relView(20), relView(21), relCalls,
  ]),
  rel("macOS: a refused kickstart fails the start even when bootstrap worked", [
    installed("1.0.0"), check("1.1.0\n"), { op: "new", platform: "darwin" },
    service("bootstrap", { code: 0, out: "" }), service("kickstart", { code: 3, out: "no such job\n" }), relView(0), { op: "start", now: 0 },
  ]),
  rel("Windows: powershell check, schtasks run and a CSV status", [
    installed("1.0.0"), { op: "new", platform: "win32" },
    service("-Check", { code: 0, out: "1.1.0\r\n" }), service("/Run /TN nako-update", { code: 0, out: "SUCCESS" }),
    service("/Query /TN nako-update", { code: 0, out: '"\\nako-update","N/A","Running"\r\n' }, { code: 1, out: "Ready" }),
    relView(0), { op: "start", now: 0 }, relView(20), relView(21), relCalls,
  ]),
  rel("the real runner passes a 60 second timeout and returns exit code and stdout", [
    { op: "real_run", argv: ["$PY", "-I", "-c", "import sys; print('1.2.3'); sys.exit(3)"] },
    { op: "real_run", argv: ["$BASE/missing-command"] },
  ]),
  rel("the real GitHub fetch asks for JSON with a 10 second timeout", [
    { op: "real_fetch", url: "https://api.github.com/repos/o/r/compare/v1...v2", body: '{"commits": [{"commit": {"message": "A"}}]}' },
  ]),
  rel("a root given as a relative path with dots", [installed("3.0.0"), check("3.0.0\n"), { op: "new", root: "$BASE/./x/.." }, relView(), relCalls]),
];

export const EVERY_CASE: Case[] = [...ALL_CASES, ...RELEASE_CASES];

// restart_panel. A real portal store on each side; the gateway and ops are scripted.
const panel = (name: string, steps: Step[]): Case => ({ name, module: "restart_panel", steps });
const A = { title: "Release", session: "one", turn: "alpha" };
const B = { title: "Invoices", session: "two", turn: "beta" };
const live = (instance: string | null, work: unknown[] = [], extra: Record<string, unknown> = {}): Step =>
  ({ op: "live", value: instance === null ? null : { instance, work, ...extra } });
const act = (action: unknown, extra: Record<string, unknown> = {}): Step => ({ op: "request", body: { action, ...extra } });
const show: Step = { op: "request" };
const tick = (now?: number): Step => ({ op: "tick", ...(now === undefined ? {} : { now }) });
const meta: Step = { op: "meta" };
const panelCalls: Step = { op: "calls" };
const opsOk: Step = { op: "ops" };

export const PANEL_CASES: Case[] = [
  // The pytest cases.
  panel("pause one thread and resume it only after the gateway is replaced", [
    live("first", [A, B]), opsOk, act("start"), act("cancel"), act("start"), act("pause", { turn: "alpha" }), meta,
    tick(), panelCalls, live("first", [B]), { op: "gateway", answers: [{ status: "Pause requested", clear_work: true }] },
    live("first", []), tick(1000), meta, panelCalls, tick(1001), live("second", []), tick(1002), tick(1003), show, meta, panelCalls,
  ]),
  panel("invalid actions and a busy machine job are refused", [
    live("first", [A, B]), { op: "ops", busy: true }, act("start"), opsOk, act("start"),
    act("pause", { turn: "missing" }), act("bogus"), act("pause-all"), act("cancel"), meta,
  ]),
  panel("a restart fails if no new gateway arrives within five minutes", [
    live("first", []), opsOk, act("start", {}), tick(1000), show, tick(1250), show, tick(1300), tick(1300.001), show, meta,
  ]),
  panel("queued resumes are polled until done", [
    live("first", [A]), opsOk, act("start"), { op: "gateway", answers: [{ status: "Pause requested", clear_work: true }, { status: "Resume queued" }, { status: "Resume queued" }, { status: "Resumed" }] },
    act("pause", { turn: "alpha" }), tick(10), live("second", []), tick(11), show, tick(12), show, tick(13), show, panelCalls,
  ]),
  panel("an offline gateway leaves the plan waiting", [live("first", [A]), opsOk, act("start"), live(null), tick(), show]),

  // Refusals and the not-available case.
  panel("no machine ops and no rolling gateway means not available", [{ op: "ops", none: true }, show, live("first", []), show, act("start"), live("first", [], { rolling: 0 }), show, meta]),
  panel("bodies that aren't an action", [live("first", [A]), opsOk, ...[[], "start", 5, true, {}, { action: null }, { action: ["start"] }, { action: "START" }].map(body => ({ op: "request", body }) as Step), meta]),
  panel("start needs an idle, done or failed plan and a live gateway", [
    opsOk, live(null), act("start"), live("first", [A]), act("start"), act("start"), meta,
    { op: "set_plan", value: { phase: "done", threads: { x: 1 } } }, act("start"), { op: "set_plan", value: { phase: "failed", threads: {}, error: "e" } }, act("start"),
    { op: "set_plan", value: { phase: "restarting", threads: {} } }, act("start"), { op: "set_plan", value: { phase: "resuming", threads: {} } }, act("start"),
  ]),
  panel("cancel only from waiting with nothing paused", [opsOk, live("first", [A]), act("cancel"), act("start"), act("pause-all"), act("cancel"), meta]),
  panel("pause skips turns already paused and rows without a turn", [
    opsOk, live("first", [A, { title: "No turn", session: "s" }, { title: "Empty", turn: "" }, B]), act("start"),
    { op: "gateway", answers: [{ status: "Pause requested" }] }, act("pause", { turn: "alpha" }),
    act("pause", { turn: "alpha" }), act("pause", { turn: "" }), act("pause", { turn: null }), act("pause-all"), meta, panelCalls,
  ]),
  panel("a pause the gateway drops mid-way leaves the turn for review", [
    opsOk, live("first", [A, B]), act("start"), { op: "gateway", answers: [{ status: "Pause requested" }, { error: "ConnectionError" }] }, act("pause-all"), meta, show,
  ]),
  panel("a rolling gateway hands over at once", [
    { op: "ops", none: true }, live("old", [A], { rolling: true }), { op: "gateway", handoff: { then: { instance: "new", work: [] } } }, act("start"), meta, panelCalls,
  ]),
  panel("a rolling handoff whose old link drops still waits for the new one", [
    live("old", [], { rolling: 1 }), { op: "gateway", handoff: { then: null, error: true } }, act("start"), panelCalls,
  ]),
  panel("a rolling handoff that reconnects after link errors", [
    live("old", [], { rolling: "yes" }), { op: "gateway", handoff: { then: { instance: "new", work: [B] } } }, { op: "gateway", work_errors: 3 }, act("start"), panelCalls,
  ]),

  // tick in each phase.
  panel("tick does nothing outside waiting, restarting or resuming", [opsOk, live("first", []), tick(), meta, { op: "set_plan", value: { phase: "done", threads: {} } }, tick(), panelCalls]),
  panel("tick waits while work remains or the instance differs", [opsOk, live("first", [A]), act("start"), tick(), live("other", [A]), tick(), meta, panelCalls]),
  panel("a resume that was asked but not answered is never sent twice", [
    opsOk, live("first", []), { op: "set_plan", value: { phase: "restarting", instance: "first", started: 0, threads: { alpha: { ...A, status: "Pause requested" }, beta: { ...B, status: "Needs review" } } } },
    live("second", []), { op: "gateway", answers: [{ error: "ConnectionError" }] }, tick(10), meta, tick(11), meta, panelCalls,
  ]),
  panel("the five minute limit is strict", [opsOk, { op: "set_plan", value: { phase: "restarting", instance: "first", started: 1000, threads: {} } }, live("first", []), tick(1300), meta, tick(1300.5), meta]),
  panel("a plan saved with odd values", [
    opsOk, live("first", []), { op: "set_plan", value: { phase: "restarting", instance: "first", started: "soon", threads: {} } }, tick(5),
    { op: "set_plan", value: { phase: "waiting", threads: {} } }, tick(),
    { op: "set_plan", value: { phase: "waiting", instance: "x", threads: [] } }, live("y", []), tick(),
    { op: "set_plan", value: { threads: {} } }, tick(), show,
    { op: "set_plan", value: [] }, tick(), show,
  ]),
  panel("a restart job that fails to launch", [{ op: "ops", fail: "A restart is already running here (started 3s ago)" }, live("first", []), act("start"), tick(50), meta]),

  // The watchdog and the lifecycle hook.
  panel("the watchdog ticks each second and records a failure without stopping", [
    { op: "ops", fail: "boom" }, live("first", []), act("start"), { op: "watch", ticks: 3, now: 10 }, meta, panelCalls,
  ]),
  panel("the watchdog skips link drops", [opsOk, live("first", [A]), act("start"), { op: "gateway", work_errors: 2 }, { op: "watch", ticks: 4 }, meta, panelCalls]),
  panel("the lifecycle hook starts and stops the watchdog", [opsOk, { op: "lifecycle" }, meta, panelCalls]),
];

export const PANEL_ALL: Case[] = [...EVERY_CASE, ...PANEL_CASES];
