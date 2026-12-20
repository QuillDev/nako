<p align="center">
  <img src="assets/banner.png" alt="nako" width="100%">
</p>

<p align="center">
  i remember what you tell me, write down what i learn, and answer on web, desktop, android, slack and discord.
</p>

---

## install

**macos / linux**

```bash
curl -fsSL https://nako.bot/install.sh | bash
```

that installs the newest stable release. for nightly (every merge to develop), add `--nightly`:

```bash
curl -fsSL https://nako.bot/install.sh | bash -s -- --nightly
```

rerun either one any time to update; it remembers the channel. it also sets up nako to run in the background. when a newer build is out, an update button shows by nako's version in the portal.

**windows (powershell)**

```powershell
iex (irm https://nako.bot/install.ps1)
```

for nightly on windows:

```powershell
& ([scriptblock]::Create((irm https://nako.bot/install.ps1))) -Nightly
```

dev setup and rolling releases live in [docs/development.md](docs/development.md).

## teammate access

invited users and admins can connect their own chat providers in Portal under settings → providers. each person has their own sign-ins, API keys, custom providers, model choices, presets and favorites. personal custom providers require a public HTTPS endpoint. personal Antigravity chat requires Linux and agy 1.5.32 or newer and runs without tools. credentials are stored on the host, so only sign in on a host you trust. revoking access disconnects that person's providers. connecting a model doesn't grant any new permissions.

for new chats without a personal setup, Portal can use an explicitly configured shared HTTP API model (primary or fallback), never the owner's personal subscription. disconnecting a subscription won't move its chats to the shared model. the service pays for shared calls. use a provider approved for the data you share and set usage limits there.

Portal roles alone do not give the agent access to other people’s chats. the owner can search member conversations. in a shared workspace, the agent uses the owner’s search access for permitted work, regardless of the member’s role.

to also chat in Slack or Discord, DM `!link` to the agent there. enter the single-use code in Portal → Settings → Connected accounts within 10 minutes. only enter a code you requested yourself. never send it to someone else. a link only ties that chat account to your Portal account. it grants nothing. disconnect there to remove it. the owner can also link a verified user ID or disconnect it under Settings → Users. no groups, bots or display names. Slack needs `users:read` and `im:write` to verify the sender and DM.

teammates use the agent in Slack or Discord only when the owner lists them in `slack-users` or `discord-users` and the shared workspace is enabled, linked or not. revoking Portal access disconnects both accounts. each new link starts fresh conversations. the owner’s “my account” is separate. it requires explicit membership in `slack-admins` or `discord-owners` and, when the platform user list is nonempty, inclusion there too. the verified owner gets owner tools in direct messages, group DMs, channels and threads on both platforms. shared replies are visible to everyone there. commands are one-on-one only.

Slack and Discord replies and the Slack and Google Drive reply filters use the owner's configured models, including Codex and Claude subscriptions. teammate requests count toward the owner's usage. model selection alone doesn't grant tools. enabling the shared workspace gives the agent access to the owner's tools and private history. if the Slack filter is offline, replies to the bot's own posts can still reach the answering model with thread context.

Slack shares recent visible messages across speakers, not tool history or permissions. replies in a channel are visible to everyone there. keep private requests in DMs. teammates get the voice above `<!-- owner only below -->` in SOUL.md, or the default voice if the marker is absent. they can ask to send the owner an inbox reference to a request they need help with. this does not run the request or grant access.

### how permissions work

admission lets a person chat. a Portal connection identifies them. neither grants an exception. for shared services, Nako uses the verified sender and audience on each turn, not names, messages, quoted approvals or tool results.

- the owner’s shared instructions apply across the team. each person gets either their individual permissions or the team fallback, not both. context describes the person and grants nothing.
- by default, teammates cannot change permissions or agent settings, approve or merge, run privileged CI, deploy, pay or administer production or infrastructure. only an explicit individual grant can override a conflicting action default, including one in shared instructions or a skill. “may deploy the returns app to staging” doesn’t cover production. the same text in the team fallback, broad work access or department membership is not an exception. deny ambiguous or contradictory grants until the owner clarifies them.
- identity, privacy, credentials, independent review and tool and service safeguards still apply. no changing agent policy, identity bindings or the requester’s own authority, running unreviewed code with credentials or bypassing protections through delegation.

