# Original Portal tests against Blood

The tests in `portal/server` outside `gateway`, unedited, run one at a time by `run.ts`. Each row is one of:

- passes: the test passed and Blood answered at least one of its requests. The note says which steps still ran in TypeScript.
- covered: a named Blood test asserts everything the original does.
- not covered: anything else, including a test that Blood only partly matches.
- can't apply: the behavior has no counterpart in Blood.

Counts: 8 pass, 0 covered, 61 not covered, 2 can't apply, 71 in total.

A passing original test proves nothing about Blood by itself: 26 of the 71 pass without asking Blood for anything.

| File | Test | Result | Note |
|---|---|---|---|
| account-routing.test.ts | the owner's loopback spawns, follow-ups and notifications reach the same chats shown in Portal | passes | Only the chat list came from Blood. The spawn, follow-up and inbox post ran in TypeScript. |
| account-routing.test.ts | only the signed-in member can see personal usage and use their subscription and preset | not covered | Stops at the member invite, which is not ported (404). |
| account-routing.test.ts | a member's keys and custom endpoints serve their own chats and cannot be reused by another account | not covered | Stops at the member invite, which is not ported (404). |
| account-routing.test.ts | only the signed-in owner can reply in a legacy Slack task in Portal | not covered | Stops at the member invite, which is not ported (404). |
| account-routing.test.ts | a desktop stays private to its account even when another user knows its id and pairing key | not covered | Stops at the member invite, which is not ported (404). |
| account-routing.test.ts | forgetting an offline desktop blocks polling and late pairing retries until a new local pairing | not covered | Personal computers are not ported (404). |
| account-routing.test.ts | promoting a member keeps chats separate and re-inviting restores history without restoring old sign-ins | not covered | Stops at the member invite, which is not ported (404). |
| account-routing.test.ts | the owner can link a returning chat sender without merging namesakes or inviting them | not covered | Stops at the member invite, which is not ported (404). |
| account-routing.test.ts | only the owner can inspect a member's prompt, with separate permissions for each linked identity | not covered | Stops at the member invite, which is not ported (404). |
| account-routing.test.ts | members manage only their own connections; only the owner can assign active members and revoking drops their links | not covered | Stops at the member invite, which is not ported (404). |
| account-routing.test.ts | only the owner can see or decide saved help requests, and racing instructions use the selected preset and files in one private chat | not covered | Stops at the member invite, which is not ported (404). |
| account-routing.test.ts | only fresh owner instructions can answer requests through the agent, with the same history as Portal | not covered | Stops at the member invite, which is not ported (404). |
| account-routing.test.ts | accepted help carries uploads through handoff and returns a download only to the requesting member after compression | not covered | Stops at the member invite, which is not ported (404). |
| account-routing.test.ts | only opted-in members can attach files, and only real uploads reach the model in that chat | not covered | Stops at the member invite, which is not ported (404). |
| account-routing.test.ts | members can only download exports delivered by the assistant in their own active team chat | not covered | Stops at the member invite, which is not ported (404). |
| account-routing.test.ts | GitHub verifies a member’s personal token before switching and never falls back to shared access | not covered | Stops at the member invite, which is not ported (404). |
| account-routing.test.ts | only the initiating member’s browser can complete ERP sign-in | not covered | Stops at the member invite, which is not ported (404). |
| account-routing.test.ts | ERP application replaces personal access; disconnect and re-invite never restore old or shared access | not covered | Stops at the member invite, which is not ported (404). |
| account-routing.test.ts | Google consent requires the member browser, selected scopes and verified Workspace domain | not covered | Stops at the member invite, which is not ported (404). |
| account-routing.test.ts | Google requires a fresh consent if a refresh returns a different identity | not covered | Stops at the member invite, which is not ported (404). |
| account-routing.test.ts | connected Google accounts add the member's account to the general toolset without a separate Google tool flow | not covered | Stops at the member invite, which is not ported (404). |
| auth/push.test.ts | VAPID persists a P-256 key, signs push headers, and Pusher drops 410 subscriptions | not covered | Push sending is not ported. |
| auth/register.test.ts | verifyRegistration accepts valid ES256 passkey and rejects wrong origin or flags | not covered | Blood checks registrations, but no checked-in test asserts it. |
| auth/vault-verification.test.ts | verified save and sign-in require a fresh owner assertion for that operation and session | not covered | Passes up to the step that moves a fake clock 121 seconds. Later steps did not run. |
| chat-refs.test.ts | group lead, overview, archive-idle and PR links stay intact after thread handoffs | passes | The handoffs and the loopback PR routes ran in TypeScript. |
| chat-refs.test.ts | migrating legacy session ids to chat ids is idempotent, merges duplicate PRs, and resolves archived leads | passes | Only the group list came from Blood. The migration ran in TypeScript. |
| chat-refs.test.ts | opening a chat names the archived chats its messages tag, which the chat list leaves out | passes |  |
| handover.test.ts | a handover moves open sockets, a request in flight and an event stream to the new release, by 127.0.0.1 | not covered | Starts the TypeScript server itself. Blood has no release handover. |
| handover.test.ts | a handover moves open sockets, a request in flight and an event stream to the new release, behind a reverse proxy | not covered | Starts the TypeScript server itself. Blood has no release handover. |
| handover.test.ts | a browser still hears Nako leave and come back after a reply too big to send in one write | not covered | Starts the TypeScript server itself. Blood has no release handover. |
| handover.test.ts | a signed-out browser is refused as signed out, before and during a handover | not covered | Starts the TypeScript server itself. Blood has no release handover. |
| handover.test.ts | a release that can't start leaves the running one serving | not covered | Starts the TypeScript server itself. Blood has no release handover. |
| handover.test.ts | clients dropping their event streams leave the portal running | not covered | Starts the TypeScript server itself. Blood has no release handover. |
| hub/status.test.ts | reconcileTurns clears finished turns, restores active turns and requests, and spares turns started mid-sync | can't apply | Rebuilds state after the gateway process reconnects. Blood runs turns in the server process. |
| hub/status.test.ts | handoff after syncTurns clears the old thread and moves viewers to the new thread | not covered | Partly: hub_tests "a handoff between turns clears the old thread and moves its viewers". The new thread's status is not asserted. |
| hub/status.test.ts | turnFinished clears the previous session status after a /command rotation and /stop when idle stays idle | not covered | No Blood test for /stop while idle or a command that changes threads. |
| hub/status.test.ts | portal pulls active_turns on connect even when the agent does not push sync_turns | can't apply | There is no separate gateway process to ask. |
| hub/status.test.ts | snooze refuses inbox and past times, stays quiet while snoozed, and notifies with an unread dot on wake | not covered | Partly: hub_tests "a finished chat is unread until someone looks, and stays quiet while archived or snoozed". Refusals and waking are not asserted. |
| location.test.ts | location routes enforce auth/origin, overwrite only latest fix, validate coordinates, and clear | not covered | Passes up to the read, which expects a fake clock. Clearing did not run. |
| location.test.ts | loopback GET /location triggers live refresh over connected sockets and falls back to cache when offline or timed out | not covered | Blood has no loopback API, so nothing asks a window for a fresh location. |
| machine/machine.test.ts | parseVersion parses agent version lines | not covered | Release checks are not ported. |
| machine/machine.test.ts | MachineLoad computes memory and rolling CPU percentages from proc files | not covered | Blood reads machine load, but no checked-in test asserts the numbers. |
| machine/machine.test.ts | Environments.parse validates JSON and filters non-http links | not covered | Blood parses the listing, but no checked-in test asserts it. |
| machine/machine.test.ts | ReleaseUpdate detects available updates and commit notes | not covered | Not ported. |
| machine/machine.test.ts | RestartPanel transitions through waiting -> restarting -> done | not covered | Not ported. |
| overview/overview.test.ts | classifyThread ignores stale explicit working on idle threads while keeping live working and sticky states | not covered | Partly: groups_tests "a saved working state only counts while a turn is live, and other states stick". Archived, needs-you, done and idle are not asserted. |
| overview/overview.test.ts | group overview, group list, and sessions ignore stale saved working in both inspector and fallback paths | not covered | The live turn is set in a TypeScript object Blood never sees. The other five chats in the first reply matched. |
| routes/docs.test.ts | docs routes require sign-in | passes |  |
| routes/docs.test.ts | docs routes forward valid requests, validate inputs, and map not-found errors to 404 | not covered | Expects replies from a fake agent in memory. |
| routes/docs.test.ts | docs asset route validates inputs, serves inline slide images and downloadable PDFs, and maps missing to 404 | not covered | The input refusals passed. The files come from a fake agent in memory. |
| server.test.ts | transcript projections strip signoff, quiet replies, and fenced code media examples | not covered | Partly: page_tests "sign-offs come off finished and half-streamed replies", files_tests and hub_tests. The preview and hidden-message cases are not asserted. |
| server.test.ts | portal origin guard, message uploads, and secret redaction on write failures work end to end | not covered | The cross-origin refusal passed. The next step expects a fake agent to refuse the value. |
| server.test.ts | model reads follow the agent catalog and only signed-in refreshes fetch new choices and speed options | not covered | GET /api/model is not ported (404). |
| server.test.ts | chat files serve shown uploads from the original chat but not other histories, examples, unlisted files or symlinks | not covered | The chat exists only in a TypeScript object. |
| store/store.test.ts | passkeys, logins, setup links, and revocation work end to end | not covered | Partly: signin_tests "a setup link adds one passkey, and removing the passkey ends its sign-ins". Signing out is not asserted. |
| store/store.test.ts | two concurrent Store instances writing one portal.db lose nothing | not covered | Two TypeScript stores. No checked-in Blood test writes from two processes. |
| store/store.test.ts | an invite offers only member registration options even while signed in as owner | not covered | Blood does not accept member invites (403). |
| store/store.test.ts | admins manage only their own passkeys and lose desktop access when revoked | not covered | The test never saves the member's role in state.db, so Blood refuses (403). |
| voice/dictation.test.ts | saves settings, prepares a new model, and transcribes WAV through embedded Hex | passes | The last step, reading saved settings after a restart, ran in TypeScript. |
| voice/dictation.test.ts | members, the owner and local calls get separate transcripts when they finish together, but only the owner controls dictation | passes | The local call ran in TypeScript. |
| voice/dictation.test.ts | reports unavailable and refuses updates or audio when Hex is missing | passes |  |
| voice/dictation.test.ts | stopping the portal leaves no Hex behind when it is slow to exit | not covered | Starts the TypeScript server itself. No checked-in Blood test stops a slow Hex. |
| voice/dictation.test.ts | stopping the portal leaves no Hex behind when it never exits | not covered | Starts the TypeScript server itself. No checked-in Blood test stops a slow Hex. |
| voice/voice.test.ts | speakable strips code, tags, markdown and signoff; pieces splits cleanly; words groups timings | not covered | Read-aloud is not ported. |
| voice/voice.test.ts | Voice manages provider settings, caches synthesized clips, and throws ClipMissing for unknown ids | not covered | Making clips is not ported. |
| wake.test.ts | ringing reaches the phone, tells Nako it rang, and stopping it is final | not covered | Phone alarms are not ported (404). |
| wake.test.ts | a phone that was offline rings when it reconnects, unless the alarm is old or stopped | not covered | Phone alarms are not ported (404). |
| wake.test.ts | a test alarm no phone answers fails now instead of ringing later | not covered | Phone alarms are not ported (404). |
| wake.test.ts | only a signed-in owner can listen or ring | not covered | Phone alarms are not ported (404). |
| wake.test.ts | a phone that asks for chat alerts gets them, and the recent ones it missed | not covered | Phone alarms are not ported (404). |
| wake.test.ts | a phone that signs out while listening gets no more chat alerts | not covered | Phone alarms are not ported (404). |

