# Nako Portal

A private, passkey-protected portal for Nako. Create and continue portal-native chats, inspect external sessions in read-only mode, and manage the gateway from the web or native Rune apps (desktop and Android).

## Architecture

- `server/gateway/` hosts the standalone agent, integrations and scheduling. `protocol/` defines its link to the HTTP server.
- `server/serve.ts` starts the standalone portal server on Bun (systemd/launchd run it from the installed release through `scripts/portal.sh`). It holds the HTTP/WebSocket routes, authentication, storage and the loopback link to the gateway.
- `../clients/` is the native Rune client (desktop, web WASM, and Android APK; each release ships the newest web build in `web-dist/`) with browser passkey sign-in, native notifications, and signed self-updates.

## Local development

Run `scripts/setup.sh` from the repo root, then see `docs/development.md` for running the portal server and the Bun agent together. Set up a passkey in the portal before signing in from another device. The native app connects to the server's origin, not to a bundled development server.

For native Rune development, install Rust `1.99.1` (see `../clients/README.md`):

```sh
cd ../clients
cargo run --release
```

## Tests

`bun run check` in `server/` typechecks the server and runs its tests. Run `cargo test` in `../clients/` for the Rune client. Native window and notification behavior should also be exercised on the target OS/device before release.

## Releases

Rune client canary releases (Windows, macOS, web WASM, and Android APK) are built and published locally from `develop` via `scripts/release/release-desktop-local.sh` (reusing `scripts/release/publish-desktop-rune.sh`). `.github/workflows/desktop-rune-canary.yml` remains as a manual `workflow_dispatch` backup, and `.github/workflows/desktop-rune-tag.yml` publishes stable `desktop-rune-v*` tags.