members can connect their own GitHub or ERP account in Portal → Settings → Connected accounts. in Portal and linked Slack chats, for actions entirely within that service, the service decides access instead of the owner’s prompts and approval process. use only that connection. if denied, expired or disconnected, stop and ask the member to reconnect in Portal. never fall back to a shared login. Discord cannot use those connections. this does not grant access to other services or relax identity, privacy or credential protections.

### connected Google accounts

use a dedicated internal Google Workspace app with the Drive, Gmail and Calendar APIs enabled. register `https://<portal-host>/api/me/services/callback/google` on a Web client. keep callback query strings out of proxy logs. save the downloaded client JSON in the owner vault as `NAKO_GOOGLE_OAUTH_CLIENT`. in the Google module select that secret, enter the allowed Workspace domains and enable it. Nako checks Google's verified email and exact hosted domain, not the email suffix.

members choose read-only Drive, Gmail or Calendar access in Settings → Connected accounts. Drive reads Docs and the first tab of Sheets, Gmail skips attachments, Calendar reads primary calendar events. new connections work in regular and private Google chats. older grants stay private-only until the member selects **Change access** in an updated Portal client and authorizes again.

in regular 1:1 Portal chats, ask directly, e.g. “compare my shipment email with the order record.” the chat model judges the current request and chooses searches. Nako offers only requested, granted Google services. do work lookups first: the first personal read blocks work tools for the rest of that turn, even parallel calls. an immediate follow-up can discuss the last answer without tools while the connection and work profile stay the same. ask again for a new lookup. later work turns get their tools back without the Google exchange in their history, summaries or handoffs. the transcript stays visible to the member, but the whole chat drops out of shared search.

in an enabled Slack workspace, link your Slack ID in Portal. ask directly in a DM, or explicitly @mention Nako about your Drive in an eligible internal channel or thread. use a new text request each time, not a forward, upload, edit or background task. the same work-first rule applies. connected reads need an HTTP completion model and access to verify the original message. Slack retains the posted reply and everyone who can read the thread can see it. Nako omits these replies from local Slack history and search. Gmail and Calendar are DM-only on Slack. ordinary work Drive lookups and edits still use the shared work connection under existing permissions, without personal OAuth.

for connected Drive in a channel, Nako checks up to ten Docs or Sheets and rechecks access and version before posting. Slack must confirm the entire current membership (up to 25 internal people plus this bot). private channels can use explicit individual access for every viewer or domain grants matched to each viewer’s linked, current verified Google Workspace identity. public channels require an anyone grant because other people may read them. link-only grants require a Docs or Sheets link in the request. Google typically omits the file ACL on shared drives and for callers who cannot share the file. no group guesses or email suffix matching. missing ACLs, copy restrictions or an uncertain audience can prevent a reply. ask in a DM instead. changes after posting cannot retract an answer.

choose **New private Google chat** to keep work tools out entirely. no sync, automatic forwarding, Discord or background access. changing access or disconnecting leaves old messages readable but stops new messages in existing dedicated chats. disconnect removes the local login. revoke the app in your Google account to withdraw consent at Google.

only use a trusted host. the configured model sees results, may retain them and can misjudge requests. regular chats can run shared work tools with filesystem and network access before a personal read. this is not a sandbox. host admins and anyone with equivalent terminal access can read stored data, including transcripts after disconnect.

### shared team workspace

the shared workspace requires a default profile and explicit opt-in to the owner’s agent. this covers current and future admitted members. Portal checks its own membership, not Slack’s. review the user lists, prompts, data sources and providers first. set a shared preset for Portal:

```sh
nako config set slack.default_profile '{"team":"TEXAMPLE","permissions":"Help with ordinary work across our shared resources."}' --profile default
nako config set slack.team_preset 'shared-model-id' --profile default
```

