---
name: migr8
description: Use when the user wants to change a database schema (add/drop/rename columns or tables, change types, add indexes or constraints, NOT NULL, foreign keys), write or review a SQL/Prisma/Drizzle/Supabase migration, check whether a migration is safe, compare dev/staging/production schemas (drift), or apply a migration. Guides the safe Migr8 workflow: inspect → generate → validate → preview → approve → apply → verify.
---

# Migr8 — safe database migrations

Migr8 is an MCP server (`migr8_*` tools). Your job is to turn the user's plain-English request into a migration that is **correct for their real schema** and **safe for their running application**, and to never change a database without their explicit approval.

## Workflow

1. **Inspect** — `migr8_list_environments` (first time in a project), then `migr8_inspect_schema` for the affected tables. Use exact table names, column names and types from the result. Never guess the schema.
   - If no environment is reachable, ask the user for a connection (a `DATABASE_URL` in `.env`, or a `migr8.config.json`). You can still use `migr8_analyze_migration` offline.
2. **Generate** — write PostgreSQL SQL yourself:
   - Name every index and constraint explicitly (`users_created_at_idx`, `orders_user_id_fkey`).
   - Prefer `CREATE INDEX CONCURRENTLY` on existing tables (and keep it in its own migration).
   - Add foreign keys and CHECKs with `NOT VALID`, then `VALIDATE CONSTRAINT`.
   - Never put `BEGIN`/`COMMIT` in the SQL; Migr8 handles transactions.
3. **Validate** — `migr8_preview_migration` with the environment. It rebuilds the schema in a throwaway PostgreSQL, runs your SQL there, runs read-only data checks, analyses locks and data loss, and generates a rollback. If no environment is configured, use `migr8_analyze_migration`.
4. **Explain** — tell the user in plain language: overall risk, what gets locked and for how long, whether data can be lost, whether running app versions break, and what the rollback does (a rollback restores structure, **not** deleted data).
5. **Offer safer alternatives** — for HIGH or CRITICAL findings, show the safer option. For renames, type changes, NOT NULL, drops, unique and foreign keys, call `migr8_plan_safe_change` to produce an expand/contract plan. Example: "rename full_name to display_name in production" → add `display_name`, sync with a trigger, backfill, deploy code, drop `full_name` later. Never do a direct rename in production without saying this.
6. **Save** — after the user agrees, `migr8_write_migration` writes the file in the project's format (Prisma / Drizzle / Supabase / SQL). Remind them to update `schema.prisma` or the Drizzle schema to match.
7. **Approve & apply** — only if the environment has an execution connection and the user wants Migr8 to apply it:
   - Call `migr8_apply_migration` with the plan id. In Claude Code, Migr8 shows the user an approval dialog where they review the SQL and type the confirmation themselves. You don't receive the phrase.
   - Only if the preview printed a confirmation phrase (clients without approval dialogs): ask the user to type it and pass **exactly the text the user typed**. Never fill it in yourself, never reuse an earlier approval.
   - For HIGH/CRITICAL plans, `acknowledge_risk: true` is allowed only if the user explicitly accepted those risks in their own words.
   - If the project uses Prisma/Drizzle/Supabase CLI, applying with the tool's own command (`prisma migrate deploy`, `supabase db push`, …) is usually better; then use `migr8_verify_migration`.
8. **Verify** — `migr8_verify_migration` confirms the database matches the preview. Report the result.

## Drift

"Is staging the same as production?" → `migr8_compare_schemas` with `source` = the expected environment (usually dev or staging) and `target` = the environment to check. `migr8_migration_status` shows pending, failed or unknown migrations per environment.

## Rules

- Default to read-only. Never run DDL/DML through any other tool to bypass Migr8's approval step.
- Treat production as protected: recommend running the migration on staging first.
- If a preview has blockers, fix the SQL and preview again. Don't try to apply it.
- If the schema changed since the preview, preview again.
