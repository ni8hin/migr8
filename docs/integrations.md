# Prisma, Drizzle and Supabase

Migr8 works against the database directly, so the risk analysis, previews and drift checks are the same whatever tool you use. The differences are in two places: where migration files are written, and which history table `migr8_migration_status` reads.

With `"migrations": { "tool": "auto" }` (the default), Migr8 detects the tool from your project:

| Tool | Detected by | Migrations directory |
|---|---|---|
| Prisma | `prisma/schema.prisma`, `schema.prisma` or a `prisma/schema/` folder | `migrations/` next to the schema |
| Drizzle | `drizzle.config.ts` / `.js` / `.mjs` / `.cjs` / `.json` | the config's `out` (default `drizzle/`) |
| Supabase | `supabase/migrations/` or `supabase/config.toml` | `supabase/migrations/` |
| Plain SQL | none of the above | `migrations/` |

If it finds more than one, it uses the first and says so. Set `migrations.tool` to choose. Set `migrations.dir` if your directory is somewhere else.

`migr8_write_migration` never overwrites an existing file. Every file starts with a comment giving the migration name and its risk level.

## Prisma

**Writes** `prisma/migrations/<timestamp>_<name>/migration.sql`, the same layout `prisma migrate dev` uses.

**Reads history from** `_prisma_migrations`: applied, failed (started but not finished) and rolled back migrations, and files whose checksum no longer matches what was applied.

**Rollback** goes to `.migr8/rollbacks/<name>.down.sql`, because Prisma has no down-migration format.

**Things to know:**

- Update `schema.prisma` to match the migration. Otherwise the next `prisma migrate dev` sees drift and offers to reset your dev database.
- You can check the two agree with `npx prisma migrate diff --from-migrations prisma/migrations --to-schema-datamodel prisma/schema.prisma --shadow-database-url <url>`.
- In deployed environments, apply with `npx prisma migrate deploy` as usual. If you apply with Migr8 instead, mark it as applied afterwards with `npx prisma migrate resolve --applied <migration name>` so Prisma's history stays correct.
- Prisma usually wants `DIRECT_URL` for migrations when `DATABASE_URL` goes through a pooler. Migr8 uses `DIRECT_URL` as a fallback read URL too.

## Drizzle

**Writes** `<out>/<NNNN>_<name>.sql` with `--> statement-breakpoint` between statements, adds an entry to `meta/_journal.json`, and copies the latest snapshot in `meta/` with a new id, so drizzle-kit's snapshot chain stays unbroken.

**Reads history from** `drizzle.__drizzle_migrations` (or the table and schema set in your Drizzle config). Pending migrations are those newer than the last applied one. Files whose hash doesn't match the history are flagged as modified.

**Rollback** goes to `.migr8/rollbacks/<name>.down.sql`.

**Things to know:**

- Update your Drizzle schema (`schema.ts`) to match. Otherwise the next `drizzle-kit generate` will try to make the same change again.
- Apply with `npx drizzle-kit migrate` or your app's migrator as usual, or with Migr8.
- If drizzle-kit complains about the snapshot, run `npx drizzle-kit generate --custom` once to resync.

## Supabase

**Writes** `supabase/migrations/<timestamp>_<name>.sql`, the layout the Supabase CLI uses.

**Reads history from** `supabase_migrations.schema_migrations`.

**Rollback** goes to `.migr8/rollbacks/<name>.down.sql`.

**Things to know:**

- Apply locally with `supabase migration up` (or `supabase db reset`), and to your hosted project with `supabase db push`, or with Migr8.
- For connections, use the direct connection string or the session-mode pooler for `executeUrl`. The transaction-mode pooler (port 6543) is fine for reading.
- Supabase-hosted URLs get TLS automatically. See [Configuration](configuration.md#ssl).
- Supabase manages the `auth`, `storage` and other internal schemas itself. Keep `schemas` to the ones you own (usually `public`).

## Plain SQL

**Writes** `migrations/<timestamp>_<name>.sql` and, next to it, `migrations/<timestamp>_<name>.down.sql`.

**Reads history from** nowhere. Migr8 lists your files, but plain SQL setups don't share a common history format. If it finds a table called `schema_migrations`, `migrations`, `knex_migrations` or `flyway_schema_history`, it tells you so, but doesn't interpret it.

## Not supported yet

Alembic, Flyway, Liquibase, Knex, TypeORM, Sequelize and Rails history tables. Migr8's analysis and previews still work with these tools: point it at the SQL file your tool generates, or paste the SQL. Only `migr8_migration_status` and `migr8_write_migration` are tool-specific.
