/**
 * Firecrawl network-intelligence tests.
 *
 * The network status feature is advisory third-party content: every failure
 * path must return an explicit `available: false` outcome instead of a
 * fabricated status, and no failure may throw into the route or MCP tool.
 */

import { test } from "node:test";
import { strict as assert } from "node:assert";
import { loadConfig } from "../config.ts";
import { getNetworkIntel, resetNetworkIntelCache } from "../services/networkIntel.ts";
import { buildServer } from "../index.ts";
import { dispatch } from "../mcp/index.ts";
import { RekeyService } from "../services/rekey.ts";
import { createMockConnection, createMockState, installWallet, OWNER } from "./mock-connection.ts";

const OPERATIONAL_MARKDOWN = "# Solana Status\n\nAll Systems Operational\n\nUpdated just now\n";
const INCIDENT_MARKDOWN = "# Solana Status\n\n## Degraded Performance - RPC\n\nInvestigating elevated error rates.\n\nScheduled Maintenance - Validator Upgrade\n";

function configWithKey(env: Record<string, string> = {}) {
  return loadConfig({
    REKEY_ENV: "devnet",
    SOLANA_RPC_URL: "http://127.0.0.1:8899",
    PORT: "8787",
    AI_API_KEY: "",
    FIRECRAWL_API_KEY: "fc-test-key",
    ...env,
  } as NodeJS.ProcessEnv);
}

function scrapeResponse(markdown: string, ok = true, success = true) {
  return new Response(JSON.stringify({ success, data: { markdown } }), { status: ok ? 200 : 500 });
}

test("network intel without a configured Firecrawl key is explicitly not_configured", async () => {
  resetNetworkIntelCache();
  const intel = await getNetworkIntel(loadConfig({
    REKEY_ENV: "devnet",
    SOLANA_RPC_URL: "http://127.0.0.1:8899",
    PORT: "8787",
    AI_API_KEY: "",
  } as NodeJS.ProcessEnv));
  assert.equal(intel.available, false);
  assert.equal(intel.status, null);
  assert.equal(intel.reason, "not_configured");
  assert.equal(intel.advisoryOnly, true);
});

test("network intel on scraper outage returns available:false, never a fabricated status", async () => {
  resetNetworkIntelCache();
  let calls = 0;
  const fetchImpl = (async () => { calls += 1; throw new Error("ECONNRESET"); }) as unknown as typeof fetch;
  const intel = await getNetworkIntel(configWithKey(), fetchImpl);
  assert.equal(intel.available, false);
  assert.equal(intel.reason, "scrape_failed");
  assert.equal(intel.headline, null);
  assert.deepEqual(intel.incidents, []);
  assert.equal(calls, 1);
});

test("network intel on HTTP 429 from Firecrawl fails honestly and is cached briefly", async () => {
  resetNetworkIntelCache();
  let calls = 0;
  const fetchImpl = (async () => { calls += 1; return new Response("", { status: 429 }); }) as unknown as typeof fetch;
  const config = configWithKey();
  const first = await getNetworkIntel(config, fetchImpl);
  assert.equal(first.available, false);
  assert.equal(first.reason, "scrape_failed");
  const second = await getNetworkIntel(config, fetchImpl);
  assert.equal(second.available, false);
  assert.equal(calls, 1, "the negative outcome is cached to avoid burning credits");
});

test("an operational status page is reported as operational with advisoryOnly", async () => {
  resetNetworkIntelCache();
  const fetchImpl = (async () => scrapeResponse(OPERATIONAL_MARKDOWN)) as unknown as typeof fetch;
  const intel = await getNetworkIntel(configWithKey(), fetchImpl);
  assert.equal(intel.available, true);
  assert.equal(intel.status, "operational");
  assert.match(intel.headline ?? "", /operational/i);
  assert.equal(intel.advisoryOnly, true);
  assert.equal(intel.source, "https://status.solana.com");
  assert.equal(typeof intel.fetchedAt, "number");
});

test("an incident status page is reported as degraded with extracted incidents", async () => {
  resetNetworkIntelCache();
  const fetchImpl = (async () => scrapeResponse(INCIDENT_MARKDOWN)) as unknown as typeof fetch;
  const intel = await getNetworkIntel(configWithKey(), fetchImpl);
  assert.equal(intel.available, true);
  assert.equal(intel.status, "degraded");
  assert.ok(intel.incidents.some(incident => /Degraded Performance/i.test(incident)));
  assert.ok(intel.incidents.length <= 5);
});

test("malformed scraper output (no usable content) is empty_result, not a guess", async () => {
  resetNetworkIntelCache();
  const fetchImpl = (async () => scrapeResponse("   ")) as unknown as typeof fetch;
  const intel = await getNetworkIntel(configWithKey(), fetchImpl);
  assert.equal(intel.available, false);
  assert.equal(intel.reason, "empty_result");
});

test("the API route serves network intel without throwing when unconfigured", async () => {
  const state = createMockState();
  installWallet(state, {
    initialOwner: OWNER,
    guardians: [],
    threshold: 1,
    delaySeconds: 3600,
    nextNonce: 0,
  });
  const app = await buildServer({ config: configWithKey({ FIRECRAWL_API_KEY: "" }) });
  const response = await app.inject({ method: "GET", url: "/api/network/status" });
  assert.equal(response.statusCode, 200);
  const body = response.json();
  assert.equal(body.available, false);
  assert.equal(body.reason, "not_configured");
  assert.equal(body.advisoryOnly, true);
  await app.close();
});

test("the MCP network-status tool returns advisory intel and never throws when unconfigured", async () => {
  const state = createMockState();
  installWallet(state, {
    initialOwner: OWNER,
    guardians: [],
    threshold: 1,
    delaySeconds: 3600,
    nextNonce: 0,
  });
  const service = new RekeyService(createMockConnection(state));
  const result = await dispatch("rekey_get_network_status", {}, service, configWithKey({ FIRECRAWL_API_KEY: "" }));
  assert.equal((result as { available: boolean }).available, false);
  assert.equal((result as { advisoryOnly: boolean }).advisoryOnly, true);
});
