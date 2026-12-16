import type { NakoRuntime } from "../runtime.ts";

export type Delegation = {
  runtime: NakoRuntime;
  requester: string;
  sessionId: string;
  grant: { code?: boolean; github?: unknown; erp?: string[] };
  check: () => Promise<void>;
  notify?: (message: string) => Promise<void>;
};
