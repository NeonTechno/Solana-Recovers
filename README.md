# ReKey — Solana wallet recovery

**A hybrid, non-custodial recovery experience for Solana smart wallets.**

ReKey explores a safer recovery model combining device-bound passkeys, trusted guardians and Solana program-enforced authority changes.

> **Prototype status:** The frontend source includes a Devnet wallet-connection dashboard and a browser-only recovery-flow simulation. The Render blueprint configures frontend and API services but does not prove that a live deployment is available. The Anchor program source contains the first on-chain milestone: wallet/vault initialization, guardian policy management, recovery requests, threshold approvals, owner cancellation, timelock enforcement, expiry and SOL withdrawals. The program has not been verified as SBF-built or deployed to Devnet, and it has not been independently audited. Do not use real funds.

## Current implementation

- Phantom and Solflare wallet connection on Solana Devnet
- Live Devnet SOL balance lookup and airdrop request
- Read-only balance card for the designated public Devnet test address, separate from the connected wallet
- Recovery and guardian experience prototype
- Anchor program source for the first smart-wallet/recovery flow
- Explicit simulation labels to distinguish UI state from on-chain state
- GitHub Actions checks for frontend build and Rust compilation

## Run the frontend

Requirements: Node.js 20+ and npm.

```bash
npm install
npm run dev
```

Build:

```bash
npm run build
npm run preview
```

## Solana program

Requirements: Rust, Solana CLI and Anchor CLI 0.31.1.

```bash
anchor build
anchor test
```

The configured program ID is `CuNNoYhAJsGNKZzi7NbEZjVTR2T8GUZyNKMN8SUPzRhS` across Anchor, program source, server defaults and Render config. A read-only Devnet lookup found no account at this address, so it is configured but not deployed. Deployment requires explicit owner approval and a secure, human-managed deployer; do not generate or commit a deployer keypair from this repository.

## Network

The frontend currently connects to **Solana Devnet**. The program has not been deployed. Do not use real funds.

## Documentation

- [Architecture](docs/architecture.md)
- [Security model](docs/security-model.md)
- [Dev3pack resource review](docs/hackathon-resources.md)

## Security boundaries

- Guardians authorize recovery; they do not receive spending authority.
- Recovery approvals are bound to a wallet, request nonce, destination owner and policy version.
- The owner can cancel during the timelock.
- The backend must never be an authority for wallet ownership changes.
- Conventional Solana keypairs cannot be recovered by this program. Existing users must voluntarily migrate assets into a ReKey-controlled account.

## Disclaimer

ReKey is experimental software. The program has not been audited and is not ready for mainnet or valuable assets.