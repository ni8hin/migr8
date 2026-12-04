# Safety model

Migr8 gives an AI assistant access to your database. This page explains what stops that going wrong, and what Migr8 can't protect you from.

## The short version

- Reading and changing use different connections. Most environments, production especially, should only have the read one.
- Nothing is applied without a preview first, and every preview creates a plan.
- Only you can approve a plan. The approval goes from Migr8 to you directly, and the assistant isn't part of it.
- A plan is only valid for the exact schema it was previewed against, for 24 hours, and for a single use.
- Changes run with a lock timeout, inside a transaction where possible, and are checked afterwards.
- Everything is logged.

## Two connections

Each environment has a `url` for reading and, optionally, an `executeUrl` for changes.

- Everything except applying uses `url`, inside a `READ ONLY` transaction that's always rolled back.
- Applying uses `executeUrl`. If it isn't set, Migr8 refuses, whatever anyone says in the chat.

The `READ ONLY` transaction is a safety net, not a boundary: a function with side effects, called from a query, can still write. For real isolation, give `url` a database role that can only `SELECT`. See [Configuration](configuration.md#recommended-database-roles).

For production, the strongest setup is a read-only `url` and no `executeUrl`. Migr8 can then tell you exactly what a migration will do to production, using production's real size and data, and can't run it.

## Plans

`migr8_preview_migration` is the only way to create a plan. It stores:

- the exact SQL and a hash of it;
- a fingerprint of the target environment's schema at preview time;
- the analysis, shadow result, data checks and rollback;
- when it expires (24 hours later).

Applying checks all of these. It refuses if the plan was already used, has expired, has blockers, if the SQL no longer matches the hash, or if the schema fingerprint is different. The last check matters when two people, or a deploy, change the database between your preview and your apply. You'd be running a migration that was checked against a database that no longer exists.

Plans live in `.migr8/plans/` and are ignored by git.

## Approval

When the MCP client supports elicitation (Claude Code does), Migr8 sends the approval request straight to you. You see the environment, every statement with its risk, and a box where you type `APPLY <plan> TO <environment>`. High and critical plans also need a separate risk acknowledgement. The phrase isn't shown to the assistant, and anything the assistant passes as a confirmation is ignored.

Clients without elicitation fall back to showing the phrase in the preview and asking you to type it in the chat. That's weaker, because it relies on the assistant passing on only what you typed. The tool descriptions tell it to do exactly that, but if your client supports elicitation, it's the better path.

Statements are run one at a time through PostgreSQL's extended query protocol, which accepts exactly one statement per call. SQL can't sneak a second statement past the approval by hiding it inside the first.

## Running the migration

- `lock_timeout` (5 seconds by default): if a statement can't get its lock, it fails instead of waiting. A waiting `ALTER TABLE` blocks every query that arrives after it, so waiting is how a migration takes down an app.
- `statement_timeout` (15 minutes by default).
- One transaction for the whole migration, so a failure part way through undoes everything.
- Exception: statements PostgreSQL refuses to run in a transaction, like `CREATE INDEX CONCURRENTLY`. When those are present, statements run one by one in order. Migr8 warns about this at preview time (`mixed_transactionality`), and the safe practice is to give such statements their own migration.
- After it commits, Migr8 snapshots the schema again and compares it with what the preview expected.

## Analysing SQL that's trying to hide something

The analyser assumes SQL may be written to look harmless. It:

- classifies `WITH` queries by their most dangerous part, so `WITH x AS (DELETE FROM users RETURNING *) SELECT ...` is a critical delete, not a select;
- treats `MERGE ... THEN DELETE` and `THEN UPDATE` as deletes and updates;
- treats a `DELETE` or `UPDATE` it can't fully parse as unbounded, so it fails closed;
- only treats `BEGIN ATOMIC` as a function body inside `CREATE FUNCTION` / `CREATE PROCEDURE`, so it can't be used to hide statements from the splitter;
- rates anything it doesn't recognise as at least medium.

## Files

Tools that take a file path only accept files inside the project directory (after resolving symlinks) with the expected extension. `../../etc/passwd` and `.env` are refused.

## Audit log

`.migr8/audit.jsonl` gets one JSON line per preview, apply, refusal, failure and verification, with time, plan id, environment, risk and outcome. When Migr8 shows a connection string, the password is redacted. Connection strings aren't written to plans or the audit log, only environment names.

## What Migr8 can't do

**A rollback is not a backup.** Migr8 generates rollback SQL wherever an inverse exists. It can recreate a dropped column, but not the values that were in it. It can't undo a `DELETE`. Before anything rated critical, take a backup or make sure point-in-time recovery is on, and know how to restore from it.

**Analysis is not a guarantee.** The rules cover the common ways migrations go wrong in PostgreSQL, and the shadow database catches statements that fail. Neither one can see your application code, your traffic, or long-running transactions on the server at that moment. A migration rated low can still wait on a lock held by someone else's long query. The lock timeout is there so that it fails quickly if it does.

**Data checks have limits.** They run with a 10-second timeout and only for NULLs, duplicates and orphaned rows. A type conversion that fails on one strange value in a billion-row table won't be caught in advance. It will fail when applied, and the transaction will roll back.

**It can't see code.** Migr8 knows renaming a column breaks code that uses the old name. It doesn't know whether your code uses it. The expand/contract plans assume it does.

**The assistant still writes the SQL.** Migr8 checks it, but read the preview, especially for anything high or critical.

## Reporting a security problem

Please don't open a public issue. See [SECURITY.md](../SECURITY.md).
