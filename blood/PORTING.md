# Porting Nako to Blood

Nako's server, agent and desktop app in Blood. `blood/release/release.sh` builds `develop` and publishes it as `blood-nightly`. Comparisons below refer to the retired TypeScript server and Rune clients, available at `d75c799d`. The [architecture](../docs/architecture.md) says which layer does what, and what is still missing.

- `server/`: the Portal API. `routes.blood` has the HTTP routes, `/ws` and the tick, `chats.blood` reads and edits chats, `hub.blood` holds live state, and `gateway.blood` is what it asks of the gateway. State in memory belongs to small services, one for each part, listed in `pieces.blood`. Put new state in one of those and not in `Realm`, because a changed field there recompiles most of the server. A service's operations only touch its own state, and never call another service, so its lock can be taken anywhere. State that has to change together is a room with one lock: `screens.blood` for desktops, computers and Dive, `speech.blood` for dictation and live voice. `Realm` is only the chat hub and its sockets. Never ask for a room or `Realm` inside a block of another. `local_agent.blood` runs turns with `agent/` in this process until the gateway port can.
- `desktop/`: the native window. `net.blood` talks to the server off the UI thread, `main.blood` holds the state changes, and `view.blood` draws.

## Rules

- Keep the public JSON in `server/contracts.blood` and `desktop/core/contracts.blood` compatible with installed clients.
- Run only against a copy of the data, on a free port, with test credentials. Never open the live database or call the live server.
- All native apps and the server use Blood's unaudited TLS 1.3. `NAKO_BLOOD_TEST_CA` is for loopback tests only. The server uses direct provider HTTPS only when `NAKO_BLOOD_HTTPS=1`, see TLS. Without that it dials `http://` only, and HTTPS goes through a local proxy.
- Tests of `nako-native/tls/` stay on this machine with made-up authorities.
- The server's main thread owns the database. Slow work runs in other tasks and reports back through channels.
- Only one server per home runs background work such as Slack, Discord and scheduled jobs. `NAKO_BLOOD_BACKGROUND=1` turns it on. That server holds `gateway-supervisor.lock` until it stops or hands over.
- `android/` runs `desktop/` on a phone, as `bot.nako.blood`. `android/build.sh` makes the APK. `nako-native/android-host/` owns the window, input, text and presentation. `android/host/` connects it and `phone/` to the Kotlin activity. `phone/` is what the app asks of the phone. `release/android.sh` publishes it to `blood-android-nightly`, where the app finds its updates. It has dictation, video and audio playback, but no alarms or calls yet. `AlertService` keeps a connection to the portal open for chat notifications, also while the app is closed.
- On Linux the system tray lives in `nako-native/platform/`. The desktop supplies the icon, labels and actions. Without a session bus it runs without a tray icon.
- `macos/` reads the installed bundle and replaces it on Update. `macos/build.sh` cross compiles an unsigned `Nako.app` on Linux. Apple silicon needs a signature before it runs, so use `codesign --force --sign -` on a local build. `release/macos.sh` signs it and publishes it to `blood-macos-nightly`, where the app finds its updates. Raw binaries have no update feed.
- On Windows, `nako-native/window/host/` owns the window and input. `nako-native/renderer/` draws with Vulkan or the CPU. `nako-native/desktop/` supplies dialogs, clipboard and theme. `nako-native/platform/` supplies audio, files, links and process operations. `desktop/` decides when to update and listen for the wake word. `windows/` binds the optional `wake.dll` and links the app resources. All Win32 calls are in Blood. `windows/build.sh` builds it as one `Nako.exe` with its icon, fonts and pictures inside. `release/windows.sh` publishes it to `blood-windows-nightly`, where the app finds its updates.
- Chat uses compressed picture thumbnails and first-frame video posters. Animated PNGs play in chat and the viewer. `nako.ui.Image` displays them. `nako.native.Images` places the original in the browser and composites visible frames on native windows. `desktop/movie.blood` serves authenticated byte ranges of video to Windows Media Foundation and Linux GStreamer through `nako-native/platform/`, and of video and audio to AVFoundation on Mac and the shared `nako.platform` player on Android. Android builds include `StreamHost` and the Media3 dependencies pinned in `android/media.sha256`. The player receives a byte source, never the server URL or login. Web uses the browser video element. Linux also decodes H.264 packets with libavcodec. These system libraries load on demand.
- Pin Blood 0.0.30.
- Run `bash scripts/setup.sh` from the repo root in each checkout and when the UI pins change. It checks out both submodules, fetches Blood packages and builds the verified SQLite source.
- Outside the pinned UI packages, only `sqlite/`, `rs256/`, `macos/`, `windows/` and `phone/` may call C. `agent/`, `gateway/`, `server/` and `compare/` also carry the FFI permission, because they or their tests open databases with it, but declare no symbols of their own.

## TLS

Use `nako_tls.open` for HTTP streams and `nako_tls.Link.open` for ws and wss. The native apps and server use `http.tls.Live` (TLS 1.3 only). The server holds the provider across browser tool calls until it closes the last tab at shutdown. HTTP request workers provide their own short-lived scope. The browser app still uses the browser's network stack.

Blood checks the chain, dates and host name against system roots, including Android's Conscrypt APEX or system directory and the native Windows and macOS trust stores. No plaintext or older TLS fallback. For loopback tests, `nako_tls.ExtraTestRoot(path)` adds one PEM certificate to the system roots and `nako_tls.Loopback` checks the connected socket before either handshake entry point. Never provide the former without the latter. Run `python3 tls_check/check.py --breaks` in `nako-native/tls/` for the isolated connection checks.

The updater uses Blood's `std.crypto` to check both minisign signatures, over the BLAKE2b digest and over the signature and trusted comment. Only the server needs OpenSSL 3 or newer (`libssl-dev` on Linux or Homebrew OpenSSL under `/opt/homebrew` on Apple silicon). `rs256/` uses libcrypto for RSA passkeys and app JWTs until Blood supports PKCS#1 v1.5 signing. No traffic goes through it.

`NAKO_BLOOD_HTTPS=1` lets the server reach providers over https itself: chat turns, usage and resets, and model lists. It also covers links the agent opens with `vision_analyze` and `web_extract`, and `web_search`. It is off by default, only that exact value turns it on, and nothing may turn it on by itself. Turning it on for a real home is Quill's decision. A provider proxy is still used when one is set. `NAKO_BLOOD_TEST_CA` names one more authority for tests, and provider requests then refuse any host but this machine. Members' custom providers don't use https yet.

