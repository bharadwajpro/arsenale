#!/usr/bin/env bun
/**
 * Run the Arsenale MCP server.
 *
 *   bun src/main.ts                 stdio (for an MCP client that launches the server)
 *   bun src/main.ts --http [port]   Streamable HTTP at http://localhost:<port>/mcp, for many clients sharing one server
 */
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { DEFAULTS_DIR, seedDefaults } from "./defaults";
import { Engine } from "./engine";
import { createMcpServer } from "./mcp";
import { providersFromEnv } from "./providers";
import { SqliteStorage } from "./storage/sqlite";

// stdout belongs to the MCP protocol in stdio mode, so all logging goes to stderr.
const log = (msg: string) => console.error(`[arsenale] ${msg}`);

const dbPath = process.env.ARSENALE_DB ?? join(homedir(), ".arsenale", "arsenale.db");
mkdirSync(dirname(dbPath), { recursive: true });
const engine = new Engine({ storage: new SqliteStorage(dbPath), providers: providersFromEnv(), onBackgroundError: (l, e) => log(`${l} failed: ${e}`) });
const { added } = await seedDefaults(engine, process.env.ARSENALE_DEFAULTS ?? DEFAULTS_DIR);
if (added.length) log(`added defaults: ${added.join(", ")}`);
const mcpOptions = { defaultActor: process.env.ARSENALE_ACTOR };

// Review deadlines: escalate or decide overdue artifacts.
setInterval(() => engine.sweep().catch((e) => log(`sweep failed: ${e}`)), 60_000);
const models = engine.providers?.list().join(", ") ?? "none (delegates run on MCP clients)";

const httpAt = process.argv.indexOf("--http");
if (httpAt === -1) {
  await createMcpServer(engine, mcpOptions).connect(new StdioServerTransport());
  log(`MCP on stdio (db: ${dbPath}, models: ${models})`);
} else {
  const port = Number(process.argv[httpAt + 1] ?? process.env.PORT ?? 4310);
  Bun.serve({
    port,
    idleTimeout: 0,
    async fetch(req) {
      if (new URL(req.url).pathname !== "/mcp") return new Response("Arsenale MCP server: POST /mcp", { status: 404 });
      // Stateless: a fresh server and transport per request; all state lives in the engine.
      const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      await createMcpServer(engine, mcpOptions).connect(transport);
      return transport.handleRequest(req);
    },
  });
  log(`MCP on http://localhost:${port}/mcp (db: ${dbPath}, models: ${models})`);
}
