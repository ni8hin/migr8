---
description: Check schema drift between two environments with Migr8
argument-hint: <source> <target>   (e.g. "staging production")
---

Use `migr8_list_environments` to see what is configured, then `migr8_compare_schemas` for: $ARGUMENTS
(if no environments were given, compare the first non-production environment against production).
Also run `migr8_migration_status` for each environment. Summarise missing columns, constraint differences, inconsistent or INVALID indexes, and migrations that were not applied, and suggest how to bring them back in line. Do not change any database.
