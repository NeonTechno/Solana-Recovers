# ReKey — non-custodial recovery for Solana

[![CI](https://github.com/NeonTechno/Solana-Recovers/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/NeonTechno/Solana-Recovers/actions/workflows/ci.yml)
[![Solana](https://img.shields.io/badge/network-Solana-111827?logo=solana)](https://solana.com/)
[![Anchor](https://img.shields.io/badge/Anchor-0.31.1-7C3AED)](https://www.anchor-lang.com/)
[![Node](https://img.shields.io/badge/Node.js-22.x-339933?logo=node.js&logoColor=white)](https://nodejs.org/)

**ReKey is an experimental, non-custodial social-recovery system for Solana smart wallets.** It explores how a wallet owner can establish a recovery policy in advance, nominate trusted guardians, and require threshold approval plus a timelock before ownership can change.

The project combines an Anchor program, a wallet-connected web application, a read-only application API, and a read-only Model Context Protocol (MCP) gateway. The intended trust boundary is simple: **the program enforces recovery rules; the user's wallet controls signatures; off-chain services provide context, never custody or authority.**

> [!WARNING]
> **Experimental / Devnet-targeted. Do not use real funds.** The Anchor program source contains the first recovery milestone. The repository now includes a Linux SBF build workflow, but an SBF artifact is not a deployment. The configured program ID is `CuNNoYhAJsGNKZzi7NbEZjVTR2T8GUZyNKMN8SUPzRhS`; the matching deployment keypair is intentionally not stored in this repository. The program has **not** been verified as deployed to Devnet or independently audited. A passing CI run is not a deployment or security-audit claim.

## Contents

- [Why ReKey](#why-rekey)
- [How recovery works](#how-recovery-works)
- [Architecture and trust boundaries](#architecture-and-trust-boundaries)
- [Implementation status](#implementation-status)
- [Dapp infrastructure workflow](#dapp-infrastructure-workflow)
- [Quick start](#quick-start)
- [Rust checks](#rust-checks)
- [Configuration](#configuration)
- [Repository map](#repository-map)
- [Security model and limitations](#security-model-and-limitations)
- [Contributing](#contributing)
- [Documentation](#documentation)

## Why ReKey

Losing access to a wallet should not force users to trust a centralized custodian with their assets. ReKey investigates a policy-based alternative for **program-controlled smart wallets**:

- The owner selects guardians before a recovery event.
- A configurable threshold determines how many guardians must approve.
- A timelock creates a review window before the new owner can take control.
- The current owner can cancel a pending recovery before the timelock elapses.
- A request is bound to a wallet, nonce, proposed owner, and policy version to make replay and stale-policy attempts rejectable.

ReKey does **not** recover the private key of an ordinary Solana keypair. A user must voluntarily initialize a ReKey-controlled account and migrate only assets they choose. The original wallet remains controlled by its original key.

## How recovery works

The first Anchor milestone defines this lifecycle:

```text
  OWNER INITIALIZES POLICY
            |
            v
  REGISTERED GUARDIAN INITIATES
            |
            v
       [ PENDING ]
            |
     guardian approvals
            |
            v
       [ APPROVED ]
            |
      timelock elapses
            |
            v
       [ EXECUTED ]
            |
     new owner is active

  Owner may cancel before the timelock elapses.
  An uncompleted request may expire after its expiry time.
```

The program instructions currently in source are:

| Instruction | Purpose |
| --- | --- |
| `initialize_wallet` | Creates the wallet configuration and SOL vault PDAs. |
| `update_recovery_policy` | Updates guardians, threshold and delay; increments the policy version. |
| `initiate_recovery` | A registered guardian opens a request for a proposed new owner. |
| `approve_recovery` | A guardian records an on-chain approval. |
| `execute_recovery` | Executes after threshold and timelock requirements are satisfied. |
| `cancel_recovery` | The current owner cancels before the timelock elapses. |
| `expire_recovery` | Marks a request expired after its expiry time. |
| `withdraw_sol` | Allows the current owner to withdraw SOL from the program-controlled vault. |

The program now stores an `active_recovery_nonce` in `WalletConfig` and enforces one active recovery request per wallet. A new request is rejected until the current request is executed, cancelled or expired. The owner can cancel a request made stale by an owner-authorized policy update. This change is in the current feature branch and must pass CI before it is treated as verified.

## Architecture and trust boundaries

```mermaid
flowchart TB
    U[Wallet owner] --> UI[ReKey web application]
    UI <--> W[Phantom / Solflare / WalletConnect]
    UI -->|Read requests and unsigned plans| API[Fastify application API]
    API -->|Read-only chain queries| RPC[Solana RPC]
    MCP[Read-only MCP gateway] -->|Read-only tool queries| RPC
    API -->|Redacted context| AI[AI provider]
    AI -->|Advisory response| API
    API -->|Unsigned instruction plan only| UI
    W -->|Explicit user-approved signature and submission| RPC
    RPC <--> P[ReKey Anchor program]
    P -->|Enforces policy and state transitions| RPC
    NET[Firecrawl web intelligence] -->|Advisory references only| API
```

### Trust boundaries

| Component | Responsibility | Authority boundary |
| --- | --- | --- |
| Anchor program | Owns the wallet configuration, vault rules and recovery state transitions. | The intended enforcement layer for on-chain ownership changes. |
| User wallet | Reviews and signs transactions. | Only the user-controlled wallet signs; no backend or AI signing. |
| Web application | Presents wallet, policy, recovery, guided onboarding and activity information. | UI state is not proof of on-chain state. |
| Fastify API | Reads public chain state, validates requests and prepares unsigned plans. | Does not sign or broadcast transactions. |
| MCP gateway | Exposes wallet and recovery context to compatible agents. | Read-only; no signing, submission or mutation tools. |
| AI assistant | Explains policy and security context. | Advisory only; cannot approve or execute recovery. |
| Wallet risk scanner | Reads recent wallet transactions through Solana RPC and optionally enriches unfamiliar program IDs with Firecrawl search results. | Read-only heuristics and unverified web references; not a scam verdict or safety guarantee. |

The frontend has an explicit review flow: prepare a plan, simulate, request a wallet signature, simulate the signed transaction, and require a separate submit action. A transaction timeout is not proof of rollback; reconcile its signature and on-chain state before retrying.

## Implementation status

Status below describes repository evidence, not a claim that a production service is live.

| Area | Current state |
| --- | --- |
| Web application | React 18 + Vite; Phantom/Solflare wallet adapters and optional WalletConnect Solana adapter (`VITE_WALLETCONNECT_PROJECT_ID`); guided onboarding and simplified Lucide iconography. |
| Recovery UI | API-backed recovery request and transaction-review surfaces exist. The overview also contains a clearly labelled browser-only demo. |
| Application API | Fastify service reads Solana state, returns unsigned recovery plans, and exposes an opt-in wallet-risk scan (`GET /api/wallet/:address/risk`). |
| MCP | Thirteen read-only tools over local stdio and hosted stateless Streamable HTTP at `POST /mcp`, including an explicit unsigned transaction-proposal tool. |
| Wallet risk scanner | Solana RPC transaction parsing plus optional Firecrawl program-ID web enrichment; user-triggered and read-only. 
| AI assistant | Advisory responses with deterministic degradation paths; never a transaction authority. |
| Anchor program | Nine instructions cover wallet initialization, policy updates, guardian recovery, SOL withdrawal and terminal-request rent reclamation; native Rust tests cover the core state transitions. |
| SBF build | A dedicated GitHub Actions workflow builds the program on Linux and publishes a commit-pinned artifact from `main`; it does not deploy the program. |
| Local-validator integration | Not yet covered by the current CI workflow; account-constraint and SVM integration tests remain required. |
| Devnet deployment | Not verified; the configured program ID has no confirmed executable program account on Devnet. The matching program keypair and funded deploy authority must remain owner-controlled. |
| Independent audit | Not completed. |

The program supports SOL vaults and terminal recovery-request closure with rent returned to the current owner. SPL Token / Token-2022 support and WebAuthn passkey verification are future work. Guardian approvals in the current program use normal Solana transaction signatures.

## Wallet integrations and onboarding

The app includes a four-step getting-started guide and native Lucide icons. Phantom and Solflare remain available. WalletConnect appears when the frontend has a valid public `VITE_WALLETCONNECT_PROJECT_ID` configured. RainbowKit is EVM-only and is not advertised as a Solana connector; see [wallet integration boundaries](docs/security/WALLET_INTEGRATIONS.md).

Passkeys / WebAuthn are **not yet enabled**. A safe production implementation needs server-side verification and durable credential storage bound to the final HTTPS domain. A browser-only passkey check would not be a security feature, and a passkey session is not automatically a Solana transaction signature. See [wallet integration boundaries](docs/security/WALLET_INTEGRATIONS.md).

The Activity view includes an opt-in wallet-risk scan. Solana RPC is the source for transaction history; Firecrawl only searches for unverified web references to unfamiliar program IDs. It does not sign or submit transactions and does not prove that a wallet is safe.

## Dapp infrastructure workflow

The intended delivery path separates local development, deterministic CI, chain deployment, and application hosting. A successful earlier stage does not imply that a later stage has passed.

### 1. Local development

- Install the root frontend dependencies and the API's independent dependencies.
- Run the Vite frontend and Fastify API as separate processes.
- Use Devnet by default for wallet-facing development; use a local validator for isolated program integration work.
- Keep wallet keypairs, deployment keypairs, provider credentials and environment files outside version control.

### 2. Continuous integration

The main GitHub Actions CI workflow runs three jobs:

| Job | Current checks |
| --- | --- |
| Frontend | Node.js 22, lockfile-enforced `npm ci`, high-severity npm audit, TypeScript/Vite production build, and root frontend/API-client tests. |
| API / MCP / AI | Conditional server-package detection, `npm ci`, high-severity audit gate, TypeScript typecheck and server tests. |
| Anchor Rust | `cargo fmt --all -- --check`, native `cargo check`, and native Rust unit tests. |

A separate `Build Solana Program` workflow runs the SBF build on Linux. On pushes to `main`, it publishes a commit-pinned release artifact. Pull-request builds receive read-only repository permissions; the release-publishing job runs only for pushes to `main`.

**Remaining CI gaps:** the repository still needs SVM/local-validator integration tests, fuzzing/property tests, and a Devnet smoke test. The SBF build artifact is not proof of deployment or an independent security audit.

### 3. Program build and local integration

Before any deployment:

1. Pin and verify compatible Rust and Solana CLI/SBF toolchain versions.
2. Run formatting, native checks and unit tests.
3. Run the Linux SBF build workflow and retain the commit-pinned artifact and SHA-256 digest.
4. Add and run local-validator tests for account constraints, every instruction success/failure path, authorization, nonce and policy-version binding, timelock boundaries, expiry, cancellation and vault accounting.
5. Inspect the generated IDL and program binary; verify the program ID and PDA derivations against the source.

The current `Anchor.toml` test script invokes native Cargo tests. It should not be mistaken for a comprehensive local-validator test suite.

### 4. Devnet release

Devnet deployment is a deliberate, human-authorized release step — not an automatic side effect of CI.

1. Recover the existing program-ID keypair matching `CuNNoYhAJsGNKZzi7NbEZjVTR2T8GUZyNKMN8SUPzRhS`, or explicitly decide to replace the program ID before first deployment.
2. Keep the program keypair and funded deployment authority in an owner-controlled secure environment; never paste or commit either private key.
3. Build and verify the SBF artifact with the Linux workflow.
4. Deploy explicitly to Devnet only after the local integration gates pass and the owner authorizes the transaction.
5. Verify the deployed program with Solana CLI and the Devnet Explorer.
6. Record the verified program ID, deployment transaction/signature, artifact hash, toolchain versions and release commit.
7. Run a Devnet smoke test using test assets and a dedicated test wallet.
8. Update application/API configuration only after the deployed program has been independently verified.

The owner-controlled deployment procedure is documented in [the Devnet deployment runbook](docs/DEVNET_DEPLOYMENT.md). It downloads the commit-pinned SBF release, verifies its SHA-256 checksum, checks the program-ID keypair, and requires an explicit `DEPLOY DEVNET` confirmation before submitting a transaction.

Never commit deployment keypairs, wallet secrets, seed phrases or provider API keys.

### 5. Application infrastructure

The repository includes a Render Blueprint in `render.yaml` describing the two canonical production services:

- `rekey-api-production`: Node.js API with `/api/health` as its health check.
- `rekey-final-app`: static frontend configured with `VITE_API_BASE_URL` pointing to the API.

Legacy preview/alias services are managed separately during the migration and are not additional Blueprint-managed production services.

The frontend origin and API `REKEY_CORS_ORIGINS` allowlist must match. Configure secrets through the hosting provider's secret/environment interface, not in the repository. The presence of a Blueprint is deployment configuration; it is not evidence that the services are currently deployed or healthy.

### 6. Operations and release hardening

Before a public production release, add or verify:

- SVM integration and negative-path tests, property tests and fuzzing.
- Independent program and application security reviews.
- A multisig-controlled upgrade authority and documented upgrade policy.
- Monitoring for API health, RPC availability, rate limits, latency and transaction-confirmation outcomes.
- Request-ID correlation, sanitized logs, bounded retries and clear degraded/offline UI states.
- Backup, incident response, vulnerability disclosure and recovery procedures.
- A reviewed dependency lockfile and a repeatable release artifact process.

**Mainnet is out of scope for the current prototype.** Do not enable it by changing a frontend setting.

## Quick start

### Requirements

- Node.js 22.x and npm.
- Rust toolchain.
- Solana CLI and SBF build tools for program builds.
- Anchor CLI 0.31.1 to match the pinned `anchor-lang` version.

### Frontend

From the repository root:

```bash
npm ci
npm run dev
```

Build and test:

```bash
npm run build
npm test
```

### Application API

Install server dependencies:

```bash
npm ci --prefix server
```

Start the API from the repository root:

```bash
node --experimental-strip-types server/index.ts
```

The API defaults to Devnet and port `8787`. Configure it with environment variables; see [Configuration](#configuration) and `.env.example`.

### MCP gateway

With server dependencies installed, run the local stdio gateway from the repository root:

```bash
node --experimental-strip-types server/mcp/index.ts
```

For remote MCP clients that support Streamable HTTP, use:

```text
https://rekey-api-production.onrender.com/mcp
```

The hosted endpoint is stateless and exposes thirteen read-only tools. `rekey_propose_transaction` returns an unsigned instruction plan for wallet review; it never signs or submits. Browser-based MCP Inspector sessions from `localhost:6274` are included in the API CORS allowlist. Readiness correctly remains false until the Anchor program is actually deployed to Devnet.

### Rust checks

```bash
cargo fmt --all -- --check
cargo check --manifest-path programs/rekey/Cargo.toml
cargo test --manifest-path programs/rekey/Cargo.toml
```

For a reproducible SBF build, use the repository's **Build Solana Program** GitHub Actions workflow. It runs `cargo build-sbf` on Linux and publishes a commit-pinned release asset from `main`. The workflow does not deploy to a cluster.

Do not run a Devnet deployment until the release gates above are satisfied and the owner explicitly authorizes it.

## Configuration

The repository's `.env.example` documents available settings. Important variables include:

| Variable | Purpose |
| --- | --- |
| `REKEY_ENV` | Runtime cluster selector; defaults to `devnet`. Mainnet is blocked by the current API guard. |
| `SOLANA_RPC_URL` | Solana RPC endpoint. |
| `REKEY_PROGRAM_ID` | Program ID the API reads from; must match a verified deployment before live program use. |
| `PORT` | API listen port; defaults to `8787`. |
| `REKEY_CORS_ORIGINS` | Exact browser-origin allowlist for the API. |
| `AI_BASE_URL`, `AI_API_KEY`, `AI_MODEL` | Optional OpenAI-compatible assistant provider configuration. |
| `FIRECRAWL_API_KEY` | Optional public network-intelligence extraction. |

Never commit a populated `.env` file. Never expose AI-provider or Firecrawl credentials to the browser.

## Repository map

```text
.
├── .github/workflows/ci.yml   # Frontend, API/MCP/AI and Rust CI
├── docs/                      # Architecture, security, operations and testing docs
├── programs/rekey/             # Anchor program source
├── server/
│   ├── ai/                    # Advisory assistant and provider fallbacks
│   ├── mcp/                   # Read-only MCP gateway
│   ├── observability/         # Structured logs and metrics
│   ├── resilience/            # Bounded retry and resilience helpers
│   └── index.ts               # Fastify API
├── shared/types.ts            # Shared API, wallet and recovery types
├── src/                       # React + Vite application
├── tests/                     # Frontend/API client and program-flow tests
├── Anchor.toml
├── render.yaml
└── README.md
```

## Security model and limitations

- Guardians can authorize recovery; they do not receive spending authority.
- The request binds the proposed owner, wallet, nonce and policy version.
- Threshold approvals, a timelock, owner cancellation and expiry are enforced by the program source.
- The backend and MCP gateway do not sign or broadcast transactions.
- AI output and external network intelligence are advisory, never authorization.
- Conventional keypairs cannot be recovered. Migration into a ReKey-controlled account requires explicit owner authorization.
- The current vault supports SOL only; SPL assets are not yet supported by the program.
- Passkey/WebAuthn verification is not implemented.
- Native unit tests do not replace SVM integration tests, fuzzing or an independent audit.
- The program is not deployed or audited; do not deposit real assets.

Report security issues privately to the repository maintainer rather than publishing exploit details in an issue.

## Contributing

Contributions are welcome. For changes that affect custody, account constraints, recovery state transitions, signing, transaction submission or upgrade authority:

1. Open an issue or draft pull request early for design discussion.
2. Keep program enforcement separate from API/UI convenience logic.
3. Add negative-path tests alongside success-path tests.
4. Document trust-boundary and API-contract changes.
5. Run the relevant frontend, server and Rust checks.
6. Never include secrets, private keys, seed phrases or real user wallet data in commits, fixtures or logs.

Keep pull requests focused and explain the security implications of protocol changes.

## Documentation

| Document | Contents |
| --- | --- |
| [Architecture](docs/architecture.md) | Program accounts, instructions, state machine and existing-wallet migration boundary. 
| [API and MCP contract](docs/api-contracts.md) | HTTP routes, read-only MCP tools, advisory plan semantics and error contract. |
| [Security model](docs/security-model.md) | Threats, implemented controls, test coverage and deployment gates. |
| [Transaction lifecycle](docs/TRANSACTION_LIFECYCLE.md) | Recovery transitions, unsigned plans, signing and confirmation semantics. |
| [Error handling](docs/ERROR_HANDLING.md) | API/MCP error taxonomy, retry policy and safe degradation. |
| [Resilience testing](docs/RESILIENCE_TESTING.md) | Failure injection and expected degraded behavior. |
| [DevOps environment](docs/devops-environment.md) | Historical toolchain/deployment readiness snapshot; re-verify versions before use. |
| [Dev3pack resource review](docs/hackathon-resources.md) | Solana resources and hackathon integration decisions. |
| [Recovery diagrams](docs/diagrams/RECOVERY_LIFECYCLE.md) | Repository-only lifecycle and guardian approval diagrams. |
| [Devnet deployment](docs/DEVNET_DEPLOYMENT.md) | Owner-controlled, checksum-verified Devnet deployment procedure. |
| [API and MCP contract](docs/api-contracts.md) | HTTP routes, Streamable HTTP transport, and read-only MCP tools. |
| [Vibe reliability report](docs/vibe-reliability-report.md) | Backend reliability, MCP, AI, event decoding and rewards changes. |
| [Security review](docs/security-review.html) | Prototype security/readiness review artifact. |

For a guided index, start at [docs/README.md](docs/README.md).
