/**
 * Passkey (WebAuthn) authentication tests.
 *
 * Exercises the real @simplewebauthn/server verification path with genuine
 * P-256 keypairs and hand-built CBOR attestation/assertion objects:
 * success, expired and replayed challenges, wrong origin, wrong RP ID,
 * revoked credentials, counter regression, unknown credentials, bad
 * signatures, invalid input and the explicit 503 when no store is configured.
 */

import { test } from "node:test";
import { strict as assert } from "node:assert";
import { buildServer } from "../index.ts";
import { loadConfig } from "../config.ts";
import type { FastifyInstance } from "fastify";
import type { Connection } from "@solana/web3.js";
import { createMockConnection, createMockState } from "./mock-connection.ts";

const RP_ID = "rekey.test";
const ORIGIN = "https://app.rekey.test";
const PROGRAM_ID = "CuNNoYhAJsGNKZzi7NbEZjVTR2T8GUZyNKMN8SUPzRhS";

// ---------------------------------------------------------------- crypto ----

const subtle = globalThis.crypto.subtle;
const textEncoder = new TextEncoder();

type WebCryptoKey = Parameters<typeof subtle.sign>[1];
interface WebCryptoKeyPair {
  privateKey: WebCryptoKey;
  publicKey: WebCryptoKey;
}

interface KeyPairMaterial {
  privateKey: WebCryptoKey;
  publicKeyRaw: Uint8Array;
  cosePublicKey: Uint8Array;
}

function b64u(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

async function sha256(data: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await subtle.digest("SHA-256", data as unknown as ArrayBuffer));
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

async function generateP256(): Promise<KeyPairMaterial> {
  const pair = (await subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  )) as unknown as WebCryptoKeyPair;
  const publicKeyRaw = new Uint8Array(await subtle.exportKey("raw", pair.publicKey));
  const x = publicKeyRaw.slice(1, 33);
  const y = publicKeyRaw.slice(33, 65);
  const cosePublicKey = cborEncode(
    new Map<number, number | Uint8Array>([
      [1, 2],
      [3, -7],
      [-1, 1],
      [-2, x],
      [-3, y],
    ]),
  );
  return { privateKey: pair.privateKey, publicKeyRaw, cosePublicKey };
}

async function ecdsaDerSignature(key: WebCryptoKey, data: Uint8Array): Promise<Uint8Array> {
  const raw = new Uint8Array(await subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, data as unknown as ArrayBuffer));
  const derInteger = (component: Uint8Array): Uint8Array => {
    const padded = component[0] & 0x80 ? concat(Uint8Array.of(0), component) : component;
    return concat(Uint8Array.of(0x02, padded.length), padded);
  };
  const body = concat(
    derInteger(raw.slice(0, 32)),
    derInteger(raw.slice(32, 64)),
  );
  return concat(Uint8Array.of(0x30, body.length), body);
}

// ----------------------------------------------------------- CBOR encoder ---

type CborValue = number | string | Uint8Array | Map<CborValue, CborValue>;

function cborHead(major: number, length: number): Uint8Array {
  if (length < 24) return Uint8Array.of((major << 5) | length);
  if (length < 0x100) return Uint8Array.of((major << 5) | 24, length);
  if (length < 0x10000) return Uint8Array.of((major << 5) | 25, length >> 8, length & 0xff);
  throw new Error("length not supported by test CBOR encoder");
}

function cborEncode(value: CborValue): Uint8Array {
  if (typeof value === "number") {
    return value >= 0 ? cborHead(0, value) : cborHead(1, -value - 1);
  }
  if (typeof value === "string") {
    const payload = textEncoder.encode(value);
    return concat(cborHead(3, payload.length), payload);
  }
  if (value instanceof Uint8Array) {
    return concat(cborHead(2, value.length), value);
  }
  const parts: Uint8Array[] = [];
  for (const [key, entry] of value) {
    parts.push(concat(cborEncode(key), cborEncode(entry)));
  }
  return concat(cborHead(5, parts.length), ...parts);
}

// ------------------------------------------------ authenticator structures --

async function authenticatorData(options: {
  rpId: string;
  counter: number;
  attested?: { credentialId: Uint8Array; cosePublicKey: Uint8Array };
}): Promise<Uint8Array> {
  const rpIdHash = await sha256(textEncoder.encode(options.rpId));
  const counterBytes = new Uint8Array(4);
  new DataView(counterBytes.buffer).setUint32(0, options.counter, false);
  if (!options.attested) {
    return concat(rpIdHash, Uint8Array.of(0x05), counterBytes);
  }
  const { credentialId, cosePublicKey } = options.attested;
  const idLength = new Uint8Array(2);
  new DataView(idLength.buffer).setUint16(0, credentialId.length, false);
  return concat(
    rpIdHash,
    Uint8Array.of(0x45),
    counterBytes,
    new Uint8Array(16),
    idLength,
    credentialId,
    cosePublicKey,
  );
}

