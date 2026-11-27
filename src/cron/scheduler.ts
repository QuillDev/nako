/**
 * Runs a profile's scheduled jobs from `<profileHome>/cron/jobs.json`, the same file Nako keeps:
 * `{jobs: [...], updated_at}`, each job with a schedule of kind "cron" (5-field expression),
 * "interval" (every N minutes) or "once" (an ISO time). Unknown job fields are kept as they are.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { extname, join } from "node:path";
import { z } from "zod";

const FIELD_RANGES = [
  { min: 0, max: 59 },
  { min: 0, max: 23 },
  { min: 1, max: 31 },
  { min: 1, max: 12 },
  { min: 0, max: 7 },
] as const;
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const MACROS: Record<string, string> = {
  "@yearly": "0 0 1 1 *",
  "@annually": "0 0 1 1 *",
  "@monthly": "0 0 1 * *",
  "@weekly": "0 0 * * 0",
  "@daily": "0 0 * * *",
  "@midnight": "0 0 * * *",
  "@hourly": "0 * * * *",
};
const SCRIPT_TIMEOUT_MS = 120_000;

export type CronExpression = {
  minutes: Set<number>;
  hours: Set<number>;
  days: Set<number>;
  months: Set<number>;
  weekdays: Set<number>;
  anyDay: boolean;
  anyWeekday: boolean;
};

function parseValue(raw: string, field: number): number {
  const lower = raw.toLowerCase();
  if (field === 3 && MONTHS.includes(lower)) return MONTHS.indexOf(lower) + 1;
  if (field === 4 && DAYS.includes(lower)) return DAYS.indexOf(lower);
  if (!/^\d+$/.test(raw)) throw new Error(`"${raw}" isn't a number`);
  return Number(raw);
}

function parseField(text: string, field: number): Set<number> {
  const { min, max } = FIELD_RANGES[field]!;
  const out = new Set<number>();
  for (const part of text.split(",")) {
    const [range, stepText] = part.split("/");
    const step = stepText === undefined ? 1 : Number(stepText);
    if (!Number.isInteger(step) || step < 1) throw new Error(`Bad step in "${part}"`);
    let lo: number;
    let hi: number;
    if (range === "*") {
      lo = min;
      hi = max;
    } else if (range!.includes("-")) {
      const [a, b] = range!.split("-");
      lo = parseValue(a!, field);
      hi = parseValue(b!, field);
    } else {
      lo = parseValue(range!, field);
      hi = stepText === undefined ? lo : max;
    }
    if (lo < min || hi > max || lo > hi) throw new Error(`"${part}" is out of range ${min}-${max}`);
    for (let v = lo; v <= hi; v += step) out.add(field === 4 && v === 7 ? 0 : v);
  }
  return out;
}

/** Parses a standard 5-field cron expression (minute hour day-of-month month day-of-week). */
export function parseCron(expression: string): CronExpression {
  const text = MACROS[expression.trim().toLowerCase()] ?? expression.trim();
  const fields = text.split(/\s+/);
  if (fields.length !== 5) throw new Error(`A cron expression has 5 fields, got "${expression}"`);
  try {
    return {
      minutes: parseField(fields[0]!, 0),
      hours: parseField(fields[1]!, 1),
      days: parseField(fields[2]!, 2),
      months: parseField(fields[3]!, 3),
      weekdays: parseField(fields[4]!, 4),
      anyDay: fields[2]!.startsWith("*"),
      anyWeekday: fields[4]!.startsWith("*"),
    };
  } catch (error) {
    throw new Error(`Bad cron expression "${expression}": ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}

function dayMatches(cron: CronExpression, date: Date): boolean {
  const dom = cron.days.has(date.getDate());
  const dow = cron.weekdays.has(date.getDay());
  // Standard cron: when both day fields are restricted, either one matching is enough.
  if (!cron.anyDay && !cron.anyWeekday) return dom || dow;
  return dom && dow;
}

/** Whether the expression fires in the minute that holds `date` (local time). */
export function cronMatches(expression: string | CronExpression, date: Date): boolean {
  const cron = typeof expression === "string" ? parseCron(expression) : expression;
  return (
    cron.minutes.has(date.getMinutes()) &&
    cron.hours.has(date.getHours()) &&
    cron.months.has(date.getMonth() + 1) &&
    dayMatches(cron, date)
  );
}

/** The first minute strictly after `after` that the expression fires in (local time). */
export function nextCronTime(expression: string | CronExpression, after: Date): Date {
  const cron = typeof expression === "string" ? parseCron(expression) : expression;
  const t = new Date(after.getTime());
  t.setSeconds(0, 0);
  t.setMinutes(t.getMinutes() + 1);
  const limit = after.getTime() + 5 * 366 * 24 * 3600 * 1000;
  while (t.getTime() <= limit) {
    if (!cron.months.has(t.getMonth() + 1)) {
      t.setMonth(t.getMonth() + 1, 1);
      t.setHours(0, 0, 0, 0);
      continue;
    }
    if (!dayMatches(cron, t)) {
      t.setDate(t.getDate() + 1);
      t.setHours(0, 0, 0, 0);
      continue;
    }
    if (!cron.hours.has(t.getHours())) {
      t.setHours(t.getHours() + 1, 0, 0, 0);
      continue;
    }
    if (!cron.minutes.has(t.getMinutes())) {
      t.setMinutes(t.getMinutes() + 1, 0, 0);
      continue;
    }
    return t;
  }
  throw new Error("That cron expression never fires");
}

export const CronScheduleSchema = z.union([
  z.looseObject({ kind: z.literal("cron"), expr: z.string() }),
  z.looseObject({ kind: z.literal("interval"), minutes: z.number().positive() }),
  z.looseObject({ kind: z.literal("once"), run_at: z.string() }),
]);

export type CronSchedule = z.infer<typeof CronScheduleSchema>;

export const CronOriginSchema = z.looseObject({
  platform: z.string(),
  chat_id: z.union([z.string(), z.number()]).transform(String),
  thread_id: z.union([z.string(), z.number()]).nullish(),
});

export const CronJobSchema = z.looseObject({
  id: z.string(),
  name: z.string().optional(),
  prompt: z.string().nullish(),
  schedule: CronScheduleSchema,
  enabled: z.boolean().optional(),
  state: z.string().nullish(),
  deliver: z.string().nullish(),
  origin: CronOriginSchema.nullish(),
  script: z.string().nullish(),
  no_agent: z.boolean().nullish(),
  repeat: z.looseObject({ times: z.number().nullish(), completed: z.number().nullish() }).nullish(),
  next_run_at: z.string().nullish(),
  last_run_at: z.string().nullish(),
  last_status: z.string().nullish(),
  last_error: z.string().nullish(),
  last_delivery_error: z.string().nullish(),
});

export type CronJob = z.infer<typeof CronJobSchema>;

const JobsFileSchema = z.looseObject({ jobs: z.array(z.unknown()).default([]) });

export type DeliveryTarget = { platform: string; chatId: string | null; threadId?: string | null };

/** Where a job's output goes: `origin`, `local`, `all`, a platform, or `platform:chat`, comma-separated. */
export function resolveDeliveryTargets(job: Pick<CronJob, "deliver" | "origin">, platforms: readonly string[]): DeliveryTarget[] {
  const out: DeliveryTarget[] = [];
  const add = (target: DeliveryTarget) => {
    if (!out.some((t) => t.platform === target.platform && t.chatId === target.chatId)) out.push(target);
  };
  for (const raw of (job.deliver || "origin").split(",")) {
    const entry = raw.trim();
    if (!entry) continue;
    if (entry === "origin") {
      if (job.origin && job.origin.platform !== "local") {
        add({ platform: job.origin.platform, chatId: job.origin.chat_id, threadId: job.origin.thread_id ? String(job.origin.thread_id) : null });
      } else {
        add({ platform: "local", chatId: null });
      }
      continue;
    }
    if (entry === "all") {
      for (const platform of platforms) add({ platform, chatId: null });
      continue;
    }
    const colon = entry.indexOf(":");
    if (colon === -1) add({ platform: entry, chatId: null });
    else add({ platform: entry.slice(0, colon), chatId: entry.slice(colon + 1) || null });
  }
  return out;
}

/** Sends a job's output to one platform; `chatId` null means that platform's home channel. */
export type Deliverer = (target: DeliveryTarget, text: string, job: CronJob) => Promise<void>;

export type CronRunResult = { text: string; ok: boolean };

/** Runs a job's prompt through the agent. */
export type CronRunner = (job: CronJob, prompt: string) => Promise<CronRunResult>;

export type CronSchedulerOptions = {
  profileHome: string;
  run: CronRunner;
  deliverers?: Record<string, Deliverer>;
  now?: () => Date;
  tickMs?: number;
};

function iso(date: Date): string {
  return date.toISOString().replace("Z", "+00:00");
}

/** When a job runs next after `after`, or null when it won't run again. */
export function nextRunAfter(schedule: CronSchedule, after: Date): Date | null {
  if (schedule.kind === "cron") return nextCronTime(schedule.expr, after);
  if (schedule.kind === "interval") return new Date(after.getTime() + schedule.minutes * 60_000);
  return null;
}

export class CronScheduler {
  readonly jobsPath: string;
  readonly #profileHome: string;
  readonly #run: CronRunner;
  readonly #deliverers: Record<string, Deliverer>;
  readonly #now: () => Date;
  readonly #tickMs: number;
  #timer: ReturnType<typeof setInterval> | null = null;
  #ticking: Promise<string[]> | null = null;

  constructor(options: CronSchedulerOptions) {
    this.#profileHome = options.profileHome;
    this.jobsPath = join(options.profileHome, "cron", "jobs.json");
    this.#run = options.run;
    this.#deliverers = options.deliverers ?? {};
    this.#now = options.now ?? (() => new Date());
    this.#tickMs = options.tickMs ?? 30_000;
  }

  start(): void {
    if (this.#timer) return;
    this.#timer = setInterval(() => void this.tick(), this.#tickMs);
    void this.tick();
  }

  stop(): void {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
  }

  #readRaw(): { file: Record<string, unknown>; jobs: unknown[] } {
    if (!existsSync(this.jobsPath)) return { file: { jobs: [] }, jobs: [] };
    const file = JobsFileSchema.parse(JSON.parse(readFileSync(this.jobsPath, "utf8")));
    return { file, jobs: file.jobs };
  }

  listJobs(): CronJob[] {
    return this.#readRaw().jobs.flatMap((raw) => {
      const parsed = CronJobSchema.safeParse(raw);
      return parsed.success ? [parsed.data] : [];
    });
  }

  /** Rewrites one job in place (by id), keeping every field this code doesn't know. */
  #update(id: string, change: (job: Record<string, unknown>) => void): void {
    const { file, jobs } = this.#readRaw();
    const job = jobs.find((j): j is Record<string, unknown> => !!j && typeof j === "object" && (j as { id?: unknown }).id === id);
    if (!job) return;
    change(job);
    file.updated_at = iso(this.#now());
    mkdirSync(join(this.#profileHome, "cron"), { recursive: true, mode: 0o700 });
    const tmp = `${this.jobsPath}.tmp.${process.pid}`;
    writeFileSync(tmp, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, this.jobsPath);
  }

  #isDue(job: CronJob, now: Date): boolean {
    if (job.enabled === false || job.state === "paused" || job.state === "completed") return false;
    if (job.schedule.kind === "once") {
      const at = Date.parse(job.next_run_at ?? job.schedule.run_at);
      return Number.isFinite(at) && at <= now.getTime() && !job.last_run_at;
    }
    if (job.next_run_at) {
      const at = Date.parse(job.next_run_at);
      if (Number.isFinite(at)) return at <= now.getTime();
    }
    if (job.schedule.kind === "cron") return cronMatches(job.schedule.expr, now) && !this.#ranThisMinute(job, now);
    const last = job.last_run_at ? Date.parse(job.last_run_at) : Number.NaN;
    return !Number.isFinite(last) || last + job.schedule.minutes * 60_000 <= now.getTime();
  }

  #ranThisMinute(job: CronJob, now: Date): boolean {
    if (!job.last_run_at) return false;
    const last = new Date(job.last_run_at);
    return Math.floor(last.getTime() / 60_000) === Math.floor(now.getTime() / 60_000);
  }

  /** Fires every due job once; returns the ids that ran. A tick already running is joined. */
  tick(): Promise<string[]> {
    if (!this.#ticking) {
      this.#ticking = this.#tick().finally(() => {
        this.#ticking = null;
      });
    }
    return this.#ticking;
  }

  async #tick(): Promise<string[]> {
    const now = this.#now();
    let jobs: CronJob[];
    try {
      jobs = this.listJobs();
    } catch (error) {
      console.error(`cron: can't read ${this.jobsPath}`, error);
      return [];
    }
    const fired: string[] = [];
    for (const job of jobs) {
      let due = false;
      try {
        due = this.#isDue(job, now);
      } catch (error) {
        console.error(`cron: job ${job.id} has a bad schedule`, error);
      }
      if (!due) continue;
      await this.runJob(job, now);
      fired.push(job.id);
    }
    return fired;
  }

  /** Runs one job now, delivers its output, and records how it went. */
  async runJob(job: CronJob, now = this.#now()): Promise<CronRunResult> {
    let result: CronRunResult;
    try {
      const scriptOutput = job.script ? await this.#runScript(job.script) : null;
      if (job.no_agent) {
        result = { text: scriptOutput ?? "", ok: true };
      } else {
        const prompt = [scriptOutput, job.prompt ?? ""].filter((part) => part !== null && part !== "").join("\n\n");
        result = await this.#run(job, prompt);
      }
    } catch (error) {
      result = { text: `Cron job "${job.name ?? job.id}" failed: ${error instanceof Error ? error.message : String(error)}`, ok: false };
    }

    const deliveryErrors: string[] = [];
    if (result.text.trim()) {
      for (const target of resolveDeliveryTargets(job, Object.keys(this.#deliverers))) {
        try {
          await this.#deliver(target, result.text, job, now);
        } catch (error) {
          deliveryErrors.push(`${target.platform}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }

    const finishedAt = this.#now();
    this.#update(job.id, (raw) => {
      const repeat = (raw.repeat && typeof raw.repeat === "object" ? raw.repeat : {}) as { times?: number | null; completed?: number | null };
      const completed = (repeat.completed ?? 0) + 1;
      raw.repeat = { ...repeat, completed };
      raw.last_run_at = iso(now);
      raw.last_status = result.ok ? "ok" : "error";
      raw.last_error = result.ok ? null : result.text;
      raw.last_delivery_error = deliveryErrors.length > 0 ? deliveryErrors.join("; ") : null;
      const next = nextRunAfter(job.schedule, job.schedule.kind === "interval" ? finishedAt : now);
      const exhausted = typeof repeat.times === "number" && completed >= repeat.times;
      if (next === null || exhausted) {
        raw.enabled = false;
        raw.state = "completed";
        raw.next_run_at = null;
      } else {
        raw.next_run_at = iso(next);
      }
    });
    return result;
  }

  async #deliver(target: DeliveryTarget, text: string, job: CronJob, now: Date): Promise<void> {
    if (target.platform === "local") {
      const dir = join(this.#profileHome, "cron", "output", job.id);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileSync(join(dir, `${iso(now).replaceAll(":", "-")}.md`), `${text}\n`, { mode: 0o600 });
      return;
    }
    const deliverer = this.#deliverers[target.platform];
    if (!deliverer) throw new Error(`${target.platform} isn't connected`);
    await deliverer(target, text, job);
  }

  async #runScript(script: string): Promise<string> {
    const path = join(this.#profileHome, "scripts", script);
    if (!existsSync(path)) throw new Error(`The job's script ${path} doesn't exist`);
    const ext = extname(path);
    const cmd = ext === ".py" ? ["python3", path] : ext === ".sh" ? ["bash", path] : [path];
    const proc = Bun.spawn(cmd, { cwd: this.#profileHome, stdout: "pipe", stderr: "pipe", timeout: SCRIPT_TIMEOUT_MS });
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    if (code !== 0) throw new Error(`${script} exited ${code}: ${stderr.trim().slice(-500)}`);
    return stdout.trim();
  }
}
