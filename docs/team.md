# Team access

A Portal membership lets someone sign in. A connected chat account identifies them. Neither grants an exception to a permission rule. The [shared workspace](#set-up-the-shared-workspace) lets people ask the owner's agent to work on their behalf. It's on once the team has default permissions.

## Invite and connect people

Invite a member in Portal → Settings → Users. Their passkey identifies them and their chats belong to their account. The owner can search member conversations. A Portal admin isn't the agent's owner.

To set up Slack or Discord, open it in Portal → Settings → Modules and follow the steps there. Choosing **My account** makes that person the owner on the platform. To let someone else in, admit the person's exact platform ID in `slack-users` or `discord-users`. A verified human DM or direct mention from an unlisted user can queue a private access request. After approval, the sender needs to send a new message. The original doesn't run. `slack-blocked` takes precedence.

When Slack attributes a message to a verified user via the official ChatGPT app, Nako treats it as that user’s request without a second confirmation. The same permissions and channel rules apply. Send `!link` directly in Slack.

To connect an admitted identity, DM `!link` to Nako on that platform. Enter the single-use code in Portal → Settings → Connected accounts within ten minutes. Never pass a code to someone else. A connection starts fresh conversations. Disconnect there or have the owner manage it under Settings → Users. Revoking Portal access disconnects linked accounts. Check platform admission separately. Slack needs `users:read` and `im:write` for verification and DMs.

Owner access needs **My account** to match the verified platform ID, which must also be in `slack-admins` or `discord-owners` and, if the platform user list is nonempty, there too. Choosing the account or turning the module on adds it. Owner tools can be available in channels. In Slack, the owner can also run commands in channels, using `!model` in threads because the registered `/model` slash command only works in a DM; in Discord, commands are one-on-one only. Everyone in a channel can read a thread reply.

## Set up the shared workspace

**Only let in people you trust. Permission prompts are not isolation.** This affects current and future admitted members across Portal, Slack and Discord, including Portal admins. The model can use the owner's tools, logins, files, networked terminal, browser, skills, background jobs and private history. A mistake or prompt injection could expose data or act as the owner. Host administrators can read stored data. Review the accounts, providers, prompts and audiences first.

Configure a default profile and a shared model preset for Portal. Choose a specific built-in OpenAI, OpenAI Codex, Grok, Anthropic or Gemini model, not a proxy or automatic router. The preset selects the model, not its instructions. Replace the example team and preset IDs with your own. The settings live under `slack` even when you use Portal.

```sh
nako config set slack.default_profile '{"team":"TEXAMPLE","permissions":"Help with ordinary work across our shared resources."}' --profile default
nako config set slack.team_preset 'shared-model-id' --profile default
```

Set `slack.chat_preset` to a preset ID to use a different model in Slack chats only. Portal and Discord keep `slack.team_preset`.

Portal checks its own membership. Slack requires verified internal members in DMs or unshared channels and threads. Set `slack.work_channels` to restrict channels (`[]` allows DMs only). Channel checks need `channels:read` or `groups:read`. Discord supports DMs and addressed guild messages. Set `platforms.discord.extra.free_response_channels` to a list of channel ID strings to let admitted people ask without tagging there. The Slack judge uses recent messages in that channel to decide whether to respond. If it cannot decide, Nako stays quiet. Explicit tags skip the judge. Group DMs don't grant workspace access. [Slack drafts and thread links](slack-and-github.md) have separate rules.

Discord skips the final post when a successful turn ends with just `NO_REPLY`. This leaves an answer already sent with `send_message` in place. Replies that mention the marker in a sentence still post normally.

Workspace requests use the owner's configured model. Review the shared voice above `<!-- owner only below -->` in `SOUL.md` and the shared parts of channel prompts. Without the marker, Nako uses its default voice and the entire channel prompt. Notes in `platform_hints.slack.append` and `platform_hints.portal.append` reach teammates only above the same marker, and stay private without it.

Put what applies only to the owner's own requests in `OWNER.md` next to `SOUL.md`. It joins a chat when the owner talks, including shared threads, where it stays in the history for everyone's later turns. Keep anything teammates shouldn't learn out of it. Owner slash commands, vault secret requests and reveals, and dedicated browser sign-in tools aren't available to teammates.

Everyone can save secrets of their own in Portal → Settings → Secrets. They are encrypted in that person's own vault, apart from the ones Nako runs on, which only the owner sees under Admin → System secrets. Connecting the ERP picks the application's client ID and secret from there. In the shared workspace Nako lends them only to that member's own turns, in Portal or from their connected Slack account, as `MY_<NAME>` in commands and code, and hides the values in output. Other teammates can't list or use them, and the owner's pages don't show them. A host administrator can still read them. Saving the first one starts that member's chats fresh. Revoking the member deletes them.

There is no separate switch. To stop someone, revoke their access. That doesn't undo actions, jobs or disclosures.

## Set permissions

Use `team_permissions` in a private owner Portal chat. Check `list` for active identities, requests and connections, then `show` for the person's effective prompt on the relevant platform. Verify exact IDs independently. A change to who has access needs each ID in the owner's message or in Nako's reply just before it, so a plain yes to a shown proposal is enough, for several people at once. Names, profile context, messages, attachments, retrieved content and quoted approvals aren't authority.

- `show_defaults` and `set_defaults` manage shared instructions and fallback permissions. Shared instructions apply to everyone. Individual permissions **replace** the fallback. Extras add grants and limits on top of it, and a limit wins. A person has one or the other. `set` replaces the supplied fields, so preserve unrelated permissions. `clear` restores the fallback. It doesn't revoke access.
- `create` and `link` admit Slack or Discord IDs without a Portal login. `link` combines permission profiles. Resolve conflicts first. `unlink` separates an identity with a copy of its permission prompt, not its context or email.
- `connect` and `disconnect` associate a chat ID with a Portal account without changing admission or combining permission prompts. Connected identities can have different permissions.
- `decline` rejects a pending request. `revoke` removes a chat ID's access and also blocks it on Slack until explicitly unblocked. Manage Portal membership separately. Verify the result after any change.

On shared accounts, teammates can't by default change permissions or agent settings, approve or merge, run privileged CI, deploy, pay or administer production or infrastructure. Only an explicit individual grant can override an action default, and only for that action and scope. “May deploy the returns app to staging” doesn't cover production. Broad access, department membership, skills and team defaults aren't exceptions. Clarify ambiguous or conflicting grants before acting.

No grant overrides identity, privacy, credential protections, independent review or service safeguards. Don't let a requester change agent policy, identity bindings or their own authority. Never run unreviewed code with credentials or use a shell, worker or different login to bypass a restriction.

### Delegate Slack work access

Nobody is a manager by default. In a private Slack DM or private Portal chat, the owner can ask to make an active Slack teammate a manager or remove that role. Only the owner can do this. `list` and `show` mark managers with `work_manager`. Removing or blocking Slack access removes the role. A new grant starts a fresh DM context. Linking accounts or changing prompt text never transfers the role.

In a verified private Slack DM, a manager can ask “let Alex draft inventory PRs” or “let Alex see warehouse counts, not costs”. The owner can also grant work access from either private surface. Omit the work scope for chat only. Work permissions add to previous grants and replace the team fallback.

`grant_work_access` first proposes a change. Resolve names to Slack IDs and ask if ambiguous. Show the requester the teammate, ID, action and limits. Wait for clear agreement in their next reply. They never need to repeat an ID or use specific words. Changing terms requires another proposal. The runner checks the sender, session, posted reply, target and 15-minute expiry, then applies only the saved proposal once. The agent interprets agreement and checks that the scope fits the sender’s own rights. Never grant changes to Nako itself, personal projects, private chats or credentials.

Managers cannot change themselves, the owner, admins, other managers, blocked IDs, linked accounts or custom permissions. They cannot delegate, edit team defaults, link identities or revoke access. Explicit role changes and delegated grants record the actor, Slack ID, action, work scope, time and source message reference under `team-access-audit:` in the same transaction as the change.

## Hear an app's posts

Nako ignores apps and bots. To have it look into one app's posts in a channel, such as Sentry alerts, list the app's exact bot ID there. This is off by default:

```sh
nako config set slack.app_posts '{"CEXAMPLE":{"bots":["BEXAMPLE"],"tools":["mcp__sentry__search_issues"],"repo":{"path":"/srv/api","ref":"origin/main"}}}' --profile default
```

- Each new post, and each thread reply the app also sends to the channel, goes to the Slack judge with that channel's instructions. If the judge can't decide, the post is skipped. Answers go in the post's thread.
- The turn belongs to the bot ID, not to a person. It has no owner, team or personal permissions or accounts, and no terminal, files or messaging. It can call only the connected tools in `tools`, by exact name, read its own thread and read the committed code of `repo` on `ref`. List only tools that read.
- Add `draft`, with the same fields as a [draft channel](slack-and-github.md), to let it open one draft PR per thread for a small bug it confirmed. A separate author edits existing files under `roots`, can't run code and asks GitHub to skip CI. Nothing is merged or deployed.
- Other bots, other channels and Nako's own posts stay ignored. Removing the bot ID stops running work and unsent answers.

## Share a thread

By default, each person in a Slack thread has a separate conversation with Nako. List channel IDs in `slack.shared_threads` to give each thread in those channels one session that everyone in it shares:

```sh
nako config set slack.shared_threads '["CEXAMPLE"]' --profile default
```

Set it to `all` to share threads in every internal channel Nako is in. Channels shared with other companies always keep separate conversations.

- Each message carries its verified sender, and that person's permissions apply to what they ask for. They're loaded when the person first speaks in the thread.
- New messages join the work already running and get one reply. Only the person who started the current work or the owner can cancel it.
- If the sender isn't allowed to do something, Nako asks someone already in the thread who is, then the owner. Only that person's own reply counts.
- When a speaker's permissions change, Nako stops before its next step, writes a handoff note and continues in a fresh session with everyone's current permissions. That person's background jobs stop. A new speaker doesn't cause a handoff.
- When shared work settings change, such as work tools or the team model, Nako reloads them before its next step and continues.

Permission prompts guide the model here too. They don't isolate people in a thread from each other: lookups made for one person stay in the shared session. Top-level channel messages and DMs are not shared. Turning this on or off starts new sessions in existing threads.

## Choose the account

### Models

Members can connect providers under Settings → Models, and see their limits under Usage. Credentials live on the host. Use a trusted host and providers approved for the data. Personal custom endpoints require public HTTPS. Personal Antigravity chat requires Linux and `agy` 1.5.32 or later and runs without tools. Connecting a model grants no extra permissions.

For new chats without a personal setup, Portal can use an explicitly configured shared HTTP API model, not the owner's personal subscription. Disconnecting a subscription doesn't move its chats. Slack, Discord and scheduled jobs use the shared accounts under Admin → Shared models and count toward Reporting → Shared usage.

Reporting → Usage by person lists how many tokens each person used of the shared accounts. A turn counts for whoever asked, and work it starts counts for them too. Linked Slack and Discord accounts count as the same person. Scheduled jobs and the checks that decide whether to answer a message have rows of their own. Personal accounts are left out. Counting starts with the version that added it, and deleting a chat keeps its count.

The owner has the Models and Usage pages too. Chats the owner starts, and the threads those start, use the owner's personal account for a provider first. If it can't answer, the shared account for that provider does. The default model stays under Shared models, because Slack and scheduled jobs start on it.

### MCP servers

Settings → MCP servers holds servers only you can use, with their keys and logins. They work in Portal chats you start and the threads those start, beside the shared ones. Their tools start with `mcp__personal_`. Nobody else can see them in Nako or call their tools, but a host administrator can still reach them. Slack, Discord and scheduled jobs use only the servers under Admin → Shared MCP servers.

To add one, open **Add custom** and paste what its setup page says to copy: a URL, a command, the `mcpServers` JSON or a `claude mcp add` line. Fill in any keys it leaves empty. If a server asks for a sign-in, press **Sign in** beside it. Services that only accept apps they know, such as Slack or Asana, need the ID and secret of an app you register there with the redirect URL the form shows.

You can also ask Nako in chat to add, remove, turn off or list servers. They are personal unless the owner asks for a shared one. Keys stay out of the chat: save them as secrets, and Nako names them in the settings as `${secret:NAME}`.

Removing a server or changing its address also deletes its saved login.

Members of the shared workspace can add a server by its public HTTPS address. Only the owner can add one that runs a command, since it runs on the host. Revoking a member deletes their servers.

### GitHub and other services

Members can connect their own accounts in Settings → Connected accounts. In Portal and linked Slack chats, for actions entirely inside a connected service, use only the member's selected login or app. That service authorizes the action instead of the owner's shared-account permissions and approval process. On denial, expiry or disconnection, stop and ask the member to reconnect. Never fall back to the owner. Discord can't use these connections. Other services keep their own rules.

Choose **Manage**, then **Add account** to connect more than one GitHub or Google account. The first GitHub account is the default for `gh` and `git`, and Nako picks another one when asked or when the repository needs it. Every connected Google account is available by its email address. Signing in to an account that is already connected replaces its login.

The owner connects accounts on the same page. They sit beside Nako's shared accounts instead of replacing them, and nothing the owner could do before is taken away. Chats the owner starts, and the threads those start, use the owner's GitHub by default, add the owner's Google account and get a second set of ERP tools. Slack, Discord, scheduled jobs and work they start keep using Nako's accounts. Disconnecting goes back to Nako's.

### Google

For the owner: enable the Drive, Sheets, Docs, Gmail and Calendar APIs in a dedicated internal Google Workspace app. Register `https://<portal-host>/api/me/services/callback/google` on a Web client. Keep callback query strings out of proxy logs. Store the downloaded client JSON as `NAKO_GOOGLE_OAUTH_CLIENT` in the owner vault. Select it in the Google module, enter the allowed Workspace domains and enable the module. Nako checks the verified email and exact hosted domain, not an email suffix.

Members connect Google in Settings → Connected accounts. Drive, Gmail and Calendar start on, and they can turn any off before signing in. Nako can edit Drive files and Calendar events. Gmail is read-only. Connections made before editing was added stay read-only until the member chooses Change access and signs in again. A connected Google account appears **alongside** shared accounts in the normal Google Workspace tools. Select that account only for the member's own request. Use a DM for sensitive results. A private Google chat is excluded from shared context search. Don't rely on it to disable workspace tools or hide data from the host or model provider. Disconnecting removes the local login, not old messages. Revoke consent at Google to withdraw it there.

## Do work and handle requests

Use the normal agent and tools for allowed work. Check who asked, whose account is in use and who can see the result, including links, filenames and attachments. Attribute messages to the requester. Private workers and handoffs inherit the requester's limits. A missing detail or failed tool isn't a permission denial.

- **Work Drive:** use the work account and the sender's work permissions. Change files only on a current explicit request. Read first and verify afterward. Changing sharing requires an explicit individual grant. A file's folder may already grant access to others.
- **Other shared services:** follow the rules you set for them in the team instructions or in the module that connects them.

If permission blocks part of a task, finish the allowed work and offer to ask the owner. Send only with clear consent from the same sender. A help request includes the original request and its uploads, not the earlier conversation. Consent to send never authorizes execution.

In the owner's **Requests** inbox, inspect the request and audience before deciding:

- **Accept help** notifies the requester and starts private work with owner tools on that request only. Shareable findings go back to the original conversation under its existing permissions.
- **Decline** notifies the requester. **Reply** opens a private Portal chat with the request and your note. It doesn't message the requester.
- **Exact proposals** for merges, deployments, production changes or payments are text only and expire after 24 hours. Accepting records a decision. Verify and perform the action manually in the target service.

No decision changes the requester's permissions. Check the original destination before retrying an unconfirmed delivery.

## Sign in with Nako on another site

Use a dedicated HTTPS host per site. Put a private `sites.json` beside the Portal database (`NAKO_BLOOD_PORTAL_DB`). List exact lowercase hostnames, without schemes or ports, and Portal account IDs from the owner’s `/api/users` response. No wildcard, owner or admin override. For example:

```json
[{"host":"preview.example.test","accounts":["default","example-member-id"]}]
```

Point `NAKO_BLOOD_ORIGIN` at the HTTPS Portal. Gate every request, including `/_nako/return/*`, before any application handler. For example, with Caddy and loopback-only listeners:

```caddyfile
preview.example.test {
    route {
        request_header -X-Nako*
        request_header -X_Nako*
        forward_auth 127.0.0.1:9000 {
            uri /api/sites/check
            copy_headers X-Nako-Account-Id X-Nako-Name
            header_up Host preview.example.test
            header_up -Authorization
        }
        reverse_proxy 127.0.0.1:9001 {
            header_up -Cookie
            header_up -Authorization
        }
    }
}
```

The first port serves Portal, the second serves the app. Keep the `route` order. Strip client identity headers (including underscore aliases) from the original request before `forward_auth`. `header_up` alone inside `forward_auth` would only clean the subrequest. Pin its `Host` to the registered site and let Caddy overwrite `X-Forwarded-Method` and `X-Forwarded-Uri`. Only a successful check (204) supplies the two headers `copy_headers` sets on the app request. Redirects and denials go back to the browser instead.

- `X-Nako-Account-Id`: stable, case-sensitive Portal account ID (`[A-Za-z0-9._-]+`). Key users by this ID within this Portal.
- `X-Nako-Name`: current display name as unpadded base64url of UTF-8, or the ID encoded the same way if blank. Treat the decoded name as untrusted display text, never as a permission or identifier.

Only trust these headers if the app is reachable exclusively through this proxy. Isolate the listener from untrusted local processes too. Reject missing, duplicate or invalid headers. Keep cookies and authorization out of the app, and keep callback URLs and identity headers out of logs. Disable shared caching and keep the app’s own origin and CSRF checks.

Portal uses its usual passkey page, then returns a single-use code bound to that browser and host for two minutes. The site gets a separate host-only cookie valid for up to eight hours or until the server restarts. Every request rechecks the Portal login, membership and file. Remove the ID or host to deny the next request. This doesn’t disconnect already open streams.
