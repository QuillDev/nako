# Agent tools: the TypeScript against Blood

Counts: 61 tools across the turns below. Blood offers 46 of them and lacks 15 everywhere. Blood offers none that the TypeScript doesn't.

| Turn | TypeScript | Blood | Missing |
|---|---|---|---|
| Owner, Portal | 58 | 42 | 16 |
| Member, Portal, with the team prompt | 53 | 0 | 53 |
| Member, Portal, without it | 1 | 0 | 1 |
| Coworker, Slack, linked to a member | 53 | 42 | 11 |
| Coworker, Slack, not linked | 53 | 42 | 11 |
| Owner, Slack DM | 56 | 42 | 14 |
| Scheduled job | 55 | 41 | 14 |

Members get nothing in Blood because it answers their messages with 501. The two coworker rows are the same on both sides.

## How the lists were taken

Each server ran a made-up turn of each kind with a fake model. A list is the tools sent with the request, plus what `tool_search` returned for ten broad queries with a limit of 50. No search reached the limit. The TypeScript ran inside its test setup with Slack, Discord, Desktops, Dive, Image, Review, Drive comments and Drive sync on. Blood was the built server.

Not in the counts:

- Tools of connected MCP servers, including the ERP and Google modules. No server was connected. From the code, Blood gives them to the owner's Portal turns and to jobs, but not to Slack or Discord turns, where the TypeScript does.
- Tools from the home's own `modules/` folder, which Blood can't run.
- Discord turns, which were not run.
- Tools that need a special setup. Blood has all of them: `return_result`, `send_to_requester`, `request_code_change`, `find_my_slack_thread`, `machine_desktop` and `machine_terminal`.

## Tools Blood has, but not in every turn

- `thread_handoff`: Slack turns have it. Jobs lack it on purpose: the TypeScript lists it there, but a job never moves.
- `owner_requests`: the owner's Slack turns, but not Portal.
- `secret_request`: listed for the owner's Slack turns and jobs too, where it answers that nobody is there, as in the TypeScript.

## Missing tools

The number after a size is lines of TypeScript, as a rough guide. Small is under 150, medium up to 500. Owners and order are suggestions.

| Order | Tools | What Blood lacks | Size | Owner |
|---|---|---|---|---|
| 6 | `team_permissions`, `access_manage` | Checked edits to access lists, prompts, links and pending requests, only from the owner's own newest message. | medium, 307 | Gateway |
| 6 | `slack_file_download` | Downloading from Slack's file host with the bot's token, over HTTPS or the proxy. | small, 53 with slack_message | Gateway |
| 6 | `owner_requests` | In Portal turns only. The tool is there for the owner's Slack turns. | small | Gateway |
| 7 | `user_location` | Asking the phone for a fresh fix. The last saved one is already served. | small | Portal |
| 7 | `wake_owner` | The alarm itself: its state, its routes and the push to the phone. | small to medium | Portal |
| 8 | `desktop` | Opening, releasing and capturing desktops for a chat, with the privacy checks. The Portal thread's desktop routes cover part of it. | medium, 82 plus shared desktop code | Portal |
| 10 | `browser_list_logins`, `browser_sign_in`, `browser_register_passkey` | The sign-in flows, passkeys and desktop locking on that same connection. This handles real logins, so it needs its own review. | large, about 3,600 | Portal |
| 12 | `review_watch`, `review_done`, `review_list` | The review module. The tools alone are 59 lines, but a watch is useless without the module that checks GitHub. | large, about 760 | Gateway |
| 12 | `drive_comments_watch` | The Drive comments module, for the same reason. | large, about 1,030 | Gateway |
| 13 | `skydive_control`, `skydive_report` | The Dive module: live voice, screen and co-driving. | large, about 3,250 | nobody yet |

## What the TypeScript offers each turn

Tools Blood also offers in that turn are marked with *.

