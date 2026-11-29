import { test } from "node:test";
import { strict as assert } from "node:assert";
import { Connection, PublicKey } from "@solana/web3.js";
import { loadConfig } from "../config.ts";
import { buildServer } from "../index.ts";
import { scanWalletHistory, resetWalletRiskCache } from "../services/walletRisk.ts";

const OWNER = new PublicKey("11111111111111111111111111111111");
const TOKEN_PROGRAM = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const UNKNOWN_PROGRAM = new PublicKey(new Uint8Array(32).fill(42));

function configWithKey(key = "") {
  return loadConfig({
    REKEY_ENV: "devnet",
    SOLANA_RPC_URL: "http://127.0.0.1:8899",
    PORT: "8787",
    AI_API_KEY: "",
    FIRECRAWL_API_KEY: key,
  } as NodeJS.ProcessEnv);
}

function connectionWith(instructions: unknown[] = [], tokenBalances?: { pre: unknown[]; post: unknown[] }) {
  const transaction = {
    transaction: { message: { instructions } },
    meta: {
      err: null,
      innerInstructions: null,
      preTokenBalances: tokenBalances?.pre ?? [],
      postTokenBalances: tokenBalances?.post ?? [],
    },
  };
  return {
    getSignaturesForAddress: async () => [{ signature: "sig-risk-test" }],
    getParsedTransactions: async () => [transaction],
  } as unknown as Connection;
}

test("wallet scan is read-only and explicitly reports when Firecrawl is not configured", async () => {
  resetWalletRiskCache();
  const programId = UNKNOWN_PROGRAM.toBase58();
  // Solana web3.js returns programId as a base58 string in parsed RPC data.
  const connection = connectionWith([{ programId, parsed: { type: "transfer", info: {} } }]);
  const report = await scanWalletHistory(connection, OWNER, 10, configWithKey());
  assert.equal(report.signaturesChecked, 1);
  assert.equal(report.scannedTransactions, 1);
  assert.equal(report.externalIntel.available, false);
  assert.equal(report.externalIntel.reason, "not_configured");
  assert.ok(report.unknownPrograms.includes(programId));
  assert.equal(report.findings.some(finding => finding.category === "web_report"), false);
  assert.match(report.note, /does not sign or submit/i);
});

test("wallet scan flags a token delegate approval as high priority", async () => {
  resetWalletRiskCache();
  const connection = connectionWith([{
    programId: TOKEN_PROGRAM.toBase58(),
    parsed: { type: "approve", info: { authority: OWNER.toBase58(), delegate: UNKNOWN_PROGRAM.toBase58(), amount: "1000" } },
  }]);
  const report = await scanWalletHistory(connection, OWNER, 10, configWithKey());
  assert.equal(report.riskLevel, "high");
  assert.ok(report.findings.some(finding => finding.category === "token_authority"));
});

test("new token balance is described as a possible unsolicited token, not a confirmed scam", async () => {
  resetWalletRiskCache();
  const mint = UNKNOWN_PROGRAM.toBase58();
  const connection = connectionWith([], {
    pre: [],
    post: [{ owner: OWNER.toBase58(), mint, uiTokenAmount: { amount: "1", decimals: 0 } }],
  });
  const report = await scanWalletHistory(connection, OWNER, 10, configWithKey());
  assert.equal(report.riskLevel, "low");
  assert.ok(report.findings.some(finding => finding.category === "possible_spam_token"));
  assert.match(report.findings.find(finding => finding.category === "possible_spam_token")?.detail ?? "", /may be legitimate/i);
});

test("Firecrawl enrichment only accepts HTTPS results with an exact program ID match", async () => {
  resetWalletRiskCache();
  const programId = UNKNOWN_PROGRAM.toBase58();
  const connection = connectionWith([{ programId: UNKNOWN_PROGRAM.toBase58(), parsed: { type: "transfer", info: {} } }]);
  let calls = 0;
  const fetchImpl = (async () => {
    calls += 1;
    return new Response(JSON.stringify({
      success: true,
      data: { web: [
        { title: "Community report mentions " + programId, url: "https://example.com/report", description: "Unverified discussion." },
        { title: "Unrelated report", url: "https://example.com/other", description: "No exact program identifier." },
        { title: "Unsafe URL", url: "http://example.com/insecure", description: programId },
      ] },
    }), { status: 200 });
  }) as unknown as typeof fetch;
  const config = configWithKey("fc-test-key");
  const first = await scanWalletHistory(connection, OWNER, 10, config, fetchImpl);
  const second = await scanWalletHistory(connection, OWNER, 10, config, fetchImpl);
  assert.equal(first.externalIntel.available, true);
  assert.equal(first.externalIntel.reports.length, 1);
  assert.equal(first.riskLevel, "medium");
  assert.equal(second.externalIntel.reports.length, 1);
  assert.equal(calls, 1, "cached scans do not spend repeated Firecrawl credits");
});


test("wallet risk API applies a dedicated per-client rate limit", async () => {
  const connection = {
    getSignaturesForAddress: async () => [],
    getParsedTransactions: async () => [],
  } as unknown as Connection;
  const app = await buildServer({ config: configWithKey(), connection });
  const url = "/api/wallet/" + OWNER.toBase58() + "/risk";
  const responses = [];
  for (let index = 0; index < 7; index += 1) {
    responses.push(await app.inject({ method: "GET", url }));
  }
  assert.equal(responses[5].statusCode, 200);
  assert.equal(responses[6].statusCode, 429);
  await app.close();
});

test("wallet risk API rejects invalid addresses and serves a valid read-only scan", async () => {
  const connection = {
    getSignaturesForAddress: async () => [],
    getParsedTransactions: async () => [],
  } as unknown as Connection;
  const app = await buildServer({ config: configWithKey(), connection });
  const invalid = await app.inject({ method: "GET", url: "/api/wallet/not-a-key/risk" });
  assert.equal(invalid.statusCode, 400);
  const valid = await app.inject({ method: "GET", url: "/api/wallet/" + OWNER.toBase58() + "/risk" });
  assert.equal(valid.statusCode, 200);
  assert.equal(valid.json().riskLevel, "no_obvious_signals");
  await app.close();
});

test("wallet risk API accepts a numeric limit query parameter", async () => {
  const connection = {
    getSignaturesForAddress: async () => [],
    getParsedTransactions: async () => [],
  } as unknown as Connection;
  const app = await buildServer({ config: configWithKey(), connection });
  const limited = await app.inject({
    method: "GET",
    url: "/api/wallet/" + OWNER.toBase58() + "/risk?limit=20",
  });
  assert.equal(limited.statusCode, 200);
  const rejected = await app.inject({
    method: "GET",
    url: "/api/wallet/" + OWNER.toBase58() + "/risk?limit=abc",
  });
  assert.equal(rejected.statusCode, 400);
  const outOfRange = await app.inject({
    method: "GET",
    url: "/api/wallet/" + OWNER.toBase58() + "/risk?limit=99",
  });
  assert.equal(outOfRange.statusCode, 400);
  await app.close();
});

test("wallet scan reports partial data when RPC cannot parse every signature", async () => {
  resetWalletRiskCache();
  const connection = {
    getSignaturesForAddress: async () => [{ signature: "sig-a" }, { signature: "sig-b" }],
    getParsedTransactions: async () => [null, null],
  } as unknown as Connection;
  const report = await scanWalletHistory(connection, OWNER, 10, configWithKey());
  assert.equal(report.complete, false);
  assert.equal(report.unparsedTransactions, 2);
  assert.equal(report.scannedTransactions, 0);
});
