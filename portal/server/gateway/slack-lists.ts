import type { AppConfig } from "../../../agent/src/config/index.ts";
import type { TurnPolicy } from "../../../agent/src/agent/agent-context.ts";
import type { CronScheduler } from "./cron/scheduler.ts";
import type { CoreRuntime, SlackJudgeInput, TurnRequest } from "./runtime.ts";

// The job consumes the existing platform log, not the chat transcript. Never hand off on config alone.
async function intake(runtime: CoreRuntime, scheduler: CronScheduler | undefined, jobId: string, channel: string, user: string, ts: string) {
  const rows = await runtime.platformLog.message("slack", channel, ts).catch(() => []);
  if (!rows.some(row => row.kind === "message" && row.message_id === ts && row.user_id === user && row.text)) return "missing";
  try {
    const job = scheduler?.listJobs().find(candidate => candidate.id === jobId);
    if (job && job.enabled !== false && job.state !== "paused" && job.state !== "completed" && job.schedule.kind !== "once" &&
        job.last_status !== "error" && !job.failure_streak) return "active";
  } catch { /* An unreadable schedule can't confirm a handoff. */ }
  return "unavailable";
}

// Ambiguous wording, questions and mixed requests still get a normal chat decision.
function listOnly(text: string) {
  if (/[?？]|\b(?:why|how|when|what|where|who|which|tell|show|explain|send|give|check|also|can you|could you)\b/i.test(text)) return false;
  return text.trim().split(/\n+/).every(line => {
    const task = line.trim().replace(/^(?:please|pls)\s+/i, "");
    const command = task.replace(/[;,] (?:(?:right )?in the middle|at the (?:top|bottom))[.!]?$/i, "");
    return /^add .+ to (?:my|the|our|<@[UW][A-Z0-9]+>(?:'s)?) (?:to-?dos?|daily list|list)[.!]?$/i.test(command) ||
      /^(?:mark )?#?\d+(?:\.[a-z])?\s+(?:done|blocked)[.!]?$/i.test(task) ||
      (!/[;,]|[.!]\s|\b(?:and|then|but)\b/i.test(task) && /^(?:new task:? .+|rescope .+ to .+|[\w-]+ is done)[.!]?$/i.test(task));
  });
}

export async function listDecision(runtime: CoreRuntime, scheduler: CronScheduler | undefined, job: string, input: SlackJudgeInput) {
  const message = input.platformMessage;
  if (!message || !listOnly(message.text)) return null;
  if (await intake(runtime, scheduler, job, input.channel, input.userId, message.id) !== "active") {
    return { respond: true, reason: "unconfirmed daily list handoff" };
  }
  return { respond: false, reason: "daily list update in the updater's inbox" };
}

export async function listPolicy(runtime: CoreRuntime, scheduler: CronScheduler | undefined, config: AppConfig, turn: TurnRequest, policy: TurnPolicy) {
  if (turn.session.source !== "slack" || !turn.requesterId || !turn.platformMessage || turn.slackEvent?.draft) return policy;
  const channel = turn.session.chat_id?.split(":")[0] ?? "";
  const job = config.slack?.daily_list_jobs?.[channel];
  if (!job) return policy;
  const state = await intake(runtime, scheduler, job, channel, turn.requesterId, turn.platformMessage.id);
  const hint = [
    "Daily list edits here are requests to a separate updater, not actions for chat. Anyone here can request one. For those edits only: never edit or delegate, seek approval, refuse for missing tools or claim completion.",
    state === "active" ? "The current message is recorded for that updater. For list changes or status updates alone return exactly NO_REPLY even if tagged."
      : state === "missing" ? "For list edits, say you couldn't verify that the updater received the request."
      : "For list edits, say the request was recorded but the updater may be delayed.",
    "Answer any separate question addressed to you, including progress questions and questions alongside updates. A list entry isn't evidence of progress. If you can't verify progress, say so.",
  ].join(" ");
  if (policy.guest) policy.instructions = [policy.instructions, hint].filter(Boolean).join("\n\n");
  else policy.turnInstructions = [policy.turnInstructions, hint].filter(Boolean).join("\n\n");
  return policy;
}
