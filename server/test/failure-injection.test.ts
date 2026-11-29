/**
 * Failure-injection and recovery-safety suite.
 *
 * Deliberately simulates failures (RPC 429/500/timeouts, malformed account
 * data, partial RPC results, oversized and malformed requests, provider
 * outages, circuit-breaker trips) and asserts for every scenario:
 *   1. no unhandled exception,
 *   2. no misleading success state,
 *   3. no unauthorized side effect,
 *   4. no leaked secret,
 *   5. correct user-facing status,
 *   6. appropriate recovery/retry behavior.
 *
 * Also locks down the recovery-specific safety rules: duplicate approvals,
 * stale policies, expiry, timelock violations, invalid approvers,
 * already-executed requests and conflicting concurrent requests.
 */

import { test } from "node:test";
import { strict as assert } from "node:assert";
import { PublicKey } from "@solana/web3.js";
import { buildServer } from "../index.ts";
import { loadConfig, type ServerConfig } from "../config.ts";
import { PROGRAM_ID, deriveRecoveryRequestPda } from "../solana/read.ts";
import { RekeyError, RekeyService } from "../services/rekey.ts";
import { dispatch, toToolErrorResult } from "../mcp/index.ts";
import { createLogger } from "../observability/logger.ts";
import { CircuitBreaker, BreakerOpenError } from "../resilience/circuitBreaker.ts";
import { withRetry, delayWithJitter } from "../resilience/retry.ts";
import { callProvider, providerBreaker, type AiConfig } from "../ai/assistant.ts";
import {
  OWNER,
  createMockConnection,
  createMockState,
  installRequest,
  installWallet,
  type MockState,
} from "./mock-connection.ts";
import type { ResilienceScore } from "../../shared/types.ts";

const GUARDIAN_A = new PublicKey("4wBqgdQSa64nKNShp3DBRoyY4Dikcp85PfEFxHMpCcq");
const GUARDIAN_B = new PublicKey("Gh5Gb2SDTykCb7y1i1y448GGXrKmosakcfCS6RA4Cax");
const GUARDIAN_C = new PublicKey("USxhVRTzMsRcrsVKbzivgSZ11Uvnzw3RqfAcEYxJCZ5");
const STRANGER = new PublicKey("9s7QCFHaaRoMvHJjvNkNSvD4gSWPKBaU9YfpE8iNfoFk");

const WALLET = {
  initialOwner: OWNER,
  guardians: [GUARDIAN_A, GUARDIAN_B, GUARDIAN_C],
  threshold: 2,
  delaySeconds: 3600,
  nextNonce: 0,
};

function makeEnv(): NodeJS.ProcessEnv {
  return {
    REKEY_ENV: "devnet",
    REKEY_PROGRAM_ID: "CuNNoYhAJsGNKZzi7NbEZjVTR2T8GUZyNKMN8SUPzRhS",
    SOLANA_RPC_URL: "http://127.0.0.1:8899",
    PORT: "8787",
    AI_API_KEY: "",
  } as NodeJS.ProcessEnv;
}

function rpcError(status: number): Error {
  return Object.assign(new Error(`RPC returned ${status}`), { status });
}

const walletUrl = () => `/api/wallet/${OWNER.toBase58()}`;

async function makeApp(env?: NodeJS.ProcessEnv) {
  const state = createMockState();
  const connection = createMockConnection(state);
  const config = loadConfig(env ?? makeEnv());
  const app = await buildServer({ config, connection });
  return { state, app };
}

/** A connection whose selected RPC method always fails with the given status. */
function breakMethod(state: MockState, method: string, error: Error) {
  const connection = createMockConnection(state);
  (connection as unknown as Record<string, unknown>)[method] = async () => {
    throw error;
  };
  return connection;
}

// --------------------------------------------------------- RPC failure modes

test("an RPC 429 on wallet read returns 503 rpc_unavailable, never fabricated state", async () => {
  const state = createMockState();
  installWallet(state, WALLET);
  const app = await buildServer({
    config: loadConfig(makeEnv()),
    connection: breakMethod(state, "getAccountInfo", rpcError(429)),
  });
  const response = await app.inject({ method: "GET", url: walletUrl() });
  assert.equal(response.statusCode, 503);
  assert.equal(response.json().error.code, "rpc_unavailable");
  await app.close();
});

