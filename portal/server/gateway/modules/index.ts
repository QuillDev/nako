import type { NakoModule } from "./api.ts";
import { discord } from "./discord/index.ts";
import { driveComments } from "./drive_comments/index.ts";
import { driveSync } from "./drive_sync/index.ts";
import { erpSync } from "./erp_sync/index.ts";
import { review } from "./review/index.ts";
import { slack } from "./slack/index.ts";

/** Every module Nako ships. */
export const MODULES: readonly NakoModule[] = [review, driveComments, driveSync, erpSync, discord, slack];

/** The Slack connection `nako slack` posts, edits and downloads through, outside the gateway. */
export { SlackTransport, type SlackHost } from "./slack/transport.ts";
