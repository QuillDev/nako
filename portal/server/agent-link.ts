/** The agent, as native routes call it: over the link the agent dials on loopback `/gateway` (flip.ts). */
export type AgentCall = (method: string, ...args: unknown[]) => Promise<unknown>;
export type AgentLink = { call: AgentCall; readonly online: boolean };
