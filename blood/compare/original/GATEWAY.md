# Original gateway tests against Blood

The tests in `portal/server/gateway/tests`, unedited, run one at a time by `run.ts`. The results mean the same as in `PORTAL.md`: "covered" needs named Blood checks or replays that together assert everything the original does. "Partly" names checks of the same area and still counts as not covered.

Counts: 4 pass, 143 covered, 236 not covered (27 of them partly), 2 can't apply, 385 in total.

Of the 385, 372 pass without asking Blood for anything, 4 pass and 2 fail after reaching it, and 7 did not run. The covered and partly rows were matched by reading the tests, not by running the originals against Blood.

Replays are in `compare_access/`. The `.py` and `.ts` checks are in `compare/`.

| File | Test | Result | Note |
|---|---|---|---|
| admissions.test.ts | duplicate contact, concurrent delivery and lost receipts produce one owner request and one private status per decision | covered | admissions_tests "asking twice makes one notice for the owner and one private note per decision, even when a note's receipt is lost" and "a crash right after telling the owner doesn't tell them twice" |
| admissions.test.ts | a decision replaces a queued pending DM, a decline stays quiet and revocation cancels stale approvals | covered | admissions_tests "a decision replaces a waiting note, a decline stays quiet, and an approval that was taken back is never sent" |
| admissions.test.ts | self-service link codes cannot override a later owner assignment in either direction | not covered | Issuing link codes is not ported. |
| approval.test.ts | the owner gets one exact, attributed request per action and requester until expiration | covered | requests_tests "the owner gets one exact, attributed proposal per action and person until it expires" |
| approval.test.ts | accepting an exact payment proposal stays manual and sends no receipt | covered | requests_tests "accepting an exact payment only records it: no chat, no notice and no work" |
| approval.test.ts | incomplete, forged and revoked requests never reach the inbox | covered | requests_tests "an incomplete, forged or revoked proposal never reaches the inbox" |
| chat-names.test.ts | a new chat is named once and keeps its name when it hands off | covered | server.py "a new chat is named once and keeps its name when it moves" |
| chat-names.test.ts | a name that arrives after the chat handed off lands on the thread it continues in | covered | server.py "a name that arrives after the chat moved lands on the thread it goes on in" |
| chat-names.test.ts | a first message that says nothing is named from the reply, and a name you set meanwhile wins | covered | server.py "a first message that says nothing is named from the reply" and "a name you set meanwhile wins" |
| chat-names.test.ts | an unnamed chat goes by its first message, across handoffs without attachment paths or transport headers, else Untitled | covered | feeds_tests "an unnamed chat goes by its first message without attachment paths or transport headers, else Untitled" |
| comment-watch.test.ts | a new Drive mention and its follow-ups share one chat and appear once in the gateway log | not covered | The Drive comment module is not ported. |
| comment-watch.test.ts | assigning a home overrides the file chat until removed, without replaying either chat's requests | not covered | The Drive comment module is not ported. |
| comment-watch.test.ts | the owner subscription filters Drive mentions but external requests still only produce links | not covered | The Drive comment module is not ported. |
| comment-watch.test.ts | outside requests are links, never turns or instructions, even alongside an owner's ask | not covered | The Drive comment module is not ported. |
| comment-watch.test.ts | polling recovers mentions across user and shared drive pages, even with no watches | not covered | The Drive comment module is not ported. |
| comment-watch.test.ts | an ask for nako reaches the home thread once, and notes or comments without nako never do | not covered | The Drive comment module is not ported. |
| comment-watch.test.ts | a follow-up in a thread nako replied in reaches the home thread without naming nako | not covered | The Drive comment module is not ported. |
| comment-watch.test.ts | a send that fails is retried and lands once | not covered | The Drive comment module is not ported. |
| comment-watch.test.ts | a send the home thread got, but whose answer was lost, isn't sent again | not covered | The Drive comment module is not ported. |
| comment-watch.test.ts | the inbox hears about each new or edited nako reply with a link to its comment | not covered | The Drive comment module is not ported. |
| comment-watch.test.ts | an inbox ping that fails is sent on the next check, once | not covered | The Drive comment module is not ported. |
| comment-watch.test.ts | comments older than the watch aren't sent, and ones made before its first check are | not covered | The Drive comment module is not ported. |
| comment-watch.test.ts | an ask the home thread can't take for an hour goes to the inbox | not covered | The Drive comment module is not ported. |
| comment-watch.test.ts | a check that can't read its list doesn't stop the next one | not covered | The Drive comment module is not ported. |
| comment-watch.test.ts | files added or removed at the same moment all keep their change | not covered | The Drive comment module is not ported. |
| comment-watch.test.ts | a Drive sign-in that fails to load shows as the file's last error, and the next check still runs | not covered | The Drive comment module is not ported. |
| comment-watch.test.ts | reassigning a home skips old mentions and delivers new ones | not covered | The Drive comment module is not ported. |
| comment-watch.test.ts | prior Drive usage enables both modules and brings watched files along, and turning one off sticks | not covered | The Drive comment module is not ported. |
| comment-watch.test.ts | neither module turns on without prior Drive usage | not covered | The Drive comment module is not ported. |
| comment-watch.test.ts | an event arriving during a poll delivers the later ask without waiting for another poll or repeating it | not covered | The Drive comment module is not ported. |
| comment-watch.test.ts | a failed Drive read leaves the event pending; a retry, duplicate and backup poll deliver one ask | not covered | The Drive comment module is not ported. |
| comment-watch.test.ts | Drive watches omitted from the list renew before expiry and removing a file leaves other topics alone | not covered | The Drive comment module is not ported. |
| comment-watch.test.ts | a restart between posting and recording a batch doesn't resend an ask alongside a new one | not covered | The Drive comment module is not ported. |
| comment-watch.test.ts | a verified Drive wake-up covers new My Drive items and delivers a new share’s first ask without a timer | not covered | The Drive comment module is not ported. |
| config-db.test.ts | ignores config.yaml on disk and applies live DB edits on the next turn without a restart | covered | slack_agent_tests "config.yaml is ignored, and settings edited while Nako runs reach the next Slack thread" |
| config-db.test.ts | config CLI reads and edits settings in the database without touching config.yaml | not covered | The config command is not ported. |
| config-db.test.ts | resolveDatabaseTarget prefers NAKO_DATABASE_URL env over .env, then a 0.3.12 config.yaml until a newer release used state.db | not covered | No Blood check found that asserts this. |
| cron.test.ts | match the minutes standard cron fires in | covered | cron_tests "cron expressions match the minutes standard cron fires in, and find the next one" |
| cron.test.ts | find the next minute they fire | covered | cron_tests "cron expressions match the minutes standard cron fires in, and find the next one" |
| cron.test.ts | fires due jobs once, routes their output, and records the run in jobs.json | covered | cron_tests "due jobs run once, reach their chats and are recorded without losing unknown fields" |
| cron.test.ts | records a failed run and a failing script as errors without stopping the job | covered | cron_tests "a failing agent or script is recorded and the job stays scheduled" |
| desktop-sign-in.test.ts | originAllowedForItem enforces exact Okta tenant and loopback port origins while allowing accounts.google.com for Google logins | not covered | Browser sign-in on desktops is not ported. |
| desktop-sign-in.test.ts | only the owner can list saved logins, never passwords or TOTP secrets | not covered | Browser sign-in on desktops is not ported. |
| desktop-sign-in.test.ts | submits the Google password only for a Nakopass sign-in, not a retired provider or a signed-in session | not covered | Browser sign-in on desktops is not ported. |
| desktop-sign-in.test.ts | Okta flow selects Password then Google Authenticator TOTP over Okta Verify push, and never leaks secrets | not covered | Browser sign-in on desktops is not ported. |
| desktop-sign-in.test.ts | refuses mismatched logins and does not launch a passkey without a matching saved key | not covered | Browser sign-in on desktops is not ported. |
| desktop-sign-in.test.ts | signs in to a generic single-page form with a saved Nakopass login | not covered | Browser sign-in on desktops is not ported. |
| desktops.test.ts | retired desktops cannot be opened or replaced with a new desktop of the same name | not covered | Task desktops are not ported. |
| desktops.test.ts | a chat's desktop is stopped when idle and purged when its chat is archived | not covered | Task desktops are not ported. The original did not run here either. |
| desktops.test.ts | a recurring task keeps its desktop and stack across runs, even after the first chat is gone | not covered | Task desktops are not ported. The original did not run here either. |
| desktops.test.ts | a viewer only controls the desktop it opened, not a later one with the same name | not covered | Task desktops are not ported. The original did not run here either. |
| desktops.test.ts | only a desktop an owner opened holds a vault token, coworkers can't use it, and stopping it ends the token | not covered | Task desktops are not ported. The original did not run here either. |
| desktops.test.ts | a pinned desktop an owner opens holds a vault token too, and coworkers can't use it | not covered | Task desktops are not ported. The original did not run here either. |
| desktops.test.ts | desktops nobody owns are never reaped, and can still be purged explicitly | not covered | Task desktops are not ported. The original did not run here either. |
| discord-guest.test.ts | Discord gives the owner full tools without sharing private replies and shares the assigned work profile with Portal | not covered | No Blood check found that asserts this. |
| discord-module.test.ts | only a human DM or guild mention requests Discord access, with one private notice and no chat | covered | connectors.py, from "forged tags, bots, webhooks, group chats and someone else's DM never ask for access on Discord" to "the owner gets one notice each with their ID, and their words are kept nowhere" |
| discord-module.test.ts | without host opt-in Discord ignores listed and unlisted teammates | covered | discord_route_tests "without the owner's opt-in Discord ignores listed and unlisted teammates…" |
| discord-module.test.ts | a listed Discord sender receives only staged bytes and revocation stops resumed replies even with an empty list | not covered | Partly: discord_flow_tests. |
| discord-module.test.ts | Discord no longer issues link codes and still suppresses pasted codes | covered | discord_route_tests "Discord gives out no link codes, and a pasted code is never answered or logged however it arrives" and connectors.py "a thumb on a message that holds a link code saves no vote, and the code isn't logged" |
| discord-module.test.ts | resumed Discord replies stop at ACL revocation or unlink, and re-linking opens a fresh chat | covered | discord_flow_tests "replies to an old Discord chat stop when its person is removed or unlinked…", "losing access before a reply, or while it waits out a rate limit, stops it" and "a notification to a Discord chat from before a new link is refused…" |
| discord-module.test.ts | a handover resumes Discord's session in the new Nako, each message is answered once, and the old Nako can still send while it finishes | not covered | Partly: discord_socket_tests. |
| discord-module.test.ts | Discord connects only while enabled, and --no-discord keeps it off | not covered | Partly: connectors.py. |
| discord-module.test.ts | imported Discord history offers no account, DM destination or way to send a reply | covered | server/modules_tests "Discord history imported from another connection offers no account and nowhere to send" and host_tools_tests "an imported chat can't be sent to, and DM me never falls back to the home channel" |
| discord-module.test.ts | a verified Discord account receives DM me without becoming an owner, and clearing it cannot send to the home channel | covered | connectors.py "a checked Discord account gets DM me, and picking it makes nobody an owner" and "once it is cleared, DM me fails instead of using the home channel", and slack_flow_tests "a tool's message is held back as soon as the owner's account is cleared or changed, or the module is turned off" |
| doc-sync.test.ts | bootstraps Drive docs, paged sheets, slides, and CSV into docs-view and search_context without spurious commits | not covered | Document sync is not ported. |
| doc-sync.test.ts | handles incremental change feed idle poll, retry queue, dirty-file protection, move, and trash | not covered | Document sync is not ported. |
| doc-sync.test.ts | leaves the same chunks and search results as indexing the final sheet from scratch, and keeps untouched chunks | not covered | Document sync is not ported. |
| doc-sync.test.ts | refreshes expired Google OAuth tokens, backs off on rate limits, and fails fast on forbidden 403 | not covered | Document sync is not ported. |
| doc-sync.test.ts | authenticates ERP context with session cookie, rotates & refreshes tokens, paginates, dedupes linked docs, and trashes deleted docs | not covered | Document sync is not ported. |
| doc-sync.test.ts | tracks sync health, alerts after 3 failures with cooldown, emits recovery, and skips unconfigured providers | not covered | Document sync is not ported. |
| doc-sync.test.ts | a sync write waits while another process has the index locked | not covered | Document sync is not ported. |
| doc-sync.test.ts | syncs Drive outside the gateway process, and a sync process that dies counts as a failed sync | not covered | Document sync is not ported. |
| doc-sync.test.ts | caches slide PDF + PNG previews outside git, skips PDF re-export on unchanged revision, and cleans up on shrink/trash | not covered | Document sync is not ported. |
| graceful-restart.test.ts | a restart lets a running tool finish, then the next start continues the turn from its result | not covered | Blood has no check of continuing a turn after a restart. |
| graceful-restart.test.ts | a tool still running at the time limit is stopped, and the turn continues after the restart knowing why | not covered | Blood has no check of continuing a turn after a restart. |
| handoff.test.ts | a full chat hands off to a linked thread that starts from Nako's note and answers the new message | covered | server.py "a full chat moves and answers there" and "the next thread keeps the name and starts from the note alone, and a refresh from the question reads across" |
| handoff.test.ts | a chat below the line stays put; /handoff, with or without a goal, hands off right away; handoff: false keeps the chat | not covered | Partly: server.py and turn_tests. The server has no way to send /handoff as plain text yet. |
| handoff.test.ts | switching models hands off on the next turn, with the note written by the model the chat left | covered | server.py "after a model switch the old model writes the note and the new one answers" and "a model picked in the window moves the chat once, and the next message stays" |
| handoff.test.ts | switching away and back before the next message keeps the chat where it is | covered | server.py "switching away and back before the next message keeps the chat where it is" |
| handoff.test.ts | a turn the provider measured near the line hands off on the next message's first check, though the stored text is short | covered | server.py "a chat the provider measured near the line moves on its next message, though its text is short" |
| handoff.test.ts | a chat near the provider's advertised limit hands off even if the built-in window is larger | not covered | No Blood check found that asserts this. |
| handoff.test.ts | a chat measured at half of its model's 1M window is not handed off | covered | server.py "a chat measured at half of a 1M window stays" |
| handoff.test.ts | a thread that was already handed off is not continued a second time | covered | sessions_tests "a handoff continues a chat once and carries its settings" |
| handoff.test.ts | stale session ids keep resolving to the live thread across handoffs | not covered | Partly: sessions_tests "a handoff continues a chat once and carries its settings". |
| handoff.test.ts | archived chats stay out of the sidebar after a handoff | covered | server.py "an archived chat stays out of the list after it moves, and only its new thread is under archived" |
| handoff.test.ts | helpers for archived chats or Slack requests start archived unless explicitly made visible | not covered | Partly: server.py and connectors.py. A helper started from an archived chat, or from a thread that works for Slack, is not checked. |
| handoff.test.ts | a detached Skydive guide keeps knowledge access without desktop tools, while handed-off Dive tasks get full agent tools | not covered | No Blood check found that asserts this. |
| handoff.test.ts | a legacy prompt forces one handoff even below the limit with automatic compression off | covered | server.py "an outdated prompt still moves the chat, without tools", "and only once" |
| handover.test.ts | a handover keeps a running turn on the old release, relays its steering there, and new chats run on the new one | not covered | Release handover is not ported. |
| handover.test.ts | a background job an older release started reports its exit to the newest release | not covered | Release handover is not ported. |
| handover.test.ts | a release that fails after taking over gives ingress back to the one still serving | not covered | Release handover is not ported. |
| handover.test.ts | a routed update waits for desktop sharing to end and never reuses its grant | not covered | Release handover is not ported. |
| handover.test.ts | the portal keeps streaming and accepting messages through failed and successive cutovers | not covered | Release handover is not ported. |
| handover.test.ts | retiring and serving turns both stay working after the portal restarts | not covered | Release handover is not ported. |
| handover.test.ts | the 0.3.12 updater starts the router, rolls back a refusal and preserves a running chat | not covered | Release handover is not ported. The original did not run here either. |
| mcp.test.ts | connects, registers deferred tools, calls them, and enable/disable persists through onSaveEnabled | not covered | Partly: mcp_server.py. Blood does not keep the name and version a server gives for itself. |
| mcp.test.ts | a server that cannot start reports the error and registers nothing | covered | mcp_server.py "a failed server says why, and no key is shown", "tools of every server are found, without the switched-off one" |
| mcp.test.ts | refreshes an expired access token from mcp-tokens before connecting | covered | mcp_server.py "a login that is already over is renewed before the server is called", "only a server that asks for it is sent with every request" and "the page lists every server in order" |
| mcp.test.ts | a token renewed in .env is used on the next tool call, with no restart | covered | mcp_server.py "a key changed in .env works without a restart" |
| mcp.test.ts | a browser sign-in saves tokens, brings the server's tools back, and its link works once | covered | mcp_server.py, from "a sign-in starts with a page to open" to "its tools work with the new login" |
| mcp.test.ts | a signed-in server renews its session before it ends, with no tool call in between | covered | mcp_server.py "a login is renewed before it ends, with no call" |
| mcp.test.ts | ERP tools and search share a renewable application login without disclosing it or reviving a disabled server | not covered | No Blood check found that asserts this. |
| mcp.test.ts | personal ERP tools register under standard mcp__ names without a work_read wrapper | not covered | No Blood check found that asserts this. |
| mcp.test.ts | member ERP sends only the current grant to the exact endpoint and stops when access changes | not covered | No Blood check found that asserts this. |
| mcp.test.ts | member ERP reports denied operations and invalidates a rejected login without retrying a write | not covered | No Blood check found that asserts this. |
| mcp.test.ts | member ERP records distinct context edits once and keeps an uncertain save on hold across events | not covered | No Blood check found that asserts this. |
| message-log.test.ts | the log answers queries by channel, thread, kind and text, and one message comes back with everything about it | covered | replay message_log |
| message-log.test.ts | a Slack channel the log has never seen is read from Slack; one it has seen never is | covered | replay message_log |
| modules.test.ts | a module answers its webhook and gives its tools only while it's on, with the settings saved last | not covered | This module, or module management, is not ported. |
| modules.test.ts | a chat can keep using its desktop after handoff, but other chats and turns that outlive the module can't | not covered | This module, or module management, is not ported. |
| modules.test.ts | settings a running module can't use are refused and the old ones stay | not covered | This module, or module management, is not ported. |
| modules.test.ts | a disabled module cannot save an unrecognized secret value, even when its other settings are incomplete | not covered | This module, or module management, is not ported. |
| modules.test.ts | a module's message reaches its thread once, through a failed send and a lost answer | not covered | This module, or module management, is not ported. |
| modules.test.ts | a module cannot send an owner notification into a member thread | not covered | This module, or module management, is not ported. |
| modules.test.ts | a message follows a thread that was handed off | not covered | This module, or module management, is not ported. |
| modules.test.ts | a thread that refuses a message past its time loses it to the inbox | not covered | This module, or module management, is not ported. |
| modules.test.ts | opening a PR starts one review thread, and a bad signature, draft, bot or release starts none | covered | review_tests "opening a pull request starts one review thread…", reviews.py "a wrong signature is refused…". |
| modules.test.ts | tagging nako in a comment starts a review | covered | review_tests "the owner's tag starts a review…" and "opening a pull request…". |
| modules.test.ts | a teammate's ready PR and next push get reviews without an owner ID or free-form instructions | covered | review_tests "the owner's tag starts a review…" and "a new commit is reviewed again in its own thread…". |
| modules.test.ts | a failed re-review gets one more attempt unless the model started or the review already landed | covered | review_tests "a request that never reached a model is asked once more…", reviews.py. |
| modules.test.ts | a non-owner cannot tag for a review or open one on someone else's behalf | covered | review_tests "opening a pull request starts one review thread, and nobody else can start one for its author". |
| modules.test.ts | a stranger can't start a review or reach the thread watching a PR | covered | review_tests "opening a pull request…", "a stranger isn't heard…" and "a new commit is reviewed again…". |
| modules.test.ts | what happens on a PR lands in the gateway log once each, without CI noise | not covered | Partly: review_tests "what happens on a pull request is logged once each…" checks the saved rows, not the page of messages around one. |
| modules.test.ts | reviews get post-only updates once, not approvals, green checks or a routine merge | covered | review_tests "a stranger isn't heard, and trusted news is posted once…". |
| modules.test.ts | a Slack DM reply posts a notice once without sending the message into an owner turn | covered | reviews.py "other news is posted once, not shown to the model, without anyone's words". |
| modules.test.ts | explicit waits still report green CI and closure | covered | review_tests "an explicit wait hears green checks and closing…". |
| modules.test.ts | the scripts' open watches and first reviews carry over on the upgrade before the module is turned on | not covered | Moving the old scripts' state over is the TypeScript's upgrade step, which is not ported. |
| modules.test.ts | a review notice still refuses a thread with another user's messages | covered | review_tests "a notice for a thread with another person's messages goes to the inbox once its time is up". |
| modules.test.ts | an old automatic watch gets passive notices but starts a clean thread for the next review | covered | review_tests "an unclean thread gets notices but a new one does the next review…". |
| modules.test.ts | a module's prompt hint reaches the chats it picks only while it's on | not covered | This module, or module management, is not ported. |
| modules.test.ts | a pinned main desktop shares only on request and waits for Dive to hand off a standalone login | not covered | This module, or module management, is not ported. |
| modules.test.ts | stopping a reconnected takeover revokes desktop access | not covered | This module, or module management, is not ported. |
| modules.test.ts | Dive keeps driver reports restricted and hands the desktop to the owner’s chat before private work | not covered | This module, or module management, is not ported. |
| modules.test.ts | Dive takeover stays in the single persistent desktop chat, accepts verbal and typed confirmations, and hands off without replaying the owner request | not covered | This module, or module management, is not ported. |
| modules.test.ts | a fast Dive reply cannot take the place of the spoken owner request | not covered | This module, or module management, is not ported. |
| modules.test.ts | Dive voice calls keep interrupted commands, surface speech feedback, flush parked handoffs, and keep spoken requests attached across mute | not covered | This module, or module management, is not ported. |
| modules.test.ts | Skydive voice adapts its noise floor to steady fan noise and recovers from long speech | not covered | This module, or module management, is not ported. |
| modules.test.ts | Skydive stays off until enabled and follows only the selected desktop's control lease | not covered | This module, or module management, is not ported. |
| modules.test.ts | Nako calls submit speech without judging, steer a running task, flush on mute, and discard late transcriptions after hangup | not covered | This module, or module management, is not ported. |
| modules.test.ts | Dive shows visible text annotations while hiding nako_agent commands, allows handoff reminders, and bounds new calls in persistent chat | not covered | This module, or module management, is not ported. |
| modules.test.ts | Dive routes prefixed or detailed nako_agent handoff commands and private reports without relaying @label callouts | not covered | This module, or module management, is not ported. |
| modules.test.ts | Dive shows only ready actions once, without typed text, and retires batches on results | not covered | This module, or module management, is not ported. |
| modules.test.ts | Dive shows the co-driver's answer to spoken ‘Could you ask Nako which theme is selected?’ | not covered | This module, or module management, is not ported. |
| modules.test.ts | Dive shows the co-driver's answer to spoken ‘Which theme is selected?’ | not covered | This module, or module management, is not ported. |
| modules.test.ts | Dive shows the co-driver's answer to spoken ‘Is that the new theme?’ | not covered | This module, or module management, is not ported. |
| modules.test.ts | Dive shows a contextual follow-up answer without sending the private conversation to the driver | not covered | This module, or module management, is not ported. |
| modules.test.ts | Dive acts without waiting for Nako, keeps replies private and gets advice once for ‘Which color?’ | not covered | This module, or module management, is not ported. |
| modules.test.ts | Dive acts without waiting for Nako, keeps replies private and gets advice once for ‘’ | not covered | This module, or module management, is not ported. |
| modules.test.ts | Dive resumes only unfinished work after private sign-in and can still ask for guidance | not covered | This module, or module management, is not ported. |
| modules.test.ts | Dive keeps control for a separate account request until handoff and never sees the private reply | not covered | This module, or module management, is not ported. |
| modules.test.ts | only a Nako-led session can take over directly and its desktop access ends on report | not covered | This module, or module management, is not ported. |
| modules.test.ts | Dive delegates a background task once per request, and only the linked job can report back | not covered | This module, or module management, is not ported. |
| modules.test.ts | Nako stays out of a call to the owner's computer until Dive sends a command, then answers or starts the work | not covered | This module, or module management, is not ported. |
| modules.test.ts | a shared computer call waits for video before going live, then acts without a typed goal or a transcript | not covered | This module, or module management, is not ported. |
| modules.test.ts | a shared call survives speech notifications and clearing the last reply before a transcript | not covered | This module, or module management, is not ported. |
| modules.test.ts | local Dive keeps a safety check and a text reply out of desktop input, then shows completed actions | not covered | This module, or module management, is not ported. |
| modules.test.ts | local Dive renders pen drawings and positioned text annotations, erases and clears them, and suppresses internal control labels | not covered | This module, or module management, is not ported. |
| modules.test.ts | hosted Freefall trace applies only succeeded drawings and real pointer events, ignores failed commands, and hides internal control labels | not covered | This module, or module management, is not ported. |
| modules.test.ts | local Dive keeps the call going after a safety check blocks an action, and passes on the reason | not covered | This module, or module management, is not ported. |
| modules.test.ts | local Dive sends silent video and typed goals, acknowledges each action only after receipt, and never repeats a click | not covered | This module, or module management, is not ported. |
| modules.test.ts | local Dive runs what came before a hangup, then ends the call | not covered | This module, or module management, is not ported. |
| modules.test.ts | local Dive doesn't run what follows a confirmation nobody can give, and stays connected | not covered | This module, or module management, is not ported. |
| modules.test.ts | local Dive reports an unsupported action as failed and still runs the rest | not covered | This module, or module management, is not ported. |
| modules.test.ts | local Dive reports an offscreen click as failed and still runs the rest | not covered | This module, or module management, is not ported. |
| modules.test.ts | local Dive reports an unknown key as failed and still runs the rest | not covered | This module, or module management, is not ported. |
| modules.test.ts | local Dive follows absolute and relative positions through a drag split across batches | not covered | This module, or module management, is not ported. |
| modules.test.ts | local Dive still lets go of a drag after a failed command | not covered | This module, or module management, is not ported. |
| modules.test.ts | local Dive drops queued input and late receipts when the call stops during a shortcut | not covered | This module, or module management, is not ported. |
| modules.test.ts | local Dive blocks input without a recent picture of the screen and stays connected | not covered | This module, or module management, is not ported. |
| modules.test.ts | local Dive reports input the computer refused as failed, then keeps working | not covered | This module, or module management, is not ported. |
| modules.test.ts | local Dive holds Windows ctrl across a shifted shortcut and releases before scrolling down | not covered | This module, or module management, is not ported. |
| modules.test.ts | images are made on the signed-in subscription asked for, else the first in the owner's order, and settings offer only those set up | not covered | This module, or module management, is not ported. |
| modules.test.ts | a custom module from the owner's folder works like a built-in one, and broken ones are listed but stay off | not covered | This module, or module management, is not ported. |
| parity-polish.test.ts | evaluates cron expressions in IANA job.timezone (America/Los_Angeles) | covered | replay cron |
| parity-polish.test.ts | cronjob_manage writes origin that CronScheduler parses without dropping the job | covered | cron_tool_tests "only a chat that may still act can touch scheduled jobs…" and connectors.py "a job set up in a teammate's chat answers there once" |
| parity-polish.test.ts | wake gate skips LLM & delivery when script emits wakeAgent: false | covered | cron_tests "a monitor runs the agent only when its output changed, and a wake gate can stop it" |
| parity-polish.test.ts | monitor_script suppresses unchanged ticks and injects diff when changed | covered | cron_tests "a monitor runs the agent only when its output changed, and a wake gate can stop it" |
| parity-polish.test.ts | preloads skills, injects context_from self, suppresses [SILENT], routes failure_deliver, and attaches to session | covered | cron_tests "a job gets its skills and last report, a silent run posts nothing, and a failure goes to its own place" |
| parity-polish.test.ts | send_message appends MEDIA lines and routes target | not covered | Sending files to chats is not ported. |
| parity-polish.test.ts | group tools call Portal loopback API paths cleanly | covered | server.py "the group and preset tools answer as the TypeScript's do" |
| parity-polish.test.ts | spawn_thread starts a working portal thread and follows up on one | not covered | Partly: server.py. A caller or target whose work began with a stranger is not checked through the tool. |
| parity-polish.test.ts | Discord and Slack extract MEDIA:/path and upload files | not covered | Sending files to chats is not ported. |
| parity-polish.test.ts | user image attachments format as [Image attached at: ...] and hydrate into multimodal ContentPart[] | covered | server.py "files are saved privately" and "the model gets the image" |
| parity-polish.test.ts | reasoning effort persists & forwards to provider, and mcpAdd/mcpSetTools/mcpRemove persist in the database | not covered | No Blood check found that asserts this. |
| parity-polish.test.ts | execute_code provides json_parse, shell_quote, retry and terminal exports session/home env | not covered | Partly: tools.py checks json_parse, shell_quote and retry. terminal exports only the NAKO_ names, not the HERMES_ ones. |
| parity-polish.test.ts | PortalLink sends home param, and SQLite schema satisfies Portal group_overview/prs queries | not covered | No Blood check found that asserts this. |
| parity-polish.test.ts | Portal replays the first system prompt and original upload after a restart | covered | server.py "after a restart a chat replays its first prompt and upload exactly, and only a new chat gets the changed prompt" |
| passkey-extension.test.ts | agent-passkeys Portal route enforces owner auth, extension origin header, RP/origin match, and private key redaction | passes | Harness run. |
| passkey-extension.test.ts | Chrome extension click-to-arm saves passkey to Portal and Nako browser_sign_in asserts it on a fresh Chrome | passes | Saving the passkey reached Blood. The browser sign-in ran in TypeScript. |
| passkeys.test.ts | passkey redirect: waits for a pending navigation past an older error commit | not covered | Browser sign-in on desktops is not ported. |
| passkeys.test.ts | passkey redirect: verifies the account after an in-place update | not covered | Browser sign-in on desktops is not ported. |
| passkeys.test.ts | passkey redirect: prefers the key after verifying the YouTube account | not covered | Browser sign-in on desktops is not ported. |
| passkeys.test.ts | passkey redirect: rejects the wrong YouTube account | not covered | Browser sign-in on desktops is not ported. |
| passkeys.test.ts | passkey redirect: stops on an ambiguous account menu | not covered | Browser sign-in on desktops is not ported. |
| passkeys.test.ts | passkey redirect: reports a password challenge | not covered | Browser sign-in on desktops is not ported. |
| passkeys.test.ts | passkey redirect: refuses an unexpected site | not covered | Browser sign-in on desktops is not ported. |
| passkeys.test.ts | passkey redirect: fails on a persistent rejection | not covered | Browser sign-in on desktops is not ported. |
| passkeys.test.ts | signs in directly or through a matching login and prefers verified keys only within the chosen account | not covered | Browser sign-in on desktops is not ported. |
| passkeys.test.ts | enforces owner-only access, refuses main/pinned desktops for Nako passkeys, and blocks mismatched RP origin without loading credentials | not covered | Browser sign-in on desktops is not ported. |
| portal-link.test.ts | an external chat can't become or steer an owner thread, including through a legacy worker | covered | server/origin_tests "an outside chat can't steer an owner thread, not even through a worker it started" and server.py "only the owner's own command-line chat can move into the Portal, not an outside chat or one it started" |
| portal-link.test.ts | an old review reply doesn't lock an owner chat or let the reviewer send another request | covered | server/origin_tests "an old review reply leaves the owner's chat usable…" |
| portal-link.test.ts | revoking an owner DM also blocks relays from the Portal work it started | covered | server/origin_tests "taking away an owner's Discord access also stops the Portal work it started from sending more" and server.py "only the owner's own command-line chat can move into the Portal, not an outside chat or one it started" |
| portal-link.test.ts | dials /gateway as the bun backend with the server's code and token | can't apply | There is no separate gateway process to dial the server. Blood runs both in one. |
| portal-link.test.ts | runs a portal thread end to end: new thread, inbound turn, hub calls, transcript | covered | server.py "a new home opens with its Notifications chat…", "a new chat is listed and keeps its message, file and answer", "a message keeps the id its window gave it" and "events come in order" |
| portal-link.test.ts | member messages stay in their own account and stop on revocation | not covered | No Blood check found that asserts this. |
| portal-link.test.ts | posts status updates to the addressed thread without opening another one | covered | messages_tests "posts reach only the owner's own open Portal chats" |
| portal-link.test.ts | rejects nonexistent threads instead of creating a chat at that address | covered | messages_tests "posts reach only the owner's own open Portal chats" |
| portal-link.test.ts | stops a running turn when the portal sends /stop | covered | server.py "a stopped turn ends once, with nothing after it" and "stop is immediate and keeps the half reply" |
| portal-link.test.ts | keeps secrets in the vault and refuses bad calls as value errors | not covered | No Blood check found that asserts this. |
| portal-link.test.ts | links and refreshes provider accounts through the portal and keeps cancelled logins isolated | not covered | No Blood check found that asserts this. |
| portal-link.test.ts | redials with the same handshake after the server drops the link | can't apply | There is no link between two processes to redial. |
| portal-link.test.ts | queues mid-turn messages, reports them steered when drained, and resyncs active turns on reconnect | covered | server.py "a window opened mid-turn gets the running tool and the queued message" and "the queued message is reported once when it is read, and saved once" |
| portal-link.test.ts | snoozing hides a thread, wakes it on schedule, unsnoozes on user reply, and clears on archive | covered | server.py, from "snoozed chats leave the list and are kept in the order they wake" to "a snoozed chat wakes on time, as today's, and its windows are told" |
| portal-link.test.ts | deleting a chat mid-turn stops it and removes every thread and file, and nothing from other chats | covered | server.py "deleting a chat mid-turn stops its command and removes its threads and files, and nothing of another chat" |
| portal-link.test.ts | a temporary chat is deleted after a day idle, unless it is pinned, and a normal chat never is | covered | server.py "a temporary chat idle for a day is deleted with all its threads, but not a pinned, snoozed, recent or normal one" and "without background work no idle temporary chat is deleted" |
| portal-link.test.ts | sessions list includes spawned_from resolved to the live parent session | covered | server.py "the chat list links a thread to the one that started it, and follows it through a handoff" and server/origin_tests "an outside chat can't steer an owner thread…", which saves the sending thread |
| prompt-cache.test.ts | teammates share one static system prompt and tool prefix, uploads and skill edits never mutate the prefix, and wakeups preserve tools while rejecting human-only actions | not covered | No Blood check found that asserts this. |
| prompt-cache.test.ts | owner chats keep system prompt and tool definitions stable across background wakeups and mid-session task_origin updates | not covered | Partly: server.py. team_permissions is not ported, so its refusal in a job turn is unchecked. |
| prompt-cache.test.ts | a teammate prompt upgrade carries work, but a permission change starts clean for just that person | not covered | No Blood check found that asserts this. |
| prompt-cache.test.ts | an existing Slack thread picks up the new prompt and current sender even if the summary fails | not covered | No Blood check found that asserts this. |
| reply-votes.test.ts | thumbs on the bot's Slack replies count as votes, old replies included, and taking one off takes it back | covered | connectors.py, from "a Slack answer is logged as heard, taken, sent and replied" to "no vote is saved on a message that held a link code, or for anyone else", "both are in the log" and "posts made outside a chat's turn are logged once as Nako's" |
| reply-votes.test.ts | thumbs on the bot's Discord replies count as votes, and taking one off takes it back | covered | connectors.py, from "and so is a Discord answer" to "the log keeps no untagged words or extra fields", and "posts made outside a chat's turn are logged once as Nako's" |
| runtime-wired.test.ts | executes multi-round tool calls, streams Portal events, persists transcript without duplicates, and handles models/providers/secrets/mcp | not covered | Partly: server.py. /status and !model are not ported to Portal chats. |
| runtime-wired.test.ts | routes secret_request tool through Portal ask/resolve and saves into vault | covered | server.py "a typed secret is saved as the owner's, and the turn goes on" and "open windows hear that the secrets changed, and the value reaches no chat, model or log" |
| runtime-wired.test.ts | Portal user without a workspace cannot use host search, instructions, files or commands | not covered | No Blood check found that asserts this. |
| runtime-wired.test.ts | Portal admin without a workspace cannot use host search, instructions, files or commands | not covered | No Blood check found that asserts this. |
| runtime-wired.test.ts | a teammate can use shared host tools only after opt-in and never gets raw tool output in Portal | not covered | No Blood check found that asserts this. |
| runtime-wired.test.ts | switches a member's existing chat and linked Slack to personal service logins without reopening shared access | not covered | No Blood check found that asserts this. |
| runtime-wired.test.ts | a member's private worker and background job report back across a handoff, not after access changes | not covered | No Blood check found that asserts this. |
| runtime-wired.test.ts | local loads named skills and advertises only the tools it provides | not covered | Partly: server.py. browser.py checks that browser_exec is sent with a Portal turn. |
| runtime-wired.test.ts | portal loads named skills and advertises only the tools it provides | not covered | Partly: server.py. browser.py checks that browser_exec is sent with a Portal turn. |
| runtime-wired.test.ts | Portal and chats use a refreshable six-hour catalog, keep it during outages and never send member text to an unselected provider | not covered | No Blood check found that asserts this. |
| runtime-wired.test.ts | Portal connects Antigravity only after Google sign-in succeeds in the host CLI | not covered | No Blood check found that asserts this. |
| runtime-wired.test.ts | reports ChatGPT and Antigravity usage independently and shows when Antigravity needs sign-in | not covered | No Blood check found that asserts this. |
| runtime-wired.test.ts | the Portal sends the selected Claude organization and grant to the reset service | not covered | No Blood check found that asserts this. |
| runtime-wired.test.ts | only the selected queued message reaches live agy, once, and only exact thread reads repeat | covered | server.py, from "an exact read is asked about once in a thread, and other questions every time" to "a message lost with the connection is kept as unconfirmed, and never sent from another chat", and turn_tests "only the owner's chosen message goes into a running reply, once" |
| runtime-wired.test.ts | runs Antigravity only for the owner, reuses a warm session and closes it on shutdown | not covered | Partly: server.py. A member's Portal turn is not ported, so its refusal is unchecked. |
| runtime-wired.test.ts | members use the shared API key but never receive the owner prompt | not covered | No Blood check found that asserts this. |
| runtime-wired.test.ts | Portal discovers a custom provider's models and chats with its own credentials, including keyless endpoints | not covered | No Blood check found that asserts this. |
| runtime-wired.test.ts | only verified owner chats get owner tools | covered | slack_agent_tests "only the owner's own listed account in its own chat gets a turn, whatever the message or chat id claims" and "the owner's private chat keeps the owner's model and voice", slack_judge_tests "nothing configured means no judge, and a person without access is refused before a model is picked or called", audience_tests "a platform Nako doesn't know gets no chat, even with settings that name an owner there" and server/origin_tests "an outside chat can't steer an owner thread, not even through a worker it started" |
| runtime-wired.test.ts | removing Slack admin access while the model is answering blocks its next action | covered | slack_agent_tests "the owner's channel work writes a file, but not once Slack admin access is gone" |
| runtime-wired.test.ts | the owner inbox gets attributed proposals and Slack work references, never revoked requests | not covered | Partly: server/requests_tests and replays policy and request_tools. A member's Portal turn is not ported, so that part is unchecked. |
| runtime-wired.test.ts | a private desktop takes only direct input and keeps tool data out of Portal (owner) | not covered | No Blood check found that asserts this. |
| runtime-wired.test.ts | a private desktop takes only direct input and keeps tool data out of Portal (member) | not covered | No Blood check found that asserts this. |
| runtime-wired.test.ts | a private desktop takes only direct input and keeps tool data out of Portal (team) | not covered | No Blood check found that asserts this. |
| runtime-wired.test.ts | a private desktop needs fresh consent after a stale poll, changed permissions, disconnect or timeout | not covered | No Blood check found that asserts this. |
| search-context.test.ts | connected services don't mix shared GitHub and ERP caches into Drive results | covered | compare_access/context.ts, readers with their own ERP or GitHub login. Such people can't get a turn in Blood yet. |
| search-context.test.ts | searches chats, Slack and docs in one ranked list of same-shaped rows, with filters, sql and doc reads | not covered | Partly: compare_access/context.ts covers all but the Slack reader without team access, who gets no turn in Blood. |
| search-context.test.ts | a Slack participant cannot read member chats or imported chats from a different workspace with the same sender id | not covered | Partly: compare_access/context.ts covers the owner's half. A Slack reader without team access gets no turn in Blood. |
| search-context.test.ts | core searches chats with no integrations, and items an integration adds, edits and removes | not covered | Partly: compare_access/context.ts finds a GitHub item. Blood always has its three sources. |
| search-context.test.ts | Portal admin status alone grants no host search; owner search includes spoken member messages across handoffs | not covered | Partly: compare_access/context.ts and connectors.py cover the owner's half, without a handoff. Members' Portal chats don't run in Blood. |
| search-context.test.ts | a temporary chat is found only from inside itself, including after a handoff | not covered | Partly: compare_access/context.ts, without the handoff. |
| slack-actions.test.ts | an edit through the connector replaces the message with converted markdown, and a delete removes it | covered | host_tools_tests "an edit shows the new table, a later edit without one clears it, and a delete removes the message" |
| slack-actions.test.ts | Block Kit blocks post as one message with the markdown as its fallback | covered | host_tools_tests "blocks post as one message, with the markdown as its fallback" |
| slack-actions.test.ts | a Slack file downloads by id with the bot's access, and a sign-in page is refused instead of saved | not covered | No Blood check found that asserts this. |
| slack-actions.test.ts | a file url anywhere but Slack's file host is refused, and the bot's token never goes there | not covered | No Blood check found that asserts this. |
| slack-actions.test.ts | only a verified owner may bring in files and only from Slack's file host | not covered | No Blood check found that asserts this. |
| slack-admin.test.ts | only a linked and allowed owner can run commands, in a Slack DM, group DM or channel | covered | slack_flow_tests "only the owner's commands reach the agent…" and slack_socket_tests "a quiet connection stays open, and every envelope is queued and acknowledged" |
| slack-backfill.test.ts | a backfill keeps chats the bot posted in from a day before its first post, skips what the log has, and reruns without duplicates | not covered | Slack backfill is not ported. |
| slack-backfill.test.ts | a dry run counts what it would add and writes nothing | not covered | Slack backfill is not ported. |
| slack-channels.test.ts | in a free-response channel the judge picks which untagged messages get a turn and eyes; skipped ones stay in the chat's history | covered | connectors.py, from "in a watched channel the judge lets a question through, on the channel's model" to "a newly linked account starts a fresh chat", slack_flow_tests "in a free channel the judge picks what gets a turn, and skipped messages leave no eyes" and "every Slack message names its real sender and where it was said", and slack_agent_tests "a teammate's turn runs on the team's model with the shared rules…" and "the team's model answers everyone in shared chats…" |
| slack-channels.test.ts | a different speaker under a top-level reply sees the original request and thread, not another sender's permissions | covered | slack_flow_tests "someone else replying under a top-level answer sees the original ask and the thread…", slack_agent_tests "a teammate's turn runs on the team's model with the shared rules…" and "the team's model answers everyone in shared chats…" |
| slack-channels.test.ts | a joint tag keeps both addressees, gets eyes before history, bypasses the judge and answers only once | covered | slack_flow_tests "a tag shared with someone else keeps both names…" |
| slack-channels.test.ts | a new speaker in a request thread gets the full visible lead-in and thread, not later or hidden posts | covered | slack_flow_tests "a new speaker in a request thread sees the lead-in and the thread…" |
| slack-channels.test.ts | asking someone else about a pending request cannot steer it into silence | covered | slack_flow_tests "asking someone else in a pending request's thread leaves it alone…" |
| slack-channels.test.ts | a requester can correct pending work and gets a blocker if the model then opts out | covered | slack_flow_tests "asking someone else in a pending request's thread…" and "a correction in the request's thread joins it…" |
| slack-channels.test.ts | a cancellation after eyes but before history arrives prevents the work from starting | covered | slack_flow_tests "cancelling before history loads prevents the work from starting" |
| slack-channels.test.ts | an answer posted by the owner’s turn counts only in the requested conversation | covered | slack_flow_tests "an answer the owner's turn posted itself counts only in the thread that asked" |
| slack-channels.test.ts | the requester can cancel pending work in the thread without a failure post | covered | slack_flow_tests "a correction in the request's thread joins it, and cancelling it posts nothing" |
| slack-channels.test.ts | the requester can cancel pending work in the channel without a failure post | covered | slack_flow_tests "a correction in the request's thread joins it, and cancelling it posts nothing" and "in a free channel the requester can cancel or correct pending work…" |
| slack-channels.test.ts | a top-level correction reaches the pending request even when the judge would skip it | covered | slack_flow_tests "in a free channel the requester can cancel or correct pending work…" |
| slack-channels.test.ts | a side comment that gets past the judge can stay silent without a public failure post | covered | slack_flow_tests "a direct ask always gets an answer or a blocker, while a side comment may stay silent" |
| slack-channels.test.ts | when the judge fails, a question under a bot reply stays separate from another direct ask | covered | slack_flow_tests "with the judge down, a question under Nako's reply runs beside another direct ask" and slack_route_tests "a reply under Nako's own post continues the chat that post answered, unless that chat is busy elsewhere" |
| slack-channels.test.ts | the owner subscription can judge and answer a linked sender without granting owner access | covered | connectors.py, from "the owner's ChatGPT subscription judges and answers for a teammate" to "a subscription behind someone's proxy neither judges nor answers" |
| slack-channels.test.ts | an offline judge passes natural replies to a bot post with context, without forcing a public answer | covered | slack_flow_tests "with the judge down, natural replies to Nako's post get a turn with its context, and silence stays silent" |
| slack-channels.test.ts | a name the bot goes by reaches the judge in any channel, a skip leaves the bot out of that thread, and the names can be changed | covered | slack_flow_tests "a name Nako goes by reaches the judge in any channel, a skip keeps her out of that thread, and the names can change" and connectors.py "Nako's Slack names can be changed in settings, and the judge's preset stays" |
| slack-channels.test.ts | outside free-response channels only a mention gets an answer and channel instructions stay private | covered | slack_flow_tests "outside free channels only a mention gets an answer…" and slack_agent_tests "the team's model answers everyone in shared chats…" |
| slack-channels.test.ts | bots never reach the judge or get replies, even if explicitly allowed or claiming a linked user | covered | slack_flow_tests "outside free channels only a mention gets an answer, and bots get none anywhere…" |
| slack-channels.test.ts | a Slack admin cannot switch a shared chat to a private preset | covered | slack_flow_tests "only the owner's commands reach the agent…" and slack_agent_tests "the team's model answers everyone in shared chats…" |
| slack-channels.test.ts | the teammate model covers the owner in channels and teammates everywhere, never the judge | not covered | Partly: slack_agent_tests and replay policy. |
| slack-channels.test.ts | a Slack model picked mid-thread answers the next message there | covered | connectors.py "a Slack model picked mid-thread answers the next message there, with the earlier talk" |
| slack-channels.test.ts | a name or router instead of a fixed shared preset sends no reply request: Team | covered | slack_agent_tests "a team preset saved by name instead of id gets no turn" and "a team model behind a router gets no turn" |
| slack-channels.test.ts | a name or router instead of a fixed shared preset sends no reply request: router | covered | slack_agent_tests "a team model behind a router gets no turn" |
| slack-channels.test.ts | the judge runs on the channel model unless a judge preset is picked | covered | connectors.py "in a watched channel the judge lets a question through, on the channel's model" and "a preset picked in settings runs the judge, and the answer still comes from the team's model" |
| slack-channels.test.ts | a config edit reaches the running gateway: a newly free-response channel answers untagged and only the judge sees new rules | covered | connectors.py "a channel added to the watched ones while Nako runs is answered untagged, and the judge sees its new rules" |
| slack-channels.test.ts | a link and access retry during a work turn each get the unified toolset and their own thread reply | not covered | No Blood check found that asserts this. |
| slack-module.test.ts | Slack connects only while enabled, --no-slack keeps it off, and turning it back on opens one connection | not covered | Partly: connectors.py "a new Slack account opens one connection after the last is closed…" and "turning Discord back on connects it once…". There is no --no-slack here. |
| slack-module.test.ts | after a handover each message is answered once by the new Nako, the old one still posts without reconnecting, and old thread links still route | not covered | No Blood check found that asserts this. |
| slack-module.test.ts | a replacement disconnected before Slack's hello leaves the old socket answering messages | not covered | No Blood check found that asserts this. |
| slack-module.test.ts | a teammate's turn rechecks channel access and replies in its original thread after handover | not covered | Partly: replay slack_route and slack_sender_tests. |
| slack-module.test.ts | my Slack account comes from owner chats, and a failed lookup leaves DM me pointed at the saved user | covered | connectors.py "my Slack account is offered from the owner's own chats, not another account's or a linked member's" and "an account Slack can't find, or a member's, is refused, and DM me still reaches the saved one" |
| slack-module.test.ts | Slack identifies the linked account, not an admin with the same display name | covered | slack_flow_tests "the owner is known by their account, not by a name a linked admin shares" |
| slack-module.test.ts | only a verified human's own DM gets a claimable !link code, kept out of chat, votes, history and the log | not covered | No Blood check found that asserts this. |
| slack-module.test.ts | a draft clarification accepts the requester's answer across a restart without another tag (U456) | not covered | No Blood check found that asserts this. |
| slack-module.test.ts | a draft clarification accepts the requester's answer across a restart without another tag (ULOCAL) | not covered | No Blood check found that asserts this. |
| slack-module.test.ts | a workspace reply sends only the original request from that person and thread, not a PR | covered | own_tools_tests "a yes sends an offered request once, and only from the person and thread it was offered in" |
| slack-module.test.ts | a private instruction includes the earlier Slack ask and sends only the selected file once, never the note | not covered | No Blood check found that asserts this. |
| slack-module.test.ts | a private instruction can forward an unchanged file from another DM only with a matching owner upload receipt | not covered | No Blood check found that asserts this. |
| slack-module.test.ts | a Slack DM help offer can be answered in its own reply thread but not a different one | covered | replay request_tools: 3 answers in the offer's own thread were accepted and 6 in another thread refused |
| slack-module.test.ts | a tagged draft retry uses the same requester's clarification after a restart | not covered | No Blood check found that asserts this. |
| slack-module.test.ts | a tagged yes to an owner offer from before the update sends the draft clarification to Requests, not GitHub or DMs | not covered | No Blood check found that asserts this. |
| slack-module.test.ts | only a listed teammate can send a draft clarification to the owner, even without a tag after restart | not covered | No Blood check found that asserts this. |
| slack-module.test.ts | a draft clarification cannot be used by another requester, in another thread or after removal | not covered | No Blood check found that asserts this. |
| slack-module.test.ts | a draft-only requester gets one draft in the feedback thread without source or host access | not covered | No Blood check found that asserts this. |
| slack-module.test.ts | a teammate can still get the owner's answer to a request saved under an old Slack link scope | covered | request_delivery_tests "a request saved under an old Slack link scope still gets the owner's answer, and only with that link" |
| slack-module.test.ts | only a verified teammate's own Slack files reach the turn, and a newly shared channel gets no reply | not covered | No Blood check found that asserts this. |
| slack-module.test.ts | revoking access during an upload stops Slack from sharing the image or caption | not covered | No Blood check found that asserts this. |
| slack-module.test.ts | only a verified internal Slack teammate can receive a private notice | covered | slack_flow_tests "only a teammate Slack confirms, who isn't blocked and whose note still stands, gets a private note" |
| slack-module.test.ts | only an exact Slack grant starts work, even for a linked sender with an empty user list | covered | slack_flow_tests "only being on the access list starts work: a linked admin who isn't listed gets one private note, whoever they claim to be" and connectors.py "a DM, a tag or a bare !link asks for access once on Slack, with one private note" |
| slack-module.test.ts | a listed Slack member gets help, then uses an updated private owner grant on the next turn | not covered | Partly: replays request_tools and policy. |
| slack-module.test.ts | overheard messages, unverified audiences and blocked members never request Slack access or start chat | covered | slack_flow_tests "people Slack can't confirm, wrong places, overheard talk and blocked people never ask for access" |
| slack-module.test.ts | team work follows the verified speaker into internal Slack threads and Portal, not a wider audience or a narrower grant | not covered | Partly: replay slack_route and slack_sender_tests. |
| slack-module.test.ts | team members discover and call host MCP operations through the shared registry, respecting disabled_tools | not covered | No Blood check found that asserts this. |
| slack-module.test.ts | default work reads follow new Portal members and listed internal Slack DMs | not covered | No Blood check found that asserts this. |
| slack-module.test.ts | a teammate can find only their own live thread link for an approved private audience | not covered | No Blood check found that asserts this. |
| slack-module.test.ts | a Slack request opens a private Portal turn with the question instead of posting the reply to Slack | covered | server/requests_tests "replying to a Slack request opens a private Portal turn with the question and note, and sends Slack nothing" |
| slack-module.test.ts | accepting Slack help acknowledges once before the result in the original thread | covered | request_delivery_tests "a request is accepted once, and a rate limited notice still goes out once, before the result" |
| slack-module.test.ts | one-time workspace help stays visible in DM replies after a profile edit but never delivers to a revoked chat | covered | request_delivery_tests "help accepted from a DM lands in that DM, and a result still waiting when access ends is never posted", slack_flow_tests "after their permissions change, a reply in a DM thread still sees Nako's posts there…", slack_agent_tests "a teammate's own permissions replace the shared ones…" and request_reply_tests "findings become one reply in the requester's own terms…" |
| slack-module.test.ts | a saved Slack help request follows the verified reply thread, not an older chat root | covered | request_delivery_tests "a help request saved by an earlier release reaches the inbox once and is answered in the thread that asked" |
| slack-module.test.ts | the owner sees only that thread's requests in a shared channel; a rejected send retries but an uncertain one does not | covered | own_tools_tests "in a shared channel the owner is shown only that thread's requests…", slack_flow_tests "a mention that also arrives as a message gets one turn…", slack_agent_tests "the team's model answers everyone in shared chats…" and request_delivery_tests "a rate limited answer goes out later…" |
| slack-routing.test.ts | Slack replies in place, including threaded DMs, and ignores redelivery after socket reconnect | covered | slack_flow_tests "answers land where the message was…", "a reply under Nako's own post continues the chat it answered…" and slack_socket_tests "a quiet connection stays open, and every envelope is queued and acknowledged" |
| slack-routing.test.ts | a reply under a cron post sees the bot’s post but not messages from unadmitted people | covered | slack_flow_tests "an untagged reply joins only a thread the bot posted in…" and slack_sender_tests "history is asked for as a form…" |
| slack-routing.test.ts | Slack resumes in the right thread but stays silent on NO_REPLY, ACL loss or a replaced binding | covered | slack_flow_tests "an exact NO_REPLY to a side comment posts nothing…", "losing access while a reply waits out a rate limit stops the reply" and "an answer is dropped when its sender was removed or linked again…" |
| slack-routing.test.ts | a failed turn passes private error details to neither the home channel nor the shared chat | covered | slack_flow_tests "a failed turn tells a shared chat only that something went wrong" |
| slack-routing.test.ts | an untagged reply joins a thread the bot posted in, even when someone else started it | covered | slack_flow_tests "an untagged reply joins only a thread the bot posted in…" |
| slack-routing.test.ts | Slack posts markdown as mrkdwn: links, bold, headers and strikes convert, code and Slack tags stay | covered | replay slack_text |
| slack-routing.test.ts | Slack posts markdown tables as table blocks between the prose, numbers right-aligned | covered | replay slack_text |
| slack-sender.test.ts | every Slack message names its real sender and separates earlier speakers | covered | slack_flow_tests "every Slack message names its real sender and where it was said" and slack_sender_tests "a name finds a person only when exactly one active person goes by it, across every page" |
| slack-sender.test.ts | names and ids the model writes around a tag post as one real Slack tag | covered | replay slack_text |
| stream-media.test.ts | resumed teammate replies upload MEDIA without leaking errors; revoked owners receive nothing | not covered | Sending files to chats is not ported. |
| stream-media.test.ts | Slack posts the reply once as text plus the uploaded file | not covered | Sending files to chats is not ported. |
| stream-media.test.ts | Slack posts text and several files as one message | not covered | Sending files to chats is not ported. |
| stream-media.test.ts | Discord replaces the streamed text with the reply and uploads the file | not covered | Sending files to chats is not ported. |
| task-origin.test.ts | a private reply to a legacy task after handoff runs no tools, applies no old rules and leaves relays blocked | covered | server/origin_tests "a private reply about old Slack work gets no tools or old rules…" |
| task-origin.test.ts | after two handoffs, a blocker reaches the Slack request once, with the requester's rules and nothing private | not covered | No Blood check found that asserts this. |
| task-origin.test.ts | a thread working for one request isn't steered by another request, and a newer rule replaces the old one | not covered | Partly: server.py. A newer rule replacing the old one is not checked. |
| task-origin.test.ts | private owner permission changes preserve linked context and parallel edits, and clears follow future defaults | not covered | team_permissions is not ported. |
| task-origin.test.ts | team permissions reject resumed, synthetic, member and Slack turns, and ineligible or ambiguous identities | not covered | team_permissions is not ported. |
| team-permissions.test.ts | a private owner can link and unlink a Portal account without granting chat access or merging prompts | not covered | The permission tools are not ported. |
| team-permissions.test.ts | one prompt across two new chat IDs and a later Portal account; unlink separates future edits and verified email | not covered | The permission tools are not ported. |
| team-permissions.test.ts | linking preserves existing assignments, rejects conflicting prompts and never readmits an unmentioned identity | not covered | The permission tools are not ported. |
| team-permissions.test.ts | owner IDs, conflicting links, blocked accounts and IDs absent from the owner's message grant nothing | not covered | The permission tools are not ported. |
| team-permissions.test.ts | only a fresh private owner turn can change the raw allowlist | not covered | The permission tools are not ported. |
| team-permissions.test.ts | same-name requests stay separate and each sender receives the owner's decision | not covered | team_permissions is not ported. |
| team-permissions.test.ts | the owner can change the team fallback and shared instructions without admitting anyone or replacing individual limits | not covered | The permission tools are not ported. |
| team-permissions.test.ts | restoring a grant never reopens the previous Slack or Discord conversation | not covered | The permission tools are not ported. |
| tools.test.ts | simultaneous shells and tracked jobs use each member's git author and HTTPS credential without changing the shared shell | not covered | No Blood check found that asserts this. |
| tools.test.ts | switching one service leaves the other login alone and stops a tracked job on a new connection | not covered | No Blood check found that asserts this. |
| tools.test.ts | browser scripts keep their session variables and login separate per connection | not covered | Partly: browser.py checks that variables last and stay apart per session. People with connected accounts get no turn here. |
| tools.test.ts | workers refresh credentials and disconnected logins still run ordinary commands without falling back | not covered | No Blood check found that asserts this. |
| tools.test.ts | connected Google accounts add a scoped access-token file without exposing the token in output | not covered | No Blood check found that asserts this. |
| tools.test.ts | write creates dirs; overwriting needs a fresh read in the same session | covered | tools.py cases 91 to 98 |
| tools.test.ts | read_file pages by line and describes SQLite databases | covered | tools.py cases 14 and 22, and turn.py "same error" for a missing file |
| tools.test.ts | patch replaces exact and whitespace-shifted text, refuses ambiguity, returns a diff | covered | tools.py cases 31 to 34 |
| tools.test.ts | search_files pages long matching lines without putting whole bundles into history | covered | tools.py cases 107 to 109 |
| tools.test.ts | search_files finds content matches and files by glob | covered | tools.py cases 41 and 44 |
| tools.test.ts | keeps cwd and exports per session, truncates huge output to a spill file | covered | tools.py cases 49 and 99 to 102 |
| tools.test.ts | a background process started with notify tells its chat when it ends, unless the chat killed it | covered | secrets.py cases 13 to 18 |
| tools.test.ts | a command asked to run longer than a foreground call may is started in the background and reports when it ends | covered | secrets.py cases 19 to 22 |
| tools.test.ts | a chat gets a job handle immediately and can keep working until the exit notice | covered | secrets.py cases 23 to 29 |
| tools.test.ts | background processes take input, report output, and get killed | covered | tools.py cases 68 to 82 |
| tools.test.ts | vault secrets never appear in foreground or background output, even printed in pieces | covered | secrets.py cases 0 and 4 to 10 |
| tools.test.ts | skill_manage creates and edits skills, and rolls back a failing batch | covered | skills.py |
| tools.test.ts | session_search only reads owner chats and Portal search stays within each account | not covered | session_search is not ported. |
| tools.test.ts | todo_list replaces and merges per session | covered | tools.py cases 103 to 106 |
| tools.test.ts | cronjob_manage keeps jobs.json compatible and leaves other runtimes' fields alone | covered | replay cron_tool |
| tools.test.ts | cronjob_manage rejects a preset that doesn't exist instead of failing at run time | covered | replay cron_tool |
| tools.test.ts | cron expressions fire on the next matching local time | covered | cron_tests "cron expressions match the minutes standard cron fires in, and find the next one" |
| tools.test.ts | overlapping python and bun calls on each worker share state but keep separate replies and tool budgets | covered | code.py "calls made together run in order and share variables", and the execute_code cases of tools.py for replies, errors and budgets |
| tools.test.ts | worker exit fails pending calls without replaying them in the next worker | covered | code.py "a process that dies fails the call behind it" and "and the next call gets a new one" |
| tools.test.ts | deferred tools stay out of the model's list but are searchable, describable and callable | covered | host_tests "tools that aren't sent with a request are found, described with their defaults and called…" |
| tools.test.ts | tool_search finds tools when some query words are missing and ranks full matches first | covered | host_tests "a search finds tools when some words are missing, and full matches come first" |
| tools.test.ts | secret tools expose names and reveal lines, never values | not covered | The secret tools are not ported. |
| tools.test.ts | vision_analyze, attachment hydration, and Anthropic history replay keep images under 5MB base64 | not covered | No Blood check found that asserts this. |
| upgrades.test.ts | a 0.3.12 home updated straight to this release keeps its database, settings, access and chat platforms, and a second start changes nothing | not covered | Upgrading an older home is not ported. |
| upgrades.test.ts | a database that already held settings keeps them over any old config.yaml, explicit offs stay off, and new homes turn nothing on | not covered | Upgrading an older home is not ported. |
| upgrades.test.ts | a failed upgrade blocks startup until fixed without losing earlier settings | not covered | Upgrading an older home is not ported. |
| upgrades.test.ts | a Drive comment message a release before modules saved but didn't send is queued once, and counts its comments as seen | not covered | Upgrading an older home is not ported. |
| upgrades.test.ts | upgrading merges only the owner's vaults once without replacing secrets or importing member keys | not covered | Upgrading an older home is not ported. |
| upgrades.test.ts | upgrading moves teammate prompts from the earlier settings into the people list once, keeping people already listed | not covered | Upgrading an older home is not ported. |
| upgrades.test.ts | upgrading keeps the teammate model under the one setting and drops the earlier three | not covered | Upgrading an older home is not ported. |
| vault-logins.test.ts | Bitwarden import stores encrypted passwords, TOTP, and P-256 + Ed25519 passkeys idempotently through owner-only Portal routes and Nako browser auth | passes | The Portal routes reached Blood. The browser sign-in ran in TypeScript. |
| vault-logins.test.ts | one owner master password unlocks Chrome and Android independently and changing it locks both | not covered | Fails against Blood: the test moves a fake clock 901 seconds and Blood uses the real one, so the vault is still unlocked. The earlier steps passed. |
| vault-logins.test.ts | Chrome suggestions only offer and fill a login on the site it was saved for | passes | Harness run. |
| vault-logins.test.ts | a task desktop's token only reaches suggestions, fill and passkey sign-in, and only while the gateway vouches for it | not covered | Fails against Blood: desktop tokens are not ported, so the first request gets 401. |

## Temporary folder

Run these with `TMPDIR` set to a path that has no folder starting with a dot. Two tests in `slack-module.test.ts`, both named "a private instruction…", otherwise fail in plain TypeScript too, because the gateway refuses to send files from hidden folders.
