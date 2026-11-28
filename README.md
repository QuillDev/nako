# Nako

One repository, two independent services. `agent/` is the Bun runtime; `portal/` contains the web app, Electron and Android shells, and the transitional Python server. No Python agent is included or required to run the pair. The two services communicate over the existing authenticated loopback gateway link. One UI deployment serves all three clients.

Generated from [nakokit](https://github.com/QuillDev/nakokit/tree/06a3417) with SQLite. Its example UI and API are replaced by the existing apps, not shipped as a second portal. The agent already uses Elysia, Eden, Zod and Kysely; the web client uses React 19, Vite 8, Tailwind 4 and nakomponents. Replacing the Python HTTP and socket handlers is the next stage, not a prerequisite for developing here.

## Development

From the repository root on Linux or macOS, install Bun 1.4.2, Node 26/npm and uv. Run `bun run setup`, then `bun run check`. The root check runs agent checks, checks the built Portal bundle against the committed assets, and runs the Python and Electron tests. Set `NAKO_TEST_POSTGRES_URL` to a disposable test database to include Postgres integration tests (enabled in CI). Android retains its Gradle checks under `portal/android`.

For a headless sandbox, set `NAKO_BUN_HOME` to a fresh private directory and run `bun run agent serve --port 0 --no-portal --no-cron --no-discord --no-slack --no-mcp`. To run both services, start `bun run portal /path/to/sandbox/server.json` first, then launch the agent with `--portal-dir` pointing at that portal's data directory instead of `--no-portal`. Use separate homes, tokens and ports for development; never point a second writer at the live stores.

## Migration boundaries

The original release repositories still own their published installers, signing keys and update feeds. Do not run their release scripts from this checkout until those scripts have been adapted to the new layout and rehearsed. No release or production migration is part of the source import.

Before switching installs: prove passkey and session continuity, send/stream/reconnect without duplicates, offline transcript reads and isolation for every profile. Rehearse on copies of both stores, including **all** archived agent sessions, Portal credentials, logins, groups, subscriptions and files. Check native updates on existing installs and rehearse rollback before retiring any old service.

### Rehearsing existing-passkey sign-in

`bun portal/server/main.ts <sandbox-server.json> <free-port>` starts the Bun login service on loopback, against an already initialized **sandbox** Portal database. Behind a sandbox proxy, send only `POST /api/login/options` and `POST /api/login/finish` to this process, keeping the same external origin. Everything else (registration, app handoff, logout, chat and sockets) still goes to the existing Portal server. No deployment changes are automatic. To switch back, route both login endpoints back together; a pending sign-in needs to be retried, but issued cookies remain valid.

### Native text chat (sandbox only)

`bun portal/server/chat-main.ts <sandbox-server.json> <free-port> <new-link-directory>` serves existing-passkey login and authenticated text chat together. Start the sandbox Bun agent with `--portal-dir <new-link-directory>`; the agent link is a separate private listener, not a public proxy target. No Python process participates in this path. Use a disposable initialized Portal DB, and don't repoint a live agent.

This is not a replacement for the full public Portal yet. It supports listing, opening, creating and sending text chats, live reply edits, and reconnecting mid-turn. Files, interactive requests, notifications, full sidebar state, settings, mesh, offline reads and native update delivery are not served here. The normal start and release commands still use the existing server.
