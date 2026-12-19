import type { NakoRuntime } from "../runtime.ts";

export type Delegation = {
  runtime: NakoRuntime;
  requester: string;
  teamWorkspace?: boolean;
  sessionId: string;
  eventId?: string;
  employeeEmail?: (recipient: string, signal: AbortSignal) => Promise<string>;
  financeMember?: (email: string, signal: AbortSignal) => Promise<boolean>;
  grant: { erp?: string[] };
  check: () => Promise<void>;
  checkWrite?: () => Promise<void>;
};
