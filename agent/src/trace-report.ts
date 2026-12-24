/** Turns saved traces into answers: where a turn's time goes, which tools fail and why, and how long a task takes. */
import { searchedSkill } from "./tools/skill-search.ts";
import type { TurnSpanRow, TurnTraceRow } from "./db/schemas.ts";

/** Every millisecond of a turn lands in exactly one of these. */
export const PHASES = [
  "waiting behind an earlier turn",
  "nako setup",
  "starting the model",
  "waiting for the model to answer",
  "model thinking",
  "model writing a tool call",
  "model writing text",
  // Turns traced before replies were timed part by part only have these two.
  "model before its first token",
  "model writing",
  "tools the model's own CLI ran",
  "sleeping or polling",
  "tools nako ran",
  "other",
] as const;
export type Phase = (typeof PHASES)[number];

const SETUP = new Set(["save user message", "load session", "tell turn started", "build prompt", "read chat settings", "check compaction", "load history", "tell turn finished"]);
const MODEL_START = new Set(["pick account", "claude pick account", "claude spawn", "claude startup and replay", "agy open session"]);

export type Spread = { count: number; p50: number; p90: number; total: number };
export type ToolFailures = { tool: string; calls: number; failed: number; kinds: Record<string, number>; reasons: Array<{ reason: string; count: number }> };
export type Waits = { on: string; calls: number; time: Spread };
export type TraceReport = {
  waits: Waits[];
  skillSearchTimeouts: Spread;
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

const BLOCKS: Record<string, Phase> = { "model thinking": "model thinking", "model tool call": "model writing a tool call", "model text": "model writing text" };

type Piece = { phase: Phase; start: number; ms: number; tool?: string };

function inside(round: TurnSpanRow, s: TurnSpanRow): boolean {
  return s !== round && s.round === round.round && s.start_ms >= round.start_ms - 1 && s.start_ms < round.start_ms + round.duration_ms + 1;
}

/** One model round cut into its parts in order, plus the time no part accounts for. */
function roundPieces(round: TurnSpanRow, spans: TurnSpanRow[]): { pieces: Piece[]; rest: number; restStart?: number } {
  const own = spans.filter((s) => inside(round, s));
  const total = (pick: (name: string) => boolean) => own.filter((s) => pick(s.name)).reduce((n, s) => n + s.duration_ms, 0);
  const firstToken = Math.min(round.duration_ms, total((name) => name === "time to first token"));
  const starting = Math.min(firstToken, total((name) => MODEL_START.has(name)));
  const pieces: Piece[] = [{ phase: "starting the model", start: round.start_ms, ms: starting }];
  const firstByte = own.find((s) => s.name === "model first byte");
  if (!firstByte) {
    pieces.push({ phase: "model before its first token", start: round.start_ms + starting, ms: firstToken - starting });
    return { pieces, rest: round.duration_ms - firstToken, restStart: round.start_ms + firstToken };
  }
  pieces.push({ phase: "waiting for the model to answer", start: round.start_ms + starting, ms: Math.max(0, firstByte.duration_ms - starting) });
  for (const s of own) {
    const phase = BLOCKS[s.name];
    const tool = attrsOf(s).tool;
    if (phase) pieces.push({ phase, start: s.start_ms, ms: s.duration_ms, ...(typeof tool === "string" ? { tool } : {}) });
  }
  return { pieces, rest: Math.max(0, round.duration_ms - pieces.reduce((n, piece) => n + piece.ms, 0)) };
}

function waitOf(span: TurnSpanRow): string | undefined {
  const on = attrsOf(span).waitingOn;
  return typeof on === "string" ? on : undefined;
}

/** How one turn's time splits across the phases; they add up to the turn. */
export function phasesOf(turn: TurnTraceRow, spans: TurnSpanRow[]): Record<Phase, number> {
  const out = Object.fromEntries(PHASES.map((phase) => [phase, 0])) as Record<Phase, number>;
  const sum = (pick: (s: TurnSpanRow) => boolean) => spans.filter(pick).reduce((n, s) => n + s.duration_ms, 0);
  out["waiting behind an earlier turn"] = sum((s) => s.name === "wait for earlier turn");
  out["nako setup"] = sum((s) => SETUP.has(s.name));
  const tools = spans.filter((s) => s.name.startsWith("tool "));
  for (const round of spans.filter((s) => s.name === "model round")) {
    const { pieces, rest } = roundPieces(round, spans);
    for (const piece of pieces) out[piece.phase] += piece.ms;
    const provider = Math.min(rest, covered(tools.filter((s) => attrsOf(s).inProvider === true && inside(round, s))));
    out["tools the model's own CLI ran"] += provider;
    out["model writing"] += rest - provider;
  }
  const ours = tools.filter((s) => attrsOf(s).inProvider !== true);
  out["sleeping or polling"] = covered(ours.filter((s) => waitOf(s)));
  out["tools nako ran"] = Math.max(0, covered(ours) - out["sleeping or polling"]);
  out.other = Math.max(0, turn.duration_ms - Object.values(out).reduce((n, v) => n + v, 0));
  return out;
}

/** One timed tool call with what it ran, flat enough to filter and sort. */
export type CallRow = {
  turn: number; session: string; at: number; round: number; tool: string; detail: string; ms: number; callId?: string;
  failed: boolean; errorKind?: string; error?: string; exitCode?: number; waitingOn?: string; timeoutS?: number; inProvider: boolean; resultChars?: number;
};

/** Every tool call of the given turns, slowest first. */
export function callRows(turns: TurnTraceRow[], spans: TurnSpanRow[]): CallRow[] {
  const byId = new Map(turns.map((t) => [t.id, t]));
  const rows: CallRow[] = [];
  for (const s of spans) {
    const turn = byId.get(s.turn_id);
    if (!turn || !s.name.startsWith("tool ")) continue;
    const a = attrsOf(s);
    const text = (key: string) => (typeof a[key] === "string" ? { [key]: a[key] as string } : {});
    const num = (key: string) => (typeof a[key] === "number" ? { [key]: a[key] as number } : {});
    rows.push({
      turn: turn.id, session: turn.session_id, at: turn.started_at + s.start_ms / 1000, round: s.round, tool: s.name.slice(5),
      detail: typeof a.detail === "string" ? a.detail : "", ms: s.duration_ms, failed: a.isError === true, inProvider: a.inProvider === true,
      ...text("callId"), ...text("errorKind"), ...text("error"), ...text("waitingOn"), ...num("exitCode"), ...num("timeoutS"), ...num("resultChars"),
    });
  }
  return rows.toSorted((x, y) => y.ms - x.ms);
}

export type CallGroup = { tool: string; shape: string; calls: number; failed: number; time: Spread };

/** The same command with different ids, paths and numbers is one shape. */
function shapeOf(detail: string): string {
  return detail.replaceAll(/\/[^\s"'|;&)]+|\b[0-9a-f]{7,}\b|\d+/g, "…").replaceAll(/\s+/g, " ").slice(0, 120);
}

/** Calls grouped by tool and command shape, most total time first. */
export function callGroups(rows: CallRow[]): CallGroup[] {
  const groups = groupBy(rows, (row) => `${row.tool}\0${shapeOf(row.detail)}`);
  return [...groups.values()]
    .map((list) => ({ tool: list[0]!.tool, shape: shapeOf(list[0]!.detail), calls: list.length, failed: list.filter((row) => row.failed).length, time: spread(list.map((row) => row.ms)) }))
    .toSorted((x, y) => y.time.total - x.time.total);
}

/** Calls that slept or polled, grouped by what they waited on. */
function waitsOf(spans: TurnSpanRow[]): Waits[] {
  const byKind = groupBy(spans.filter((s) => waitOf(s)), (s) => waitOf(s)!);
  return [...byKind].map(([on, calls]) => ({ on, calls: calls.length, time: spread(calls.map((s) => s.duration_ms)) })).toSorted((x, y) => y.time.total - x.time.total);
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
export type TurnStep = { round: number; phase: Phase; start: number; ms: number; tool?: string; waitingOn?: string; failed?: boolean; error?: string };

function toolStep(s: TurnSpanRow): TurnStep {
  const attrs = attrsOf(s);
  const waiting = waitOf(s);
  const phase: Phase = attrs.inProvider === true ? "tools the model's own CLI ran" : waiting ? "sleeping or polling" : "tools nako ran";
  return {
    round: s.round, phase, start: s.start_ms, ms: s.duration_ms, tool: s.name.slice(5), ...(waiting ? { waitingOn: waiting } : {}),
    ...(attrs.isError === true ? { failed: true, ...(typeof attrs.error === "string" ? { error: attrs.error } : {}) } : {}),
  };
}

/** A turn as a timeline: each model round split into its parts, with every tool call on top. */
export function turnSteps(spans: TurnSpanRow[]): TurnStep[] {
  const steps: TurnStep[] = [];
  for (const s of spans) {
    if (s.name === "wait for earlier turn") steps.push({ round: 0, phase: "waiting behind an earlier turn", start: s.start_ms, ms: s.duration_ms });
    if (s.name.startsWith("tool ")) steps.push(toolStep(s));
    if (s.name !== "model round") continue;
    const { pieces, rest, restStart } = roundPieces(s, spans);
    for (const piece of pieces) steps.push({ round: s.round, ...piece });
    if (restStart !== undefined) steps.push({ round: s.round, phase: "model writing", start: restStart, ms: rest });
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

/** Turns that reached the model or failed trying; a slash command answered on the spot is neither. */
export function timedTurns(turns: TurnTraceRow[]): TurnTraceRow[] {
  return turns.filter((turn) => turn.rounds > 0 || turn.outcome !== "success");
}

export function buildTraceReport(all: TurnTraceRow[], spans: TurnSpanRow[]): TraceReport {
  const turns = timedTurns(all);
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
    waits: waitsOf(spans),
    skillSearchTimeouts: spread(spans.flatMap((s) => {
      if (s.name !== "tool terminal") return [];
      const a = attrsOf(s);
      return a.errorKind === "timeout" && typeof a.detail === "string" && searchedSkill(a.detail) ? [s.duration_ms] : [];
    })),
    tasks: tasksOf(turns),
  };
}