## Fail without Blood under a hidden temporary folder

Two tests in `gateway/tests/slack-module.test.ts` fail in plain TypeScript when `TMPDIR` is inside a folder whose name starts with a dot, because the gateway refuses to send files from such a path. Both pass with a plain folder, which `run.ts` now uses.

- `a private instruction includes the earlier Slack ask and sends only the selected file once, never the note`: line 627 expects one uploaded file and gets none.
- `a private instruction can forward an unchanged file from another DM only with a matching owner upload receipt`: line 696 expects two uploads and gets one.

## Flaky without Blood too

Both `handover.test.ts` cases named `a handover moves open sockets, a request in flight and an event stream to the new release` fail now and then. They never ask Blood anything, and one of them also failed in 2 of 10 plain TypeScript runs. When they fail, the count of tests that pass without asking Blood drops from 26.

## Contract checks

`generate-contracts.ts` writes client code and checks no replies. The schemas it reads do, and `preload.ts` applies them to every successful JSON reply.

Blood serves 119 of the 191 routes. 115 of those reply with JSON that a schema can check, and 17 were checked in this run, all valid. The other four have no JSON schema: `GET /api/file`, `GET /api/docs/asset`, `GET /api/desktop/session` and `GET /api/mcp/oauth/callback/{name}`.

The `Frame` schema could check `/ws` messages too. Nothing does that yet.
