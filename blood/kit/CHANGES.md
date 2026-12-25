# Changes to Blood's UI kit

A copy of `ui`, `ui.app` and the packages they need, from Blood 0.0.20 (MIT, see `LICENSE`). The macOS, Windows, iOS and Android hosts and Blood's own tests are left out, and each `package.blood` drops them. To take a newer Blood, copy those folders again and redo the changes below.

- `ui/linux/`: the right and middle mouse buttons reach the app on Wayland and X11, not only the left one.
- Files dragged from another app: `Window.file_drag` says where they are and `Window.take_drop` hands over the list they leave, on Wayland and X11 (`ui/window/core.blood`, `ui/host/abi.blood`, `ui/ui_host_abi_gen.h`, `ui/linux/`).
- Windows without the system frame: `WindowKind.Standard` and `SurfaceMode.Standard` take `frame`, `Window.act` minimizes, maximizes, moves and resizes, and `Window.state` says how the window stands (`app/spec.blood`, `ui/window/core.blood`, `ui/host/abi.blood`, `ui/ui_host_abi.h`, `ui/ui_host_abi_gen.h`, `ui/linux/`).
- `ui/linux/`: the pointer entering or leaving the window counts as movement, so hover follows it.
- `Window.raise` brings the window forward, with xdg-activation on Wayland and `_NET_ACTIVE_WINDOW` on X11 (`ui/window/core.blood`, `ui/host/abi.blood`, `ui/ui_host_abi_gen.h`, `ui/linux/`).
- Wasm builds: `ui.live_relayout_fn` gives no resize callback there, since Wasm can't link that function's address as data (`ui/window/shell.blood`, `app/runner.blood`).
- `Window.take_pinch` reads a trackpad pinch, on Wayland only, through `pointer-gestures-unstable-v1` (`ui/window/core.blood`, `ui/host/abi.blood`, `ui/ui_host_abi_gen.h`, `ui/linux/`).
- `Scene.hold_end` keeps a scroll at its end through the next layout, and `Scene.hold_place` keeps what it shows in place when something above changes. That layout also brings back any scroll left past its end. All of it happens before the frame is drawn (`ui/routing/routes.blood`, `ui/routing/ephemera.blood`, `ui/step.blood`).
- Keyboard focus: `Style.focus_look` picks a blue ring, the ring with a fill, a gray button ring or a fill alone, in the Rust app's sizes and colors. The focused control draws it without `focus_for`, a row with an `on_click` can have one, and a text field has none (`ui/slab/slab.blood`, `ui/gpu/encode.blood`, `ui/routing/projection.blood`, `ui/inspect/layout_lint.blood`).
- Tab order: `Style.tab_stop` puts a control last or leaves it out, and a node with only `on_input` is no stop unless it asks to be (`ui/slab/slab.blood`, `ui/routing/routes.blood`, `ui/step.blood`, `ui/window/reserve.blood`). `FocusLook.Edge` gives such a node the blue ring (`ui/routing/projection.blood`).
- `ui/android/` is a window for Android that draws with the renderer in `ui/linux/`. For it, `ui_gpu_set_window` moves the renderer to another window or takes it off the screen, and the renderer can be given its size in pixels (`ui/linux/ui_linux.h`, `ui/linux/wgpu_linux.c`).
- The editor reads document text and revisions through the public accessors from Blood 0.0.23 (`doc/contract.blood`, `ui/editor.blood`, `ui/routing/ephemera.blood`).
