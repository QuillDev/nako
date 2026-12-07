# Nako Desktop (Rune Canary)

Native GPU-rendered desktop client for Nako Portal built with [Rune](https://github.com/anomalyco/rune).
Connects directly to an existing Nako Portal server (`https://portal.nako.bot` or any local/self-hosted origin) over its HTTP + WebSocket APIs using the same RFC 8252 browser PKCE sign-in handoff as the Electron shell.

## Run locally

Requires Rust `1.99.1` (matching Rune's toolchain).

```sh
cd portal/desktop-rune
cargo run --release
```

On Linux, Rune opens native Wayland/X11 windows (`libxkbcommon0` / `libwayland-client0` / Vulkan or CPU fallback). On macOS it renders through Metal (`metal-backend`), and on Windows through D3D12.

## Headless verification

Every screen can be rendered headlessly to PNG without a display server:

```sh
cargo run -- --scene chat --snap /tmp/nako-chat.png --size 1280x820
cargo run -- --scene chat-light --snap /tmp/nako-chat-light.png --size 1280x820
cargo run -- --scene streaming --snap /tmp/nako-streaming.png --size 1280x820
cargo run -- --scene connect --snap /tmp/nako-connect.png --size 1280x820
cargo run -- --scene search --snap /tmp/nako-search.png --size 1280x820
```

## Included in this canary

- Server connect + browser passkey handoff (RFC 8252 loopback PKCE)
- Frameless window chrome (native titlebar inset on macOS, thin caption buttons on Windows/Linux)
- Sidebar with Notifications inbox, Pinned chats, colored collapsible Groups, live status dots, quick filter, and Pin / Rename / Archive actions
- Live streaming chat with `rune-kit` Markdown (GFM tables, 80-language syntax highlighting, native Mermaid diagrams), collapsible tool calls & reasoning, inline authenticated image previews + lightbox, approval & clarify prompts, and older-message pagination
- Multi-line composer with file picker, drag-and-drop attachments, slash command menu, model / effort / speed picker, and stop button
- Global chat search (`Ctrl/Cmd+K`), sidebar toggle (`Ctrl/Cmd+B`), new chat (`Ctrl/Cmd+N`)
- System tray and native OS notifications (`rune-notify`)
- Browser handoff for full Settings and external/HTML links
