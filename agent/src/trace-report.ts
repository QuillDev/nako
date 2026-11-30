/** Turns saved traces into answers: where a turn's time goes, which tools fail and why, and how long a task takes. */
import type { TurnSpanRow, TurnTraceRow } from "./db/schemas.ts";

/** Every millisecond of a turn lands in exactly one of these. */
export const PHASES = [
  "waiting behind an earlier turn",
  "nako setup",
  "starting the model",
  "model before its first token",
  "model writing",
  "tools the model's own CLI ran",
  "tools nako ran",
  "other",
] as const;
export type Phase = (typeof PHASES)[number];

const SETUP = new Set(["save user message", "load session", "tell turn started", "build prompt", "read chat settings", "check compaction", "load history", "tell turn finished"]);
const MODEL_START = new Set(["claude pick account", "claude spawn", "claude startup and replay", "agy open session"]);

export type Spread = { count: number; p50: number; p90: number; total: number };
export type ToolFailures = { tool: string; calls: number; failed: number; kinds: Record<string, number>; reasons: Array<{ reason: string; count: number }> };
export type TraceReport = {
  turns: number;
  turnTime: Spread;
  phases: Array<{ phase: Phase; total: number; share: number; perTurn: Spread }>;
  groups: Array<{ source: string; model: string; turn: Spread; firstToken: Spread }>;
  tools: ToolFailures[];
  tasks: Array<{ source: string; wall: Spread; working: Spread; turns: Spread }>;
};

export function spread(values: number[]): Spread {
  const sorted = values.toSorted((a, b) => a - b);
  const at = (p: number) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] ?? 0;
  return { count: sorted.length, p50: at(0.5), p90: at(0.9), total: sorted.reduce((n, v) => n + v, 0) };
}

export function groupBy<T, K>(items: T[], key: (item: T) => K): Map<K, T[]> {
  const out = new Map<K, T[]>();
  for (const item of items) {
    const list = out.get(key(item));
    if (list) list.push(item);
    else out.set(key(item), [item]);
  }
  return out;
}

/** Time covered by at least one of the spans: tools that ran side by side count once. */
function covered(spans: TurnSpanRow[]): number {
  let total = 0;
  let end = -Infinity;
  for (const s of spans.toSorted((a, b) => a.start_ms - b.start_ms)) {
    const stop = s.start_ms + s.duration_ms;
    if (stop <= end) continue;
    total += stop - Math.max(end, s.start_ms);
    end = stop;
  }
  return total;
}

function attrsOf(span: TurnSpanRow): Record<string, unknown> {
  return span.attrs ? (JSON.parse(span.attrs) as Record<string, unknown>) : {};
}

/** How one turn's time splits across the phases; they add up to the turn. */
export function phasesOf(turn: TurnTraceRow, spans: TurnSpanRow[]): Record<Phase, number> {
  const sum = (pick: (s: TurnSpanRow) => boolean) => spans.filter(pick).reduce((n, s) => n + s.duration_ms, 0);
  const tools = spans.filter((s) => s.name.startsWith("tool "));
  const inProvider = tools.filter((s) => attrsOf(s).inProvider === true);
  const rounds = sum((s) => s.name === "model round");
  const firstToken = sum((s) => s.name === "time to first token");
  const starting = Math.min(firstToken, sum((s) => MODEL_START.has(s.name)));
  const providerTools = Math.min(rounds - firstToken, covered(inProvider));
  const out: Record<Phase, number> = {
    "waiting behind an earlier turn": sum((s) => s.name === "wait for earlier turn"),
    "nako setup": sum((s) => SETUP.has(s.name)),
    "starting the model": starting,
    "model before its first token": firstToken - starting,
    "model writing": rounds - firstToken - providerTools,
    "tools the model's own CLI ran": providerTools,
    "tools nako ran": covered(tools.filter((s) => attrsOf(s).inProvider !== true)),
    other: 0,
  };
  out.other = Math.max(0, turn.duration_ms - Object.values(out).reduce((n, v) => n + v, 0));
  return out;
}

