# ReKey documentation

This directory contains the technical, security, operational and integration documentation for the ReKey Solana recovery prototype.

## Start here

- [Repository overview and developer workflow](../README.md) — product scope, architecture, implementation status, local setup, CI and deployment gates.
- [Architecture](architecture.md) — program accounts, instructions, recovery state machine and existing-wallet migration boundary.
- [Security model](security-model.md) — threats, implemented controls, test coverage, limitations and deployment gates.
- [Transaction lifecycle](TRANSACTION_LIFECYCLE.md) — recovery transitions, unsigned plans, signing and confirmation semantics.\n- [API and MCP contract](api-contracts.md) — HTTP routes, read-only tools, unsigned plans and error semantics.

## Engineering references

- [Error handling](ERROR_HANDLING.md) — API/MCP error taxonomy, retry behavior and safe degradation.
- [Resilience testing](RESILIENCE_TESTING.md) — failure-injection scenarios and expected behavior.
- [DevOps environment](devops-environment.md) — historical toolchain and deployment-readiness snapshot. Re-verify all versions and paths before using commands.
- [Vibe reliability report](vibe-reliability-report.md) — backend reliability, MCP, AI, event decoding and rewards changes.
- [Security review](security-review.html) — prototype security/readiness review artifact.
- [Dev3pack resource review](hackathon-resources.md) — Solana resources and hackathon integration decisions.

## Current documentation boundary

The Anchor program source contains the first recovery milestone, but the repository's current CI workflow does not perform an SBF build or local-validator integration tests. The program is not verified as deployed to Devnet and has not received an independent audit. Read the root README and security model before attempting any deployment or using assets.

The API and MCP implementation are present in `server/`; shared request and response types are maintained in `shared/types.ts`. Keep those types, the server handlers, frontend API client and this documentation aligned when the API contract changes.