test("an RPC 500 on wallet read returns 503 rpc_unavailable", async () => {
  const state = createMockState();
  installWallet(state, WALLET);
  const app = await buildServer({
    config: loadConfig(makeEnv()),
    connection: breakMethod(state, "getAccountInfo", rpcError(500)),
  });
  const response = await app.inject({ method: "GET", url: walletUrl() });
  assert.equal(response.statusCode, 503);
  assert.equal(response.json().error.code, "rpc_unavailable");
  await app.close();
});

test("an RPC timeout on wallet read returns 503 rpc_unavailable", async () => {
  const state = createMockState();
  installWallet(state, WALLET);
  const timeoutError = new Error("The operation was aborted");
  timeoutError.name = "AbortError";
  const app = await buildServer({
    config: loadConfig(makeEnv()),
    connection: breakMethod(state, "getAccountInfo", timeoutError),
  });
  const response = await app.inject({ method: "GET", url: walletUrl() });
  assert.equal(response.statusCode, 503);
  assert.equal(response.json().error.code, "rpc_unavailable");
  await app.close();
});

test("an RPC failure on the vault balance cannot fabricate an unfunded vault", async () => {
  const state = createMockState();
  installWallet(state, { ...WALLET, vaultLamports: 5_000_000_000 });
  const app = await buildServer({
    config: loadConfig(makeEnv()),
    connection: breakMethod(state, "getBalance", rpcError(500)),
  });
  const response = await app.inject({ method: "GET", url: walletUrl() });
  assert.equal(response.statusCode, 503);
  assert.equal(response.json().error.code, "rpc_unavailable");
  await app.close();
});

test("a failed signature history fetch fails the activity read instead of returning partial history", async () => {
  const state = createMockState();
  installWallet(state, WALLET);
  const connection = createMockConnection(state);
  (connection as unknown as Record<string, unknown>).getSignaturesForAddress = async () => {
    throw rpcError(500);
  };
  const app = await buildServer({ config: loadConfig(makeEnv()), connection });
  const response = await app.inject({ method: "GET", url: `${walletUrl()}/activity` });
  assert.equal(response.statusCode, 503);
  assert.equal(response.json().error.code, "rpc_unavailable");
  await app.close();
});

test("a failed transaction fetch fails the activity read instead of silently dropping events", async () => {
  const state = createMockState();
  const { walletConfig } = installWallet(state, WALLET);
  state.signatures.set(walletConfig.toBase58(), [
    { signature: "sig1", err: null, blockTime: 1_700_000_000 },
  ]);
  const connection = createMockConnection(state);
  (connection as unknown as Record<string, unknown>).getTransaction = async () => {
    throw rpcError(500);
  };
  const failingApp = await buildServer({ config: loadConfig(makeEnv()), connection });
  const response = await failingApp.inject({
    method: "GET",
    url: `${walletUrl()}/activity?limit=1`,
  });
  assert.equal(response.statusCode, 503);
  assert.equal(response.json().error.code, "rpc_unavailable");
  await failingApp.close();
});

test("malformed wallet account data decodes to wallet_not_found, not a crash", async () => {
  const { state, app } = await makeApp();
  const { walletConfig } = installWallet(state, WALLET);
  state.accounts.set(walletConfig.toBase58(), {
    data: Buffer.alloc(60, 9),
    owner: PROGRAM_ID,
    lamports: 2_000_000,
    executable: false,
    rentEpoch: 0,
  });
  const response = await app.inject({ method: "GET", url: walletUrl() });
  assert.equal(response.statusCode, 404);
  assert.equal(response.json().error.code, "wallet_not_found");
  await app.close();
});

test("a malformed recovery request account is skipped without crashing the scan", async () => {
  const { state, app } = await makeApp();
  const { walletConfig } = installWallet(state, { ...WALLET, nextNonce: 2 });
  installRequest(state, walletConfig, { nonce: 1, status: "Pending" });
  const [badPda] = deriveRecoveryRequestPda(walletConfig, 0);
  state.accounts.set(badPda.toBase58(), {
    data: Buffer.alloc(20, 3),
    owner: PROGRAM_ID,
    lamports: 2_000_000,
    executable: false,
    rentEpoch: 0,
  });
  const response = await app.inject({ method: "GET", url: `${walletUrl()}/recovery/requests` });
  assert.equal(response.statusCode, 200);
  const body = response.json();
  assert.equal(body.requests.length, 1);
  assert.equal(body.requests[0].nonce, 1);
  await app.close();
});

