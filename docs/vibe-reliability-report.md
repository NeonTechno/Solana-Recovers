# Backend reliability and integration report (V-1 .. V-4)

Branch: fix/backend-reliability-v1-v4 (base: main at 36d490f, which already
contains PR #15 feature/backend-mcp-ai). PR #14 (feature/backend-integration)
was inspected and deliberately not duplicated; it is an earlier, unmerged draft
of the same server work.

## V-1 - Request visibility (fixed)

- server/services/rekey.ts loadRequests previously loaded nonces 0..63 only.
  Once a wallet had more than 64 requests, the newest requests - including
  active ones - fell off the end and were hidden.
- Now: requests are scanned newest first in batches of 100 via
  Connection.getMultipleAccountsInfo (one RPC round trip per 100 nonces
  instead of one per nonce). The scan keeps going until a full window of 64
  settled requests has been collected and the last scanned batch contained no
  active (Pending/Approved) request, so recent and active requests can never
  be hidden.
- Abuse bound: MAX_SCAN_REQUESTS = 1024 server-side. Recommended on-chain
  control (NOT implemented; the Anchor program is out of scope for this
  task): cap concurrently Pending recovery requests per wallet (e.g. 8) in
  the program, and let settled request PDAs be closed/reclaimed for rent.
- Regression tests: 70 requests with an active request at nonce 69 (visible,
  first), an active request at nonce 0 with 70 requests (never hidden), and a
  150-request flood proving bounded scanning.

## V-2 - API hardening (fixed)

- Rate limiting: per-IP sliding-window limits, no new dependencies.
  /api/ai/assist 10/min (paid external provider), /api/recovery/plan 30/min,
  everything else 120/min. Configurable via REKEY_RATE_LIMIT_{RPM,AI_RPM,
  PLAN_RPM}. Exceeding a limit returns 429 rate_limited.
- Health checks are cached for 30s: the previous handler called the RPC and,
  when configured, an authenticated AI-provider endpoint on EVERY poll.
- Activity retrieval: signature history for all relevant PDAs is fetched in
  parallel (Promise.allSettled), and transactions are fetched with a bounded
  parallel batch. Account reads are batched 100-at-a-time via
  getMultipleAccountsInfo (supported by the RPC).
- CORS: explicit allowlist from REKEY_CORS_ORIGINS. Unknown origins get 403
  origin_not_allowed. Authentication: endpoints remain read-only and public;
  the mutating surface is the user's own wallet signature, which no API
  credential should ever hold. IP allowlisting belongs at the proxy layer.

## V-3 - Deployment connectivity (fixed)

- src/api/client.ts no longer hardcodes http://localhost:8787. Resolution:
  VITE_API_BASE_URL, then dev fallback localhost:8787, then same-origin in
  production builds. Development defaults are unchanged.
- render.yaml now deploys the API as a web service (health check /api/health,
  secrets via sync: false) alongside the static site, and wires
  VITE_API_BASE_URL and REKEY_CORS_ORIGINS so the settings agree.
- Never deploy to Mainnet: REKEY_ENV stays devnet and assertMainnetBlocked is
  unchanged.

## V-4 - Event decoding (improved)

- Anchor event payloads are now matched against real event discriminators
  (first 8 bytes of sha256("event:<Name>")). A match is returned with
  verified: true (new OPTIONAL field on ActivityEvent).
- The log-line heuristic remains only as a fallback and is returned with
  verified: false and an "Inferred from program logs (unverified):" prefix,
  so clients always distinguish verified on-chain data from inferred
  activity.
- Real account/event fixtures: the mock connection builds genuine
  Anchor-layout account buffers; the new tests add real event-discriminator
  payloads as fixtures.
- API contract note for Gemini (UI): ActivityEvent gains an OPTIONAL
  verified?: boolean. No existing field changed; no breaking change. Render
  inferred events (verified: false) with a visible "unverified" marker.

## AI assistant (hardened)

- Deterministic fallback preserved (all degradation reasons unchanged).
- Every reply (provider or fallback) passes safeguardReply: claims that a
  transaction was executed/confirmed or a recovery approved/authorized are
  rewritten to the honest on-chain limitation; self-action claims ("I have
  approved...") are rewritten; output is length-capped; every reply carries a
  non-authoritative label.
- The assistant never sees or returns credentials: the key stays server-side
  and is never echoed by any endpoint. .env.example keeps placeholders only.

## MCP Gateway

- All tools remain strictly read-only.
- Added rekey_preflight_action (the missing simulation tool): validates an
  action against live chain state and returns the unsigned advisoryOnly plan.
  Signing always stays with the user's own wallet - the gateway cannot and
  will never sign.
- Added rekey_get_service_readiness: cluster, RPC reachability and actual
  program deployment (the readiness signal rekey_get_health lacked).
- Tool descriptions now name the initial-owner lookup key, the advisory-only
  nature of plans and the read-only guarantee, matching the ReKey product
  brief. Any future transaction-proposal tool MUST return only an unsigned
  plan and require explicit user-wallet signing; the AI must never hold
  unilateral signing authority.

## Rewards (corrected)

- False Proof of Life fixed: funding is now measured as vault balance
  strictly above the rent-exempt minimum, so a freshly initialized,
  rent-funded vault no longer earns the reward.
- Unreachable bands fixed: normalizing by factor COUNT capped the best
  possible score at 80, making "resilient" (>= 85) unreachable. Scores now
  normalize against the theoretical best (+3.6) / worst (-2.5) raw impact,
  so all five bands are reachable and 100 is attainable.
- Fault tolerance corrected: the guardian factor now scores
  threshold >= guardianCount sets negatively (a single lost key can make
  recovery impossible) instead of awarding +1 to any 4+ set.
- Unsupported claims removed: the policy_age factor (built on a nonexistent
  on-chain timestamp) is replaced by a verifiable policyVersion > 1
  freshness signal; the hardcoded "Steady Hand" streak reward is removed and
  streakDays is deprecated (always 0).
- Verifiable event-ledger design (recommended before ANY accumulating
  rewards): emit Anchor events for every policy/recovery/vault action; an
  indexer derives an append-only, event-sourced ledger keyed by (wallet,
  event id, signature); rewards are computed as pure functions of that
  ledger and are therefore reproducible and auditable. Nothing accumulating
  is implemented until that ledger exists.
- Guardian trust: arbitrary self-generated guardian keys should not count as
  meaningful trust. Recommended (program change, out of scope): require a
  guardian opt-in signature (the guardian key signs a one-time attestation
  PDA) before it counts toward threshold or rewards. Until then,
  guardian-count rewards measure configuration, not trust.

## Verification

Commands (run in CI on this branch; also runnable locally):

- cd server && npm ci && npm run typecheck - strict TypeScript, clean.
- cd server && npm test - full suite: the 61 pre-existing tests plus the new
  regression tests in server/test/regression-v1-v4.test.ts and the updated
  rewards/MCP suites.
- npm audit --audit-level=high (root and server) - no new dependencies were
  added, so the pre-existing 4 moderate transitive advisories (web3.js chain,
  documented in docs/security-model.md) are unchanged; 0 high / 0 critical.
- npm run build - frontend typecheck + vite build with the new API base URL
  resolution.

Safety: no changes to the Anchor program, no custody changes, no secrets
committed, no Mainnet deployment, no direct changes to main.
