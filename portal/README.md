# Nako Portal

A private, passkey-protected portal for Nako. Create and continue portal-native chats, inspect external sessions in read-only mode, and manage the gateway from the web, desktop or Android app.

## Architecture

- `server/serve.ts` starts the standalone portal server on Bun (systemd/launchd run it from the installed release through `scripts/portal.sh`). It holds the HTTP/WebSocket routes, authentication, storage and the gateway link the Bun agent in `../agent` dials on loopback.
- `web/` contains the React/TypeScript UI; its production build is served from `web-dist/`.
- `desktop/` is the native Rune client with browser passkey sign-in, native notifications, and signed self-updates built in CI.
- `android/` is a Kotlin WebView shell with a direct alert socket, an optional bubble and APK updates.

The Android shell loads the portal's web app from the configured server. UI deployments do not require rebuilding it.

## Local development

Run `scripts/setup.sh` from the repo root, then see `docs/development.md` for running the portal server and the Bun agent together. Set up a passkey in the portal before signing in from another device. The native apps connect to the server's origin, not to a bundled development server.

For desktop development, install Rust `1.99.1` (see `desktop/README.md`):

```sh
cd desktop
cargo run --release
```

For Android, install JDK 21 and an Android SDK with API 37 and the required build tools, and set `ANDROID_HOME`:

```sh
cd android
./gradlew assembleDebug
```

The debug APK is under `android/app/build/outputs/apk/debug/`. Enter the same portal origin in either shell. Web UI changes can be built with `bun --cwd web install && bun --cwd web run build`.

## Tests

`bun run check` in `server/` typechecks the server and runs its tests, which compare it with recorded answers from the old Python server. Run `cargo test` in `desktop/` for the Rune client. The Android shell has no tests. Check release-script syntax with `bash -n release.sh android/release.sh`. Native window, notification, and WebView behavior should also be exercised on the target OS/device before release.

## Releases

Desktop Rune releases build and publish automatically from CI (`.github/workflows/desktop-rune-canary.yml` on `develop`, and `.github/workflows/desktop-rune-tag.yml` on `desktop-rune-v*` tags).

Android release scripts require GitHub CLI authentication and a clean checkout. The root script fetches `origin/main` and builds in a temporary worktree:

```sh
./release.sh                 # Android, next patch version
./release.sh android 1.2.3   # explicit version
```

Version selection scans all published GitHub releases and uses one more than the maximum published APK version code. Direct `android/release.sh <version>` builds the current clean checkout; publication requires that commit to be on `origin/main`. `DRY_RUN=1` builds and keeps artifacts without publishing, but still needs build tools and signing credentials.

Android releases need the SDK/JDK and `PORTAL_ANDROID_KEYSTORE` (default `~/.config/hermes-portal/android-release.jks`). The password defaults to the adjacent `.password` file; `PORTAL_ANDROID_KEY_PASSWORD` defaults to that password and `PORTAL_ANDROID_KEY_ALIAS` to `hermes`. The APK and `android-release.json` are published under `android-v*` tags.
