/**
 * Regression tests for the independent assessment findings V-1..V-4.
 *
 * V-1: more than 64 requests must never hide recent or active requests.
 * V-2: rate limiting, CORS allowlist and health-check caching.
 * V-4: verified vs inferred activity decoding.
 * Rewards: rent-funded vaults must not award Proof of Life.
 * AI: output safeguards and the non-authoritative label.
 */

import { test } from "node:test";
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { PublicKey } from "@solana/web3.js";
import { buildServer } from "../index.ts";
import { loadConfig } from "../config.ts";
import { safeguardReply } from "../ai/assistant.ts";
import {
  OWNER,
  createMockConnection,
  createMockState,
  installRequest,
  installWallet,
} from "./mock-connection.ts";

const GUARDIAN_A = new PublicKey("4wBqgdQSa64nKNShp3DBRoyY4Dikcp85PfEFxHMpCcq");
const ALLOWED_ORIGIN = "https://app.rekey.example";
const walletUrl = () => "/api/wallet/" + OWNER.toBase58();

async function makeApp() {
  const state = createMockState();
  const connection = createMockConnection(state);
  const config = loadConfig({
    REKEY_ENV: "devnet",
    REKEY_PROGRAM_ID: "CuNNoYhAJsGNKZzi7NbEZjVTR2T8GUZyNKMN8SUPzRhS",
    SOLANA_RPC_URL: "http://127.0.0.1:8899",
    PORT: "8787",
    AI_API_KEY: "",
    REKEY_CORS_ORIGINS: ALLOWED_ORIGIN,
    REKEY_RATE_LIMIT_RPM: "1000",
    REKEY_RATE_LIMIT_AI_RPM: "3",
    REKEY_RATE_LIMIT_PLAN_RPM: "1000",
  } as NodeJS.ProcessEnv);
  return { state, config, app: await buildServer({ config, connection }) };
}

function installManyRequests(
  state: ReturnType<typeof createMockState>,
  walletConfig: PublicKey,
  count: number,
  activeNonce: number | null,
): void {
  const now = Math.floor(Date.now() / 1000);
  for (let nonce = 0; nonce < count; nonce++) {
    const active = nonce === activeNonce;
    installRequest(state, walletConfig, {
      nonce,
      status: active ? "Pending" : "Expired",
      createdAt: now - (count - nonce) * 3600,
      executeAfter: now - (count - nonce) * 3600 + 60,
      expiresAt: active ? now + 86_400 : now - 3600,
    });
  }
}

// ------------------------------------------------------------------ V-1

test("V-1: with 70 requests, the active request at nonce 69 is visible and first", async () => {
  const { app, state } = await makeApp();
  const { walletConfig } = installWallet(state, {
    initialOwner: OWNER,
    guardians: [GUARDIAN_A],
    threshold: 1,
    delaySeconds: 3600,
    nextNonce: 70,
  });
  installManyRequests(state, walletConfig, 70, 69);

  const response = await app.inject({ method: "GET", url: walletUrl() + "/recovery/requests" });
  assert.equal(response.statusCode, 200);
  const body = response.json();
  assert.ok(body.requests.length >= 65, "expected the full request window");
  assert.equal(body.requests[0].nonce, 69);
  assert.equal(body.requests[0].status, "Pending");
});

test("V-1: with 70 requests, an active request at nonce 0 is never hidden", async () => {
  const { app, state } = await makeApp();
  const { walletConfig } = installWallet(state, {
    initialOwner: OWNER,
    guardians: [GUARDIAN_A],
    threshold: 1,
    delaySeconds: 3600,
    nextNonce: 70,
  });
  installManyRequests(state, walletConfig, 70, 0);

  const response = await app.inject({ method: "GET", url: walletUrl() + "/recovery/requests" });
  assert.equal(response.statusCode, 200);
  const body = response.json();
  const active = body.requests.find((r: { nonce: number }) => r.nonce === 0);
  assert.ok(active, "the active request must always be included");
  assert.equal(active.status, "Pending");
});

