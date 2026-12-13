# Agent guide

- Before submitting or approving a change, check the [personal data and identity rules](README.md#contributing). Block violations.
- CI runs `agent` and `portal/server` checks on pull requests (`.github/workflows/check.yml`). Before merging, run the checks for what you changed: `bun run check` in `agent/` or `portal/server/`, `cargo test` in `clients/`. `bun run check` at the root runs the agent and portal server checks.
- Write no frontend tests. Check UI changes by using them.
- Open every PR against `develop` and squash merge it. Releases go `develop` to `main` through a PR merged with a merge commit. Never push to either branch directly.
- Agent and Portal releases come from CI only (`.github/workflows/release.yml`): a merge to `develop` publishes `nightly`, and a `v*` tag on `main` publishes that stable release. Don't build or publish those by hand. Desktop Rune canary releases (Windows, macOS, web, Android) are built and published locally via `scripts/release/release-desktop-local.sh`; `.github/workflows/desktop-rune-canary.yml` stays as a manual backup and `.github/workflows/desktop-rune-tag.yml` publishes `desktop-rune-v*` tags.
- Never edit an installed release (`~/.local/share/nako/releases/*`) or point a service at a checkout or a specific release folder. Merge the fix and let the release publish. The owner installs it with the update button by Nako's version in the Portal; don't install or promote a release yourself.
