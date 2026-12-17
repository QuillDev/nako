import type { NakoRuntime } from "../runtime.ts";

export type Delegation = {
  runtime: NakoRuntime;
  requester: string;
  teamWorkspace?: boolean;
  sessionId: string;
  grant: { code?: boolean; github?: unknown; erp?: string[] };
  check: () => Promise<void>;
  checkWrite?: () => Promise<void>;
};
