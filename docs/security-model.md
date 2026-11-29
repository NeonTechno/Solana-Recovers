# ReKey security model

## Implemented in the first program milestone

- Guardian list limited to five entries.
- Configurable threshold between one and guardian count.
- Guardian public keys must be unique and cannot equal the owner.
- Recovery request binds to a proposed new owner, monotonic nonce and policy version.
- Duplicate guardian approvals are rejected.
- Recovery execution requires threshold approval, an elapsed timelock and an unexpired request.
- Current owner can cancel before the timelock elapses.
- Updating the guardian policy increments the policy version, invalidating older requests.
- Only the current owner can withdraw SOL from the vault.
- SOL withdrawals use checked balance calculations and preserve the rent-exempt reserve before either balance is updated.

## Unit-test coverage

The Rust unit tests cover valid and invalid policy configuration plus recovery transitions: registered and duplicate approvals, threshold behavior, stale policies, expiration, timelock boundaries, owner cancellation, one-time owner change, terminal-state rejection, and withdrawal balance arithmetic. These are native tests of private helpers; they do not exercise Anchor account constraints, transaction serialization, or execution in an SVM.

## Client transaction simulation

`src/security/transactionSimulation.ts` is an advisory wrapper used by `RecoverySurface` after the user chooses the explicit “Sign & verify” action. It rejects unsigned transactions before RPC, sets `sigVerify: true`, requests confirmed simulation with inner instructions, records the observed slot, and bounds returned log text. An RPC execution error is marked deterministic; log presence and the inner-instruction count are heuristic context only. The wrapper does not classify an instruction as malicious or request post-simulation account data. A successful signed simulation only enables a separate “Submit signed transaction” action. The configured Devnet program currently has no account, so this UI path is not evidence of a completed on-chain recovery.

Any UI caller must obtain explicit user approval for wallet signing separately, show the full transaction summary, and present simulation output as slot-scoped advisory evidence—not a safety guarantee. On-chain logs and account data remain untrusted input.

## Remaining security work

1. Add SVM integration tests for account constraints and every success/failure instruction path.
2. Fuzz guardian threshold, nonce and state transitions.
3. Review rent and lamport accounting for the program-owned vault.
4. Add SPL Token / Token-2022 vault support with PDA authority.
5. Add WebAuthn passkey signature verification and bind the full authenticator/challenge context.
6. Review account closure, rent reclamation and denial-of-service cases.
7. Review upgrade authority and migrate it to a multisig before mainnet.
8. Obtain an independent security audit before supporting valuable assets.

## Dependency audit note

An earlier lockfile-less `npm install --no-package-lock --ignore-scripts` reported 15 moderate advisories among 566 packages; this is stale evidence, not a current audit result. The current worktree contains a tracked `package-lock.json` and `npm ci` succeeded; no fresh `npm audit` was run during this change. Re-audit the root and server lockfiles before production, then reassess the wallet SDK stack.

## Threats and controls

| Threat | Control |
| --- | --- |
| Compromised single guardian | M-of-N approval threshold |
| Malicious recovery destination | Destination fixed in the request before approvals |
| Replay attack | Per-wallet monotonic nonce |
| Stale guardian approval | Policy version binding |
| Race between cancel and execute | Atomic on-chain state transition |
| Compromised frontend/backend | Program independently enforces authorization |
| Lost device | Independent guardians; passkeys planned |
| Malicious program upgrade | Multisig upgrade authority planned |

## Passkeys

A WebAuthn response is not valid merely because the browser says authentication succeeded. The program integration must verify the challenge, origin/RP ID, authenticator data, signature, credential identity and replay protections. Solana's secp256r1 precompile can verify passkey signatures natively but cannot be called via CPI; transaction composition must be designed around that constraint.

## Deployment gates

- Rust formatting and compilation.
- Anchor build using the Solana SBF toolchain.
- Local-validator integration tests.
- Negative tests for unauthorized callers and malformed accounts.
- Fuzz tests for threshold, nonce and timing invariants.
- Devnet end-to-end tests.
- Program upgrade authority reviewed before mainnet.
- Independent audit before real funds are supported.

The UI constructs and reviews recovery instructions and separates wallet signing, signed simulation, and submission. The configured program has not been deployed to Devnet; this prototype is not a production-ready recovery system and must not be used with valuable assets.