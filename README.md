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

portal users can search their chats and published context. admins can search spoken messages in unpublished portal chats too, not the inbox, integration DMs or tool records. don't use portal admin for someone who shouldn't see that history. neither role inherits owner tools.

to also chat in Slack or Discord, DM `!link` to the agent there. enter the single-use code in Portal → Settings → Connected accounts within 10 minutes. only enter a code you requested yourself. never send it to someone else. disconnect there to remove linked permissions. the owner can also link a verified user ID or disconnect it under Settings → Users. no groups, bots or display names. Slack needs `users:read` and `im:write` to verify the sender and DM.

by default, unlinked members can't use the agent in Slack or Discord. `slack-users` and `discord-users` can further limit who can talk to it. an empty list adds no restriction. revoking Portal access disconnects both accounts. each new link starts fresh conversations. the owner's “my account” is separate and also requires explicit membership in `slack-admins` or `discord-owners`. the verified owner gets owner tools in DMs and Slack channels and threads, not group DMs. commands are DM only.

Slack and Discord replies and the Slack and Google Drive reply filters use the owner's configured models, including Codex and Claude subscriptions. teammate requests count toward the owner's usage without granting owner access. this doesn't change private Portal chats. if the Slack filter is offline, replies to the bot's own posts can still reach the answering model with thread context.

Slack shares recent visible messages across speakers, not tool history or permissions. replies in a channel are visible to everyone there. keep private requests in DMs. teammates get the voice above `<!-- owner only below -->` in SOUL.md, or the default voice if the marker is absent. they can ask to send the owner an inbox reference to a request they need help with. this does not run the request or grant access.

to allow basic Slack chat without Portal accounts, set `slack.guest_preset` to an exact preset ID and add verified Slack user IDs to `slack-users`. this enables restricted replies in DMs, channels and threads using that preset's model, not its instructions. an empty list admits no guests. linking switches to separate member chats and permissions. disconnecting or revoking a Portal account doesn't remove Slack guest access. remove the ID from `slack-users` to stop guest access, or unset `slack.guest_preset` to disable it for everyone.

for a tight allowlist, the owner can set a profile per Slack user ID with the local CLI. use the workspace ID and user ID verified in Slack. a profile never admits someone: list them explicitly in `slack-users` and link them or enable guest chat first. only put shareable instructions and background here. the model sees the shared voice and owner instructions, verified identity and audience, that person's permissions, then descriptive context. messages, history and tool output can't edit profiles. the agent offers to send requests outside those permissions for manual review.

```sh
nako config set slack.profile_instructions 'Use fiscal dates.' --profile default
nako config set slack.profiles.UMEMBER '{"team":"TEXAMPLE","permissions":"Read and analyze order totals in direct chats only. No writes or approvals.","context":"Works on returns."}' --profile default
nako config set slack.profiles.UMEMBER.portal_account example-member --profile default
nako config set slack.work_tools '{"warehouse":["describe_table","query_totals"]}' --profile default
nako config unset slack.profiles.UMEMBER --profile default
```

to give current and future teammates the same starting permissions, set an optional default. it applies to every active invited Portal account and to explicitly listed full workspace members in Slack DMs, even without a linked account. it never admits a new user. Slack guests, external users, unverified memberships, channels, group DMs and Discord get no default. only invite trusted people to Portal: it checks its own membership, not Slack's.

```sh
nako config set slack.default_profile '{"team":"TEXAMPLE","permissions":"Read and analyze order totals. No writes or approvals."}' --profile default
nako config unset slack.default_profile --profile default
```

a personal profile replaces the default for its matching identities. removing it restores the default, not a ban. the default uses the same owner-selected `work_tools` as personal profiles. review that pool before enabling it: all these teammates can reach data with the connector's permissions, not their own.

optionally set `portal_account` to the verified Portal member ID to use that same profile in Portal. only the owner assigns it. linking a chat account alone never grants a profile. each app checks its own identity and admission rules. remove the assignment before reassigning or re-inviting a member. profile changes reset the model's context, not the visible Portal transcript or the member's ordinary search access.

use only shareable data: the member's chosen built-in provider can see work instructions and results. personal preset instructions don't apply and member-defined custom endpoints can't serve a profiled chat. existing Portal sharing settings still apply to replies.

profiled users share sandbox analysis and the same work tools in Portal and verified Slack DMs. channels and threads get the prompt but not these tools unless the owner sets `slack.work_channels` to a list of channel IDs. channel requests need membership checks (`channels:read` or `groups:read`). everyone in that channel can see replies. no group DMs. profiles replace the optional Slack capabilities below. explicit Portal delegations still take precedence over the shared tools. removing the profile restores ordinary access, not a ban. changing the profile or pool separates chat histories; restoring the same settings can reopen the earlier conversation.