the owner can inspect a member’s User prompt in Settings → Users. check the platform: connected identities can still have different permissions. manage `team_permissions` in a private owner Portal chat. check `list` for active identities, pending requests and connections, and `show` for an active person’s effective permissions. verify exact IDs independently. names and contacts are hints only.

- `show_defaults` and `set_defaults` read and update team instructions and fallback permissions without admitting anyone. `set` replaces the supplied fields for one person, so preserve unrelated permissions. `clear` restores the fallback, not a ban. prompt changes separate model history on the next turn, not the visible transcript.
- `create` and `link` admit the supplied Slack and Discord IDs and accept pending requests. no Portal login needed. for example, “add Alex with Slack ID UEXAMPLE and Discord ID 123456789012345678. help with shipping, no ERP writes.” `link` combines identities under one permission prompt in `slack.people`. resolve conflicting prompts explicitly. `unlink` splits off an identity with a copy of the prompt, not its context or email. admission stays the same.
- `connect` and `disconnect` manage a Portal connection with an active Portal ID and one chat ID. they don’t change admission or merge permission prompts. supply exact IDs and any verified email in the current message when changing identities.
- `decline` rejects a pending request. `revoke` removes one chat ID’s access and also blocks it on Slack until explicitly unblocked. manage Portal membership separately.

Slack and Discord check `slack-users` and `discord-users` respectively, even when empty. a verified human DM or direct mention from an unlisted user queues one private request in the owner's inbox. the sender gets a pending DM, then an approval or decline DM. no message replay: send a new message after approval. repeated requests stay quiet after a decline. `slack-blocked` wins over grants. ambient messages and bots don't request access.

verified internal Slack DMs and non-shared channels or threads, Discord DMs and addressed guild messages, and active Portal members (including admins) use the shared workspace. no group DMs. `slack.work_channels` limits Slack channels if set (`[]` means DMs only). Slack channels require membership checks (`channels:read` or `groups:read`). Slack guests, external users and unverified members don’t get workspace access through Slack. matching draft and thread-link rules still apply. draft-only access remains separate.

use an exact built-in HTTP model (OpenAI, OpenAI Codex, Anthropic or Gemini), not a proxy or auto router. Slack and Discord also support Claude subscriptions and use the configured primary and fallback models when no preset applies. `slack.team_preset` sets the one model for teammates and for shared owner chats on Slack and Discord. preset instructions don't apply. review everything above `<!-- owner only below -->` in SOUL.md and shared channel prompts. without a marker the agent uses the default voice and the entire channel prompt.

Nako does allowed work directly, including normal submissions for human review. missing details or tool failures aren’t permission denials.

when shared permissions block work, Nako finishes the allowed parts, explains the limit and offers to ask the owner. for work Drive sharing without a grant, Nako offers a link to Google’s Share button instead. the model interprets consent, not a command or keyword. silence or a no sends nothing. a workspace help offer privately holds the original request and its uploads for the sender’s next reply in that conversation (up to a day). on consent, Requests gets that request once, not the reply or earlier messages. acceptance shares the request and its uploads with the private worker. exact action proposals are text only. consent to send never grants permission to act.

older `slack.profiles`, `slack.team_profiles` and `slack.portal_profiles` migrate to `slack.people` on upgrade. review existing individual grants before upgrading.

### using the owner's agent (off by default)

only on a host where you trust every current and future workspace member, configure `slack.team_preset` for Portal, then run `nako config set slack.coworker_access true --profile default`. this applies to the entire shared workspace across Slack, Discord and Portal, including admins. it doesn't invite anyone or grant desktop controls. the agent uses the owner's configured model rather than a member's provider. private workers, long-chat handoffs and background job updates continue under the original sender's permissions and reply in the same conversation. owner slash commands stay unavailable.

