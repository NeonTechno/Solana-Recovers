/**
 * ReKey passkey (WebAuthn) authentication service.
 *
 * Wraps @simplewebauthn/server v13 with:
 * - single-use, server-issued challenges with a TTL (replay prevention);
 * - RP ID / origin validation delegated to the library (verified against
 *   configured values only);
 * - durable credentials via the CredentialStore (no silent in-memory fallback);
 * - opaque session tokens (32 random bytes) persisted only as SHA-256 hashes;
 * - credential revocation with immediate session invalidation.
 *
 * SECURITY BOUNDARY: a passkey session authenticates a ReKey account for
 * dashboard/personalization purposes ONLY. It never authorizes a Solana
 * transaction. Every on-chain action must still be signed by the user's own
 * wallet through the wallet adapter.
 */

import { createHash, randomBytes } from "node:crypto";
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
  type AuthenticatorTransportFuture,
} from "@simplewebauthn/server";
import type {
  AuthSessionRecord,
  CredentialStore,
  StoredCredential,
} from "./store.ts";
import { StorageUnavailableError } from "./store.ts";

export type PasskeyErrorCode =
  | "invalid_request"
  | "passkey_unavailable"
  | "unknown_credential"
  | "revoked_credential"
  | "unknown_challenge"
  | "expired_challenge"
  | "challenge_replayed"
  | "invalid_challenge"
  | "verification_failed"
  | "origin_mismatch"
  | "rp_mismatch"
  | "counter_mismatch"
  | "forbidden"
  | "storage_unavailable";

export class PasskeyError extends Error {
  readonly code: PasskeyErrorCode;
  readonly status: number;

  constructor(code: PasskeyErrorCode, message: string, status: number = 400) {
    super(message);
    this.name = "PasskeyError";
    this.code = code;
    this.status = status;
  }
}

export interface PasskeyConfig {
  rpId: string;
  rpName: string;
  allowedOrigins: string[];
  sessionTtlSeconds: number;
  challengeTtlSeconds: number;
}

interface ChallengeRecord {
  kind: "registration" | "authentication";
  userId: string | null;
  expiresAt: number;
}

export interface PasskeySessionIssued {
  token: string;
  expiresAt: number;
  credentialId: string;
  userId: string;
}

const MAX_CHALLENGES = 10_000;

