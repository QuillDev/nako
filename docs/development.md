# Developing Nako

## Local setup

Use the Blood version pinned in [workspace.blood](../blood/workspace.blood). Setup checks out `nako-native` at `blood/nako-native`, including its pinned `ui`, `platform`, `tls` and `renderer` submodules. Run it again after pulling a change to the pin. From the repository root:

```bash
bash scripts/setup.sh
cd blood
blood check
sandbox=$(mktemp -d)
blood build nako_server.main -o "$sandbox/nako"
bash web/build.sh
cp -r web/dist "$sandbox/web"
```

Use a temporary home, an empty environment and a free loopback port. Never inherit the live router settings, copy real credentials, open a live database or contact live services. For example, on Linux with bubblewrap:

```bash
env -i HOME="$sandbox" PATH="$PATH" NAKO_BUN_HOME="$sandbox" \
  NAKO_BLOOD_DB="$sandbox/nako.db" NAKO_BLOOD_PORT=19001 NAKO_BLOOD_TOKEN=made-up \
  bwrap --dev-bind / / --unshare-net --die-with-parent "$sandbox/nako"
```

Use `blood check` while working. Review `blood lint` for new findings. Run `bash scripts/check.sh` from the root once at the end. Build the affected clients too: `blood build desktop` on Linux or macOS, `android/build.sh`, `windows/build.sh` or `web/build.sh` from `blood/`. Check the UI by using it. See the [workspace notes](../blood/PORTING.md) for platform requirements and offline scenarios.

## Where changes belong

Read the [architecture](architecture.md) first. The [agent](../blood/agent/) calls models and tools, the [gateway](../blood/gateway/) connects services, and the [server](../blood/server/) hosts the Portal API. The [desktop](../blood/desktop/) UI also runs on Android and the web. The WebAssembly target shares its browser host with other `nako-native` apps. Use `nako.native` for native windows and device services rather than picking a platform or renderer in a screen. Android links the UI library’s Blood host directly. Its activity bridge supplies windows, input and font shaping, not a renderer. Keep [server](../blood/server/contracts.blood) and [client](../blood/desktop/core/contracts.blood) JSON compatible with installed apps.

### Portal chat attachments

Owner chats accept files up to 5 GiB each. Keep small files in the message form. For larger files, send consecutive pieces of at most 8 MiB to `POST /api/upload?size=<bytes>&at=<offset>`. Pass the returned ticket as `id` on later pieces and as the contents of a multipart `upload` part with the original filename. The server links a complete file into `attachments` on send. All server instances use the same private `attaching` folder. The next new upload clears abandoned files older than a day. Team uploads and preview limits are separate.

### Pictures in chats

A message names its pictures and never holds them. Pictures from tools, Slack, Discord and team uploads are saved in `chat-images/<thread>` under the home folder, and an owner's Portal upload stays in `attachments`. A worker reads them just before it calls the model. One whose file is gone is sent as "[This image is no longer saved.]". Deleting a chat deletes its `chat-images`. Messages from before this still hold their pictures in base64, and both kinds work.

### Context

[Context search](../blood/gateway/context_search.blood) exposes `search_context` over local chats, cached documents and logged Slack, Discord and GitHub PR events within the reader's scope. For a new source, log eligible records through the shared event log, register the source and check that both text search and SQL return the original source link for an authorized reader.

Use `query` for ranked text matches, `doc_id` for a whole cached document or `sql` for one read-only SQLite query. For example, to trace a decision across sources:

```sql
SELECT at, who, place, text, link
FROM context
WHERE text LIKE '%supplier key%'
ORDER BY at DESC LIMIT 10;
```

`at` is UTC in Unix seconds. With `query` and `sql` together, `hits` contains the ranked matches. Use the service itself for Gmail, Calendar, GitHub code and CI, events predating logging or anything that needs live data.

[Google Drive sync](../blood/server/doc_sync.blood) runs on a worker thread. Keep heavy synchronous document work off the server's main thread.

### Prompts

Keep shipped wording in [prompt defaults](../blood/agent/prompts/defaults.blood). Code picks which prompt to use and fills its placeholders. Identity and permission checks stay in code.

`prompts.<group>.<name>` in the configuration replaces one default. Replacements must keep the default's placeholders. Blank or incomplete wording falls back to the default. System instructions are saved when a chat starts, so changes to them reach new chats only.

## Releases

Open a PR against `develop` and squash merge. Promotion from `develop` to `main` uses a PR with a merge commit. Never push to either branch directly.

The release service runs [release.sh](../blood/release/release.sh) on `develop`. After tests pass, it builds the server, web app and any changed Android, Windows and Mac apps in parallel. If any build fails, nothing is published. Otherwise it publishes the server with the web app as `blood-nightly`, then publishes changed apps as `blood-android-nightly`, `blood-windows-nightly` and `blood-macos-nightly`. Each staged app records its version in `blood/release/dist/`. The server package lists only matching apps so the client knows which uploads to wait for. Don't publish by hand or edit an installed release.

For a stable release, promote `develop` to `main`, then run `release.sh --stable <version> <notes file>`. It builds `main` with every app and publishes `v<version>`. Set the nightly version in the script to the next minor first, so nightlies stay newer than the release. Installers and installed apps still follow the nightlies.

The Mac app is cross compiled on the same Linux host as `blood-macos-nightly`. [build.sh](../blood/macos/build.sh) needs clang, lld, LLVM tools and a macOS SDK. [macos.sh](../blood/release/macos.sh) signs it with `rcodesign` and the `NAKO_MACOS_DEVELOPER_ID_*` keys in Nako's vault, then has Apple notarize it with `NAKO_MACOS_NOTARY_API_KEY`. If Apple refuses or doesn't answer within 20 minutes, the release fails. `Nako-Mac.zip` there is the first install.

The TypeScript agent and Rune clients are retired. Their source and cross-runtime comparisons are in Git at `d75c799d`. An existing installation may still use the old CLI for [commands not yet supported in Blood](../blood/PORTING.md#the-nako-command). The legacy installers use the last published bundles.