The same setting covers MCP servers with their sign-ins, Slack, Discord, an https `cdp_url` and the live voice of Dive calls:

- Tokens for Slack and Discord go only to a proxy on this machine or to exactly the platform's own address (`may_carry`). Their sockets open only there or at a host under `slack.com` or `discord.gg` on port 443 (`may_open_socket`). A proxy is still used when one is set.
- With https and background work on, an enabled Slack or Discord module connects without a proxy. A missing token then only leaves it off, with a line in the log. With a proxy it stops the server.
- An MCP login follows no redirect to another server, and the setting is checked before every address.
- With `NAKO_BLOOD_TEST_CA` set, Slack and Discord connect only through a proxy.

Run `python3 compare/https_links.py <server binary>` and, for the live voice, `compare/dive_voice.py` after changing this. They use the services' real names in a sandbox with no network.

Links the agent opens (`agent/tools/links.blood`) carry no cookie, and no login except one written in the address itself. A search service's key goes only to that service. Unlike provider requests they follow redirects, as the TypeScript does, and the setting is checked again at every one, so an http link can't lead to https while it is off. Neither version keeps these links away from private addresses. Run `python3 compare/links.py <server binary>` after changing them.

`web_search` and `web_extract` (`agent/tools/web.blood`, `page.blood`) need https turned on for Brave, Tavily, DuckDuckGo and most pages. Differences from the TypeScript:

- A redirect to another host loses the Brave key. The TypeScript passes it on.
- Keys in `.env` are read for each search, not once at startup.
- A downloaded PDF is deleted once it is read. The TypeScript leaves it in the scratch folder.
- An impossible character code or a broken escape in a page is kept or replaced. The TypeScript fails the whole page or search.
- An answer over 256 MB is refused, and a failed connection is worded differently.

Run `python3 compare/https.py <server binary>` after changing any of this. It uses the providers' real names in a sandbox with no network, with made-up logins and authorities, and also checks that no redirect is followed.

## Read-only

`NAKO_BLOOD_READ_ONLY=1` serves an existing home without changing it. SQLite opens both databases for reading, every changing route answers 403, and no turn, MCP server, Slack, Discord, login renewal or request delivery runs. It doesn't start when a database lacks something the server would add. SQLite still updates the `-shm` files, as any reader does.

## Shared home

`NAKO_SHARED_HOME=1`, in the environment or the home's `.env`, enables turn claims when servers share a home. Set it for all of them. It is off by default.

- A server claims a chat before it starts a turn there: a `kv` row `turn-claim:["account","source","chat id"]` holding `server`, `token` and `expires` in milliseconds. A claim lasts 20 seconds and is renewed every 5. After a crash the other server waits for it to run out. Every save checks the claim first, so a server that lost its chat saves nothing more there.
- Each server writes `servers/<server id>.json` in the home with `server`, `pid`, `port`, `token` and `claims`. The other one uses it to pass on messages, stops, send-now and approval answers with `POST /call` (`join`, `sendNow`, `answer`, `asks`). One of the first three with no clear answer within 10 seconds is reported as unconfirmed and never sent again.
- Blood refuses to start a turn beside a live Nako on that home that doesn't claim chats. With the setting off, it refuses beside any live Nako. It writes its `servers/` file either way, with `claims` 0 when off.
- Portal, Slack and Discord chats are claimed. Scheduled jobs aren't: only the server with the home's lock starts them.
- Between Blood servers the lock moves while they run (`server/handover.blood`). The next one takes all new traffic (`servers/serving`) and names itself in the `kv` row `blood:handover` as soon as it answers. Slack and Discord follow through the row `blood:listener`, and the lock once the old one's jobs are over. Run `python3 compare/handover.py <server binary>` after changing it.
- Each server shows the owner's open approvals from the other and can answer them. Once a second it calls `asks` on the servers holding one of the owner's Portal chats. Nothing is stored. Only the first answer counts. No clear reply keeps what is shown until the claim runs out. Members' chats are never listed.
- Each server checks the saved MCP list once a second and reads `.env` for provider keys on use. Only MCP servers whose own settings changed stop or start, once per process.

Known limits:

- Shells, background jobs and to-do lists live in the server that made them. The other server doesn't show them or say they exist.

Run this after changing claims, `server/peers.blood`, `server/peer_asks.blood` or `server/local_agent.blood`:

- `python3 compare/shared_members.py <server binary>` checks that members get the same answers with the setting on as off, and never act as the owner. Its second server is a pretend one.

## Settings