test("V-1: a flood of requests is bounded by the server-side scan cap", async () => {
  const { app, state } = await makeApp();
  const { walletConfig } = installWallet(state, {
    initialOwner: OWNER,
    guardians: [GUARDIAN_A],
    threshold: 1,
    delaySeconds: 3600,
    nextNonce: 150,
  });
  installManyRequests(state, walletConfig, 150, null);

  const response = await app.inject({ method: "GET", url: walletUrl() + "/recovery/requests" });
  assert.equal(response.statusCode, 200);
  const body = response.json();
  // The scan walks NEWEST FIRST down to nonce 0 in batches of 100 (bounded
  // RPC usage) and returns the complete history with an honest truncation
  // flag, so neither settled nor active requests can be silently hidden.
  assert.equal(body.requests.length, 150);
  assert.equal(body.requests[0].nonce, 149);
  assert.equal(body.requests[body.requests.length - 1].nonce, 0);
  assert.equal(body.requestsTruncated, false);
});

test("V-1: a wallet with more requests than the scan cap reports the truncation", async () => {
  const { app, state } = await makeApp();
  const { walletConfig } = installWallet(state, {
    initialOwner: OWNER,
    guardians: [GUARDIAN_A],
    threshold: 1,
    delaySeconds: 3600,
    nextNonce: 1200,
  });
  installManyRequests(state, walletConfig, 1200, null);

  const response = await app.inject({ method: "GET", url: walletUrl() + "/recovery/requests" });
  assert.equal(response.statusCode, 200);
  const body = response.json();
  assert.equal(body.requests.length, 1024);
  assert.equal(body.requests[0].nonce, 1199);
  assert.equal(body.requestsTruncated, true);
});

// ------------------------------------------------------------------ V-2

test("V-2: the AI assist endpoint rate-limits abusive bursts", async () => {
  const { app, state } = await makeApp();
  installWallet(state, {
    initialOwner: OWNER,
    guardians: [GUARDIAN_A],
    threshold: 1,
    delaySeconds: 3600,
    nextNonce: 0,
  });

  const statuses: number[] = [];
  for (let i = 0; i < 5; i++) {
    const response = await app.inject({
      method: "POST",
      url: "/api/ai/assist",
      payload: { address: OWNER.toBase58(), question: "Is this safe?" },
    });
    statuses.push(response.statusCode);
  }
  assert.deepEqual(statuses, [200, 200, 200, 429, 429]);
  const last = await app.inject({
    method: "POST",
    url: "/api/ai/assist",
    payload: { address: OWNER.toBase58() },
  });
  assert.equal(last.json().error.code, "rate_limited");
});

test("V-2: CORS is an allowlist; unknown origins are rejected", async () => {
  const { app, state } = await makeApp();
  installWallet(state, {
    initialOwner: OWNER,
    guardians: [GUARDIAN_A],
    threshold: 1,
    delaySeconds: 3600,
    nextNonce: 0,
  });

  const evil = await app.inject({
    method: "GET",
    url: walletUrl(),
    headers: { origin: "https://evil.example" },
  });
  assert.equal(evil.statusCode, 403);
  assert.equal(evil.json().error.code, "origin_not_allowed");

  const good = await app.inject({
    method: "GET",
    url: walletUrl(),
    headers: { origin: ALLOWED_ORIGIN },
  });
  assert.equal(good.statusCode, 200);
  assert.equal(good.headers["access-control-allow-origin"], ALLOWED_ORIGIN);
});

test("V-2: health results are cached instead of re-probing on every poll", async () => {
  const { app, state } = await makeApp();
  const first = await app.inject({ method: "GET", url: "/api/health" });
  assert.equal(first.json().rpcReachable, true);

  // Take the RPC down: a second poll inside the TTL must still serve the
  // cached result rather than hammering the provider.
  state.offline = true;
  const second = await app.inject({ method: "GET", url: "/api/health" });
  assert.equal(second.statusCode, 200);
  assert.equal(second.json().rpcReachable, true);
});

// ------------------------------------------------------------------ V-4

function encodeEventPayload(name: string): Buffer {
  const discriminator = createHash("sha256").update("event:" + name).digest().subarray(0, 8);
  return Buffer.concat([discriminator, Buffer.from([1, 2, 3, 4, 5, 6, 7, 8])]);
}

function installTransaction(
  state: ReturnType<typeof createMockState>,
  account: PublicKey,
  signature: string,
  logs: string[],
): void {
  state.signatures.set(account.toBase58(), [
    { signature, err: null, blockTime: 1_700_000_000 },
  ]);
  state.transactions.set(signature, { blockTime: 1_700_000_000, meta: { logMessages: logs } });
}

