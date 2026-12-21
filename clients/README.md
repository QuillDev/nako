# Nako clients

The Rust workspace uses [Rune](https://github.com/anomalyco/rune) for desktop, web and Android. `core/` and `crates/` share UI, state and the Portal connection. `desktop/` holds the native entry point and updater, `web/` the browser APIs and public files, and `android/` the app, services and resources.

Clients connect to an existing [Portal server](../portal/README.md) over HTTP and WebSocket. See the [design principles](../docs/design.md) and [client contract workflow](../docs/development.md#client-contracts) before changing the API.

Chat tiles request 512 px previews from Portal. The server caches them in memory and checks file access on every request. Opening an image loads the original, and downloads always use the original file. Animations, unsupported formats and older servers fall back to local scaling.

## Search context

In Settings → Context, type to search messages and cached docs together. Pick a filter below the search bar or type a key such as `channel:` to see choices. Select a tag to edit it. Message filters (`channel:`, `from:`, `to:` and `outcome:`) exclude docs. Choose `source:Docs` with no search text to browse synced folders. Opening a document keeps the search in place when you go back.

## Run locally

Requires Rust `1.99.1` (matching Rune's toolchain).

```sh
cd clients
cargo run --release
```

On Linux, Rune opens native Wayland/X11 windows (`libxkbcommon0` / `libwayland-client0` / Vulkan or CPU fallback). On macOS it renders through Metal (`metal-backend`), and on Windows through D3D12.

## Headless verification

From `clients/`, render sample scenes to PNG without a display server:

```sh
cargo run -- --scene chat --snap /tmp/nako-chat.png --size 1280x820
cargo run -- --scene chat-light --snap /tmp/nako-chat-light.png --size 1280x820
cargo run -- --scene streaming --snap /tmp/nako-streaming.png --size 1280x820
cargo run -- --scene connect --snap /tmp/nako-connect.png --size 1280x820
cargo run -- --scene search --snap /tmp/nako-search.png --size 1280x820
cargo run -- --scene settings-context --snap /tmp/nako-context.png --size 1280x820
```

## Check changes

Run `cargo test --locked` and `cargo check --locked --lib --target wasm32-unknown-unknown` in `clients/`. Exercise the affected UI on the target device against an isolated server. Check native window behavior, browser sign-in handoff, settings and notifications on the platforms you changed. See [releases](../docs/development.md#releases) for publishing.
