import { createHash, randomBytes } from "node:crypto";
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
  constructor(private readonly pool: Pool) {}

  async ready() {
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS maas_ui_sessions (
        id_hash text PRIMARY KEY,
        token_hash text NOT NULL,
        upstream_key text NOT NULL,
        user_id text NOT NULL,
        requires_password_change boolean NOT NULL,
        expires_at timestamptz NOT NULL
      );
      CREATE INDEX IF NOT EXISTS maas_ui_sessions_expiry ON maas_ui_sessions (expires_at)
    `);
  }

  async create(session: UiSession) {
    const id = randomBytes(32).toString("base64url");
    await this.pool.query("DELETE FROM maas_ui_sessions WHERE expires_at <= now()");
    await this.pool.query(`
      INSERT INTO maas_ui_sessions
        (id_hash, token_hash, upstream_key, user_id, requires_password_change, expires_at)
      VALUES ($1, $2, $3, $4, $5, $6)
    `, [hashKey(id), hashKey(session.litellmKey), session.litellmKey,
      session.userId, session.requiresPasswordChange, session.expiresAt]);
    return id;
  }

  async get(id: string | undefined) {
    if (!id || !/^[A-Za-z0-9_-]{43}$/.test(id)) return undefined;
    const result = await this.pool.query<UiSession>(`
      SELECT s.user_id AS "userId", u.user_email AS "userEmail", u.user_role AS "userRole",
             s.upstream_key AS "litellmKey", s.expires_at AS "expiresAt",
             (s.requires_password_change OR COALESCE(u.password_reset_required, false)) AS "requiresPasswordChange"
      FROM maas_ui_sessions s
      JOIN "LiteLLM_VerificationToken" k ON k.token = s.token_hash AND k.user_id = s.user_id
      JOIN "LiteLLM_UserTable" u ON u.user_id = s.user_id
      WHERE s.id_hash = $1 AND s.expires_at > now() AND k.blocked IS DISTINCT FROM true
        AND (k.expires IS NULL OR k.expires > now() AT TIME ZONE 'UTC')
    `, [hashKey(id)]);
    return result.rows[0];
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
