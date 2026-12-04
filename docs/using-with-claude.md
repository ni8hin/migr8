# Using Migr8 with Claude

Migr8 has no web dashboard. The conversation with your assistant is the interface: you ask in plain English, Claude calls Migr8's tools, and the results come back as text in the chat. There's also a [CLI](cli.md) for scripts and CI.

## What to ask

You don't need to name tools. Describe what you want and say which environment you mean if you have more than one.

Looking around:

- "Which environments does Migr8 see?"
- "Show me the orders table in production, with its indexes."
- "Which migrations haven't been applied to staging yet?"

Checking a change before you make it:

- "I want to add a NOT NULL `country` column to users in production. What will happen?"
- "Is this migration safe to run on staging?" (paste SQL, or point at a file)
- "Review `prisma/migrations/20261204_add_status/migration.sql` against production."

Making a change:

- "Add a nullable profile_image column to users and index created_at."
- "Rename full_name to display_name without breaking the running app."
- "Change orders.total_cents from integer to bigint."
- "Add a foreign key from orders.user_id to users.id."

Comparing environments:

- "Is staging the same as production?"
- "Why is the users query slow in production but not in dev?" (Migr8 can show you an index that exists in one and not the other.)

In Claude Code with the plugin installed you can also use the slash commands:

```
/migr8:migrate add a nullable profile_image column to users and index created_at
/migr8:drift staging production
```

## What happens when you ask for a change

Claude follows the same steps each time. The plugin's skill tells it to, and so does the `safe-migration` prompt for other clients.

1. **Inspect.** Claude reads the real schema of the tables involved, including row counts. This is why its SQL uses your actual column names and types.
2. **Write.** Claude writes the PostgreSQL migration.
3. **Preview.** Migr8 analyses each statement, runs the whole migration in a shadow copy of your schema, runs read-only checks against your data where needed, and generates a rollback. The preview creates a plan with an id.
4. **Explain.** Claude tells you the risk level, what each statement locks, whether anything can lose data, whether running app code will break, and how to roll back.
5. **Offer something safer** if the risk is high or critical, usually a phased expand/contract plan.
6. **Write files**, if you want the migration in your repo, in the format your migration tool expects.
7. **Apply**, only if you ask and only after you approve it yourself.
8. **Verify.** Migr8 compares the database after the change with what the preview predicted.

## Reading a preview

A preview has a few parts.

**Overall risk** is the worst risk of any statement:

| Level | Meaning |
|---|---|
| Low | Safe to run while the app is live. |
| Medium | Usually fine, but has a cost worth knowing about, like a short lock or a check that has to scan the table. |
| High | Likely to hurt: a long lock on a big table, a change that breaks code that's still running, or a statement that will probably fail. |
| Critical | Destroys data or can't be undone, such as dropping a table or column, or deleting every row. |

Risk depends on size. Creating an index without `CONCURRENTLY` on a table created in the same migration is low risk, on a 2,000-row table it's medium, and on a table with 250,000 rows it blocks writes for long enough to matter, so it's high. The threshold is `largeTableRows` in the [config](configuration.md), 100,000 by default.

**Statement notes** explain each finding and give a safer alternative where there is one. The full list is in [Risk rules](risk-rules.md).

**Shadow validation** says whether the migration actually ran against a copy of your schema. If PostgreSQL rejects a statement there (a typo, a missing column, a type that doesn't cast), it shows up as a blocker, and the plan can't be applied.

**Data checks** are read-only queries that predict failures, for example "37 rows have NULL in full_name" before `SET NOT NULL`, or "4 duplicate emails" before a unique index.

**Rollback** is the SQL that undoes the change, where an undo exists. Read the note on it: a rollback can put a dropped column back, but not the data that was in it.

## Approving a migration

When you ask Claude to apply a plan, Migr8 asks you directly, not Claude. Your client shows a dialog that contains:

- the environment, marked PROTECTED if it is one;
- the full SQL that will run, with a risk line for each statement;
- a box where you type `APPLY <plan id> TO <environment>`;
- for high and critical plans, a checkbox to say you accept the risk.

The phrase is in the dialog, not in the chat, so Claude never sees it and can't fill it in for you. If you decline, close the dialog or type anything else, nothing runs.

Some MCP clients can't show dialogs yet (the MCP feature is called elicitation). In those, the preview shows the phrase in the chat instead, and you type it back as your reply. Claude is told to pass it on only when it comes from you. Clients with dialog support are the safer option, and Claude Code has it.

The plan also has to still be valid. It must be under 24 hours old and not already used, and the database schema must be exactly what it was at preview time. If someone else changed the schema in between, Migr8 refuses and asks for a new preview.

## After it runs

You get the result of each statement and a verification: which changes were expected, which were found, and anything unexpected. If a statement fails partway, the transaction is rolled back and you're told which statement failed and why, in plain terms (for example, a lock timeout because the table was busy).

Every preview, apply, refusal and verification is written to `.migr8/audit.jsonl`. Ask "Show me the Migr8 audit log" to see recent entries.

## Tips

- Say the environment. "In production" changes the risk assessment, because it uses production's row counts and data.
- Give production a read-only `url` and no `executeUrl`. You still get full previews and drift checks against the real thing, and Migr8 can't change it.
- Use the expand/contract plans for renames and type changes on tables that live code reads. They take more steps, but none of them breaks anything.
- If a preview is high risk, ask Claude why and what the alternative is. The explanation usually points to a specific fix, like adding `CONCURRENTLY` or using `NOT VALID` and validating afterwards.
