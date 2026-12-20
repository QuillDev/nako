# Nako

Three source directories, two services. `agent/` is the standalone Bun runtime, `portal/` hosts it and serves the client API, and `clients/` holds the Rune clients. Nothing in either service needs Python. The two services communicate over the existing authenticated loopback gateway link.

Generated from [nakokit](https://github.com/QuillDev/nakokit/tree/06a3417) with SQLite. Its example UI and API are replaced by the existing apps, not shipped as a second portal. The gateway uses Elysia and the agent uses Zod and Kysely.

## Layers

The layers are not separate processes. `agent/src/agent` owns conversations, model calls, history, memory, skills and tool execution. The core enforces the caller's tool and context scope. For a trusted local caller, start it without the gateway or Portal:

```ts
import { CoreRuntime } from "./agent/src/agent/runtime.ts";
import { createCoreAgent } from "./agent/src/agent/facade.ts";
import { openDatabase } from "./agent/src/db/database.ts";

const runtime = new CoreRuntime({ rootHome, database: await openDatabase(`${rootHome}/state.db`) });
runtime.facade = createCoreAgent(runtime, { connectMcp: false });
try {
  await runtime.handleInbound({ platform: "local", chatId: "example", text: "hello" });
} finally {
  await runtime.close();
}
```

Use an isolated, configured home for `rootHome`. The standalone default trusts its caller. Do not expose it directly to external messages.

`portal/server/gateway` hosts the core. The installed launcher stays at `agent/bin/nako-bun.ts` so running services can start the next release. The gateway resolves identities and permissions, supplies tools and search sources, and runs integrations, scheduling and delivery without a UI. Integrations write through the core's shared log. `portal/server` handles authenticated client requests and uses `agent/src/state.ts` for shared storage and offline reads. `--no-portal` still means no server link, not a change to the gateway's tool set.

The Rune clients share `clients/core` and keep platform code in `clients/desktop`, `clients/web` and `clients/android`. They handle rendering, input, navigation and device behavior. They use Portal, not the core database.

## Development

From the repository root on Linux or macOS, install Bun 1.4.2. Run `bun run setup`, then `bun run check`. The root check runs the agent and portal server static checks and tests. Set `NAKO_TEST_POSTGRES_URL` to a disposable test database to include Postgres integration tests. All checks and tests in this project are for local verification only; there is no PR CI. Run `cargo test --locked` and `cargo check --locked --lib --target wasm32-unknown-unknown` in `clients/` for Rune changes.

## Client contracts

[Portal contracts](../portal/server/contracts/index.ts) describe the public HTTP routes and live socket, not the internal gateway protocol. Portal owns the Zod schemas. Rune builds from committed bindings and does not need Bun to compile.

1. Add the operation in its domain under `portal/server/contracts/`. Export named schemas for JSON bodies, queries and replies. Use `.optional()` for an omitted key and `.nullable()` for a required key that can be `null`. Mark binary, streaming and redirect responses explicitly. Register any new domain in `index.ts`.
2. Implement the matching route. Check access before reading input. Use `readBody` for JSON and `json` for replies. Portal checks successful JSON before returning it, without stripping extra keys. Startup compares the assembled routes in both directions, including in server tests.
3. Run `bun run contracts` at the root. Commit `clients/core/{contracts,api}.rs` and Android's `WakeContracts.kt` with the schema. Use the generated operation rather than building URLs or JSON in the client. Extend the generator and decoder together for any unsupported shape.
4. Run `bun run check` and `(cd clients && cargo test --locked && cargo check --locked --lib --target wasm32-unknown-unknown)` locally to catch stale bindings, hand-written API paths, and web compilation errors.

Clients ignore extra object keys. Add optional fields first and keep old keys until older clients and servers have rolled over. New enum variants also need a coordinated rollout.

## Branches

Every change goes through a pull request. Feature PRs target `develop` and are squash merged, so each PR is one commit there. To release, open a PR from `develop` to `main` and merge it with a merge commit, so `main` carries the same squashed history. A required check refuses a PR into `main` from any other branch. Both branches refuse direct pushes, force pushes and deletion.

## Releases

CI only builds releases ([release.yml](../.github/workflows/release.yml)). Every push to `develop` replaces the rolling `nightly` prerelease. Pushing a `v*` tag on a `main` commit publishes that stable release; a tag that isn't on `main` fails. Each release carries the source archive (with the newest Rune web build in `portal/web-dist`), `install.sh` (from [scripts/release/install.sh](../scripts/release/install.sh)) and `SHA256SUMS`. Installed releases are never edited in place: a fix goes live by merging it, letting the release publish, and installing that release.

[scripts/install.sh](../scripts/install.sh) installs and updates from a channel (`--stable` by default, or `--nightly`; a rerun keeps the channel saved in `~/.config/nako/gateway.env`). It installs the newest release under `~/.local/share/nako/releases/`, points `~/.local/share/nako/current` at it and hands Nako over to it with `systemctl --user restart nako-bun.service`. If the new release refuses the handover, `current` goes back to the old release. The Portal restarts only when the release changed its files. It keeps the three newest releases; to roll back, point `current` at an older one and restart `nako-bun.service`. It sets up the same background services on every platform: systemd user units on Linux ([scripts/systemd](../scripts/systemd/)), launchd agents on macOS ([scripts/launchd](../scripts/launchd/)), and scheduled tasks on Windows ([scripts/install.ps1](../scripts/install.ps1)). Each runs the agent, the Portal when `~/.nako/nako-portal/server.json` exists, and an update job that reruns the installer. Nothing schedules that job: the Portal checks the channel once a minute while it is open (`install.sh --check`), and when a newer release is out, an update button beside Nako's version starts the job. An installer run removes the 15-minute timer older installers set up. launchd and Windows scheduled tasks track one process, so on macOS and Windows an update restarts the agent on the new release: running turns pause after their current tool calls and continue after the restart.

For a headless sandbox, set `NAKO_BUN_HOME` to a fresh private directory and run `bun run agent serve --port 0 --no-portal --no-cron --no-discord --no-slack --no-mcp`. To run both services, start `bun run portal /path/to/sandbox/server.json` first, then launch the agent with `--portal-dir` pointing at that portal's data directory instead of `--no-portal`. Use separate homes, tokens and ports for development; never point a second writer at the live stores.

## Rolling agent releases

`nako-bun.ts serve` runs the whole agent in one process: the Portal connection, Slack and Discord ingress, the API listener, the cron clock, the model loop, providers, MCP clients and tools. Only the newest process of a handover chain listens.

`bun /path/to/the/new/release/agent/bin/nako-bun.ts handoff`, run under the agent's account with the same `NAKO_BUN_HOME`, starts the new release beside the running one. The new process takes the lock, the API port, the cron clock, Slack, Discord (resuming its session, so Discord replays what arrived in between) and the Portal link, then becomes the service's main process. The old one stops listening and only finishes the turns it was running; a steer, stop or approval for one of them reaches the new process and is relayed to the old one, and the old one's Portal updates go out through the new one's link. It exits once nothing runs there. Any number of old processes may finish at once, and the sidebar version popover lists their threads and running tools. A new release that fails before it serves leaves the old one listening. A cron job still running on an old process isn't started again by the new one. Background processes a chat started live as long as the process that started them. Use backward-compatible database migrations while releases overlap.

For user systemd deployments, install the units in [scripts/systemd](../scripts/systemd/) under `~/.config/systemd/user/` and point `~/.local/share/nako/current` at the release to run. Both units can read site-specific environment settings from `~/.config/nako/gateway.env`. Put custom ingress flags, including the Portal directory and API port, on `nako-bun-supervisor.service`. After changing `current`, `systemctl --user restart nako-bun.service` hands over to it; the agent unit stays up. Stopping `nako-bun-supervisor.service` stops every process of the chain the normal way: running turns pause after their tool calls and continue on the next start.

On Linux with a configured Portal, the first update from 0.3.12 uses the old launcher's `serve` entry to bring up the router. The first worker checks its private API and link before takeover. The router binds the released port, connects to Portal, and waits for Portal to acknowledge the release before it registers as the service's main process. The old agent finishes its active turns. Later updates replace workers, not the router. A cold start runs the router from the selected release. Headless and non-systemd starts retain their existing entry points.


The first update from a release that still runs gateway workers restarts the agent once, since that release can't hand over in place. Its running turns pause and continue after the restart. Later updates hand over in place. The Portal server has its own service lifecycle.

## Portal accounts

One installation uses one home, model configuration, vault and set of integrations. Invite a person from Settings → Users. Their passkey identifies their account. Chats belong to that account. Portal roles alone never grant host tools. In a shared workspace with explicit coworker access, the agent can use the owner’s tools and history. See [teammate access](../README.md#teammate-access) before inviting anyone.

Upgrades keep the root settings active. Existing member accounts retain their access and history. Other former profiles' sessions belong to the owner. Their vault entries are copied into the root vault without overwriting an existing value. A conflicting name gets a suffix. Keep the old directories for recovery and existing attachments. Their separate settings and jobs are not activated.
