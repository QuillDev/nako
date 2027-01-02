# Desktop feature parity

What the Rust desktop app at `d75c799d:clients/` does, and where the Blood app stands. Android, iOS and web are left out. Update a row in the commit that changes it.

| Status | Count | Meaning |
|---|---|---|
| Real server | 160 | Seen working against `blood/server` with a stand-in model, or against the TypeScript server where the note says so |
| Fake only | 2 | The server has the route, but it was only checked against a stand-in server |
| Not exercised | 2 | Built, but not tried end to end |
| Blocked | 0 | Built, but `blood/server` lacks the named route. Checked on the stand-in server unless noted |
| Missing | 2 | Not built. The note names any route it also needs |
| Needs native code | 0 | Blood has no support for it. Native code could add it, but none has been tried |
| Total | 166 | |

## Window and app

| Feature | Status | Note |
|---|---|---|
| Connect screen: server address | Real server | Desktop app on both servers, over http:// on this machine. https:// was only checked earlier on this machine with made-up certificates, never against a real server. http:// works to any host without a warning, as in Rust |
| Sign in through the browser, cancel, change server | Real server | Desktop app on both servers; cancel and change server on the TypeScript server. The browser page was played by a script, and a callback with the wrong state was refused. `NAKO_BLOOD_TEST_CA` names one more authority to trust, for tests, and keeps the app on this machine |
| Offline and reconnecting status | Real server | Desktop app on both servers, through a proxy that was cut. The dot turns amber, then green again |
| Reconnect and catch up after a dropped connection | Real server | Desktop app on both servers, through a proxy that was cut. A message sent meanwhile showed after reconnecting |
| Error banner with dismiss | Real server | Desktop app on both servers, with a made-up refusal. The typed message stays in the box. Dismiss was pressed on the Blood server |
| Ctrl+K and Ctrl+N | Real server | Desktop app on both servers |
| Ctrl+B, Ctrl+F and Ctrl+, shortcuts | Real server | Desktop app on both servers |
| Hide, show and resize the chat list | Real server | Desktop app on both servers |
| In-window minimize, maximize and close buttons | Real server | Desktop app on both servers, on X11 (openbox), with restore. Moving and edge resizing, Wayland (weston) and xfwm4 were only tried on the fake. Hyprland was not tried |
| Remember window place, open panels and last chat | Real server | Desktop app on both servers, on X11 with no window manager. A changed size and the last chat came back after a restart. Position is left to the system. Reopening with the files panel open was not tried |
| System tray menu | Real server | Desktop app on both servers (Blood server at 9b7046c7, TypeScript at 12fb2102), with a stand-in tray on X11 (openbox) and no network. The icon and Show Nako bring a minimized window back, New Chat opens one, Sign Out ends the login on the server, and Quit Nako ends the app. A real panel and raising the window on Wayland were not tried |
| App update check, download and restart | Fake only | On Linux with a local feed and test key, one confirmation installed a late upload, reused a matching download and replaced an older download. A modified archive was refused. A periodic check, or another device updating the server, did not install the app. Android and Windows builds compiled; their OS installers weren't exercised here |
| Server update check and install | Real server | With a pretend `systemctl`, the Blood server checked again on confirmation, started one install for two requests, and reported its running version before `current` moved. Two real slots picked up a newer release published while the old slot stopped |
| Version, build details and update status | Real server | Version details on both servers. With a local stand-in for a slow update, the footer showed progress at desktop and phone widths, a message went through, and a server-only update didn't restart the app |
| Load warnings: memory, CPU and cache | Real server | Desktop app on both servers. Memory and CPU numbers were made up by a proxy; the cache rate came from a made-up usage row. The icon, its colors and the panel were seen |
| Loading placeholders | Real server | Desktop app on both servers, through a proxy that held answers back: an opened chat and Requests on both; Users, Errors and Secrets on the Blood server only. They do not fade |

## Chat list

