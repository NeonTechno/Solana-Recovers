# ReKey API and MCP contract

**Contract version:** `1.0.0`  
**Implementation sources:** `server/index.ts`, `server/mcp/index.ts`, and `shared/types.ts`.

This page is the human-readable route and tool index. The TypeScript interfaces in [`shared/types.ts`](../shared/types.ts) are the canonical request/response type definitions; update this document and the frontend client when those interfaces or handlers change.

## API design principles

- Chain state is read from Solana RPC. A backend response is not a substitute for on-chain verification.
- `POST /api/recovery/plan` prepares an unsigned proposal. It never signs or broadcasts.
- The connected user's wallet is responsible for signing and submitting after explicit review.
- AI and network-intelligence responses are advisory.
- Errors use a stable machine-readable code and safe message; internal stack traces and provider secrets are not returned.
- The configured API cluster defaults to Devnet. Mainnet is blocked by the current server guard.

## HTTP routes

### Service health and operations

| Method | Route | Purpose |
| --- | --- | --- |
| GET | `/api/health` | Liveness and component status: cluster, RPC reachability, program deployment and AI-provider status. |
| GET | `/api/ready` | Readiness gate. Returns ready only when RPC is reachable and the configured ReKey program is deployed. |
| GET | `/api/metrics` | Bounded in-process metrics snapshot. |
| GET | `/api/network/status` | Optional public network/service-status intelligence. The result is advisory, not chain state. |
| POST | `/mcp` | Stateless Streamable HTTP MCP endpoint exposing the same read-only tool registry as local stdio. |

### Wallet and recovery reads

| Method | Route | Purpose |
| --- | --- | --- |
| GET | `/api/wallet/:address` | Read wallet configuration, policy, vault summary and configured program context. The address is the initial-owner lookup key. |
| GET | `/api/wallet/:address/resolve?actor=:pubkey` | Resolve whether an actor is the initial owner, current owner or a configured guardian. |
| GET | `/api/wallet/:address/recovery/requests` | List recovery requests and indicate whether the scan was complete. |
| GET | `/api/wallet/:address/recovery/requests/:nonce` | Read one request by nonce. |
| GET | `/api/wallet/:address/activity?limit=:n` | Read activity derived from confirmed program transactions/events. Inferred events must remain visibly unverified. |\n| GET | `/api/wallet/:address/risk?limit=:n` | User-triggered read-only scan of up to 50 recent transactions; Solana RPC provides history and Firecrawl optionally enriches unfamiliar program IDs with unverified web references. Rate-limited to 6 requests/minute per client. |
| GET | `/api/wallet/:address/rewards` | Read the resilience score and Lifeline reward progress. |
| GET | `/api/wallet/:address/score` | Read the deterministic resilience score and factor breakdown. |

### Advisory actions

| Method | Route | Purpose |
| --- | --- | --- |
| POST | `/api/recovery/plan` | Validate a requested recovery/wallet action against available state and return an unsigned, `advisoryOnly: true` transaction plan. |
| POST | `/api/ai/assist` | Return an advisory explanation based on redacted wallet/recovery context; deterministic fallback is used when providers are unavailable. |

### Recovery plan request

The plan endpoint accepts a wallet lookup key plus an action and the arguments relevant to that action. The wallet lookup key is the **initial owner** used to derive the wallet PDA; `actor` is the public key expected to sign. These identities must not be conflated.

Supported action names are defined by `RecoveryAction` in `shared/types.ts`:

- `initialize_wallet`
- `update_recovery_policy`
- `initiate`
- `approve`
- `cancel`
- `execute`
- `expire`
- `close_recovery_request` (terminal requests only; rent is refunded to the current owner)
- `withdraw_sol`

A successful plan response means the API could prepare a well-formed proposal from the state it read. It does **not** guarantee the transaction will succeed: the program independently checks account constraints, authorization, policy version, nonce, threshold, timelock and expiry when the instruction executes.

## MCP tools

The MCP gateway exposes read-only tools:

| Tool | Purpose |
| --- | --- |
| `rekey_get_wallet` | Read wallet configuration and summary. |
| `rekey_get_recovery_request` | Read a recovery request. |
| `rekey_list_guardians` | List configured guardians and policy threshold. |
| `rekey_get_activity` | Read wallet activity. |
| `rekey_get_health` | Read service/cluster health. |
| `rekey_get_resilience_score` | Read the deterministic resilience score. |
| `rekey_get_rewards` | Read Lifeline reward progress. |
| `rekey_get_wallet_health` | Read wallet health context. |
| `rekey_preflight_action` | Validate an action and return an unsigned advisory plan. |
| `rekey_propose_transaction` | Explicitly propose an unsigned transaction for wallet review; never signs or submits. |
| `rekey_get_service_readiness` | Check RPC reachability and actual program deployment readiness. |
| `rekey_get_network_status` | Read optional advisory network-status intelligence. |\n| `rekey_scan_wallet_risk` | Scan recent wallet history for token authority changes, closures, possible unsolicited tokens and unfamiliar programs; Firecrawl results are advisory. |

The MCP gateway is available locally over stdio (`npm run mcp`) and remotely over stateless Streamable HTTP at `POST /mcp`. Each HTTP POST receives an isolated server/transport pair; GET and DELETE return 405 because this deployment does not keep stateful MCP sessions or server-sent notification streams.

The gateway exposes thirteen read-only tools. It does not sign, submit, mutate wallet state, or authorize recovery. Tool results are data, not authority. Agents must not interpret an unsigned plan or advisory result as an executed action.

## Error envelope

API errors use the shared `ApiErrorBody` shape:

```json
{
  "error": {
    "code": "rpc_unavailable",
    "message": "The Solana RPC is temporarily unavailable."
  }
}
```

Codes are stable machine-readable identifiers. Examples include `invalid_address`, `invalid_nonce`, `recovery_already_active`, `owner_is_guardian`, `wallet_not_found`, `request_not_found`, `unauthorized`, `stale_policy`, `threshold_not_reached`, `timelock_elapsed`, `rate_limited`, `rpc_unavailable` and `internal_error`. See [error handling](ERROR_HANDLING.md) for the taxonomy and retry rules.

## Versioning and change control

- Shared interfaces live in `shared/types.ts`; do not independently redefine them in the server and frontend.
- The server exposes `API_VERSION` from `server/config.ts`.
- Any breaking request/response change requires coordinated updates to the server, shared types, frontend API client, MCP tool schemas/tests and this document.
- Add contract tests for success, invalid input, unavailable RPC, undeployed program, provider degradation and authorization boundaries.
- Keep transaction signing and submission out of the API and MCP trust boundary.
