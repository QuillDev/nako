# Screens compared with the Rust desktop app

Every screen and state of the desktop app at `d75c799d:clients/`, taken from its code. Phone, web, macOS and Windows layouts are left out, except where a row says so.

Each row is rendered dark and light at 1180x780 and 1x. Rows about a window size say so. The chat, new chat, settings and desktops screens are also rendered at 2x, and at 800 and 1920 points wide.

`Matched` means a pixel diff shows nothing but text smoothing. `Not built` comes from PARITY.md or a search of the Blood code, and is a gap to fill. `Not compared` rows may still turn out to have gaps.

| Status | Rows |
|---|---|
| Matched | 0 |
| Differs | 301 |
| Not compared | 0 |
| Not built | 0 |
| Can't render | 5 |
| Total | 306 |

## Window and sign-in

| # | Screen or state | Status | Note |
|---|---|---|---|
| 1 | Window buttons: minimize, maximize, close | Differs |  |
| 2 | Window button hover, and the red close hover | Differs | Checked by eye only, no Rust pair |
| 3 | Connect | Differs |  |
| 4 | Connect with an error | Differs |  |
| 5 | Connect, Continue while busy | Differs | From the code only: neither app has a busy state here |
| 6 | Sign in | Differs |  |
| 7 | Sign in with an error | Differs | Compared with different error words |
| 8 | Sign in, waiting for the browser | Differs | The spinner is a still ring. Rust draws moving dots |
| 9 | Updating screen | Differs | The words stay still. Rust shimmers them |
| 10 | Resize handle hover, chat list | Differs | Dark only |
| 11 | Resize handle hover, files panel | Differs | Dark only. Only the chat list's handle was looked at after the fix |
| 12 | Narrow window: chat list hidden, Show chats button | Differs | Dark only, 800 points wide |
| 13 | Narrow window: files panel takes the chat list's place | Differs | Dark only, 800 points wide |
| 14 | Wide window, 1920 points | Differs | Chat and new chat, dark only |
| 15 | Drop files to attach | Differs |  |

## Chat list

| # | Screen or state | Status | Note |
|---|---|---|---|
| 16 | Chat list, chat open | Differs |  |
| 17 | Row hover | Differs | Checked by eye only, no Rust pair |
| 18 | Row keyboard focus | Differs | Dark only |
| 19 | Loading placeholders | Differs | They stay still. Rust fades them in and out |
| 20 | No chats yet | Differs |  |
| 21 | Nako is offline | Differs | Dark only |
| 22 | Reconnecting | Differs |  |
| 23 | Requests count badge | Differs |  |
| 24 | Chat dots: working, needs you, failed, waiting, finished | Differs |  |
| 25 | Temporary chat row | Differs |  |
| 26 | Nested chats, three levels | Differs |  |
| 27 | Nested chats off | Differs | Checked by eye only, no Rust pair |
| 28 | Group row: needs you, working, unread, count | Differs |  |
| 29 | Group row selected | Differs |  |
| 30 | Untitled chat | Differs |  |
| 31 | Long list, scrolled, with scroll bar | Differs | Dark only. The ends fade as in Rust. Neither picture showed a scroll bar |
| 32 | Chat menu | Differs |  |
| 33 | Chat menu for a pinned chat | Differs |  |
| 34 | Chat menu in a group: set or clear main | Differs |  |
| 35 | Group menu with colors | Differs |  |
| 36 | Snoozed chats in Find, with actions | Differs |  |
| 37 | Version details | Differs |  |
| 38 | Version details: checking, up to date, failed | Differs | Covers the server only. Checking for a new app is missing |
| 39 | Version details: update queued or running | Differs |  |
| 40 | Update ready button | Differs | Shows for a server update only |
| 41 | Load warning icon: memory, CPU, cache | Differs |  |
| 42 | Load warning details | Differs |  |

## New chat and message box