| Feature | Status | Note |
|---|---|---|
| List by age, pinned first | Real server | Desktop app on the TypeScript server |
| Spawned chats nested under their parent | Real server | Desktop app on both servers |
| Working, needs you, failed and finished dots | Real server | Desktop app on the TypeScript server. Failed was not seen |
| Rename | Real server | Desktop app on the TypeScript server |
| Pin and unpin | Real server | Desktop app on the TypeScript server |
| Archive | Real server | Desktop app on the TypeScript server |
| Delete with confirmation | Real server | Desktop app on the TypeScript server. The prompt does not name the chat, as in the Rust app |
| Snooze to a preset time | Real server | Desktop app on the TypeScript server. In 1 hour |
| Snooze to a typed date and time | Real server | Desktop app on the TypeScript server |
| Snoozed section | Real server | Desktop app on the TypeScript server |
| Wake a snoozed chat | Real server | Desktop app on the TypeScript server, with the button in the snoozed section |
| Rename, snooze again, archive or delete from the snoozed section | Real server | Desktop app on both servers, from the actions menu in Find. Renamed and archived. The snooze dialog was opened on the Blood server only and no time was picked. Delete was not pressed |
| Right-click menu | Real server | Browser app on the TypeScript server, desktop app on both servers. Chat and group menus. The shared UI kit passes the button on |
| Find by title | Real server | Desktop app on the TypeScript server |
| Find in message text | Real server | Browser app on the TypeScript server, desktop app on both servers |
| Open an archived chat from Find | Real server | Desktop app on the TypeScript server |
| Arrow keys in Find | Real server | Desktop app on both servers. Down only |
| Notifications chat | Real server | Desktop app on the TypeScript server. Opened, but it was empty |

## Groups

| Feature | Status | Note |
|---|---|---|
| Group row with color, count and state | Real server | Desktop app on the TypeScript server. Color and count; the state was not looked at |
| Move a chat to a new or existing group | Real server | Desktop app on the TypeScript server |
| Remove a chat from its group | Real server | Desktop app on both servers |
| Rename and recolor | Real server | Browser app on the TypeScript server, desktop app on both servers |
| Ungroup | Real server | Browser app on the TypeScript server, desktop app on both servers |
| Archive group | Real server | Browser app on the TypeScript server, desktop app on both servers |
| Set main chat from the thread list | Real server | Browser app on the TypeScript server, desktop app on both servers |
| Set or clear main chat from the chat menu | Real server | Desktop app on both servers. As in the Rust app, a grouped chat has a menu of its own only while pinned |
| Thread list above the composer | Real server | Desktop app on the TypeScript server |
| Show archived threads | Real server | Browser app on the TypeScript server, desktop app on both servers |
| Archive idle threads | Real server | Browser app on the TypeScript server, desktop app on both servers |
| Small chat inside the thread list, with replies | Real server | Desktop app on the TypeScript server. Stop, drafts and Escape were only tried on the fake |
| Link back to the main chat in the header | Real server | Desktop app on the TypeScript server |

## Transcript

