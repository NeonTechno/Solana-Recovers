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
// ---------------------------------------------------------------- passkeys --
// Browser-side WebAuthn ceremonies against the ReKey passkey API. A passkey
// session authenticates a dashboard identity ONLY — it never authorizes a
// Solana transaction; every on-chain action is signed by the user's wallet.

import { startAuthentication, startRegistration } from "@simplewebauthn/browser";

export interface PasskeyStatus {
  available: boolean;
  rpId?: string;
  originsConfigured: boolean;
  persistence: "postgres" | "memory" | "none";
  passkeySessionDoesNotAuthorizeTransactions: boolean;
}

export interface PasskeySessionInfo {
  authenticated: boolean;
  userId: string;
  credentialId: string;
  expiresAt: number;
  passkeySessionDoesNotAuthorizeTransactions: boolean;
}

const PASSKEY_SESSION_KEY = "rekey.passkey.session";

export function getStoredPasskeyToken(): string | null {
  try {
    return localStorage.getItem(PASSKEY_SESSION_KEY);
  } catch {
    return null;
  }
}

export function clearStoredPasskeyToken(): void {
  try {
    localStorage.removeItem(PASSKEY_SESSION_KEY);
  } catch {
    // Storage unavailable (private mode): nothing to clear.
  }
}

export function getPasskeyStatus(signal?: AbortSignal): Promise<PasskeyStatus> {
  return requestJson<PasskeyStatus>("/api/auth/passkeys/status", { signal });
}

export async function registerPasskey(userId: string): Promise<{ credentialId: string }> {
  const { options } = await requestJson<{
    options: Parameters<typeof startRegistration>[0]["optionsJSON"];
  }>("/api/auth/passkeys/register/options", {
    method: "POST",
    body: JSON.stringify({ userId }),
  });
  const attestation = await startRegistration({ optionsJSON: options });
  const result = await requestJson<{ credential: { id: string } }>(
    "/api/auth/passkeys/register/verify",
    { method: "POST", body: JSON.stringify({ userId, response: attestation }) },
  );
  return { credentialId: result.credential.id };
}

export async function authenticatePasskey(userId?: string): Promise<PasskeySessionInfo> {
  const { options } = await requestJson<{
    options: Parameters<typeof startAuthentication>[0]["optionsJSON"];
  }>("/api/auth/passkeys/authenticate/options", {
    method: "POST",
    body: JSON.stringify(userId ? { userId } : {}),
  });
  const assertion = await startAuthentication({ optionsJSON: options });
  const result = await requestJson<{
    session: { token: string; expiresAt: number };
    userId: string;
    credential: { id: string };
  }>("/api/auth/passkeys/authenticate/verify", {
    method: "POST",
    body: JSON.stringify({ response: assertion }),
  });
  try {
    localStorage.setItem(PASSKEY_SESSION_KEY, result.session.token);
  } catch {
    // Storage unavailable: the session simply will not persist across reloads.
  }
  return {
    authenticated: true,
    userId: result.userId,
    credentialId: result.credential.id,
    expiresAt: result.session.expiresAt,
    passkeySessionDoesNotAuthorizeTransactions: true,
  };
}

export async function getPasskeySession(signal?: AbortSignal): Promise<PasskeySessionInfo> {
  const token = getStoredPasskeyToken();
  if (!token) throw new ApiRequestError("No passkey session is stored locally.", 401, "no_session");
  return requestJson<PasskeySessionInfo>("/api/auth/session", {
    headers: { Authorization: `Bearer ${token}` },
    signal,
  });
}

export async function logoutPasskey(): Promise<void> {
  const token = getStoredPasskeyToken();
  if (token) {
    await requestJson<{ ok: boolean }>("/api/auth/logout", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });
  }
  clearStoredPasskeyToken();
}

export async function revokePasskey(credentialId: string): Promise<void> {
  const token = getStoredPasskeyToken();
  if (!token) throw new ApiRequestError("A passkey session is required.", 401, "no_session");
  await requestJson(`/api/auth/passkeys/credentials/${encodeURIComponent(credentialId)}/revoke`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
  });
  clearStoredPasskeyToken();
}
