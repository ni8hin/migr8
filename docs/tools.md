# Tools reference

Migr8 exposes 13 MCP tools and one prompt. You normally won't call these yourself, because your assistant picks them. This page is for checking what a tool does, and for anyone building on top of Migr8.

All tools except `migr8_save_snapshot`, `migr8_write_migration` and `migr8_apply_migration` are read-only. Database reads run inside `BEGIN READ ONLY ... ROLLBACK`.

When a tool takes `environment`, you can leave it out if only one environment is configured.

## Looking at the database

### migr8_list_environments

Lists the configured environments and whether each one is reachable, read-only or executable, and protected. It also reports problems such as a missing environment variable.

| Parameter | Type | Description |
|---|---|---|
| `check_connection` | boolean | Try connecting to each read URL. Default `true`. |

### migr8_inspect_schema

Reads the live schema: tables, columns, types, defaults, nullability, constraints, indexes (including invalid ones), enums, views, extensions and estimated row counts.

| Parameter | Type | Description |
|---|---|---|
| `environment` | string | Environment name. |
| `tables` | string[] | Limit to these tables (`name` or `schema.name`). |
| `format` | `summary` \| `json` | Compact text (default) or the full snapshot. |

### migr8_save_snapshot

Reads the live schema of an environment in a read-only transaction and saves the snapshot JSON to `.migr8/snapshots/` so you can compare against it later with `migr8_compare_schemas`.

| Parameter | Type | Description |
|---|---|---|
| `environment` | string | Environment name. |

### migr8_migration_status

Compares migration files in your project with the history table in the database (Prisma, Drizzle, Supabase or plain SQL). It reports applied, pending, failed and unknown migrations, and files whose checksum changed after they were applied.

| Parameter | Type | Description |
|---|---|---|
| `environment` | string | Environment name. |

### migr8_compare_schemas

Schema drift between two environments, or between an environment and a saved snapshot. Reports missing or extra tables and columns, type, nullability and default differences, missing, extra or `NOT VALID` constraints, missing, extra, different or `INVALID` indexes, enum value differences and extension differences.

| Parameter | Type | Description |
|---|---|---|
| `source` | string | The expected state: an environment name or a snapshot `.json` path. |
| `target` | string | The environment (or snapshot) to check against it. |
| `tables` | string[] | Limit to these tables. |

## Checking a migration

### migr8_analyze_migration

Static risk analysis of SQL. With an environment it uses that database's schema and row counts. Without one it still works, but can't judge table size or check that objects exist. It doesn't touch the database beyond reading the schema.

| Parameter | Type | Description |
|---|---|---|
| `sql` | string | Migration SQL. |
| `file` | string | Or a `.sql` file inside the project. |
| `environment` | string | Optional environment to analyse against. |

### migr8_preview_migration

The full check, and the only way to get a plan that can be applied. It snapshots the environment, analyses each statement, runs the migration in a shadow database built from that snapshot, runs read-only data checks, generates a rollback and stores a plan valid for 24 hours.

| Parameter | Type | Description |
|---|---|---|
| `sql` / `file` | string | The migration. |
| `environment` | string | Target environment. |
| `name` | string | Short name, e.g. `add_profile_image_to_users`. |
| `run_data_checks` | boolean | Default `true`. |

### migr8_plan_safe_change

Builds a phased plan for changes that can't be done safely in one statement on a live system. Each phase has its SQL, rollback, what to deploy before it, and how to check it worked.

| Parameter | Description |
|---|---|
| `kind` | `rename_column`, `change_column_type`, `add_not_null`, `add_index`, `add_unique`, `add_foreign_key`, `drop_column`, `drop_table`, `rename_table` |
| `table`, `schema`, `column` | What to change. |
| `new_name` | For renames. |
| `new_type`, `using` | For type changes. `using` is a conversion expression that refers to the old column. |
| `columns`, `index_name` | For indexes and unique constraints. |
| `references_table`, `references_column`, `on_delete` | For foreign keys. |
| `backfill_value` | For `add_not_null`: SQL expression used to fill existing NULLs. |
| `batch_size` | Rows per backfill batch. |
| `environment` | Uses that environment's schema to fill in types and names. |

## Making changes

### migr8_write_migration

Writes a migration file in the format your project uses, plus a rollback file. It never overwrites an existing file. See [Prisma, Drizzle and Supabase](integrations.md) for exactly what gets written.

| Parameter | Type | Description |
|---|---|---|
| `name` | string | Short descriptive name. |
| `sql` / `file` | string | The migration. |
| `rollback_sql` | string | Custom rollback. Generated if left out. |
| `environment` | string | Lets the generated rollback restore exact types and defaults. |

### migr8_apply_migration

Runs a previewed plan against the environment's execution connection. Refuses if:

- the plan doesn't exist, was already used, or has expired;
- the plan has blockers (for example, it failed in the shadow database);
- the environment has no `executeUrl`;
- the schema has changed since the preview;
- the user didn't type the exact confirmation phrase, or didn't accept the risk on a high or critical plan.

If the client supports MCP elicitation, Migr8 asks the user directly and ignores anything the assistant passes. Otherwise:

| Parameter | Type | Description |
|---|---|---|
| `plan_id` | string | From the preview. |
| `confirmation` | string | Clients without elicitation only: the exact phrase the user typed, `APPLY <plan> TO <environment>`. |
| `acknowledge_risk` | boolean | Clients without elicitation only: `true` only if the user explicitly accepted high or critical risk. |

The migration runs in one transaction with `lock_timeout` and `statement_timeout` set, unless it contains statements PostgreSQL won't run in a transaction (such as `CREATE INDEX CONCURRENTLY`). In that case each statement runs on its own, in order. Afterwards it verifies the result and writes to the audit log.

### migr8_verify_migration

Compares the changes a preview expected with what's in the database now. Use it after an apply, or after applying a previewed migration yourself through your normal tool (for example, a production environment with no `executeUrl`, where you deploy with `prisma migrate deploy`).

| Parameter | Type |
|---|---|
| `plan_id` | string |

## History

### migr8_get_plan

Shows a stored plan: its status, environment, risk, SQL, rollback, and expiry.

| Parameter | Type |
|---|---|
| `plan_id` | string |

### migr8_audit_log

Recent audit log entries: previews, applies, refusals, failures and verifications, each with time, plan, environment and outcome.

| Parameter | Type | Description |
|---|---|---|
| `limit` | integer | 1 to 500. |

## Prompt

### safe-migration

For clients that support MCP prompts. It takes `request` (what should change) and an optional `environment`, and walks the assistant through inspect, write, preview, explain, offer safer options, write files, and apply only on the user's confirmation.
