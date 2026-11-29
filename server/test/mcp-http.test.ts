import { test } from "node:test";
import { strict as assert } from "node:assert";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { buildServer } from "../index.ts";
import { loadConfig } from "../config.ts";
import { createMockConnection, createMockState } from "./mock-connection.ts";

test("the hosted MCP endpoint serves the read-only tool catalogue over stateless Streamable HTTP", async () => {
  const config = loadConfig({
    REKEY_ENV: "devnet",
    REKEY_PROGRAM_ID: "CuNNoYhAJsGNKZzi7NbEZjVTR2T8GUZyNKMN8SUPzRhS",
    SOLANA_RPC_URL: "http://127.0.0.1:8899",
    PORT: "8787",
    AI_API_KEY: "",
  } as NodeJS.ProcessEnv);
  const connection = createMockConnection(createMockState());
  const app = await buildServer({ config, connection });
  const baseUrl = await app.listen({ host: "127.0.0.1", port: 0 });
  const client = new Client({ name: "rekey-mcp-http-test", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL("/mcp", baseUrl));

  try {
    await client.connect(transport);
    const catalogue = await client.listTools();
    const names = catalogue.tools.map((tool) => tool.name);
    assert.ok(names.includes("rekey_get_health"));
    assert.ok(names.includes("rekey_preflight_action"));
    assert.equal(names.length, 13);

    const readiness = (await client.callTool({
      name: "rekey_get_service_readiness",
      arguments: {},
    })) as {
      isError?: boolean;
      content: Array<{ type: string; text?: string }>;
    };
    assert.equal(readiness.isError, undefined);
    assert.ok(
      readiness.content.some(
        (part) => part.type === "text" && typeof part.text === "string" && part.text.includes('"programDeployed"'),
      ),
    );
  } finally {
    await client.close().catch(() => undefined);
    await app.close();
  }
});

test("the stateless MCP endpoint rejects unsupported GET and DELETE transports", async () => {
  const config = loadConfig({
    REKEY_ENV: "devnet",
    REKEY_PROGRAM_ID: "CuNNoYhAJsGNKZzi7NbEZjVTR2T8GUZyNKMN8SUPzRhS",
    SOLANA_RPC_URL: "http://127.0.0.1:8899",
    PORT: "8787",
    AI_API_KEY: "",
  } as NodeJS.ProcessEnv);
  const app = await buildServer({ config, connection: createMockConnection(createMockState()) });
  const baseUrl = await app.listen({ host: "127.0.0.1", port: 0 });

  try {
    const get = await fetch(new URL("/mcp", baseUrl));
    const del = await fetch(new URL("/mcp", baseUrl), { method: "DELETE" });
    assert.equal(get.status, 405);
    assert.equal(del.status, 405);
    assert.equal(get.headers.get("allow"), "POST, OPTIONS");
    assert.equal(del.headers.get("allow"), "POST, OPTIONS");
  } finally {
    await app.close();
  }
});
