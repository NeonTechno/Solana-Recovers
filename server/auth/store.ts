/**
 * Durable credential and session persistence for ReKey passkey auth.
 *
 * SECURITY: Postgres is the only production store. The in-memory store exists
 * strictly for tests and explicitly-flagged local development — it never runs
 * as a silent fallback. When neither DATABASE_URL nor PASSKEY_MEMORY_STORE=1
 * is configured, `createCredentialStore` returns null and the auth routes
 * respond 503 instead of degrading to volatile storage.
 *
 * Session tokens are returned to the client in full but only their SHA-256
 * hash is persisted, so a database leak cannot be replayed as a session.
 */

import { Pool } from "pg";

export interface StoredCredential {
  /** WebAuthn credential ID (base64url). */
  id: string;
  /** ReKey account identifier this credential is bound to. */
  userId: string;
  /** COSE public key (base64url) used to verify assertions. */
  publicKey: string;
  /** Last observed signature counter. */
  counter: number;
  /** "singleDevice" | "multiDevice" (from SimpleWebAuthn). */
  deviceType: string;
  backedUp: boolean;
  transports?: string[];
  createdAt: number;
  revoked: boolean;
}

export interface AuthSessionRecord {
  /** SHA-256 hex hash of the opaque session token. */
  tokenHash: string;
  credentialId: string;
  userId: string;
  createdAt: number;
  expiresAt: number;
}

export interface CredentialStore {
  readonly kind: "postgres" | "memory";
  putCredential(credential: StoredCredential): Promise<void>;
  getCredential(id: string): Promise<StoredCredential | null>;
  listCredentials(userId: string): Promise<StoredCredential[]>;
  revokeCredential(id: string): Promise<void>;
  updateCounter(id: string, counter: number): Promise<void>;
  putSession(session: AuthSessionRecord): Promise<void>;
  getSession(tokenHash: string): Promise<AuthSessionRecord | null>;
  invalidateSession(tokenHash: string): Promise<void>;
  invalidateSessionsForCredential(credentialId: string): Promise<void>;
  deleteExpiredSessions(): Promise<void>;
}

export class StorageUnavailableError extends Error {
  readonly code = "storage_unavailable";
  constructor(cause: unknown) {
    super("Passkey credential storage is temporarily unavailable.");
    this.name = "StorageUnavailableError";
    this.cause = cause;
  }
}

export class MemoryCredentialStore implements CredentialStore {
  readonly kind = "memory" as const;
  private readonly credentials = new Map<string, StoredCredential>();
  private readonly sessions = new Map<string, AuthSessionRecord>();

  async putCredential(credential: StoredCredential): Promise<void> {
    this.credentials.set(credential.id, { ...credential, transports: credential.transports ? [...credential.transports] : undefined });
  }

  async getCredential(id: string): Promise<StoredCredential | null> {
    const credential = this.credentials.get(id);
    return credential ? { ...credential, transports: credential.transports ? [...credential.transports] : undefined } : null;
  }

  async listCredentials(userId: string): Promise<StoredCredential[]> {
    return [...this.credentials.values()]
      .filter((credential) => credential.userId === userId)
      .map((credential) => ({ ...credential, transports: credential.transports ? [...credential.transports] : undefined }))
      .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  }

  async revokeCredential(id: string): Promise<void> {
    const credential = this.credentials.get(id);
    if (credential) this.credentials.set(id, { ...credential, revoked: true });
  }

  async updateCounter(id: string, counter: number): Promise<void> {
    const credential = this.credentials.get(id);
    if (credential) this.credentials.set(id, { ...credential, counter });
  }

  async putSession(session: AuthSessionRecord): Promise<void> {
    this.sessions.set(session.tokenHash, { ...session });
  }

  async getSession(tokenHash: string): Promise<AuthSessionRecord | null> {
    const session = this.sessions.get(tokenHash);
    if (!session) return null;
    if (session.expiresAt <= Math.floor(Date.now() / 1000)) {
      this.sessions.delete(tokenHash);
      return null;
    }
    return { ...session };
  }

