const EXIT_OUTPUT_TAIL = 400;

function outputTail(output: unknown): string {
  if (typeof output !== "string") return "";
  const trimmed = output.trim();
  if (!trimmed) return "";
  return trimmed.length > EXIT_OUTPUT_TAIL ? `…${trimmed.slice(-EXIT_OUTPUT_TAIL)}` : trimmed;
}

/** Tool APIs can return a failure as data even when their promise resolves. */
export function toolFailure(name: string, value: unknown): string | null {
  if (typeof value === "string") return value.startsWith("Error: ") ? value : null;
  if (!value || typeof value !== "object") return null;
  const result = value as Record<string, unknown>;
  if (typeof result.error === "string" && result.error.trim()) return result.error;
  if (typeof result.exit_code === "number" && result.exit_code !== 0) {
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