| Feature | Status | Note |
|---|---|---|
| Open a chat and follow the newest message | Real server | Desktop app on the TypeScript server |
| Streaming reply | Real server | Desktop app on both servers. With a stand-in model that sent its reply in 20 pieces, both servers passed the text on only once it was whole, so the app shows working and then the full reply |
| Tool calls | Real server | Browser app on the TypeScript server, desktop app on both servers |
| Folded thinking | Real server | Both apps on the TypeScript server. Opened in the desktop app only |
| Markdown, code and tables | Real server | Browser app on the TypeScript server, desktop app on both servers |
| Code colors | Real server | Desktop app on the TypeScript server. Only Python was seen |
| Italics | Real server | Desktop app on both servers. `fonts/slant.py` leans Inter 12 degrees, as the Rust app does while drawing |
| Load older messages | Real server | Browser app on the TypeScript server, desktop app on both servers |
| Copy a message, reply or code block | Real server | Desktop app on the TypeScript server, on X11 |
| Read a reply aloud | Real server | Browser app on the Blood server, with a made-up voice: loading, playing at the set speed, pausing, seeking, closing, and lighting each word as it is said. Windows plays at normal speed |
| Select text and copy it | Real server | Desktop app on both servers, on X11, across two messages. Selecting by word, paragraph or all, and scrolling while dragging, were only tried on the fake |
| Open links | Real server | Browser app on the TypeScript server, desktop app on both servers. Desktop with a stand-in for the browser |
| Chat, group and page tags as pills that open in the app | Real server | Chat and group pills and a settings page link in the desktop app on both servers, chat pill in the browser app on the TypeScript server. A full address of the server in use opens in the app; another server's opens in the browser. A group with no main chat does not open, as in the Rust app |
| Find in chat | Real server | Desktop app on the TypeScript server. One match, scrolled into view. Stepping between matches was not rechecked |
| Refresh chat | Real server | Desktop app on the TypeScript server. A reply changed in the database showed after pressing it |
| Open in browser | Real server | Browser app on the TypeScript server, desktop app on both servers. Desktop with a stand-in for the browser |
| Queued messages | Real server | Desktop app on the TypeScript server. Queued during a reply, then answered |
| Send now | Real server | Browser app on the TypeScript server, desktop app on both servers, with a stand-in for Antigravity. Offered only for Antigravity models, like the Rust app |
| Stop a turn | Real server | Desktop app on the TypeScript server. Stopped before any reply text |
| Approvals | Real server | Both apps on the TypeScript server, desktop app on the Blood server, with a stand-in for Antigravity. Allowed in both apps, denied on desktop. Also raised at once in a brand new chat. At a12ef711, long lines show in full in both apps on both servers (Blood server at 9b7046c7), and Allow once was answered; a made-up program asked |
| Questions | Real server | Both apps on both servers (Blood server at 9b7046c7), at a12ef711. A choice and a typed answer, with long lines shown in full. Chrome ran without its own sandbox, inside ours, and a stand-in web server served the browser files for Blood. A made-up program asked; nothing found in the TypeScript code asks through this card today |
| Secret prompt | Real server | Browser app on the TypeScript server, desktop app on both servers. Saved and declined |
| Hide or show a secret while typing it | Real server | Browser app on the TypeScript server, desktop app on both servers. Undo does nothing while it is hidden |
| Saved secret card: reveal and copy | Real server | Desktop app on the TypeScript server, with a made-up secret |
| Background processes and their logs | Real server | Desktop app on both servers. One job that ran and ended, with its log. A failed job was not tried there |
| System notices, handoff notes and moved chats | Real server | Desktop app on both servers, with made-up rows. The chat was already moved when it was opened. Also checked a live handoff on the Blood server with a stand-in microphone and speech program: dictation finished in the new draft, and a second recording kept going across another handoff and sent once |
| Day dividers and times | Real server | Desktop app on the TypeScript server. Only Today was seen |
| Pictures in messages | Real server | Desktop app on the TypeScript server |
| Full-size picture viewer | Real server | Desktop app on both servers |
| Step through pictures, zoom, show in chat | Real server | Desktop app on both servers. Stepping by the right arrow key, zoom by the wheel |
| Download a file | Real server | Desktop app on the TypeScript server. A PDF, saved from the viewer. Zips in the download view, desktop app on both servers: a small one, a taken name, other letters, one that is gone and one of 140 MB. Quill also used it on real Windows (build 4adfc13a). Show in folder is not confirmed anywhere |

## Composer