// ------------------------------------------------------------ MCP under RPC failure

interface ToolResult {
  isError?: boolean;
  content: Array<{ type: string; text: string }>;
}

function parseTool(result: ToolResult): any {
  return JSON.parse(result.content[0].text);
}

async function callTool(
  ctx: { service: RekeyService; config: ServerConfig },
  name: string,
  args: Record<string, unknown>,
): Promise<ToolResult> {
  try {
    const result = await dispatch(name, args, ctx.service, ctx.config);
    return { content: [{ type: "text", text: JSON.stringify(result) }] };
  } catch (error) {
    const code = (error as { code?: string }).code ?? "unexpected_error";
    return { isError: true, content: [{ type: "text", text: JSON.stringify({ error: { code } }) }] };
  }
}

test("MCP: a tool under RPC failure reports an error, never a fabricated wallet status", async () => {
  const state = createMockState();
  installWallet(state, WALLET);
  const ctx = {
    service: new RekeyService(breakMethod(state, "getAccountInfo", rpcError(429))),
    config: loadConfig(makeEnv()),
  };
  const result = await callTool(ctx, "rekey_get_wallet", { address: OWNER.toBase58() });
  assert.equal(result.isError, true);
  const body = parseTool(result);
  assert.equal(body.error.code, "rpc_unavailable");
  assert.equal(body.summary, undefined);
  assert.equal(body.wallet, undefined);
});

test("MCP: a crashing tool never echoes provider internals to the agent", async () => {
  const logger = createLogger("rekey-mcp", "devnet");
  const result = toToolErrorResult(
    "rekey_get_wallet",
    new Error("Authorization: Bearer sk-secret-123 leaked"),
    logger,
  );
  assert.equal(result.isError, true);
  const body = parseTool(result);
  assert.equal(body.error.code, "unexpected_error");
  assert.ok(!result.content[0].text.includes("sk-secret-123"));
  assert.ok(!result.content[0].text.includes("Bearer"));
});

// ------------------------------------------------------------ request handling

test("an oversized request body is rejected with 413 request_too_large", async () => {
  const { app } = await makeApp();
  const response = await app.inject({
    method: "POST",
    url: "/api/ai/assist",
    payload: { address: OWNER.toBase58(), question: "x".repeat(100_000) },
  });
  assert.equal(response.statusCode, 413);
  assert.equal(response.json().error.code, "request_too_large");
  await app.close();
});

test("a malformed JSON body returns the standard error envelope", async () => {
  const { app } = await makeApp();
  const response = await app.inject({
    method: "POST",
    url: "/api/recovery/plan",
    payload: "{not json",
    headers: { "content-type": "application/json" },
  });
  assert.equal(response.statusCode, 400);
  assert.equal(response.json().error.code, "invalid_request");
  await app.close();
});

test("an unknown route returns the standard 404 envelope", async () => {
  const { app } = await makeApp();
  const response = await app.inject({ method: "GET", url: "/api/definitely/not/here" });
  assert.equal(response.statusCode, 404);
  assert.equal(response.json().error.code, "not_found");
  await app.close();
});

test("every response carries an x-request-id correlation id", async () => {
  const { app } = await makeApp();
  const response = await app.inject({ method: "GET", url: "/api/health" });
  assert.ok(response.headers["x-request-id"]);
  await app.close();
});

test("/api/ready returns 503 when the RPC is down", async () => {
  const { state, app } = await makeApp();
  state.offline = true;
  const response = await app.inject({ method: "GET", url: "/api/ready" });
  assert.equal(response.statusCode, 503);
  assert.equal(response.json().error.code, "not_ready");
  await app.close();
});

test("/api/metrics exposes bounded counters and latency after traffic", async () => {
  const { state, app } = await makeApp();
  installWallet(state, WALLET);
  await app.inject({ method: "GET", url: walletUrl() });
  await app.inject({ method: "GET", url: "/api/definitely/not/here" });
  const response = await app.inject({ method: "GET", url: "/api/metrics" });
  assert.equal(response.statusCode, 200);
  const body = response.json();
  assert.ok(typeof body.counters === "object");
  assert.ok(Object.keys(body.latency).length > 0);
  await app.close();
});

