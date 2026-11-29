# ReKey Error Handling

This document describes how errors are classified, transported, logged and
retried across the ReKey stack (API server, MCP server, AI assistant,
frontend). It is kept aligned with the code: `server/services/rekey.ts`
(`RekeyError`), `server/index.ts` (central error handler),
`server/resilience/*`, `server/observability/*`, and `src/api/client.ts`.

## Error taxonomy

| Class | Examples | Retry? | User-facing behaviour |
| --- | --- | --- | --- |
| Invalid input | `invalid_address`, `invalid_argument`, `missing_argument`, `invalid_nonce`, `unknown_action`, `invalid_request` | Never | 400 with a specific code; fixing the input is the only remedy |
| Not found | `wallet_not_found`, `request_not_found`, `unknown_tool` | Never | 404; a missing account is a fact, not a failure |
| Recovery-safety rejection | `duplicate_approval`, `unauthorized`, `stale_policy`, `invalid_state`, `timelock_elapsed`, `not_expired`, `threshold_not_reached`, `same_owner`, `invalid_threshold`, `duplicate_guardian`, `owner_as_guardian` | Never | 409/422; deterministic program rules, deterministic rejections |
| Rate limiting | `rate_limited` | After delay | 429; bounded client-side backoff is allowed |
| Transient infrastructure | `rpc_unavailable`, `server_error`, `timeout`, `network_error` | Yes, bounded | 503/0; retry with jittered exponential backoff, then degrade |
| Quota / auth (AI provider) | `missing_key`, `invalid_key`, `rate_limited`, `unreachable` | Once, then degrade | AI assistant returns a deterministic degraded reply |
| Internal | `internal_error`, `unexpected_error` | Never (same request) | 500 / sanitized MCP error; logged with correlation ID |

Never confuse: an error is not a failed transaction, a timeout is not a
rollback, and missing data is not a successful empty result.

## Error response schema (API)

Every non-2xx API response uses the frozen envelope from
`shared/types.ts` (`ApiErrorBody`):

```json
{
  "error": {
    "code": "rpc_unavailable",
    "message": "The Solana RPC is temporarily unavailable. Try again shortly.",
    "details": {}
  }
}
```

- `code` is a stable machine-readable identifier from the taxonomy above.
- `message` is safe for display and never contains stack traces, provider
  output, URLs with credentials, or secret material.
- `details` is optional structured context (for example field-level
  validation failures).

The central Fastify error handler (`server/index.ts`, `setErrorHandler`)
maps:

- `RekeyError` → its own `code` and `status`.
- Fastify body-size limit → 413 `request_too_large`.
- Fastify schema/validation failures → 400 `invalid_request`.
- Malformed JSON (`FST_ERR_CTP_INVALID_JSON`) → 400 `invalid_request`.
- Any other framework-generated 4xx → 400 `invalid_request`.
- Everything else → 500 `internal_error`, fully sanitized.
- Unknown routes → 404 `not_found` via `setNotFoundHandler`.

Every response carries an `X-Request-Id` header (UUID) for correlation.

## MCP tool errors

MCP tools never throw raw errors across the transport. Failures are mapped
by `toToolErrorResult` (`server/mcp/index.ts`) into
`{ isError: true, content: [ { type: "text", text } ] }` where `text` is a
JSON envelope `{ error: { code, message } }`:

- `RekeyError` → its code and message (for example `rpc_unavailable`,
  `wallet_not_found`).
- Any unexpected exception → `unexpected_error` with a generic message;
  stack traces and provider internals are never echoed to the agent.
- A failed read-only tool is always `isError: true`; it is never rendered
  as a verified wallet status.

## AI assistant failures

`callProvider` (`server/ai/assistant.ts`) returns an `AiOutcome` with
`degraded: true` and a `reason` instead of throwing. Failure reasons:
`missing_key`, `invalid_key`, `unreachable`, `rate_limited`,
`provider_error`, `malformed_response`, `schema_invalid`, `circuit_open`.

- Transient provider failures are retried a bounded number of times with
  jittered backoff, then reported as degraded.
- A module-level circuit breaker (`providerBreaker`) trips after repeated
  provider failures and fails fast with `circuit_open`.
- Degraded replies are deterministic fallback text: basic explanations and
  guidance only. They never invent guardian approvals, recovery
  eligibility, transaction confirmations, balances, recovery completion, or
  verified security scores, and they say explicitly that live data could
  not be retrieved.

## Retry rules

Retries are implemented once, in `server/resilience/retry.ts`
(`withRetry`), and are:

- **Bounded**: default 3 attempts.
- **Exponential with full jitter**: `delay = random(0, min(cap, base * 2^attempt))`.
- **Transient-only**: the default predicate retries HTTP 429 and 5xx only.
- **Idempotency-aware**: reads may retry; state-changing instructions are
  never retried automatically.

Never retried: invalid input, authorization failures, deterministic program
errors (`RekeyError` with a 4xx/409 status), user-rejected signatures, and
operations with unknown submission outcomes unless the original transaction
is reconciled first.

## Frontend error handling

`src/api/client.ts` maps every failure to a typed `ApiRequestError`
(`status`, `code`, `message`):

- Network failure → `network_error` (status 0); timeout → `timeout`
  (15 s ceiling via `AbortSignal.timeout`).
- Unreadable success body → `invalid_response`.
- 429 without a usable envelope → friendly `rate_limited` message.
- 5xx without a usable envelope → friendly `server_error` message.
- A server-provided error envelope always wins (its `code`/`message` are
  preserved verbatim).

## Logging and redaction

Structured JSON lines on stdout via `server/observability/logger.ts`.
Each entry includes `time`, `level`, `service`, `env`, `message`,
`requestId`, `operation`, `errorCode`, `errorClass`, `durationMs`,
`retryCount`, `signature`, `context`. Raw error messages are never logged —
only a `messageClass` (see `describeError`). Any key matching
`/key|secret|token|seed|phrase|password|credential|authorization|cookie/i`
is recursively redacted, strings are capped, and objects are depth-limited.
Private keys, seed phrases, tokens, and full sensitive wallet metadata are
never logged.

## Metrics

In-process counters and latency summaries (`server/observability/metrics.ts`)
exposed at `GET /api/metrics`: `api_errors` (per code and 4xx/5xx),
`rpc_failures`, `ai_provider_failures` (per reason), `mcp_tool_failures`
(per code), `firecrawl_failures` (per reason), request latency per route
(including `firecrawl_scrape`), and retry counters. Series are bounded to
avoid unbounded memory growth.

## Firecrawl network intelligence

`GET /api/network/status` and the `rekey_get_network_status` MCP tool return
advisory third-party content scraped from the public Solana status page via
Firecrawl. The feature never blocks on failure: without `FIRECRAWL_API_KEY`
it returns `{ available: false, reason: "not_configured" }`; on scrape
failure, HTTP errors, or unusable content it returns
`{ available: false, reason: "scrape_failed" | "empty_result" }`. A status
is only ever reported from actually retrieved content, marked
`advisoryOnly: true`, and cached for 5 minutes to limit provider spend.