- Modules: this server lists and saves every shipped module's settings, but runs only Slack, Discord, the Drive comment channel, document sync, the ERP, Desktops, Dive, images, sound and pull request reviews. With background work off, the main Nako runs the modules and picks up saved settings by itself. A folder in the home's `modules/` with a `module.json` is a custom module with its own program (`server/module_manifest.blood`, `server/module_run.blood`, `docs/modules.md`). It runs only with background work on, and each one holds a thread. What a program asks of Nako is in `server/module_asks.blood`. Run `python3 compare/modules.py <server binary>` and `compare/module_asks.py` after changing any of that. A folder with only an `index.ts` is TypeScript, so it is listed but can't be changed here. The owner's `erp` folder isn't listed, because the ERP is built in.
- Looking up a Slack or Discord account goes through the same local proxies as the connectors. When a module is turned on or off, or its account or picked tokens change, or Reconnect is pressed in Settings, `run_slack` and `run_discord` close the connection, end its turns and only then connect again (`Seat` in `gateway/connectors.blood`). Tokens are vault secrets picked in the module. Without a pick they come from `.env`. Changing a secret's value or `.env` doesn't reconnect by itself. The front reads the pick from the database for each connection, and `/news/<platform>/again` makes it connect again without dropping what it holds. Differences: the old connection's workers must be over first, so connecting again can take a few seconds. Turns of the old connection end. The TypeScript lets them run on: it then refuses a Slack teammate's answer, but still posts a Discord one while its person has access. Messages taken just as a connection ends go to the next one, which checks access again for the new account, and are dropped when the module is off. The TypeScript goes on with them under the old connection. One a worker had already begun, but whose turn hadn't started, is dropped here. A platform this server can reach keeps its threads while its module is off, so it can be turned on later.
- On a shared home, a program using a member's Claude or Antigravity login holds a shared lock on `<login folder>.lock`, and removing the login needs it alone. Both servers lock the same bytes. With the setting off, no lock file is made and each server checks only its own programs, with `ClaudePool.hold` here. Before members can send messages here, their turns must take both. A program that outlives a crashed server is no longer protected.
- Usage: ChatGPT, Grok, Claude resets, OpenRouter and ElevenLabs are asked through `NAKO_BLOOD_PROVIDER_PROXY`. Besides the providers' own names it needs `/chatgpt` for `https://chatgpt.com/backend-api`, `/grok-usage` for `https://cli-chat-proxy.grok.com/v1` and `/elevenlabs` for `https://api.elevenlabs.io`. Without the proxy or `NAKO_BLOOD_HTTPS=1` those sections say usage couldn't be read.
- Reading replies aloud asks ElevenLabs the same way. Clips are kept in `voice/` beside the portal database, named after the text, the voice and how it talks. The direction, stability and similarity are set under Settings > Modules > Voice replies.
- Refreshing model lists asks every connected provider. Through the proxy, Fireworks' list also needs `/fireworks-account` for `https://api.fireworks.ai/v1/accounts/fireworks`. A provider that can't be asked or read keeps its saved list, and the answer doesn't say so, as in the TypeScript. A refused refresh saves nothing.
- Blood's HTTP client puts its own name before the `User-Agent` these requests set.
- A read-only server doesn't run `claude` or `agy` for usage, since they may renew the login they use.
- A reset spends something real. Test it only with fakes.
- Custom providers: only an http:// address, the owner's saved https:// one through the provider proxy, any https:// one of the owner's with `NAKO_BLOOD_HTTPS=1` and no proxy, or a member's public one with `NAKO_BLOOD_HTTPS=1`, is asked for its models here. Any other https:// address needs a model ID typed in, and the refusal says so. The TypeScript asks it.
- A member's custom provider must be a public https:// address, and works only with `NAKO_BLOOD_HTTPS=1`. It is always dialed directly, also when a provider proxy is set, because a proxy would look the name up again unchecked. `PublicHosts` in `agent/model/custom.blood` looks the name up once, refuses it if any address isn't public, and the connection goes only to those. Use it for anything else that dials an address a member gave. Errors keep only the status, since the page could echo the key. An address with only IPv6 can't be reached, because Blood's http client dials IPv4 only.
- Provider sign-in runs the provider's own command (`claude`, `codex` or `agy`), which connects by itself, so it doesn't need the proxy. Test it only with fake commands first on PATH and made-up logins. Attempts live in memory, so one started here can only be finished here, and a restart ends it.
- Other windows are told once about the owner's finished sign-in. The TypeScript repeats it when the code is answered and on every look at a finished one.
- Other windows are also told once about each provider key or custom provider change, where the TypeScript tells them twice.
- When a Slack account in the module settings is refused, nothing is saved. The TypeScript has already saved the account's label by then.
- Error wording differs for a body that isn't JSON, an unknown speed, names that are too long, and a damaged vault entry. An encoded slash in a name gets a plain 400, and an unknown address a 404 where the TypeScript may say 405.
- Refusals carry `cache-control: no-store`.
- A file a chat showed opens for 30 seconds from links that name another row, as in the TypeScript. Here the message is read again each time, so it stops at once when the message changes or the chat is deleted. The TypeScript can serve it until the 30 seconds end.
- A new chat's name comes from a model call on the same workers as turns, which the TypeScript runs on its own. With the smallest crew (4 workers), several new chats at once can delay other chats' tool calls. Its 30 seconds start when the call is queued, so on a busy server a chat can stay unnamed.
- Temporary chats idle for a day are first looked for right at startup, then every ten minutes. The TypeScript waits ten minutes or for the Portal to connect.
- Help requests an earlier release saved only as a receipt are brought into the inbox once, at startup, and only with background work on. The TypeScript does it when the inbox is first read.

## Connected accounts

`server/work.blood` and `server/work_oauth.blood` connect a member's own GitHub, ERP and Google logins. Through the proxy they need `/github` for `https://api.github.com`, `/erp` for the ERP module's API URL, `/google-oauth` for `https://oauth2.googleapis.com` and `/google-openid` for `https://openidconnect.googleapis.com`.

- Renewal tokens work once, so both servers take the same SQLite lock beside the member's folder before using a login. A read-only server never renews.
- Attempts live in memory, so one started here can only be finished here.
- A turn never holds a login. `agent/tools/work_env.blood` asks for it at each command, and `lend_login` in `server/work_erp.blood` checks the sender again before reading it. ERP tools use it only inside `ask_erp`.
- A member's GitHub and ERP logins replace the shared ones, also when they can't be read. Google sits beside the shared accounts.
- The owner has an account id of their own (`portal:owner-account`), which holds only their connected logins. Their own Portal chats have `account_id` `owner`, and Nako's have `default`. The owner reaches both (`is_owners` in `agent/db/sessions.blood`), and saved settings and claims keep the `default` name for both (`key_account`), so a chat can move between them. `server/owner_chats.blood` moves the older ones once, in one transaction, as soon as no other server runs on the home. Until then new chats stay under `default` too, because releases before this one can't open the owner's. Going back to such a release needs `account_id` set back to `default` first. The owner's passkeys, settings and secrets are still under `default`. Their logins sit beside the shared ones (`WorkContext.beside`), and the shared login stands in for one that can't be read.
- `gateway/erp_write.blood` builds the same keys as the TypeScript, so neither server repeats an ERP change the other sent. Change both together.
- A private Google chat opens as active while its login is saved. Whether Google still takes it is only asked when a message is sent. The TypeScript asks on opening.

## Comment watch, push key and release