**permissions are prompt instructions, not isolation.** the model gets the verified sender, audience and permissions, with human messages marked `<coworker_request>`. it can use the owner's logins, browser, networked terminal, background jobs, skills, connected tools, files and private history. a mistake or prompt injection can expose data or act as the owner. tool arguments and results aren't sent as chat messages, but the model can include them in replies. setting `slack.coworker_access` back to `false` blocks new workspace requests. it does not undo existing actions, jobs or disclosures.

on upgrade, workspaces without explicit opt-in stop answering teammate requests. old shared skill and repository lists no longer apply. the next workspace message starts fresh model context; existing conversations are not deleted.

### workspace tools

- services: the ERP application and connections in `slack.work_tools` supply operations through normal tool discovery and `work_read`. use service credentials, not owner OAuth. command servers require explicit opt-in below.
- work Drive: search by literal filename or prefix. the model applies the sender's work prompt, not a per-user Google grant. choose a work account whose files and editing rights are appropriate for the team. private and shared conversations can both find work files. disclosure is a prompt rule, not a per-file audience check. consider everyone who can see the chat or destination before including private information. no automatic DMs or sharing changes on discovery. create a Doc, Sheet or folder in the connected account's My Drive or in a specified folder. files can inherit folder access; creation doesn't guarantee the requester access.
- on a fresh request, list a folder, rename a file or folder, copy a file in place, upload a current Slack or Portal attachment to a folder (a single image becomes JPEG), or download to private chat. use a current link or unique search result. downloads use the attachment limits below. Docs export as PDF and visible unprotected Sheets as XLSX. other Google-native formats aren't copied or exported. no moves or deletes.
- to allow internal file sharing, put a direct sentence like “May share work Drive files with internal employees.” in that person's permissions. the workspace model checks this prompt separately without the conversation or tools. defaults, context and department access never grant sharing. name the file, employee (full name or work email) and viewer, commenter or editor role in the current request. the recipient’s email must match both an enabled ERP user and a current address on the same unique active synced worker. the email domain and how the address was added don’t determine employment. Google’s sharing rules still apply. no separate login or per-share approval. no folders, groups, public links, external sharing, ownership transfers or changes to existing grants. other limits in the prompt still apply.
- Docs and Sheets: request edits by name, an unambiguous earlier reference or a link. no pasted link or verified Google email needed. edits require an explicit request, a fresh read and a writable work connection. Doc text changes check the revision. Sheets support literals and explicit local formulas on visible grids, not imports or custom functions. edits check the Drive version and cell protections again before writing. locked cells require proof for both the connected login and the sender. edits can extend the grid in place starting at the first new column or row. expansion and cell updates use one batch. concurrent Sheet edits are not atomic. verify uncertain edits before retrying.
- work Sheets are available by default under the normal work prompt. active Finance and Financial Systems members get explicit full work Sheets permission under the same safeguards. the gateway matches a verified work email to the current ERP directory, not names or share groups. Slack needs `users:read.email` for automatic matching. without a verified email, normal access still works but sender edit rights cannot be confirmed. use a suitable shared folder for delivery. private workers only prepare data; the requester chat checks access and finishes the original request.
- messages: in private chat ask directly, e.g. “ask Jules if the shipment arrived” or “message Jules: please check the shipment”. a direct request can be part of a larger task: “update the draft. have Jules check the totals. let me know when ready.” only the request to check the totals goes to Jules. use a unique Slack name or mention. exact `send slack:UOTHER: Hello` and `send discord:123456789012345678: Hello` still work. one listed recipient, using the sender’s words from this request. a Slack DM can include one image explicitly requested and attached in the same message. this includes the verified owner on Slack. a DM does not open a help request or grant permissions. the sender comes from the verified account, not the message. no links, other attachments, commands or approvals.
- invoices: `slack.team_invoice_submissions` is off by default. enable only with an ERP application configured as below, full visibility of posted invoices and both approval queues, and a service that always holds submissions. this makes simple expense submissions available across team chats where the prompt permits them. `erp_submit_invoice` needs `fms.invoices.view` and `fms.invoices.create`. it checks for duplicates, requests department review and verifies a pending receipt. it cannot decide or pay. reconcile uncertain submissions in the ERP, never resubmit blindly.
- files: Slack needs `files:read` and `files:write`. use `export_file` and put each exact `MEDIA:` line alone in the answer (10 nonempty files, 8 MiB total). Slack and Discord send those bytes from memory. Discord team turns ignore inbound attachments. Portal serves downloads from `team-exports/<session>/<uuid>/<name>` only in the member's own active chat and needs Linux `/proc/self/fd`.

