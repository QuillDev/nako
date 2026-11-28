# Agent guide

- CI runs no tests. Before merging, run the checks for what you changed: `bun run check` in `agent/` or `portal/server/`, `bun run check` in `portal/web/` (typecheck, lint, then `bun run build` and commit the bundle), and `portal/.venv/bin/python -m pytest -q <files>` for the Python portal. `bun run check` at the root runs everything.
- Write no frontend tests: nothing for `portal/web`, the Electron shell in `portal/desktop`, or the Android shell in `portal/android`. Check UI changes by using them.
- Releases come from CI only (`.github/workflows/release.yml`): a merge to `develop` publishes `nightly`, and a `v*` tag on `main` publishes that stable release. Don't build or publish releases by hand.
- Never edit an installed release (`~/.local/share/nako/releases/*`) to fix something live. Merge the fix, let the release publish, then install that release.
