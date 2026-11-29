# Wallet integrations and passkey security

## Solana wallet connections

- Phantom and Solflare remain first-class wallet-adapter providers.
- WalletConnect is wired through the Solana Wallet Adapter integration. Set the public build-time identifier `VITE_WALLETCONNECT_PROJECT_ID` on the frontend service to enable the WalletConnect option. The project ID is public configuration, not a private signing key.
- WalletConnect must negotiate a Solana namespace and a wallet must explicitly support the requested Solana methods before it can sign a ReKey transaction.
- RainbowKit is an EVM wallet connection UI. It is not a Solana wallet adapter. Rainbow Wallet does not currently provide the Solana signing capability this Anchor program needs, so ReKey must not advertise Rainbow/RainbowKit as a working Solana connector. Supporting EVM networks would be a separate multi-chain product scope.

## Passkeys / WebAuthn

Passkeys are not yet enabled in the application. The project intentionally does not ship browser-only WebAuthn checks or a wallet SDK with an incompatible / unlicensed package tree.

A production passkey implementation needs:

1. A stable HTTPS relying-party origin and RP ID (the final ReKey domain).
2. A server-side WebAuthn challenge and verification flow (registration and authentication), including origin, RP ID hash, user-presence / user-verification flags and signature-counter handling.
3. Durable credential storage with a database and migrations; in-memory or localStorage-only credential records are not acceptable.
4. Account recovery / credential reset semantics, rate limits, replay protection and tests for cloned or revoked credentials.
5. A clear cryptographic boundary: a passkey used to authenticate to the ReKey web account is not automatically a Solana transaction signature and does not replace the guardian quorum or Anchor authorization rules.

The preferred first passkey milestone is a WebAuthn step-up credential for the ReKey user session, while all Solana transaction signing continues to happen in the connected wallet. A later passkey-controlled smart wallet or on-chain P-256 verification would be a separate protocol design and security review.

## Wallet risk scanner

The Activity view's opt-in scanner uses Solana RPC for the recent signature / parsed-transaction history. It flags potentially sensitive token authority actions, token-account closures, new token balances that could be unsolicited airdrops, and unfamiliar program IDs.

Firecrawl is used only to search for exact program-ID mentions in external web references. Firecrawl does not provide the blockchain history and its results are unverified, advisory evidence. The scanner is read-only, capped at 50 recent transactions, caches results briefly, and never signs or submits a transaction. A clean result is not a safety guarantee.