function toolFailures(spans: TurnSpanRow[]): ToolFailures[] {
  const byTool = new Map<string, ToolFailures & { seen: Map<string, number> }>();
  for (const s of spans) {
    if (!s.name.startsWith("tool ")) continue;
    const tool = s.name.slice(5);
    const row = byTool.get(tool) ?? { tool, calls: 0, failed: 0, kinds: {}, reasons: [], seen: new Map<string, number>() };
    const attrs = attrsOf(s);
    row.calls += 1;
    if (attrs.isError === true) {
      const kind = typeof attrs.errorKind === "string" ? attrs.errorKind : "unknown";
      row.failed += 1;
      row.kinds[kind] = (row.kinds[kind] ?? 0) + 1;
      // Ids, paths and numbers differ per call; the same failure should count as one reason.
      const reason = typeof attrs.error === "string" ? attrs.error.replaceAll(/\/[^\s"']+|\d+/g, "…") : "";
      if (reason) row.seen.set(reason, (row.seen.get(reason) ?? 0) + 1);
    }
    byTool.set(tool, row);
  }
  const rows: ToolFailures[] = [];
  for (const { seen, tool, calls, failed, kinds } of byTool.values()) {
    const reasons = [...seen].map(([reason, count]) => ({ reason, count })).toSorted((a, b) => b.count - a.count).slice(0, 3);
    rows.push({ tool, calls, failed, kinds, reasons });
  }
  return rows.toSorted((a, b) => b.failed - a.failed || b.calls - a.calls);
}

/** One stretch of a turn on its timeline, in milliseconds from the turn's start. */
export type TurnStep = { round: number; phase: Phase; start: number; ms: number; tool?: string; failed?: boolean; error?: string };

/** A turn as a timeline: each model round split into starting, thinking and writing, with every tool call on top. */
export function turnSteps(spans: TurnSpanRow[]): TurnStep[] {
  const steps: TurnStep[] = [];
  const inRound = groupBy(spans, (s) => s.round);
  for (const s of spans) {
    if (s.name === "wait for earlier turn" && s.duration_ms > 0) steps.push({ round: 0, phase: "waiting behind an earlier turn", start: s.start_ms, ms: s.duration_ms });
    if (s.name === "model round") {
      const own = inRound.get(s.round) ?? [];
      const firstToken = own.find((o) => o.name === "time to first token" && o.start_ms >= s.start_ms)?.duration_ms ?? 0;
      const starting = Math.min(firstToken, own.filter((o) => MODEL_START.has(o.name) && o.start_ms >= s.start_ms).reduce((n, o) => n + o.duration_ms, 0));
      steps.push({ round: s.round, phase: "starting the model", start: s.start_ms, ms: starting });
      steps.push({ round: s.round, phase: "model before its first token", start: s.start_ms + starting, ms: firstToken - starting });
      steps.push({ round: s.round, phase: "model writing", start: s.start_ms + firstToken, ms: s.duration_ms - firstToken });
    }
    if (s.name.startsWith("tool ")) {
      const attrs = attrsOf(s);
      steps.push({
        round: s.round, phase: attrs.inProvider === true ? "tools the model's own CLI ran" : "tools nako ran", start: s.start_ms, ms: s.duration_ms, tool: s.name.slice(5),
        ...(attrs.isError === true ? { failed: true, ...(typeof attrs.error === "string" ? { error: attrs.error } : {}) } : {}),
      });
    }
  }
  return steps.filter((step) => step.ms > 0).toSorted((a, b) => a.start - b.start);
}

/** A task is a turn someone or something asked for, plus the turns that only continue it (a process ending, a restart). */
function tasksOf(turns: TurnTraceRow[]): TraceReport["tasks"] {
  const open = new Map<string, { source: string; start: number; end: number; working: number; turns: number }>();
  const done: Array<{ source: string; start: number; end: number; working: number; turns: number }> = [];
  for (const t of turns.toSorted((a, b) => a.started_at - b.started_at)) {
    const end = t.started_at * 1000 + t.duration_ms;
    const current = open.get(t.session_id);
    if (current && (t.started_by === "process" || t.started_by === "resume")) {
      current.end = Math.max(current.end, end);
      current.working += t.duration_ms;
      current.turns += 1;
      continue;
    }
    const task = { source: t.source, start: t.started_at * 1000, end, working: t.duration_ms, turns: 1 };
    open.set(t.session_id, task);
    done.push(task);
  }
  const bySource = groupBy(done, (task) => task.source);
  return [...bySource.entries()]
    .map(([source, tasks]) => ({
      source,
      wall: spread(tasks.map((task) => task.end - task.start)),
      working: spread(tasks.map((task) => task.working)),
      turns: spread(tasks.map((task) => task.turns)),
    }))
    .toSorted((a, b) => b.wall.count - a.wall.count);
}

export function buildTraceReport(turns: TurnTraceRow[], spans: TurnSpanRow[]): TraceReport {
  const spansByTurn = groupBy(spans, (s) => s.turn_id);
  const perTurn = turns.map((turn) => phasesOf(turn, spansByTurn.get(turn.id) ?? []));
  const turnTime = spread(turns.map((t) => t.duration_ms));
  const groups = groupBy(turns.filter((t) => t.model), (t) => `${t.source}\0${t.model}`);
  return {
    turns: turns.length,
    turnTime,
    phases: PHASES.map((phase) => {
      const values = perTurn.map((p) => p[phase]);
      const total = values.reduce((n, v) => n + v, 0);
      return { phase, total, share: turnTime.total ? total / turnTime.total : 0, perTurn: spread(values) };
    }),
    groups: [...groups.values()]
      .map((group) => ({
        source: group[0]!.source,
        model: group[0]!.model!,
        turn: spread(group.map((t) => t.duration_ms)),
        // What the person waits for: from the turn starting to the model's first output.
        firstToken: spread(group.flatMap((t) => {
          const first = (spansByTurn.get(t.id) ?? []).filter((s) => s.name === "time to first token").toSorted((a, b) => a.start_ms - b.start_ms)[0];
          return first ? [first.start_ms + first.duration_ms] : [];
        })),
      }))
      .toSorted((a, b) => b.turn.count - a.turn.count),
    tools: toolFailures(spans),
    tasks: tasksOf(turns),
  };
}
