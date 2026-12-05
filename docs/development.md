# Nako

One repository, two independent services. `agent/` is the Bun runtime; `portal/` contains the Bun portal server, the web app, and the Electron and Android shells. Nothing in either service needs Python. The two services communicate over the existing authenticated loopback gateway link. One UI deployment serves all three clients.

Generated from [nakokit](https://github.com/QuillDev/nakokit/tree/06a3417) with SQLite. Its example UI and API are replaced by the existing apps, not shipped as a second portal. The agent already uses Elysia, Eden, Zod and Kysely; the web client uses React 19, Vite 8, Tailwind 4 and nakomponents.

## Development

From the repository root on Linux or macOS, install Bun 1.4.2 and Node 26/npm. Run `bun run setup`, then `bun run check`. The root check runs agent checks, runs the portal server checks, and checks the built Portal bundle against the committed assets. Set `NAKO_TEST_POSTGRES_URL` to a disposable test database to include Postgres integration tests. CI runs no tests; whoever changes the code runs the checks that cover it before merging.

## Branches

Every change goes through a pull request. Feature PRs target `develop` and are squash merged, so each PR is one commit there. To release, open a PR from `develop` to `main` and merge it with a merge commit, so `main` carries the same squashed history. A required check refuses a PR into `main` from any other branch. Both branches refuse direct pushes, force pushes and deletion.

## Releases

CI only builds releases ([release.yml](../.github/workflows/release.yml)). Every push to `develop` replaces the rolling `nightly` prerelease. Pushing a `v*` tag on a `main` commit publishes that stable release; a tag that isn't on `main` fails. Each release carries the source archive, `install.sh` (from [scripts/release/install.sh](../scripts/release/install.sh)) and `SHA256SUMS`. Installed releases are never edited in place: a fix goes live by merging it, letting the release publish, and installing that release.

[scripts/install.sh](../scripts/install.sh) installs and updates from a channel (`--stable` by default, or `--nightly`; a rerun keeps the channel saved in `~/.config/nako/gateway.env`). It installs the newest release under `~/.local/share/nako/releases/`, points `~/.local/share/nako/current` at it and hands Nako over to it with `systemctl --user restart nako-bun.service`. If the new release refuses the handover, `current` goes back to the old release. The Portal restarts only when the release changed its files. It keeps the three newest releases; to roll back, point `current` at an older one and restart `nako-bun.service`. It sets up the same background services on every platform: systemd user units on Linux ([scripts/systemd](../scripts/systemd/)), launchd agents on macOS ([scripts/launchd](../scripts/launchd/)), and scheduled tasks on Windows ([scripts/install.ps1](../scripts/install.ps1)). Each runs the agent, the Portal when `~/.nako/nako-portal/server.json` exists, and an update job that reruns the installer. Nothing schedules that job: the Portal checks the channel once a minute while it is open (`install.sh --check`), and when a newer release is out, an update button beside Nako's version starts the job. An installer run removes the 15-minute timer older installers set up. launchd and Windows scheduled tasks track one process, so on macOS and Windows an update restarts the agent on the new release: running turns pause after their current tool calls and continue after the restart.

For a headless sandbox, set `NAKO_BUN_HOME` to a fresh private directory and run `bun run agent serve --port 0 --no-portal --no-cron --no-discord --no-slack --no-mcp`. To run both services, start `bun run portal /path/to/sandbox/server.json` first, then launch the agent with `--portal-dir` pointing at that portal's data directory instead of `--no-portal`. Use separate homes, tokens and ports for development; never point a second writer at the live stores.

## Rolling agent releases

`nako-bun.ts serve` runs the whole agent in one process: the Portal connection, Slack and Discord ingress, the API listener, the cron clock, the model loop, providers, MCP clients and tools. Only the newest process of a handover chain listens.

`bun /path/to/the/new/release/agent/bin/nako-bun.ts handoff`, run under the agent's account with the same `NAKO_BUN_HOME`, starts the new release beside the running one. The new process takes the lock, the API port, the cron clock, Slack, Discord (resuming its session, so Discord replays what arrived in between) and the Portal link, then becomes the service's main process. The old one stops listening and only finishes the turns it was running; a steer, stop or approval for one of them reaches the new process and is relayed to the old one, and the old one's Portal updates go out through the new one's link. It exits once nothing runs there. Any number of old processes may finish at once, and the sidebar version popover lists their threads and running tools. A new release that fails before it serves leaves the old one listening. A cron job still running on an old process isn't started again by the new one. Background processes a chat started live as long as the process that started them. Use backward-compatible database migrations while releases overlap.

For user systemd deployments, install the units in [scripts/systemd](../scripts/systemd/) under `~/.config/systemd/user/` and point `~/.local/share/nako/current` at the release to run. Both units can read site-specific environment settings from `~/.config/nako/gateway.env`. Put custom ingress flags, including the Portal directory and API port, on `nako-bun-supervisor.service`. After changing `current`, `systemctl --user restart nako-bun.service` hands over to it; the agent unit stays up. Stopping `nako-bun-supervisor.service` stops every process of the chain the normal way: running turns pause after their tool calls and continue on the next start.

On Linux with a configured Portal, the first update from 0.3.12 uses the old launcher's `serve` entry to bring up the router. The first worker checks its private API and link before takeover. The router binds the released port, connects to Portal, and waits for Portal to acknowledge the release before it registers as the service's main process. The old agent finishes its active turns. Later updates replace workers, not the router. A cold start runs the router from the selected release. Headless and non-systemd starts retain their existing entry points.


The first update from a release that still runs gateway workers restarts the agent once, since that release can't hand over in place. Its running turns pause and continue after the restart. Later updates hand over in place. The Portal server has its own service lifecycle.

## Migration boundaries

The original release repositories still own their published installers, signing keys and update feeds. Do not run their release scripts from this checkout until those scripts have been adapted to the new layout and rehearsed. No release or production migration is part of the source import.

Before switching installs: prove passkey and session continuity, send/stream/reconnect without duplicates, offline transcript reads and isolation for every profile. Rehearse on copies of both stores, including **all** archived agent sessions, Portal credentials, logins, groups, subscriptions and files. Check native updates on existing installs and rehearse rollback before retiring any old service.

### Rehearsing existing-passkey sign-in

`bun portal/server/main.ts <sandbox-server.json> <free-port>` starts the Bun login service on loopback, against an already initialized **sandbox** Portal database. Behind a sandbox proxy, send only `POST /api/login/options` and `POST /api/login/finish` to this process, keeping the same external origin. Everything else (registration, app handoff, logout, chat and sockets) still goes to the existing Portal server. No deployment changes are automatic. To switch back, route both login endpoints back together; a pending sign-in needs to be retried, but issued cookies remain valid.

### Native text chat (sandbox only)

`bun portal/server/chat-main.ts <sandbox-server.json> <free-port> <new-link-directory>` serves existing-passkey login and authenticated text chat together. Start the sandbox Bun agent with `--portal-dir <new-link-directory>`; the agent link is a separate private listener, not a public proxy target. No Python process participates in this path. Use a disposable initialized Portal DB, and don't repoint a live agent.

This is not a replacement for the full public Portal yet. It supports listing, opening, creating and sending text chats, live reply edits, and reconnecting mid-turn. Files, interactive requests, notifications, full sidebar state, settings, offline reads and native update delivery are not served here. The normal start and release commands still use the existing server.
