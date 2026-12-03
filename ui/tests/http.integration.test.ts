import { randomUUID } from "node:crypto";
import { SignJWT } from "jose";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/server/config";
import { buildApp } from "../src/server/index";
import { HttpError, LiteLLMClient } from "../src/server/litellm";
import { hashKey } from "../src/server/session";

const dbUrl = process.env.UI_ISOLATED_DATABASE_URL;
const origin = "https://ui.example.test";
const prefix = `ui-test-${randomUUID()}`;
const admin = `${prefix}-admin`;
const internal = `${prefix}-internal`;
const tokenFor = (user: string) => `sk-${user}`;
const target = hashKey(`sk-${prefix}-target`);
const clock = Math.floor(Date.now() / 1000);
const config = loadConfig({
  LITELLM_MASTER_KEY: "test-master",
  UI_TRUST_PROXY: "192.0.2.0/24",
  UI_PUBLIC_ORIGIN: origin
});

describe.skipIf(!dbUrl)("UI HTTP against isolated PostgreSQL", () => {
  const pool = dbUrl ? new pg.Pool({ connectionString: dbUrl }) : undefined!;
  const liteLLM = new LiteLLMClient("http://isolated.invalid");
  const request = vi.spyOn(liteLLM, "request").mockImplementation(async function (path) {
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
      VALUES ($1,'proxy_admin',now()), ($2,'internal_user',now())
    `, [admin, internal]);
    await pool.query(`
      INSERT INTO "LiteLLM_VerificationToken" (token,user_id,key_alias,metadata,updated_at)
      VALUES ($1,$2,'Admin session','{}',now()), ($3,$4,'User session','{}',now()),
             ($5,$4,'User key','{"extra":true}',now())
    `, [hashKey(tokenFor(admin)), admin, hashKey(tokenFor(internal)), internal, target]);
    adminCookie = (await signIn(admin, "correct")).cookies[0].value;
    internalCookie = (await signIn(internal, "correct")).cookies[0].value;
  });

  afterAll(async () => {
    await pool.query('DELETE FROM "LiteLLM_SpendLogs" WHERE request_id LIKE $1', [`${prefix}%`]);
    await pool.query('DELETE FROM "LiteLLM_VerificationToken" WHERE user_id = ANY($1::text[])', [[admin, internal]]);
    await pool.query('DELETE FROM "LiteLLM_UserTable" WHERE user_id = ANY($1::text[])', [[admin, internal]]);
    await pool.query('DELETE FROM maas_ui_sessions WHERE user_id = ANY($1::text[])', [[admin, internal]]);
    await (await appPromise).close();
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
      ["GET", "/api/models"], ["POST", "/api/models/sync"], ["PATCH", "/api/teams/existing"],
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
        (request_id,call_type,api_key,spend,"startTime","endTime",model)
      SELECT $1 || i, CASE WHEN i = 12 THEN '/v1/models' ELSE 'acompletion' END,
             CASE WHEN i = 11 THEN $3 ELSE $2 END, i * 0.01, now() - i * interval '1 second', now(), $1
      FROM generate_series(0,12) i
    `, [prefix, target, hashKey(tokenFor(admin))]);
    const result = await pool.query(`
      SELECT count(*)::int AS requests, sum(spend) AS spend FROM "LiteLLM_SpendLogs"
      WHERE model = $1 AND api_key = $2 AND call_type = 'acompletion'
    `, [prefix, target]);
    const app = await appPromise;
    const cookies = { maas_ui_session: internalCookie };
    const requestStats = (suffix: string, query: string) => app.inject({
      url: `/api/stats${suffix}?model=${prefix}&timeframe=all&${query}`, cookies
    });
    const main = await requestStats("", "zone=utc8");
    expect(main.statusCode).toBe(200);
    expect(main.json().totals).toMatchObject(result.rows[0]);
    expect(main.json().recent).toHaveLength(10);
    expect(main.json().timeSeries[0].start).toMatch(/\+08:00$/);
    expect((await requestStats("", "includeNonLlm=true")).json().totals.requests).toBe(12);
    expect((await requestStats("", "page=2")).json().recent).toHaveLength(1);
    const csv = await requestStats("/export.csv", "page=2");
    expect(csv.body.trimEnd().split("\r\n")).toHaveLength(2);
    expect(csv.body).toContain("User key");
    expect((await requestStats(`/keys/${hashKey(tokenFor(admin))}`, "")).statusCode).toBe(403);
    expect((await requestStats("", "start_date=unexpected")).statusCode).toBe(400);
  });
});
