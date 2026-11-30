const EXIT_OUTPUT_TAIL = 400;

function outputTail(output: unknown): string {
  if (typeof output !== "string") return "";
  const trimmed = output.trim();
  if (!trimmed) return "";
  return trimmed.length > EXIT_OUTPUT_TAIL ? `…${trimmed.slice(-EXIT_OUTPUT_TAIL)}` : trimmed;
}

export type FailureKind = "arguments" | "timeout" | "interrupted" | "exit" | "upstream" | "tool";
export type Failure = { kind: FailureKind; reason: string };

const REASON_LIMIT = 160;

/**
 * Why a failed call failed, so a trace can tell these apart: `arguments` a call the model formed badly,
 * `exit` a command or script that failed, `upstream` an outside service that refused or broke,
 * `timeout`, `interrupted`, and `tool` for an error the tool itself reported.
 */
export function failureOf(name: string, value: unknown): Failure | null {
  const reason = toolFailure(name, value);
  if (reason === null) return null;
  return { kind: kindOf(reason), reason: (reason.split("\n").find((line) => line.trim()) ?? "").trim().slice(0, REASON_LIMIT) };
}

function kindOf(reason: string): FailureKind {
  if (/Invalid arguments for |Unknown tool |is missing required argument|isn't available here|cannot be called through tool_call/.test(reason)) return "arguments";
  if (/^Error: (interrupted|stopped because Nako restarted)/.test(reason)) return "interrupted";
  if (/timed out/i.test(reason)) return "timeout";
  if (/Process exited with code|Traceback \(most recent call last\)/.test(reason)) return "exit";
  if (/MCP error|HTTP [45]\d\d|API error/.test(reason)) return "upstream";
  return "tool";
}

/** The same for a result that only exists as text (a tool the provider ran itself). */
export function failureOfText(name: string, content: string): Failure {
  let value: unknown = content;
  try { value = JSON.parse(content); } catch { /* Plain text. */ }
  return failureOf(name, value) ?? { kind: "tool", reason: (content.split("\n").find((line) => line.trim()) ?? "").trim().slice(0, REASON_LIMIT) };
}

/** Tool APIs can return a failure as data even when their promise resolves. */
export function toolFailure(name: string, value: unknown): string | null {
  if (typeof value === "string") return value.startsWith("Error: ") ? value : null;
  if (!value || typeof value !== "object") return null;
  const result = value as Record<string, unknown>;
  if (typeof result.error === "string" && result.error.trim()) return result.error;
  // A report on a background process: how the process ended is its content, the call itself worked.
  const processReport = typeof result.session_id === "string" && typeof result.status === "string";
  if (!processReport && typeof result.exit_code === "number" && result.exit_code !== 0) {
    const tail = outputTail(result.output);
    return tail ? `Process exited with code ${result.exit_code}\n${tail}` : `Process exited with code ${result.exit_code}`;
  }
  if (name === "tool_call" && Array.isArray(result.results)) {
    const failures = result.results.flatMap((item, index) => {
      const reason = toolFailure("", item);
      return reason ? [`Call ${index + 1}: ${reason}`] : [];
    });
    return failures.length ? failures.join("\n") : null;
  }
  return null;
}
