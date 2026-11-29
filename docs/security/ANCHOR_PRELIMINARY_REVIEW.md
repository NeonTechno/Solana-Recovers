# ReKey Anchor program — preliminary security review

**Review basis:** `programs/rekey/src/lib.rs` (Anchor 0.31.1) on the feature branch associated with PR #37.  
**Review type:** internal source-level review. This is not an independent audit, formal verification, or certification for real funds. No deployment or transaction was performed.

## Executive summary

The current source contains meaningful first-pass controls: bounded guardian policies, signer checks, PDA/account constraints, policy-version binding, monotonic nonces, a single-active-request slot, threshold approvals, a timelock, owner cancellation, permissionless expiry, terminal request closure, and checked SOL-vault arithmetic.

The main supersession bug identified in the earlier review is mitigated in this branch. The program still needs SVM-level tests that execute the actual Anchor instruction contexts and account constraints, plus an independent audit before any real-value use.

## Findings and remediation status

### RKY-001 — Guardian-driven recovery-request supersession

**Status: Mitigated in this branch; residual availability risk remains.**  
**Original severity:** High (availability / griefing).

`WalletConfig.active_recovery_nonce` now enforces one active request per wallet. `initiate_recovery` rejects a second request while the slot is occupied. Approval, execution, cancellation and expiry validate the active nonce; terminal transitions clear it. The monotonic nonce check remains as defense in depth.

**Residual risk:** A registered guardian can still open one pending request and occupy the active slot until the owner cancels it or it expires. With the current maximum 30-day timelock plus seven-day grace period, a malicious guardian may delay another recovery attempt for up to 37 days if the owner cannot cancel. This is a protocol availability trade-off, not a repeated supersession vector.

**Next action:** Keep the maximum lock duration visible in policy setup, add SVM-level tests for second-request rejection and slot release, and consider a separately designed guardian dispute/veto path. Do not weaken the current single-active-request invariant.

### RKY-002 — Anchor account constraints lack SVM-level execution tests

**Severity: Medium (assurance gap).**

Current native Rust tests exercise transition helpers, but do not run the full Anchor instruction contexts, PDA derivation constraints, signer checks, account ownership checks, account initialization/closure, rent behavior or transaction serialization.

**Next action:** Add local-validator, LiteSVM or Mollusk integration tests for every instruction: wrong PDA, wrong owner, non-guardian signer, stale request, wrong wallet association, missing signer, duplicate initialization, close-account rent recipient, and SOL withdrawal boundary cases. The passing native tests do not close this gap.

### RKY-003 — Program upgrade authority is a pre-mainnet trust dependency

**Severity: Medium (deployment governance).**

The repository intentionally keeps deployment keypairs owner-controlled. This source review cannot establish whether a program is deployed or identify its live upgrade authority.

**Next action:** Before mainnet, verify the deployed program ID and ProgramData account on-chain, verify the upgrade authority, move it to a hardware-backed multisig/governance process, publish the build checksum, and document an emergency upgrade policy. Do not revoke upgrade authority before an upgrade and migration strategy is mature.

### RKY-004 — Vault asset coverage is SOL-only

**Severity: Medium (product / custody scope).**

The current program exposes `withdraw_sol`; it has no SPL Token or Token-2022 vault transfer path.

**Next action:** Keep the UI explicit that this milestone covers SOL vault logic only. Treat SPL Token and Token-2022 support as a separate reviewed milestone with PDA signing, token-account constraints, extension handling and integration tests.

### RKY-005 — Off-chain account decoding

**Status: Mitigated in this branch.**

The read layer validates Anchor account discriminators, guardian/approval vector bounds, fixed-width field lengths and numeric ranges before accepting decoded wallet and request state. Malformed account data is rejected rather than silently defaulted.

## Positive controls observed

- Guardian policy bounds (1–5 guardians, threshold within count, unique keys, owner excluded).
- Recovery requests bind wallet, nonce, policy version and proposed owner.
- Guardian approvals require a registered guardian and reject duplicate approval.
- Approval is rejected after the owner's cancellation window closes.
- Execution requires threshold, timelock and expiry checks; it rejects stale policy, stale nonce and a proposed owner already in control.
- Owner cancellation is restricted to the current owner and only before the timelock, except a stale-policy request can be cancelled.
- Expiry is permissionless but time-gated.
- Request closure is limited to terminal states and refunds rent to the current owner.
- SOL withdrawal is current-owner-authorized, uses checked arithmetic and preserves the vault rent floor.
- The API/MCP trust boundary remains read-only; it does not sign or submit transactions.

## Required next gates

1. Add SVM-level instruction/account-constraint tests (RKY-002), including actual account serialization and rent behavior.
2. Add property/fuzz tests for policy, nonce, time and account-size boundaries.
3. Verify the actual Devnet program ID, deployment, upgrade authority and build checksum.
4. Obtain an independent audit before any real-value use.

**Conclusion:** the original request-supersession issue is mitigated in source and the account decoder is hardened. CI/native Rust tests are useful evidence, not a substitute for SVM integration tests or an independent audit. The program is not verified as deployed to Devnet and is not ready for Mainnet or real funds.