- Google Drive document sync (`server/doc_sync.blood`, `doc_pull.blood`, `doc_store.blood`, `doc_chunks.blood`, `doc_slides.blood`) runs only with background work on, on a spare thread, and waits for one if none is free. It writes the TypeScript's own store and takes its lock, so either server can go on from the other's. Its place in Drive's changes is in the store's `index.sqlite`, apart from the comment channel's. It only reads from Google. Through the provider proxy it also needs `/google-docs`, `/google-sheets` and `/google-export` for `https://docs.googleapis.com`, `https://sheets.googleapis.com` and `https://docs.google.com`. Differences: a file over 256 MB fails, where the TypeScript has no limit, it runs inside the server instead of in a process of its own, and `api_calls` isn't in `sync.log`. Test it only against a pretend Google and a store in a temporary folder.
- ERP document sync (`server/erp_docs.blood`, `erp_login.blood`) runs while the ERP module and its document switch are on, only with background work on. It takes turns with the Drive sync, and writes the same store under the same lock, so either server can go on from the other's. It only reads documents from the ERP. The login is the module's application id and secret, else `NAKO_ERP_TOKEN`, else the one saved for the ERP's MCP server, never a teammate's. Both servers share the application's token in `erp-application.token`. The saved login is renewed and replaced only through `renew_named` and `save_rotated` in `agent/mcp/manager.blood`, which take turns with everything else that changes it. Through the proxy it needs `/erp` for the ERP module's API URL, and no other ERP address works there. Difference: an answer that isn't a list of documents fails the pass, where the TypeScript reads it as an empty list and removes every ERP document. Test it only against a pretend ERP, with made-up documents and logins and a store in a temporary folder.
- The ERP's shared MCP server belongs to the ERP module once it has settings (`module_servers` in `server/modules.blood`). With the application's id and secret, every request carries only the application's token (`agent/mcp/application.blood`), to `/erp-gpt/mcp` at the module's own address, and never an older entry's login or headers. Document sync uses the same token and file. A request refused with 401 is sent once more with a new token, writes included, as in the TypeScript. Without the secrets the older entry is used. While the module or its tools are off there is no such server. Settings > MCP servers neither lists nor changes it.
- Members use their own ERP login only while the module is on and its tools aren't off, checked when the tools are listed and at every call. Their writes are never repeated after a 401.
- The owner's `modules/erp` folder is the main Nako's copy of this module, so it isn't listed here. Run `python3 compare/erp_tools.py <server binary>` and `python3 compare/erp_https.py <server binary>` after changing any of this.
- `server/drive_watch.blood` keeps the list of watched Drive files. With background work on, this server checks them, and otherwise the main Nako does. Unlike the TypeScript, every new comment on a watched file, or on one Nako's own Google app made, goes to the judge without naming her. An ask that names her on any other file goes to that file's chat and starts watching it. The connected Google account may always ask. Others need their email or domain in the module's `allowed_emails`, checked against the author's verified emails (`server/drive_authors.blood`). Those come from Google's activity record and company directory, with a login of their own in `google_tokens/drive-activity.json`. Someone outside the directory needs their own address on the list. Each account is saved as a Drive user under `drive:user:` (`gateway/drive_people.blood`) and belongs to the person it is linked to by `google_id`, or whose `google_email` it has. The chat is told who that is. The owner links or unlinks it in Settings > Users, which is saved on the Drive user and wins over a profile. It changes no permissions. Without that login the author's name is matched to the file's sharing list, and an outsider whose name Google hides there then blocks everyone but the connected account. Anyone else's ask becomes a link for the owner. Each file has one chat for everyone who comments on it (`gateway/drive_sender.blood`), with the shared default permissions and nobody's own logins. A request starts a turn at once or joins the running one, and the oldest is done first (`gateway/drive_flow.blood`). Each request gets a "taking a look" reply at once, which its answer replaces, or which is removed if the request is closed without one. The turn answers each request with `answer_comment`. The module's `extra_rules` are added to its instructions. Tools that only work outside the file are off, but the rule to change nothing else through `terminal` or `execute_code` is only in the `drive.place` prompt. A chat the owner chose for a file still gets the owner's own comments. Requests and answers are saved, so a restart loses neither. The proxy takes Google's events off their queue (`server/front_drive.blood`) and acknowledges each once a server saved it. Run `python3 compare/drive_comments.py <server binary>` after changing any of this. Adding one asks Google for its name with the owner's login, which through the proxy needs `/google-apis` for `https://www.googleapis.com` as well as `/google-oauth`. A login file that names another address to renew at is refused, where the TypeScript would use it.
- `server/push_key.blood` reads `vapid.pem` beside `portal.db`, and makes one only when there is none.
- `server/push.blood` sends the owner's alerts to subscribed browsers, on spare threads, only with `NAKO_BLOOD_HTTPS=1`. It always dials the push service directly, also when a provider proxy is set. `NAKO_BLOOD_CONTACT` is the TypeScript's `contact` setting: when Blood takes over a home, copy the value from that home's Portal config. The server whose hub raised an alert sends it, so two servers on a home don't both send one. Neither server records what it sent: a crash can lose an alert, and so can stopping this server while one waits. A chat open on the other server can still alert, because neither knows what the other's windows show. A subscription names no account, so a browser the owner subscribed keeps getting the owner's alerts when a member uses it later, on both servers. Never log a subscription's address or keys: the address alone lets anyone push to it. Test it only with a pretend push service, made-up subscriptions and a made-up key.
- An ended snooze is reported only by the server whose update ended it. The TypeScript does the same from `Report an ended snooze from only one of two servers on a home` on. An older one can still report a snooze this server ended.
- `server/release.blood` runs the installed release's `install.sh --check` and asks again when an owner confirms an update. An installed Blood server starts `nako-server-update.service`. The legacy fallback starts `nako-update.service` only when this server isn't doing background work. Test only with a pretend `systemctl`, local releases and a made-up home.
- `hub.connected` on `/ws` tells owners this server's own version: the `VERSION` file beside its program, else `OWN_VERSION` in `server/release.blood`. Members get null. The Blood release status also reads beside the running program, since traffic can switch before `current` moves. Its `apps` list names the builds staged with that version.
- `/api/gateway/restart` (`server/restart.blood`) restarts only this server, with the command in `NAKO_BLOOD_RESTART`, once no turn, scheduled job or background command runs here. Unset means it isn't available. There is no rolling handover. The command runs without a shell and in its own session, but systemd still kills it with the service's other processes, so under systemd use `systemctl --user restart --no-block <unit>`. The plan is kept per port and never shares the TypeScript's key. It also waits until no computer is shared, listed without its name or its owner's, and no computer can start sharing between the last look and the command. They can again if the command fails or no new server comes up within five minutes. Stopping the service in any other way ends sharing at once. A Dive call on a hosted desktop doesn't hold a restart up. Test it only with a pretend command.

## Pull request reviews

`server/review_run.blood` runs the review module, with background work on: GitHub's webhook, the checks of watched pull requests and the three tools. `review_rules.blood` decides who may have a review and what a thread hears. `review_desk.blood` keeps the TypeScript's own rows, `review_github.blood` reads GitHub with the login of the `gh` command. Nothing here writes to GitHub. Differences from the TypeScript:

- Checks run on a spare thread and wait for one if none is free.
- A request is sent a second time only if its turn failed before any model answered. This server notes that in `never_started:<session>`. It also reads the turn's saved timings, whichever server wrote them, but only when the message falls inside that turn. The TypeScript doesn't read this server's note, so it never repeats a request that failed here.
- Slack replies are read through `NAKO_BLOOD_SLACK_API`, or over https when that is turned on. With neither, each check of a watch that waits for one counts as failed, and the owner hears of it after three.
- A redirect, as for a renamed repository, is followed up to five times and only to GitHub itself. The TypeScript follows one to another host too, without the login.

Run `python3 compare/reviews.py <server binary>` and `compare/reviews_https.py` after changing it. They use a pretend GitHub, Slack and `gh`.

## Teammates' turns

- A work setting changed while a team workspace member's Portal turn or worker runs doesn't end it. It goes on under the new setting at its next step, as in the TypeScript. For any other member the turn ends, also as there.
- A member who loses access while a reply is written never gets that reply. The turn ends with "The chat could not complete this request." The TypeScript saves the late reply. This is intended.
- Worker briefs, returned findings and ended commands waiting for their chat are saved when the server stops (`keep_queue` in `gateway/slack_resume.blood`, `keep_portal_work` in `server/portal_resume.blood`). Each is a message in its chat, saved together with the `resume_turn:` record that starts one turn there, so either server can go on with it. A chat has one record. In a shared thread the later person's replaces an earlier one's, and the owner's never replaces a teammate's. Only a normal stop saves them: a crash still loses what waited. In Portal only a server with background work on saves them.

- A Slack or Discord chat can move to a fresh thread (`gateway/slack_moves.blood`). Access is checked again first, and the message that started the old turn no longer counts as an instruction in the new one. Scheduled jobs never move, as in the TypeScript, which lists `thread_handoff` for them but does nothing with it.
- In a shared Slack thread (`gateway/shared_thread.blood`), an ended background command reaches the owner's turn only when that turn is known to have started it. The TypeScript treats any unmarked command there as the owner's. This is intended.
- Slack and Discord turns that a restart cuts off go on afterwards (`gateway/slack_resume.blood`), under what the person may do then. The saved record has the TypeScript's shape and key. Work of someone who lost access is dropped with a line in the log.
- A stop waits for running work first (`server/drain.blood`), as the TypeScript's drain does. A turn is saved after its current tools, a reply without tools is finished and sent, and a running scheduled job finishes. A job that comes due meanwhile waits for the next start, and one a running turn asks for still runs. A Slack or Discord message taken in during the stop is saved and answered after the next start. A second signal, or `NAKO_DRAIN_TIMEOUT_S` (half an hour by default), ends what still runs. Under systemd, `TimeoutStopSec` must be longer than that. With background work off nothing can be saved for later, so the first signal stops at once.
- Portal turns go on the same way (`server/portal_resume.blood`), the owner's and members', and a TypeScript Nako picks up the ones saved here. A record waits while its chat is busy. A turn on a shared computer never goes on after a restart, on either server, and that is intended: it needs a new message from the person and a computer they share now, and a restart ends both. They can share it again, which starts a new chat.

## Searching chats and docs

`search_context` builds an empty database in memory for each search and attaches the real ones read-only. SQLite stops it after 30 seconds. Differences from the TypeScript:

- SQLite itself refuses ATTACH, DETACH and PRAGMA, and the shared docs have an unguessable name for people with their own ERP login. The TypeScript only checks the words, so a quoted `'docs'.'chunks'` or `'pragma_database_list'` gets past it there.
- The narrow search for Slack and Discord people without team access isn't ported. In the TypeScript nothing seems to reach it: a guest without team access gets either no turn or only `request_code_change`.
- Code change requests in Slack draft channels (`gateway/draft_*.blood`) use the TypeScript's kv rows and log stamps, so either server can go on with the other's questions and sees its drafts.
  - `draft_rules.blood` decides who may ask, `draft_calls.blood` asks the settings and Slack again, `draft_github.blood` gets the token and opens the PR, and `draft_author.blood` runs the private model.
  - Slack is asked again before every private model call. The TypeScript checks only the settings there.
  - A thread gets one draft. Once it is claimed nothing is retried, even after a crash.
  - GitHub is reached through the provider proxy's `/github` path, or over https if that is allowed.
  - Run `python3 compare/drafts.py <server binary>` after changing this, where there is no network. Never test against the real GitHub.
- `find_my_slack_thread` (`gateway/thread_links.blood`) gives people named in `slack.thread_links` links to their own messages in one other private channel.
  - Slack and the settings are asked before a link is given, and again before every post, file and reaction of a turn that was given one.
  - In a shared thread that check stays when someone else speaks next. A refusal says why, where the TypeScript's error is empty.
- A cut through an emoji drops it instead of leaving half.

- Sending files to Slack needs a second local proxy, `NAKO_BLOOD_SLACK_FILES`, for `https://files.slack.com`. Uploads never carry the bot's token. Downloads do, because Slack requires it. Without it a tool's message with a file is refused, and an answer says a file couldn't be attached. Discord files use the Discord proxy. A tool's message that names a missing file isn't sent, where the TypeScript posts the line as text. This is intended. A scheduled job's output in a teammate's Slack chat or a shared thread goes out without files, as in the TypeScript. In a teammate's Discord chat it goes out with them, also as there. A job's output or a notice whose file is missing or can't be read still goes out, with a note instead of the file's line. The TypeScript shows the line, or fails the whole delivery when the file can't be read.
- Reading files people send uses that same Slack proxy, and `NAKO_BLOOD_DISCORD_FILES` for `https://cdn.discordapp.com`. No token goes to Discord's. Files from any other address aren't read. Redirects are refused. The message says how many files couldn't be read, where the TypeScript drops a teammate's silently and fails the owner's whole message. This is intended. A teammate's image that can't be redrawn counts as unread instead of refusing the message, and redrawing needs ImageMagick. Discord teammates get the same limit of 10 files and 25 MiB as Slack ones. A request for the owner's help is refused while one of its files is unread.
- `slack_file_download` adds a short random prefix to the saved name, so a second file with the same name doesn't replace the first as it does in the TypeScript. It needs the Slack files proxy too.

## Running code

`execute_code` (`agent/tools/code.blood`, `code_workers.blood`) keeps one Python and one Bun process per chat. Differences from the TypeScript:

- Bun comes from PATH or `~/.bun/bin`. Without it, only Python code runs.
- Code never sees this server's `NAKO_BLOOD_` settings.
- Each tool call from code takes a spare thread. With none left they run one at a time.
- At the time limit, commands the code was waiting for end too. The TypeScript lets them go on. A web page or MCP call can't be cut short, so the result waits for it to finish.
- Code that calls `execute_code` through `tool_call` is refused at once. The TypeScript waits for the time limit.
- A process started with a connected account's logins is replaced once those logins change.

Run `python3 compare/code.py <server binary>` after changing it.

## Browser tools

`browser_exec` and `browser_vault` run on `execute_code`'s processes (`agent/tools/browser.blood`), with a DevTools connection per named session (`agent/tools/chrome.blood`). `server/own_tools.blood` decides who may drive a desktop. Differences from the TypeScript:

- An https:// `cdp_url` needs `NAKO_BLOOD_HTTPS=1`, and no Chrome is started for it.
- With no spare thread, helpers run one at a time. A script waiting on a dialog then holds up the call that would close it until the time limit.
- At the time limit, helpers the code was waiting for end too.
- A desktop held for a private sign-in is refused to everyone here, also to the chat that asked for the sign-in.
- Where the mouse went on a desktop is told only to a Dive call there that Nako has taken over, for its viewer to show.
- People with connected accounts get a Chrome and profile of their own for each session, as in the TypeScript.
- Chrome is asked to quit when the server stops, and killed after three seconds.

Two servers on one home share the Chrome at `cdp_url`. The one that started it closes it.

Run `python3 compare/browser.py <server binary>` after changing it. It starts its own Chrome with a throwaway profile. Never point it at a real one.

## Computer use

`computer_use` (`agent/tools/computer.blood`) hands each action to `cua-driver`, found through `CUA_DRIVER_PATH`, PATH or a tools folder. The driver's daemon must be running. To try the real driver, give it its own `Xvfb`, `HOME` and `XDG_RUNTIME_DIR`, never the person's own screen.

## Renewing the ChatGPT and Grok logins

`agent/model/renew.blood` renews the logins in `auth.json`, the owner's or a member's own, five minutes before they expire or after a provider refuses one. Through the proxy it needs `/openai-auth` for `https://auth.openai.com` and `/grok-auth` for `https://auth.x.ai`.

Grok (`agent/model/grok.blood`) uses a SuperGrok or X Premium+ subscription, not an API key. Nako asks xAI for the sign-in code itself, and each home keeps one Grok login.

The owner's Portal chats run Grok in Grok Build (`agent/model/grok_native.blood`), through `grok agent stdio` from the unified CLI (`https://x.ai/cli/unified/install.sh`, version 2 or later), with the saved login and a home of its own in `cache/grok-native`. `/native off` sends a chat to xAI's API instead. Team chats, scheduled jobs and chat titles always use the API, because Grok Build can act on this machine. Test it only with a fake `grok` and made-up logins.

- Each renewal token works once. A renewal in a copied home signs the real one out, so use only made-up logins in tests. A read-only server never renews.
- On a shared home, both servers hold `auth.json.renew` while a login is renewed and `auth.json.lock` while the file is changed. They lock the bytes SQLite locks for `BEGIN EXCLUSIVE`, because Bun can't take a plain `flock`. Change both sides together.
- A TypeScript without `NAKO_SHARED_HOME=1` takes neither lock, so it and Blood can still send the same token at the same moment. The one refused waits two seconds for the other's saved login, and a save made between Blood's last read and its rename is lost.
- Run `python3 compare/renew.py <server binary>` against the pretend login service after changing it.

## Making images

`image_generate` (`agent/model/image.blood`) is offered while the image module is on. ChatGPT is asked through the provider proxy or over https, and Antigravity through its own `agy` command.

- Run `python3 compare/image.py <server binary>` after changing it. It uses a pretend ChatGPT and a pretend `agy`. Keep the real `agy` off the test's PATH, or it runs once the pretend one is removed.

## Making sounds

`sound_generate` (`agent/model/sound.blood`) makes effects, ambience and original instrumental music, not speech. Sound generation is on by default. Settings > Modules > Sound generation has the same **Use first** order as images. The tool picks the first registered provider in that order, defaulting to OpenAI Sound (currently the only one). It never switches providers after submitting a request. The server needs HTTPS, `codex` on its PATH, a ChatGPT login in Codex and the Sound (`audiogen`) plugin enabled. It calls the plugin directly, without a model turn or API key. Give it a prompt and 0.1 to 180 seconds in tenths. It returns a new WAV in `sounds/` or at `output_path` and keeps continuation data private.

## The proxy

`nako front` is the proxy, run by `nako-front.service`. `NAKO_BLOOD_FRONT_PORT` turns it on for both it and the server. Without it the server holds its own Slack and Discord connections.

- `gateway/front.blood` numbers what arrives. The server asks for what is held, confirms it, and only then acts on it. `server/front.blood` has the routes and passes webhooks on until the server takes them.
- Updates don't restart it, so a change to it only takes effect when `nako-front.service` is restarted. That loses what it holds.
- The rolling installer sets `NAKO_BLOOD_SLOT` to a positive instance number. That server binds its own loopback ports and records them in `servers/slot-<number>`. Match them against `servers/serving` to identify the active instance. Legacy instances `a` and `b` use `8771 8772` and `8773 8774`. Run `python3 compare/install_pair.py <server binary>` to check overlapping installs offline.
- `NAKO_BLOOD_FRONT_PORTAL_PORT` opens a second port that passes the Portal's connections on to the server byte for byte (`server/relay.blood`). Point the web server there, or give it the server's usual port and the server another one with `NAKO_BLOOD_SERVE_PORT`. `NAKO_BLOOD_FRONT_LOCAL_PORT` and `NAKO_BLOOD_SERVE_LOCAL_PORT` do the same for the private API. The proxy sends connections to the ports in the home's `servers/serving`.
- Run `python3 compare/front.py <server binary>` after changing it, and `compare/relay.py` for the Portal's port. The first restarts and kills the server while made-up messages arrive.

## Private local API

`NAKO_BLOOD_LOCAL_PORT` opens a second port on 127.0.0.1 for scripts and the agent's own tools, like the TypeScript's port+1. It is off by default and on a read-only server.

