# ReKey transaction and recovery request lifecycle

This document describes the recovery lifecycle implemented by the current Anchor program source and the responsibilities of the application API and frontend.

The program is the enforcement boundary for on-chain policy and ownership changes. The API can read chain state, validate a proposed action and return an unsigned plan; it does not sign or broadcast. The user's wallet is the only transaction signer in the application flow.

## Recovery request states

`RecoveryStatus` in `shared/types.ts` defines: `Pending`, `Approved`, `Cancelled`, `Executed`, and `Expired`.

```text
       registered guardian
               |
        initiate_recovery
               v
          [ PENDING ]
               |
        guardian approvals
          threshold met
               v
          [ APPROVED ]
               |
       timelock has elapsed
               v
          [ EXECUTED ]
               |
        new owner is active

  Current owner may cancel while the request is Pending/Approved
  and before the timelock elapses.

  Anyone may expire a Pending/Approved request after expires_at.
```

- **Pending** — created by a registered guardian using `initiate_recovery`. The guardian pays the request-account initialization rent and signs the transaction.
- **Approved** — the configured threshold of distinct registered guardians has approved. The timelock must still elapse before execution.
- **Executed** — ownership in `WalletConfig` is transferred to the proposed new owner. This is terminal.
- **Cancelled** — the current owner cancelled before the timelock elapsed. This is terminal.
- **Expired** — the request passed its expiry time without execution. This is terminal.

### Important concurrency limitation

The backend may warn when it observes an active request, but the current Anchor program does **not** enforce a one-active-request-per-wallet invariant. Each request is derived from the wallet's next nonce, so distinct request PDAs can exist concurrently. Do not describe the backend warning as an on-chain guard. Enforcing a single-active-request policy, if desired, requires an explicit program-state invariant and corresponding tests.

## State-transition guards in the program source

| Operation | Current program rule |
| --- | --- |
| Initiate recovery | Initiator must be a registered guardian; proposed owner must be non-default and differ from current owner. |
| Approve recovery | Signer must be a registered guardian; request must be Pending, unexpired and on the current policy version; duplicate approvals are rejected. |
| Execute recovery | Request must be Approved, threshold must be met, timelock must have elapsed, request must not be expired, and policy version must still match. |
| Cancel recovery | Current owner must sign; request must be Pending or Approved; cancellation must occur before `execute_after`. |
| Expire recovery | Anyone may call after `expires_at`; request must still be Pending or Approved. |
| Update policy | Current owner must sign; the policy version increments, making older requests stale. |
| Withdraw SOL | Current owner must sign; amount must be positive and the vault must retain its rent-exempt reserve. |

All timing comparisons are based on the Solana Clock sysvar in the program. Boundary conditions matter: execution is allowed at `now >= execute_after` and `now <= expires_at`; expiration is allowed only at `now > expires_at`; cancellation requires `now < execute_after`.

## Backend responsibilities: plan construction

`POST /api/recovery/plan` validates an action against the available chain state and returns an unsigned, advisory plan plus warnings.

The backend can:
- validate wallet, actor and recipient addresses;
- derive and read wallet, vault and recovery PDAs;
- inspect policy version, request state, approvals and timing;
- return stable error codes for deterministic invalid actions;
- identify an active request and warn that another initiation may conflict with the product's intended workflow;
- return the accounts and arguments needed to construct the unsigned transaction.

The backend cannot:
- sign a transaction;
- broadcast a transaction;
- approve a recovery;
- change wallet ownership;
- override program account constraints or state transitions.

A successful plan response means only that the API prepared a proposal. It is not a transaction confirmation or proof that the on-chain instruction will succeed.

## Frontend transaction review and submission

The intended user-controlled sequence is:

1. Request an unsigned plan from the API.
2. Construct the transaction using the program interface.
3. Simulate the unsigned transaction and show the result as advisory context.
4. Present the full action, accounts, destination, fee estimate and warnings.
5. Request an explicit signature from the connected wallet.
6. Simulate the signed transaction where supported.
7. Require a separate explicit user action to submit.
8. Confirm the signature and reconcile the resulting account/event state.

The AI assistant and MCP gateway are not part of the signing path. They cannot approve or submit a recovery.

## Submission, retries and confirmation

- Do not automatically retry state-changing instructions. A timeout may mean the transaction landed but confirmation was not observed.
- A confirmation timeout is not a rollback. Show an unknown/pending state and reconcile the signature and account state before offering a retry.
- Read-only RPC calls may use bounded, jittered retries for transient 429/5xx/network failures.
- A deterministic program rejection should be surfaced with its stable error code; do not disguise it as a generic network failure.
- Never report a transaction as successful solely because the wallet returned a signature. Wait for confirmation and verify the resulting chain state.

## Events and activity history

The program emits Anchor events for wallet initialization, policy updates, recovery initiation, guardian approvals, execution, cancellation and SOL withdrawal.

The backend's event decoder first checks Anchor event discriminators. Events decoded from the discriminator can be marked `verified: true`. A log-text heuristic may be used as a fallback, but inferred events must be marked `verified: false` and visibly labelled unverified in the UI. A heuristic interpretation is not a confirmed protocol fact.

If the history fetch fails, do not silently present partial results as a complete activity history. Surface the degraded/error state and allow the user to retry.

## Related implementation

- Anchor instructions and account constraints: `programs/rekey/src/lib.rs`
- Shared API and recovery types: `shared/types.ts`
- API plan construction: `server/services/rekey.ts`
- Frontend transaction review: `src/featureSurfaces.tsx`
- Security controls and remaining work: [Security model](security-model.md)
