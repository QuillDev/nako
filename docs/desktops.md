# Desktops

## Share a local computer

Sign in to the desktop app on macOS 14+ or Windows 10+ with the same Portal account you use on the web or phone. Open Desktops. The app registers this computer and checks in while running. No extra service or inbound port. An online computer isn't shared. Offline computers stay listed until you remove them. Pairing and control require HTTPS (or loopback for development).

On the computer itself, turn on **Share this computer**. On a Mac, follow the floating guide to enable Accessibility and Screen Recording for Nako. If macOS asks you to restart Nako, return to Desktops and turn on **Share this computer** again. Granting permissions alone never starts sharing. Move private windows away and put a disposable document in front. From another device on your account, open the computer to see and control its primary screen. Only one viewer can connect at a time. Click, type or scroll to take over from automation. Closing the viewer ends control, not sharing.

Choose **Ask Nako** in the viewer to start a private chat. Try asking Nako to read the window title and type a short line. Use a connected API model with image support, not a command-line model. When enabled on the server, the owner can use the same Dive controls as on hosted desktops. Typing a Dive request shares live video with OpenAI. Call also shares your mic. Private chat and optional terminal access are separate from Dive. Stop Dive before signing in manually.

Only the active private chat can send Nako actions. Stopping it, taking over or closing the viewer disconnects that chat. Other Portal accounts, including admins and the owner, can't see or control your computer through this feature. Screen images and tool output go through your server to the model provider. Chat text, including anything the model quotes, stays in history. Trust the server operator and provider: this is account isolation, not protection from someone with access to the server or database.

Sharing gives control as the signed-in OS user. The optional terminal tool runs short commands in PowerShell or `/bin/sh`. Leaving it off isn't a sandbox: mouse and keyboard control can run commands too. Don't leave sensitive windows open. Stopping won't undo actions already taken.

Stop from the app, tray or another signed-in device. Closing the window alone isn't quitting. Lock, sign-out, loss of connection or quitting ends sharing. Remote stop takes effect when the app checks in. Verify that the computer is no longer available and that reopening the app doesn't restart sharing. Removing a computer also unpairs it. Pair again on that computer, not remotely.

## Dive (experimental)

### Set up the gateway

