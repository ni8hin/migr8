# Migr8 documentation

Migr8 sits between your AI coding assistant and your PostgreSQL database. The assistant writes the migration, and Migr8 looks at it against your real schema and data before anything runs. If you only read one page, read [Getting started](getting-started.md).

## Start here

- [Getting started](getting-started.md): install, try the demo, connect your own database.
- [Using Migr8 with Claude](using-with-claude.md): what to ask, what you'll see back, and how approval works in practice.

## Reference

- [Configuration](configuration.md): `migr8.config.json`, environment variables, SSL, timeouts.
- [Tools reference](tools.md): the 12 MCP tools and their parameters.
- [Risk rules](risk-rules.md): what Migr8 flags and why.
- [CLI and CI](cli.md): the `migr8` command and using it in a pipeline.
- [Prisma, Drizzle and Supabase](integrations.md): how migration files and history are handled for each tool.

## Background

- [Safety model](safety.md): what stops a bad migration, and what Migr8 can't protect you from.
- [How it works](how-it-works.md): the pieces inside (parser, analyser, shadow database, plans, audit log).
- [Troubleshooting and FAQ](troubleshooting.md)

## For presenters

- [Video walkthrough script](video-script.md): a scene-by-scene script for a demo video, built on `migr8 demo`.
