# Modules (spec, not built yet)

A module connects Nako to one outside source. It reacts to events from that source and from Nako, and it hands work to the core through a small API. Each module can be turned on or off per profile. A module that is off is never loaded.

The first module is `review`, which replaces the scripts that run PR reviews today (`github_webhook.py`, `review_followups.py`, the review brief and the json state files under `~/.nako-bun/state`). After `review`, the Drive comment watcher moves over to prove the pattern fits an existing piece. Slack and Discord move last.

## Layout

```
agent/src/modules/
  index.ts          the registry: every module Nako ships, by name
  api.ts            ModuleContext, the only way a module talks to the core
  review/
    index.ts        the module definition
    ...             the module's own code, stores and tests
```

Modules are built in. Nako doesn't load modules from outside the repo.

A module imports from `modules/api.ts` and its own folder only. The core never imports from inside a module folder; it only reads `modules/index.ts`. A lint rule enforces both directions.

## Turning modules on and off

Per profile, in the profile config stored in the database:

```
modules:
  review:
    enabled: true
    settings: { ... }   checked against the module's settings schema
```

`nako config set modules.review.enabled true --profile <name>` turns it on. A change takes effect without a restart: Nako stops the module's running instance for that profile and starts a new one with the new settings. Settings that fail the schema leave the module off for that profile, and Nako posts the error to the profile's inbox.

## What a module declares

```ts
defineModule({
  name: "review",
  settings: z.object({ ... }),          // validated per profile
  secrets: ["NAKOAGENT_GITHUB_WEBHOOK_SECRET"],  // checked in the vault before start
  start(ctx: ModuleContext): ModuleInstance,
})
```

`start` runs once per profile with the module on. It subscribes to what it needs and returns `{ stop() }`.

## ModuleContext: what the core gives a module

Events in:
- `ctx.on(event, handler)` for core events: `turn_finished`, `session_archived`, `session_moved` (a thread handed off to a new one), `config_changed`.
- `ctx.webhook(path, handler)` registers `POST /modules/<name>/<path>` on the API listener. Verifying a request's signature is the module's job.
- `ctx.every(ms, handler)` for timers. Only the newest process in a handover chain runs them, like cron does today.

Actions out:
- `ctx.sendToThread(session, text, key)` delivers through a durable outbox. `key` makes the send idempotent: Nako delivers each key at most once, follows a thread that was handed off to its live successor, and retries until the thread has the message. This replaces shelling out to `nako-spawn`.
- `ctx.startThread({ title, text, archived })` starts a new thread and returns its id.
- `ctx.notify(text)` posts to the profile's inbox.

State:
- `ctx.store` is a key/value store scoped to `module:<name>:<profile>:`. A module that needs real tables declares migrations, and its table names start with the module's name.
- `ctx.settings()` returns the current, validated settings.
- `ctx.secret(name)` reads one of the secrets the module declared.

Transient failures (5xx, 429, timeouts) are the module's to retry. A module reports a problem with `ctx.notify` only after it has failed for a while, so one flaky call doesn't page anyone.

## The review module

Settings, which hold today's hard-coded values:
- `repos`: which repos get reviewed, plus `skip_authors` and `skip_bases` (default `main`, `master`, `production`)
- `me`: accounts that count as Nako (today `QuillDev`, `nakoagent[bot]`)
- `allowed_bots`: bot accounts whose comments count as author replies
- `ignored_checks`: checks that aren't CI (today `pullfrog`)
- `slack_replies`: whether to watch the author's Slack DM for replies
- `brief`: the first-review prompt
- `max_age_days`, `give_up_after_minutes`

How it works:
- A GitHub webhook (`/modules/review/github`) is the main trigger. Opening a PR, marking it ready for review, or tagging @nakoagent starts one archived review thread. Each PR gets at most one first-review thread.
- Later activity on a watched PR goes to the thread that owns the review: a push, a reply, a review, CI finishing, or the PR merging or closing. Each event is delivered once, keyed by event id.
- A sweep every 15 minutes catches webhooks that never arrived. It sends conditional requests, so PRs that haven't changed cost no rate limit. It also reads the author's Slack DM.
- A watch ends when its PR merges or closes, or when it reaches the age limit.
- Review threads call a tool (`review_watch` / `review_done`) to register or end a watch, instead of running a script.

Migrating: on first start, the module imports the open watches and the "already reported" records from `state/review-followups/state.json` and `state/github-webhook/state.json`, so no event is reported twice. Then the old cron job and `nakoagent-webhook.service` are turned off, and Caddy points `/webhooks/github` at the new route.

## Later: gateways as modules

Slack, Discord and Drive comments already work this way: they react to outside events and hand messages to the core. Moving them means:
- Drive comments: the comment watcher already keeps its state in the database and sends through an outbox. It mostly needs repackaging.
- Slack and Discord: the startup code wires them in directly, the agent's prompt code reads Slack and Discord specifics, and handover depends on Discord resuming its session. They need a module hook for prompt hints and one for handover. The `--no-slack` / `--no-discord` flags become `modules.slack.enabled` / `modules.discord.enabled`.

## Open questions

- Should outside modules be installable later? This spec says no for now.
- Should Portal settings get a form for turning modules on and off? This spec leaves it to config for now.
