# How it works

This page describes what's inside Migr8 for people who want to understand it, check it, or contribute. You don't need any of it to use Migr8.

## The pieces

```
MCP client (Claude Code, Cursor, ...)
        |  stdio, JSON-RPC
        v
  server.ts           12 tools, 1 prompt, approval dialog
        |
  workflow.ts         preview / apply / verify, plans, fingerprints
   |        |       \
analyzer   shadow    migrations/project.ts
   |        |         (Prisma, Drizzle, Supabase, SQL)
 sql/      PGlite
 parser    (in-process PostgreSQL)
        |
  db/connection.ts    pg (real databases) or PGlite (pglite:// URLs)
  db/introspect.ts    catalog queries -> schema snapshot
```

Everything runs locally in one Node.js process that your MCP client starts. Migr8 has no server of its own, sends no telemetry, and talks to nothing except the databases you configure.

## Schema snapshots

`db/introspect.ts` runs catalog queries (`pg_class`, `pg_attribute`, `pg_constraint`, `pg_index`, `pg_type` and friends) inside a read-only transaction and builds a snapshot: schemas, tables with estimated row counts, columns, constraints, indexes (including whether they're valid), enums, views and extensions. Row counts come from `pg_class.reltuples`, so they're estimates and cost nothing to read.

A snapshot is plain JSON. It's what the analyser reasons about, what the shadow database is built from, what drift detection compares, and, hashed, what a plan's fingerprint is.

## Parsing SQL

Migr8 doesn't embed PostgreSQL's parser. It has its own tolerant one in three layers:

1. **Tokenizer** (`sql/tokenizer.ts`): handles strings, quoted identifiers, dollar-quoted bodies, comments and nested comments, so a `;` inside any of those doesn't end a statement.
2. **Splitter** (`sql/splitter.ts`): cuts the script into statements and records each one's line number. Function bodies (`$$ ... $$` and `BEGIN ATOMIC ... END`) stay in one piece.
3. **Parser** (`sql/parse.ts`): turns each statement into a structured description (what kind of statement, which table, which actions) for the DDL and DML that matter for risk. Anything it doesn't understand comes back as "unrecognised" rather than a guess.

Being tolerant means a slightly unusual statement still gets analysed. To make up for that, the parser fails closed wherever it matters for safety (see [Safety model](safety.md#analysing-sql-thats-trying-to-hide-something)).

## Analysis

`analysis/analyzer.ts` walks the statements in order while keeping a running model of the schema. A column added by statement 1 exists when statement 3 refers to it, and a table created in this migration counts as new, so locks on it don't matter. For each statement it records:

- findings, each with a rule code, risk level, explanation, the lock taken and a safer alternative;
- data checks to run against the live database (NULL counts, duplicates, orphans);
- the inverse SQL for the rollback, built from the snapshot so that, for example, a dropped column comes back with its original type and default.

At the end it adds cross-statement findings (several exclusive locks in one transaction, or a mix of transactional and non-transactional statements) and works out the overall risk.

The rules are listed in [Risk rules](risk-rules.md).

## The shadow database

`shadow/shadow.ts` starts [PGlite](https://pglite.dev), PostgreSQL compiled to WebAssembly, inside the Migr8 process. It recreates the target's schema from the snapshot (types, tables, constraints, indexes, views, and the common contrib extensions such as `pgcrypto`, `citext`, `pg_trgm` and `uuid-ossp`), then runs the migration one statement at a time.

If PostgreSQL rejects a statement, the error, statement number and line become a blocker. This catches the large class of mistakes that analysis alone can't: typos, wrong types, impossible casts, defaults that don't match the column, references to things that don't exist.

The shadow database has the schema but none of your data, so it can't catch failures that depend on data. Data checks cover the common ones. Objects that can't be recreated exactly (for example, ones that use extensions PGlite doesn't have, such as PostGIS) are recreated as closely as possible. A failure that involves them is reported as inconclusive, not as a blocker.

No Docker, no temporary database on your server, nothing to clean up.

## Plans and fingerprints

`workflow.ts` ties it together. A preview:

1. snapshots the target;
2. runs the analysis against that snapshot;
3. runs the shadow database;
4. runs the data checks on the read connection;
5. works out the expected changes (which tables, columns, indexes and constraints should appear, disappear or change);
6. saves a plan to `.migr8/plans/<id>.json` with the SQL, its SHA-256, the snapshot fingerprint, the results and an expiry.

Applying a plan re-checks everything that could have changed since: the plan's status and expiry, the SQL hash, and the fingerprint of a fresh snapshot. Then it runs the statements on the execution connection and, afterwards, compares a new snapshot with the expected changes.

## Approval through elicitation

MCP elicitation lets a server ask the user a question through the client, outside the conversation with the model. `migr8_apply_migration` uses it to show you the SQL and ask for the confirmation phrase and the risk acknowledgement. The answer goes from your client to Migr8, not to the model, which is why the assistant can't approve on your behalf.

## Expand/contract plans

`analysis/safe-plans.ts` builds phased plans for the changes that can't be made safely in one step: renaming a column or table, changing a type, adding NOT NULL, adding an index, unique constraint or foreign key, and dropping a column or table. Each phase says what to deploy before it, gives SQL and rollback, and says how to check it worked before moving on. For example, `add_not_null` becomes: add a `CHECK (col IS NOT NULL) NOT VALID`, backfill in batches, validate the check (a light lock), `SET NOT NULL` (instant, because PostgreSQL trusts the validated check), then drop the check.

## Tests

`npm test` runs the suite with Vitest. Most tests run against PGlite, so no database is needed. One test file talks to a real PostgreSQL wire protocol through `pglite-socket`, and the security tests drive the MCP server through an in-memory client, approval dialogs included. CI runs on Linux, macOS and Windows with Node 20, 22 and 24.
