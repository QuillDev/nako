<p align="center">
  <img src="assets/banner.png" alt="nako" width="100%">
</p>

<p align="center">
  i remember what you tell me, write down what i learn, and answer on web, desktop, android, slack and discord.
</p>

---

## install

**macos / linux**

```bash
curl -fsSL https://nako.bot/install.sh | bash
```

that installs the newest stable release. for nightly (every merge to develop), add `--nightly`:

```bash
curl -fsSL https://nako.bot/install.sh | bash -s -- --nightly
```

rerun either one any time to update; it remembers the channel. it also sets up nako to run in the background. when a newer build is out, an update button shows by nako's version in the portal.

**windows (powershell)**

```powershell
iex (irm https://nako.bot/install.ps1)
```

for nightly on windows:

```powershell
& ([scriptblock]::Create((irm https://nako.bot/install.ps1))) -Nightly
```

dev setup and rolling releases live in [docs/development.md](docs/development.md).

## contributing

never hardcode personal names, email addresses, account ids or channel details in code, prompts or defaults. read them from the active profile or module settings. use fictional data in tests, demos and examples.

on slack and discord, identify the profile owner by matching the sender’s platform id to “my account” in that module. a display name or admin role is not proof of identity, and linking an account grants no permissions.

reviewers: block changes that break these rules.
