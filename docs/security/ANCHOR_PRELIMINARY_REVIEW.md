# ReKey Anchor program — preliminary security review

**Review basis:** \`programs/rekey/src/lib.rs\` (Anchor 0.31.1).  
**Review type:** internal source-level review. This is not an independent audit, formal verification, or certification for real funds. No deployment or transaction was performed.

## Executive summary

The program has a coherent first-pass recovery state machine: policy validation, guardian signatures, policy-version binding, monotonic nonces, a timelock, owner cancellation, terminal-state closure, and checked SOL-vault arithmetic. Helper-level Rust tests exercise important boundaries.

The largest remaining protocol risk is **recovery-request flooding and supersession**. The program permits more than one live request per wallet. Each new request increments \`next_nonce\`, while execution only accepts the latest nonce. A registered guardian can therefore create a new request to supersede an already-approved request repeatedly, without an on-chain active-request cap. This is a griefing / recovery-availability issue.

## Findings

### RKY-001 — Multiple concurrent recovery requests permit guardian-driven supersession

**Severity: High (availability / griefing)**  
**Evidence:** \`initiate_recovery\` initializes a request using \`wallet.next_nonce\` and increments that nonce. There is no \`active_request\` field or constraint preventing another request while an earlier request is Pending or Approved. \`execute_recovery_transition\` requires \`request.nonce + 1 == wallet.next_nonce\`, so creating a newer request makes the older request permanently ineligible for execution.

**Impact:** A single registered guardian can repeatedly create requests, supersede legitimate approvals, and create rent-funded state that the owner must later expire/close. This can deny recovery at a critical moment.

**Recommendation:** Enforce one active request per wallet on-chain. Store an active request nonce / status in WalletConfig, require it to be empty before initiation, and clear it only on cancellation, expiry, or successful execution. Add Anchor/SVM tests proving a second request is rejected while the first is Pending or Approved and that terminal transitions release the slot. Consider a bounded cooldown or owner veto mechanism to reduce guardian griefing.

### RKY-002 — Account constraints are not exercised by current native helper tests

**Severity: Medium (assurance gap)**  
**Evidence:** \`#[cfg(test)]\` tests call private Rust transition helpers. They do not execute Anchor instruction contexts, PDA constraints, signer checks, account ownership checks, rent behavior, or actual transaction serialization.

**Impact:** A helper can pass while an instruction's account constraints or CPI/runtime behavior is wrong.

**Recommendation:** Add local-validator / LiteSVM / Mollusk integration tests for every instruction, including wrong PDA, wrong owner, non-guardian signer, stale request, wrong wallet association, missing signer, close-account rent recipient, and SOL withdrawal boundary cases.

### RKY-003 — Program upgrade authority is a pre-mainnet trust dependency

**Severity: Medium (deployment governance)**  
**Evidence:** The repository's deployment runbook intentionally leaves the program deployment keypair and authority owner-controlled; this source review cannot establish the live upgrade authority.

**Impact:** An upgrade authority compromise can replace the recovery rules, regardless of the correctness of this source snapshot.

**Recommendation:** Before mainnet, verify the deployed program and authority on-chain, move upgrade authority to a hardware-backed multisig / governance process, publish the program-data address and deployment checksum, and document an emergency upgrade policy. Do not revoke upgrade authority until upgrade and migration strategy is mature.

### RKY-004 — Vault asset coverage is SOL-only

**Severity: Medium (product / custody scope)**  
**Evidence:** The current program exposes \`withdraw_sol\`; no SPL Token or Token-2022 vault authority / transfer path is present.

**Impact:** The protocol does not protect SPL assets in its vault, and users may wrongly assume a broader wallet recovery guarantee.

**Recommendation:** Keep the UI explicit that only SOL vault logic exists. Add token support as a separate reviewed milestone using PDA signing, token-account constraints, mint/program allowlists where appropriate, and tests for Token-2022 extensions. Do not imply arbitrary wallet asset recovery.

### RKY-005 — Off-chain account decoders should validate discriminators and bounds

**Severity: Low (read-layer robustness)**  
**Evidence:** \`server/solana/read.ts\` checks account ownership before decoding, but the decoder path should also reject wrong account discriminators, invalid vector lengths, and truncated fixed-width fields before reading.

**Impact:** Malformed or unexpected program-owned data can turn into misleading API responses or uncaught parsing errors.

**Recommendation:** Validate the 8-byte Anchor discriminator, enforce guardian / approval vector maximums, check complete expected account sizes before reads, and return an explicit decode error rather than a partially decoded default state.

## Positive controls observed

- Guardian policy bounds (1–5 guardians, threshold within count, unique keys, owner excluded).
- Recovery request binds wallet, nonce, policy version and proposed owner.
- Guardian approvals require a registered guardian and reject duplicate approval.
- Approval is rejected after the owner's cancellation window closes.
- Execution requires threshold, timelock and expiry checks; it rejects stale policy, stale nonce and a proposed owner already in control.
- Owner cancellation is restricted to the current owner and only before the timelock.
- Expiry is permissionless but time-gated.
- Request closure is limited to terminal states and refunds rent to the current owner.
- SOL withdrawal is current-owner-authorized, checked for arithmetic overflow/underflow and preserves the vault rent floor.
- The API/MCP trust boundary remains read-only; it does not sign or submit transactions.

## Required next gates

1. Add SVM-level instruction/account-constraint tests (RKY-002), including real account serialization and rent behavior.
2. Run property/fuzz tests for policy, nonce, time and account-size boundaries.
3. Verify the actual Devnet program ID, deployment, upgrade authority and build checksum.
4. Obtain an independent audit before any real-value use.

**Conclusion:** the targeted request-supersession and decoder issues are remediated in this branch; CI (including 164 API/MCP/AI tests, frontend build, Rust checks) and the SBF build pass. The program still lacks SVM-level instruction/account-constraint tests and an independent audit, and it is not deployed to Devnet. Not ready for Mainnet or real funds.