- Anyone holding its token has full owner access. The token is in `local-token` beside `portal.db`. A missing one is made, and one that is there is never changed. The server refuses to start if the file is empty or readable by other users, or if the port is taken.
- `local-url` tells the agent's tools where the API is. It is written once the port is open, and only if it is missing. `NAKO_BLOOD_LOCAL_URL=1`, off by default and meant only for the switch from the TypeScript, replaces another address too, unless something still answers there. The TypeScript takes the file back when it starts.
- `server/local_port.blood` checks the token and passes each request to the main port, which does the work. The `/local/` routes there answer 404 to anything but the main port's own token.
- `/wake` rings phones connected to this server. With background work off and no phone here it refuses, because phones wait at the main Nako.
- `/gateway` and `/front/handover` answer 409. The TypeScript's agent process then waits and tries again, and its installer restarts its own service. The folder an installer posts is never read.
- Run `python3 compare/local_api.py <server binary>` after changing this, where there is no network.

## Desktops and computers

- Hosted desktops use the TypeScript's files, locks and systemd units, so both servers can manage the same ones. Tests must put a fake `systemctl` and `grim` first on PATH, with a made-up `HOME`, `XDG_RUNTIME_DIR` and `port_base`. Never test on a real desktop.
- Chats' desktops are stopped after `desktops.idle_minutes` without use, and deleted once their chat ended or was archived (`server/desktop_reaper.blood`), only while background work is on. With `NAKO_BLOOD_EXTENSION` set, the thread that loads Nakopass does it. Otherwise each pass takes a spare thread, and one that finds none is tried again ten seconds later. A desktop whose chat isn't in the database is left alone, where the TypeScript deletes it, because a server on a copied home would otherwise delete real ones. Never try this with a real desktops folder in the settings.
- A viewer here ends when the main Nako takes a desktop private, and has to be opened again.
- `with_private_desktop` (`server/desktop_hold.blood`) takes a desktop private while this server signs in on it. Its viewers pause and come back afterwards. Those that stream video get a slow preview meanwhile (`server/desktop_watch.blood`), kept in memory only. It takes a spare thread, and without one they are only told that Nako signs in. If the hold is lost or this server dies, the desktop stays private until it is restarted. Its tests use a made-up home and a pretend `privacy` helper.
- `browser_sign_in` and `browser_register_passkey` (`server/sign_in_tools.blood`, `sign_in.blood`, `sign_in_passkeys.blood`, `sign_in_browser.blood`) are for owner chats only. The scripts in `sign_in_pages.blood` are the TypeScript's own, so change them there first. A Dive chat is refused until Dive has handed it that desktop. Test only against pages on this machine, never a real site.
- `nakopass_link_app` (`server/login_apps.blood`) adds or removes a saved login's `androidapp://` link, for owner chats only. It must never take a website, because those decide where a password may be filled.
- The Android app can ask to keep its unlock (`server/kept_unlocks.blood`). It has no expiry and lasts through restarts, because the phone holds the token behind a fingerprint. Only a hash of the token is saved. Locking or a new master password ends it. Chrome's unlocks stay in memory.
- A hosted desktop's Nakopass uses a `desk_` token kept in its folder (`server/desktop_tokens.blood`). It opens only suggestions, filling and signing with a passkey, and only while that desktop runs and has the owner's mark. Those requests go to a worker, because checking runs `systemctl`. `server/nakopass_loader.blood` loads the extension from `NAKO_BLOOD_EXTENSION`, the full path of `extensions/nako-passkeys`, and only while background work is on, or two servers would keep changing its address. It skips a desktop that is private or held. The token is part of a script Chrome runs, so never log what Chrome answers there.
- RSA passkeys are signed by OpenSSL through `rs256/rsa.blood`, which checks the whole key first. Without a desktop's token that runs on the main thread: about 40 ms at 2048 bits, and 4 seconds at 8192, when nothing else is answered.
- The `desktop` tool (`server/desktop_tool.blood`) is offered while the Desktops module is on. A desktop held for a private sign-in is refused to every chat here. One the owner opens is marked for their Nakopass. Check it with `python3 compare/desktop.py <server binary>`, which uses a pretend `systemctl` and `grim`.
- Previews can differ from the TypeScript's by a shade, because the two resizers round differently.
- Personal computers can be paired, shared, viewed, driven, stopped and forgotten here (`server/machines.blood`, `server/machine_viewer.blood`). Pairings are in the shared database, but who is connected is kept in each server's memory, so a computer connected to the main Nako reads as offline here.
- A watcher can hand the computer to Nako (`server/machine_nako.blood`). Her chat has only `machine_desktop`, and `machine_terminal` when the computer offers it. It takes only what its signed-in person types while they share it, and any click or key of theirs takes the computer back. Claude and Antigravity subscriptions can't drive one. `localDive` is true only for the owner, with Desktops and Dive both on and both helper programs installed. A call's report is kept only in the log of a call that has one.
- Dive's session (`server/dive_session.blood`, `server/dive_nako.blood`) and Nako's `skydive_control` and `skydive_report` work from a personal computer's viewer (`server/dive_viewer.blood`), for typed goals and for spoken calls, where only Dive hears the owner. Only the owner's own words start a turn with their tools: what they type, and on a hosted desktop's call also what they say. Anyone the microphone picks up there counts as the owner, as in the TypeScript. Dive's own words get a separate turn that can only look, read skills, search and advise Dive. A brief or correction for a thread is saved in the TypeScript's outbox first and sent at once. With background work off it is sent first and saved only when it couldn't go, so the main Nako never sends the same one. A crash before that send loses the brief, where the TypeScript would have saved it. One that couldn't go is tried again every minute by the server that does the background work, and after an hour the owner's inbox gets it.
- On a hosted desktop (`server/dive_desk.blood`) Freefall runs on that desktop's own display and drives it by itself. It takes typed goals, spoken calls and guided calls, where the owner talks to Nako and she leads. When Dive hands over, its program ends first. Then Nako gets a turn with the owner's tools, but only if the owner typed or said the request and it is still the last thing they said. `has_dive_desktop` lets that one session use that one desktop until her turn is over, the owner cancels or the call stops. Then a new program starts with what is left to do. If the owner answered her during a takeover, a second handoff for the same request is refused and Dive goes on, where the TypeScript pauses Dive and starts a turn with only the four driver tools. This is intended. Her other tools aren't rechecked against the takeover before each call, because cancel and stop end her turn. When her chat moves to a fresh thread, `move_dive` gives the desktop to that thread and works out again, from the call as it is then, what her next turn may do. Her pointer is shown for what she does through `browser_exec`. In a call Nako leads only she hears the owner. She tells Dive what to do, or takes the desktop within her own turn, which a turn started by Dive's words can't do. The TypeScript has no such check. A viewer whose client left keeps the desktop while Dive or Nako is still working, and the next one to open it gets the same call. When this server takes the desktop private for a sign-in, Dive's program stops. Once a viewer has the desktop back, a new one starts and is told only how the sign-in went. What the owner types or says meanwhile is dropped, unless Nako drives. When the main Nako takes the desktop private, the call ends. Test it only with a pretend Freefall, display and home. While no Dive runs, `add_dive_chat` still names the desktop's chat, only to the open viewer with that ticket. Once that chat is deleted it is no longer named, where the TypeScript names it until it restarts. A desktop without a `DESK_ID` must have been listed or opened on this server first.
- Dictation is transcribed while it is recorded (`server/live_speech.blood`). The app posts 16 kHz mono PCM to `/api/dictation/live/{id}?at=<bytes>`. `done=1` answers the final words, and `keep=1` stores the rest before the recording is sent as a message with `live=<id>`. Filler words are removed by Hex 3's `dev cleanup-eval`, as Blood Hex has that only on macOS. It needs Hex 3.9.1 at `~/.local/share/hex/cleanup/hex` and its model in `~/.local/share/hex/models/cleanup-v3`. Without them the words stay as heard.
- The sound of a call (`server/dive_sound.blood`) runs on the call's second spare thread. The owner's words are cut into sentences (`dive_hear.blood`), transcribed by Hex (`server/dictation.blood` prefers `blood-hex` and falls back to Hex 3) and sent as if typed. What Nako says (`dive_voice.blood`) goes to ElevenLabs when the owner set a voice and key, through the provider proxy's `/elevenlabs` path or over https if that is allowed, and else to the voice in ffmpeg. She goes quiet when the owner talks over her (`dive_ear.blood`). Differences: while a clip is transcribed no new sound of hers comes in, the last words before a logged call ends aren't kept, and nothing says so when the built-in voice fails. Test only with a pretend Hex, ElevenLabs and microphone.
- Live Voice hears speech as it comes (`server/listener.blood`) through `nako-listen` (`listen/`), a small program beside the server that runs Parakeet with transcribe.cpp. Build it with `bash listen/build.sh <folder of the server binary>`. Without it, with another dictation model, or when it falls 3 seconds behind, whole clips go to Hex as before.
- A call has the computer only while its viewer holds its lease, so whatever ends the viewer, its sharing or either sign-in ends the call. Each call needs two spare threads, and says the server is busy without them. `server/dive_run.blood` runs `freefall-rtc`, and `server/dive_signal.blood` runs `freefall-signal`, the only one told where the Codex login is. Test both with pretend programs in a made-up `HOME`, never the real ones. Helpers on a relative PATH entry are ignored.