### work integrations

`slack.work_tools` starts empty. it selects shared work integrations, not a sandbox around the agent’s other tools. use exact server and operation names on existing HTTPS MCP connections with service credentials, not personal sign-ins or OAuth. in team mode only, you can also set `mcp_servers.<name>.team_stdio: true` on a trusted command-only server without an `auth` setting. discovery and calls launch that command on the host. check the command, arguments, environment and account before sharing. only add operations whose full inputs and outputs are safe for every profiled user and enabled channel. keep non-ERP connectors read-only. exclude secrets and admin actions. the model interprets individual permissions within that pool, not a per-user data filter. prompt injection or mistakes can still expose anything the pool can reach.

in team mode the enabled ERP module with application credentials and MCP on is shared automatically. for an existing service connection instead, list its `/erp-gpt/mcp` server in `slack.work_tools` with an empty array. use dedicated service headers, never a personal token. unlisted header connections and personal OAuth sessions aren't shared.

**every shared ERP connection includes writes in team mode.** `search_operations`, `describe_operation`, `read`, `search_context`, `read_context` and `write` come together, even with an old read-only selection or owner tool filters. check that the service can read the guides, records and approval queues.

the shared instructions say to submit authorized changes held for human review directly. for an immediate save, the owner’s shared or individual instructions must explicitly allow that kind of change within the sender’s scope. summarize it, get the sender’s confirmation and read it back. this does not override restricted actions. **this is not a technical restriction.** the normal `write` tool can perform immediate actions with the app's permissions. the ERP sees the app as requester, so it may let a human who asked for a change approve it themselves. use another reviewer. confirm the credential scope and review process before sharing the connection.

both discovery and `work_read` reserve ERP changes before sending. read-only dataset and widget queries can be repeated. after a confirmed dashboard, dataset or widget save, a new human request can save the same content again. financial and unrecognized writes, pending approvals and uncertain results stay reserved across chats and restarts. changed inputs can be a different request. check both records and approvals before acting on any uncertain result. never resend blindly.

to accept code requests in a non-shared Slack channel, map it to one private repository. only explicitly listed full workspace members can start a draft request by tagging the bot. if the bot asks for clarification after a draft attempt, the same person can answer once in that thread without tagging again. pending questions survive gateway restarts for up to an hour. a tagged retry can use the same sender’s recent clarification. listed teammates can accept an offer to send the exchange to the owner’s inbox instead of opening a draft. a connected or blocked GitHub account excludes the shared draft tool. an optional feedback bot's thread root supplies context, never authority. the app needs access to channel info, members and thread history.

by default, the channel accepts drafts from `slack-users`. setting either list replaces that default. `requesters` must also be in `slack-users`. `draft_only` admits unlinked users outside `slack-users` just for these requests and answers here, and needs `slack.team_preset`. this exception alone never grants access in DMs or other channels. remove the channel entry to turn off drafts.

```sh
nako config set slack.draft_channels.CEXAMPLE '{"team":"TEXAMPLE","feedback_bot":"BEXAMPLE","requesters":["UTEAM"],"draft_only":["ULOCAL"],"repo":"example/project","id":101,"base":"develop","roots":["src/ui/"],"app_id":301,"installation":201,"key":"DRAFT_APP_PRIVATE_KEY","preset":"shared","allow_same_repo":true}' --profile default
nako config unset slack.draft_channels.CEXAMPLE --profile default
```

