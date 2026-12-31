# Custom modules

Keep an integration outside this repository by writing it as a custom module. Put it in `modules/<name>/` under the Nako home. Each module has a `module.json` and a program of its own, in any language. Nako starts the program and talks to it over stdin and stdout, one JSON message per line, in MCP's stdio format.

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
- It writes lines: `at X Y` whenever its 560-point square picture moves, also while it is dragged, `click` when clicked, and `bye` before it closes.
- With `chat`, a click opens the app in a small panel beside it, with an open chat of its own. **Chat with Nako** there is the program's own chat. In it Nako answers quick things right away and starts a thread for anything long, which posts its results back.
- With `chats`, it reads a line `chat {"id", "title", "status", "own"}` for each chat when it starts, and again when one changes. `status` is `working`, `needs you`, `done`, `failed` or null. `own` marks the chat in its panel.
- With `voice`, the app talks about messages sent from the panel or by voice while the module's `speak` switch is on: a few words once work starts, then the outcome or what is blocking it. A model words each line from the chat, and the reply itself is never read out. `voice_model` can name the preset that does it, else the chat's own model does. The voice is the ElevenLabs one in `voice_id`, with optional directions in `voice_delivery`, and uses the ElevenLabs key saved in Nako. Only the Windows app can play it. While it plays, the program reads `say N` lines, where N is how loud it is now from 0 to 100, and `quiet` when it ends.
- With `wake`, the Windows app listens for a phrase while the module's `wake` switch is on and dictation is ready. The module brings `wake.dll` and what it needs in `files`. The app hears the phrase on this computer and sends no sound before it. What you say next is transcribed by your server and sent to the module's own chat, so this needs `chat` too. When you say only the phrase and the `speak` switch is on, a short answer such as “Yeah, what's up?” plays first.
- `wake.dll` exports `wake_open(folder)`, which takes a UTF-8 path and returns 1 when ready, `wake_hear(samples, count)`, which takes 16 kHz 16-bit mono sound and returns 1 when the phrase was said, and `wake_close()`.
- Declare the settings you use in `settings`, with `speak` and `wake` as switches.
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