| Feature | Status | Note |
|---|---|---|
| Send a message | Real server | Desktop app on the TypeScript server |
| Multi-line text, selection, undo and clipboard | Real server | Desktop app on the TypeScript server. Two lines, select all, cut and undo. Pasting text was not rechecked. Input methods were not tried |
| Attach by picker | Real server | Desktop app on the TypeScript server, with a stand-in for zenity, which is not on the test machine. Scripted in the browser app |
| Attach by typed path | Real server | Desktop app on both servers, with no picker installed. The file was sent. Return in the dialog attaches it, but the message box does not take the keyboard back; left as it is |
| Attachment thumbnails and text previews | Real server | Desktop app on the TypeScript server. Picture and text tiles. Opening a tile full size was not tried |
| Drop files on the window | Real server | Desktop app on both servers, on X11 from a GTK app, then sent. The browser app did it on the TypeScript server, by script. Wayland was only tried on the fake. Dropping on a reply to a request was not tried |
| Paste files and pictures | Real server | Desktop app on both servers (Blood server at 7b828fff), with a stand-in for `wl-paste`: two copied files, then a copied picture, all sent. The browser app did it on the TypeScript server, by script. Quill also pasted a screenshot on real Windows (build 4adfc13a). Copied files there were only tried under Wine |
| Model picker | Real server | Desktop app on the TypeScript server, in an open chat. Picking a preset saved. Presets only, as the Rust app shows the owner |
| Slash commands | Real server | Desktop app on the TypeScript server. The list in an open chat; none was run. A new chat offers none, as in the Rust app. Printed output was seen on the fake |
| `$skill` suggestions | Real server | Desktop app on the TypeScript server, with a made-up skill. The list only; none was picked |
| `@` chat and group suggestions | Real server | Desktop app on the TypeScript server. The list only; none was picked |
| Temporary chats | Real server | Desktop app on the TypeScript server |
| Drafts kept per chat and after a restart | Real server | Desktop app on both servers. One chat. Attached files are not kept |
| Read-only note for Slack, Discord and scheduled chats | Real server | Desktop app on both servers. Slack only. Private Google chats were only tried on the fake |
| Slack chats: who said it, earlier messages, labelled links | Real server | Browser app on the TypeScript server, desktop app on both servers, with a made-up chat. Earlier messages were unfolded on desktop only. Selecting text in them was not tried |
| Dictation: record, cancel, to draft, and send | Real server | Desktop app on both servers, with a made-up microphone playing a tone and a made-up speech program. Quill also used it on real Windows (build 4adfc13a), with a real microphone and real transcription. In owner chats Send frees the box immediately. The Blood server transcribes and sends after upload. Checked switching away, coming back, and typing during transcription with a stand-in microphone and speech program |

## Chat files

| Feature | Status | Note |
|---|---|---|
| Panel with outputs and sources | Real server | Desktop app on both servers, with made-up pictures, papers, sound and video under outputs and two sent files under sources |
| Search and close | Real server | Desktop app on both servers. Closing the panel was not looked at on its own |
| Fold sections | Real server | Desktop app on both servers |
| Download from the panel | Real server | Desktop app on the TypeScript server. A PDF opened from the panel, then saved from the viewer |
| Desktops section and live picture | Real server | Desktop app on both servers (Blood server at 7b828fff), with pretend desktops given to a made-up chat |
| Resize the panel, drag the live picture | Real server | Desktop app on both servers (Blood server at 7b828fff), with a pretend desktop |
| Thumbnails for videos and documents | Real server | Desktop app on both servers. An MP4, an MP3, a PDF, a CSV and a text file. Both servers sent the same video thumbnail |
| Document and sheet previews | Real server | Desktop app on both servers: a PDF and a CSV. The rest was only tried on the fake. Text, CSV, TSV and XLSX. PDF in the browser's own viewer in the browser app, where tiles show an icon, and drawn by Ghostscript in the desktop app. A PDF attached but not sent opens in a new tab in the browser app, titled with a random id, because the server's page policy keeps it out of the page. Rust shows it in its own viewer inside the page |
| Audio player | Real server | Desktop app on both servers: an MP3. The rest was only tried on the fake. Through the system's GStreamer. MP3, WAV, OGG, Opus, FLAC and M4A were tried on a screen with no speakers, so the sound itself was not heard. M4A needs `gstreamer1.0-libav` |
| Video player | Real server | Desktop app on both servers: H.264. The rest was only tried on the fake. Through the system's GStreamer. VP9 and H.264 with AAC, both in an MP4, were tried on a screen with no speakers, so the sound itself was not heard. H.264 needs `gstreamer1.0-libav`, and without it the player offers the download |

