/** Tools that modules supply for a member's own connected account. Nako holds the login and checks access. */
import type { AppConfig, McpServerConfig } from "../../../../agent/src/config/index.ts";
import type { RegisteredTool } from "../../../../agent/src/tools/registry.ts";
import type { Delegation } from "./types.ts";

/** The service refused the member's login. Its message is safe to show them. */
export class ServiceReconnect extends Error {}

export type MemberLogin = {
  /** The member's current token, after checking the chat may still use it. */
  authorize(): Promise<string>;
  /** Drops a token the service rejected. */
  reject(token: string): Promise<void>;
};

export type MemberService = {
  /** Shared MCP servers a member's own account replaces, by name. */
  servers(config: AppConfig): string[];
  /** Whether another configured server reaches the same service. */
  matches(server: McpServerConfig): boolean;
  tools(ctx: Delegation, login: MemberLogin, config: AppConfig): RegisteredTool[];
};

const services = new Map<string, MemberService>();

export function provideMemberService(name: string, service: MemberService): void {
  services.set(name, service);
}

export const memberServices = () => [...services.keys()].toSorted();

export function memberService(name: string): MemberService | undefined {
  return services.get(name);
}