- Owner, Portal: access_manage, browser_exec*, browser_list_logins, browser_register_passkey, browser_sign_in, browser_vault*, computer_use*, cronjob_manage*, desktop, drive_comments_watch, execute_code*, group_add*, group_create*, group_delete*, group_list*, group_overview*, group_remove*, group_thread_update*, group_update*, image_generate*, mcp_signin*, message_log*, owner_requests, patch*, preset_manage*, process_manage*, read_file*, review_done, review_list, review_watch, search_context*, search_files*, secret_list*, secret_request*, secret_share*, send_message*, session_search*, skill_manage*, skill_view*, skills_list*, skydive_control, skydive_report, slack_file_download, slack_message*, spawn_thread*, team_permissions, terminal*, thread_handoff*, todo_list*, tool_call*, tool_describe*, tool_search*, user_location, vision_analyze*, wake_owner, web_extract*, web_search*, write_file*.
- Member, Portal, with the team prompt: browser_exec, browser_vault, computer_use, cronjob_manage, desktop, drive_comments_watch, execute_code, group_add, group_create, group_delete, group_list, group_overview, group_remove, group_thread_update, group_update, image_generate, mcp_signin, message_log, patch, prepare_owner_help, preset_manage, process_manage, read_file, request_owner_approval, request_owner_help, review_done, review_list, review_watch, search_context, search_files, secret_list, send_message, session_search, skill_manage, skill_view, skills_list, skydive_control, skydive_report, slack_file_download, slack_message, spawn_thread, terminal, thread_handoff, todo_list, tool_call, tool_describe, tool_search, user_location, vision_analyze, wake_owner, web_extract, web_search, write_file.
- Member, Portal, without it: request_owner_approval.
- Coworker, Slack, linked to a member: browser_exec*, browser_vault*, computer_use*, cronjob_manage*, desktop, drive_comments_watch, execute_code*, group_add*, group_create*, group_delete*, group_list*, group_overview*, group_remove*, group_thread_update*, group_update*, image_generate*, mcp_signin*, message_log*, patch*, prepare_owner_help*, preset_manage*, process_manage*, read_file*, request_owner_approval*, request_owner_help*, review_done, review_list, review_watch, search_context*, search_files*, secret_list*, send_message*, session_search*, skill_manage*, skill_view*, skills_list*, skydive_control, skydive_report, slack_file_download, slack_message*, spawn_thread*, terminal*, thread_handoff, todo_list*, tool_call*, tool_describe*, tool_search*, user_location, vision_analyze*, wake_owner, web_extract*, web_search*, write_file*.
- Coworker, Slack, not linked: browser_exec*, browser_vault*, computer_use*, cronjob_manage*, desktop, drive_comments_watch, execute_code*, group_add*, group_create*, group_delete*, group_list*, group_overview*, group_remove*, group_thread_update*, group_update*, image_generate*, mcp_signin*, message_log*, patch*, prepare_owner_help*, preset_manage*, process_manage*, read_file*, request_owner_approval*, request_owner_help*, review_done, review_list, review_watch, search_context*, search_files*, secret_list*, send_message*, session_search*, skill_manage*, skill_view*, skills_list*, skydive_control, skydive_report, slack_file_download, slack_message*, spawn_thread*, terminal*, thread_handoff, todo_list*, tool_call*, tool_describe*, tool_search*, user_location, vision_analyze*, wake_owner, web_extract*, web_search*, write_file*.
- Owner, Slack DM: browser_exec*, browser_list_logins, browser_register_passkey, browser_sign_in, browser_vault*, computer_use*, cronjob_manage*, desktop, drive_comments_watch, execute_code*, group_add*, group_create*, group_delete*, group_list*, group_overview*, group_remove*, group_thread_update*, group_update*, image_generate*, mcp_signin*, message_log*, owner_requests*, patch*, preset_manage*, process_manage*, read_file*, review_done, review_list, review_watch, search_context*, search_files*, secret_list*, secret_request*, secret_share*, send_message*, session_search*, skill_manage*, skill_view*, skills_list*, skydive_control, skydive_report, slack_file_download, slack_message*, spawn_thread*, terminal*, thread_handoff, todo_list*, tool_call*, tool_describe*, tool_search*, user_location, vision_analyze*, wake_owner, web_extract*, web_search*, write_file*.
- Scheduled job: browser_exec*, browser_list_logins, browser_register_passkey, browser_sign_in, browser_vault*, computer_use*, cronjob_manage*, desktop, drive_comments_watch, execute_code*, group_add*, group_create*, group_delete*, group_list*, group_overview*, group_remove*, group_thread_update*, group_update*, image_generate*, mcp_signin*, message_log*, patch*, preset_manage*, process_manage*, read_file*, review_done, review_list, review_watch, search_context*, search_files*, secret_list*, secret_request*, secret_share*, send_message*, session_search*, skill_manage*, skill_view*, skills_list*, skydive_control, skydive_report, slack_file_download, slack_message*, spawn_thread*, terminal*, thread_handoff, todo_list*, tool_call*, tool_describe*, tool_search*, user_location, vision_analyze*, wake_owner, web_extract*, web_search*, write_file*.
