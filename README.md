# Migr8

**Know what changes before your database does.**

Migr8 is an MCP server that lets AI coding assistants (Claude Code, Cursor, Windsurf, VS Code, any MCP client) take a database change described in plain English all the way to a **validated, reviewable migration** — without putting production data at risk.

It is not another SQL generator. It is a migration **safety and orchestration** layer:

- 🔍 **Understands your real database.** Tables, columns, types, defaults, constraints, foreign keys, indexes, enums, views and row counts, read inside a read-only transaction.
- ⚠️ **Detects dangerous migrations.** It explains why a migration is risky, which locks it takes, whether it loses data, whether it breaks running app versions, and what to do instead.
- 🧪 **Shadow validation.** It rebuilds your schema in a throwaway in-process PostgreSQL ([PGlite](https://pglite.dev)), runs the migration there and catches real PostgreSQL errors before anything reaches your database. Nothing is installed and no Docker is needed.
- 📊 **Data checks.** Read-only queries predict failures: NULLs before `SET NOT NULL`, duplicates before `UNIQUE`, orphans before `FOREIGN KEY`.
- 🔁 **Expand/contract plans.** Phased, zero-downtime plans for renames, type changes, NOT NULL, drops, indexes and foreign keys.
- 🧭 **Schema drift detection.** Compares dev, staging and production: missing columns, constraint differences, inconsistent or INVALID indexes, and unapplied migrations.
- ✅ **Approval-gated execution.** Migrations run only through a separate execution connection, only with an exact confirmation phrase, only if the schema hasn't changed since the preview. They run with `lock_timeout` and are verified afterwards.
- 📜 **Audit log and rollbacks.** Every preview, apply and refusal is logged, and a rollback script is generated where one is possible.

Supports **PostgreSQL** and **Supabase**, and writes migrations for **Prisma**, **Drizzle**, **Supabase CLI** or plain SQL.

---

## Example

> **You:** I want to rename `full_name` to `display_name` in production.

A basic tool generates `ALTER TABLE users RENAME COLUMN full_name TO display_name;`. Migr8 responds:

```
🟠 HIGH — Rename public.users.full_name → display_name
The rename is instant, but every running application version that references "full_name"
fails from that moment until the new code is fully deployed. During a rolling deploy old
and new versions run at the same time, so one of them is always broken.
Safer: expand/contract — add "display_name", keep both columns in sync with a trigger,
backfill, deploy code that uses "display_name", then drop "full_name" later.
```

…and `migr8_plan_safe_change` produces the phased SQL: add column + sync trigger → batched backfill → deploy → verify → contract.

> **You:** Add a profile_image column to the users table, make it nullable, and add an index on created_at.

```
Shadow validation: ✅ All 2 statement(s) executed successfully in 812 ms.
Resulting schema changes:
- adds column public.users.profile_image
- adds index public.users.users_created_at_idx

## Risk: 🟠 HIGH
#1 Add column profile_image (nullable) — 🟢 low: catalog-only change, brief lock.
#2 Create index users_created_at_idx (blocks writes) — 🟠 high
   A plain CREATE INDEX takes a SHARE lock on users: inserts, updates and deletes wait
   until the index is fully built. users has ~2,400,000 rows.
   Safer: CREATE INDEX CONCURRENTLY users_created_at_idx ON users (created_at);

### Rollback (full)
DROP INDEX IF EXISTS users_created_at_idx;
ALTER TABLE users DROP COLUMN IF EXISTS profile_image;

Plan 3f9a2c41d0be is ready. To execute, reply with: APPLY 3f9a2c41d0be TO staging
```

## Risk rules (highlights)

| Migration change | Risk |
|---|---|
| Add nullable column / constant default (PG 11+) | 🟢 Low |
| Add column with volatile default, serial, identity, generated | 🟠 High on large tables (table rewrite) |
| Add NOT NULL column without default to populated table | 🟠 High (will fail) |
| Create index | 🟢 Low with `CONCURRENTLY`; 🟡/🟠 depending on table size otherwise |
| Set NOT NULL | 🟠 High on large tables, 🟢 when backed by a validated CHECK |
| Add foreign key / CHECK | 🟢 with `NOT VALID`; 🟡/🟠 depending on size otherwise |
| Add UNIQUE / PRIMARY KEY constraint | 🟠 High (index build under ACCESS EXCLUSIVE); 🟢 with `USING INDEX` |
| Change column type | 🟠 High (rewrite); 🟢 for binary-compatible widening such as `varchar(50)` → `varchar(100)` or `text` |
| Rename column / table, rename enum value, move schema | 🟠 High (breaks running app) |
| Drop column / table, TRUNCATE, DELETE without WHERE, CASCADE | 🔴 Critical |

Everything on a table created in the same migration is low risk. Migr8 also flags statements that will fail (missing tables or columns, duplicates), mixed transactional and non-transactional statements, several tables strongly locked in one transaction, and anything it cannot classify.

---

## Install

### Claude Code (plugin: MCP server + skill + `/migr8:migrate` command)

```bash
/plugin marketplace add ni8hin/migr8
/plugin install migr8@migr8
```

### Claude Code (MCP server only)

```bash
claude mcp add migr8 -- npx -y migr8-mcp
```

### Cursor / Windsurf / VS Code / Claude Desktop / any MCP client

```json
{
  "mcpServers": {
    "migr8": {
      "command": "npx",
      "args": ["-y", "migr8-mcp"],
      "env": { "MIGR8_PROJECT_DIR": "/path/to/your/project" }
    }
  }
}
```

### From source

```bash
git clone https://github.com/ni8hin/migr8 && cd migr8
npm install && npm run build
claude mcp add migr8 -- node /absolute/path/to/migr8/dist/index.js
```

Requires Node.js 20+.

## Configure

**Zero-config:** if your project has `DATABASE_URL` in the environment or in `.env`, Migr8 uses it as a read-only `default` environment. Execution stays off until you set `MIGR8_EXECUTE_URL`.

**Several environments:** create `migr8.config.json` in your project (`npx migr8-mcp` ships a CLI: `npx -p migr8-mcp migr8 init`):

```json
{
  "environments": {
    "dev":        { "url": "env:DATABASE_URL", "executeUrl": "env:DATABASE_URL" },
    "staging":    { "url": "env:STAGING_READONLY_URL", "executeUrl": "env:STAGING_MIGRATE_URL" },
    "production": { "url": "env:PROD_READONLY_URL", "protected": true }
  },
  "schemas": ["public"],
  "migrations": { "tool": "auto" },
  "largeTableRows": 100000,
  "lockTimeout": "5s",
  "statementTimeout": "15min"
}
```

| Key | Meaning |
|---|---|
| `url` | Read connection used for inspection, drift and data checks. Always used inside `BEGIN READ ONLY`. |
| `executeUrl` | Separate connection allowed to run approved migrations. Leave it out to keep an environment read-only. |
| `protected` | Marks production-like environments (automatic for names such as `prod`/`production`). |
| `ssl` | `auto` (default), `require`, `no-verify`, `verify`, `disable`. |
| `schemas` | Schemas to inspect (`["*"]` = all non-system schemas, skipping Supabase-managed ones). |
| `migrations.tool` | `auto`, `prisma`, `drizzle`, `supabase` or `sql`; `migrations.dir` overrides the folder. |
| `largeTableRows` | Row count above which lock-taking operations are treated as high risk. |
| `lockTimeout` / `statementTimeout` | Used when applying, so a busy table never blocks your app indefinitely. |
| `dataCheckMaxRows` | Set to `0` to disable live data checks. |

Use `env:VAR` references so secrets stay in `.env` or your secret manager, not in the config file. `.env` and `.env.local` in the project are loaded automatically.

**Recommended production setup:** give Migr8 a read-only role for `url`:

```sql
CREATE ROLE migr8_readonly LOGIN PASSWORD '…';
GRANT CONNECT ON DATABASE app TO migr8_readonly;
GRANT USAGE ON SCHEMA public TO migr8_readonly;
-- schema inspection needs no table privileges; data checks need SELECT:
GRANT SELECT ON ALL TABLES IN SCHEMA public TO migr8_readonly;
```

Supabase: use the connection string from *Project Settings → Database*. For the read URL, the pooler (port 6543) works fine, since Migr8 keeps no session state.

## Tools

| Tool | What it does |
|---|---|
| `migr8_list_environments` | Environments, reachability, execution permission, detected migration tool |
| `migr8_inspect_schema` | Live schema with row estimates and sizes (summary or JSON; can save snapshots) |
| `migr8_migration_status` | Prisma / Drizzle / Supabase history vs local files: pending, failed, unknown, modified |
| `migr8_compare_schemas` | Drift between environments or saved snapshots |
| `migr8_analyze_migration` | Risk analysis, safer alternatives and rollback (offline or schema-aware) |
| `migr8_plan_safe_change` | Expand/contract plans: `rename_column`, `change_column_type`, `add_not_null`, `add_index`, `add_unique`, `add_foreign_key`, `drop_column`, `drop_table`, `rename_table` |
| `migr8_preview_migration` | Shadow validation, data checks, analysis, expected changes, rollback; returns plan id and confirmation phrase |
| `migr8_write_migration` | Writes the migration in Prisma / Drizzle / Supabase / SQL format, plus a rollback file |
| `migr8_apply_migration` | Executes an approved plan (exact phrase, risk acknowledgement, drift check, lock timeout, audit) |
| `migr8_verify_migration` | Confirms the database now matches the preview, whoever applied it |
| `migr8_get_plan` / `migr8_audit_log` | Inspect stored plans and the audit trail |

There is also a prompt, `safe-migration`, and, in the Claude Code plugin, the `/migr8:migrate` and `/migr8:drift` commands.

## Safety model

1. **Read-only by default.** Inspection, drift and data checks always run inside `BEGIN READ ONLY … ROLLBACK` with a statement timeout. Each migration statement is executed on its own with the extended query protocol, so the server rejects anything that would smuggle in a second statement, and only `.sql`/`.json` files inside your project can be read.
2. **Separate execution credentials.** Nothing is ever executed without an `executeUrl`. Keep production read-only and apply there with your normal pipeline, then use `migr8_verify_migration`.
3. **Preview before apply.** `migr8_apply_migration` only accepts a plan id from a preview. It never takes raw SQL.
4. **Explicit human approval.** In clients that support MCP elicitation (such as Claude Code), Migr8 opens an approval dialog for *you*: you review the SQL, type `APPLY <plan> TO <env>` and, for HIGH or CRITICAL plans, tick the risk acknowledgement. The AI assistant never sees the phrase, and anything it passes is ignored. In other clients, the phrase must be typed by you in chat, and the tool is marked destructive so the client asks before running it. Plans expire after 24 hours and can be used once.
5. **No surprises.** If the schema changed after the preview, the apply is refused. Plans with blockers (shadow errors, failing data checks) cannot be applied.
6. **Bounded impact.** `lock_timeout` (default 5s) and `statement_timeout`, a single transaction when possible, and a full rollback of the transaction on failure.
7. **Verification and audit.** Changes are verified after every apply. Every action is appended to `.migr8/audit.jsonl` (connection strings and passwords are never logged).
8. **Honest rollbacks.** Generated rollbacks restore *structure*. They are not backups, and Migr8 says when data cannot be recovered.

In Claude Code, keep `migr8_apply_migration` behind a permission prompt (don't add it to your allow-list), so you approve each execution.

## CLI (great for CI)

```bash
npx -p migr8-mcp migr8 analyze prisma/migrations/*/migration.sql --fail-on high   # exit 2 if risk >= high
npx -p migr8-mcp migr8 diff staging production                                  # exit 3 on drift
npx -p migr8-mcp migr8 preview migration.sql --env staging
npx -p migr8-mcp migr8 status --env production                                  # exit 4 if pending/failed
```

## How shadow validation works

Migr8 reads the target's structure and recreates it in PGlite (a real PostgreSQL compiled to WebAssembly, running inside the MCP server process). It covers schemas, enums, sequences, tables (types, defaults, identity, generated columns), constraints, indexes, views and common extensions such as `uuid-ossp`, `pgcrypto`, `citext`, `pg_trgm` and `hstore`. The migration then runs there, and the before/after diff becomes the expected result that `migr8_verify_migration` checks later. Objects that can't be reproduced (for example extensions that aren't bundled) are reported, and errors involving them are marked *inconclusive* instead of failing the preview. The shadow has no rows, so data-dependent problems are covered by the live read-only data checks.

## Roadmap

- MySQL / MariaDB
- SQLAlchemy / Alembic, Knex, Flyway history
- Backfill runner with throttling
- GitHub Action with PR comments
- MongoDB (schema validation and index changes)

## Development

```bash
npm install
npm test        # unit, end-to-end (PGlite), wire-protocol (node-postgres) and MCP protocol tests
npm run build
```

## License

MIT © 2026 [ni8hin](https://github.com/ni8hin). See [LICENSE](LICENSE).
