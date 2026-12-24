/** A Slack thread everyone in it shares: one session, with each message judged by its sender's permissions. */
import { createHash } from "node:crypto";
import { z } from "zod";
import type { TurnPolicy } from "../../../../agent/src/agent/agent-context.ts";
import type { AppConfig } from "../../../../agent/src/config/index.ts";
import { prompt } from "../../../../agent/src/prompts/index.ts";
import { AccessStore } from "../../../../agent/src/db/access.ts";
import { ChatBindings } from "../../../../agent/src/db/bindings.ts";
import { ConfigStore } from "../../../../agent/src/db/config.ts";
import type { NakoRuntime, TurnRequest } from "../runtime.ts";
import { personProfile } from "./people.ts";
import { workspaceInstructions } from "./policy.ts";

const Speakers = z.record(z.string(), z.string());

/** Everything about a person that decides what they may do here. */
async function fingerprint(runtime: NakoRuntime, config: AppConfig, user: string) {
  const access = new AccessStore(runtime.store);
  const lists = await Promise.all((["slack-users", "slack-blocked", "slack-admins"] as const).map(async list => (await access.get(list)).includes(user)));
  const owner = config.modules?.slack?.settings?.my_account === user;
  const { token, accounts } = await new ChatBindings(runtime.store).workIdentity("slack", user);
  const { slack } = config;
  const state = [lists, owner, !owner && [personProfile(config, "slack", user), token, accounts, slack?.coworker_access, slack?.profile_instructions]];
  return createHash("sha256").update(JSON.stringify(state)).digest("hex");
}

export async function sharedPolicy(runtime: NakoRuntime, { session, requesterId }: TurnRequest, config: AppConfig, policy: TurnPolicy): Promise<TurnPolicy> {
  const { store } = runtime;
  const key = `shared-speakers:${session.id}`;
  const speakers = Speakers.parse(JSON.parse(await store.getKv(key) ?? "{}"));
  const differs = async (known: Record<string, string>) => {
    const live = await new ConfigStore(store).get();
    for (const [user, saved] of Object.entries(known)) if (await fingerprint(runtime, live, user) !== saved) return true;
    return false;
  };
  const handoff = await differs(speakers) ? prompt(config, "shared_thread.changed") : undefined;
  const user = requesterId!;
  // Compare against what this turn was prepared with, so the turn that writes the note doesn't stop itself.
  const current = Object.fromEntries(await Promise.all([...new Set([...Object.keys(speakers), user])].map(async id => [id, await fingerprint(runtime, config, id)] as const)));
  if (!handoff) await store.setKv(key, JSON.stringify(current));
  const account = config.modules?.slack?.settings?.my_account;
  const owner = typeof account === "string" ? account : null;
  const shared = { owner, handoff, instructions: `${workspaceInstructions(runtime, config)}\n\n${prompt(config, "shared_thread.rules")}` };
  const changed = async () => await differs(current) || !!await policy.changed?.();
  // Every speaker gets the same text for a layer, so a new speaker adds only their own.
  const layers = policy.turnContext?.layers?.map(layer => ({ ...layer, text: runtime.vault().redact(layer.text) })) ?? [];
  if (policy.teamWorkspace || user !== owner) return { ...policy, shared, changed, turnContext: { ...policy.turnContext, layers } };
  const text = prompt(config, "shared_thread.owner", { user });
  return { ...policy, shared, changed, turnContext: { ...policy.turnContext, layers: [...layers, { key: `person:${user}`, text }] } };
}