  async invalidateSession(tokenHash: string): Promise<void> {
    this.sessions.delete(tokenHash);
  }

  async invalidateSessionsForCredential(credentialId: string): Promise<void> {
    for (const [hash, session] of this.sessions) {
      if (session.credentialId === credentialId) this.sessions.delete(hash);
    }
  }

  async deleteExpiredSessions(): Promise<void> {
    const now = Math.floor(Date.now() / 1000);
    for (const [hash, session] of this.sessions) {
      if (session.expiresAt <= now) this.sessions.delete(hash);
    }
  }
}

const SCHEMA_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS passkey_credentials (
     id TEXT PRIMARY KEY,
     user_id TEXT NOT NULL,
     public_key TEXT NOT NULL,
     counter BIGINT NOT NULL DEFAULT 0,
     device_type TEXT NOT NULL DEFAULT 'singleDevice',
     backed_up BOOLEAN NOT NULL DEFAULT FALSE,
     transports TEXT[],
     created_at BIGINT NOT NULL,
     revoked BOOLEAN NOT NULL DEFAULT FALSE
   )`,
  `CREATE INDEX IF NOT EXISTS passkey_credentials_user_idx ON passkey_credentials (user_id)`,
  `CREATE TABLE IF NOT EXISTS passkey_sessions (
     token_hash TEXT PRIMARY KEY,
     credential_id TEXT NOT NULL,
     user_id TEXT NOT NULL,
     created_at BIGINT NOT NULL,
     expires_at BIGINT NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS passkey_sessions_credential_idx ON passkey_sessions (credential_id)`,
  `CREATE INDEX IF NOT EXISTS passkey_sessions_expiry_idx ON passkey_sessions (expires_at)`,
];

export class PostgresCredentialStore implements CredentialStore {
  readonly kind = "postgres" as const;
  private readonly connectionString: string;
  private pool: Pool | null = null;
  private schemaReady: Promise<void> | null = null;

  constructor(connectionString: string) {
    this.connectionString = connectionString;
  }

  private pg(): Pool {
    if (!this.pool) {
      this.pool = new Pool({ connectionString: this.connectionString, max: 5, connectionTimeoutMillis: 5_000 });
    }
    return this.pool;
  }

  private async withPg<T>(operation: (client: Pool) => Promise<T>): Promise<T> {
    await this.ensureSchema();
    try {
      return await operation(this.pg());
    } catch (error) {
      throw new StorageUnavailableError(error);
    }
  }

  private ensureSchema(): Promise<void> {
    if (!this.schemaReady) {
      this.schemaReady = (async () => {
        try {
          const pool = this.pg();
          for (const statement of SCHEMA_STATEMENTS) {
            await pool.query(statement);
          }
        } catch (error) {
          this.schemaReady = null;
          throw new StorageUnavailableError(error);
        }
      })();
    }
    return this.schemaReady;
  }

  /** Runs the documented migration (server/migrations/001_passkeys.sql). */
  async migrate(): Promise<void> {
    await this.ensureSchema();
  }

  async putCredential(credential: StoredCredential): Promise<void> {
    await this.withPg((pool) =>
      pool.query(
        `INSERT INTO passkey_credentials
           (id, user_id, public_key, counter, device_type, backed_up, transports, created_at, revoked)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         ON CONFLICT (id) DO UPDATE SET
           counter = EXCLUDED.counter,
           device_type = EXCLUDED.device_type,
           backed_up = EXCLUDED.backed_up,
           transports = EXCLUDED.transports,
           revoked = EXCLUDED.revoked`,
        [
          credential.id,
          credential.userId,
          credential.publicKey,
          credential.counter,
          credential.deviceType,
          credential.backedUp,
          credential.transports ?? null,
          credential.createdAt,
          credential.revoked,
        ],
      ),
    ).then(() => undefined);
  }

  private mapCredential(row: {
    id: string;
    user_id: string;
    public_key: string;
    counter: string | number;
    device_type: string;
    backed_up: boolean;
    transports: string[] | null;
    created_at: string | number;
    revoked: boolean;
  }): StoredCredential {
    return {
      id: row.id,
      userId: row.user_id,
      publicKey: row.public_key,
      counter: Number(row.counter),
      deviceType: row.device_type,
      backedUp: row.backed_up,
      transports: row.transports ?? undefined,
      createdAt: Number(row.created_at),
      revoked: row.revoked,
    };
  }

  async getCredential(id: string): Promise<StoredCredential | null> {
    const result = await this.withPg((pool) =>
      pool.query(`SELECT * FROM passkey_credentials WHERE id = $1`, [id]),
    );
    return result.rows.length > 0 ? this.mapCredential(result.rows[0]) : null;
  }

  async listCredentials(userId: string): Promise<StoredCredential[]> {
    const result = await this.withPg((pool) =>
      pool.query(`SELECT * FROM passkey_credentials WHERE user_id = $1 ORDER BY created_at ASC, id ASC`, [userId]),
    );
    return result.rows.map((row) => this.mapCredential(row));
  }

  async revokeCredential(id: string): Promise<void> {
    await this.withPg((pool) =>
      pool.query(`UPDATE passkey_credentials SET revoked = TRUE WHERE id = $1`, [id]),
    ).then(() => undefined);
  }

  async updateCounter(id: string, counter: number): Promise<void> {
    await this.withPg((pool) =>
      pool.query(`UPDATE passkey_credentials SET counter = $2 WHERE id = $1`, [id, counter]),
    ).then(() => undefined);
  }

  async putSession(session: AuthSessionRecord): Promise<void> {
    await this.withPg((pool) =>
      pool.query(
        `INSERT INTO passkey_sessions (token_hash, credential_id, user_id, created_at, expires_at)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (token_hash) DO UPDATE SET expires_at = EXCLUDED.expires_at`,
        [session.tokenHash, session.credentialId, session.userId, session.createdAt, session.expiresAt],
      ),
    ).then(() => undefined);
  }

  async getSession(tokenHash: string): Promise<AuthSessionRecord | null> {
    const now = Math.floor(Date.now() / 1000);
    const result = await this.withPg((pool) =>
      pool.query(`SELECT * FROM passkey_sessions WHERE token_hash = $1 AND expires_at > $2`, [tokenHash, now]),
    );
    const row = result.rows[0];
    if (!row) return null;
    return {
      tokenHash: row.token_hash,
      credentialId: row.credential_id,
      userId: row.user_id,
      createdAt: Number(row.created_at),
      expiresAt: Number(row.expires_at),
    };
  }

  async invalidateSession(tokenHash: string): Promise<void> {
    await this.withPg((pool) => pool.query(`DELETE FROM passkey_sessions WHERE token_hash = $1`, [tokenHash])).then(() => undefined);
  }

  async invalidateSessionsForCredential(credentialId: string): Promise<void> {
    await this.withPg((pool) =>
      pool.query(`DELETE FROM passkey_sessions WHERE credential_id = $1`, [credentialId]),
    ).then(() => undefined);
  }

  async deleteExpiredSessions(): Promise<void> {
    await this.withPg((pool) =>
      pool.query(`DELETE FROM passkey_sessions WHERE expires_at <= $1`, [Math.floor(Date.now() / 1000)]),
    ).then(() => undefined);
  }
}

/**
 * Resolves the credential store for the current deployment.
 *
 * - DATABASE_URL set        -> durable Postgres store.
 * - PASSKEY_MEMORY_STORE=1  -> explicit, non-default in-memory store (tests/dev).
 * - otherwise               -> null: passkey routes must respond 503.
 */
export function createCredentialStore(env: NodeJS.ProcessEnv = process.env): CredentialStore | null {
  const databaseUrl = env.DATABASE_URL?.trim();
  if (databaseUrl) return new PostgresCredentialStore(databaseUrl);
  if (env.PASSKEY_MEMORY_STORE === "1") return new MemoryCredentialStore();
  return null;
}