async function attestationObject(options: {
  rpId: string;
  credentialId: Uint8Array;
  cosePublicKey: Uint8Array;
}): Promise<Uint8Array> {
  const authData = await authenticatorData({
    rpId: options.rpId,
    counter: 0,
    attested: { credentialId: options.credentialId, cosePublicKey: options.cosePublicKey },
  });
  return cborEncode(
    new Map<string, CborValue>([
      ["fmt", "none"],
      ["attStmt", new Map()],
      ["authData", authData],
    ]),
  );
}

function clientData(type: string, challenge: string, origin: string): Uint8Array {
  return textEncoder.encode(JSON.stringify({ type, challenge, origin }));
}

// ------------------------------------------------------------------ setup ---

function passkeyConfig(overrides: Record<string, string> = {}) {
  return loadConfig({
    REKEY_ENV: "devnet",
    REKEY_PROGRAM_ID: PROGRAM_ID,
    SOLANA_RPC_URL: "http://127.0.0.1:8899",
    AI_API_KEY: "",
    PASSKEY_RP_ID: RP_ID,
    PASSKEY_RP_NAME: "ReKey Test",
    PASSKEY_ALLOWED_ORIGINS: ORIGIN,
    PASSKEY_SESSION_TTL_SECONDS: "3600",
    PASSKEY_CHALLENGE_TTL_SECONDS: "120",
    ...overrides,
  } as NodeJS.ProcessEnv);
}

async function makeApp(config = passkeyConfig()): Promise<FastifyInstance> {
  const connection = createMockConnection(createMockState()) as unknown as Connection;
  return buildServer({ config, connection });
}

const USER_ID = "user:passkey-test";

interface RegisteredKey {
  app: FastifyInstance;
  credentialId: string;
  keys: KeyPairMaterial;
}

async function registerCredential(
  app: FastifyInstance,
  options: { origin?: string; userId?: string } = {},
): Promise<{
  challenge: string;
  keys: KeyPairMaterial;
  credentialId: string;
  verifyStatus: number;
  verifyBody: any;
}> {
  const registerResponse = await app.inject({
    method: "POST",
    url: "/api/auth/passkeys/register/options",
    payload: { userId: options.userId ?? USER_ID },
  });
  assert.equal(registerResponse.statusCode, 200);
  const { options: webauthnOptions } = registerResponse.json();
  const keys = await generateP256();
  const credentialId = textEncoder.encode("test-credential-" + Math.random().toString(36).slice(2));
  const attObj = await attestationObject({ rpId: RP_ID, credentialId, cosePublicKey: keys.cosePublicKey });
  const clientDataJSON = clientData("webauthn.create", webauthnOptions.challenge, options.origin ?? ORIGIN);
  return {
    challenge: webauthnOptions.challenge,
    keys,
    credentialId: b64u(credentialId),
    ...(await (async () => {
      const verify = await app.inject({
        method: "POST",
        url: "/api/auth/passkeys/register/verify",
        payload: {
          userId: options.userId ?? USER_ID,
          response: {
            id: b64u(credentialId),
            rawId: b64u(credentialId),
            type: "public-key",
            response: { attestationObject: b64u(attObj), clientDataJSON: b64u(clientDataJSON) },
          },
        },
      });
      return { verifyStatus: verify.statusCode, verifyBody: verify.json() };
    })()),
  };
}

async function authenticate(
  app: FastifyInstance,
  key: { keys: KeyPairMaterial; credentialId: string },
  options: { counter: number; origin?: string; rpId?: string; signOver?: Uint8Array } = { counter: 1 },
): Promise<{ status: number; body: any }> {
  const optionsResponse = await app.inject({
    method: "POST",
    url: "/api/auth/passkeys/authenticate/options",
    payload: {},
  });
  assert.equal(optionsResponse.statusCode, 200);
  const { options: webauthnOptions } = optionsResponse.json();
  const clientDataJSON = clientData("webauthn.get", webauthnOptions.challenge, options.origin ?? ORIGIN);
  const authData = await authenticatorData({ rpId: options.rpId ?? RP_ID, counter: options.counter });
  const clientDataHash = await sha256(clientDataJSON);
  const data = options.signOver ?? concat(authData, clientDataHash);
  const signature = await ecdsaDerSignature(key.keys.privateKey, data);
  const response = await app.inject({
    method: "POST",
    url: "/api/auth/passkeys/authenticate/verify",
    payload: {
      response: {
        id: key.credentialId,
        rawId: key.credentialId,
        type: "public-key",
        response: {
          authenticatorData: b64u(authData),
          clientDataJSON: b64u(clientDataJSON),
          signature: b64u(signature),
          userHandle: b64u(textEncoder.encode(USER_ID)),
        },
      },
    },
  });
  return { status: response.statusCode, body: response.json() };
}

