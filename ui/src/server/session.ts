import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from "node:crypto";
import { jwtVerify } from "jose";
import type { Pool } from "pg";
import type { SessionUser } from "../shared/types.js";

export type UiSession = SessionUser & {
  litellmKey: string;
  expiresAt: Date;
};

export function hashKey(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export class SessionStore {
  private readonly encryptionKey: Buffer;
  private readonly format: string;

  constructor(private readonly pool: Pool, secret: string) {
    this.encryptionKey = Buffer.from(hkdfSync("sha256", secret, "", "maas-ui/session-bearer/v1", 32));
    const keyId = createHash("sha256").update(this.encryptionKey).digest("hex").slice(0, 16);
    this.format = `v1.${keyId}.`;
  }

  private encrypt(bearer: string, sessionHash: string) {
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.encryptionKey, nonce);
    cipher.setAAD(Buffer.from(sessionHash));
    const ciphertext = Buffer.concat([cipher.update(bearer, "utf8"), cipher.final()]);
    return this.format + Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]).toString("base64url");
  }

  private decrypt(value: string, sessionHash: string) {
    if (!value.startsWith(this.format)) return undefined;
    const encrypted = Buffer.from(value.slice(this.format.length), "base64url");
    if (encrypted.length <= 28) return undefined;
    try {
      const cipher = createDecipheriv("aes-256-gcm", this.encryptionKey, encrypted.subarray(0, 12));
      cipher.setAAD(Buffer.from(sessionHash));
      cipher.setAuthTag(encrypted.subarray(12, 28));
      return Buffer.concat([cipher.update(encrypted.subarray(28)), cipher.final()]).toString("utf8");
    } catch {
      return undefined;
    }
  }

  async ready() {
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS maas_ui_sessions (
        id_hash text PRIMARY KEY,
        token_hash text NOT NULL,
        upstream_key text NOT NULL,
        user_id text NOT NULL,
        username text,
        requires_password_change boolean NOT NULL,
        expires_at timestamptz NOT NULL
      );
      ALTER TABLE maas_ui_sessions ADD COLUMN IF NOT EXISTS username text;
      CREATE INDEX IF NOT EXISTS maas_ui_sessions_expiry ON maas_ui_sessions (expires_at)
    `);
    // Erase legacy plaintext rows. A rotated key cannot decrypt rows from an older key ID.
    await this.pool.query(
      "DELETE FROM maas_ui_sessions WHERE upstream_key !~ $1",
      ["^v[0-9]+[.][a-f0-9]{16}[.][A-Za-z0-9_-]+$"]
    );
  }

  async create(session: UiSession) {
    const id = randomBytes(32).toString("base64url");
    const sessionHash = hashKey(id);
    await this.pool.query("DELETE FROM maas_ui_sessions WHERE expires_at <= now()");
    await this.pool.query(`
      INSERT INTO maas_ui_sessions
        (id_hash, token_hash, upstream_key, user_id, username, requires_password_change, expires_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7)
    `, [sessionHash, hashKey(session.litellmKey), this.encrypt(session.litellmKey, sessionHash),
      session.userId, session.username, session.requiresPasswordChange, session.expiresAt]);
    return id;
  }

  async get(id: string | undefined) {
    if (!id || !/^[A-Za-z0-9_-]{43}$/.test(id)) return undefined;
    const sessionHash = hashKey(id);
    const result = await this.pool.query<UiSession>(`
      SELECT s.user_id AS "userId", s.username, u.user_email AS "userEmail", u.user_role AS "userRole",
             s.upstream_key AS "litellmKey", s.expires_at AS "expiresAt",
             (s.requires_password_change OR COALESCE(u.password_reset_required, false)) AS "requiresPasswordChange"
      FROM maas_ui_sessions s
      JOIN "LiteLLM_VerificationToken" k ON k.token = s.token_hash AND k.user_id = s.user_id
      JOIN "LiteLLM_UserTable" u ON u.user_id = s.user_id
      WHERE s.id_hash = $1 AND s.expires_at > now() AND k.blocked IS DISTINCT FROM true
        AND (k.expires IS NULL OR k.expires > now() AT TIME ZONE 'UTC')
    `, [sessionHash]);
    const session = result.rows[0];
    if (!session) return undefined;
    const litellmKey = this.decrypt(session.litellmKey, sessionHash);
    return litellmKey ? { ...session, litellmKey } : undefined;
  }

  async revoke(id: string | undefined) {
    if (!id) return;
    await this.pool.query("DELETE FROM maas_ui_sessions WHERE id_hash = $1", [hashKey(id)]);
  }
}

export async function verifyLiteLLMToken(token: string, masterKey: string): Promise<UiSession> {
  const { payload } = await jwtVerify(token, new TextEncoder().encode(masterKey), {
    algorithms: ["HS256"], requiredClaims: ["exp"]
  });
  if (typeof payload.key !== "string" || typeof payload.user_id !== "string") {
    throw new Error("Invalid LiteLLM login token");
  }
  return {
    userId: payload.user_id,
    userEmail: typeof payload.user_email === "string" ? payload.user_email : null,
    userRole: typeof payload.user_role === "string" ? payload.user_role : "unknown",
    litellmKey: payload.key,
    expiresAt: new Date(payload.exp! * 1000),
    requiresPasswordChange: payload.password_reset_required === true
  };
}