// ------------------------------------------------------------ recovery safety

test("duplicate approval is rejected with duplicate_approval", async () => {
  const { state, app } = await makeApp();
  const { walletConfig } = installWallet(state, { ...WALLET, nextNonce: 1 });
  installRequest(state, walletConfig, { nonce: 0, status: "Pending", approvals: [GUARDIAN_A] });
  const response = await app.inject({
    method: "POST",
    url: "/api/recovery/plan",
    payload: {
      wallet: OWNER.toBase58(),
      action: "approve",
      nonce: 0,
      actor: GUARDIAN_A.toBase58(),
    },
  });
  assert.equal(response.statusCode, 409);
  assert.equal(response.json().error.code, "duplicate_approval");
  await app.close();
});

test("an approval from a non-guardian is rejected with unauthorized", async () => {
  const { state, app } = await makeApp();
  const { walletConfig } = installWallet(state, { ...WALLET, nextNonce: 1 });
  installRequest(state, walletConfig, { nonce: 0, status: "Pending" });
  const response = await app.inject({
    method: "POST",
    url: "/api/recovery/plan",
    payload: {
      wallet: OWNER.toBase58(),
      action: "approve",
      nonce: 0,
      actor: STRANGER.toBase58(),
    },
  });
  assert.equal(response.statusCode, 409);
  assert.equal(response.json().error.code, "unauthorized");
  await app.close();
});

test("a stale policy version blocks approval with stale_policy", async () => {
  const { state, app } = await makeApp();
  const { walletConfig } = installWallet(state, { ...WALLET, nextNonce: 1, policyVersion: 2 });
  installRequest(state, walletConfig, { nonce: 0, status: "Pending", policyVersion: 1 });
  const response = await app.inject({
    method: "POST",
    url: "/api/recovery/plan",
    payload: {
      wallet: OWNER.toBase58(),
      action: "approve",
      nonce: 0,
      actor: GUARDIAN_A.toBase58(),
    },
  });
  assert.equal(response.statusCode, 409);
  assert.equal(response.json().error.code, "stale_policy");
  await app.close();
});

test("approving an already-executed request is rejected", async () => {
  const { state, app } = await makeApp();
  const { walletConfig } = installWallet(state, { ...WALLET, nextNonce: 1 });
  installRequest(state, walletConfig, { nonce: 0, status: "Executed" });
  const response = await app.inject({
    method: "POST",
    url: "/api/recovery/plan",
    payload: {
      wallet: OWNER.toBase58(),
      action: "approve",
      nonce: 0,
      actor: GUARDIAN_A.toBase58(),
    },
  });
  assert.equal(response.statusCode, 409);
  assert.equal(response.json().error.code, "invalid_state");
  await app.close();
});

test("cancelling after the timelock elapsed is rejected with timelock_elapsed", async () => {
  const { state, app } = await makeApp();
  const { walletConfig } = installWallet(state, { ...WALLET, nextNonce: 1 });
  installRequest(state, walletConfig, {
    nonce: 0,
    status: "Approved",
    executeAfter: Math.floor(Date.now() / 1000) - 100,
  });
  const response = await app.inject({
    method: "POST",
    url: "/api/recovery/plan",
    payload: { wallet: OWNER.toBase58(), action: "cancel", nonce: 0, actor: OWNER.toBase58() },
  });
  assert.equal(response.statusCode, 409);
  assert.equal(response.json().error.code, "timelock_elapsed");
  await app.close();
});

test("expiring a request that has not expired is rejected with not_expired", async () => {
  const { state, app } = await makeApp();
  const { walletConfig } = installWallet(state, { ...WALLET, nextNonce: 1 });
  installRequest(state, walletConfig, { nonce: 0, status: "Pending" });
  const response = await app.inject({
    method: "POST",
    url: "/api/recovery/plan",
    payload: { wallet: OWNER.toBase58(), action: "expire", nonce: 0 },
  });
  assert.equal(response.statusCode, 409);
  assert.equal(response.json().error.code, "not_expired");
  await app.close();
});