| # | Screen or state | Status | Note |
|---|---|---|---|
| 43 | New chat | Differs |  |
| 44 | Greeting: morning, afternoon, evening, and no name | Differs | Dark only |
| 45 | New chat, temporary on | Differs | Dark only |
| 46 | Message box focused | Differs | Dark only. Rust adds only the caret |
| 47 | Message box with text, Send on | Differs |  |
| 48 | Message box at full height, scrolled | Differs | The Rust picture sits at the top of the text and Blood's at the end, so only the size was compared |
| 49 | Offline placeholder | Differs |  |
| 50 | Running: steer placeholder and Stop | Differs |  |
| 51 | Attachments: picture, text file, other file | Differs | Long lines in a text tile end in dots; Rust cuts them off |
| 52 | Attachment hover and remove | Differs | Dark only. The keyboard ring shows whole; the tile cuts Rust's off |
| 53 | Slash commands | Differs |  |
| 54 | Skill suggestions | Differs |  |
| 55 | Chat and group mentions | Differs |  |
| 56 | Mentions as pills in the message box | Differs | A name too long for one line is cut short. Rust wraps it |
| 57 | Preset picker | Differs |  |
| 58 | Preset picker filtered, and no match | Differs | Only no match was compared |
| 59 | Preset picker: unavailable preset | Differs | Dark only |
| 60 | Preset picker, no presets | Differs | Dark only |
| 61 | Member's model picker: models, favorites and no match | Differs |  |
| 62 | Member's default model menu | Differs |  |
| 63 | Model button disabled while running | Differs |  |
| 64 | Connect a provider | Differs |  |
| 65 | Dictation starting | Differs |  |
| 66 | Dictation recording | Differs |  |
| 67 | Dictation transcribing | Differs |  |
| 68 | Dictation getting ready | Differs |  |
| 69 | Secret request | Differs |  |
| 70 | Secret request, value shown | Differs |  |
| 71 | Secret request, replacing a value | Differs |  |
| 72 | Read-only chat from Slack or Discord | Differs | Slack only |
| 73 | Slack chat: names, earlier messages folded and open, labelled link | Differs | Dark only |
| 74 | Read-only private Google chat | Differs |  |

## Group threads in the message box

| # | Screen or state | Status | Note |
|---|---|---|---|
| 75 | Collapsed bar | Differs | Seen in the chat pair |
| 76 | Expanded list | Differs |  |
| 77 | Expanded list, no active threads | Differs |  |
| 78 | Archived and background threads shown | Differs |  |
| 79 | Row states: needs you, working, waiting, done, idle, main | Differs |  |
| 80 | More than six threads | Differs |  |
| 81 | Set as main and Archive idle buttons | Differs |  |
| 82 | Archive idle confirmation | Differs |  |
| 83 | Archive idle, read only | Differs |  |
| 84 | Thread open in the box | Differs |  |
| 85 | Thread open: loading | Differs |  |
| 86 | Thread open: failed | Differs |  |
| 87 | Thread open: no messages | Differs |  |

## Chat

| # | Screen or state | Status | Note |
|---|---|---|---|
| 88 | Chat with table and code | Differs |  |
| 89 | Loading placeholders | Differs | They stay still. Rust fades them in and out |
| 90 | Older messages loading | Differs | They stay still. Rust fades them in and out |
| 91 | Error banner | Differs |  |
| 92 | Continued in a fresh thread | Differs | Both apps open the new thread by themselves, so the notice in the Rust code never shows |
| 93 | Tool calls open | Differs |  |
| 94 | Tool call running and failed | Differs | One pulsing dot while a tool runs, instead of Rust's grid. The browser respects reduced motion. |
| 95 | Thinking open | Differs |  |
| 96 | Working shimmer | Differs | The words match. The moving shimmer is missing in Blood |
| 97 | Handoff running | Differs |  |
| 98 | Streaming reply | Differs |  |
| 99 | Queued message, Send now | Differs |  |
| 100 | Message sending | Differs |  |
| 101 | Steered message | Differs |  |
| 102 | Message with sender name | Differs |  |
| 103 | Message label badge | Differs |  |
| 104 | System notice closed and open | Differs |  |
| 105 | Handoff note closed and open | Differs |  |
| 106 | Dive handoff divider | Differs |  |
| 107 | Command output | Differs |  |
| 108 | Day dividers: today, yesterday, older | Differs |  |
| 109 | Headings, lists, quotes, links, rules | Differs | Italics are missing in Blood |
| 110 | Task list | Differs |  |
| 111 | Code without a language, long lines | Differs |  |
| 112 | Wide table | Differs |  |
| 113 | Chat, group, PR and skill pills | Differs | List items with a pill sit 8 points further left in Rust |
| 114 | One picture | Differs |  |
| 115 | Several pictures, folded and open | Differs | The wheel moves one tile at a time. Rust scrolls smoothly |
| 116 | Video, audio and HTML tiles | Differs | Only tried on the stand-in. The Blood server sends no video frames or sound levels yet, so tiles there stay plain |
| 117 | Other file tile, and one that failed | Differs |  |
| 118 | Shared secret card, hidden and shown | Differs |  |
| 119 | Copy button hover and copied | Differs | Hover was compared in dark only. Copied has no Rust pair |
| 120 | Text selection | Differs | One line with inline code |
| 121 | Needs your ok | Differs |  |
| 122 | Question with choices | Differs |  |
| 123 | Question with a typed answer | Differs |  |
| 124 | Find in chat with matches | Differs |  |
| 125 | Find in chat, no matches | Differs |  |
| 126 | Back to main chat chip | Differs |  |
| 127 | Background processes button and list | Differs |  |
| 128 | Process log | Differs |  |
| 129 | Process log, empty | Differs |  |