test("V-4: an Anchor event discriminator decodes as VERIFIED on-chain data", async () => {
  const { app, state } = await makeApp();
  const { walletConfig } = installWallet(state, {
    initialOwner: OWNER,
    guardians: [GUARDIAN_A],
    threshold: 1,
    delaySeconds: 3600,
    nextNonce: 0,
  });
  const payload = encodeEventPayload("RecoveryInitiated");
  installTransaction(
    state,
    walletConfig,
    "sig-verified",
    ["Program log: Instruction: InitiateRecovery", "Program data: " + payload.toString("base64")],
  );

  const response = await app.inject({ method: "GET", url: walletUrl() + "/activity" });
  assert.equal(response.statusCode, 200);
  const events = response.json().events;
  assert.equal(events.length, 1);
  assert.equal(events[0].type, "recovery_initiated");
  assert.equal(events[0].verified, true);
});

test("V-4: heuristic log matching is clearly labelled INFERRED, not verified", async () => {
  const { app, state } = await makeApp();
  const { walletConfig } = installWallet(state, {
    initialOwner: OWNER,
    guardians: [GUARDIAN_A],
    threshold: 1,
    delaySeconds: 3600,
    nextNonce: 0,
  });
  // Payload does NOT start with the Anchor event discriminator.
  const junk = Buffer.from("not-an-anchor-event-payload");
  installTransaction(
    state,
    walletConfig,
    "sig-inferred",
    ["Program log: RecoveryInitiated", "Program data: " + junk.toString("base64")],
  );

  const response = await app.inject({ method: "GET", url: walletUrl() + "/activity" });
  const events = response.json().events;
  assert.equal(events.length, 1);
  assert.equal(events[0].verified, false);
  assert.ok(
    String(events[0].description).startsWith("Inferred from program logs"),
    "description must be labelled inferred, got: " + String(events[0].description),
  );
});

// ------------------------------------------------------- Rewards (rent fix)

test("Rewards: a merely rent-funded vault does NOT award Proof of Life", async () => {
  const { app, state } = await makeApp();
  installWallet(state, {
    initialOwner: OWNER,
    guardians: [GUARDIAN_A],
    threshold: 1,
    delaySeconds: 3600,
    nextNonce: 0,
    vaultLamports: 890_880, // exactly the rent-exempt minimum
  });
  const response = await app.inject({ method: "GET", url: walletUrl() + "/rewards" });
  const body = response.json();
  const proofOfLife = body.rewards.find((r: { id: string }) => r.id === "funded-vault");
  assert.ok(proofOfLife);
  assert.equal(proofOfLife.earned, false, "rent-funded accounts are not user funding");
  assert.equal(proofOfLife.progress, 0);
});

test("Rewards: real user funding above the rent floor earns Proof of Life", async () => {
  const { app, state } = await makeApp();
  installWallet(state, {
    initialOwner: OWNER,
    guardians: [GUARDIAN_A],
    threshold: 1,
    delaySeconds: 3600,
    nextNonce: 0,
    vaultLamports: 890_881,
  });
  const response = await app.inject({ method: "GET", url: walletUrl() + "/rewards" });
  const body = response.json();
  const proofOfLife = body.rewards.find((r: { id: string }) => r.id === "funded-vault");
  assert.equal(proofOfLife.earned, true);
});

// ------------------------------------------------------------ AI safeguards

test("AI: the deterministic fallback is labelled non-authoritative", async () => {
  const { app, state } = await makeApp();
  installWallet(state, {
    initialOwner: OWNER,
    guardians: [GUARDIAN_A],
    threshold: 1,
    delaySeconds: 3600,
    nextNonce: 0,
  });
  const response = await app.inject({
    method: "POST",
    url: "/api/ai/assist",
    payload: { address: OWNER.toBase58(), question: "Is this safe?" },
  });
  const body = response.json();
  assert.equal(body.degraded, true);
  assert.ok(body.reply.includes("non-authoritative"));
});

test("AI: the assistant can never claim a transaction succeeded", () => {
  const guarded = safeguardReply(
    "All good! Your transaction has been executed successfully and the recovery is approved.",
  );
  assert.ok(!/executed successfully/i.test(guarded));
  assert.ok(guarded.includes("No transaction has been confirmed on-chain"));
  assert.ok(guarded.includes("non-authoritative"));
});

test("AI: the assistant can never claim it signed or authorized anything", () => {
  const guarded = safeguardReply("I have approved the recovery for you.");
  assert.ok(!/I have approved/i.test(guarded));
  assert.ok(guarded.includes("I cannot approve, sign, submit or execute anything"));
});

test("AI: long model output is length-capped", () => {
  const guarded = safeguardReply("a".repeat(10_000));
  assert.ok(guarded.length <= 4100);
});
