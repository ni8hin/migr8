# Video walkthrough script

A script for a 6 to 8 minute demo video of Migr8. It uses `migr8 demo`, so you don't need a real database, and every scene is reproducible. Narration is written to be read aloud; adjust it to your own way of speaking.

There's a 60-second cut at the end for shorts and social posts.

## Before you record

- Node.js 20+, Claude Code, and the Migr8 plugin installed (`/plugin marketplace add ni8hin/migr8`, then `/plugin install migr8@migr8`).
- Make sure the published version includes the `demo` command: `npx -p migr8-mcp migr8 --version` should print 0.2.0 or later.
- Create the demo once before recording so the npm download is cached, then delete it and record a fresh run.
- Terminal font at 16pt or larger, a dark theme, and a window around 1600×900 so text stays readable on phones.
- Close anything that shows personal details (email, other projects, notifications).
- Claude's wording changes from run to run. The script describes what to point at, not exact words, so it doesn't matter.

## Scene 1: The problem (0:00 to 0:45)

**On screen:** a code editor with one line of SQL:

```sql
ALTER TABLE users RENAME COLUMN full_name TO display_name;
```

**Narration:**

> This is a one-line migration. Your AI assistant will happily write it for you, and it'll run in a few milliseconds.
>
> And the moment it commits, every server still running the old version of your app starts throwing errors, because they're all still asking for `full_name`. During a deploy that's always some of them.
>
> Writing SQL was never the hard part. The hard part is knowing what it does to a live database: what it locks, what it breaks, and whether it can be undone. That's what Migr8 is for.

## Scene 2: What Migr8 is (0:45 to 1:15)

**On screen:** the GitHub README, scrolled slowly past "What it does".

**Narration:**

> Migr8 is an open-source MCP server, so it plugs into Claude Code, Cursor, Windsurf and other AI tools. You ask for a database change in plain English. The assistant reads your real schema and writes the migration, and Migr8 checks it before it gets anywhere near your data. It checks the locks, data loss, whether running code breaks, and whether the migration will even succeed.
>
> It never applies anything without you approving it yourself.

## Scene 3: Setting up the demo (1:15 to 2:00)

**On screen:** a terminal in an empty folder.

```bash
npx -p migr8-mcp migr8 demo
```

Let it run (around 15 seconds). Point at the two "Creating ... database" lines.

**Narration:**

> To show it properly I need a database with real data, and I don't want to point a demo at anything that matters. So Migr8 has a demo command.
>
> It creates two embedded PostgreSQL databases on disk, no Docker. Dev has 2,000 users. Production has 250,000 users and half a million orders, and it's read-only, so Migr8 can look at it but can't change it. Production has also drifted from dev, the way real ones do. We'll find that later.

```bash
cd migr8-demo
claude
```

## Scene 4: Looking around (2:00 to 2:40)

**Type:**

> Which environments does Migr8 see?

**Point at:** dev is executable, production is read-only and marked protected.

**Type:**

> Show me the users table in production.

**Point at:** the columns, the unique index on email, the row count of about 250,000.

**Narration:**

> Everything the assistant does from here is based on the actual schema, with real column names, real types and real row counts. That's the first thing that's different from asking a chatbot to write SQL.

## Scene 5: A change that looks harmless (2:40 to 3:50)

**Type:**

> Add a nullable profile_image column to users and index created_at. Check it against production.

**Point at, in order:**

1. The SQL Claude wrote.
2. The overall risk: **high**.
3. The column is low risk, since adding a nullable column only touches metadata.
4. The index is the problem: a plain `CREATE INDEX` blocks writes to a 250,000-row table until it's built.
5. The safer alternative: `CREATE INDEX CONCURRENTLY`.
6. "Shadow validation passed". The migration really ran on a copy of the schema.
7. "No execution connection". Production is read-only, so this plan can't be applied there.

**Narration:**

> Two statements that look equally boring. The column is fine. The index would lock writes to the users table on production for as long as it takes to build. On dev it's tiny and it wouldn't matter. Migr8 rates it by the size of the actual table, and gives the fix.
>
> And before telling me any of this, it actually ran the migration in a throwaway PostgreSQL inside the process, so I know the SQL is valid.

**Optional:** ask Claude to redo it with `CONCURRENTLY` and preview again to show the risk drop.

## Scene 6: The rename (3:50 to 5:00)

**Type:**

> I want to rename full_name to display_name in production.

**Point at:**