// ------------------------------------------------------------------ tests ---

test("passkey status reports explicit availability and the transaction boundary", async () => {
  process.env.PASSKEY_MEMORY_STORE = "1";
  delete process.env.DATABASE_URL;
  const app = await makeApp();
  const response = await app.inject({ method: "GET", url: "/api/auth/passkeys/status" });
  assert.equal(response.statusCode, 200);
  const body = response.json();
  assert.equal(body.available, true);
  assert.equal(body.rpId, RP_ID);
  assert.equal(body.persistence, "memory");
  assert.equal(body.passkeySessionDoesNotAuthorizeTransactions, true);
  await app.close();
});

test("registration and authentication issue a working session", async () => {
  process.env.PASSKEY_MEMORY_STORE = "1";
  delete process.env.DATABASE_URL;
  const app = await makeApp();
  const registration = await registerCredential(app);
  assert.equal(registration.verifyStatus, 200);
  assert.equal(registration.verifyBody.verified, true);
  assert.equal(registration.verifyBody.credential.id, registration.credentialId);

  const auth = await authenticate(app, { keys: registration.keys, credentialId: registration.credentialId }, { counter: 1 });
  assert.equal(auth.status, 200);
  const token = (auth.body.session as { token?: string } | undefined)?.token;
  assert.equal(typeof token, "string");
  assert.equal(auth.body.passkeySessionDoesNotAuthorizeTransactions, true);
  const session = await app.inject({
    method: "GET",
    url: "/api/auth/session",
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(session.statusCode, 200);
  assert.equal(session.json().authenticated, true);
  assert.equal(session.json().userId, USER_ID);
  assert.equal(session.json().passkeySessionDoesNotAuthorizeTransactions, true);

  const logout = await app.inject({
    method: "POST",
    url: "/api/auth/logout",
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(logout.statusCode, 200);
  const invalidated = await app.inject({
    method: "GET",
    url: "/api/auth/session",
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(invalidated.statusCode, 401);
  await app.close();
});

test("expired challenge is rejected", async () => {
  process.env.PASSKEY_MEMORY_STORE = "1";
  delete process.env.DATABASE_URL;
  const app = await makeApp(passkeyConfig({ PASSKEY_CHALLENGE_TTL_SECONDS: "-1" }));
  const registration = await registerCredential(app);
  assert.equal(registration.verifyStatus, 401);
  assert.equal(registration.verifyBody.error.code, "expired_challenge");
  await app.close();
});

test("challenge replay is rejected (single use)", async () => {
  process.env.PASSKEY_MEMORY_STORE = "1";
  delete process.env.DATABASE_URL;
  const app = await makeApp();
  const registration = await registerCredential(app);
  assert.equal(registration.verifyStatus, 200);

  const keys2 = await generateP256();
  const credentialId2 = textEncoder.encode("replay-credential");
  const attObj = await attestationObject({ rpId: RP_ID, credentialId: credentialId2, cosePublicKey: keys2.cosePublicKey });
  const replay = await app.inject({
    method: "POST",
    url: "/api/auth/passkeys/register/verify",
    payload: {
      userId: USER_ID,
      response: {
        id: b64u(credentialId2),
        rawId: b64u(credentialId2),
        type: "public-key",
        response: {
          attestationObject: b64u(attObj),
          clientDataJSON: b64u(clientData("webauthn.create", registration.challenge, ORIGIN)),
        },
      },
    },
  });
  assert.equal(replay.statusCode, 401);
  assert.equal(replay.json().error.code, "unknown_challenge");
  await app.close();
});

test("wrong origin is rejected", async () => {
  process.env.PASSKEY_MEMORY_STORE = "1";
  delete process.env.DATABASE_URL;
  const app = await makeApp();
  const registration = await registerCredential(app, { origin: "https://evil.example" });
  assert.equal(registration.verifyStatus, 401);
  assert.equal(registration.verifyBody.error.code, "origin_mismatch");
  await app.close();
});

test("wrong RP ID hash is rejected", async () => {
  process.env.PASSKEY_MEMORY_STORE = "1";
  delete process.env.DATABASE_URL;
  const app = await makeApp();
  const optionsResponse = await app.inject({
    method: "POST",
    url: "/api/auth/passkeys/register/options",
    payload: { userId: USER_ID },
  });
  const { options } = optionsResponse.json();
  const keys = await generateP256();
  const credentialId = textEncoder.encode("wrong-rp-credential");
  const attObj = await attestationObject({ rpId: "other.domain", credentialId, cosePublicKey: keys.cosePublicKey });
  const verify = await app.inject({
    method: "POST",
    url: "/api/auth/passkeys/register/verify",
    payload: {
      userId: USER_ID,
      response: {
        id: b64u(credentialId),
        rawId: b64u(credentialId),
        type: "public-key",
        response: {
          attestationObject: b64u(attObj),
          clientDataJSON: b64u(clientData("webauthn.create", options.challenge, ORIGIN)),
        },
      },
    },
  });
  assert.equal(verify.statusCode, 401);
  assert.equal(verify.json().error.code, "rp_mismatch");
  await app.close();
});

test("revoked credential cannot authenticate and its sessions die", async () => {
  process.env.PASSKEY_MEMORY_STORE = "1";
  delete process.env.DATABASE_URL;
  const app = await makeApp();
  const registration = await registerCredential(app);
  assert.equal(registration.verifyStatus, 200);

  const first = await authenticate(app, registration, { counter: 1 });
  assert.equal(first.status, 200);
  const token = (first.body.session as { token?: string } | undefined)?.token ?? "";

  const revoke = await app.inject({
    method: "POST",
    url: `/api/auth/passkeys/credentials/${registration.credentialId}/revoke`,
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(revoke.statusCode, 200);

  const invalidated = await app.inject({
    method: "GET",
    url: "/api/auth/session",
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(invalidated.statusCode, 401);

  const second = await authenticate(app, registration, { counter: 2 });
  assert.equal(second.status, 401);
  assert.equal(second.body.error.code, "revoked_credential");
  await app.close();
});

test("counter regression is rejected", async () => {
  process.env.PASSKEY_MEMORY_STORE = "1";
  delete process.env.DATABASE_URL;
  const app = await makeApp();
  const registration = await registerCredential(app);
  assert.equal(registration.verifyStatus, 200);

  const first = await authenticate(app, registration, { counter: 5 });
  assert.equal(first.status, 200);
  const second = await authenticate(app, registration, { counter: 5 });
  assert.equal(second.status, 401);
  assert.equal(second.body.error.code, "counter_mismatch");
  await app.close();
});

test("unknown credential is rejected", async () => {
  process.env.PASSKEY_MEMORY_STORE = "1";
  delete process.env.DATABASE_URL;
  const app = await makeApp();
  const keys = await generateP256();
  const unknownId = b64u(textEncoder.encode("never-registered"));
  const result = await authenticate(app, { keys, credentialId: unknownId }, { counter: 1 });
  assert.equal(result.status, 401);
  assert.equal(result.body.error.code, "unknown_credential");
  await app.close();
});

test("bad signature is rejected", async () => {
  process.env.PASSKEY_MEMORY_STORE = "1";
  delete process.env.DATABASE_URL;
  const app = await makeApp();
  const registration = await registerCredential(app);
  assert.equal(registration.verifyStatus, 200);
  const wrongData = textEncoder.encode("signed-by-someone-else");
  const result = await authenticate(app, registration, { counter: 1, signOver: wrongData });
  assert.equal(result.status, 401);
  assert.equal(result.body.error.code, "verification_failed");
  await app.close();
});

test("invalid userId is rejected", async () => {
  process.env.PASSKEY_MEMORY_STORE = "1";
  delete process.env.DATABASE_URL;
  const app = await makeApp();
  const response = await app.inject({
    method: "POST",
    url: "/api/auth/passkeys/register/options",
    payload: { userId: "not a valid user id!" },
  });
  assert.equal(response.statusCode, 400);
  assert.equal(response.json().error.code, "invalid_request");
  await app.close();
});

test("without a credential store the endpoints respond 503, never a silent fallback", async () => {
  const previousMemory = process.env.PASSKEY_MEMORY_STORE;
  const previousDatabase = process.env.DATABASE_URL;
  delete process.env.PASSKEY_MEMORY_STORE;
  delete process.env.DATABASE_URL;
  try {
    const app = await makeApp();
    const status = await app.inject({ method: "GET", url: "/api/auth/passkeys/status" });
    assert.equal(status.statusCode, 200);
    assert.equal(status.json().available, false);
    assert.equal(status.json().persistence, "none");

    const options = await app.inject({
      method: "POST",
      url: "/api/auth/passkeys/register/options",
      payload: { userId: USER_ID },
    });
    assert.equal(options.statusCode, 503);
    assert.equal(options.json().error.code, "passkey_unavailable");

    const auth = await app.inject({
      method: "POST",
      url: "/api/auth/passkeys/authenticate/options",
      payload: {},
    });
    assert.equal(auth.statusCode, 503);
    await app.close();
  } finally {
    if (previousMemory !== undefined) process.env.PASSKEY_MEMORY_STORE = previousMemory;
    if (previousDatabase !== undefined) process.env.DATABASE_URL = previousDatabase;
  }
});
