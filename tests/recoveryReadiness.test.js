import assert from "node:assert/strict";
import test from "node:test";
import { buildRecoveryReadiness } from "../src/recoveryReadiness.ts";

const policy = { guardians: [{ address: "guardian-a" }, { address: "guardian-b" }], threshold: 2, delaySeconds: 86_400 };

test("readiness counts only wallet connection and verified policy requirements", () => {
  const result = buildRecoveryReadiness(true, policy, "configured");
  assert.equal(result.completed, 4);
  assert.equal(result.percent, 100);
  assert.equal(result.headline, "Your recovery setup is configured");
  assert.ok(result.checks.every(step => step.status === "complete"));
});

test("a connected ordinary wallet is not presented as a configured ReKey wallet", () => {
  const result = buildRecoveryReadiness(true, null, "not_configured");
  assert.equal(result.completed, 1);
  assert.equal(result.percent, 25);
  assert.equal(result.checks[1].status, "incomplete");
  assert.match(result.description, /not automatically a ReKey smart wallet/);
});

test("invalid guardian thresholds and missing delays remain incomplete", () => {
  const result = buildRecoveryReadiness(true, { ...policy, threshold: 3, delaySeconds: 0 }, "configured");
  assert.equal(result.checks[2].status, "incomplete");
  assert.equal(result.checks[3].status, "incomplete");
  assert.equal(result.completed, 2);
});

test("API outages are shown as unknown instead of falsely marking policy steps incomplete", () => {
  const result = buildRecoveryReadiness(true, null, "unavailable");
  assert.equal(result.completed, 1);
  assert.equal(result.checks[1].status, "unavailable");
  assert.equal(result.checks[2].status, "unavailable");
  assert.match(result.description, /unknown status/);
});

test("pending API checks do not imply a missing recovery policy", () => {
  const result = buildRecoveryReadiness(true, null, "loading");
  assert.equal(result.checks[1].status, "loading");
  assert.match(result.headline, /Checking/);
});
