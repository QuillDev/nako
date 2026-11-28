# Nako

One repository, two independent services. `agent/` is the Bun runtime; `portal/` contains the web app, Electron and Android shells, and the transitional Python server. No Python agent is included or required to run the pair. The two services communicate over the existing authenticated loopback gateway link. One UI deployment serves all three clients.

Generated from [nakokit](https://github.com/QuillDev/nakokit/tree/06a3417) with SQLite. Its example UI and API are replaced by the existing apps, not shipped as a second portal. The agent already uses Elysia, Eden, Zod and Kysely; the web client uses React 19, Vite 8, Tailwind 4 and nakomponents. Replacing the Python HTTP and socket handlers is the next stage, not a prerequisite for developing here.

## Development

From the repository root on Linux or macOS, install Bun 1.4.2, Node 26/npm and uv. Run `bun run setup`, then `bun run check`. The root check runs agent checks, checks the built Portal bundle against the committed assets, and runs the Python tests. Set `NAKO_TEST_POSTGRES_URL` to a disposable test database to include Postgres integration tests. CI runs no tests; whoever changes the code runs the checks that cover it before merging.

## Branches

Every change goes through a pull request. Feature PRs target `develop` and are squash merged, so each PR is one commit there. To release, open a PR from `develop` to `main` and merge it with a merge commit, so `main` carries the same squashed history. A required check refuses a PR into `main` from any other branch. Both branches refuse direct pushes, force pushes and deletion.

## Releases

CI only builds releases ([release.yml](../.github/workflows/release.yml)). Every push to `develop` replaces the rolling `nightly` prerelease. Pushing a `v*` tag on a `main` commit publishes that stable release; a tag that isn't on `main` fails. Each release carries the source archive, `install.sh` (from [scripts/release/install.sh](../scripts/release/install.sh)) and `SHA256SUMS`. Installed releases are never edited in place: a fix goes live by merging it, letting the release publish, and installing that release.

[scripts/install.sh](../scripts/install.sh) installs and updates from a channel (`--stable` by default, or `--nightly`; a rerun keeps the channel saved in `~/.config/nako/gateway.env`). It installs the newest release under `~/.local/share/nako/releases/`, points `~/.local/share/nako/current` at it and promotes it with `systemctl --user restart nako-bun.service`. If the new gateway refuses the handoff, `current` goes back to the old release. The Portal restarts only when the release changed its files. It keeps the three newest releases; to roll back, point `current` at an older one and restart `nako-bun.service`. It sets up the same background services on every platform: systemd user units on Linux ([scripts/systemd](../scripts/systemd/)), launchd agents on macOS ([scripts/launchd](../scripts/launchd/)), and scheduled tasks on Windows ([scripts/install.ps1](../scripts/install.ps1)). Each runs the supervisor, the Portal when `~/.nako/nako-portal/server.json` exists, and an update job that reruns the installer. Nothing schedules that job: the Portal checks the channel once a minute while it is open (`install.sh --check`), and when a newer release is out, an update button beside Nako's version starts the job. An installer run removes the 15-minute timer older installers set up. On macOS and Windows an update promotes the new release with `nako-bun.ts handoff`.

For a headless sandbox, set `NAKO_BUN_HOME` to a fresh private directory and run `bun run agent serve --port 0 --no-portal --no-cron --no-discord --no-slack --no-mcp`. To run both services, start `bun run portal /path/to/sandbox/server.json` first, then launch the agent with `--portal-dir` pointing at that portal's data directory instead of `--no-portal`. Use separate homes, tokens and ports for development; never point a second writer at the live stores.

## Rolling agent releases

`nako-bun.ts serve` starts a supervisor and one gateway process. The supervisor owns the Portal connection, Slack and Discord ingress, the API listener, and the cron clock. Each gateway loads its release's model loop, providers, MCP clients, and tools. New turns go to the most recently promoted gateway. Steering, approvals, cancellation, and final delivery stay with each running turn until it finishes.

To deploy, run `bun /path/to/the/new/release/agent/bin/nako-bun.ts handoff` under the supervisor's account with the same `NAKO_BUN_HOME`. The command returns after the candidate opens the shared session store and completes the gateway handshake. Concurrent promotions run in request order. Any number of previous gateways may finish in parallel. The sidebar version popover lists their threads and running tools. A failed candidate leaves the serving gateway in place. Use backward-compatible database migrations while releases overlap.

For user systemd deployments, install the units in [scripts/systemd](../scripts/systemd/) under `~/.config/systemd/user/`. Point `~/.local/share/nako/supervisor` at a handoff-capable release, and point `~/.local/share/nako/current` at the release to promote. Both units can read site-specific environment settings from `~/.config/nako/gateway.env`. Put custom ingress flags, including the Portal directory and API port, on the supervisor unit. After updating the selected release, `systemctl --user restart nako-bun.service` promotes it. To stop the entire agent, stop `nako-bun-supervisor.service`.

The first migration from a single-process install requires one graceful stop of the legacy runtime before binding its ports. Install the matching Portal server and web bundle for blocker details. Later gateway promotions leave Portal and the supervisor online. Changes to the supervisor's transport adapters or the Portal server itself have their own service lifecycle.

## Migration boundaries

The original release repositories still own their published installers, signing keys and update feeds. Do not run their release scripts from this checkout until those scripts have been adapted to the new layout and rehearsed. No release or production migration is part of the source import.

Before switching installs: prove passkey and session continuity, send/stream/reconnect without duplicates, offline transcript reads and isolation for every profile. Rehearse on copies of both stores, including **all** archived agent sessions, Portal credentials, logins, groups, subscriptions and files. Check native updates on existing installs and rehearse rollback before retiring any old service.

### Rehearsing existing-passkey sign-in

`bun portal/server/main.ts <sandbox-server.json> <free-port>` starts the Bun login service on loopback, against an already initialized **sandbox** Portal database. Behind a sandbox proxy, send only `POST /api/login/options` and `POST /api/login/finish` to this process, keeping the same external origin. Everything else (registration, app handoff, logout, chat and sockets) still goes to the existing Portal server. No deployment changes are automatic. To switch back, route both login endpoints back together; a pending sign-in needs to be retried, but issued cookies remain valid.

### Native text chat (sandbox only)

`bun portal/server/chat-main.ts <sandbox-server.json> <free-port> <new-link-directory>` serves existing-passkey login and authenticated text chat together. Start the sandbox Bun agent with `--portal-dir <new-link-directory>`; the agent link is a separate private listener, not a public proxy target. No Python process participates in this path. Use a disposable initialized Portal DB, and don't repoint a live agent.

This is not a replacement for the full public Portal yet. It supports listing, opening, creating and sending text chats, live reply edits, and reconnecting mid-turn. Files, interactive requests, notifications, full sidebar state, settings, mesh, offline reads and native update delivery are not served here. The normal start and release commands still use the existing server.
