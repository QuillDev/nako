# nako-bun

The standalone TypeScript/Bun runtime uses Kysely (SQLite or Postgres) and Zod. See [development](../docs/development.md) for running it without Portal.

## Commands

```bash
bun install
bun run check
```

The installed CLI can start the Portal gateway. Run `bun run setup` at the repository root first, then from `agent/`:

```bash
bun bin/nako-bun.ts migrate --from ~/.nako
bun bin/nako-bun.ts serve
```
