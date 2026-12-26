<p align="center">
  <img src="assets/banner.png" alt="nako" width="100%">
</p>

# Nako

Nako is a personal AI agent that lives on your own machine. She uses tools, remembers past conversations and documents, learns reusable skills, runs scheduled jobs, and drives desktop browsers when a task needs a real screen. Talk to her from the desktop app, the web, Android, Slack, or Discord.

## Why Nako

- **Yours, on your machine.** Conversations, documents, credentials, and skills stay under your control instead of scattered across hosted bots.
- **Reachable everywhere.** Use the native Blood desktop app, Android app, or web Portal, or ping her in Slack and Discord.
- **Actually remembers and learns.** Searches past chats, Slack, Discord, GitHub, and cached docs, and saves repeatable workflows as skills.
- **Works in the background.** Runs scheduled tasks, manages multi-step coding work, and hands off browser sessions when you want to step in.
- **Built for teams too.** Share an instance with coworkers using per-person permissions, connected accounts, and explicit approval rules.

## Install

### Windows (x64)

Run this in PowerShell (no admin rights needed):

```powershell
irm https://raw.githubusercontent.com/QuillDev/nako/develop/blood/windows/install.ps1 | iex
```

Installs Nako, adds a Start menu shortcut, and opens it. Future updates happen automatically inside the app.

### macOS, Android, and Linux

- **macOS (Apple Silicon):** Download `Nako-Mac.zip` from the [macOS nightly release](https://github.com/QuillDev/nako/releases/tag/blood-macos-nightly). The app checks for updates on its own.
- **Android:** Grab the APK from the [Android nightly release](https://github.com/QuillDev/nako/releases/tag/blood-android-nightly). Updates automatically.
- **Web & Linux server:** Open the web app hosted by your Nako server, or download the [Linux server release](https://github.com/QuillDev/nako/releases/tag/blood-nightly). For building and running locally, see [Development](docs/development.md).

## Guides

- [Design principles](docs/design.md): what belongs in the agent, Portal, and clients, and how Nako learns.
- [Architecture](docs/architecture.md): how the proxy, adapters, runner, and agent fit together.
- [Team access](docs/team.md): invite people, connect accounts, and set permissions.
- [Slack and GitHub](docs/slack-and-github.md): draft PRs, thread links, and reviews.
- [Desktops](docs/desktops.md): browser tasks, sign-in, and live takeover.
- [Development](docs/development.md): build, test, and run a local sandbox.

## Contributing

Read [design principles](docs/design.md), [architecture](docs/architecture.md), and [AGENTS.md](AGENTS.md) before making or reviewing changes.

Never hardcode personal names, email addresses, account IDs, or channel details in code, prompts, or defaults. Read them from instance or module settings, and use fictional data in tests, demos, and examples.

On Slack and Discord, identify the owner by matching the sender's platform ID to "My account" in that module. A display name or admin role is not proof of identity, and linking an account grants no permissions.

Reviewers: block changes that break these rules.
