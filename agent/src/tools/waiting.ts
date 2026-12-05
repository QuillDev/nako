/** Names what a tool call is waiting on, so a trace can show time spent sleeping apart from time spent working. */

const LOOP = /\b(while|until|for)\b[\s\S]*\bsleep \d/;
const FIXED_SLEEP = /(^|[;&|\n]\s*)sleep \d/;

/** Restrict automatic handoff to a single read-only watcher, not arbitrary scripts that mention it. */
export function standaloneWatch(command: string): boolean {
  const words = command.trim();
  if (!/^[\w ./=:@-]+$/.test(words)) return false;
  return /^gh +run +watch(?: |$)/.test(words) || (/^gh +pr +checks(?: |$)/.test(words) && /(?:^| )--watch(?: |$)/.test(words));
}

function shellWait(command: string): string | null {
  if (standaloneWatch(command) || /gh pr checks[^|;&]*--watch/.test(command)) return "ci watch";
  if (LOOP.test(command)) {
    if (/\bgh (pr|run|api)\b/.test(command)) return "poll: ci or review";
    if (/systemctl|journalctl/.test(command)) return "poll: systemd unit";
    if (/curl|nc -z|ss -l|pg_isready/.test(command)) return "poll: server or port";
    if (/pgrep|kill -0|\bps -/.test(command)) return "poll: process";
    return "poll: file or log";
  }
  return FIXED_SLEEP.test(command) ? "fixed sleep" : null;
}

/** What a call sleeps or polls on, or null when it is ordinary work. */
export function waitingOn(name: string, args: unknown): string | null {
  if (!args || typeof args !== "object") return null;
  const a = args as Record<string, unknown>;
  if (name === "terminal") return a.background === true || typeof a.command !== "string" ? null : shellWait(a.command);
  if (name === "process_manage") return a.action === "wait" ? "background job" : null;
  if (name === "tool_call" && Array.isArray(a.calls)) {
    for (const call of a.calls as Array<{ name?: unknown; arguments?: unknown }>) {
      const inner = typeof call?.name === "string" ? waitingOn(call.name, call.arguments) : null;
      if (inner) return inner;
    }
  }
  return null;
}
