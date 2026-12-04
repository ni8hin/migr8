# Risk rules

Every statement in a migration is checked against the rules below. Each finding has a risk level, an explanation, the lock it takes where that matters, and a safer alternative where one exists. The migration's overall risk is the highest of its findings.

## How size changes the rating

Many rules depend on how big the table is. Migr8 uses the row estimate from the target environment:

- **new**: the table was created earlier in the same migration, so it's empty and nothing else is using it. Usually low.
- **small**: under `largeTableRows` (100,000 by default). Usually medium.
- **large**: at or over `largeTableRows`. Usually high.
- **unknown**: analysed without an environment, or the table has never been analysed. Treated as at least medium.

So the same SQL can be medium on dev and high on production. That's intentional, because a lock that lasts 20 milliseconds on dev can last minutes on production.

## Tables

| Rule | Level | Why |
|---|---|---|
| `drop_table` | critical | Deletes the table and all of its data. A rollback can recreate the table, but not the rows. |
| `cascade` | critical | `DROP ... CASCADE` also drops everything that depends on the object, such as views and foreign keys, and the statement doesn't list them. |
| `drop_new_table` | low | Dropping a table created in the same migration. |
| `rename_table` | high | Running code that uses the old name fails as soon as this commits. Use an expand/contract plan (`migr8_plan_safe_change` with `rename_table`). |
| `set_schema` | high | Moving a table to another schema is a rename as far as the app is concerned. |
| `truncate` | critical | Removes every row, immediately and without a WHERE. |
| `table_exists` / `table_not_found` | high | The table already exists, or doesn't exist, in the target. The migration will fail. |
| `set_logged` | medium | `SET LOGGED` / `SET UNLOGGED` rewrites the table. |

## Columns

| Rule | Level | Why |
|---|---|---|
| `add_column` | low | A nullable column, or one with a constant default, is a metadata-only change in PostgreSQL 11 and later. |
| `add_column_rewrite` | by size | A volatile default (such as `random()` or `clock_timestamp()`), an identity column or a stored generated column means PostgreSQL rewrites every row while holding an exclusive lock. |
| `add_not_null_column_without_default` | high (medium if the table is empty) | Fails on any table that has rows. Add it nullable, backfill, then set NOT NULL. |
| `drop_column` | critical | The data in the column is gone. Running code that still selects the column breaks too. |
| `drop_new_column` | low | Dropping a column added in the same migration. |
| `rename_column` | high | Old code that uses the old name fails as soon as this commits, and during a rolling deploy old code is always still running. Use the expand/contract plan. |
| `alter_column_type` | medium on small tables, high on large | Most type changes rewrite the table under an exclusive lock, and some fail on existing values. |
| `alter_type_safe` | low | Changes PostgreSQL can make without a rewrite: widening `varchar(n)`, `varchar` to `text` and back, or widening `numeric(p,s)` with the same scale. |
| `set_not_null` | by size | Scans the whole table under an exclusive lock to check for NULLs. Migr8 also counts the NULLs, so you know whether it will fail. |
| `set_not_null_with_check` | low | There's already a validated `CHECK (col IS NOT NULL)`, so PostgreSQL skips the scan. This is the safe pattern. |
| `drop_not_null`, `set_default`, `drop_default` | low | Metadata only. |
| `add_identity` | medium | Turns a column into an identity column. |
| `column_exists` / `column_not_found` | high | The migration will fail. |

## Indexes

| Rule | Level | Why |
|---|---|---|
| `create_index_blocking` | by size | Plain `CREATE INDEX` blocks inserts, updates and deletes until the index is built. Use `CREATE INDEX CONCURRENTLY`. |
| `create_index_concurrently` | low (medium if unique) | Doesn't block writes. It can't run inside a transaction, and if it fails it leaves an `INVALID` index behind, which Migr8's drift check will find. |
| `unique_may_fail` | medium | A unique index fails if there are duplicates. Migr8 counts them first. |
| `drop_index` | low with `CONCURRENTLY`, otherwise by size | A plain `DROP INDEX` takes an exclusive lock. |
| `index_backs_constraint` | high | This index enforces a primary key or unique constraint. Drop the constraint instead. |
| `reindex` | low with `CONCURRENTLY`, otherwise high | A plain `REINDEX` blocks writes, and reads that would use the index. |
| `index_exists` / `index_not_found` | high | The migration will fail. |