## The `nako` command

The server binary handles `secret`, `cron list`, `cron pause`, `cron resume` and Slack `post`, `edit`, `delete` and `download` (`server/cli.blood`). The installed launcher may still dispatch other commands to an existing TypeScript installation. A Blood server package alone does not include that fallback.

Port the commands still in use (sessions, trace, status, auth, access, configuration, docs, desktops, Dive logs, Slack backfill and running a job) before removing the old installation. Do not start the old gateway to run them. The previous CLI and its comparisons are in Git at `d75c799d`.

Keep the fallback pointed at the same database: it reads `NAKO_DATABASE_URL`, then the home's `database-target`, then `state.db`. Blood uses `NAKO_BLOOD_DB`. Do not run a legacy command against a new home: its one-time upgrades can change module settings. Concurrent legacy `access add` calls can lose a name.

## Checks

Run `blood check` while editing. Finish with `blood lint`, one `blood test` and a build of the affected binaries. Keep Blood tests pure. Exercise each changed route or screen against a sandbox.

Search and the errors page have half of the `readers` threads to themselves, less the one that runs them, so one search at a time on the smallest server. Each request runs with its own read-only connection. Up to 256 run or wait their turn, and past that they answer 503. The app sends a search for every letter typed, so they must wait rather than fail. Run `python3 compare/long_reads.py <server binary>` after changing either. `threads.py` also runs it with few threads, where a missing queue shows.

Turns use the owner's own providers through `NAKO_BLOOD_PROVIDER_PROXY`, an http:// address on this machine that maps `/<provider>` to that provider's HTTPS base address. Set `NAKO_BLOOD_MODEL_URL` and `NAKO_BLOOD_MODEL` instead to run every turn on one test model.

A Claude subscription runs the `claude` command on PATH with the home's own logins, without the proxy. Test it only with a fake `claude` and made-up logins.

`compare/server.py` drives a built server with a scripted model and made-up data. Run it after changing turns, tools or `local_agent.blood`.

`desktop/` owns screens, messages and app behavior. Use `nako.ui` and the kit for controls and layout. Adapt to screen size, phone input and available features, not the OS. Use `nako.native` for windows and device services. It selects the renderer host and platform tools. The Android activity supplies `nako.native.Mobile`; desktop uses `Mobile.Absent`. All native targets share one `nako-native` checkout, which pins `nako-ui`, `nako-platform` and `nako-renderer`. Initialize the full tree with `bash scripts/setup.sh` at the repository root. The platform hosts are workspace members so they can call the native APIs. Android draws through the same renderer with Vulkan or, without a working driver, the CPU. Web uses the `nako-native` WebAssembly host for drawing, input and scheduling. The app supplies authentication, networking and app-specific imports. Settings > Appearance picks between the renderers the device offers. Windows restarts the app to change it.

Build from `blood/` with `blood build desktop -o "$sandbox/Nako"` and run it in the isolated environment described in [development](../docs/development.md). On Linux install the development packages for Wayland, XCB, xkbcommon, FreeType, HarfBuzz and Fontconfig, and a Vulkan driver. No desktop wgpu library is required. The Linux host can copy CPU frames to X11 or Wayland if Vulkan is unavailable. Windows uses the Win32 host and Vulkan.

On Apple silicon the app uses AppKit, CoreText and Metal. It needs Xcode command line tools. This is a local build, not a signed Mac release. Use drag and drop for attachments. The file picker, clipboard images, calls, dictation, tray, system theme tracking and desktop updates aren't available there yet.
