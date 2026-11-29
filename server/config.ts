/**
 * Environment configuration for the ReKey API.
 *
 * Never logs or returns secret values. Placeholders only in `.env.example`.
 */

import type { Cluster } from "../shared/types.ts";
import { PROGRAM_ID_STRING } from "./solana/read.ts";

export interface ServerConfig {
  cluster: Cluster;
  rpcUrl: string;
  programId: string;
  port: number;
  /**
   * V-2: CORS allowlist for browser clients. Empty means no cross-origin
   * browser access at all. Production MUST set REKEY_CORS_ORIGINS to the
   * exact frontend origin(s); frontend and backend deployment settings have
   * to agree (see render.yaml).
   */
  corsOrigins: string[];
  /** V-2: per-IP rate limits, requests per minute. */
  rateLimitPerMinute: number;
  rateLimitAiPerMinute: number;
  rateLimitPlanPerMinute: number;
  ai: {
    baseUrl: string;
    apiKey: string;
    model: string;
    configured: boolean;
    /**
     * Ordered OpenAI-compatible fallback chain (AI Orchestration). The first
     * entry mirrors baseUrl/apiKey/model; later entries are used when earlier
     * providers fail transiently or return unusable output.
     */
    providers: Array<{ name: string; baseUrl: string; apiKey: string; model: string }>;
  };
  /**
   * Firecrawl (optional): enables the advisory network-intelligence scrape.
   * Without a key the network status feature degrades to an explicit
   * not_configured outcome; nothing else in the service depends on it.
   */
  firecrawl: {
    apiKey: string;
    configured: boolean;
  };
  /**
   * Postgres connection string for durable passkey credential storage.
   * Empty means no durable store: passkey auth stays unavailable unless
   * PASSKEY_MEMORY_STORE=1 is set explicitly (tests/local dev only).
   */
  databaseUrl: string;
  passkey: {
    rpId: string;
    rpName: string;
    allowedOrigins: string[];
    sessionTtlSeconds: number;
    challengeTtlSeconds: number;
  };
  version: string;
}

export const API_VERSION = "1.0.0";

function pick(...values: Array<string | undefined>): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
  }
  return undefined;
}

function normalizeBaseUrl(url: string): string {
  return url
    .replace(/\/+$/, "")
    .replace(/\/chat\/completions$/i, "");
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const rawCluster = (env.REKEY_ENV ?? "devnet").toLowerCase();
  const cluster: Cluster =
    rawCluster === "mainnet" || rawCluster === "localnet" ? rawCluster : "devnet";

  const defaultRpc =
    cluster === "localnet" ? "http://127.0.0.1:8899" : "https://api.devnet.solana.com";

  // NVIDIA NIM hosts chat models from many vendors under one base URL and key,
  // so fallback entries prefer the NVIDIA endpoint unless explicitly overridden.
  const nimBaseUrl = pick(env.NVIDIA_BASE_URL, env.NVIDIA_NIM_API_BASE) ?? "";
  const nimApiKey = pick(env.NVIDIA_API_KEY, env.NVIDIA_API_KEY1) ?? "";
  const baseUrl = normalizeBaseUrl(
    pick(
      env.AI_BASE_URL,
      nimBaseUrl,
      env.INVOKE_URL,
      "https://integrate.api.nvidia.com/v1",
    )!,
  );

  const apiKey = pick(env.AI_API_KEY, nimApiKey) ?? "";
  const model = pick(env.AI_MODEL, env.MISTRAL_MODEL, env.NVIDIA_SAFETY_MODEL, "mistralai/mistral-large-4-1t-a52b")!;

  const fallbackKey = pick(env.MISTRAL_API_KEY, env.MINIMAX_API_KEY, env.KIMI_API_KEY, nimApiKey, env.AI_API_KEY) ?? "";
  const providers = [
    { name: "primary", baseUrl, apiKey, model },
    ...(pick(env.MISTRAL_MODEL)
      ? [{
          name: "mistral",
          baseUrl: normalizeBaseUrl(pick(env.MISTRAL_BASE_URL, nimBaseUrl, "https://api.mistral.ai/v1")!),
          apiKey: pick(env.MISTRAL_API_KEY, fallbackKey) ?? "",
          model: pick(env.MISTRAL_MODEL)!,
        }]
      : []),
    ...(pick(env.MINIMAX_MODEL)
      ? [{
          name: "minimax",
          baseUrl: normalizeBaseUrl(pick(env.MINIMAX_BASE_URL, nimBaseUrl, "https://api.minimax.chat/v1")!),
          apiKey: pick(env.MINIMAX_API_KEY, fallbackKey) ?? "",
          model: pick(env.MINIMAX_MODEL)!,
        }]
      : []),
    ...(pick(env.KIMI_MODEL)
      ? [{
          name: "kimi",
          baseUrl: normalizeBaseUrl(pick(env.KIMI_BASE_URL, nimBaseUrl, "https://api.moonshot.cn/v1")!),
          apiKey: pick(env.KIMI_API_KEY, fallbackKey) ?? "",
          model: pick(env.KIMI_MODEL)!,
        }]
      : []),
  ]
    .filter((provider) => provider.apiKey.length > 0)
    .filter(
      (provider, index, all) =>
        all.findIndex((other) => other.baseUrl === provider.baseUrl && other.model === provider.model) === index,
    );

  return {
    cluster,
    rpcUrl: pick(env.SOLANA_RPC_URL, defaultRpc)!,
    programId: pick(env.REKEY_PROGRAM_ID, PROGRAM_ID_STRING)!,
    port: Number(pick(env.PORT, "8787")),
    corsOrigins: (env.REKEY_CORS_ORIGINS ?? "")
      .split(",")
      .map((value) => value.trim())
      .filter((value) => value.length > 0),
    rateLimitPerMinute: Number(pick(env.REKEY_RATE_LIMIT_RPM, "120")),
    rateLimitAiPerMinute: Number(pick(env.REKEY_RATE_LIMIT_AI_RPM, "10")),
    rateLimitPlanPerMinute: Number(pick(env.REKEY_RATE_LIMIT_PLAN_RPM, "30")),
    ai: {
      baseUrl,
      apiKey,
      model,
      configured: providers.length > 0,
      providers,
    },
    firecrawl: {
      apiKey: pick(env.FIRECRAWL_API_KEY) ?? "",
      configured: (env.FIRECRAWL_API_KEY ?? "").trim().length > 0,
    },
    databaseUrl: pick(env.DATABASE_URL) ?? "",
    passkey: {
      rpId: pick(env.PASSKEY_RP_ID) ?? "",
      rpName: pick(env.PASSKEY_RP_NAME, "ReKey")!,
      allowedOrigins: (env.PASSKEY_ALLOWED_ORIGINS ?? "")
        .split(",")
        .map((value) => value.trim())
        .filter((value) => value.length > 0),
      sessionTtlSeconds: Number(pick(env.PASSKEY_SESSION_TTL_SECONDS, "43200")),
      challengeTtlSeconds: Number(pick(env.PASSKEY_CHALLENGE_TTL_SECONDS, "120")),
    },
    version: API_VERSION,
  };
}

/**
 * Mainnet is blocked by default. The program has not been audited and the owner
 * explicitly forbade Mainnet deployment.
 */
export function assertMainnetBlocked(config: ServerConfig): void {
  if (config.cluster === "mainnet" && process.env.REKEY_ALLOW_MAINNET !== "1") {
    throw new Error(
      "Mainnet is disabled. Set REKEY_ALLOW_MAINNET=1 only with explicit owner approval.",
    );
  }
}