## Requests

| Feature | Status | Note |
|---|---|---|
| Waiting count | Real server | Desktop app on the TypeScript server, with made-up requests |
| Open requests and history | Real server | Desktop app on the TypeScript server, with made-up requests. One answered request was in the history; it was not opened |
| Request thread | Real server | Desktop app on the TypeScript server, with a made-up request and member |
| Private reply | Real server | Desktop app on the TypeScript server, with a made-up request. The refusal of Slack and Discord requests, which keeps the text, was seen earlier and not rechecked |
| Files, model and dictation in a private reply | Real server | Dictation in the desktop app on both servers (Blood server at 7b828fff), with a made-up microphone and speech program: recorded, put in the draft and sent. Files were sent on the real server. A picked preset was sent from the browser app to the TypeScript server, and the new chat used its model |

## Desktops

| Feature | Status | Note |
|---|---|---|
| List with previews | Real server | Desktop app on both servers (Blood server at 7b828fff), with pretend desktops: a stand-in systemctl, grim and screen program. No real desktop was used |
| Create | Real server | Desktop app on both servers (Blood server at 7b828fff), with pretend desktops |
| Start, stop and delete | Real server | Desktop app on both servers (Blood server at 7b828fff), with pretend desktops |
| Viewer with mouse and keyboard, from still frames | Real server | Desktop app on both servers (Blood server at 7b828fff), with a pretend desktop and the video library hidden. A click and typing reached it; scrolling was tried with smooth video |
| Smooth video in the viewer | Real server | Desktop app on both servers (Blood server at 7b828fff), through the system's libavcodec, with a made-up H.264 stream from a pretend desktop. Without the library the viewer shows still frames. A personal computer's JPEG stream was not tried |
| Pinch to zoom in the viewer | Not exercised | Seen in the browser app only. The desktop app reads a trackpad pinch on Wayland, and has none on X11. Like the Rust app, it has no zoom button and no clipboard sharing |
| Account choice when signing in through the viewer | Fake only | Neither server sends a list of accounts (Blood server at 9b7046c7, TypeScript at 12fb2102) |
| Skydive: ask, call, dive | Real server | Both servers (Blood server at 9b7046c7, TypeScript at 12fb2102), with no network. Desktop app: Ask Nako on a pretend personal computer (a question, a follow-up, Cancel task and stop), with a stand-in model that did not control the computer; Dive and calls on a pretend hosted desktop, with a stand-in Freefall and a made-up microphone and speaker (start, follow-up, stop, mute, a typed message during a call, hanging up). Those desktop Dive runs had no process check while Freefall was running. Browser app at e2dd510a: a call on the hosted desktop with Chrome's fake microphone (connecting before Nako speaks, mute, unmute, a typed message, hanging up), checked while Freefall ran. Chrome ran without its own sandbox, inside ours, and a stand-in web server served the browser files for Blood. Dictation was off, so speech was not turned into text. Desktop calls need `pacat`. Dive and calls on a pretend personal computer were seen in the desktop app on both servers, with stand-ins for Freefall RTC and its signaling: a click that reached the computer, a follow-up, stop, mute, unmute, a typed message during a call, Nako's voice coming back when Dive asked her something, and hanging up |
| Personal computers: list, open, stop, remove | Real server | Desktop app on both servers (Blood server at 7b828fff), with a script playing a Windows computer: its picture showed in the viewer, a click, typing and scrolling reached it, and Stop sharing and Remove ended its access. No real computer was used, and Ask Nako there was not tried |
| Share this computer | Missing | macOS and Windows only in the Rust app |
| Local dive | Missing | macOS and Windows only in the Rust app |

## Settings: app and account

