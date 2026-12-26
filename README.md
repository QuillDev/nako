<p align="center">
  <img src="assets/banner.png" alt="nako" width="100%">
</p>

Nako is a personal agent that can use tools, search past conversations and documents, and learn how to repeat useful work. Run the agent on its own or reach it through Portal on the web, desktop, Android, Slack and Discord.

## Install

Use the [Windows installer](https://github.com/QuillDev/nako/releases/download/blood-windows-nightly/Nako-Setup.exe), [Android app](https://github.com/QuillDev/nako/releases/tag/blood-android-nightly) or the web app on your Nako server. The apps check for their own updates.

The [Linux server release](https://github.com/QuillDev/nako/releases/tag/blood-nightly) includes the web app. Its updater expects an existing service configuration. For a local sandbox see [development](docs/development.md). The old shell and PowerShell installers download the legacy TypeScript release, not Blood.

## Guides

- [Design principles](docs/design.md): what belongs in the agent, Portal and clients, and how Nako learns.
- [Architecture](docs/architecture.md): the proxy, adapters, runner and agent, and where a new behavior belongs.
- [Team access](docs/team.md): invite people, connect accounts and set permissions.
- [Slack and GitHub](docs/slack-and-github.md): configure draft pull requests, thread links and reviews.
- [Desktops](docs/desktops.md): run browser tasks, sign in and take control.
- [Development](docs/development.md): build, run locally and understand releases.

## Contributing

Read the [design principles](docs/design.md), [architecture](docs/architecture.md) and [contributor instructions](AGENTS.md) before making or reviewing changes.

Never hardcode personal names, email addresses, account IDs or channel details in code, prompts or defaults. Read them from instance or module settings. Use fictional data in tests, demos and examples.

On Slack and Discord, identify the owner by matching the sender’s platform ID to “My account” in that module. A display name or admin role is not proof of identity, and linking an account grants no permissions.

Reviewers: block changes that break these rules.
