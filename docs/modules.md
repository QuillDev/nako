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

## Modules for the Blood server

The Blood server doesn't load `index.ts`. There a module is a folder with a `module.json` and a program of its own, in any language. Nako starts the program and talks to it over stdin and stdout, one JSON message per line, in MCP's stdio format.

The program runs as you. It can read your files, logins and vault, and reach anything on this machine, so only install modules you trust. Nako sends a module only the secrets picked in its settings, but neither that nor `can` protects you from a hostile one.

```json
{
  "nako": 1,
  "title": "Weather",
  "version": "1.0.0",
  "run": ["./weather"],
  "can": ["images"],
  "settings": [
    { "key": "city", "label": "City", "kind": "text", "default": "Lisbon" },
    { "key": "api_key", "label": "API key", "kind": "secret", "optional": true }
  ],
  "tools": [{
    "name": "weather_map",
    "description": "Draws today's weather map.",
    "schema": { "type": "object", "properties": { "output_path": { "type": "string" } } },
    "timeout_s": 60,
    "file": { "answer": "path", "to": "output_path" }
  }]
}
```

- Settings take `optional`, `default`, `pattern`, `above`, `at_least`, `most`, and `why`, which replaces the message for a value that breaks a rule.
- A `list` setting can have `choices`: a list of `{id, label}`, or `"ask"`, and then Nako sends `nako/choices` with the setting's `key` and expects `{"choices": [...]}`.
- `can` lists what the module may ask of Nako: `images` (its tools hand over files), `store`, `timers`, `notify`, `post`, `log` and `channels`. Anything not listed is refused.
- A tool's name starts with the folder name and an underscore. Only your own chats can use it. `timeout_s` is 120 unless set, and at most 3600.
- After `initialize`, and again whenever a setting changes, Nako sends the request `nako/configure` with `settings`, `secrets` (values by setting key, without the ones not picked), `data` (a folder the module may keep files in) and `network` (`https`, `proxy`, `test_ca`). Don't connect over https while `https` is false. Answer `{}`, or an error whose message says why the settings can't be used.
- `tools/call` carries `nako/session`, `nako/cwd` and `nako/out` in `_meta`. Answer with one text part, which may hold a JSON object. `tools/list` is never asked.
- To hand over a file, write it in the `nako/out` folder and name it in the answer field the manifest gives. Nako moves it to `images/`, or to the path in the argument `to` names, and puts the final path in the answer. If that fails, the file is kept where it is.
- When a call is stopped or runs out of time, `notifications/cancelled` arrives. The module has 2 seconds to answer the call and say what happened.
- Nako sends a call once and never repeats it, also after a crash.

The module can send Nako these requests, each with an `id` of its own. Nako answers every one.

| Request | Does |
|---|---|
| `nako/store.get` `{key}`, `.set` `{key, value}`, `.delete` `{key}` | Its own saved values. `get` answers `{value}`, which is null when there is none |
| `nako/store.delete_if_equal` `{key, value}` | Answers `{deleted}` |
| `nako/store.list` `{prefix}` | Answers `{items: [{key, value}]}` |
| `nako/notify` `{key, text}` | Posts to your Notifications |
| `nako/post` `{key, target, text}` | Posts to a target like `slack:C123` or `portal:inbox` |
| `nako/log` `{event}` | Adds to the Gateway log under the module's name. An event has `kind`, `channel` and `message_id` |

- `notify` and `post` go out once for each `key`, so asking again after a crash is safe. Keys are remembered for 90 days.
- A post to Slack or Discord is saved before Nako answers and sent after. While the platform is off it is tried again for an hour. If Nako can't tell whether it arrived, it isn't sent again, and you get the text in Notifications.
- Timers go in the manifest: `"timers": [{ "name": "refresh", "every_s": 3600 }]`. Nako sends `nako/timer` with the `name`. The next one waits until the last is answered, and missed runs aren't made up.

### On your computers

A module can carry a program for your computers. Turning the module on lets your desktop apps offer it. Each computer then has its own switch, **On this computer** in Settings → Modules, which starts off. The app downloads the files from your server when you flip it, and again when they change.

