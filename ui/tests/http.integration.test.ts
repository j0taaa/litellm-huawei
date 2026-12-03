import { randomUUID } from "node:crypto";
import { SignJWT } from "jose";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/server/config";
import { buildApp } from "../src/server/index";
import { HttpError, LiteLLMClient } from "../src/server/litellm";
import { hashKey, SessionStore } from "../src/server/session";

const dbUrl = process.env.UI_ISOLATED_DATABASE_URL;
const origin = "https://ui.example.test";
const prefix = `ui-test-${randomUUID()}`;
const admin = `${prefix}-admin`;
const internal = `${prefix}-internal`;
const nextOwner = `${prefix}-new-owner`;
const tokenFor = (user: string) => `sk-${user}`;
const target = hashKey(`sk-${prefix}-target`);
const clock = Math.floor(Date.now() / 1000);
const config = loadConfig({
  LITELLM_MASTER_KEY: "test-master",
  UI_SESSION_SECRET: "test-session-secret",
  UI_TRUST_PROXY: "192.0.2.0/24",
  UI_PUBLIC_ORIGIN: origin
});

describe.skipIf(!dbUrl)("UI HTTP against isolated PostgreSQL", () => {
  const pool = dbUrl ? new pg.Pool({ connectionString: dbUrl }) : undefined!;
  const liteLLM = new LiteLLMClient("http://isolated.invalid");
  let intercept: ((url: string, init?: RequestInit) => Promise<unknown>) | undefined;
  const request = vi.spyOn(liteLLM, "request").mockImplementation(async function (path, _bearer, init) {
    const handled = await intercept?.(path, init);
    if (handled !== undefined) return handled as never;
    if (path === "/session/logout") return { ok: true };
    if (path === "/key/info?" + new URLSearchParams({ key: target })) return { info: { metadata: { extra: true }, user_id: internal } };
    if (path.startsWith("/model/") && path.endsWith("/update")) throw new HttpError(400, "Invalid model edit");
    throw new HttpError(502, "Mock upstream failure");
  });
  const login = vi.spyOn(liteLLM, "login").mockImplementation(async (username, password) => {
    if (password === "limited") throw new HttpError(429, "Too many attempts");
    if (password !== "correct") throw new HttpError(401, "Invalid credentials");
    const token = await new SignJWT({
      user_id: username, key: tokenFor(username), user_role: username === admin ? "proxy_admin" : "internal_user"
    }).setProtectedHeader({ alg: "HS256" }).setExpirationTime(clock + 3600)
      .sign(new TextEncoder().encode(config.litellmMasterKey));
    return { token };
  });
  const appPromise = dbUrl ? buildApp(config, pool, liteLLM) : undefined!;
  let internalCookie: string;
  let adminCookie: string;

  async function signIn(user: string, password: string, remoteAddress = "192.0.2.2") {
    const app = await appPromise;
    return app.inject({
      method: "POST", url: "/api/login", remoteAddress,
      headers: { origin, "x-forwarded-for": "203.0.113.72" }, payload: { username: user, password }
    });
  }

  beforeAll(async () => {
    await appPromise;
    await pool.query(`
      INSERT INTO "LiteLLM_UserTable" (user_id,user_role,updated_at)
      VALUES ($1,'proxy_admin',now()), ($2,'internal_user',now()), ($3,'internal_user',now())
    `, [admin, internal, nextOwner]);
    await pool.query(`
      INSERT INTO "LiteLLM_VerificationToken" (token,user_id,key_alias,metadata,updated_at)
      VALUES ($1,$2,'Admin session','{}',now()), ($3,$4,'User session','{}',now()),
             ($5,$4,'User key','{"extra":true}',now()), ($6,$7,'New owner session','{}',now())
    `, [hashKey(tokenFor(admin)), admin, hashKey(tokenFor(internal)), internal, target, hashKey(tokenFor(nextOwner)), nextOwner]);
    adminCookie = (await signIn(admin, "correct")).cookies[0].value;
    internalCookie = (await signIn(internal, "correct")).cookies[0].value;
  });

  afterAll(async () => {
    await pool.query('DELETE FROM "LiteLLM_SpendLogs" WHERE request_id LIKE $1', [`${prefix}%`]);
    await pool.query('DELETE FROM "LiteLLM_VerificationToken" WHERE user_id = ANY($1::text[])', [[admin, internal, nextOwner]]);
    await pool.query('DELETE FROM "LiteLLM_UserTable" WHERE user_id = ANY($1::text[])', [[admin, internal, nextOwner]]);
    await pool.query('DELETE FROM maas_ui_sessions WHERE user_id = ANY($1::text[])', [[admin, internal, nextOwner]]);
    await (await appPromise).close();
  });

  it("serves the complete dashboard policy and host-only HSTS", async () => {
    const response = await (await appPromise).inject({ url: "/health" });
    expect(response.headers["content-security-policy"]).toContain("script-src 'self'");
    expect(response.headers["content-security-policy"]).toContain("frame-ancestors 'none'");
    expect(response.headers["referrer-policy"]).toBe("no-referrer");
    expect(response.headers["strict-transport-security"]).toBe("max-age=31536000");
  });

  it("returns 400, 401 and upstream 429, and trusts forwarding only from the configured subnet", async () => {
    const invalid = await signIn(admin, "");
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json().error).toContain("Password is required");
    expect((await signIn(admin, "incorrect")).statusCode).toBe(401);
    expect(login).toHaveBeenLastCalledWith(admin, "incorrect", "203.0.113.72");
    expect((await signIn(admin, "limited", "198.51.100.77")).statusCode).toBe(429);
    expect(login).toHaveBeenLastCalledWith(admin, "limited", "198.51.100.77");
  });

  it("rate-limits repeated UI sign-in attempts by source", async () => {
    for (let attempt = 0; attempt < 10; attempt++) {
      expect((await signIn(admin, "incorrect", "198.51.100.78")).statusCode).toBe(401);
    }
    expect((await signIn(admin, "incorrect", "198.51.100.78")).statusCode).toBe(429);
  });

  it("rejects cross-origin mutations and revokes opaque cookies on logout", async () => {
    const app = await appPromise;
    const session = (await signIn(admin, "correct")).cookies[0];
    expect(session.value).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(session.httpOnly).toBe(true);
    expect(session.sameSite).toBe("Lax");
    const cookies = { maas_ui_session: session.value };
    const logout = (source?: string) => app.inject({
      method: "POST", url: "/api/logout", cookies, headers: source ? { origin: source } : {}
    });
    expect((await logout()).statusCode).toBe(403);
    expect((await logout("https://sibling.example.test")).statusCode).toBe(403);
    expect((await app.inject({ url: "/api/session", cookies })).statusCode).toBe(200);
    expect((await logout(origin)).statusCode).toBe(200);
    expect((await app.inject({ url: "/api/session", cookies })).statusCode).toBe(401);
  });

  it("guards admin routes before access and leaves policy, skill and assignment tables unchanged", async () => {
    const app = await appPromise;
    const counts = () => pool.query(`
      SELECT (SELECT count(*) FROM prompt_policies), (SELECT count(*) FROM prompt_policy_assignments),
             (SELECT count(*) FROM prompt_skills), (SELECT count(*) FROM prompt_skill_assignments)
    `).then((result) => result.rows);
    const before = await counts();
    const calls = request.mock.calls.length;
    const routes = [
      ["GET", "/api/models"], ["GET", "/api/teams"], ["POST", "/api/models/sync"], ["PATCH", "/api/teams/existing"],
      ["GET", "/api/prompt-policies"], ["POST", "/api/prompt-policies"],
      ["PUT", "/api/prompt-policies/existing/assignments"], ["DELETE", "/api/prompt-policies/existing"],
      ["POST", "/api/skills"], ["PUT", "/api/skills/existing/assignments"],
      ["GET", "/api/search-tools"], ["PUT", "/api/search-tools/existing"], ["POST", "/api/keys"]
    ] as const;
    for (const [method, url] of routes) {
      const response = await app.inject({
        method, url, cookies: { maas_ui_session: internalCookie },
        headers: { origin }, ...(method !== "GET" ? { payload: {} } : {})
      });
      expect(response.statusCode, url).toBe(403);
    }
    expect(await counts()).toEqual(before);
    expect(request.mock.calls).toHaveLength(calls);
  });

  it("validates regex before propagation and rolls back policy and skill writes on an upstream failure", async () => {
    const app = await appPromise;
    const options = { method: "POST" as const, headers: { origin }, cookies: { maas_ui_session: adminCookie } };
    expect((await app.inject({
      ...options, url: "/api/prompt-policies", payload: { name: prefix, rules: [{ name: "Bad", pattern: "[unclosed", action: "block" }] }
    })).statusCode).toBe(400);
    for (const [url, payload, table] of [
      ["/api/prompt-policies", { rules: [{ name: "Test", pattern: "secret", action: "block" }] }, "prompt_policies"],
      ["/api/skills", { instructions: "Follow the test instructions." }, "prompt_skills"]
    ] as const) {
      const response = await app.inject({
        ...options, url, payload: { ...payload, name: prefix, assignments: [{ target_type: "key", target_id: target }] }
      });
      expect(response.statusCode).toBe(502);
      expect((await pool.query(`SELECT id FROM ${table} WHERE name = $1`, [prefix])).rowCount).toBe(0);
    }
  });

  it("updates models in place and never sends a delete on a rejected patch", async () => {
    const app = await appPromise;
    request.mockClear();
    const result = await app.inject({
      method: "PATCH", url: "/api/models/model-id",
      headers: { origin }, cookies: { maas_ui_session: adminCookie },
      payload: { model_name: "routing-alias", model_info: { huawei_catalog_managed: true } }
    });
    expect(result.statusCode).toBe(400);
    expect(request.mock.calls.map(([url]) => url)).toEqual(["/model/model-id/update"]);
    expect(JSON.parse(String(request.mock.calls[0][2]?.body))).toEqual({ model_name: "routing-alias", model_info: {} });
  });

  it("aggregates the same results as direct SQL and scopes both the UI and CSV to the user", async () => {
    await pool.query(`
      INSERT INTO "LiteLLM_SpendLogs"
        (request_id,call_type,api_key,spend,"startTime","endTime",model,"user",end_user)
      SELECT $1 || i, CASE WHEN i = 12 THEN '/v1/models' ELSE 'acompletion' END,
             CASE WHEN i = 11 THEN $3 ELSE $2 END, i * 0.01, now() - i * interval '1 second', now(), $1,
             CASE WHEN i = 11 THEN $4 WHEN i = 13 THEN NULL ELSE $5 END,
             CASE WHEN i = 0 THEN 'recorded-end-user' ELSE NULL END
      FROM generate_series(0,13) i
    `, [prefix, target, hashKey(tokenFor(admin)), admin, internal]);
    const result = await pool.query(`
      SELECT count(*)::int AS requests, sum(spend) AS spend FROM "LiteLLM_SpendLogs"
      WHERE model = $1 AND api_key = $2 AND call_type = 'acompletion' AND "user" = $3
    `, [prefix, target, internal]);
    const app = await appPromise;
    const cookies = { maas_ui_session: internalCookie };
    const requestStats = (suffix: string, query: string) => app.inject({
      url: `/api/stats${suffix}?model=${prefix}&timeframe=all&${query}`, cookies
    });
    await pool.query('UPDATE "LiteLLM_VerificationToken" SET user_id = $1 WHERE token = $2', [nextOwner, target]);
    const main = await requestStats("", "zone=utc8");
    expect(main.statusCode).toBe(200);
    expect(main.json().totals).toMatchObject(result.rows[0]);
    expect(main.json().recent).toHaveLength(10);
    expect(main.json().timeSeries[0].start).toMatch(/\+08:00$/);
    expect((await requestStats("", "includeNonLlm=true")).json().totals.requests).toBe(12);
    expect((await requestStats("", "page=2")).json().recent).toHaveLength(1);
    const csv = await requestStats("/export.csv", "page=2");
    expect(csv.statusCode).toBe(200);
    expect(csv.body.trimEnd().split("\r\n")).toHaveLength(12);
    expect(csv.body).toContain("recorded-end-user");
    expect((await requestStats(`/keys/${target}`, "")).json().totals.requests).toBe(11);
    const newCookie = (await signIn(nextOwner, "correct")).cookies[0].value;
    const reassigned = await app.inject({ url: `/api/stats/keys/${target}?model=${prefix}&timeframe=all`,
      cookies: { maas_ui_session: newCookie } });
    expect(reassigned.json().totals.requests).toBe(0);
    expect(reassigned.body).not.toContain("recorded-end-user");
    expect(csv.body).toContain("User key");
    expect((await requestStats(`/keys/${hashKey(tokenFor(admin))}`, "")).statusCode).toBe(403);
    expect((await requestStats("", "start_date=unexpected")).statusCode).toBe(400);
  });

  it("encrypts session bearers, rejects tampering and a rotated key, and deletes plaintext rows", async () => {
    const store = new SessionStore(pool, config.sessionSecret);
    const session = {
      litellmKey: tokenFor(internal), userId: internal, userRole: "internal_user",
      userEmail: null, requiresPasswordChange: false, expiresAt: new Date(Date.now() + 60_000)
    };
    const id = await store.create(session);
    const stored = await pool.query("SELECT upstream_key FROM maas_ui_sessions WHERE id_hash = $1", [hashKey(id)]);
    expect(stored.rows[0].upstream_key).toMatch(/^v1[.][a-f0-9]{16}[.]/);
    expect(stored.rows[0].upstream_key).not.toContain(session.litellmKey);
    await expect(store.get(id)).resolves.toMatchObject({ litellmKey: session.litellmKey });
    await expect(new SessionStore(pool, "rotated-test-secret").get(id)).resolves.toBeUndefined();

    await pool.query("UPDATE maas_ui_sessions SET upstream_key = $2 WHERE id_hash = $1",
      [hashKey(id), stored.rows[0].upstream_key.slice(0, 20) + "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"]);
    await expect(store.get(id)).resolves.toBeUndefined();
    await pool.query("UPDATE maas_ui_sessions SET upstream_key = $2 WHERE id_hash = $1", [hashKey(id), session.litellmKey]);
    await store.ready();
    expect((await pool.query("SELECT 1 FROM maas_ui_sessions WHERE id_hash = $1", [hashKey(id)])).rowCount).toBe(0);
  });

  it("validates assignments before generating or editing a key, and removes a partially configured key before retry", async () => {
    const app = await appPromise;
    const headers = { origin };
    const cookies = { maas_ui_session: adminCookie };
    const invalid = { prompt_policy_ids: [`${prefix}-missing`] };
    const previousCalls = request.mock.calls.length;
    expect((await app.inject({ method: "POST", url: "/api/keys", payload: invalid, headers, cookies })).statusCode).toBe(400);
    expect((await app.inject({ method: "PATCH", url: `/api/keys/${target}`, payload: invalid, headers, cookies })).statusCode).toBe(400);
    expect(request.mock.calls).toHaveLength(previousCalls);
    const policy = `${prefix}-rollback-policy`;
    await pool.query("INSERT INTO prompt_policies (id, name) VALUES ($1, $1)", [policy]);
    const newKey = `sk-${prefix}-created`;
    const newKeyId = hashKey(newKey);
    let fail = true;
    let active = false;
    intercept = async (url, init) => {
      if (url === "/key/generate") {
        expect(active).toBe(false);
        expect(JSON.parse(String(init?.body)).blocked).toBe(true);
        active = true;
        return { key: newKey, blocked: true };
      }
      if (url.startsWith("/key/info?")) return { info: { metadata: { extra: true }, blocked: true } };
      if (url === "/key/update") {
        if (fail) throw new HttpError(502, "Injected upstream update failure");
        expect(JSON.parse(String(init?.body))).toMatchObject({ key: newKeyId, blocked: false });
        return { ok: true };
      }
      if (url === "/key/delete") { active = false; return { ok: true }; }
    };
    try {
      const create = () => app.inject({ method: "POST", url: "/api/keys", headers, cookies,
        payload: { prompt_policy_ids: [policy] } });
      expect((await create()).statusCode).toBe(502);
      expect(active).toBe(false);
      expect((await pool.query("SELECT 1 FROM prompt_policy_assignments WHERE policy_id = $1", [policy])).rowCount).toBe(0);
      fail = false;
      expect((await create()).statusCode).toBe(200);
      expect(active).toBe(true);
      expect((await pool.query("SELECT 1 FROM prompt_policy_assignments WHERE policy_id = $1", [policy])).rowCount).toBe(1);
    } finally {
      intercept = undefined;
      await pool.query("DELETE FROM prompt_policies WHERE id = $1", [policy]);
    }
  });

  it("keeps operator key edits after a propagation rollback and reports orphaned assignments", async () => {
    const app = await appPromise;
    const headers = { origin };
    const cookies = { maas_ui_session: adminCookie };
    const policy = `${prefix}-concurrency-policy`;
    await pool.query("INSERT INTO prompt_policies (id, name) VALUES ($1, $1)", [policy]);
    const orphan = `${prefix}-deleted-target`;
    await pool.query("INSERT INTO prompt_policy_assignments (policy_id, target_type, target_id) VALUES ($1, 'key', $2)", [policy, orphan]);
    const pruned = await app.inject({ url: "/api/prompt-policies", cookies });
    expect(pruned.json().removedAssignments).toBe(1);
    expect(pruned.json().policies.find((item: { id: string }) => item.id === policy).assignments).toEqual([]);
    await pool.query("INSERT INTO prompt_policy_assignments (policy_id, target_type, target_id) VALUES ($1, 'key', $2)", [policy, orphan]);
    intercept = async (url) => url.startsWith("/key/list?") ? { keys: [] } : undefined;
    const updated = await app.inject({ method: "PATCH", url: `/api/prompt-policies/${policy}`, headers, cookies, payload: {
      name: policy, assignments: [{ target_type: "key", target_id: orphan }]
    } });
    expect(updated.statusCode).toBe(200);
    expect(updated.json().removedAssignments).toBe(1);
    let metadata: Record<string, unknown> = { extra: true };
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let first = true;
    intercept = async (url, init) => {
      if (url.startsWith("/key/info?")) return { info: { metadata } };
      if (url.startsWith("/key/list?")) return { keys: [{ token: target, metadata }] };
      if (url === "/key/update") {
        metadata = JSON.parse(String(init?.body)).metadata;
        if (first) {
          first = false;
          metadata.independent = "external edit";
          entered.resolve();
          await release.promise;
          throw new HttpError(502, "Injected propagation failure");
        }
        return { ok: true };
      }
    };
    try {
      const propagation = app.inject({ method: "PUT", url: `/api/prompt-policies/${policy}/assignments`,
        headers, cookies, payload: { assignments: [{ target_type: "key", target_id: target }] } });
      await entered.promise;
      let operatorFinished = false;
      const operator = app.inject({ method: "PATCH", url: `/api/keys/${target}`, headers, cookies,
        payload: { metadata: { extra: false } } }).then((response) => { operatorFinished = true; return response; });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(operatorFinished).toBe(false);
      release.resolve();
      expect((await propagation).statusCode).toBe(502);
      expect((await operator).statusCode).toBe(200);
      expect(metadata).toEqual({ extra: false, independent: "external edit" });
    } finally {
      release.resolve();
      intercept = undefined;
      await pool.query("DELETE FROM prompt_policies WHERE id = $1", [policy]);
    }
  });
});
