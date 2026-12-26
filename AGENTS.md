# Agent guide

- Design and review changes against the [design principles](docs/design.md). Update affected guides in the same change and remove obsolete instructions.
- Follow the [architecture](docs/architecture.md). Before building a new behavior, agree with the owner on the layer it belongs in: proxy, adapter, runner or agent. Name that layer in the PR.
- Before submitting or approving a change, check the [personal data and identity rules](README.md#contributing). Block violations.
- There is no PR CI in this repo. Do not add check or test workflows to GitHub Actions. Keep the `main` branch source guard. Run `blood check` in `blood/` while working. Before merging, run `bash scripts/check.sh` once (check and pure tests), review `blood lint` in `blood/` for new findings and build the affected apps locally. See [development](docs/development.md).
- Write no frontend tests. Check UI changes by using them.
- Open every PR against `develop` and squash merge it. Releases go `develop` to `main` through a PR merged with a merge commit. Never push to either branch directly.
- Blood releases come from `develop` through `blood/release/release.sh`: `blood-nightly` for the server and web app, `blood-android-nightly`, `blood-windows-nightly` and `blood-macos-nightly` when those apps change. Do not publish by hand. The old `nightly` and Rune channels are frozen.
- Never edit an installed release (`~/.local/share/nako/releases/*`) or point a service at a checkout or a specific release folder. Merge the fix and let the release publish. The owner installs it with the update button by Nako's version in the Portal; don't install or promote a release yourself.
