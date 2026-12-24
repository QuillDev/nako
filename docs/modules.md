# Custom modules

Keep an integration outside this repository by writing it as a custom module. Nako loads each folder in `modules/` under the agent home (`~/.nako-bun/modules/<name>/index.ts`) when it starts. The folder can be a clone of a private repository with one folder per module.

Custom modules appear under **Custom** in Settings → Modules and start off. They run inside the gateway with all of its access, so only install code you trust. Their tools are available in the owner's chats and left out of teammates' chats, except the `member` tools below.

```ts
import type { NakoSdk } from "nako-sdk"; // types only, erased when it runs

export const sdk = 1;

export default ({ z, defineModule, defineTool }: NakoSdk) => defineModule({
  title: "Weather",
  settings: z.object({
    city: z.string().default("Lisbon").meta({ label: "City" }),
    api_key: z.string().optional().meta({ label: "API key", kind: "secret" }),
  }),
  tools: (ctx) => [defineTool({
    name: "weather_today",
    description: "Today's weather in the owner's city.",
    parameters: z.object({}),
    execute: async () => ({ city: ctx.settings.city }),
  })],
});
```

- The folder name is the module's name. Tool names start with it and an underscore.
- Use the `z` the SDK passes in. A setting's `kind` is `text`, `longtext`, `number`, `switch`, `list`, `secret` or `preset`. Every setting needs a default or `.optional()` so the module can be turned on.
- `ctx` has `home`, `settings`, `store`, `secret`, `notify` and `post`. An optional `start(ctx)` also gets `every(ms, handler)` for timers.
- `ctx.env(name)` reads `.env`. An optional `validate(ctx, config)` returns why the settings can't be used.
- Don't import Nako's code at runtime. For editor types, map `nako-sdk` to [`custom.ts`](../portal/server/gateway/modules/custom.ts) in the module repository's `tsconfig.json`.

## Connect a service

These optional parts let a module connect a whole service. `services` in the SDK has the helpers they need.

- `mcp(ctx, config, enabled)` connects an MCP server. Return only its name while the module is off.
- `account` lets members sign in with their own account. Nako stores the login and refreshes it.
- `member` gives a member tools for their own account and names the shared servers it replaces. Nako checks the chat's access before handing over the login.
- `documents(ctx, config)` keeps the service's documents searchable. Add `services.documentSettings` to the settings.

A module with member accounts can't be named `github` or `google`. Use its name as the prefix of its document ids, so members who connect their own account aren't shown the shared copies. Portal loads `account` in its own process, so restart Portal as well after changing it.

Restart Nako to pick up new or changed modules. An installed update restarts it too, and leaves the folder alone. A module that can't load, has a built-in module's name or was made for another SDK version stays off and shows the reason in Settings. The SDK version changes only when existing modules would break.
