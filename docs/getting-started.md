# Getting started

This page gets you from nothing to a checked migration in about five minutes. You need Node.js 20 or newer and an MCP client. The examples use Claude Code, but Cursor, Windsurf, Claude Desktop and other MCP clients work the same way.

## 1. Install

### As a Claude Code plugin

The plugin gives you the MCP server, a skill that teaches Claude the safe workflow, and two slash commands (`/migr8:migrate` and `/migr8:drift`).

```
/plugin marketplace add ni8hin/migr8
/plugin install migr8@migr8
```

Restart Claude Code after installing so the server starts.

### As a plain MCP server

Claude Code:

```bash
claude mcp add migr8 -- npx -y migr8-mcp
```

Any other client: add this to its MCP config file (for Claude Desktop that's `claude_desktop_config.json`, for Cursor `.cursor/mcp.json`):

```json
{
  "mcpServers": {
    "migr8": { "command": "npx", "args": ["-y", "migr8-mcp"] }
  }
}
```

The first start downloads the package, which takes a few seconds. After that it starts in well under a second.

To check it's running in Claude Code, type `/mcp`. You should see `migr8` listed as connected.

## 2. Try the demo

You don't need a database to see what Migr8 does. The demo command builds a small project with two embedded PostgreSQL databases on disk:

```bash
npx -p migr8-mcp migr8 demo
cd migr8-demo
claude
```

It takes around 15 seconds. You get:

| Environment | Size | Can Migr8 apply changes? |
|---|---|---|
| `dev` | 2,000 users, 4,000 orders | Yes, after you approve each one |
| `production` | 250,000 users, 500,000 orders | No, it's read-only |

Production has been set up to differ from dev on purpose. It has an extra `legacy_score` column and is missing an index, so you can see drift detection find something real.

Some things to ask:

- "Which environments does Migr8 see?"
- "Is dev the same as production?"
- "Add a nullable profile_image column to users and index created_at, for production."
- "I want to rename full_name to display_name in production."
- "Make full_name NOT NULL in dev."
- "Apply the profile_image migration to dev."

The last one opens an approval dialog where you type the confirmation yourself. More on that in [Using Migr8 with Claude](using-with-claude.md).

To start over, delete the `migr8-demo` folder and run the command again.

## 3. Connect your own database

### The quick way

If your project already has `DATABASE_URL` in its environment or in a `.env` / `.env.local` file, Migr8 picks it up and uses it as a single read-only environment called `default`. Open the project in Claude and ask about your schema.

Read-only means Migr8 can inspect, analyse, preview and compare, but won't apply anything. To let it apply migrations, set a second variable:

```bash
MIGR8_EXECUTE_URL=postgres://migrator:...@host:5432/app
```

It's fine, and common, for that to be the same URL during local development.

### Several environments

Create a config file with:

```bash
npx -p migr8-mcp migr8 init
```

That writes `migr8.config.json`:

```json
{
  "$schema": "https://raw.githubusercontent.com/ni8hin/migr8/main/migr8.schema.json",
  "environments": {
    "dev":        { "url": "env:DATABASE_URL", "executeUrl": "env:DATABASE_URL" },
    "staging":    { "url": "env:STAGING_DATABASE_URL", "executeUrl": "env:STAGING_MIGRATE_URL" },
    "production": { "url": "env:PROD_READONLY_URL", "protected": true }
  },
  "schemas": ["public"],
  "migrations": { "tool": "auto" },
  "largeTableRows": 100000,
  "lockTimeout": "5s",
  "statementTimeout": "15min"
}
```

Put the actual connection strings in `.env` (and keep `.env` out of git). `env:NAME` tells Migr8 to read the variable called `NAME`.

A good setup for production is a read-only database role for `url` and no `executeUrl` at all. Migr8 can then tell you everything about a production migration while being unable to run it. You apply it through your normal deploy process.

See [Configuration](configuration.md) for every option.

## 4. Your first real migration

Ask for something small:

> Add a nullable `last_seen_at` timestamptz column to users.

Claude will look at the schema, write the SQL, and run a preview. You'll get back a risk level, notes on each statement, the result of running it in a shadow database, and a plan id. If the environment allows execution, ask Claude to apply it. You'll be asked to confirm in a dialog, and after it runs Migr8 checks the database ended up the way the preview said it would.

If you'd rather keep migrations in files, ask Claude to write the migration for your tool (Prisma, Drizzle, Supabase or plain SQL). See [Prisma, Drizzle and Supabase](integrations.md).

## What gets created in your project

Migr8 keeps its state in `.migr8/`:

- `.migr8/plans/` holds previewed plans. These are machine-specific and ignored by git automatically.
- `.migr8/audit.jsonl` is the audit log, one JSON line per action. You can commit it if you want a shared history.
- `.migr8/snapshots/` holds schema snapshots, if you asked for them to be saved.