## Constraints

| Rule | Level | Why |
|---|---|---|
| `add_fk` | by size (both tables) | Adding a foreign key scans the table and locks both tables. Migr8 counts orphaned rows that would make it fail. The safe pattern is `ADD CONSTRAINT ... NOT VALID`, then `VALIDATE CONSTRAINT` in a separate migration. |
| `add_fk_not_valid` | low | The safe first half of that pattern. |
| `add_check` | by size, low if `NOT VALID` | Same story as foreign keys. |
| `add_unique_constraint` | by size | Builds a unique index while holding a lock. Build the index concurrently first, then `ADD CONSTRAINT ... UNIQUE USING INDEX`. |
| `add_unique_using_index` | low | The safe second half of that pattern. |
| `validate_constraint` | low | Validation takes only a light lock and lets reads and writes continue. |
| `drop_constraint` | medium, high for keys or with CASCADE | Removes a guarantee your data may depend on. |
| `fk_target_missing` | high | The referenced table doesn't exist. |
| `constraint_exists` / `constraint_not_found` | high | The migration will fail. |

## Types and enums

| Rule | Level | Why |
|---|---|---|
| `create_enum` | low | New type. |
| `enum_add_value` | low | Safe in PostgreSQL 12 and later. The new value can't be used in the same transaction it was added in. |
| `enum_rename_value` | high | Running code that writes or compares the old value breaks. |
| `alter_type` | medium | Other changes to a type. |
| `drop_type` | high, critical with CASCADE | Columns that use the type stop working, or are dropped with it. |

## Data changes

| Rule | Level | Why |
|---|---|---|
| `delete_all_rows` | critical without WHERE, high with | Deletes data. Migr8 also catches deletes hidden inside a `WITH` clause or a `MERGE`. |
| `update_all_rows` | medium or high | An update without WHERE rewrites every row. On a large table, do it in batches so it doesn't hold locks and bloat the table. |
| `insert` | low | Adding rows. |

## Transactions and locking

| Rule | Level | Why |
|---|---|---|
| `mixed_transactionality` | medium | The migration mixes statements that must run outside a transaction (like `CREATE INDEX CONCURRENTLY`) with ones that run inside. It can't be applied as one atomic unit, so if a later statement fails the earlier ones stay applied. Split it into separate migrations. |
| `multiple_exclusive_locks` | medium | Several statements take exclusive locks on different tables in one transaction. Locks are held until commit, which raises the chance of blocking or deadlocking the app. |
| `lock_table` | high for exclusive modes, otherwise medium | An explicit `LOCK TABLE`. |
| `transaction_control` | low | `BEGIN` / `COMMIT` in the file. Migr8 manages the transaction itself when applying. |
| `maintenance` | high for `VACUUM FULL` / `CLUSTER`, otherwise low | `VACUUM FULL` and `CLUSTER` rewrite the table under an exclusive lock. |

## Things Migr8 can't see into

| Rule | Level | Why |
|---|---|---|
| `do_block` | medium | `DO` blocks and functions run code Migr8 doesn't analyse. Review them by hand. |
| `unrecognised` | medium | Migr8 couldn't classify the statement. The shadow database still runs it, so syntax and reference errors will show up. |

## Data checks

When the target environment is reachable, the preview runs these read-only checks and shows the counts. Each one has a 10-second limit.

| Before | Check |
|---|---|
| `SET NOT NULL` | Rows where the column is NULL. |
| Unique index or unique constraint | Duplicate values. |
| Foreign key | Rows whose reference doesn't exist in the parent table. |

If a count is above zero, the statement will fail, and the preview says so. For type changes, the shadow database catches casts that fail on the schema, but not on values that only exist in your real data. Check those yourself, or use the expand/contract plan, which converts in batches.

## Statements that fail

Separate from the rules, the shadow database actually runs the migration on a copy of your schema. Anything PostgreSQL rejects there (a misspelt column, a bad cast, a default that doesn't match the type) becomes a blocker, and the plan can't be applied until the SQL is fixed.
