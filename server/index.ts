/**
 * ReKey application API.
 *
 * READ-ONLY by design. There is no endpoint that signs or submits a transaction.
 * `POST /api/recovery/plan` prepares an unsigned instruction plan that the
 * frontend hands to the user's own wallet adapter.
 */

import Fastify, { type FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Connection } from "@solana/web3.js";
import type { ApiErrorBody, RecoveryAction } from "../shared/types.ts";
import { API_VERSION, assertMainnetBlocked, loadConfig, type ServerConfig } from "./config.ts";
import { createConnection } from "./solana/read.ts";
import { RekeyError, RekeyService } from "./services/rekey.ts";
import { getNetworkIntel } from "./services/networkIntel.ts";
import { callProvider, toReply, type AiIntent } from "./ai/assistant.ts";
import { createLogger, describeError } from "./observability/logger.ts";
import { incrementCounter, observeLatency, snapshotMetrics } from "./observability/metrics.ts";
import { createMcpServer } from "./mcp/index.ts";
import { createCredentialStore } from "./auth/store.ts";
import { PasskeyError, PasskeyService } from "./auth/webauthn.ts";

export interface BuildOptions {
  config?: ServerConfig;
  connection?: Connection;
}

export async function buildServer(options: BuildOptions = {}): Promise<FastifyInstance> {
  const config = options.config ?? loadConfig();
  assertMainnetBlocked(config);

  const connection = options.connection ?? createConnection();
  const service = new RekeyService(connection);
  const logger = createLogger("rekey-api", config.cluster);
  const app = Fastify({
    logger: false,
    // Correlation: every request gets a fresh UUID id, echoed back to the
    // client in the X-Request-Id response header.
    genReqId: () => randomUUID(),
    // Phase Five: bounded request size and safe timeouts.
    bodyLimit: 64 * 1024,
    connectionTimeout: 10_000,
    requestTimeout: 30_000,
    keepAliveTimeout: 30_000,
  });

  // V-2: CORS is an explicit allowlist, never "*". Deployments must set
  // REKEY_CORS_ORIGINS to the exact frontend origin(s); the frontend and
  // backend deployment settings have to agree (see render.yaml). Non-browser
  // clients and same-origin calls send no Origin header and are unaffected.
  const corsOrigins = config.corsOrigins;
  app.addHook("onRequest", async (request, reply) => {
    const origin = request.headers.origin;
    if (!origin) return;
    if (corsOrigins.includes(origin)) {
      reply.header("Access-Control-Allow-Origin", origin);
      reply.header("Vary", "Origin");
      if (request.method === "OPTIONS") {
        reply.header("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
        reply.header("Access-Control-Allow-Headers", "Content-Type, Authorization");
        reply.header("Access-Control-Max-Age", "600");
        return reply.status(204).send();
      }
      return;
    }
    const body: ApiErrorBody = {
      error: {
        code: "origin_not_allowed",
        message: "This origin is not allowed to call the ReKey API.",
      },
    };
    return reply.status(403).send(body);
  });

  // V-2: lightweight in-memory rate limiting (per IP, sliding window). The
  // AI assist endpoint calls an external paid provider and gets the tightest
  // budget; the plan endpoint validates against live chain state and is next.
  const rateLimits: Array<{ path: string | null; prefix?: boolean; max: number; windowMs: number }> = [
    { path: "/api/ai/assist", max: config.rateLimitAiPerMinute, windowMs: 60_000 },
    { path: "/api/recovery/plan", max: config.rateLimitPlanPerMinute, windowMs: 60_000 },
    { path: "/api/wallet/:address/risk", max: 6, windowMs: 60_000 },
    { path: "/api/auth", prefix: true, max: 30, windowMs: 60_000 },
    { path: "/mcp", max: Math.min(config.rateLimitPerMinute, 60), windowMs: 60_000 },
    { path: null, max: config.rateLimitPerMinute, windowMs: 60_000 },
  ];
  const rateBuckets = new Map<string, { windowStart: number; count: number }>();
  app.addHook("onRequest", async (request, reply) => {
    const routePath = request.url.split("?")[0];
    const limit =
      rateLimits.find((r) =>
        r.path !== null &&
        ((r.prefix ?? false)
          ? routePath.startsWith(r.path)
          : (r.path === routePath ||
            (r.path === "/api/wallet/:address/risk" && /^\/api\/wallet\/[^/]+\/risk$/.test(routePath))))
      ) ?? rateLimits[rateLimits.length - 1];
    const key = `${limit.max}:${request.ip}:${limit.path ?? "*"}`;
    const now = Date.now();
    if (rateBuckets.size > 10_000) {
      for (const [staleKey, staleBucket] of rateBuckets) {
        if (now - staleBucket.windowStart >= limit.windowMs) rateBuckets.delete(staleKey);
      }
    }
    const bucket = rateBuckets.get(key);
    if (!bucket || now - bucket.windowStart >= limit.windowMs) {
      rateBuckets.set(key, { windowStart: now, count: 1 });
      return;
    }
    bucket.count += 1;
    if (bucket.count > limit.max) {
      const body: ApiErrorBody = {
        error: {
          code: "rate_limited",
          message: "Too many requests. Slow down and try again shortly.",
        },
      };
      return reply.status(429).send(body);
    }
  });

  app.addHook("onRequest", async (request, reply) => {
    reply.header("X-Request-Id", request.id);
  });

  app.addHook("onSend", async (_request, reply, payload) => {
    reply.header("X-ReKey-API-Version", API_VERSION);
    return payload;
  });

  app.addHook("onResponse", async (request, reply) => {
    observeLatency(`${request.method} ${request.url.split("?")[0]}`, reply.elapsedTime);
    if (reply.statusCode >= 500) {
      incrementCounter("api_errors", "5xx");
    } else if (reply.statusCode >= 400) {
      incrementCounter("api_errors", "4xx");
    }
  });

  app.setErrorHandler((error, request, reply) => {
    const requestId = request.id;
    const operation = `${request.method} ${request.url.split("?")[0]}`;
    if (error instanceof PasskeyError) {
      incrementCounter("api_errors", error.code);
      logger.warn("passkey request failed", {
        requestId,
        operation,
        errorCode: error.code,
        context: { status: error.status },
      });
      const body: ApiErrorBody = {
        error: { code: error.code, message: error.message },
      };
      return reply.status(error.status).send(body);
    }
    if (error instanceof RekeyError) {
      incrementCounter("api_errors", error.code);
      logger.warn("request failed", {
        requestId,
        operation,
        errorCode: error.code,
        context: { status: error.status },
      });
      const body: ApiErrorBody = {
        error: { code: error.code, message: error.message, details: error.details },
      };
      return reply.status(error.status).send(body);
    }
    const validation = error as { statusCode?: number; validation?: unknown };
    if (validation?.validation) {
      incrementCounter("api_errors", "invalid_request");
      logger.warn("request body failed validation", { requestId, operation, errorCode: "invalid_request" });
      const body: ApiErrorBody = {
        error: { code: "invalid_request", message: "The request body is invalid." },
      };
      return reply.status(400).send(body);
    }
    if (validation?.statusCode === 413 || (error as { code?: string })?.code === "FST_ERR_CTP_BODY_TOO_LARGE") {
      incrementCounter("api_errors", "request_too_large");
      logger.warn("request body exceeded the size limit", { requestId, operation, errorCode: "request_too_large" });
      const body: ApiErrorBody = {
        error: { code: "request_too_large", message: "The request body is too large." },
      };
      return reply.status(413).send(body);
    }
    // Framework-generated 4xx (malformed JSON, unsupported media type, bad
    // URL parameters) are client errors, never internal errors.
    const framework = error as { statusCode?: number; code?: string };
    if (typeof framework?.statusCode === "number" && framework.statusCode >= 400 && framework.statusCode < 500) {
      incrementCounter("api_errors", "invalid_request");
      const isBadJson = framework.code === "FST_ERR_CTP_INVALID_JSON";
      logger.warn("request rejected as invalid", { requestId, operation, errorCode: "invalid_request" });
      const body: ApiErrorBody = {
        error: {
          code: "invalid_request",
          message: isBadJson ? "The request body is not valid JSON." : "The request could not be processed.",
        },
      };
      return reply.status(400).send(body);
    }
    incrementCounter("api_errors", "internal_error");
    const { errorCode, messageClass } = describeError(error);
    logger.error("unhandled request error", {
      requestId,
      operation,
      errorCode,
      context: { errorClass: messageClass },
    });
    // Sanitized: the response never contains stack traces or provider output.
    const body: ApiErrorBody = {
      error: { code: "internal_error", message: "Unexpected server error." },
    };
    return reply.status(500).send(body);
  });

  app.setNotFoundHandler((_request, reply) => {
    const body: ApiErrorBody = {
      error: { code: "not_found", message: "No such endpoint." },
    };
    return reply.status(404).send(body);
  });

  // --------------------------------------------------------------- MCP HTTP
  // Streamable HTTP is stateless: each POST gets an isolated server/transport
  // pair, so concurrent clients cannot collide on JSON-RPC request IDs. The
  // same read-only tool registry is shared with the local stdio transport.
  app.post("/mcp", async (request, reply) => {
    const { server: mcpServer } = createMcpServer({ config, connection });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      void transport.close().catch(() => undefined);
      void mcpServer.close().catch(() => undefined);
    };

    reply.hijack();
    reply.raw.once("close", close);
    try {
      await mcpServer.connect(transport);
      await transport.handleRequest(request.raw, reply.raw, request.body);
    } catch (error) {
      logger.error("MCP HTTP transport failed", {
        requestId: request.id,
        operation: "POST /mcp",
        errorCode: describeError(error).errorCode,
      });
      if (!reply.raw.headersSent) {
        reply.raw.statusCode = 500;
        reply.raw.setHeader("Content-Type", "application/json");
        reply.raw.end(JSON.stringify({
          jsonrpc: "2.0",
          error: { code: -32603, message: "The MCP request could not be processed." },
          id: null,
        }));
      }
      close();
    }
  });

  app.get("/mcp", async (_request, reply) => {
    return reply
      .header("Allow", "POST, OPTIONS")
      .status(405)
      .send({
        jsonrpc: "2.0",
        error: { code: -32000, message: "GET streaming is not available in stateless mode." },
        id: null,
      });
  });

  app.delete("/mcp", async (_request, reply) => {
    return reply
      .header("Allow", "POST, OPTIONS")
      .status(405)
      .send({
        jsonrpc: "2.0",
        error: { code: -32000, message: "Session termination is not available in stateless mode." },
        id: null,
      });
  });

  app.options("/mcp", async (_request, reply) => reply.status(204).send());

  // -------------------------------------------------------------- passkeys
  // Real WebAuthn authentication. Availability is explicit: with neither
  // DATABASE_URL nor PASSKEY_MEMORY_STORE=1 there is NO credential store and
  // every flow responds 503 instead of silently degrading to volatile memory.
  // A passkey session authenticates a dashboard identity only — it never
  // authorizes a Solana transaction; the wallet adapter signs everything.
  const credentialStore = createCredentialStore(process.env);
  let passkeys: PasskeyService | null = null;
  try {
    if (credentialStore && config.passkey.rpId && config.passkey.allowedOrigins.length > 0) {
      passkeys = new PasskeyService(credentialStore, config.passkey);
    }
  } catch (error) {
    logger.warn("passkey auth disabled", {
      operation: "buildServer",
      errorCode: error instanceof PasskeyError ? error.code : "unknown",
    });
  }

  const bearerToken = (request: { headers: Record<string, unknown> }): string | null => {
    const header = request.headers.authorization;
    if (typeof header !== "string") return null;
    const match = /^Bearer\s+(.+)$/i.exec(header.trim());
    return match ? match[1] : null;
  };

  const requirePasskeys = (): PasskeyService => {
    if (!passkeys) {
      throw new PasskeyError(
        "passkey_unavailable",
        "Passkey authentication is not configured on this deployment. Set DATABASE_URL (production) or PASSKEY_MEMORY_STORE=1 (local development only) plus PASSKEY_RP_ID and PASSKEY_ALLOWED_ORIGINS.",
        503,
      );
    }
    return passkeys;
  };

  app.get("/api/auth/passkeys/status", async () => {
    return {
      available: passkeys !== null,
      rpId: config.passkey.rpId || undefined,
      originsConfigured: config.passkey.allowedOrigins.length > 0,
      persistence: config.databaseUrl
        ? "postgres"
        : process.env.PASSKEY_MEMORY_STORE === "1"
          ? "memory"
          : "none",
      passkeySessionDoesNotAuthorizeTransactions: true,
    };
  });

  app.post("/api/auth/passkeys/register/options", async (request, reply) => {
    const service = requirePasskeys();
    const body = request.body as { userId?: string } | null;
    if (!body || typeof body.userId !== "string") {
      throw new PasskeyError("invalid_request", "userId is required.", 400);
    }
    const { options, expiresAt } = await service.registrationOptions(body.userId);
    return reply.send({
      options,
      expiresAt,
      passkeySessionDoesNotAuthorizeTransactions: true,
    });
  });

  app.post("/api/auth/passkeys/register/verify", async (request, reply) => {
    const service = requirePasskeys();
    const body = request.body as { userId?: string; response?: unknown } | null;
    if (!body || typeof body.userId !== "string" || !body.response) {
      throw new PasskeyError("invalid_request", "userId and response are required.", 400);
    }
    const { credential } = await service.verifyRegistration(
      body.userId,
      body.response as Parameters<PasskeyService["verifyRegistration"]>[1],
    );
    return reply.send({
      verified: true,
      credential: { id: credential.id, createdAt: credential.createdAt, deviceType: credential.deviceType },
      passkeySessionDoesNotAuthorizeTransactions: true,
    });
  });

  app.post("/api/auth/passkeys/authenticate/options", async (request, reply) => {
    const service = requirePasskeys();
    const body = request.body as { userId?: string } | null;
    const { options, expiresAt } = await service.authenticationOptions(body?.userId);
    return reply.send({
      options,
      expiresAt,
      passkeySessionDoesNotAuthorizeTransactions: true,
    });
  });

  app.post("/api/auth/passkeys/authenticate/verify", async (request, reply) => {
    const service = requirePasskeys();
    const body = request.body as { response?: unknown } | null;
    if (!body || !body.response) {
      throw new PasskeyError("invalid_request", "response is required.", 400);
    }
    const session = await service.verifyAuthentication(
      body.response as Parameters<PasskeyService["verifyAuthentication"]>[0],
    );
    return reply.send({
      session: { token: session.token, expiresAt: session.expiresAt },
      credential: { id: session.credentialId },
      userId: session.userId,
      passkeySessionDoesNotAuthorizeTransactions: true,
    });
  });

  app.get("/api/auth/session", async (request, reply) => {
    const service = requirePasskeys();
    const token = bearerToken(request);
    if (!token) {
      throw new PasskeyError("invalid_request", "A Bearer session token is required.", 401);
    }
    const session = await service.validateSession(token);
    return reply.send({
      authenticated: true,
      userId: session.userId,
      credentialId: session.credentialId,
      expiresAt: session.expiresAt,
      passkeySessionDoesNotAuthorizeTransactions: true,
    });
  });

  app.post("/api/auth/logout", async (request, reply) => {
    const service = requirePasskeys();
    const token = bearerToken(request);
    if (!token) {
      throw new PasskeyError("invalid_request", "A Bearer session token is required.", 401);
    }
    await service.logout(token);
    return reply.send({ ok: true, passkeySessionDoesNotAuthorizeTransactions: true });
  });

  app.post<{ Params: { id: string } }>("/api/auth/passkeys/credentials/:id/revoke", async (request, reply) => {
    const service = requirePasskeys();
    const token = bearerToken(request);
    if (!token) {
      throw new PasskeyError("invalid_request", "A Bearer session token is required.", 401);
    }
    const session = await service.validateSession(token);
    await service.revokeCredential(session, request.params.id);
    return reply.send({
      ok: true,
      revoked: request.params.id,
      passkeySessionDoesNotAuthorizeTransactions: true,
    });
  });

  // ---------------------------------------------------------------- health
  // V-2: health checks are CACHED. The previous handler called the RPC and,
  // when an AI key was configured, an authenticated provider endpoint on
  // every health poll — expensive, unauthenticated and easily abused. Probe
  // results are cached for HEALTH_TTL_SECONDS; `time` stays live for probes.
  const HEALTH_TTL_SECONDS = 30;
  let healthCache: {
    at: number;
    rpcReachable: boolean;
    programDeployed: boolean;
    aiReachable: boolean;
  } | null = null;

  async function probeHealth() {
    if (healthCache && Date.now() / 1000 - healthCache.at < HEALTH_TTL_SECONDS) {
      return healthCache;
    }
    const { rpcReachable, programDeployed } = await service.readiness(config.programId);

    let aiReachable = false;
    if (config.ai.configured) {
      for (const provider of config.ai.providers) {
        try {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 5000);
          const response = await fetch(`${provider.baseUrl.replace(/\/$/, "")}/models`, {
            headers: { Authorization: `Bearer ${provider.apiKey}` },
            signal: controller.signal,
          });
          clearTimeout(timer);
          if (response.ok) {
            aiReachable = true;
            break;
          }
        } catch {
          // Try the next provider in the fallback chain.
        }
      }
    }

    healthCache = { at: Date.now() / 1000, rpcReachable, programDeployed, aiReachable };
    return healthCache;
  }

  app.get("/api/health", async () => {
    const cached = await probeHealth();
    return {
      ok: cached.rpcReachable,
      cluster: config.cluster,
      programId: config.programId,
      rpcReachable: cached.rpcReachable,
      programDeployed: cached.programDeployed,
      ai: {
        configured: config.ai.configured,
        reachable: cached.aiReachable,
        model: config.ai.configured ? config.ai.model : undefined,
      },
      version: API_VERSION,
      time: Math.floor(Date.now() / 1000),
    };
  });

  // Phase Five: readiness is separate from liveness — /api/health reports
  // component state, /api/ready says whether the service can do its job
  // (RPC reachable AND the ReKey program actually deployed).
  app.get("/api/ready", async (_request, reply) => {
    const { rpcReachable, programDeployed } = await service.readiness(config.programId);
    const ready = rpcReachable && programDeployed;
    if (!ready) {
      const body: ApiErrorBody = {
        error: {
          code: "not_ready",
          message: rpcReachable
            ? "The ReKey program is not deployed on the configured cluster."
            : "The Solana RPC is unreachable.",
        },
      };
      return reply.status(503).send(body);
    }
    return reply.send({ ready: true, cluster: config.cluster, time: Math.floor(Date.now() / 1000) });
  });

  // In-process metrics snapshot (JSON). Counters are bounded and contain no
  // user input beyond bounded labels (error codes, tool names, reasons).
  app.get("/api/metrics", async () => {
    return { ...snapshotMetrics(), time: Math.floor(Date.now() / 1000) };
  });

  // Firecrawl-powered advisory network status. Never protocol state: when the
  // provider is unconfigured or unreachable this returns available:false
  // instead of a fabricated status, and the route itself still succeeds.
  app.get("/api/network/status", async () => {
    const intel = await getNetworkIntel(config);
    return { ...intel, cluster: config.cluster, time: Math.floor(Date.now() / 1000) };
  });

  // ---------------------------------------------------------------- wallet
  app.get<{ Params: { address: string } }>("/api/wallet/:address", async (request, reply) => {
    const bundle = await service.loadWallet(request.params.address);
    return reply.send(bundle.summary);
  });

  app.get<{ Params: { address: string } }>(
    "/api/wallet/:address/recovery/requests",
    async (request, reply) => {
      const bundle = await service.loadWallet(request.params.address);
      return reply.send({
        requests: bundle.requests,
        requestsTruncated: !bundle.requestsComplete,
      });
    },
  );

  app.get<{ Params: { address: string; nonce: string } }>(
    "/api/wallet/:address/recovery/requests/:nonce",
    async (request, reply) => {
      const nonce = Number(request.params.nonce);
      if (!Number.isInteger(nonce)) {
        throw new RekeyError("invalid_nonce", "nonce must be an integer.", 400);
      }
      return reply.send(await service.getRequest(request.params.address, nonce));
    },
  );

  app.get<{ Params: { address: string }; Querystring: { limit?: string } }>(
    "/api/wallet/:address/activity",
    async (request, reply) => {
      const rawLimit = request.query.limit;
      if (rawLimit !== undefined && !/^\d+$/.test(rawLimit)) {
        throw new RekeyError("invalid_argument", "limit must be a positive integer.", 400);
      }
      const limit = rawLimit === undefined ? 50 : Number(rawLimit);
      const events = await service.activity(request.params.address, limit);
      return reply.send({ events });
    },
  );


  // User-triggered, read-only scan of recent wallet transactions. Firecrawl
  // enriches unknown program IDs only; it never supplies transaction history.
  app.get<{ Params: { address: string }; Querystring: { limit?: string } }>(
    "/api/wallet/:address/risk",
    async (request, reply) => {
      const rawLimit = request.query.limit;
      if (rawLimit !== undefined && !/^\\d+$/.test(rawLimit)) {
        throw new RekeyError("invalid_argument", "limit must be a positive integer.", 400);
      }
      const limit = rawLimit === undefined ? 40 : Number(rawLimit);
      if (limit < 1 || limit > 50) {
        throw new RekeyError("invalid_argument", "limit must be between 1 and 50.", 400);
      }
      const report = await service.scanWalletRisk(request.params.address, limit, config);
      return reply.send(report);
    },
  );

  app.get<{ Params: { address: string } }>(
    "/api/wallet/:address/rewards",
    async (request, reply) => {
      const bundle = await service.loadWallet(request.params.address);
      return reply.send({
        score: await service.score(bundle),
        rewards: await service.rewards(bundle),
        streakDays: 0,
      });
    },
  );

  app.get<{ Params: { address: string } }>(
    "/api/wallet/:address/score",
    async (request, reply) => {
      const bundle = await service.loadWallet(request.params.address);
      return reply.send(await service.score(bundle));
    },
  );

  // ------------------------------------------------------------------- AI
  app.post("/api/ai/assist", async (request, reply) => {
    const body = request.body as {
      address?: string;
      question?: string;
      intent?: string;
    } | null;

    if (!body || typeof body.address !== "string" || body.address.length === 0) {
      throw new RekeyError("invalid_request", "address is required.", 400);
    }

    const intent = normalizeIntent(body.intent);
    const question = typeof body.question === "string" ? body.question.slice(0, 2000) : "";

    let bundle;
    try {
      bundle = await service.loadWallet(body.address);
    } catch (error) {
      if (error instanceof RekeyError && error.status === 404) {
        throw new RekeyError(
          "wallet_not_found",
          "No ReKey wallet is configured for this address.",
          404,
        );
      }
      throw error;
    }

    const score = await service.score(bundle);
    const active = bundle.requests.find(
      (r) => r.status === "Pending" || r.status === "Approved",
    );

    const context = {
      address: body.address,
      owner: bundle.summary.owner,
      guardianCount: bundle.summary.policy.guardians.length,
      threshold: bundle.summary.policy.threshold,
      delaySeconds: bundle.summary.policy.delaySeconds,
      policyVersion: bundle.summary.policy.policyVersion,
      hasActiveRequest: Boolean(active),
      activeRequestSummary: active
        ? `nonce ${active.nonce}, status ${active.status}, unlocks at ${active.executeAfter}`
        : undefined,
      score,
      vaultBalanceLamports: bundle.summary.vaultBalanceLamports,
    };

    const outcome = await callProvider(
      {
        baseUrl: config.ai.baseUrl,
        apiKey: config.ai.apiKey,
        model: config.ai.model,
        timeoutMs: 20_000,
        providers: config.ai.providers,
      },
      intent,
      question,
      context,
    );
    if (outcome.degraded) {
      incrementCounter("ai_provider_failures", outcome.reason ?? "unknown");
      logger.warn("AI provider unavailable; deterministic fallback served", {
        requestId: request.id,
        operation: "POST /api/ai/assist",
        errorCode: outcome.reason,
      });
    }

    return reply.send(toReply(outcome));
  });

  // ------------------------------------------------------------ recovery plan
  app.post("/api/recovery/plan", async (request, reply) => {
    const body = request.body as {
      address?: string;
      wallet?: string;
      action?: string;
      newOwner?: string;
      nonce?: number;
      actor?: string;
      guardians?: string[];
      threshold?: number;
      delaySeconds?: number;
      amount?: number;
      recipient?: string;
    } | null;

    // AR-02: `wallet` (or the legacy `address`) is the wallet LOOKUP KEY — the
    // initial owner, which is the PDA seed. `actor` is the public key expected
    // to sign. They are separate roles and must not be conflated.
    const wallet = body?.wallet ?? body?.address;
    if (!body || !wallet || typeof wallet !== "string") {
      throw new RekeyError("invalid_request", "wallet is required.", 400);
    }
    const action = normalizeAction(body.action);
    const plan = await service.buildPlan(wallet, action, {
      newOwner: body.newOwner,
      nonce: body.nonce,
      actor: body.actor,
      guardians: body.guardians,
      threshold: body.threshold,
      delaySeconds: body.delaySeconds,
      amount: body.amount,
      recipient: body.recipient,
    });
    return reply.send(plan);
  });

  // AR-02: let a client discover which identity to use for a wallet.
  app.get<{ Params: { address: string }; Querystring: { actor?: string } }>(
    "/api/wallet/:address/resolve",
    async (request, reply) => {
      const bundle = await service.loadWallet(request.params.address);
      const actor = request.query.actor;
      const guardianIndex = actor
        ? bundle.summary.policy.guardians.findIndex((g) => g.address === actor)
        : -1;
      return reply.send({
        initialOwner: bundle.summary.initialOwner,
        currentOwner: bundle.summary.owner,
        isInitialOwner: actor === bundle.summary.initialOwner,
        isCurrentOwner: actor === bundle.summary.owner,
        isGuardian: guardianIndex >= 0,
        guardianIndex: guardianIndex >= 0 ? guardianIndex : null,
      });
    },
  );

  return app;
}

