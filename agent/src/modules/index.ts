import type { NakoModule } from "./api.ts";
import { review } from "./review/index.ts";

/** Every module Nako ships. */
export const MODULES: readonly NakoModule[] = [review];
