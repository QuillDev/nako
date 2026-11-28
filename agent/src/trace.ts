/** Per-turn timing: steps of a turn record spans, and the finished turn is saved for `nako-bun trace`. */
import { AsyncLocalStorage } from "node:async_hooks";

export type Attrs = Record<string, string | number | boolean>;

export type Span = {
  name: string;
  /** Model round the step belongs to; 0 is before the first round. */
  round: number;
  /** Milliseconds from the start of the turn. */
  start: number;
  duration: number;
  /** How many occurrences were folded into this row (database writes, portal frames). */
  count: number;
  /** The longest single occurrence when count > 1. */
  max?: number;
  attrs?: Attrs;
};

const LAG_SAMPLE_MS = 100;

export class TurnTrace {
  readonly startedAt = Date.now();
  readonly #origin = performance.now();
  readonly spans: Span[] = [];
  /** Turn-level facts the database keeps as columns (status, tokens, sizes). */
  readonly attrs: Attrs = {};
  round = 0;
  /** Set when a gateway worker ran the turn; the worker saves the trace instead. */
  handedOff = false;
  /** Worst event-loop stall seen during the turn: another turn's sync work blocks this one too. */
  maxLoopLag = 0;
  readonly #tallies = new Map<string, Span>();
  #lagTimer: ReturnType<typeof setInterval> | undefined;

  elapsed(): number {
    return performance.now() - this.#origin;
  }

  record(name: string, start: number, attrs?: Attrs): void {
    this.spans.push({ name, round: this.round, start, duration: this.elapsed() - start, count: 1, ...(attrs ? { attrs } : {}) });
  }

  add(name: string, start: number, ms: number): void {
    const key = `${this.round}:${name}`;
    let entry = this.#tallies.get(key);
    if (!entry) {
      entry = { name, round: this.round, start, duration: 0, count: 0, max: 0 };
      this.#tallies.set(key, entry);
      this.spans.push(entry);
    }
    entry.count += 1;
    entry.duration += ms;
    entry.max = Math.max(entry.max ?? 0, ms);
  }

  startLagProbe(): void {
    let expected = performance.now() + LAG_SAMPLE_MS;
    this.#lagTimer = setInterval(() => {
      const now = performance.now();
      this.maxLoopLag = Math.max(this.maxLoopLag, now - expected);
      expected = now + LAG_SAMPLE_MS;
    }, LAG_SAMPLE_MS);
    this.#lagTimer.unref?.();
  }

  stopLagProbe(): void {
    clearInterval(this.#lagTimer);
  }
}

const active = new AsyncLocalStorage<TurnTrace>();

export async function runTraced<T>(trace: TurnTrace, work: () => Promise<T>): Promise<T> {
  trace.startLagProbe();
  try {
    return await active.run(trace, work);
  } finally {
    trace.stopLagProbe();
  }
}

/** Sets turn-level facts on the running turn. */
export function annotate(attrs: Attrs): void {
  const trace = active.getStore();
  if (trace) Object.assign(trace.attrs, attrs);
}

/** Marks the running turn as run by a gateway worker, which records its own trace. */
export function handOff(): void {
  const trace = active.getStore();
  if (trace) trace.handedOff = true;
}

/** Marks the model round that later spans belong to. */
export function setRound(round: number): void {
  const trace = active.getStore();
  if (trace) trace.round = round;
}

/** Starts a span of the running turn; call the result to end it. Outside a turn it does nothing. */
export function startSpan(name: string, attrs?: Attrs): (extra?: Attrs) => void {
  const trace = active.getStore();
  if (!trace) return () => undefined;
  const start = trace.elapsed();
  let ended = false;
  return (extra) => {
    if (ended) return;
    ended = true;
    trace.record(name, start, attrs || extra ? { ...attrs, ...extra } : undefined);
  };
}

/** Records a step that just finished and took `durationMs`, for steps timed elsewhere. */
export function endedSpan(name: string, durationMs: number, attrs?: Attrs): void {
  const trace = active.getStore();
  if (trace) trace.spans.push({ name, round: trace.round, start: trace.elapsed() - durationMs, duration: durationMs, count: 1, ...(attrs ? { attrs } : {}) });
}

export async function span<T>(name: string, work: () => Promise<T> | T, attrs?: Attrs): Promise<T> {
  const end = startSpan(name, attrs);
  try {
    return await work();
  } finally {
    end();
  }
}

/** Starts one occurrence of a repeated step; call the result when it finishes. */
export function startTally(name: string): () => void {
  const trace = active.getStore();
  if (!trace) return () => undefined;
  const start = trace.elapsed();
  return () => trace.add(name, start, trace.elapsed() - start);
}

export async function tally<T>(name: string, work: () => Promise<T>): Promise<T> {
  const end = startTally(name);
  try {
    return await work();
  } finally {
    end();
  }
}