## Files

| # | Screen or state | Status | Note |
|---|---|---|---|
| 130 | Panel, empty | Differs |  |
| 131 | Panel with desktops, outputs and sources | Differs |  |
| 132 | Panel sections folded | Differs |  |
| 133 | Panel filter with matches, and no matches | Differs |  |
| 134 | Panel, desktop error | Differs |  |
| 135 | Panel, load older | Differs |  |
| 136 | Files button with stacked pictures | Differs |  |
| 137 | Live desktop preview, docked | Differs |  |
| 138 | Live desktop preview, floating | Differs |  |
| 139 | Live desktop preview, minimized | Differs |  |
| 140 | Picture viewer, one picture | Differs |  |
| 141 | Picture viewer, several pictures | Differs |  |
| 142 | Picture viewer, failed | Differs |  |
| 143 | Text preview | Differs |  |
| 144 | Table preview | Differs |  |
| 145 | Table preview, clipped or empty | Differs | Compared in dark only. Arrows move a wide table, because Blood reports no sideways scrolling on Linux |
| 146 | Preview loading | Differs |  |
| 147 | Preview failed | Differs |  |
| 148 | HTML preview | Can't render | The Rust app has it on macOS and Windows only. On Linux both open the file in the browser |
| 149 | Video player | Can't render | The Rust demo hangs on a real video here. Ours was looked at alone |
| 150 | Video player: loading and failed | Differs | Dark only |
| 151 | Video speed menu | Can't render | The Rust demo hangs on a real video here. Ours was looked at alone |
| 152 | Audio player | Differs | Dark only |
| 153 | Audio player: loading and failed | Differs | Dark only |

## Find and dialogs

| # | Screen or state | Status | Note |
|---|---|---|---|
| 154 | Find with results | Differs |  |
| 155 | Find, empty search | Differs |  |
| 156 | Find, no match | Differs |  |
| 157 | Find loading | Differs | The placeholders stay still. Rust fades them in and out |
| 158 | Find with archived and snoozed results | Differs |  |
| 159 | Rename chat | Differs |  |
| 160 | Snooze with presets | Differs |  |
| 161 | Snooze with a typed date and time | Differs |  |
| 162 | Snooze error | Differs |  |
| 163 | Move to group | Differs |  |
| 164 | Move to group, already in one | Differs |  |
| 165 | Rename group | Differs |  |
| 166 | Delete chat | Differs |  |
| 167 | Switch model warning | Differs |  |
| 168 | New desktop | Differs |  |
| 169 | New desktop, bad name | Differs |  |
| 170 | Delete desktop | Differs |  |
| 171 | Edit preset | Differs |  |
| 172 | Presets list dialog | Differs |  |
| 173 | Presets list: empty, and confirming a delete | Differs |  |
| 174 | Provider details, account | Differs |  |
| 175 | Provider details, API key | Differs |  |
| 176 | Provider details, replacing a key | Differs |  |
| 177 | Add provider | Differs |  |
| 178 | Account sign-in: starting and finishing | Differs |  |
| 179 | Account sign-in: paste a code | Differs |  |
| 180 | Account sign-in: device code | Differs |  |
| 181 | Account sign-in: failed | Differs |  |
| 182 | Custom provider, new | Differs |  |
| 183 | Custom provider, editing with an error | Differs |  |
| 184 | Secret details, hidden and shown | Differs |  |
| 185 | Secret details, replacing | Differs |  |
| 186 | New secret | Differs |  |
| 187 | Confirmed message | Differs |  |
| 188 | Update dialog | Differs | Lists a server update only |
| 189 | Module setup help | Differs | Compared in dark only |