function normalizeIntent(value: unknown): AiIntent {
  if (
    value === "security_review" ||
    value === "guardian_advice" ||
    value === "recovery_help" ||
    value === "freeform"
  ) {
    return value;
  }
  return "freeform";
}

function normalizeAction(value: unknown): RecoveryAction {
  // AR-03: the three instructions the contract previously omitted are now
  // reachable through the API and the MCP Gateway.
  if (
    value === "initialize_wallet" ||
    value === "update_recovery_policy" ||
    value === "initiate" ||
    value === "approve" ||
    value === "cancel" ||
    value === "execute" ||
    value === "expire" ||
    value === "close_recovery_request" ||
    value === "withdraw_sol"
  ) {
    return value;
  }
  throw new RekeyError("unknown_action", "Unknown recovery action.", 400);
}

/** Entry point for `npm run server`. */
export async function start(): Promise<void> {
  const config = loadConfig();
  const app = await buildServer({ config });
  await app.listen({ port: config.port, host: "0.0.0.0" });
  process.stdout.write(
    `ReKey API listening on http://localhost:${config.port} (cluster=${config.cluster}, program=${config.programId})\n`,
  );

  // Phase Five: graceful shutdown — stop accepting, finish in-flight work,
  // then exit. Deployments (Render) send SIGTERM on redeploy.
  const shutdown = async (signal: string): Promise<void> => {
    process.stdout.write(`ReKey API received ${signal}; shutting down gracefully\n`);
    try {
      await app.close();
      process.exit(0);
    } catch {
      process.exit(1);
    }
  };
  process.once("SIGTERM", () => void shutdown("SIGTERM"));
  process.once("SIGINT", () => void shutdown("SIGINT"));
}

const isEntrypoint = process.argv[1]?.includes("server/index");
if (isEntrypoint) {
  start().catch((error) => {
    process.stderr.write(`ReKey API failed to start: ${String(error)}\n`);
    process.exit(1);
  });
}