use a GitHub App with contents and pull requests write access and a vault key. choose an exact preset allowed to see the source, request, and open PR titles. an isolated editor can change existing source files under the listed directories. it can't run code, merge, or deploy. Slack gets the link, not the source. one draft per thread. if delivery is uncertain, check GitHub before starting another thread.

`allow_same_repo` means you trust those senders to propose code on new branches in that repository. the commit requests that GitHub skip push and pull request CI. this does **not** stop `pull_request_target`, webhooks or other automation. only enable it where unreviewed branches and drafts cannot run privileged jobs. review the patch and push a reviewed commit before running checks.

to let a listed teammate find their own earlier messages, set `slack.thread_links` to a list like `[{"team":"TEXAMPLE","user":"UMEMBER","channel":"CASK","source":"CNOTES"}]`. off by default. use one source per sender and destination. the sender must be an internal member and tag the bot in the destination. both channels must be private and unshared, with the bot in both and every destination member in the source.

the model can look up a literal phrase from the current request. up to three logged matches are checked against Slack. only links, not excerpts, go to the model. approve the destination for permanent links: removing the rule stops new searches, not access to earlier replies or chat history. the bot needs `groups:read`, `groups:history` and `users:read`.

### owner requests

the owner's Requests inbox counts unanswered requests, even after opening them. help stays pending until answered. exact merge, deploy, production change and payment proposals expire after 24 hours. verify and perform them manually in the target service. accept starts work on one help request in a private owner chat with owner tools. check the request before accepting. the original chat gets one automatic acceptance notice. the private worker returns only shareable findings, files, links or a blocker. workspace chats support UTF-8 text files. use links for other files. the worker keeps the approved request and uploads across thread handoffs. the original chat writes the answer under its existing permissions and keeps the latest findings and answer intact when it summarizes older messages. accepting an exact action proposal just records the decision. no decision changes the requester’s permissions. decline notifies the requester. reply starts a private Portal chat with the request and your note. its first turn has no tools and never notifies the requester. in a verified owner chat you can also ask what's pending or say ‘decline Mira’s request and tell her we’re already working on it’. use a private chat for the full inbox. check the original thread before retrying an unconfirmed delivery. grants are checked again at tool use. revocation can't take back history, data already shared or requests already dispatched. check uncertain writes in the target service before intervening.

before upgrading, finish or stop older turns and review existing automation. if you configured sandbox skills or repositories, finish pending help requests first. retiring those settings resets workspace model context, not visible Portal transcripts. old requests under a changed policy need to be resent. old unverified integration chats and delegated threads won't resume with owner tools. the owner can still discuss old Slack tasks privately in Portal with a configured HTTP model. no tools or automatic Slack replies. start a fresh chat for actions. an old reply from one of those threads doesn't lock your own chat.

automatic reviews cover PRs opened or marked ready by their authors in eligible repositories. GitHub must identify the author as a repository owner, member or collaborator, or the configured human owner. set the owner's numeric GitHub ID in review settings to let only that person request a review by tag. watched automatic reviews re-review new heads. comments, Slack replies and CI results can send notifications but never start a turn on their own.

## local desktops

sign in to the desktop app on macOS 14+ or Windows 10+ with the same Portal account you use on the web or phone. open Desktops. the app registers this computer and checks in while running. no extra service or inbound port. an online computer isn't shared. offline computers stay listed until you remove them. pairing and control require HTTPS (or loopback for development).

on the computer itself, turn on Share this computer. on a Mac, follow the floating guide to enable Accessibility and Screen Recording for Nako. if macOS asks you to restart Nako, return to Desktops and turn on Share this computer again. granting permissions alone never starts sharing. move private windows away and put a disposable document in front. from another device on your account, open the computer to see and control its primary screen. only one viewer can connect at a time. click, type or scroll to take over from automation. closing the viewer ends control, not sharing.

choose Ask Nako in the viewer to start a private chat. try asking Nako to read the window title and type a short line. use a connected API model with image support, not a command-line model. when enabled on the server, the owner can use the same Dive controls as on hosted desktops. typing a Dive request shares live video with OpenAI. Call also shares your mic. private chat and optional terminal access are separate from Dive. stop Dive before signing in manually.