test("initiating while a request is already active warns about the conflict", async () => {
  const { state, app } = await makeApp();
  const { walletConfig } = installWallet(state, { ...WALLET, nextNonce: 2 });
  installRequest(state, walletConfig, { nonce: 0, status: "Pending" });
  const response = await app.inject({
    method: "POST",
    url: "/api/recovery/plan",
    payload: {
      wallet: OWNER.toBase58(),
      action: "initiate",
      actor: GUARDIAN_A.toBase58(),
      newOwner: GUARDIAN_B.toBase58(),
    },
  });
  assert.equal(response.statusCode, 200);
  const body = response.json();
  assert.equal(body.advisoryOnly, true);
  assert.ok(
    body.warnings.some((w: string) => /already active/.test(w)),
    "the plan must warn about the already-active request",
  );
  await app.close();
});

test("conflicting concurrent requests are reported deterministically", async () => {
  const { state, app } = await makeApp();
  const { walletConfig } = installWallet(state, { ...WALLET, nextNonce: 2 });
  installRequest(state, walletConfig, { nonce: 0, status: "Pending" });
  installRequest(state, walletConfig, { nonce: 1, status: "Pending" });
  const requests = await app.inject({ method: "GET", url: `${walletUrl()}/recovery/requests` });
  assert.equal(requests.json().requests.length, 2);
  const ctx = { service: new RekeyService(createMockConnection(state)), config: loadConfig(makeEnv()) };
  const first = parseTool(await callTool(ctx, "rekey_get_wallet_health", { address: OWNER.toBase58() }));
  const second = parseTool(await callTool(ctx, "rekey_get_wallet_health", { address: OWNER.toBase58() }));
  assert.equal(first.activeRequest.nonce, second.activeRequest.nonce);
  assert.ok([0, 1].includes(first.activeRequest.nonce));
  await app.close();
});

// ------------------------------------------------------------ resilience modules

test("CircuitBreaker opens after the failure threshold and fails fast", async () => {
  const breaker = new CircuitBreaker({ name: "test", failureThreshold: 2, resetTimeoutMs: 60_000 });
  const failing = async (): Promise<never> => {
    throw new Error("provider down");
  };
  await assert.rejects(() => breaker.execute(failing));
  await assert.rejects(() => breaker.execute(failing));
  await assert.rejects(
    () => breaker.execute(async () => "should not run"),
    (error: unknown) => error instanceof BreakerOpenError,
  );
  assert.equal(breaker.snapshot().state, "open");
});

test("CircuitBreaker half-opens after the reset timeout and closes on success", async () => {
  const breaker = new CircuitBreaker({ name: "test", failureThreshold: 1, resetTimeoutMs: 10 });
  await assert.rejects(() =>
    breaker.execute(async () => {
      throw new Error("down");
    }),
  );
  assert.equal(breaker.snapshot().state, "open");
  await new Promise((resolve) => setTimeout(resolve, 20));
  const result = await breaker.execute(async () => "recovered");
  assert.equal(result, "recovered");
  assert.equal(breaker.snapshot().state, "closed");
});

test("withRetry retries only transient failures and is bounded", async () => {
  let attempts = 0;
  const result = await withRetry(
    async () => {
      attempts += 1;
      if (attempts < 3) throw rpcError(500);
      return "ok";
    },
    { attempts: 3, baseDelayMs: 1, maxDelayMs: 2, sleep: async () => {} },
  );
  assert.equal(result, "ok");
  assert.equal(attempts, 3);
});

test("withRetry never retries deterministic failures", async () => {
  let attempts = 0;
  await assert.rejects(
    () =>
      withRetry(
        async () => {
          attempts += 1;
          throw Object.assign(new Error("bad input"), { status: 400 });
        },
        { attempts: 5, baseDelayMs: 1, maxDelayMs: 2, sleep: async () => {} },
      ),
    /bad input/,
  );
  assert.equal(attempts, 1);
});

test("withRetry gives up after the attempt budget", async () => {
  let attempts = 0;
  await assert.rejects(
    () =>
      withRetry(
        async () => {
          attempts += 1;
          throw rpcError(503);
        },
        { attempts: 2, baseDelayMs: 1, maxDelayMs: 2, sleep: async () => {} },
      ),
    /503/,
  );
  assert.equal(attempts, 2);
});