| Feature | Status | Note |
|---|---|---|
| Your name | Real server | Desktop app on the TypeScript server. Saved, and shown in the greeting |
| Refresh a page | Real server | Desktop app on both servers. Only the Errors page was refreshed; new rows showed |
| Server address, build and version rows | Real server | Both apps on the TypeScript server, and the desktop app on the Blood server at 9b7046c7, where the build row reads 0.1.0-blood. Blood servers before 284e65a7 sent no build, so the row read disconnected there |
| Theme | Real server | Desktop app on the TypeScript server. Dark to light, and saved. Following the system was checked against a stand-in settings portal, not a real desktop |
| Nest spawned chats switch | Real server | Desktop app on both servers |
| Desktop alerts, click to open the chat | Real server | Desktop app on both servers, with a stand-in notification service on a private bus: the switch and an alert for a finished turn whose click opened the chat. On Linux through `gdbus` and `setpriv`, on Windows as toasts and on a Mac through Notification Center. Quill tried it on real Windows and a real Mac. A click on Linux does not raise the window |
| Experimental: start new chats in native mode | Real server | Desktop app on the Blood server, which is the only one with it. A chat made with the switch on was native, and one made before it was not. No model was connected |
| Role and passkey list | Real server | Desktop app on the TypeScript server |
| Remove a passkey | Real server | Desktop app on both servers, with a made-up login. The passkey signed in with has no Remove button |
| Add a passkey | Real server | Desktop app on both servers (Blood server at 284e65a7). Opens the account page in the browser, as the Rust app does. Only the link was checked |
| Sign out | Real server | Desktop app on both servers (Blood server at 284e65a7). The server ends the login too |
| Nakopass master password | Real server | Desktop app on both servers, over https with a made-up authority: setting it, two passwords that don't match, a wrong current password refused, and changing it. Over plain http both servers refuse it, and the page says so like the Rust app |
| Connected accounts: Slack, GitHub, ERP, Google | Real server | Desktop app on both servers (Blood server at 9b7046c7, TypeScript at 12fb2102), as a made-up member, with stand-ins for GitHub, the ERP and Google and no network. Connecting and disconnecting each one, a refused GitHub token, ERP application and Slack code, and the browser sign-ins, with a script playing the browser. The Slack code was issued by a script, not a Slack DM. Blood asks Google for edit access to Drive and Calendar; the TypeScript server at 12fb2102 asks for read-only, before 234a70e8 (#683). No real account was used |
| Users: list, invite, role, link, revoke, prompt | Real server | Desktop app on both servers: list, role, linking and unlinking a made-up Slack ID, and revoke (Blood server at 284e65a7). Asked directly, both servers closed a member's open socket on a role change or revoke; after unlinking the Slack ID no longer resolved to them, and after revoke their login, chats and sending were refused. The invite link, a refused link and an empty prompt were on the TypeScript server. Earlier on the Blood server: inviting a contact, inviting a revoked person again, a filled-in prompt, a taken name, unreadable links and a stopped server. A prompt with several profiles was only checked on the stand-in server |

## Settings: Nako

| Feature | Status | Note |
|---|---|---|
| Context: search Slack, Discord, GitHub and portal logs | Real server | Desktop app on both servers, with made-up Slack, Discord and GitHub rows: text search, the source filter and Load older |
| Context: doc list and folders | Real server | Desktop app on both servers, with three made-up docs. Folding a folder was not tried |
| Context: doc search | Real server | Desktop app on both servers, with made-up docs. Matches show with `<<` and `>>` around them, because both servers send them and the Rust app prints them too |
| Context: doc reader | Real server | Desktop app on both servers. Markdown on both; a sheet and plain text on the Blood server only. Slides were not tried |
| Default model | Real server | Desktop app on the TypeScript server. Picking a preset saved, with a made-up local provider |
| Slack judge | Real server | Desktop app on the TypeScript server. Picking a preset saved |
| List and remove presets | Real server | Desktop app on the TypeScript server. Removing asks first |
| Create and edit presets | Real server | Desktop app on the TypeScript server. Created and renamed. A refused save and the Effort menu were only on the stand-in |
| Models and favorites in a member's model picker | Real server | Desktop app on both servers, with a made-up member and made-up models: adding and removing a favorite, picking for a new chat, and the default model menu. A refused favorite was only on the stand-in |
| Reply voice and speed | Real server | Desktop app on both servers, with a made-up voice: picking it, a speed, and off. Nothing was spoken |
| Dictation switch | Real server | Desktop app on both servers, with a made-up speech program. Switched on and off |
| Dictation model | Real server | Desktop app on both servers, with a made-up speech program: picking a model, a failed download and Retry. Download progress was seen on the TypeScript server |
| Errors list and shell filter | Real server | Desktop app on both servers, browser app on the TypeScript server. Made-up failures; shell exits show only with the switch on |
| Older errors | Real server | Desktop app on both servers (Blood server at 284e65a7), with shell exits off |
| Turn timings and one turn's steps | Real server | Desktop app on both servers |
| Older turns | Real server | Desktop app on both servers |
| Usage limits | Real server | Browser app on the TypeScript server, desktop app on the Blood server, with a made-up Claude login and made-up numbers. Other providers were only tried on the fake. The TypeScript server was at 12fb2102, before 234a70e8 (#683), so its ChatGPT account labels and ids differ from Blood's |
| Use a limit reset | Real server | Desktop app on both servers (Blood server at 7b828fff), with a made-up ChatGPT login and a stand-in for ChatGPT. One press spent one reset, and the page then showed the limit at 0%. Claude resets were not tried |
| Provider list | Real server | Desktop app on the TypeScript server. A signed-in stand-in for Antigravity and a custom provider |
| Add an API key | Real server | Desktop app on both servers (Blood server at 284e65a7). A made-up key was saved, not used |
| Remove a provider or account | Real server | Desktop app: a key on both servers (Blood server at 284e65a7), a custom provider on the TypeScript server. Both servers refuse to remove the owner's signed-in account (Blood server at 7b828fff), and the app shows why. A member removing one was not tried |
| Provider sign-in | Real server | Desktop app on both servers (Blood server at 7b828fff), with stand-ins for the `codex` and `claude` commands: a ChatGPT device code, a Claude code, and a wrong Claude code refused. No real provider was signed in to |
| Custom providers and icons | Real server | Desktop app on the TypeScript server. Added with a local address and removed. The icon was only tried on the stand-in |
| Secret list and search | Real server | Desktop app on the TypeScript server |
| Reveal and copy a secret | Real server | Desktop app on the TypeScript server |
| Add and remove a secret | Real server | Desktop app on the TypeScript server. Delete does not ask first. Replacing a value was seen earlier and not rechecked |
| MCP server list | Real server | Desktop app on the TypeScript server, with a made-up local server |
| Test an MCP server | Real server | Desktop app on the TypeScript server, with a made-up local server. A failed test was not tried there |
| Add, remove, enable an MCP server and pick its tools | Real server | Desktop app on the TypeScript server, with a made-up local server. Switched off, one tool switched off, and removed after a confirmation. Adding by URL or token was not tried |
| MCP catalog and install | Not exercised | The TypeScript server always sends an empty catalog, and the `blood/server` sandbox's was empty. The list was seen on the fake |
| Module list and switches | Real server | Desktop app on both servers (Blood server at 284e65a7). A switch saved off and on |
| Module settings, setup help and account lookup | Real server | Desktop app on both servers: the secret menu, a new secret, setup help with Ask, saving, and a lookup refused because no Slack token was set. Earlier on the Blood server: the preset menu, and a lookup that found an account on a stand-in for Slack |
| Environment list and stop | Real server | Desktop app on both servers, browser app on the TypeScript server, with a made-up environments command |
| Environment links and open chat | Real server | Desktop app on both servers, with a made-up environments command and a stand-in for the browser |

Votes are not listed: the server has a votes route, but no desktop screen at `d75c799d:clients/` uses it.