```json
"client": {
  "programs": { "windows-x64": "nako.exe", "macos-arm64": "nako", "linux-x64": "nako" },
  "files": ["model.vrm"],
  "can": ["chat"]
}
```

- Put the files in the module's `client` folder. Only the names listed here are served, and only to you.
- A module with only a client part leaves out `run`, and then has no tools, timers, `can` or `service`.
- The program runs as you on that computer, so the same trust applies. It gets no login. Files are only downloaded over https, or from this machine.
- The app starts it in its folder with the argument `nako`, then the X and Y it was last at, if any. It must close when its input does.
- It writes lines: `at X Y` when its 560-point square picture was put somewhere, `click` when clicked, and `bye` before it closes.
- With `chat`, a click opens a panel beside it with a chat of its own.
- With `chats`, it reads a line `chat {"id", "title", "status", "own"}` for each chat when it starts, and again when one changes. `status` is `working`, `needs you`, `done`, `failed` or null. `own` marks the chat in its panel.
- Ignore lines you don't know, so newer apps can say more.

#### Channels

With `channels` in both `can` lists, the two programs can send each other messages. Nako carries them over the app's own connection without reading them, so they can be about anything. A channel is a name you choose, and `data` is text of up to 64 KB, such as JSON.

| Program | To send | What arrives |
|---|---|---|
| On your computer | the line `send {"channel", "data"}` | the line `message {"channel", "data"}` |
| On the server | the request `nako/send` `{channel, data, to}` | the notification `nako/message` `{channel, data, from}` |

- `from` is the number of the app window that sent it. Pass it as `to` to answer only that one. Leave `to` out to reach every computer that runs the module. Numbers change when an app reconnects.
- The program on your computer reads `linked` when the connection opens and `unlinked` when it closes. Ask for the current state on `linked`.
- Nothing is kept or repeated. A message is dropped when the other side isn't there, isn't ready or falls far behind, so ask again if an answer matters.
- Only your own apps can use them, and a module only ever reaches its own programs.

### Teammates' own accounts

A module can declare a service that teammates connect with their own account. Nako keeps the login and checks who may use it. The module gets a login only inside the request that needs it. Members can't connect one yet, because the Portal side isn't built.

```json
"service": {
  "label": "the wiki", "issuer": "https://wiki.example",
  "signs_in": true, "app_sign_in": false, "member_tools": true,
  "servers": ["records"], "matches": ["wiki.example", ".wiki.example"]
}
```

`servers` names the shared MCP servers a member's own account replaces. `matches` lists the hosts of other servers that reach the same service, and one starting with a dot covers subdomains too. The module can't be named `github` or `google`.

| Request | Answer |
|---|---|
| `nako/service.register` `{back}` | `{client}` |
| `nako/service.page` `{client, back, state}` | `{url, verifier}` |
| `nako/service.sign_in` `{client, grant}`, where `grant` is `{code, back, verifier}` or `{refresh}` | `{id, label, access, refresh, expires}`, with `expires` in milliseconds or null |
| `nako/service.application` `{client, secret}` | The same |
| `nako/service.tools` `{token}` | `{tools: [{name, server, description, schema, reads}]}` |
| `nako/service.call` `{token, name, arguments}` | Like `tools/call` |

- Answer with error code 401 when the service turns the login or sign-in down.
- A tool is named `mcp__<server>__<tool>`, with one of `servers`. One without `"reads": true` counts as changing something.
- `nako/event` in a call's `_meta` names the message behind it. Use it to refuse a repeat.
- Each request is sent once and never repeated.

A changed setting needs no restart. When `module.json` or a file named in `run` changes, Nako restarts just that module. If it then asks for more in `can` or for another secret, it waits until you turn it off and on. A module that stops by itself is started again. After five times in ten minutes Nako turns it off, says why in Settings and tells you in Notifications.

Modules run only on the server with `NAKO_BLOOD_BACKGROUND=1`. A module's environment has only `PATH`, `HOME` (the data folder), `LANG` and `TMPDIR`.
