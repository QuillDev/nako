import type { NakoRuntime } from "../runtime.ts";

export type Delegation = {
  runtime: NakoRuntime;
  requester: string;
  teamWorkspace?: boolean;
  sessionId: string;
  eventId?: string;
  grant: { code?: boolean; erp?: string[] };
  check: () => Promise<void>;
  checkWrite?: () => Promise<void>;
};
