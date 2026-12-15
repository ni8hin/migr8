# Migr8

Know what changes before your database does.

Migr8 is an MCP server that helps AI coding assistants (Claude Code, Cursor, Windsurf, Claude Desktop and other MCP clients) make database changes safely. You describe the change in plain English. The assistant reads your real schema, writes the migration, and Migr8 checks it before anything touches your data: what it locks, whether it can lose data, whether it will break the app versions that are still running, and whether it will even succeed.

Generating SQL is the easy part. The hard part is knowing whether running it in production on a Tuesday afternoon is a good idea, and that's the part Migr8 handles.

[npm](https://www.npmjs.com/package/migr8-mcp) · [Documentation](docs/README.md)

[![M8ven Verified](https://m8ven.ai/badge/mcp/ni8hin-migr8-3jfc42?variant=verified&v=eb37b089d5e809c7c0d58389cd249218)](https://m8ven.ai/mcp/ni8hin-migr8-3jfc42?s=readme)

## What it does

- Reads the live schema of each environment (tables, columns, constraints, indexes, enums, views, row counts) inside a read-only transaction.
- Analyses every statement for risk: locks, table rewrites, data loss, changes that break running code, and statements that will fail. Each finding comes with an explanation and a safer alternative.
- Runs the migration first in a throwaway copy of your schema (an in-process PostgreSQL, no Docker), so real PostgreSQL errors show up before your database is involved.
- Runs read-only data checks that predict failures, such as NULLs before `SET NOT NULL`, duplicates before a unique index, and orphaned rows before a foreign key.
- Produces phased expand/contract plans for changes that can't be done safely in one step, like renaming a column that production code still reads.
- Compares dev, staging and production and reports drift: missing columns, different constraints, missing or invalid indexes, unapplied migrations.
- Writes migration files for Prisma, Drizzle, the Supabase CLI or plain SQL, with a rollback script.
- Applies a migration only after you approve it yourself, using a separate execution connection, a lock timeout, and a check afterwards that the result matches the preview. Everything is written to an audit log.

It works with PostgreSQL and Supabase today.

## An example

Ask: *"I want to rename full_name to display_name in production."*

The obvious SQL is `ALTER TABLE users RENAME COLUMN full_name TO display_name;`. It runs instantly, and from that moment every running copy of your app that still says `full_name` starts failing. During a rolling deploy you always have old and new code running at the same time, so one of them is broken.

Migr8 flags this as high risk and proposes an expand/contract plan instead:

1. Add `display_name` and a trigger that keeps both columns in sync.
2. Backfill existing rows in small batches.
3. Deploy code that uses `display_name`.
4. Check that nothing still reads `full_name`.
5. Drop `full_name` in a later migration.

Each step comes with its SQL and its rollback.

## Install

Claude Code plugin (MCP server, skill, and the `/migr8:migrate` and `/migr8:drift` commands):

```
/plugin marketplace add ni8hin/migr8
/plugin install migr8@migr8
```

Claude Code, MCP server only:

```bash
claude mcp add migr8 -- npx -y migr8-mcp
```

Any other MCP client:

```json
{
  "mcpServers": {
    "migr8": { "command": "npx", "args": ["-y", "migr8-mcp"] }
  }
}
```

Node.js 20 or newer is required.

## Try it without a database

```bash
npx -p migr8-mcp migr8 demo
cd migr8-demo
claude
```

This creates a demo project with two embedded PostgreSQL databases: a small `dev` database and a larger, read-only `production` database that has drifted from dev. The demo's README lists prompts to try.

## Connect your own database

If your project has `DATABASE_URL` in the environment or in `.env`, Migr8 uses it as a read-only environment with no setup. Migr8 won't run any migration until you also give it an execution connection (`MIGR8_EXECUTE_URL`).

For several environments, add a `migr8.config.json`:

```json
{
  "environments": {
    "dev":        { "url": "env:DATABASE_URL", "executeUrl": "env:DATABASE_URL" },
    "staging":    { "url": "env:STAGING_READONLY_URL", "executeUrl": "env:STAGING_MIGRATE_URL" },
    "production": { "url": "env:PROD_READONLY_URL", "protected": true }
  }
}
```

Connection strings are referenced as `env:NAME`, so they stay in `.env` or your secret manager and out of the file. The full reference is in [docs/configuration.md](docs/configuration.md).

## How approval works

Migr8 never changes a database on its own. Migrations go through a preview first, which creates a plan. To apply a plan:

- the environment needs a separate execution connection (production can stay read-only);
- you confirm in a dialog that Migr8 shows you directly, by typing `APPLY <plan> TO <environment>`. The assistant doesn't see that phrase and can't answer for you;
- high and critical plans also need you to tick a risk acknowledgement;
- the schema must be exactly what it was at preview time, and the plan must be under 24 hours old and unused.

The migration then runs in a single transaction where possible, with a lock timeout so a busy table can't stall your app, and the result is checked against the preview. Details are in [docs/safety.md](docs/safety.md).

## Documentation

- [Getting started](docs/getting-started.md)
- [Using Migr8 with Claude](docs/using-with-claude.md)
- [Configuration](docs/configuration.md)
- [Tools reference](docs/tools.md)
- [Risk rules](docs/risk-rules.md)
- [Safety model](docs/safety.md)
- [Prisma, Drizzle and Supabase](docs/integrations.md)
- [CLI and CI](docs/cli.md)
- [How it works](docs/how-it-works.md)
- [Troubleshooting and FAQ](docs/troubleshooting.md)
- [Video walkthrough script](docs/video-script.md)

## Roadmap

MySQL and MariaDB, Alembic and Flyway history, a throttled backfill runner, a GitHub Action that comments on pull requests, and MongoDB index and validation changes.

## Contributing

```bash
git clone https://github.com/ni8hin/migr8 && cd migr8
npm install
npm test
npm run build
```

Issues and pull requests are welcome. Please report security problems privately; see [SECURITY.md](SECURITY.md).

## License

MIT © 2026 [ni8hin](https://github.com/ni8hin). See [LICENSE](LICENSE).