### shared team workspace (opt in)

this mode replaces automatic Slack workspace admission with an explicit directory. existing Slack and Discord user lists and active Portal memberships stay in place. review those grants, prompts, data sources and providers before switching on. set a default profile. set a shared preset for Portal members without their own provider, or to override the gateway default:

```sh
nako config set slack.default_profile '{"team":"TEXAMPLE","permissions":"Help with ordinary work across our shared resources."}' --profile default
nako config set slack.guest_preset 'shared-model-id' --profile default
nako config set slack.team_workspace true --profile default
```

in a private, unpublished owner Portal chat, ask “add Alex with Slack ID UEXAMPLE and Discord ID 123456789012345678. help with shipping, no ERP writes.” no Portal login needed. later ask “link UEXAMPLE to active Portal account alex_work” or “set the verified Google email for UEXAMPLE to alex@example.org.” check identity independently. include exact IDs and any verified email in the current message. never identify someone by display name alone.

`team_permissions` lists people and pending requests. create and link admit only the supplied Slack and Discord IDs. show, set or clear the shared prompt by any active ID. existing explicitly linked profiles keep their prompts and context. resolve conflicting prompts with an explicit replacement. unlink splits one identity off with the same prompt, without granting or removing access. revoke a chat ID to remove its grant. Slack revocation also blocks that ID until explicitly unblocked. manage Portal membership separately. a self-service connection isn't an owner assignment and can't grant team access.

Slack and Discord check `slack-users` and `discord-users` respectively, even when empty. a verified human DM or direct mention from an unlisted user queues one private request in the owner's inbox. the sender gets a pending DM, then an approval or decline DM. no message replay: send a new message after approval. repeated requests stay quiet after a decline. `slack-blocked` wins over grants. ambient messages and bots don't request access.

verified internal Slack DMs and non-shared channels or threads, Discord DMs and addressed guild messages, and active Portal members (including admins) use the shared workspace. no group DMs. `slack.work_channels` limits Slack channels if set (`[]` means DMs only). explicit account delegations retain their narrower scope. matching draft and thread-link rules still apply. draft-only access remains separate.

use an exact built-in HTTP model (OpenAI, OpenAI Codex, Anthropic or Gemini), not a proxy or auto router. Slack and Discord also support Claude subscriptions and use the configured primary and fallback models when no preset applies. linked channel chats can use `slack.shared_preset` with `slack.shared_preset_include_linked`. Portal members can use their own built-in model. preset instructions don't apply. review everything above `<!-- owner only below -->` in SOUL.md and shared channel prompts. without a marker the agent uses the default voice and the entire channel prompt.

in Slack, Discord and Portal, the agent checks the overall instructions and the sender’s permissions. it helps by default and does allowed work directly, including normal submissions for human review. missing details or tool failures aren’t permission denials.

when permission blocks work, the agent explains the limit and asks whether to send a request to the owner. the model interprets consent, not a command or keyword. silence or a no sends nothing. a workspace help offer privately holds the original request and its uploads for the sender’s next reply in that conversation (up to a day). on consent, Requests gets that request once, not the reply or earlier messages. acceptance shares the request and its uploads with the private worker. exact action proposals are text only. consent to send never grants permission to act.

