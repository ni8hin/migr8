# CLI and CI

The npm package includes a `migr8` command for use outside an AI assistant: in a terminal, in scripts, and in CI. It reads the same `migr8.config.json` and `.env` as the MCP server.

Run it with npx:

```bash
npx -p migr8-mcp migr8 <command>
```

or install it in your project and use it from `package.json` scripts:

```bash
npm install --save-dev migr8-mcp
npx migr8 <command>
```

## Commands

### migr8 demo [folder]

Creates a demo project with two embedded PostgreSQL databases (`dev` and a drifted, read-only `production`), a config file and a README of prompts to try. The default folder is `./migr8-demo`. It refuses to run in a folder that already has a `migr8.config.json`.

### migr8 init

Writes a starter `migr8.config.json` with `dev`, `staging` and `production` environments, which you then edit.

### migr8 analyze <file.sql...> [--env NAME] [--fail-on LEVEL] [--json]

Risk-analyses one or more migration files. With `--env`, it uses that environment's schema and row counts.

Exits with code 2 if any file's risk is at or above `--fail-on` (`low`, `medium`, `high` or `critical`; default `critical`). That makes it usable as a CI gate.

```bash
npx migr8 analyze prisma/migrations/*/migration.sql --fail-on high
```

### migr8 preview <file.sql> --env NAME

The full preview: analysis, shadow database run, data checks and rollback. It creates a plan, but the CLI never applies plans. Applying is only possible through the MCP server, with your approval.

Exits with code 2 if the preview has blockers (for example, a statement fails in the shadow database).

### migr8 inspect [--env NAME] [--json]

Prints the schema. `--json` gives the full snapshot, which you can save and use with `diff`.

### migr8 diff <source> <target>

Compares two environments, or an environment and a saved snapshot `.json`. Exits with code 3 if they differ.

```bash
npx migr8 diff staging production
npx migr8 inspect --env production --json > prod-schema.json
npx migr8 diff prod-schema.json dev
```

### migr8 status [--env NAME]

Prints applied, pending and failed migrations as JSON. Exits with code 4 if anything is pending or failed.

### migr8 mcp

Starts the MCP server on stdio. This is what `npx migr8-mcp` runs.

### migr8 --version, migr8 help

## Exit codes

| Code | Meaning |
|---|---|
| 0 | Success, nothing to report. |
| 1 | Error (bad arguments, no connection, unreadable file). |
| 2 | `analyze`: risk at or above `--fail-on`. `preview`: blockers. |
| 3 | `diff`: schemas differ. |
| 4 | `status`: pending or failed migrations. |

## GitHub Actions

Fail a pull request that adds a high-risk migration:

```yaml
name: migrations
on:
  pull_request:
    paths: ["prisma/migrations/**"]

jobs:
  migr8:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
      - uses: actions/setup-node@v4
        with:
          node-version: 20
      - name: Find new migrations
        id: files
        run: |
          files=$(git diff --name-only origin/${{ github.base_ref }}... -- 'prisma/migrations/**/migration.sql' | tr '\n' ' ')
          echo "list=$files" >> "$GITHUB_OUTPUT"
      - name: Analyse
        if: steps.files.outputs.list != ''
        run: npx -y -p migr8-mcp migr8 analyze ${{ steps.files.outputs.list }} --fail-on high
```

That runs without a database. For size-aware results, add a read-only connection to staging or a recent copy of production as a secret, and pass `--env`:

```yaml
      - name: Analyse against staging
        env:
          STAGING_READONLY_URL: ${{ secrets.STAGING_READONLY_URL }}
        run: npx -y -p migr8-mcp migr8 analyze ${{ steps.files.outputs.list }} --env staging --fail-on high
```

Check for drift on a schedule:

```yaml
on:
  schedule:
    - cron: "0 6 * * 1-5"
jobs:
  drift:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 20
      - env:
          STAGING_READONLY_URL: ${{ secrets.STAGING_READONLY_URL }}
          PROD_READONLY_URL: ${{ secrets.PROD_READONLY_URL }}
        run: npx -y -p migr8-mcp migr8 diff staging production
```

The job fails (exit 3) when the two have drifted apart, and the log shows what's different.