Off by default. On a Linux Waydesk host, install [Freefall](https://github.com/colonelpanic8/freefall) (tested with 0.13.1) with its sibling Wayland and RTC binaries, `hyprctl`, `wtype` and `grim` with JPEG support. Use the gateway user’s PATH or `~/.local/share/nako/skydive/`. Freefall is an unofficial client. It uses the host’s existing Codex CLI login (`CODEX_HOME` or `~/.codex`), which needs Skydive access. No key goes in module settings.

For hosted Dive, build `freefall-text` to send text separately from terminal commands and omit the standalone on-screen reply instructions. Rebuild older copies when updating the patch. In a clean Freefall v0.13.1 checkout with the Linux build dependencies, run `./scripts/prepare-deps.sh`, `git apply /path/to/nako/portal/server/gateway/modules/skydive/freefall-text.patch`, then `cargo build --release --locked --bin freefall`. Copy `target/release/freefall` as `freefall-text` next to `freefall-rtc` and `freefall-wayland`. The gateway prefers it over stock Freefall. Stock Freefall still works for ordinary single lines, but the gateway rejects leading or trailing whitespace, line breaks, slash prefixes and bare yes/no replies rather than changing them or risking an approval.

For local Dive, build `freefall-signal` alongside `freefall-rtc` on the gateway. In a clean Freefall v0.13.1 source checkout with its Linux build dependencies installed, run `./scripts/prepare-deps.sh` to prepare the patched WebRTC dependency. Copy Nako’s `portal/server/gateway/modules/skydive/freefall-signal.rs` to `src/bin/freefall-signal.rs`, then run `cargo build --release --locked --bin freefall-signal`. Put the binary from `target/release` next to `freefall-rtc` in the gateway’s Skydive directory or PATH. It uses Freefall’s own login and sends the offer to its fixed Skydive endpoint. Without both helpers the local viewer offers manual control and Ask Nako only. No Freefall install is needed on the shared computer.

### Start and stop sharing

In Settings → Modules, enable Desktops, then Dive. Open any desktop, including main or a pinned desktop, and choose Dive. Opening the controls does not start sharing. Sending the first instruction shares the entire selected desktop with OpenAI for viewing and control, without microphone input. Keep private windows and secrets off that desktop.

Type a request or choose Call. Dive drives the desktop immediately. Nako listens in parallel and is the only one who answers. Nako can stay silent for simple navigation. Dive’s replies are private observations for Nako. While connected, Nako can use the same tools as in your private owner chat, with the same approvals. Dive gets no access to those tools or credentials. Screenshots stay in chat history. Only short advice and task reports go back to Dive, not the full chat. Dive and Nako both receive your typed requests as written, including questions and messages starting with “ask Nako”. For a private conversation, stop Dive and choose **Ask Nako** instead.

Switching tabs can leave Dive running. On a hosted desktop, an active task can continue even if the viewer disconnects. Reopen the desktop to rejoin it. To end sharing, stop Dive explicitly and verify that it stopped. On a local computer, turn off **Share this computer** separately.

The Dive panel shows the first outstanding action, queued actions and recent batches observed by Freefall, not future plans or a guarantee that each step succeeded. Open a Nako thread from the panel to follow the work without stopping Dive.

Dive handles desktop tasks from start to finish. Its private `text1` console accepts `nako_agent` for usage, `nako_agent ask <question>` for advice and `nako_agent task <work>` for independent work. These are messages, not shell commands. Dive signs out, opens sign-in pages, picks the account you named and signs in by clicking the Nakopass suggestions on the page. If it is missing something you would know, such as which account you mean by “my personal account”, Nako asks you and Dive stays in control. Nako does the digging for things you would not know offhand, such as pulling data. It hands off a sign-in only when Nakopass offers nothing for that account or the sign-in fails. You can ask Dive to hand off in your own words. When asked or when it cannot complete a step itself, Dive sends `nako_agent handoff` and pauses the hosted desktop. Ordinary replies do not transfer control. Nako handles only the blocker in the same chat and sends back a short, non-sensitive result and any remaining work. Dive checks the screen and finishes those steps, or waits for you if there are none. A handoff grants no additional permission.

Nako can start independent work in a separate Portal chat with normal tools and approvals. It can pass along recent conversation for context. Check that chat for details and approval requests. Say or type “cancel” to stop linked turns. Stopping Dive disconnects updates but doesn't cancel already queued background work.

### Dive on your own computer

In the desktop app on macOS or Windows, press the Dive button at the bottom of the sidebar. If this computer isn't shared yet, the app asks first. The main window minimizes and Nako appears at the top center of the screen. The call shares your screen and mic with OpenAI. There is no wake word: while she isn't muted, Dive can act on anything it hears.

Only Dive hears you. Nothing is transcribed unless you save call logs, and Nako stays out of the call until Dive sends it a question or a task with `nako_agent`. Ask for Nako by name, or for something outside the desktop. Nako's answer goes to Dive and is read aloud. Longer work runs in its own Portal chat. Nako can look at the screen but not control it.

To keep a record for troubleshooting, turn on **Save logs of calls on your own computer** in the Dive module's settings. It is off by default and applies from the next call. Each call gets one private file in `dive-calls` in Nako's home folder on the gateway: what you said (transcribed on the gateway, which needs dictation in Settings → Models), Dive's actions including text it types, what failed, and messages to and from Nako. It holds no audio or screenshots. Files stay until you delete them.

Click Nako to mute or unmute. While you're muted she dims and shows a crossed-out mic. While you talk, a waveform follows your mic. It is measured in the app and never holds Dive back. The island around her opens to show the current step, what Dive asked Nako and her answer. Its stop button, or the sidebar button, ends the call. Sharing turns off too if Dive turned it on. While Dive moves the mouse, clicks pass through the overlay, and a pink cursor marks the pointer. Dive's drawings and labels appear on the primary display and never block clicks.

On Windows, your own screenshots and recordings show Nako's island, including her answers and thread names, and the pointer tag. Dive's view leaves them out. The card with a command or your typed answer stays out of every capture. If Windows can't leave the island out for Dive alone, it is hidden from all captures until Nako restarts. On macOS, captures never show the overlay.

A counter appears beside Nako when she has threads running for the call. Click it to list up to five, with any that need you always included, and click one to open its chat in Portal. It turns orange when a thread needs you. Finished threads stay listed until the call ends.

When a thread can't go on without you, the island opens with a soft pop. Approve or deny a command there, or type an answer to a question. A command too long to show in full, or a password, opens the chat instead. Approvals only work by clicking, never by voice, and Dive's own clicks and typing can't reach it.

A badge on Nako shows an orange shield while OpenAI checks an action, an orange skip icon when an action didn't run, a red shield when a safety check blocked one, and a red speech bubble when Nako couldn't answer. The call continues, and the island gives the reason. While you're muted, the crossed-out mic takes the badge's place. Dive can't ask you to confirm an action during a call, so it skips actions that need confirmation.

### Voice calls

This applies to calls on hosted desktops. Call shares your mic with OpenAI. Wait for Mic live, then speak, interrupt or type. With local dictation enabled in Settings → Models, the host also transcribes speech. Ask questions and follow up naturally, without naming Nako. Dive handles desktop actions and Nako answers in the viewer. The comment judge (or chat model) checks for finished thoughts and distinguishes questions from actions. Starting with “ask Nako” still skips that check. Without dictation, type requests for Nako. Mute discards pending speech but keeps replies audible.

The Linux client needs `pacat`; the host uses private audio pipes, not its own microphone or speakers. It needs `/usr/bin/mkfifo`, `/usr/bin/cat`, an executable temporary directory and FFmpeg with the `flite` filter. The host reads short Nako replies aloud locally in English, including sign-in updates. Dive can point and draw, but its text and audio are not shown or played. Use headphones to avoid echo.

### Sign in or hand a task to Nako

On a hosted Linux desktop, try “open the calendar and sign in”. Dive opens the site and signs in with the Nakopass suggestions on the page. Where there are none, it hands off to Nako. Dive receives the full typed request, including any account you name. Never type a password or verification code into Dive. Dive pauses the remote stream to OpenAI while Nako takes over the desktop in the same session. Progress messages appear in the viewer as Nako works and stay in the same chat when Dive resumes. Pausing Dive alone doesn't hide the screen from the viewer or prevent the agent from using screenshots.

On a protected task desktop, Nakopass stops managed screen sharing and desktop input during sign-in. The owner can still watch in an already open Portal viewer. This read-only view uses `grim` and FFmpeg with `libx264` on the host. If capture is unavailable, the last frame stays on screen. To enable this on a supported older Waydesk, stop it, run `nako desktop enable-private-sign-in studio --profile default` on the host (replace `studio` with the desktop name), then start it again. Use only trusted desktops and sites. When Dive resumes, it can see the signed-in desktop again.

Hosted desktop chats, including Dive, use built-in Nakopass for passwords, authenticator codes and passkeys. When an owner chat or Portal opens a desktop, including `main` or a pinned one, Nako loads the Nakopass Chrome extension into it, already signed in, so sign-in pages show saved logins and passkeys to click. Nobody types a master password. The desktop's token only fetches suggestions, fills a login on the site it was saved for and answers passkey sign-ins. It stops working when the desktop stops or is deleted. From then on, coworker chats can't open, list, screenshot or drive that desktop. Older desktops get Nakopass the next time an owner opens them. Chrome must start with `--enable-unsafe-extension-debugging` (in `~/.local/bin/nako-task-chrome` for task desktops, and in the Chrome service for `main`). When Nako signs in for you after a handoff, it can only use passkeys on a task desktop that isn't `main` or pinned.

Ask to sign in to a site with a specific account, or use the current tab. If the account is unclear, Nako asks. For multiple passkeys on the same account, Nakopass prefers the one last verified at that destination. After a passkey response, Nakopass follows redirects in the same tab and checks that an error persists before reporting it. It does not retry the key. It checks the signed-in account before reporting success. Say or type “cancel” to abort the handoff.

On local macOS or Windows computers, stop Dive and sign in manually with Dive off.