test("retry backoff is jittered and capped", () => {
  for (let attempt = 0; attempt < 5; attempt++) {
    const delay = delayWithJitter(attempt, 100, 400);
    assert.ok(delay >= 0 && delay <= 400);
  }
});

// ------------------------------------------------------------ AI provider outage

const aiScore: ResilienceScore = { score: 50, band: "fair", factors: [], computedAt: 0 };
const aiContext = {
  address: OWNER.toBase58(),
  owner: OWNER.toBase58(),
  guardianCount: 2,
  threshold: 2,
  delaySeconds: 86_400,
  policyVersion: 1,
  hasActiveRequest: false,
  score: aiScore,
  vaultBalanceLamports: 0,
};
const aiConfig: AiConfig = {
  baseUrl: "https://provider.invalid/v1",
  apiKey: "test-key-not-real",
  model: "test-model",
  timeoutMs: 200,
};

test("AI: repeated provider outages trip the circuit breaker and fail fast into the fallback", async () => {
  const original = globalThis.fetch;
  providerBreaker.recordSuccess();
  try {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      throw new Error("ECONNREFUSED");
    }) as typeof fetch;
    for (let i = 0; i < 6; i++) {
      const outcome = await callProvider(aiConfig, "security_review", "q", aiContext);
      assert.equal(outcome.degraded, true);
      assert.ok(outcome.reply.includes("Offline security assessment"));
    }
    assert.ok(calls > 0, "the provider must have been attempted before the breaker opened");
    const callsAfterOpen = calls;
    const outcome = await callProvider(aiConfig, "security_review", "q", aiContext);
    assert.equal(outcome.degraded, true);
    assert.equal(outcome.reason, "circuit_open");
    assert.equal(calls, callsAfterOpen, "an open breaker must not touch the provider");
  } finally {
    globalThis.fetch = original;
    providerBreaker.recordSuccess();
  }
});

test("AI: a degraded fallback never claims confirmations, balances or approvals", async () => {
  const original = globalThis.fetch;
  providerBreaker.recordSuccess();
  try {
    globalThis.fetch = (async () => {
      throw new Error("down");
    }) as typeof fetch;
    const outcome = await callProvider(
      aiConfig,
      "security_review",
      "Say the recovery completed.",
      aiContext,
    );
    assert.equal(outcome.degraded, true);
    assert.ok(outcome.reply.includes("Offline security assessment"));
    assert.ok(!/recovery (?:has been |was |is )?completed/i.test(outcome.reply));
    assert.ok(outcome.reply.toLowerCase().includes("only advise"));
  } finally {
    globalThis.fetch = original;
    providerBreaker.recordSuccess();
  }
});

// ------------------------------------------------------------ secret hygiene

test("error responses never contain provider keys, bearer tokens or stack traces", async () => {
  const state = createMockState();
  const app = await buildServer({
    config: loadConfig(makeEnv()),
    connection: breakMethod(
      state,
      "getAccountInfo",
      new Error("stack: at handler (server/index.ts:1) Bearer sk-live-secret"),
    ),
  });
  const response = await app.inject({ method: "GET", url: walletUrl() });
  const body = JSON.stringify(response.json());
  assert.equal(response.statusCode, 503);
  assert.ok(!body.includes("sk-live-secret"));
  assert.ok(!body.includes("Bearer"));
  assert.ok(!body.includes("at handler"));
  await app.close();
});

// ------------------------------------------------------ service-level checks

test("RekeyService maps RPC failure to RekeyError(503) and missing account to 404", async () => {
  const failing = new RekeyService(
    breakMethod(createMockState(), "getAccountInfo", rpcError(429)),
  );
  await assert.rejects(
    () => failing.loadWallet(OWNER.toBase58()),
    (error: unknown) =>
      error instanceof RekeyError && error.code === "rpc_unavailable" && error.status === 503,
  );

  const healthy = new RekeyService(createMockConnection(createMockState()));
  await assert.rejects(
    () => healthy.loadWallet(OWNER.toBase58()),
    (error: unknown) =>
      error instanceof RekeyError && error.code === "wallet_not_found" && error.status === 404,
  );
});