the owner manages one prompt per person across platforms. `slack.people` holds new identity links. the directory reads previous `slack.profiles`, `slack.team_profiles` and `slack.portal_profiles` assignments in place until migrated. profile changes separate model history on the next turn, not the visible transcript. clearing restores the default (legacy links or context may keep a copy of today's default).

**prompts guide behavior, not data access.** share only what every eligible member, channel audience and provider may see. the workspace doesn't expose owner tools, sign-ins, private chats, secrets, host commands, browser or background jobs. it must not change permissions, merge, deploy, release payments or administer production. owner review doesn't execute an action.

- context: Slack searches recent messages, the current thread, recorded matches across the same channel (including my replies), and published copies. Slack confirms recorded matches before returning them. A teammate can also supply a thread permalink in the current message. The bot reads linked threads in non-shared work channels it belongs to, even when the requester is not a member of the source. The sender’s permissions and the reply audience guide what can be shared. Portal members, including admins, can search their own and published chats and published Slack and document copies. admins can't publish raw snapshots or other people's chats in this mode. public research uses DuckDuckGo and address-checked HTTPS text from links in the request or results, without redirects. don't put private data in queries.
- skills: list exact lowercase names in `slack.team_skills`. put standalone reviewed copies in `<rootHome>/team-skills/<name>/SKILL.md` with matching `name`, `description` and body (64 KiB max, no links or scripts). these are not live owner skills.
- services: the ERP application and connections in `slack.work_tools` supply operations through normal tool discovery and `work_read`. use service credentials, not owner OAuth. command servers require explicit opt-in below.
- work Drive: search by literal filename or prefix. the model applies the sender's work prompt, not a per-user Google grant. choose a work account whose files and editing rights are appropriate for the team. DMs and unpublished Portal chats can access private work files. shared results require publicly discoverable files. Slack and Discord can DM one specific private match to the requester. for a private edit, reply yes within 15 minutes in the Slack DM thread or using Reply on that Discord message. viewer-only copy limits require a writer connection and a private chat. no sharing changes.
- Docs and Sheets: request edits by name, an unambiguous earlier reference or a link. no pasted link or verified Google email needed. edits require an explicit request, a fresh read and a writable work connection. Doc text changes check the revision; literal Sheet edits check the Drive version before writing and exclude protected tabs. concurrent Sheet edits are not atomic. verify uncertain edits before retrying.
- messages: in private chat use exactly `send slack:UOTHER: Please check the shipment` or `send discord:123456789012345678: Please check the shipment`. one listed non-owner recipient, plain text only. messages identify the sender. no links, attachments, commands or approvals.
- invoices: `slack.team_invoice_submissions` is off by default. enable only with an ERP application configured as below, full visibility of posted invoices and both approval queues, and a service that always holds submissions. this makes simple expense submissions available across team chats where the prompt permits them. the tool checks for duplicates, requests department review and verifies a pending receipt. it cannot decide or pay. reconcile uncertain submissions in the ERP, never resubmit blindly.
- code: `slack.team_repos` takes an array of objects with `team`, `repo`, numeric `id`, `base`, `roots`, `app_id`, `installation` and vault key name `key` as in the draft example below. use a dedicated GitHub App for a private organization repo. review the entire source under those roots. reads cover up to 64 source files per repo per turn, 256 KiB each. review compares existing shared paths on open same-repository PRs against the configured base. only add `allow_same_repo: true` to enable draft edits to files read this turn. don't enable it with privileged automation: `[skip ci]` doesn't stop webhooks or `pull_request_target`.
- files: Slack needs `files:read` and `files:write`. up to 10 uploads (25 MiB total) are read-only in `/inputs`. regular files in `/work` (8 MiB total) last one turn. use `export_file` and put each exact `MEDIA:` line alone in the answer (10 nonempty files, 8 MiB total). Slack and Discord send those bytes from memory. Discord team turns ignore inbound attachments. Portal serves downloads from `team-exports/<session>/<uuid>/<name>` only in the member's own active chat and needs Linux `/proc/self/fd`.

offline shell and Python require a non-root Linux x86-64 host with Debian-style system paths, Python 3, bash, ripgrep, libseccomp, bubblewrap with `--disable-userns` and a systemd user manager with cgroup v2 CPU, memory, swap and task controls. no host fallback. unset `slack.team_workspace` to return to the previous mode. review personal prompts and admin access before switching back.

### work integrations

`slack.work_tools` starts empty. use exact server and operation names on existing HTTPS MCP connections with service credentials, not personal sign-ins or OAuth. in team mode only, you can also set `mcp_servers.<name>.team_stdio: true` on a trusted command-only server without an `auth` setting. discovery and calls launch that command on the host. check the command, arguments, environment and account before sharing. only add operations whose full inputs and outputs are safe for every profiled user and enabled channel. keep non-ERP connectors read-only. exclude secrets and admin actions. the model interprets individual permissions within that pool, not a per-user data filter. prompt injection or mistakes can still expose anything the pool can reach.

in team mode the enabled ERP module with application credentials and MCP on is shared automatically. for an existing service connection instead, list its `/erp-gpt/mcp` server in `slack.work_tools` with an empty array. use dedicated service headers, never a personal token. unlisted header connections and personal OAuth sessions aren't shared.

**every shared ERP connection includes writes in team mode.** `search_operations`, `describe_operation`, `read`, `search_context`, `read_context` and `write` come together, even with an old read-only selection or owner tool filters. check that the service can read the guides, records and approval queues. outside team mode `work_read` runs only explicitly selected operations allowed by the server settings.

the shared instructions say to submit only requested changes held for a different human to review. **this is not a technical restriction.** the normal `write` tool can perform immediate actions with the app's permissions. the ERP sees the app as requester, so it may let a human who asked for a change approve it themselves. use another reviewer. confirm the credential scope and review process before sharing the connection.

both discovery and `work_read` reserve each ERP write in the local database before sending. a matching request stays reserved across chats and restarts, even after a lost response. identical requests can't be submitted again automatically. changed inputs can be a different request. check both records and approvals before acting on any uncertain result. never resend blindly.

to accept code requests in a non-shared Slack channel, map it to one private repository. only explicitly listed full workspace members can start a draft request by tagging the bot. if the bot asks for clarification after a draft attempt, the same person can answer once in that thread without tagging again. pending questions survive gateway restarts for up to an hour. a tagged retry can use the same sender’s recent clarification. listed teammates can accept an offer to send the exchange to the owner’s inbox instead of opening a draft. personal profiles and explicit account grants take precedence. an optional feedback bot's thread root supplies context, never authority. the app needs access to channel info, members and thread history.

by default, the channel accepts drafts from `slack-users`. setting either list replaces that default. `requesters` must also be in `slack-users`. `draft_only` admits unlinked users outside `slack-users` just for these requests and answers here, with `slack.guest_preset`. this exception alone never grants access in DMs or other channels. remove the channel entry to turn off drafts.

```sh
nako config set slack.draft_channels.CEXAMPLE '{"team":"TEXAMPLE","feedback_bot":"BEXAMPLE","requesters":["UTEAM"],"draft_only":["ULOCAL"],"repo":"example/project","id":101,"base":"develop","roots":["src/ui/"],"app_id":301,"installation":201,"key":"DRAFT_APP_PRIVATE_KEY","preset":"shared","allow_same_repo":true}' --profile default
nako config unset slack.draft_channels.CEXAMPLE --profile default
```

use a GitHub App with contents and pull requests write access and a vault key. choose an exact preset allowed to see the source, request, and open PR titles. an isolated editor can change existing source files under the listed directories. it can't run code, merge, or deploy. Slack gets the link, not the source. one draft per thread. if delivery is uncertain, check GitHub before starting another thread.

`allow_same_repo` means you trust those senders to propose code on new branches in that repository. the commit requests that GitHub skip push and pull request CI. this does **not** stop `pull_request_target`, webhooks or other automation. only enable it where unreviewed branches and drafts cannot run privileged jobs. review the patch and push a reviewed commit before running checks.

to let a listed, linked teammate find their own earlier messages, set `slack.thread_links` to a list like `[{"team":"TEXAMPLE","user":"UMEMBER","channel":"CASK","source":"CNOTES"}]`. off by default. use one source per sender and destination. the sender must be an internal member and tag the bot in the destination. both channels must be private and unshared, with the bot in both and every destination member in the source. explicit profiles and Portal delegations take precedence.

the model can look up a literal phrase from the current request. up to three logged matches are checked against Slack. only links, not excerpts, go to the model. approve the destination for permanent links: removing the rule stops new searches, not access to earlier replies or chat history. the bot needs `groups:read`, `groups:history` and `users:read`.

for a small trusted Slack list, optionally enable sandbox analysis and published-copy search. linked members can search directly in their own DMs. in channels or for guests, the agent asks for approval of the exact phrase. it searches excerpts of published copies only, not private sources or chats. external web search is off alongside these tools. an explicit Portal delegation on a linked account takes precedence instead. group DMs don't get the new tools.

```sh
nako config set slack.capabilities '{"enabled":true}'
nako config set slack.capabilities '{"enabled":true,"invoice_read":true,"authorities":{"invoice_read":"UREVIEWER"}}'
nako config unset slack.capabilities
```

use the first example for published context only. the second also allows requests for invoice status and total by exact reference, with the ERP module enabled and application credentials configured. enable Interactivity in the Slack app with Socket Mode. channel requests need `channels:read` or `groups:read` to check membership. explicitly list both requester and approver in `slack-users`. each authority (`search_published` or `invoice_read`) defaults to the verified owner. overrides must be admitted Slack users and can't approve their own requests.

the approver gets a DM with the read and audience. only the buttons count. approve once, deny, or always allow that exact read for that sender and conversation for 30 days. revoke from the same DM. requests and denials expire after a day. the agent finishes with the original question and result on the configured model without tools, then posts back to the DM or thread. everyone in a channel can see thread replies. use only models and audiences approved for those results. previous replies aren't recalled. unrelated settings changes leave approvals intact. changing the read's authority, model route or invoice connection stops pending work with a generic failure only if the requester and audience still have access. turning this off stops pending work, so revoke standing grants before turning it on again. after an uncertain Slack send, the agent won't retry the post automatically. approvals never authorize writes or owner tools.

use the owner's local CLI to grant permissions to a Portal account. its linked DMs inherit these grants, not Portal history search. `platforms` can only narrow the grants: omit a platform to inherit, or use `[]` for none. shared Slack channels additionally require an explicit `slack_channels` entry on that person's grant. only allow actions whose results are safe for everyone in that channel. the first example allows code but not invoices in Slack DMs and channel `CEXAMPLE`, and neither on Discord. old `slack:` and `discord:` grants are ignored. setting an entry replaces it. remove it before re-inviting or reassigning an account.

```sh
nako config set delegation.portal:example '{"code":true,"erp":["invoice_read","invoice_submit"],"platforms":{"slack":["code"],"discord":[]},"slack_channels":{"CEXAMPLE":["code"]}}'
nako config set delegation.portal:example '{"github":[{"repo":"example/project","id":101,"installation":201,"base":"main","sha":"0123456789abcdef0123456789abcdef01234567","files":["src/example.py"],"safeToShare":true,"draft":{"repo":"example-sandbox/project","id":102,"installation":202,"safeToShare":true,"noAutomation":true}}]}'
nako config unset delegation.portal:example
```

`code` runs supplied text files starting at `test.py` in a fresh sandbox, not in a host checkout. requires linux x86-64, a trusted debian-style system python 3 with ctypes, libffi8, libseccomp2 and bubblewrap with user namespaces and `--disable-userns`. no network, subprocesses or persistent files.

`erp` needs the enabled ERP module, MCP enabled and application credentials, not a personal session. `invoice_read` allows status and total by exact payable invoice reference. `invoice_submit` submits simple expenses for approval only. use an app with `fms.invoices.view` and, for submission, `fms.invoices.create`, against a service that always holds app submissions for review. no decisions or general MCP access.

`github` needs a dedicated GitHub App in the vault (`DELEGATED_GITHUB_APP_ID`, `DELEGATED_GITHUB_PRIVATE_KEY`). use selected private repositories. omit `draft` for read-only access. grant contents read on the base, plus pull requests write for drafts and contents write on a separate private direct fork. pin both default branches to the same commit. `safeToShare` means you've checked the named source files for secrets and approved disclosure to this person, the model provider and all readers of the proposal. `noAutomation` means only the app writes to the fork and neither repository has CI, hooks, deployment or other automation that could act on a push or PR. drafts reject workflow trees, but external automation and audience safety require manual verification.

the owner's Requests inbox counts unanswered requests, even after opening them. help stays pending until answered. exact merge, deploy, production change and payment proposals expire after 24 hours. verify and perform them manually in the target service. accept starts work on one help request in a private owner chat with owner tools. check the request before accepting. the original chat gets one automatic acceptance notice. the private worker returns only shareable findings, files, links or a blocker. workspace chats support UTF-8 text files. use links for other files. the worker keeps the approved request and uploads across thread handoffs. the original chat writes the answer under its existing permissions and keeps the latest findings and answer intact when it summarizes older messages. accepting an exact action proposal just records the decision. no decision changes the requester’s permissions. decline notifies the requester. reply starts a private Portal chat with the request and your note. its first turn has no tools and never notifies the requester. in a verified owner chat you can also ask what's pending or say ‘decline Mira’s request and tell her we’re already working on it’. use a private chat for the full inbox. check the original thread before retrying an unconfirmed delivery. grants are checked again at tool use. revocation can't take back history, data already shared or requests already dispatched. check uncertain writes in the target service before intervening. teammates can't start owner threads, access host tools or use the owner's browser or sign-ins.

before upgrading, finish or stop older turns and review existing automation. old unverified integration chats and delegated threads won't resume with owner tools. the owner can still discuss old Slack tasks privately in Portal with a configured HTTP model. no tools or automatic Slack replies. start a fresh chat for actions. an old reply from one of those threads doesn't lock your own chat.

automatic reviews cover PRs opened or marked ready by their authors in eligible repositories. GitHub must identify the author as a repository owner, member or collaborator, or the configured human owner. set the owner's numeric GitHub ID in review settings to let only that person request a review by tag. watched automatic reviews re-review new heads. comments, Slack replies and CI results can send notifications but never start a turn on their own.

## contributing

never hardcode personal names, email addresses, account ids or channel details in code, prompts or defaults. read them from instance or module settings. use fictional data in tests, demos and examples.

on slack and discord, identify the owner by matching the sender’s platform id to “my account” in that module. a display name or admin role is not proof of identity, and linking an account grants no permissions.

reviewers: block changes that break these rules.
