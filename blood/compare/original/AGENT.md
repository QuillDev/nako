# Original agent tests against Blood

The tests in `agent/tests`, one row per test case. The results mean the same as in `PORTAL.md`: "covered" needs named Blood checks that together assert everything the original does. "Partly" names checks of the same area and still counts as not covered.

Counts: 39 covered, 64 not covered (38 of them partly), 103 in total.

The rows were matched by reading the tests. The originals call the TypeScript directly, so running them says nothing about Blood. On their own, 100 pass and 3 are skipped without a Postgres test database.

The `_tests` names are Blood unit tests. The `.py` checks are in `compare/` and run both versions on the same input. `compare/original_views.ts` runs the original test files unchanged, with the functions they import asking a built Blood server instead.

| File | Test | Result | Note |
|---|---|---|---|
| agent-loop.test.ts | a silent listener still answers a queued follow-up without saving an empty reply | covered | loop_tests "a silent listener still answers a queued follow-up without saving an empty reply". |
| agent-loop.test.ts | ordinary chats reject empty replies and even silent listeners reject incomplete streams | covered | turn_tests "only a listener may answer nothing, and only when the model finished". |
| agent-loop.test.ts | replays signed thinking identically in tool rounds and later user turns | covered | loop_tests "signed thinking is sent back unchanged in the tool round and in later turns". |
| agent-loop.test.ts | replays a migrated tool call alongside a Bun call with inputs and result IDs intact | covered | loop_tests "a tool call saved in the old shape goes out beside a new one with its input, id and signature". |
| agent-loop.test.ts | a message saved between a tool call and its result, or a call with no result, still sends a valid history | covered | loop_tests "a message saved between a call and its result, or a call with no result, still goes out as a valid history". |
| agent-loop.test.ts | a job report posted into the chat while a tool runs doesn't end the turn | covered | loop_tests "a report posted into the chat while a tool runs doesn't end the turn or split the thinking from its call". |
| agent-loop.test.ts | runs several tool rounds, executes one round's calls in parallel, and records messages and usage | covered | turn_tests "tool rounds run together, save results in call order and add up usage", turn.py "tools". |
| agent-loop.test.ts | injects messages queued mid-turn between tool rounds and after a final answer | covered | turn_tests "a message sent mid-turn is read after the tools, and one sent during the last reply gets its own". |
| agent-loop.test.ts | an abort mid-stream stops the turn and keeps the text that already streamed | covered | turn_tests "stopping keeps streamed text, marks unfinished tools, and ignores what arrives later", turn.py "stop reply". |
| agent-loop.test.ts | an abort during a hung tool returns at once and records the call as interrupted | covered | turn_tests "stopping keeps streamed text, marks unfinished tools, and ignores what arrives later", turn.py "stop tool". |
| agent-loop.test.ts | a Codex reset while thinking retries the reply without repeating a finished tool | not covered | No Blood check found that asserts this. |
| agent-loop.test.ts | falls back past a 5xx and a 429 to the next route and records usage there | covered | turn.py "two routes down", turn_tests "a turn moves to the route that answered, and gives up on a refused request". |
| agent-loop.test.ts | a client error is not retried on the fallback route | covered | turn.py "refused". |
| agent-loop.test.ts | compacts older turns into a persisted summary once history nears the context window | covered | loop_tests "a summary replaces the old rows, is billed to the chat, and isn't written again while there is room", turn_tests "a full chat is summarized before the next request, and once when the provider says it is too long". |
| agent-loop.test.ts | reports structured tool failures, historical errors and turn failures only to their account | covered | feeds_tests "the error feed explains failures and can leave out plain shell exits", turn_tests "the same failure three times ends the turn, and so does the round limit". |
| agent-loop.test.ts | stops after the same tool error repeats, and at the round limit | covered | turn_tests "the same failure three times ends the turn, and so does the round limit", turn.py "same error". |
| agent-loop.test.ts | a round measured at half of a 1M model's window is followed by the full history, not a summary | not covered | No Blood check found that asserts this. |
| agent-loop.test.ts | compacts a single user's oversized tool round before sending either provider request | covered | loop_tests "one oversized tool result is cut for the summary, kept in the transcript, and the question still gets asked". |
| agent-loop.test.ts | compacts for the fallback transport's byte limit and preserves the latest question | covered | loop_tests "a fallback that takes fewer bytes gets a summary, the latest question and the same instructions". |
| agent-loop.test.ts | a turn that fell back stays on the model that answered and is not compacted to the first model's limit | covered | loop_tests "a turn that fell back stays on that model and isn't summarized to fit the first one". |
| agent-loop.test.ts | retries a provider context rejection once with smaller history and never reruns a completed tool | covered | turn_tests "a full chat is summarized before the next request, and once when the provider says it is too long". |
| agent-loop.test.ts | a provider tool failure survives graceful pause and appears in the Portal error feed | covered | loop_tests "a failed tool the provider ran is kept when the turn pauses, and shows in the error feed". |
| agent-loop.test.ts | sends an image tool result back to the model as an image, not as its base64 text | covered | loop_tests "an image a tool returns goes back to the model as an image, and counts as little text". |
| agy-tools.test.ts | the ACP stdio MCP server lists scoped tools and returns actual results, images and errors | not covered | Partly: agy.py "nako tools". No image result, and no call without the token. |
| agy-tools.test.ts | ACP reports provider-executed calls once, routes native permission requests and surfaces failure | covered | agy.py "tools", "ask deny". |
| agy-tools.test.ts | a provider tool that stays quiet longer than the idle timeout still finishes the turn | not covered | No Blood check found that asserts this. |
| agy-tools.test.ts | personal Antigravity uses only its member login and cannot approve host tools or run an old CLI | not covered | A member's own Antigravity turns are not ported. |
| build-info.test.ts | the portal reports the installed release even when the agent package has an older version | not covered | No Blood check found that asserts this. |
| claude-resets.test.ts | Claude availability is cached; redemption verifies the chosen account grant again and invalidates the snapshot | not covered | Partly: original_views.ts fails only on the user agent: Blood's HTTP client puts "blood" before the one asked for. With that allowed, the rest passes. |
| claude-resets.test.ts | OpenRouter usage retains key spending when the credit endpoint requires a management key | covered | original_views.ts. |
| docs-view.test.ts | uninitialized store reports initialized false without throwing | covered | original_views.ts. |
| docs-view.test.ts | lists docs with unified remotes and reads markdown, sheet tabs, and rejects traversal | covered | original_views.ts, docs_tests "a document's path never leads out of the store". |
| docs-view.test.ts | searches FTS chunks with cleaned snippets and parsed heading/tab locations | covered | original_views.ts. |
| docs-view.test.ts | handles unquoted inch marks in CSV, LIKE wildcards, env override isolation, and DocNotFoundError | not covered | Partly: original_views.ts passes, but where the store is comes from the TypeScript there, so NAKO_DOC_STORE is not checked in Blood. |
| docs-view.test.ts | reads cached slide previews, resolves slide/PDF assets, rejects unmanifested files, and falls back to markdown | covered | original_views.ts. |
| foundation.test.ts | an upgrade keeps colliding owner chats and handoffs separate from member history | not covered | Partly: sessions_tests "an upgrade keeps colliding owner chats and handoffs separate from member history". It does not search after the upgrade. |
| foundation.test.ts | creates sessions, appends messages, searches via FTS5, and records usage | not covered | Partly: feeds_tests "search finds every word, newest first, only in the caller's own chats" and "usage adds up per session and model, and cache rates cover Portal only". Archived lists are not checked. |
| foundation.test.ts | concurrent Claude account claims on SQLite preserve an eligible winner | not covered | Partly: claude.py "stays on its login". No two claims at once. |
| foundation.test.ts | rolling Portal cache rates on SQLite | not covered | Partly: feeds_tests "usage adds up per session and model, and cache rates cover Portal only". No cold, expired or other account's rows. |
| foundation.test.ts | concurrent Claude account claims on Postgres preserve an eligible winner | not covered | Postgres is not ported. The original was skipped too, without a test database. |
| foundation.test.ts | rolling Portal cache rates on Postgres | not covered | Postgres is not ported. The original was skipped too, without a test database. |
| foundation.test.ts | runs session CRUD, usage, and full-text search on Postgres | not covered | Postgres is not ported. The original was skipped too, without a test database. |
| foundation.test.ts | encrypts, decrypts, rejects tampered tokens, and redacts secret values | not covered | Partly: vault_tests "a token opens with its own key only" and "hidden values keep only their names". Saving, listing and removing a secret are not checked. |
| foundation.test.ts | discovers, views, and patches skills | covered | skills.py. |
| foundation.test.ts | parses .env files | covered | models.py, home "all". |
| gateway-view.test.ts | the stream holds Slack, Discord and the owner's Portal messages, newest first, with what came of each | covered | original_views.ts. |
| gateway-view.test.ts | a question and its reply both open the session recorded on the reply decision, even on separate pages | covered | original_views.ts. |
| gateway-view.test.ts | the stream narrows by platform, channel, person, kind and text, and pages back by time | covered | original_views.ts. |
| gateway-view.test.ts | platforms and people take several values, and the to-Nako filter keeps mentions, the word Nako and direct messages | covered | original_views.ts. |
| gateway-view.test.ts | one message comes back with the judge's call, Nako's reply, edits and reactions, removed ones marked | covered | original_views.ts. |
| gateway-view.test.ts | the pickers list channels and people, naming channels the log has no name for through the platform | covered | original_views.ts. |
| gateway-view.test.ts | a message's context is the conversation around it, paging older and newer, with a Slack thread kept apart from its channel | covered | original_views.ts, gateway_log_tests "a Slack thread's replies stay out of its channel, even between two channel messages". |
| gateway-view.test.ts | Portal context shows the owner's messages and finished replies, not tools or member chats | covered | original_views.ts. |
| portal-state.test.ts | PortalStateStore persists and validates groups, thread metadata, model picks, and PR links | not covered | Partly: member_tests "members on the same provider keep their own model lists, presets and choices". Groups, thread notes, favorites and PR links are not checked. |
| portal-state.test.ts | migratePortalStateFromSqlite copies legacy portal.db rows once and is idempotent | not covered | Importing an old portal.db is not ported. |
| portal-state.test.ts | one claimant wins across connections and re-linking gets a new history key | not covered | Partly: link_changes_tests "a link code works once, for the account that enters it, and never displaces another link". No two claims at once or new history key. |
| portal-state.test.ts | disabled modules, owner IDs, bot IDs and nonmembers cannot be linked | not covered | Partly: link_changes_tests "a link code works once, for the account that enters it, and never displaces another link". Bots, former members and a module turned off are not checked. |
| portal-state.test.ts | DM codes expire after ten minutes, are throttled, and cannot survive manual linking | not covered | Partly: link_changes_tests "five wrong codes lock an account out, even for a right one". Expiry is not checked. |
| providers.test.ts | member custom endpoints cannot send a key to local or reserved addresses, even after DNS changes | not covered | No Blood check found that asserts this. |
| providers.test.ts | a member can sign in and chat with Claude without inheriting host settings or exposing other logins | not covered | Partly: member_tests "a member never reaches the owner's logins, and a chat that used their own never moves to the shared model". usage_tests "a member's Claude program gets nothing of the owner's but the search path". Signing in and member turns are not ported. |
| providers.test.ts | removing an active ChatGPT login during refresh leaves only the remaining member login usable | not covered | Partly: accounts_tests "removing the ChatGPT account in use moves to the next one and keeps the rest of the file". Blood never refreshes this login. |
| providers.test.ts | routes by remaining model-specific quota, rotates equal accounts, and retries after cooldown | not covered | Partly: claude.py "model limit", "takes turns", "failover". The end of a rest and a failed look are not checked together. |
| providers.test.ts | Claude chats keep an eligible login across turns and gateway replacements, and stay on their failover login | not covered | Partly: claude.py "stays on its login", "failover", "refused late". No restart or removed login. |
| providers.test.ts | a chat Claude Code rejects as too long is shortened and answered | not covered | Partly: claude.py "toolong" and turn_tests "a full chat is summarized before the next request, and once when the provider says it is too long", each on its own. |
| providers.test.ts | Claude subscription chats use the selected CLI login, replay history and return Nako tool calls | not covered | Partly: claude.py "full history", "first with tools". No connected server's tool or 1M model. |
| providers.test.ts | streams text, thinking, and a tool call, and marks system plus newest user turn for caching | covered | providers.py "anthropic full", "anthropic 1m overloaded". |
| providers.test.ts | a Claude subscription never sends its login to a base URL | not covered | Partly: claude.py keeps ANTHROPIC_BASE_URL from the command. A base URL in the settings is not checked. |
| providers.test.ts | Chat Completions joins tool-call fragments and reports usage | not covered | Partly: providers.py "chat full", "chat openrouter". Thinking arrives under another field name. |
| providers.test.ts | Codex refreshes after a 401, sends the account header, and streams a Responses tool call | not covered | Partly: providers.py "codex full". Blood never refreshes this login. |
| providers.test.ts | Gemini streams thoughts, text and a signed function call, and replays the signature | not covered | Partly: providers.py "gemini full". No call without an id or tool prompt tokens. |
| providers.test.ts | rejects oversized UTF-8 prompts before either CLI transport can truncate the latest user message | not covered | Partly: agy.py "too long". Not with an image. |
| providers.test.ts | uses native ACP images for user attachments and vision results, without repeating their base64 in text | not covered | Partly: agy.py "images". The tool's image is not in saved JSON text. |
| providers.test.ts | waits out a quiet agy and reports a missing final reply | not covered | Partly: agy.py "silent". Waiting out a quiet command is not checked. |
| providers.test.ts | a chat keeps one agy conversation, catches it up on turns other models answered, and restarts when history changes | not covered | Partly: agy.py "warm", agy_prompt_tests "a kept conversation is sent only what it hasn't read, and nothing when history changed". |
| providers.test.ts | Claude subscription keeps 1M picks and effort options when the CLI resolves plain model IDs | not covered | Refreshing model lists is not ported. |
| providers.test.ts | Codex lists only visible models with the signed-in account's efforts and speed tiers | not covered | Refreshing model lists is not ported. |
| providers.test.ts | Gemini includes chat models from later pages and never returns a partial catalog after a page fails | not covered | Refreshing model lists is not ported. |
| providers.test.ts | OpenRouter excludes non-text outputs and honors per-model effort restrictions beyond the first 60 models | not covered | Refreshing model lists is not ported. |
| providers.test.ts | reports provider status from the root home without exposing secrets, and builds the fallback chain | not covered | Partly: models.py compares the fallback chain. The status list is not checked. |
| providers.test.ts | Codex receives the desktop image from skydive_control | not covered | Partly: providers.py "codex full" sends a tool's image, but with text beside it. |
| providers.test.ts | Codex receives the desktop image from machine_desktop | not covered | Partly: providers.py "codex full" sends a tool's image, but with text beside it. |
| providers.test.ts | chat receives the desktop image after all tool responses | not covered | Partly: providers.py "chat full". The image is in the last result, so the order is not shown. |
| providers.test.ts | google receives the desktop image after all tool responses | not covered | Partly: providers.py "gemini full". The image is in the last result, so the order is not shown. |
| runtime.test.ts | only the requester opening a chat can queue messages, stop it or add to its transcript | not covered | Partly: slack_route_tests "only the same conversation can cancel or join work, and a message to someone else is left alone". Adding to the transcript and the race are not checked. |
| runtime.test.ts | a pre-opened Portal chat uses the sender of each turn, including process notices | not covered | No Blood check found that asserts this. |
| runtime.test.ts | handoff and restart preserve the requester and skip unverified platform resumes | not covered | Continuing a paused turn after a restart is not ported. |
| runtime.test.ts | workspace turns and follow-up replies require explicit coworker access before sending any text | not covered | Partly: slack_agent_tests "an answer finished after access was lost is withheld". Turning coworker access off is not checked. |
| runtime.test.ts | a coworker can neither see nor call an owner-only tool that the owner can use | not covered | Partly: request_tools_tests "a teammate can't call the owner's tool, even by name". The owner's own use and tool search are not checked. |
| runtime.test.ts | a guest can use the delegated tool until revocation without seeing owner instructions or exception details | not covered | Delegated tools are not ported. |
| runtime.test.ts | a personal conversation never switches to the shared API after a disconnect and reset | not covered | Partly: member_tests "a member never reaches the owner's logins, and a chat that used their own never moves to the shared model". Member turns are not ported. |
| runtime.test.ts | Portal members on the same subscription keep separate catalogs, defaults and chat picks | not covered | Partly: member_tests "members on the same provider keep their own model lists, presets and choices". Reset and another member's chat are not checked. |
| team-workspace.test.ts | Portal publishes only the exact files attached in the answer for this chat | not covered | Publishing files for the team is not ported. |
| thread-page.test.ts | bounded raw pages reconstruct a Notifications transcript across sparse ids and a tool-heavy turn | not covered | Partly: page_tests "pages read either way rebuild the whole transcript across a tool-heavy turn". The page limit and rows from another chat are not checked. |
| thread-page.test.ts | a finished reply stays marked final when an unsolicited update follows it | not covered | No Blood check found that asserts this. |
| thread-page.test.ts | paging through a handoff never includes another member's history on the same chat id | covered | page_tests "paging through a handoff never includes another member's history on the same chat id". |
| thread-page.test.ts | firstMessageMeta resolves spawned portal parents across child and parent handoffs without crossing accounts | not covered | Partly: feeds_tests "first messages name the chat and its live parent across handoffs". Slack and other accounts' parents are not checked. |
| trace-report.test.ts | a trace report splits each turn's time into phases, groups failures by cause, and joins a task's turns | not covered | The report is not ported. |
| trace-report.test.ts | a failed tool result is filed under what caused it | not covered | No Blood check found that asserts this. |
| trace-report.test.ts | a slash command answered without the model is left out of the timings | not covered | The report is not ported. |
| trace-report.test.ts | a turn's timeline splits each model round into starting, thinking and writing, and marks the tool that failed | not covered | The timings page is ported. No Blood check found that asserts this. |
| trace-report.test.ts | a reply timed part by part splits into answering, thinking and writing, and a call that only waited counts as sleeping | not covered | The timings page is ported. No Blood check found that asserts this. |
| trace-report.test.ts | a call is named by what it waits on, and ordinary work is not a wait | not covered | No Blood check found that asserts this. |
| trace-report.test.ts | a tool call is kept with what it ran, and the same command with different ids groups as one shape | not covered | The report is not ported. |
