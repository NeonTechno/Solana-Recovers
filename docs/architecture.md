# ReKey architecture

## Product boundary

ReKey is a recovery layer for smart wallets controlled by a Solana program. It cannot recover the private key of a conventional externally-owned Solana account. Existing-wallet support therefore means a user voluntarily connects and migrates assets into a ReKey-controlled account.

## On-chain components

The initial Anchor program implements:

- `WalletConfig`: immutable initial-owner seed, current owner, guardian list, threshold, timelock, monotonic nonce, single `active_recovery_nonce` and policy version.
- `Vault`: program-owned PDA that holds SOL and can release it only when the current wallet owner authorizes a withdrawal.
- `RecoveryRequest`: proposed new owner, nonce, policy version, timestamps, guardian approvals and state.

## Instructions

- `initialize_wallet`: creates the wallet configuration and SOL vault.
- `update_recovery_policy`: changes guardians, threshold and delay; increments policy version.
- `initiate_recovery`: a registered guardian creates a request for a new owner.
- `approve_recovery`: guardians sign on-chain approval transactions; duplicate approvals fail.
- `execute_recovery`: permissionless execution after threshold and timelock; changes current owner.
- `cancel_recovery`: current owner cancels before the timelock elapses.
- `expire_recovery`: anyone can mark an overdue request expired.
- `close_recovery_request`: current owner closes a cancelled, executed, or expired request and receives its rent refund. Pending and approved requests cannot be closed.
- `withdraw_sol`: current owner withdraws SOL from the program-controlled vault.

## Recovery state machine

`Pending → Approved → Executed`

Alternative transitions:

- `Pending → Cancelled` by current owner during the timelock.
- `Approved → Cancelled` by current owner before the timelock elapses.
- `Pending/Approved → Expired` after the request expiry.

Every request binds to the wallet, nonce, proposed owner and policy version. Only one request may be active per wallet; approvals and execution must match the active nonce. Execution, owner cancellation and expiry release the active slot. Updating the guardian policy invalidates prior-policy requests; the owner can cancel a stale request even after its original timelock.

## Existing wallet path

1. Connect an existing wallet through Phantom, Solflare or a configured WalletConnect-compatible Solana wallet.
2. Ask the owner to sign an explicit migration transaction.
3. Create a ReKey wallet/vault.
4. Transfer only user-selected SOL (the current vault does not support SPL Token or Token-2022 custody).
5. Confirm balances and recovery setup on-chain.

The original account remains controlled by its original key. Never imply that ReKey can alter its authority without the owner's authorization.

## Off-chain wallet risk checks\n\nThe Activity view and MCP gateway can run an opt-in read-only scan. Solana RPC supplies recent signatures and parsed instructions; Firecrawl may search exact unfamiliar program IDs for external references. Results are heuristic and advisory, not proof of a scam or a safety guarantee.\n\n## Important limitations

- The frontend recovery actions remain simulated until the program is deployed and readiness verifies the on-chain program.
- The Anchor source builds for SBF, but the program is not yet deployed to Devnet.
- The current vault supports SOL only; SPL token custody is a later milestone.
- Passkey / WebAuthn authentication is not implemented yet. The current on-chain guardian approval path uses normal Solana transaction signatures. See [wallet integration boundaries](security/WALLET_INTEGRATIONS.md).
- A public program ID is configured, but its matching deployment keypair must be recovered or a new ID must be selected before deployment.