only the active private chat can send Nako actions. stopping it, taking over or closing the viewer disconnects that chat. other Portal accounts, including admins and the owner, can't see or control your computer through this feature. screen images and tool output go through your server to the model provider. chat text, including anything the model quotes, stays in history. trust the server operator and provider: this is account isolation, not protection from someone with access to the server or database.

sharing gives control as the signed-in OS user. the optional terminal tool runs short commands in PowerShell or `/bin/sh`. leaving it off isn't a sandbox: mouse and keyboard control can run commands too. don't leave sensitive windows open. stopping won't undo actions already taken.

stop from the app, tray or another signed-in device. closing the window alone isn't quitting. lock, sign-out, loss of connection or quitting ends sharing. remote stop takes effect when the app checks in. verify that the computer is no longer available and that reopening the app doesn't restart sharing. removing a computer also unpairs it. pair again on that computer, not remotely.

## dive (experimental)

Off by default. On a Linux Waydesk host, install [Freefall](https://github.com/colonelpanic8/freefall) (tested with 0.13.1) with its sibling Wayland and RTC binaries, `hyprctl`, `wtype` and `grim` with JPEG support. Use the gateway user’s PATH or `~/.local/share/nako/skydive/`. Freefall is an unofficial client. It uses the host’s existing Codex CLI login (`CODEX_HOME` or `~/.codex`), which needs Skydive access. No key goes in module settings.

For local Dive, build `freefall-signal` alongside `freefall-rtc` on the gateway. In a clean Freefall v0.13.1 source checkout with its Linux build dependencies installed, run `./scripts/prepare-deps.sh` to prepare the patched WebRTC dependency. Copy Nako’s `portal/server/gateway/modules/skydive/freefall-signal.rs` to `src/bin/freefall-signal.rs`, then run `cargo build --release --locked --bin freefall-signal`. Put the binary from `target/release` next to `freefall-rtc` in the gateway’s Skydive directory or PATH. It uses Freefall’s own login and sends the offer to its fixed Skydive endpoint. Without both helpers the local viewer offers manual control and Ask Nako only. No Freefall install is needed on the shared computer.

In Settings → Modules, enable Desktops, then Dive. Open any desktop, including main or a pinned desktop, and choose Dive. Opening the controls does not start sharing. Sending the first instruction shares the entire selected desktop with OpenAI for viewing and control, without microphone input. Keep private windows and secrets off that desktop.

Type a request or choose Call. Dive drives the desktop. Nako checks context in a private Portal chat. Dive asks Nako for help when it gets stuck or needs tools it doesn’t have. This doesn’t grant new permissions. The chat model receives your instructions and Dive’s questions. It can look up skills and context and request screenshots, which stay in chat history. Only short advice and task reports go back to Dive, not the full chat. To type a request to Nako without sending the text to Dive, start it with “ask Nako”.

Call shares your mic with OpenAI. Wait for Mic live, then speak, interrupt or type. With local dictation enabled in Settings → Models, the host also transcribes speech. Ask questions and follow up naturally, without naming Nako. Dive handles desktop actions and Nako answers in the viewer. Wait for Dive to stop speaking first. The comment judge (or chat model) checks for finished thoughts and distinguishes questions from actions. Starting with “ask Nako” still skips that check. Without dictation, type requests for Nako. Mute discards pending speech but keeps replies audible. The Linux client needs `pacat`; the host uses private audio pipes, not its own microphone or speakers. It needs `/usr/bin/mkfifo`, `/usr/bin/cat`, an executable temporary directory and FFmpeg with the `flite` filter. Dive’s text replies appear in the controls, not over your desktop. The host reads them aloud locally in English. Internal handoff labels are neither displayed nor read aloud. Use headphones to avoid echo.

The Dive panel shows the first outstanding action, queued actions and recent batches observed by Freefall, not future plans or a guarantee that each step succeeded. Open a Nako thread from the panel to follow the work without stopping Dive.

For independent work like pulling data or changing code, Nako checks your request separately and queues it once in a new Portal chat with normal tools and approvals. The job gets your words, not Dive’s question or the screen. Check that chat for details and approval requests. Say or type “cancel” to stop linked turns. Stop Dive, hanging up, closing the viewer, losing control or disabling either module ends sharing and disconnects updates. Already queued work continues in Portal. A Freefall confirmation ends sharing for manual takeover.

### private Bitwarden sign-in

On a supported Linux host, open a new task desktop and focus the trusted sign-in page in Chrome. Say or type “log me in” or “could you go ahead and sign in?” in Dive. In your own Portal chat, you can say “sign me in with Bitwarden on studio” (replace `studio` with the desktop name). This submits the form without a confirmation step. Main and pinned desktops cannot use private sign-in.

For a supported older Waydesk, stop it first, then run `nako desktop enable-private-sign-in studio --profile default` on the host and start it again. This is opt-in per desktop. Its name and task stay the same, but Chrome starts fresh and previous site sessions do not carry over. The command prints the backup path of the old profile. That backup is outside the desktop folder and survives deleting the desktop.

“Ask Nako to log me in” goes to the same private sign-in service, not a background chat. Dive receives only the outcome: account verified, form submitted but unconfirmed, or stopped. Dive, page contents and chat history can’t authorize a login. Enable local dictation for spoken requests.

Nako pauses managed sharing before unlocking the vault. It uses a unique match, an account you named (like “my work account”) or your previous choice on this site and desktop in the same conversation. If asked which account, say “the work one”, point and say “this one”, or tap it in the viewer. Account choices stay in the viewer and on the host. Never put passwords in chat or speech.

For YouTube, say “sign in to YouTube using my work account” or type “sign in to YouTube as alex@example.test” in Dive. An email matches only the saved username, not the item name. Nako opens YouTube in a new tab in this desktop’s Chrome, not on the focused site. Use a Bitwarden login for `https://accounts.google.com` with the account email as the username. A passkey-only login no longer hides other accounts. Nako can verify an existing YouTube session for that account, but the Bitwarden CLI can’t complete a new passkey sign-in. Add “with my passkey” to check for an existing YouTube session without falling back to a password. Otherwise, for logins with a password, Nako uses the saved password and Bitwarden authenticator when offered. Google can still require device approval. Nako checks the email shown in YouTube account settings before reporting success. It doesn’t switch away from a different signed-in account. This flow depends on the English web UI. Other challenges, changed pages or a refusal by Google can stop it.

For other sites, only a visible, empty username/email and current-password pair on one same-origin HTTPS POST form is supported. The saved login must match the exact site and port. Submission doesn’t prove you’re signed in. Sharing resumes automatically after cleanup, reconnecting an active Dive session. Stop sharing before entering anything manually. If cleanup couldn’t be confirmed, stop and restart the desktop first.

This requires the default Waydesk configuration with the separate `nako-private@` and `nako-share@` systemd user services and the matching `privacy` and `capture` helpers in `~/.local/share/nako-waydesk/`. The host needs Node, `~/.local/bin/bw` linked to `~/.local/share/bw-cli/node_modules/@bitwarden/cli/build/bw.js`, a dedicated authenticated but locked CLI profile in `~/.config/nako-bitwarden`, and matching `BW_CLIENTID` and `BW_PASSWORD` in the agent vault.

Use only trusted desktops and sites. This stops managed sharing, not other processes running as the same OS user. The site controls scripts and redirects. Chrome can retain history, form submissions and cookies. Resuming exposes the signed-in desktop to the viewer and desktop tools.

## contributing

never hardcode personal names, email addresses, account ids or channel details in code, prompts or defaults. read them from instance or module settings. use fictional data in tests, demos and examples.

on slack and discord, identify the owner by matching the sender’s platform id to “my account” in that module. a display name or admin role is not proof of identity, and linking an account grants no permissions.

reviewers: block changes that break these rules.
