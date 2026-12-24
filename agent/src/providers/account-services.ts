/** Sign-ins that modules supply for members' own accounts. Nako keeps the credentials and decides who may use them. */
import type { WorkLogin } from "./work-oauth.ts";

export type AccountGrant = { code: string; redirect_uri: string; code_verifier: string } | { refresh_token: string };

export type AccountService = {
  /** Shown to members, like "the ERP". */
  label: string;
  /** The `iss` a sign-in must come back with. */
  issuer: string;
  register(redirect: string): Promise<string>;
  authorization(clientId: string, redirect: string, state: string): { url: string; verifier: string };
  signIn(clientId: string, grant: AccountGrant): Promise<WorkLogin>;
  /** Signs in as an application instead of a person. */
  application?(credentials: { clientId: string; clientSecret: string }): Promise<WorkLogin>;
};

const services = new Map<string, AccountService>();

export function provideAccount(name: string, service: AccountService): void {
  services.set(name, service);
}

export function accountService(name: string): AccountService | undefined {
  return services.get(name);
}
