# ReKey Resilience Testing

This document describes the failure-injection test suites, what each asserts,
and how to run them. Tests never touch Mainnet, real funds, or real
providers: RPC failures are injected into a mock connection
(`server/test/mock-connection.ts`), HTTP failures into stubbed `fetch`.

## Suites

| Suite | Command | Focus |
| --- | --- | --- |
| Failure injection & recovery safety | `cd server && npm test` (`test/failure-injection.test.ts`) | RPC outages, malformed data, oversized/malformed requests, breaker/retry units, recovery-safety guards |
| MCP/AI hardening | `cd server && npm test` (`test/agent-hardening.test.ts`) | Argument validation, truncation flags, CORS preflight, AI fallback claims |
| Regression V-1..V-4 | `cd server && npm test` (`test/regression-v1-v4.test.ts`) | Pagination, event decoding, API hardening regressions |
| MCP core | `cd server && npm test` (`test/mcp.test.ts`) | Tool schemas and happy paths |
| Network intel (Firecrawl) | `cd server && npm test` (`test/network-intel.test.ts`) | Scraper outage/429/malformed output degrade to `available:false`; never a fabricated status |
| Frontend API client | `npm test` (root, `tests/apiClient.test.js`) | Network/timeout/HTTP error mapping, friendly 429/5xx fallbacks |
| Production build | `npm run build` (root) | Vite build incl. type-checked frontend |

Full verification pass:

```bash
cd server && npm run typecheck && npm test && npm audit --audit-level=high
npm test && npm run build && npm audit --audit-level=high
```

## Failure scenarios and assertions

Every scenario asserts: no unhandled exception, no misleading success, no
unauthorized side effect, no leaked secret, correct user-facing status, and
appropriate recovery/retry behaviour.

### Network / RPC

| Scenario | Injection | Expected |
| --- | --- | --- |
| RPC 429 on wallet read | `getAccountInfo` throws status 429 | 503 `rpc_unavailable`, no fabricated state |
| RPC 500 on wallet read | `getAccountInfo` throws status 500 | 503 `rpc_unavailable` |
| RPC timeout on wallet read | `getAccountInfo` throws timeout error | 503 `rpc_unavailable` |
| Vault balance RPC failure | `getBalance` throws | 503; balance never fabricated as 0 |
| Signature history failure | `getSignaturesForAddress` throws | 503; no partial history shown |
| Transaction fetch failure | `getTransaction` throws | 503; no silently dropped events |
| RPC fully offline | `state.offline = true` | 503 `rpc_unavailable` |

### Backend

| Scenario | Injection | Expected |
| --- | --- | --- |
| Oversized body | 100 KB POST with 64 KB limit | 413 `request_too_large` |
| Malformed JSON | `"{not json"` | 400 `invalid_request` |
| Unknown route | GET `/api/definitely/not/here` | 404 `not_found` envelope |
| Request IDs | any request | `x-request-id` header present |
| Readiness while offline | `state.offline = true` | `/api/ready` → 503 `not_ready` |
| Metrics endpoint | normal | `/api/metrics` returns counters |

### Recovery-safety (deterministic program guards)

| Scenario | Expected |
| --- | --- |
| Repeated guardian approval | 409 `duplicate_approval` |
| Approval by a non-guardian | 409 `unauthorized` |
| Approval with stale policy version | 422 `stale_policy` |
| Approval of an Executed request | 422 `invalid_state` |
| Execute before timelock elapses | `timelock_elapsed` |
| Expire a non-expired request | `not_expired` |
| Initiate while a request is active | plan warning "already active" |
| Two concurrent Pending requests | deterministic lowest active nonce surfaced |

### Network intel (Firecrawl)

| Scenario | Injection | Expected |
| --- | --- | --- |
| Firecrawl not configured | no `FIRECRAWL_API_KEY` | `available:false` `not_configured`; route still 200 |
| Firecrawl outage / 429 / empty page | failing fetch impl | `available:false`, no fabricated status, negative result cached |
| Status page operational / incident | canned markdown | `operational` / `degraded` with extracted incidents, `advisoryOnly: true` |

### AI / MCP

| Scenario | Injection | Expected |
| --- | --- | --- |
| Provider outage repeat | failing provider ≥ breaker threshold | `circuit_open` degraded outcome, fail-fast |
| Provider transient failure | fetch rejects | bounded retry, then degraded reply with reason |
| Degraded reply claims | degraded outcome | never claims recovery completion/approval |
| MCP tool under RPC failure | broken connection | `isError: true`, `rpc_unavailable`, no wallet/summary fields |
| MCP tool crash | raw exception | sanitized `unexpected_error`; secrets (`sk-…`, `Bearer`) never echoed |
| Invalid MCP arguments | bad address / out-of-range nonce | predictable error envelope |

### Frontend

| Scenario | Injection | Expected |
| --- | --- | --- |
| Network failure | `fetch` throws | `ApiRequestError` status 0 `network_error` |
| 429 without envelope | empty 429 body | friendly `rate_limited` message |
| 5xx without envelope | HTML 502 body | friendly `server_error` message |
| 429 with envelope | server JSON error | server code/message preserved |
| Unreadable success body | invalid JSON with 200 | `invalid_response` |

## Known limitations

- The mock connection simulates RPC semantics; real cluster quirks (rate
  limiter behaviour, websocket disconnects) are approximated only.
- Failure injection covers the backend/MCP/AI/frontend API layer; browser
  UI component-level failure injection (render crashes, navigation during
  pending requests) is not yet automated.
- No database exists in ReKey (state is on-chain); "database unavailable"
  maps to the RPC-unavailable path.
- Metrics are in-process and reset on restart; a shared metrics backend is
  future work.