function now(): number {
  return Math.floor(Date.now() / 1000);
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/**
 * Extracts the challenge the client's authenticator actually signed. This is
 * the lookup key for the single-use challenge store.
 */
function clientDataChallenge(response: { response: { clientDataJSON: string } }): string {
  try {
    const json = JSON.parse(Buffer.from(response.response.clientDataJSON, "base64url").toString("utf8"));
    if (typeof json?.challenge === "string" && json.challenge.length > 0) return json.challenge;
  } catch {
    // fall through
  }
  throw new PasskeyError("invalid_request", "The client data could not be read.", 400);
}

function classifyVerificationError(error: unknown): PasskeyError {
  const message = error instanceof Error ? error.message : String(error);
  if (/origin/i.test(message)) {
    return new PasskeyError("origin_mismatch", "The credential response origin does not match this deployment.", 401);
  }
  if (/rp id|rpid/i.test(message)) {
    return new PasskeyError("rp_mismatch", "The credential is not registered to this site.", 401);
  }
  if (/challenge/i.test(message)) {
    return new PasskeyError("invalid_challenge", "The credential response does not match the issued challenge.", 401);
  }
  if (/counter value/i.test(message)) {
    return new PasskeyError("counter_mismatch", "The authenticator counter regressed; possible cloned credential.", 401);
  }
  return new PasskeyError("verification_failed", "The credential response could not be verified.", 401);
}

export class PasskeyService {
  private readonly store: CredentialStore;
  private readonly config: PasskeyConfig;
  private readonly challenges = new Map<string, ChallengeRecord>();

  constructor(store: CredentialStore, config: PasskeyConfig) {
    this.store = store;
    this.config = config;
    if (!config.rpId) throw new PasskeyError("passkey_unavailable", "PASSKEY_RP_ID is not configured.", 503);
    if (config.allowedOrigins.length === 0) {
      throw new PasskeyError("passkey_unavailable", "PASSKEY_ALLOWED_ORIGINS is not configured.", 503);
    }
  }

  private saveChallenge(challenge: string, kind: ChallengeRecord["kind"], userId: string | null): number {
    if (this.challenges.size > MAX_CHALLENGES) {
      const nowSeconds = now();
      for (const [key, record] of this.challenges) {
        if (record.expiresAt <= nowSeconds) this.challenges.delete(key);
      }
      if (this.challenges.size > MAX_CHALLENGES) this.challenges.clear();
    }
    const expiresAt = now() + this.config.challengeTtlSeconds;
    this.challenges.set(challenge, { kind, userId, expiresAt });
    return expiresAt;
  }

  private takeChallenge(
    challenge: string,
    kind: ChallengeRecord["kind"],
    userId: string | null,
  ): void {
    const record = this.challenges.get(challenge);
    if (!record) {
      throw new PasskeyError("unknown_challenge", "No matching challenge. Start the passkey flow again.", 401);
    }
    this.challenges.delete(challenge);
    if (record.expiresAt <= now()) {
      throw new PasskeyError("expired_challenge", "The challenge expired. Start the passkey flow again.", 401);
    }
    if (record.kind !== kind) {
      throw new PasskeyError("invalid_challenge", "The challenge was issued for a different operation.", 401);
    }
    if (record.userId !== null && userId !== null && record.userId !== userId) {
      throw new PasskeyError("invalid_challenge", "The challenge belongs to a different account.", 401);
    }
  }

  async registrationOptions(userId: string): Promise<{
    options: Awaited<ReturnType<typeof generateRegistrationOptions>>;
    expiresAt: number;
  }> {
    this.assertValidUserId(userId);
    const existing = await this.listSafe(userId);
    const options = await generateRegistrationOptions({
      rpName: this.config.rpName,
      rpID: this.config.rpId,
      userName: userId,
      userID: new TextEncoder().encode(userId),
      userDisplayName: userId,
      attestationType: "none",
      authenticatorSelection: { residentKey: "preferred", userVerification: "required" },
      excludeCredentials: existing.map((credential) => ({
        id: credential.id,
        transports: credential.transports as AuthenticatorTransportFuture[] | undefined,
      })),
    });
    const expiresAt = this.saveChallenge(options.challenge, "registration", userId);
    return { options, expiresAt };
  }

  async verifyRegistration(
    userId: string,
    response: RegistrationResponseJSON,
  ): Promise<{ credential: StoredCredential }> {
    this.assertValidUserId(userId);
    const challenge = clientDataChallenge(response);
    this.takeChallenge(challenge, "registration", userId);
    let verification;
    try {
      verification = await verifyRegistrationResponse({
        response,
        expectedChallenge: challenge,
        expectedOrigin: this.config.allowedOrigins,
        expectedRPID: this.config.rpId,
        requireUserVerification: true,
      });
    } catch (error) {
      throw classifyVerificationError(error);
    }
    if (!verification.verified || !verification.registrationInfo) {
      throw new PasskeyError("verification_failed", "The credential response could not be verified.", 401);
    }
    const { credential } = verification.registrationInfo;
    const stored: StoredCredential = {
      id: credential.id,
      userId,
      publicKey: Buffer.from(credential.publicKey).toString("base64url"),
      counter: credential.counter,
      deviceType: verification.registrationInfo.credentialDeviceType,
      backedUp: verification.registrationInfo.credentialBackedUp,
      transports: credential.transports as string[] | undefined,
      createdAt: now(),
      revoked: false,
    };
    await this.putCredential(stored);
    return { credential: stored };
  }

  async authenticationOptions(userId?: string): Promise<{
    options: Awaited<ReturnType<typeof generateAuthenticationOptions>>;
    expiresAt: number;
  }> {
    let allowCredentials: { id: string; transports?: AuthenticatorTransportFuture[] }[] | undefined;
    if (userId !== undefined && userId.length > 0) {
      this.assertValidUserId(userId);
      const existing = await this.listSafe(userId);
      allowCredentials = existing.map((credential) => ({
        id: credential.id,
        transports: credential.transports as AuthenticatorTransportFuture[] | undefined,
      }));
    }
    const options = await generateAuthenticationOptions({
      rpID: this.config.rpId,
      userVerification: "required",
      allowCredentials,
    });
    const expiresAt = this.saveChallenge(options.challenge, "authentication", userId ?? null);
    return { options, expiresAt };
  }

  async verifyAuthentication(response: AuthenticationResponseJSON): Promise<PasskeySessionIssued> {
    const challenge = clientDataChallenge(response);
    this.takeChallenge(challenge, "authentication", null);
    const credential = await this.getCredentialSafe(response.id);
    if (!credential) {
      throw new PasskeyError("unknown_credential", "This passkey is not registered.", 401);
    }
    if (credential.revoked) {
      throw new PasskeyError("revoked_credential", "This passkey has been revoked.", 401);
    }
    let verification;
    try {
      verification = await verifyAuthenticationResponse({
        response,
        expectedChallenge: challenge,
        expectedOrigin: this.config.allowedOrigins,
        expectedRPID: this.config.rpId,
        requireUserVerification: true,
        credential: {
          id: credential.id,
          publicKey: new Uint8Array(Buffer.from(credential.publicKey, "base64url")),
          counter: credential.counter,
          transports: credential.transports as AuthenticatorTransportFuture[] | undefined,
        },
      });
    } catch (error) {
      throw classifyVerificationError(error);
    }
    if (!verification.verified) {
      throw new PasskeyError("verification_failed", "The credential response could not be verified.", 401);
    }
    await this.updateCounterSafe(credential.id, verification.authenticationInfo.newCounter);
    return this.issueSession(credential);
  }

  private issueSession(credential: StoredCredential): PasskeySessionIssued {
    const token = randomBytes(32).toString("base64url");
    const expiresAt = now() + this.config.sessionTtlSeconds;
    const session: AuthSessionRecord = {
      tokenHash: sha256Hex(token),
      credentialId: credential.id,
      userId: credential.userId,
      createdAt: now(),
      expiresAt,
    };
    void this.putSessionSafe(session);
    return { token, expiresAt, credentialId: credential.id, userId: credential.userId };
  }

  async validateSession(token: string): Promise<AuthSessionRecord> {
    if (typeof token !== "string" || token.length === 0) {
      throw new PasskeyError("invalid_request", "A session token is required.", 401);
    }
    const session = await this.getSessionSafe(sha256Hex(token));
    if (!session) {
      throw new PasskeyError("unknown_credential", "This session is invalid or has expired.", 401);
    }
    return session;
  }

  async logout(token: string): Promise<void> {
    if (typeof token !== "string" || token.length === 0) {
      throw new PasskeyError("invalid_request", "A session token is required.", 401);
    }
    await this.invalidateSessionSafe(sha256Hex(token));
  }

  async revokeCredential(session: AuthSessionRecord, credentialId: string): Promise<void> {
    const credential = await this.getCredentialSafe(credentialId);
    if (!credential || credential.userId !== session.userId) {
      throw new PasskeyError("forbidden", "This passkey does not belong to the authenticated account.", 403);
    }
    await this.revokeCredentialSafe(credentialId);
    await this.invalidateSessionsForCredentialSafe(credentialId);
  }

  private assertValidUserId(userId: string): void {
    if (typeof userId !== "string" || userId.length === 0 || userId.length > 128) {
      throw new PasskeyError("invalid_request", "userId must be a string of 1 to 128 characters.", 400);
    }
    if (!/^[A-Za-z0-9:_.@\-]+$/.test(userId)) {
      throw new PasskeyError("invalid_request", "userId contains unsupported characters.", 400);
    }
  }

  private async listSafe(userId: string): Promise<StoredCredential[]> {
    try {
      return await this.store.listCredentials(userId);
    } catch (error) {
      throw this.wrapStorage(error);
    }
  }

  private async getCredentialSafe(id: string): Promise<StoredCredential | null> {
    try {
      return await this.store.getCredential(id);
    } catch (error) {
      throw this.wrapStorage(error);
    }
  }

  private async putCredential(credential: StoredCredential): Promise<void> {
    try {
      await this.store.putCredential(credential);
    } catch (error) {
      throw this.wrapStorage(error);
    }
  }

  private async updateCounterSafe(id: string, counter: number): Promise<void> {
    try {
      await this.store.updateCounter(id, counter);
    } catch (error) {
      throw this.wrapStorage(error);
    }
  }

  private async putSessionSafe(session: AuthSessionRecord): Promise<void> {
    try {
      await this.store.putSession(session);
    } catch (error) {
      throw this.wrapStorage(error);
    }
  }

  private async getSessionSafe(tokenHash: string): Promise<AuthSessionRecord | null> {
    try {
      return await this.store.getSession(tokenHash);
    } catch (error) {
      throw this.wrapStorage(error);
    }
  }

  private async invalidateSessionSafe(tokenHash: string): Promise<void> {
    try {
      await this.store.invalidateSession(tokenHash);
    } catch (error) {
      throw this.wrapStorage(error);
    }
  }

  private async revokeCredentialSafe(id: string): Promise<void> {
    try {
      await this.store.revokeCredential(id);
    } catch (error) {
      throw this.wrapStorage(error);
    }
  }

  private async invalidateSessionsForCredentialSafe(credentialId: string): Promise<void> {
    try {
      await this.store.invalidateSessionsForCredential(credentialId);
    } catch (error) {
      throw this.wrapStorage(error);
    }
  }

  private wrapStorage(error: unknown): PasskeyError {
    if (error instanceof PasskeyError) return error;
    if (error instanceof StorageUnavailableError) {
      return new PasskeyError("storage_unavailable", error.message, 503);
    }
    return new PasskeyError("storage_unavailable", "Passkey credential storage is temporarily unavailable.", 503);
  }
}
