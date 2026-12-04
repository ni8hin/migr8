# Security

Migr8 touches databases, so its safety model is part of the product:

- Read connections are only used inside `BEGIN READ ONLY ... ROLLBACK` transactions with a statement timeout.
- Migrations execute only through a separately configured `executeUrl`, only from a stored preview plan, only with the exact confirmation phrase, and only if the schema is unchanged since the preview.
- Connection strings and passwords are never written to plans or the audit log; displayed URLs are redacted.
- Generated rollbacks restore structure only. They are not backups.

Recommendations: use a read-only database role for `url`, keep production without `executeUrl` (apply through your CI/CD and use `migr8_verify_migration`), and keep `migr8_apply_migration` behind your MCP client's approval prompt.

## Reporting a vulnerability

Please open a private security advisory on GitHub ("Security" tab → "Report a vulnerability") rather than a public issue.