## Requests

| # | Screen or state | Status | Note |
|---|---|---|---|
| 190 | Pending requests | Differs |  |
| 191 | No pending requests | Differs |  |
| 192 | Loading placeholders | Differs | They stay still. Rust fades them in and out |
| 193 | Error | Differs |  |
| 194 | Long request, folded and full | Differs |  |
| 195 | Thread open | Differs |  |
| 196 | Thread loading and unavailable | Differs |  |
| 197 | Private reply open | Differs | The box appears at once. Rust slides it open |
| 198 | Expiring request | Differs |  |
| 199 | History open | Differs |  |
| 200 | History row open: accepted, declined, replied, expired | Differs |  |

## Desktops

| # | Screen or state | Status | Note |
|---|---|---|---|
| 201 | Desktops page | Differs |  |
| 202 | Loading placeholders | Differs | They stay still. Rust fades them in and out |
| 203 | No desktops yet | Differs |  |
| 204 | Offline | Differs |  |
| 205 | Turned off, Manage modules | Differs |  |
| 206 | Error | Differs |  |
| 207 | Starting, and busy | Differs |  |
| 208 | Desktop menu | Differs |  |
| 209 | Personal computers section | Differs |  |
| 210 | Personal computer rows: online, offline, in use | Differs |  |
| 211 | Forget computer dialog | Differs |  |
| 212 | Viewer | Differs |  |
| 213 | Viewer: connecting and error | Differs |  |
| 214 | Viewer full screen | Differs |  |
| 215 | Viewer sign-in, choosing an account | Differs | The server in this repo never offers a choice, so only a stand-in has shown it |
| 216 | Skydive: ask | Differs |  |
| 217 | Skydive: working | Differs |  |
| 218 | Skydive: waiting for you | Differs |  |
| 219 | Skydive: call and muted | Differs | Checked with a made-up microphone and speaker |
| 220 | Skydive cursor and drawings | Differs | Label text is a little thinner and the shadow greyer |
| 221 | Skydive labels stacked under each other | Differs | Dark app theme, over a light screen. New lines appear at once; Rust grows the glass and fades them in |
| 222 | Share this computer and its dialog | Can't render | macOS and Windows only |
| 223 | Local dive overlay | Can't render | macOS and Windows only |

## Settings: app

| # | Screen or state | Status | Note |
|---|---|---|---|
| 224 | General | Differs |  |
| 225 | General, server address being edited | Differs |  |
| 226 | General, server address error | Differs | Dark only |
| 227 | General: name saving, saved, failed | Differs | Dark only |
| 228 | General: commit build, and disconnected | Differs | Dark only |
| 229 | Appearance | Differs |  |
| 230 | Notifications | Differs |  |
| 231 | Notifications: test sent and failed | Differs | Dark only, with a stand-in notification service |
| 232 | Account | Differs |  |
| 233 | Account: loading and no passkeys | Differs | No passkeys was compared in dark only, with an extra error line from the stand-in server |
| 234 | Account: Nakopass password, set up and change | Differs |  |
| 235 | Connections | Differs |  |
| 236 | Connections: loading and failed | Differs |  |
| 237 | Connections: Google form | Differs |  |
| 238 | Connections: Slack form | Differs |  |
| 239 | Connections: GitHub form | Differs |  |
| 240 | Connections: ERP form and its menu | Differs |  |
| 241 | Users | Differs |  |
| 242 | Users: loading, no match, error | Differs |  |
| 243 | Invite user | Differs |  |
| 244 | Manage user | Differs |  |
| 245 | Invite link | Differs |  |
| 246 | Link a Slack or Discord contact | Differs |  |
| 247 | Revoke access | Differs |  |
| 248 | User prompt | Differs |  |
| 249 | User prompt, several profiles | Differs |  |
| 250 | Settings menu row hover and focus | Differs | Dark only |
| 251 | Page not available on this server | Differs | Providers, secrets, MCP servers and modules, compared in dark only |

