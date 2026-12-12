import type { NakoModule } from "./api.ts";
import { discord } from "./discord/index.ts";
import { driveComments } from "./drive_comments/index.ts";
import { driveSync } from "./drive_sync/index.ts";
import { review } from "./review/index.ts";

/** Every module Nako ships. */
export const MODULES: readonly NakoModule[] = [review, driveComments, driveSync, discord];
