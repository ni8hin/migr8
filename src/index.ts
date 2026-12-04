#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createServer, VERSION } from "./server.js";

async function main() {
  const args = process.argv.slice(2);
  if (args.includes("--version") || args.includes("-v")) {
    process.stdout.write(`migr8-mcp ${VERSION}\n`);
    return;
  }
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write(
      "migr8-mcp — MCP server for safe PostgreSQL migrations (stdio).\n\nAdd it to your MCP client, e.g. Claude Code:\n  claude mcp add migr8 -- npx -y migr8-mcp\n\nThe project directory is the current working directory (override with MIGR8_PROJECT_DIR).\n",
    );
    return;
  }
  const server = createServer();
  await server.connect(new StdioServerTransport());
  // stdout is reserved for the protocol; log to stderr only.
  process.stderr.write(`migr8 ${VERSION} ready (project: ${process.env.MIGR8_PROJECT_DIR || process.cwd()})\n`);
}

process.on("unhandledRejection", (e) => {
  process.stderr.write(`migr8: unhandled rejection: ${e instanceof Error ? e.stack : String(e)}\n`);
});

main().catch((e) => {
  process.stderr.write(`migr8: fatal: ${e instanceof Error ? e.stack : String(e)}\n`);
  process.exit(1);
});
