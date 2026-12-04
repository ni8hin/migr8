---
description: Turn a plain-English database change into a validated, reviewable migration with Migr8
argument-hint: <what should change, e.g. "add a nullable profile_image column to users and index created_at">
---

Use the migr8 skill and the `migr8_*` tools to make this database change safely:

$ARGUMENTS

Follow the Migr8 workflow: inspect the real schema, write the SQL, preview it (shadow validation, risk, data checks, rollback), explain the risks plainly, offer safer expand/contract alternatives for anything HIGH or CRITICAL, and ask before writing files. Do not apply anything unless I reply with the exact confirmation phrase.
