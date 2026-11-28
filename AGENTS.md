# Agent guide

- CI runs no tests. Before merging, run the checks for what you changed: `bun run check` in `agent/` or `portal/server/`, `bun run check` in `portal/web/` (typecheck, lint, then `bun run build` and commit the bundle), and `portal/.venv/bin/python -m pytest -q <files>` for the Python portal. `bun run check` at the root runs everything.
- Write no frontend tests: nothing for `portal/web`, the Electron shell in `portal/desktop`, or the Android shell in `portal/android`. Check UI changes by using them.
- Open every PR against `develop` and squash merge it. Releases go `develop` to `main` through a PR merged with a merge commit. Never push to either branch directly.
- Releases come from CI only (`.github/workflows/release.yml`): a merge to `develop` publishes `nightly`, and a `v*` tag on `main` publishes that stable release. Don't build or publish releases by hand.
- Never edit an installed release (`~/.local/share/nako/releases/*`) or point a service at a checkout or a specific release folder. Merge the fix and let the release publish. The owner installs it with the update button by Nako's version in the Portal; don't install or promote a release yourself.
