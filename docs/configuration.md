# Configuration

Migr8 works without any configuration if `DATABASE_URL` is set. For more than one environment, or to change defaults, add `migr8.config.json` to the root of your project.

## Where Migr8 looks

1. The project directory is `MIGR8_PROJECT_DIR` if set, otherwise the directory the MCP client started Migr8 in (normally your project root).
2. It loads `.env.local` and `.env` from that directory. Variables already set in the real environment win.
3. It reads the config file from `MIGR8_CONFIG` if set, otherwise `migr8.config.json`, otherwise `.migr8/config.json`.

## With no config file

Migr8 creates one environment called `default`:

- read connection: `MIGR8_DATABASE_URL`, else `DATABASE_URL`, else `DIRECT_URL`
- execution connection: `MIGR8_EXECUTE_URL` if set, otherwise none (read-only)

## Full example

```json
{
  "$schema": "https://raw.githubusercontent.com/ni8hin/migr8/main/migr8.schema.json",
  "environments": {
    "dev": {
      "url": "env:DATABASE_URL",
      "executeUrl": "env:DATABASE_URL"
    },
    "staging": {
      "url": "env:STAGING_READONLY_URL",
      "executeUrl": "env:STAGING_MIGRATE_URL",
      "ssl": "require"
    },
    "production": {
      "url": "env:PROD_READONLY_URL",
      "protected": true,
      "schemas": ["public", "billing"]
    }
  },
  "schemas": ["public"],
  "migrations": { "tool": "auto", "dir": "migrations" },
  "largeTableRows": 100000,
  "lockTimeout": "5s",
  "statementTimeout": "15min",
  "stateDir": ".migr8",
  "dataCheckMaxRows": 5000000
}
```

The `$schema` line gives you autocompletion and validation in VS Code and other editors.

## Environments

Each key under `environments` is a name you'll use in conversation ("compare staging with production").

| Field | Default | Description |
|---|---|---|
| `url` | required | Read connection. Used for inspection, previews, data checks and drift. Migr8 opens every read inside a `READ ONLY` transaction, but a read-only database role is the real protection. |
| `executeUrl` | none | Execution connection. Without it the environment is read-only and `apply` refuses. |
| `protected` | `true` if the name is `prod`, `production`, `live` or `main`, otherwise `false` | Marks the environment as protected. It's shown in previews, plan listings and the approval dialog. |
| `ssl` | `auto` | `auto`, `disable`, `require`, `no-verify` or `verify`. See below. |
| `schemas` | top-level `schemas` | PostgreSQL schemas to inspect for this environment. |

### Connection values

A connection value is one of:

- `env:NAME`, which reads the environment variable `NAME`. Use this.
- A literal `postgres://` or `postgresql://` URL. It works, but then the secret is in the file.
- `pglite://memory/<name>` or `pglite://<directory>`, an embedded PostgreSQL. The demo uses these. They're handy for experiments and tests, not for real data.

If a variable is missing, `migr8_list_environments` reports it, and that environment shows as not configured. Nothing else breaks.

### SSL

| Mode | Behaviour |
|---|---|
| `auto` | Uses `sslmode` from the URL if it has one. Otherwise uses TLS without certificate pinning for well-known hosts (Supabase, Neon, Render, AWS RDS, Azure, DigitalOcean, Aiven, Railway, Timescale), and no TLS for other hosts. |
| `disable` | No TLS. |
| `require` / `no-verify` | TLS without verifying the certificate (what `sslmode=require` means in libpq). |
| `verify` | TLS with full certificate verification. |

You can also put `?sslmode=...` in the URL. `require`, `prefer`, `allow` and `no-verify` are handled the way libpq handles them.

## Other settings

| Setting | Default | Description |
|---|---|---|
| `schemas` | `["public"]` | Schemas to inspect, unless an environment overrides it. |
| `migrations.tool` | `auto` | `auto`, `prisma`, `drizzle`, `supabase` or `sql`. `auto` detects from your project files and tells you if it found more than one. |
| `migrations.dir` | depends on tool | Where migration files go. Only needed for plain SQL or a non-standard layout. |
| `largeTableRows` | `100000` | Tables above this row estimate count as large. Locks and rewrites on large tables are rated higher. |
| `lockTimeout` | `5s` | `lock_timeout` used when applying. If a statement can't get its lock in this time it fails instead of queueing behind other queries (and making every query behind it wait too). |
| `statementTimeout` | `15min` | `statement_timeout` used when applying. |
| `stateDir` | `.migr8` | Where plans, the audit log and snapshots are kept. |
| `dataCheckMaxRows` | `5000000` | Set to `0` to turn off data checks during previews. Each check also has a 10-second time limit. |

Durations accept `ms`, `s`, `min` and `h`, for example `"500ms"`, `"5s"`, `"2min"`.

## Environment variables

| Variable | Purpose |
|---|---|
| `DATABASE_URL` | Read connection when there's no config file. |
| `MIGR8_DATABASE_URL` | Takes priority over `DATABASE_URL` for the zero-config environment. |
| `DIRECT_URL` | Fallback read connection (Prisma's convention for a non-pooled URL). |
| `MIGR8_EXECUTE_URL` | Execution connection for the zero-config environment. |
| `MIGR8_PROJECT_DIR` | Project directory, if the client doesn't start Migr8 in your project root. |
| `MIGR8_CONFIG` | Path to the config file, relative to the project directory. |

## Recommended database roles

For each environment, the cleanest setup is two roles:

```sql
-- read role: used by "url"
CREATE ROLE migr8_read LOGIN PASSWORD '...';
GRANT CONNECT ON DATABASE app TO migr8_read;
GRANT USAGE ON SCHEMA public TO migr8_read;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO migr8_read;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO migr8_read;
```

The execution role is whatever role normally runs your migrations. For production, many teams leave `executeUrl` out entirely and apply migrations through their deploy pipeline, using Migr8 only for previews and drift checks.

## Connection poolers

Migr8 doesn't depend on session state, so it works through PgBouncer and Supabase's Supavisor in transaction mode. For applying migrations, a direct connection is still better: `CREATE INDEX CONCURRENTLY` and long statements behave more predictably without a pooler in between. On Supabase, use the direct or session-mode URL for `executeUrl`.