1. Risk **high**: running code that uses `full_name` fails immediately.
2. The expand/contract plan, step by step: add the new column with a sync trigger, backfill in batches, deploy code that uses the new name, check nothing reads the old one, drop it later.
3. Each step has its own SQL and rollback.

**Narration:**

> Back to the migration from the start. Migr8 flags it, and instead of the one-liner it gives me a plan that never breaks anything. Both columns exist for a while and stay in sync, I switch the code over, and the old column only goes once nothing uses it.
>
> It's more steps, but none of them causes an outage.

## Scene 7: Catching a failure before it happens (5:00 to 5:40)

**Type:**

> Make full_name NOT NULL in dev.

**Point at:** the data check showing 80 rows where `full_name` is NULL, and the note that `SET NOT NULL` will fail.

**Narration:**

> This one would just fail. Before it runs, Migr8 counts the rows that would break it, using a read-only query. Eighty users have no name. So now the conversation is about what to fill them with, not about a failed deploy.

## Scene 8: Drift (5:40 to 6:20)

**Type:**

> Is dev the same as production?

**Point at:** the `legacy_score` column that only exists in production, and the `orders_user_id_idx` index that's missing in production.

**Narration:**

> Remember I said production had drifted. Somebody added a column by hand, and an index is missing, which is the kind of thing that makes a query fast in dev and slow in production with nobody knowing why. Migr8 compares the two schemas and lists every difference.

## Scene 9: Applying, with approval (6:20 to 7:20)

**Type:**

> Add a nullable profile_image column to users in dev, and apply it.

When the approval dialog appears, slow down.

**Point at:**

1. The dialog comes from Migr8, not from Claude.
2. The full SQL and the risk of each statement.
3. The phrase to type: `APPLY <plan id> TO dev`.

Type the phrase and submit.

**Point at:** "APPLIED", then the verification: expected changes found, nothing unexpected.

**Narration:**

> Applying is the only step that changes anything, and it's built so that only I can do it. The confirmation goes to me directly. Claude never sees the phrase, so it can't type it for me.
>
> It runs in a transaction, with a lock timeout so it can't stall the app, and afterwards Migr8 checks the database ended up exactly the way the preview said it would. Every step goes into an audit log.

**Optional:** ask "Show me the Migr8 audit log".

## Scene 10: Wrap-up (7:20 to 7:50)

**On screen:** the README install section.

**Narration:**

> Migr8 works with PostgreSQL and Supabase, and with Prisma, Drizzle and the Supabase CLI. It writes migration files in their formats and reads their history. There's also a CLI, so you can fail a pull request that adds a dangerous migration.
>
> It's free and open source under MIT. To try it, run `npx -p migr8-mcp migr8 demo`, or install the Claude Code plugin from `ni8hin/migr8`. The link is in the description.

## 60-second cut

| Time | On screen | Narration |
|---|---|---|
| 0:00 | The rename one-liner | "This migration takes milliseconds to run, and breaks every running copy of your app." |
| 0:06 | Claude Code, asking for the rename | "Migr8 checks what your AI writes before it touches your database." |
| 0:12 | High risk + expand/contract plan | "It catches the breaking rename and gives you a plan that doesn't break anything." |
| 0:24 | Index preview on production | "It knows a 250,000-row table makes this index lock writes, and gives you the fix." |
| 0:34 | NOT NULL data check, 80 rows | "It finds the rows that would make a migration fail, before it runs." |
| 0:42 | Drift result | "It spots when production has drifted from dev." |
| 0:48 | Approval dialog | "And nothing runs until you approve it yourself." |
| 0:55 | README / install command | "Migr8. Free and open source. Link below." |

## Description text for the video

> Migr8 is an open-source MCP server that makes AI-written database migrations safe. It inspects your real PostgreSQL schema, rates each statement for locks, data loss and breaking changes, test-runs the migration in a shadow database, finds drift between environments, and only applies changes after you approve them.
>
> Try it: `npx -p migr8-mcp migr8 demo`
> GitHub: https://github.com/ni8hin/migr8
> npm: https://www.npmjs.com/package/migr8-mcp
>
> Chapters
> 0:00 The problem
> 0:45 What Migr8 is
> 1:15 Demo setup
> 2:00 Inspecting the schema
> 2:40 Risk analysis
> 3:50 Safe column rename
> 5:00 Predicting a failure
> 5:40 Schema drift
> 6:20 Approval and apply
> 7:20 Getting started
