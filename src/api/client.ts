import type {
  ActivityEvent,
  AiAssistantReply,
  ApiErrorBody,
  ApiHealth,
  AssistantIntent,
  NetworkIntel,
  RecoveryAction,
  RecoveryPlan,
  RecoveryRequestView,
  RewardsResponse,
  WalletSummary,
  WalletRiskReport,
} from "./types";

/**
 * V-3: the API base URL is configuration, not a hardcoded localhost.
 *
 * Resolution order:
 *   1. VITE_API_BASE_URL build-time env var (set in render.yaml for the
 *      production static site; optional locally).
 *   2. In development (vite dev), localhost:8787 so `npm run dev` keeps
 *      working with zero setup.
 *   3. In a production build, same-origin: the API is expected on the same
 *      domain or behind the same reverse proxy as the frontend.
 */
function resolveApiBaseUrl(): string {
  const env = (import.meta as unknown as { env?: Record<string, string | undefined> }).env ?? {};
  const configured = env.VITE_API_BASE_URL?.trim();
  if (configured) return configured.replace(/\/$/, "");
  if (env.DEV) return "http://localhost:8787";
  if (typeof window !== "undefined") return window.location.origin;
  return "http://localhost:8787";
}

export const API_BASE_URL = resolveApiBaseUrl();
const API_TIMEOUT_MS = 15_000;

export class ApiRequestError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(message: string, status: number, code: string) {
    super(message);
    this.name = "ApiRequestError";
    this.status = status;
    this.code = code;
  }
}

/**
 * Friendly fallbacks for failures that arrive without a usable error
 * envelope (empty proxy bodies, HTML error pages). 429 and 5xx are
 * retryable-with-delay situations and must not read as user mistakes.
 */
function friendlyHttpFailure(status: number): { message: string; code: string } {
  if (status === 429) {
    return {
      message: "The ReKey API is receiving too many requests right now. Wait a moment and try again.",
      code: "rate_limited",
    };
  }
  if (status >= 500) {
    return {
      message: "The ReKey API is temporarily unavailable. Try again shortly.",
      code: "server_error",
    };
  }
  return { message: `The ReKey API returned HTTP ${status}.`, code: "http_error" };
}

async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  let response: Response;
  const timeoutSignal = AbortSignal.timeout(API_TIMEOUT_MS);
  const signal = init?.signal ? AbortSignal.any([init.signal, timeoutSignal]) : timeoutSignal;
  try {
    response = await fetch(`${API_BASE_URL}${path}`, {
      ...init,
      signal,
      headers: {
        Accept: "application/json",
        ...(init?.body ? { "Content-Type": "application/json; charset=utf-8" } : {}),
        ...init?.headers,
      },
    });
  } catch {
    throw new ApiRequestError(
      timeoutSignal.aborted
        ? "The ReKey API request timed out. Check the service and try again."
        : "The ReKey API could not be reached. Check that it is running and try again.",
      0,
      timeoutSignal.aborted ? "timeout" : "network_error",
    );
  }

  if (!response.ok) {
    let body: ApiErrorBody | null = null;
    try {
      body = await response.json() as ApiErrorBody;
    } catch {
      // Some proxies return an empty body for upstream failures.
    }
    const fallback = friendlyHttpFailure(response.status);
    throw new ApiRequestError(
      body?.error?.message ?? fallback.message,
      response.status,
      body?.error?.code ?? fallback.code,
    );
  }

  try {
    return await response.json() as T;
  } catch {
    throw new ApiRequestError("The ReKey API returned an unreadable response. Try again.", response.status, "invalid_response");
  }
}

const walletPath = (address: string) => `/api/wallet/${encodeURIComponent(address)}`;

export function getHealth(signal?: AbortSignal): Promise<ApiHealth> {
  return requestJson<ApiHealth>("/api/health", { signal });
}

export function getNetworkIntel(signal?: AbortSignal): Promise<NetworkIntel> {
  return requestJson<NetworkIntel>("/api/network/status", { signal });
}

export function getWalletSummary(address: string, signal?: AbortSignal): Promise<WalletSummary> {
  return requestJson<WalletSummary>(walletPath(address), { signal });
}

export async function getActivity(address: string, signal?: AbortSignal): Promise<ActivityEvent[]> {
  const result = await requestJson<{ events: ActivityEvent[] }>(`${walletPath(address)}/activity`, { signal });
  return result.events;
}

export function getWalletRisk(address: string, signal?: AbortSignal): Promise<WalletRiskReport> {
  return requestJson<WalletRiskReport>(`${walletPath(address)}/risk?limit=40`, { signal });
}

export async function getRecoveryRequests(address: string, signal?: AbortSignal): Promise<RecoveryRequestView[]> {
  const result = await requestJson<{ requests: RecoveryRequestView[] }>(`${walletPath(address)}/recovery/requests`, { signal });
  return result.requests;
}

export function getRewards(address: string, signal?: AbortSignal): Promise<RewardsResponse> {
  return requestJson<RewardsResponse>(`${walletPath(address)}/rewards`, { signal });
}

export function askAssistant(
  address: string,
  question: string,
  intent: AssistantIntent,
  signal?: AbortSignal,
): Promise<AiAssistantReply> {
  return requestJson<AiAssistantReply>("/api/ai/assist", {
    method: "POST",
    body: JSON.stringify({ address, question, intent }),
    signal,
  });
}

export function createRecoveryPlan(
  address: string,
  action: RecoveryAction,
  options: { newOwner?: string; nonce?: number } = {},
): Promise<RecoveryPlan> {
  return requestJson<RecoveryPlan>("/api/recovery/plan", {
    method: "POST",
    body: JSON.stringify({ address, action, ...options }),
  });
}