## Settings: Nako

| # | Screen or state | Status | Note |
|---|---|---|---|
| 252 | Models | Differs |  |
| 253 | Models: default model menu | Differs |  |
| 254 | Models: Slack judge menu | Differs |  |
| 255 | Models: voice and speed menus | Differs |  |
| 256 | Models: dictation model menu | Differs |  |
| 257 | Models: dictation downloading and failed | Differs |  |
| 258 | Errors | Differs |  |
| 259 | Errors: loading and empty | Differs |  |
| 260 | Errors: load older | Differs | Dark only. Pressing it was not part of the comparison |
| 261 | Performance | Differs |  |
| 262 | Performance: a turn open | Differs |  |
| 263 | Performance: loading and empty | Differs |  |
| 264 | Usage | Differs |  |
| 265 | Usage: loading placeholders | Differs |  |
| 266 | Usage: empty, over the limit, unreadable, failed | Differs | Dark only |
| 267 | Usage: reset pending, used and refused | Differs | Dark only |
| 268 | Context: logs | Differs |  |
| 269 | Context: tag filters | Differs |  |
| 270 | Context: a log row open | Differs |  |
| 271 | Context: loading, empty and error | Differs |  |
| 272 | Context: doc list with folders | Differs |  |
| 273 | Context: doc search results | Differs |  |
| 274 | Context: no docs, and sync failing | Differs | Dark only |
| 275 | Doc: text and markdown | Differs | Markdown compared. Plain text is not |
| 276 | Doc: sheet with tabs | Differs | Dark only |
| 277 | Doc: slides | Differs | Dark only. The Rust app shows no slide pictures either |
| 278 | Doc: loading and unavailable | Differs | Dark only. The grey bars stay still |
| 279 | Providers | Differs |  |
| 280 | Providers: loading and empty | Differs |  |
| 281 | Secrets | Differs |  |
| 282 | Secrets: loading, empty and no match | Differs |  |
| 283 | MCP servers installed | Differs |  |
| 284 | MCP: failed, disabled and connecting servers | Differs |  |
| 285 | MCP: test result with tools | Differs |  |
| 286 | MCP: test failed | Differs |  |
| 287 | MCP: catalog | Differs |  |
| 288 | MCP: add custom | Differs |  |
| 289 | MCP: loading and empty | Differs |  |
| 290 | Modules | Differs |  |
| 291 | Modules: custom section and an error | Differs |  |
| 292 | Module settings | Differs |  |
| 293 | Module settings: menus and account lookup | Differs | Compared in dark only. The Discord mark was not checked |
| 294 | Module settings: turning on, saving | Differs | Compared in dark only |
| 295 | Modules: loading | Differs |  |
| 296 | Environments | Differs |  |
| 297 | Environments: open row with links | Differs |  |
| 298 | Environments: partial, starting, stopped | Differs | Starting and stopped were compared in dark only |
| 299 | Environments: loading, empty and no match | Differs | No match was compared in dark only |

## Controls

| # | Screen or state | Status | Note |
|---|---|---|---|
| 300 | Text field: hover, focus, read only | Differs | Focus and read only in dark only. Read only was tried on the new secret form |
| 301 | Neutral, main, plain and red buttons: hover, pressed, focus, disabled | Differs | Disabled was compared on a main and a plain button, in dark only |
| 302 | Icon buttons: hover, pressed, focus | Differs | One button in the chat header |
| 303 | Switch: on, off, focus, disabled | Differs | Focus and disabled were compared in dark only |
| 304 | Tooltip | Differs | Neither app shows one. Tried on the refresh button, in dark |
| 305 | Scroll bar: idle, hover, dragging | Differs | Compared in dark only. Rust was not dragged. The message box moves by whole lines |
| 306 | Menu row: hover and keyboard mark | Differs | The chat menu, in dark only |
