# Troubleshooting and FAQ

## Setup

**`/mcp` shows migr8 as failed or "connection closed".**
Run the server by hand to see the error:

```bash
npx -y migr8-mcp
```

It should sit waiting for input with no output (press Ctrl+C to stop). Common causes:

- Node.js older than 20. Check with `node --version`.
- npm can't reach the registry (proxy or offline). The first start has to download the package.
- An old npm cache entry. Try `npx -y migr8-mcp@latest`.

On Windows, if your client reports `spawn npx ENOENT`, use `"command": "cmd", "args": ["/c", "npx", "-y", "migr8-mcp"]` in its config. Claude Code handles this on its own.

**Migr8 says there are no environments.**
It didn't find `migr8.config.json`, and `DATABASE_URL` isn't set. Migr8 looks in the directory the client started it in. If that isn't your project root, set `MIGR8_PROJECT_DIR` in the MCP server's environment:

```json
{
  "mcpServers": {
    "migr8": {
      "command": "npx",
      "args": ["-y", "migr8-mcp"],
      "env": { "MIGR8_PROJECT_DIR": "/path/to/project" }
    }
  }
}
```

**"environment variable X is not set".**
The config refers to `env:X`, and `X` isn't in the environment, `.env` or `.env.local`. Variables set in your shell after the MCP client started aren't seen. Restart the client, or put them in `.env`.

## Connecting

**TLS certificate could not be verified.**
Common with managed databases that use their own certificate authority. Add `?sslmode=no-verify` to the URL, or set `"ssl": "no-verify"` for the environment. Use `"ssl": "verify"` if you've installed the provider's CA certificate and want full verification.

**The server does not support SSL.**
A local database without TLS. Add `?sslmode=disable` or set `"ssl": "disable"`.

**Connection refused / host not found / timed out.**
Check the host and port, that the database is running, and, for hosted databases, that your IP is on the allow-list.

**Supabase: prepared statement errors, or `CREATE INDEX CONCURRENTLY` misbehaving.**
You're probably on the transaction-mode pooler (port 6543). It's fine for reading. For `executeUrl`, use the direct connection or the session-mode pooler.

## Previews and applying

**Apply says the schema changed since the preview.**
Something changed the database between the preview and the apply: a teammate, a deploy, or another migration. Run the preview again. The new plan is checked against the database as it is now.

**Apply says the environment has no executeUrl.**
That's working as intended. The environment is read-only to Migr8. Either add an `executeUrl`, or apply the migration with your usual tool and then ask Claude to verify it (`migr8_verify_migration`).

**I never saw an approval dialog. Claude asked me to type the phrase in the chat.**
Your client doesn't support MCP elicitation, so Migr8 falls back to the chat. Type the phrase exactly as shown. Claude Code supports the dialog.

**A statement failed with a lock timeout.**
The table was busy. Some other transaction held a lock, and Migr8 gave up after `lockTimeout` (5 seconds by default) instead of queueing and blocking your app. Nothing was changed, because the transaction rolled back. Try again when traffic is lower, look for long-running transactions (`SELECT * FROM pg_stat_activity WHERE state <> 'idle'`), or raise `lockTimeout` if you know what you're doing.

**The shadow result is inconclusive.**
The schema uses something the in-process shadow database doesn't have, usually an extension like PostGIS. The rest of the analysis still applies, but test the migration on a staging database before production.

**The risk seems too high (or too low) for my table.**
Risk depends on the row estimate. Run `ANALYZE` on the table if the estimate is stale, or adjust `largeTableRows`. Without an environment, sizes are unknown and rated at least medium.

## The demo

**`migr8 demo` says the folder already contains migr8.config.json.**
Pick another folder (`migr8 demo my-demo`) or delete the old one.

**Errors about the database being locked or in use.**
An embedded PGlite database can only be opened by one process at a time. Don't run the `migr8` CLI against the demo databases while Claude is using them.

## FAQ

**Does Migr8 send my schema or data anywhere?**
No. It runs locally, connects only to the databases you configure, and has no telemetry. Your assistant sees whatever Migr8's tools return, which is schema, SQL, row-count estimates and data check counts. Data checks return counts, never row contents.

**Does it work with MySQL, SQLite, MongoDB?**
Not yet. PostgreSQL and Supabase only. MySQL is on the roadmap.

**Does it replace Prisma Migrate / Drizzle Kit / the Supabase CLI?**
No. Keep using them to generate and track migrations. Migr8 checks what they generate (or what your assistant writes) before it reaches a database, writes files in their formats, and reads their history.

**Can I use it without an AI assistant?**
Yes, through the [CLI](cli.md): `analyze`, `preview`, `inspect`, `diff` and `status`. Applying is MCP-only, because it needs the approval dialog.

**Is the rollback a backup?**
No. See [what Migr8 can't do](safety.md#what-migr8-cant-do).

**Can the assistant apply a migration without me?**
Not in a client with elicitation support. The confirmation has to come from you, through a dialog the assistant can't see or answer. Without elicitation, the assistant is instructed to pass on only what you type. Either way, an environment with no `executeUrl` can't be changed at all.

**Where do I report a bug?**
[GitHub issues](https://github.com/ni8hin/migr8/issues). For security problems, see [SECURITY.md](../SECURITY.md).
