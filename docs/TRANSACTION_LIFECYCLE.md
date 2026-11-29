# ReKey Transaction & Recovery Request Lifecycle

This document describes the recovery request lifecycle as enforced by the
Anchor program and mirrored by the backend plan/summary logic. The backend
never decides custody: it validates, explains, and proposes — the program
enforces.

## Recovery request states

`RecoveryStatus` (`shared/types.ts`): `Pending`, `Approved`, `Cancelled`,
`Executed`, `Expired`.

```
            initiate              threshold reached
  (none) ───────────► Pending ───────────────────► Approved ──execute──► Executed
                        │  │                         │
             cancel ────┘  │ expiry window passes   │ expiry window passes
                 ▼         ▼                        ▼
             Cancelled    Expired                 Expired
```

- **Pending** — created by the owner via `initiate`. One active request per
  wallet; the program rejects a second active initiation (the backend also
  surfaces a conflict warning in `buildPlan` when an active request exists).
- **Approved** — guardians have signed and the threshold is reached. The
  timelock (`delaySeconds`) must still elapse before execution.
- **Executed** — ownership transferred to `newOwner`. Terminal. Further
  approvals or executions are rejected (`invalid_state`).
- **Cancelled** — the owner cancelled the request. Terminal.
- **Expired** — the request passed its expiry window. Terminal.

## State-transition guards enforced by the program

| Attempt | Guard | Backend error code |
| --- | --- | --- |
| Approve by non-guardian | guardian set membership | `unauthorized` |
| Second approval by same guardian | duplicate approval check | `duplicate_approval` |
| Approve a non-Pending request | status check | `invalid_state` |
| Approve with an outdated policy version | policy-version match | `stale_policy` |
| Approve/expiry on unknown nonce | request PDA lookup | `request_not_found` |
| Execute before `execute_after` | timelock check | `timelock_elapsed` (canonical: not yet executable) |
| Expire a request whose window has not passed | expiry check | `not_expired` |
| Execute when approvals < threshold | threshold check | `threshold_not_reached` |
| Initiate with `newOwner == owner` | same-owner check | `same_owner` |
| Threshold ≥ guardian count | configuration check | `invalid_threshold` |

Policy changes bump `policyVersion`; requests created under an older
version become `stale_policy` on approval and cannot be advanced.

## Backend responsibilities (plan construction)

`POST /api/recovery/plan` (`buildPlan` in `server/services/rekey.ts`)
validates the request against live chain state and returns an
`advisoryOnly: true` unsigned proposal plus warnings. It:

- validates the wallet/actor/recipient addresses (`invalid_address`);
- verifies the wallet account exists (`wallet_not_found`);
- verifies the request exists and loads it directly by PDA
  (`request_not_found`, `invalid_nonce`);
- checks deterministic guards above and returns 4xx/409 codes — it never
  guesses what the program might do;
- warns on a conflicting active request (duplicate initiation) instead of
  silently proposing a doomed transaction.

## Submission and confirmation rules

- The backend and MCP never sign or broadcast. Wallet signing is
  user-controlled; the API returns unsigned proposals only.
- No automatic retries for state-changing instructions: submission outcomes
  are unknown until reconciled on-chain, and a retry could double-apply.
  A deterministic program error (`RekeyError` 4xx/409) is final.
- Read-only calls (RPC fetches) may retry on 429/5xx with bounded,
  jittered, exponential backoff (`server/resilience/retry.ts`).
- A confirmation timeout is not a rollback: the transaction may still land.
  The UI must present "unknown — check the explorer" rather than failure or
  success until chain state is reconciled.

## Events and history

Activity is built from confirmed signatures/transactions of the wallet
config PDA, vault PDA, and request PDAs. Event decoding is heuristic and
labelled advisory: uncertain interpretations are never presented as
confirmed protocol facts. If any part of the history fetch fails, the whole
activity read fails with 503 `rpc_unavailable` — a partial history is never
shown as complete.
