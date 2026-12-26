import { randomUUID } from "node:crypto";
import { SignJWT } from "jose";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/server/config";
import { buildApp } from "../src/server/index";
import { HttpError, LiteLLMClient } from "../src/server/litellm";
import { PromptSkillStore } from "../src/server/prompt-skills";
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
    if (path === "/get/config/callbacks") return {
      callbacks: [{ name: "custom_callbacks.proxy_handler_instance", type: "success_and_failure" }]
    };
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
    await pool.query("DELETE FROM prompt_policies WHERE id LIKE $1", [`${prefix}%`]);
    await pool.query("DELETE FROM prompt_skills WHERE id LIKE $1", [`${prefix}%`]);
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

  it("returns the accepted login name after signing in and reloading a session", async () => {
    const token = await new SignJWT({ user_id: admin, key: tokenFor(admin), user_role: "proxy_admin" })
      .setProtectedHeader({ alg: "HS256" }).setExpirationTime(clock + 3600)
      .sign(new TextEncoder().encode(config.litellmMasterKey));
    login.mockResolvedValueOnce({ token });
    const response = await signIn("owner-alias", "correct");
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ username: "owner-alias", userId: admin });

    const cookies = { maas_ui_session: response.cookies[0].value };
    const app = await appPromise;
    const restored = await app.inject({ url: "/api/session", cookies });
    expect(restored.json()).toMatchObject({ username: "owner-alias", userId: admin });

    await pool.query("UPDATE maas_ui_sessions SET username = NULL WHERE id_hash = $1", [hashKey(cookies.maas_ui_session)]);
    const legacy = await app.inject({ url: "/api/session", cookies });
    expect(legacy.json()).toMatchObject({ username: null, userId: admin });
  });

  it("guards admin routes before access and leaves policy, skill and assignment tables unchanged", async () => {
    const app = await appPromise;
    const counts = () => pool.query(`
      SELECT (SELECT count(*) FROM prompt_policies) AS prompt_policies, (SELECT count(*) FROM prompt_policy_assignments) AS prompt_policy_assignments,
             (SELECT count(*) FROM prompt_skills) AS prompt_skills, (SELECT count(*) FROM prompt_skill_assignments) AS prompt_skill_assignments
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

  it("keeps search tool credentials server-side and blocks updates that would clear them", async () => {
    const app = await appPromise;
    const url = "/api/search-tools";
    const id = `${prefix}-search-tool`;
    const credentials = { api_key: "plain-provider-secret", extra_credential: "another-provider-secret" };
    const tool = {
      search_tool_id: id, search_tool_name: id,
      litellm_params: { search_provider: "tavily", timeout: 5, ...credentials }
    };
    await pool.query(`
      INSERT INTO "LiteLLM_SearchToolsTable" (search_tool_id, search_tool_name, litellm_params, updated_at)
      VALUES ($1, $1, $2, now())
    `, [id, { api_key: "stored-ciphertext" }]);
    intercept = async (path) => {
      if (path === "/search_tools/list") return { search_tools: [tool] };
      if (path === "/search_tools" || path === `/search_tools/${id}`) return tool;
    };
    const options = { headers: { origin }, cookies: { maas_ui_session: adminCookie } };
    const payload = { search_tool_name: id, litellm_params: { search_provider: "tavily" } };
    try {
      const blocked = await app.inject({ ...options, url: `${url}/${id}`, method: "PUT", payload });
      expect(blocked.statusCode).toBe(400);
      for (const response of [
        await app.inject({ ...options, url }),
        await app.inject({ ...options, url, method: "POST", payload }),
        await app.inject({ ...options, url: `${url}/${id}`, method: "PUT", payload: {
          ...payload, litellm_params: { ...payload.litellm_params, api_key: "replacement-provider-key" }
        } })
      ]) {
        expect(response.statusCode).toBe(200);
        const body = response.json();
        expect(body.search_tools?.[0] ?? body).toMatchObject({
          has_api_key: true, litellm_params: { search_provider: "tavily", timeout: 5 }
        });
        for (const credential of Object.values(credentials)) expect(response.body).not.toContain(credential);
      }
    } finally {
      intercept = undefined;
      await pool.query('DELETE FROM "LiteLLM_SearchToolsTable" WHERE search_tool_id = $1', [id]);
    }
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

  it.each([
    [403, "litellm.PermissionDeniedError: OpenAIException - The model service you are trying to access has not been enabled. Enable the built-in model service and try again. LiteLLM: Model group failed. No fallback was attempted.", 403],
    [502, "Provider returned modelarts.81004", 403],
    [403, "API key does not have access to this model", 403]
  ])("maps only Huawei's disabled-model error (HTTP %s, %s)", async (status, message, expectedStatus) => {
    intercept = async (path) => {
      if (path === "/chat/completions") throw new HttpError(status, message);
    };
    try {
      const result = await (await appPromise).inject({
        method: "POST", url: "/api/test/chat",
        headers: { origin }, cookies: { maas_ui_session: adminCookie },
        payload: { api_key: "sk-zz-e2e-playground", model: "deepseek-v4.1-flash-1017",
          messages: [{ role: "user", content: "Hi" }] }
      });
      expect(result.statusCode).toBe(expectedStatus);
      expect(result.json().error).toBe(message.startsWith("API key") ? message :
        "This model is not enabled in your Huawei MaaS console. Enable it in ModelArts or select another model.");
    } finally {
      intercept = undefined;
    }
  });

  it("lists committed model changes when the router inventory is stale", async () => {
    const id = `custom-${prefix}`;
    const stale = { model_name: "stale", model_info: { id, db_model: true, key: "old-upstream" },
      litellm_params: { model: "old-upstream", custom_llm_provider: "openai", api_key: "mock-credential" } };
    const configModel = { model_name: "yaml-only", model_info: { id: "yaml", db_model: false } };
    let routerModels: unknown[] = [configModel];
    intercept = async (path) => {
      if (path === "/model/info") return { data: routerModels };
      if (path === `/v2/model/info?modelId=${id}`) return { data: [stale] };
      if (path.startsWith("/v2/model/info?modelId=")) return { data: [] };
    };
    const listModels = async () => {
      const result = await (await appPromise).inject({
        url: "/api/models", cookies: { maas_ui_session: adminCookie }
      });
      expect(result.statusCode).toBe(200);
      expect(result.body).not.toContain("mock-credential");
      return result.json().data;
    };
    try {
      await pool.query(`
        INSERT INTO "LiteLLM_ProxyModelTable" (model_id, model_name, litellm_params, model_info, created_by, updated_by)
        VALUES ($1, 'created', '{}', '{"key":"first-upstream","huawei_catalog_managed":true}', $2, $2)
      `, [id, admin]);
      expect(await listModels()).toEqual(expect.arrayContaining([
        expect.objectContaining({ model_name: "yaml-only" }),
        expect.objectContaining({ model_name: "created", upstream_model: "first-upstream",
          model_info: expect.objectContaining({ id, huawei_catalog_managed: true }) })
      ]));
      routerModels.push(stale);
      await pool.query(`
        UPDATE "LiteLLM_ProxyModelTable"
        SET model_name = 'edited', model_info = '{"key":"new-upstream","litellm_provider":"openrouter"}'
        WHERE model_id = $1
      `, [id]);
      const models = await listModels();
      expect(models.filter((row: typeof stale) => row.model_info.id === id)).toEqual([
        expect.objectContaining({ model_name: "edited", upstream_model: "new-upstream",
          litellm_params: { model: "new-upstream", custom_llm_provider: "openrouter" } })
      ]);
      await pool.query('DELETE FROM "LiteLLM_ProxyModelTable" WHERE model_id = $1', [id]);
      expect((await listModels()).map((row: typeof stale) => row.model_info.id)).not.toContain(id);
    } finally {
      intercept = undefined;
      await pool.query('DELETE FROM "LiteLLM_ProxyModelTable" WHERE model_id = $1', [id]);
    }
  });

  it("labels historical deleted teams and keys without duplicating or exposing another user's spend", async () => {
    const team = `${prefix}-archived-team`;
    const key = hashKey(`${prefix}-archived-key`);
    const missingTeam = `${prefix}-missing-team`;
    const model = `${prefix}-deleted`;
    try {
      await pool.query(`
        INSERT INTO "LiteLLM_DeletedTeamTable" (id, team_id, team_alias, deleted_at)
        VALUES ($1 || '-old', $1, 'Old team', now() - interval '1 day'), ($1, $1, 'Archived team', now())
      `, [team]);
      await pool.query(`
        INSERT INTO "LiteLLM_DeletedVerificationToken" (id, token, key_alias, user_id, deleted_at)
        VALUES ($1 || '-old', $2, 'Old key', $3, now() - interval '1 day'), ($1, $2, 'Archived key', $3, now()),
               ($1 || '-other', $2, 'Other user key', $4, now() + interval '1 minute')
      `, [team, key, internal, nextOwner]);
      await pool.query(`
        INSERT INTO "LiteLLM_SpendLogs" (request_id, call_type, api_key, spend, "startTime", "endTime", model, "user", team_id, metadata)
        VALUES ($1, 'acompletion', $2, 0.5, now(), now(), $1, $3, $4, '{}'),
               ($1 || '-missing', 'acompletion', $2, 0.5, now(), now(), $1, $3, $5, '{"key_alias":"Recorded key"}')
      `, [model, key, internal, team, missingTeam]);
      const app = await appPromise;
      const cookies = { maas_ui_session: internalCookie };
      const response = await app.inject({ url: `/api/stats?model=${model}`, cookies });
      expect(response.statusCode).toBe(200);
      expect(response.json().totals.requests).toBe(2);
      expect(response.json().byTeam).toEqual(expect.arrayContaining([
        { id: team, name: "Archived team (deleted)", requests: 1, spend: 0.5 },
        { id: missingTeam, name: `${missingTeam.slice(0, 8)}…`, requests: 1, spend: 0.5 }
      ]));
      expect(response.json().byKey).toEqual([{ id: key, name: "Archived key (deleted)", requests: 2, spend: 1 }]);
      expect(response.json().recent).toEqual(expect.arrayContaining([
        expect.objectContaining({ team_id: "Archived team (deleted)", api_key: "Archived key (deleted)" }),
        expect.objectContaining({ api_key: "Archived key (deleted)" })
      ]));
      const csv = await app.inject({ url: `/api/stats/export.csv?model=${model}`, cookies });
      expect(csv.body).toContain("Archived team (deleted)");
      expect(csv.body).not.toContain("Other user key");
    } finally {
      await pool.query('DELETE FROM "LiteLLM_SpendLogs" WHERE model = $1', [model]);
      await pool.query('DELETE FROM "LiteLLM_DeletedVerificationToken" WHERE token = $1', [key]);
      await pool.query('DELETE FROM "LiteLLM_DeletedTeamTable" WHERE team_id = $1', [team]);
    }
  });

  it("aggregates the same results as direct SQL and scopes both the UI and CSV to the user", async () => {
    await pool.query(`
      INSERT INTO "LiteLLM_SpendLogs"
        (request_id,call_type,api_key,spend,"startTime","endTime",model,"user",end_user,metadata,team_id)
      SELECT $1 || i, CASE WHEN i = 12 THEN '/v1/models' ELSE 'acompletion' END,
             CASE WHEN i = 11 THEN $3 ELSE $2 END, i * 0.01, now() - i * interval '1 second', now(), $1,
             CASE WHEN i = 11 THEN $4 WHEN i = 13 THEN NULL ELSE $5 END,
             CASE WHEN i = 0 THEN 'recorded-end-user' ELSE NULL END,
             CASE WHEN i = 0 THEN '{"user_api_key_alias":"Recorded alias"}'::jsonb ELSE '{}'::jsonb END,
             CASE WHEN i = 0 THEN '' ELSE NULL END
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
    await pool.query('UPDATE "LiteLLM_VerificationToken" SET key_alias = $1 WHERE token = $2', ["Renamed key", target]);
    const renamed = (await requestStats("", "")).json();
    expect(renamed.recent[0].api_key).toBe("Renamed key");
    expect(renamed.recent[1].api_key).toBe("Renamed key");
    expect(renamed.byKey[0].name).toBe("Renamed key");
    await pool.query('UPDATE "LiteLLM_VerificationToken" SET user_id = $1, key_alias = $2 WHERE token = $3',
      [nextOwner, "New owner alias", target]);
    const main = await requestStats("", "zone=utc8");
    expect(main.statusCode).toBe(200);
    expect(main.json().totals).toMatchObject(result.rows[0]);
    expect(main.json().recent).toHaveLength(10);
    expect(main.json().recent[0]).toMatchObject({ api_key: "Recorded alias", team_id: "No team" });
    expect(main.json().recent[1].api_key).toBe("Recorded alias");
    expect(main.json().byTeam).toEqual([{ id: "none", name: "No team", requests: 11, spend: result.rows[0].spend }]);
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
    expect(csv.body).toContain("Recorded alias");
    expect(csv.body).not.toContain("New owner alias");
    expect((await requestStats(`/keys/${hashKey(tokenFor(admin))}`, "")).statusCode).toBe(403);
    expect((await requestStats("", "start_date=unexpected")).statusCode).toBe(400);
  });

  it("uses the same key labels in the key breakdown, recent logs, drill-down and CSV", async () => {
    const model = `${prefix}-key-labels`;
    const aliased = hashKey(`${model}-aliased`);
    const unaliased = hashKey(`${model}-unaliased`);
    const collision = hashKey(`${model}-collision`);
    const dashboard = hashKey(`${model}-dashboard`);
    const archived = hashKey(`${model}-archived`);
    const missing = hashKey(`${model}-missing`);
    try {
      await pool.query(`
        INSERT INTO "LiteLLM_VerificationToken" (token, key_alias, key_name, team_id, user_id, updated_at)
        VALUES ($1,'key1',NULL,NULL,NULL,now()),
               ($2,NULL,'sk-abcdefgh1234',NULL,$5,now()),
               ($3,NULL,'sk-other1234',NULL,$5,now()),
               ($4,NULL,NULL,'litellm-dashboard',$5,now())
      `, [aliased, unaliased, collision, dashboard, internal]);
      await pool.query(`
        INSERT INTO "LiteLLM_DeletedVerificationToken" (id, token, key_alias, user_id, deleted_at)
        VALUES ($1, $2, 'Archived key', $3, now())
      `, [model, archived, internal]);
      const app = await appPromise;
      await pool.query(`
        INSERT INTO "LiteLLM_SpendLogs" (request_id, call_type, api_key, spend, "startTime", "endTime", model, "user", team_id, metadata, status)
        SELECT $1 || suffix, 'acompletion', api_key, 0, now(), now(), $1, $2::text, team_id, metadata, 'success'
        FROM (VALUES
          ('-alias', $3::text, NULL, '{}'::jsonb),
          ('-raw-alias', $1 || '-aliased', NULL, '{}'::jsonb),
          ('-metadata-hash', '', NULL, jsonb_build_object('user_api_key_hash', $3)),
          ('-master-marker', 'litellm_proxy_master_key', NULL, '{}'::jsonb),
          ('-master-hash', $4, NULL, '{}'::jsonb),
          ('-parent', 'litellm_proxy_master_key', 'litellm-dashboard',
                        jsonb_build_object('spend_logs_metadata', jsonb_build_object('huawei_parent_key_id', $3))),
          ('-dashboard-key', $5, NULL, '{}'::jsonb),
          ('-historical-dashboard', $10, 'litellm-dashboard', '{}'::jsonb),
          ('-masked', $7, NULL, '{}'::jsonb),
          ('-collision', $8, NULL, '{}'::jsonb),
          ('-missing', $6, NULL, '{}'::jsonb),
          ('-archived', $9, NULL, '{}'::jsonb)
        ) AS input(suffix, api_key, team_id, metadata)
      `, [model, internal, aliased, hashKey(config.litellmMasterKey), dashboard, missing, unaliased,
        collision, archived, hashKey(`${model}-old-dashboard`)]);
      const read = (suffix = "", cookie = adminCookie) => app.inject({
        url: `/api/stats${suffix}?model=${model}&timeframe=all`, cookies: { maas_ui_session: cookie }
      });
      const response = await read();
      expect(response.statusCode).toBe(200);
      const summary = response.json();
      expect(summary.byKey).toEqual(expect.arrayContaining([
        { id: aliased, name: "key1", spend: 0, requests: 4 },
        { id: "master-key", name: "Master key", spend: 0, requests: 2 },
        { id: "dashboard-sessions", name: "Dashboard sessions", spend: 0, requests: 2 },
        { id: archived, name: "Archived key (deleted)", spend: 0, requests: 1 },
        { id: missing, name: `Key ${missing.slice(0, 8)}…`, spend: 0, requests: 1 },
        expect.objectContaining({ id: unaliased, name: expect.stringMatching(/^sk-…1234 \(/) }),
        expect.objectContaining({ id: collision, name: expect.stringMatching(/^sk-…1234 \(/) })
      ]));
      const names = summary.byKey.map((row: { name: string }) => row.name);
      expect(new Set(names).size).toBe(7);
      expect(names).toEqual(expect.arrayContaining(summary.recent.map((row: { api_key: string }) => row.api_key)));
      expect((await read(`/keys/${aliased}`)).json()).toMatchObject({ keyLabel: "key1", totals: { requests: 4 } });
      const maskedLabel = summary.byKey.find((row: { id: string }) => row.id === unaliased).name;
      expect((await read(`/keys/${unaliased}`)).json()).toMatchObject({
        keyLabel: maskedLabel, recent: [expect.objectContaining({ api_key: maskedLabel })]
      });
      expect((await read("/keys/dashboard-sessions", internalCookie)).json()).toMatchObject({
        keyLabel: "Dashboard sessions", totals: { requests: 2 }
      });
      const sessionCsv = await read("/keys/dashboard-sessions/export.csv", internalCookie);
      expect(sessionCsv.statusCode).toBe(200);
      expect(sessionCsv.body.trimEnd().split("\r\n").slice(1)).toEqual([
        expect.stringContaining("Dashboard sessions"), expect.stringContaining("Dashboard sessions")
      ]);
      const csv = await read("/export.csv");
      expect(csv.statusCode).toBe(200);
      for (const name of names) expect(csv.body).toContain(name);
      expect(csv.body).not.toContain("sk-abcdefgh1234");
      expect((await read("", internalCookie)).body).not.toContain('"name":"key1"');
    } finally {
      await pool.query('DELETE FROM "LiteLLM_SpendLogs" WHERE model = $1', [model]);
      await pool.query('DELETE FROM "LiteLLM_DeletedVerificationToken" WHERE id = $1', [model]);
      await pool.query('DELETE FROM "LiteLLM_VerificationToken" WHERE token = ANY($1::text[])',
        [[aliased, unaliased, collision, dashboard]]);
    }
  });

  it("fills the requested calendar buckets for scoped stats across the UTC+8 date boundary", async () => {
    const model = `${prefix}-series`;
    const key = hashKey(model);
    const team = `${model}-team`;
    const inserted = await pool.query<{ utc_day: string }>(`
      INSERT INTO "LiteLLM_SpendLogs"
        (request_id, call_type, api_key, spend, total_tokens, "startTime", "endTime", model, "user", team_id, status)
      SELECT $1 || suffix, 'acompletion', $2, spend, tokens, started, started, $1, $3, $4, status
      FROM (VALUES ('-before', 1.5, 8, interval '15 hours 59 minutes', 'success'),
                   ('-after', 2.5, 12, interval '16 hours', 'success'),
                   ('-failure', 9, 90, interval '2 days', 'failure')) AS fixture(suffix, spend, tokens, offset_time, status)
      CROSS JOIN LATERAL (
        SELECT date_trunc('day', now() AT TIME ZONE 'UTC') - interval '3 days' + offset_time AS started
      ) times
      RETURNING to_char("startTime", 'YYYY-MM-DD') AS utc_day
    `, [model, key, internal, team]);
    const day = inserted.rows[0].utc_day;
    const app = await appPromise;
    const read = async (scope = "", query = "", suffix = "") => {
      const response = await app.inject({
        url: `/api/stats${scope}${suffix}?model=${model}&${query}`, cookies: { maas_ui_session: internalCookie }
      });
      expect(response.statusCode).toBe(200);
      return response;
    };
    try {
      const utc = (await read()).json();
      expect(utc.timeSeries).toHaveLength(8);
      expect(utc.timeSeries.filter((row: { requests: number }) => row.requests)).toEqual([
        expect.objectContaining({ start: `${day}T00:00:00Z`, label: day, spend: 4, requests: 2, total_tokens: 20 })
      ]);
      expect(utc.timeSeries[0]).toMatchObject({ spend: 0, requests: 0, prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 });
      expect(utc.timeSeries.at(-1)).toMatchObject({ spend: 0, requests: 0 });
      const local = (await read("", "zone=utc8")).json();
      expect(local.timeSeries).toHaveLength(8);
      const index = local.timeSeries.findIndex((row: { label: string }) => row.label === day);
      expect(index).toBeGreaterThan(0);
      expect(local.timeSeries.slice(index, index + 2)).toEqual([
        expect.objectContaining({ start: `${day}T00:00:00+08:00`, requests: 1, spend: 1.5 }),
        expect.objectContaining({ start: new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10) + "T00:00:00+08:00",
          requests: 1, spend: 2.5 })
      ]);
      for (const scope of [`/keys/${key}`, `/teams/${team}`]) {
        expect((await read(scope, "zone=utc8")).json().timeSeries).toEqual(local.timeSeries);
        const csv = await read(scope, "status=success&zone=utc8", "/export.csv");
        expect(csv.body.trimEnd().split("\r\n")).toHaveLength(3);
      }

      const hourly = (await read("", "timeframe=24h&zone=utc8")).json();
      expect(hourly.timeSeries).toHaveLength(25);
      expect(hourly.timeSeries.every((row: { requests: number }) => row.requests === 0)).toBe(true);
      expect(new Set(hourly.timeSeries.map((row: { label: string }) => row.label)).size).toBe(25);
      const weekly = (await read("", "timeframe=90d&bucket=week")).json();
      expect(weekly.timeSeries.length).toBeGreaterThanOrEqual(13);
      expect(weekly.timeSeries.every((row: { start: string }) => new Date(row.start).getUTCDay() === 1)).toBe(true);
      const monthly = (await read("", "timeframe=90d&bucket=month")).json();
      expect(monthly.timeSeries.length).toBeGreaterThanOrEqual(3);
      expect(monthly.timeSeries.every((row: { start: string }) => new Date(row.start).getUTCDate() === 1)).toBe(true);
      const all = (await read("", "timeframe=all&bucket=day")).json();
      expect(all.timeSeries[0].label).toBe(day);
      expect(all.timeSeries.at(-1).start).toBe(utc.timeSeries.at(-1).start);
    } finally {
      await pool.query('DELETE FROM "LiteLLM_SpendLogs" WHERE model = $1', [model]);
    }
  });

  it("reports failed attempts by requested model and reason without adding them to successful usage", async () => {
    const team = `${prefix}-failed-attempts`;
    try {
      await pool.query(`
        INSERT INTO "LiteLLM_SpendLogs"
          (request_id, call_type, api_key, spend, total_tokens, "startTime", "endTime", model, "user", team_id, metadata, status)
        SELECT $1 || suffix, call_type, $2, spend, tokens, now() - age * interval '1 second',
               now(), model, $3, $1, metadata, status
        FROM (VALUES
          ('-ok', 'acompletion', 1.5, 8, 12, 'tavily', '{}'::jsonb, 'success'),
          ('-legacy', 'acompletion', 0, 0, 11, 'legacy', '{}'::jsonb, NULL),
          ('-search', 'asearch', 0, 0, 10, 'tavily', '{}'::jsonb, 'success'),
          ('-utility', '/v1/models', 0, 0, 9, '', '{}'::jsonb, 'success'),
          ('-auth1', 'acompletion', 10, 10, 8, 'routed-model', '{"original_model_group":"missing-model","error_information":{"error_code":"401"}}', 'failure'),
          ('-auth2', 'acompletion', 0, 0, 7, 'missing-model', '{"error_information":{"error_class":"AuthenticationError"}}', 'failure'),
          ('-not-found', 'acompletion', 0, 0, 6, 'missing-model', '{"error_information":{"error_code":"404"}}', 'failure'),
          ('-policy', 'acompletion', 0, 0, 5, 'denied', '{"error_information":{"error_class":"GuardrailViolation","error_code":"403"}}', 'failure'),
          ('-provider', 'acompletion', 0, 0, 4, 'upstream', '{"status":"failure","error_information":{"error_code":"503"}}', NULL),
          ('-utility-failed', '/v1/models', 0, 0, 3, '', '{"error_information":{"error_code":"401"}}', 'failure')
        ) AS input(suffix, call_type, spend, tokens, age, model, metadata, status)
      `, [team, hashKey(`${team}-token`), internal]);
      const app = await appPromise;
      const read = (query = "", suffix = "") => app.inject({
        url: `/api/stats${suffix}?team=${team}&timeframe=all&${query}`, cookies: { maas_ui_session: internalCookie }
      });
      const response = await read();
      expect(response.statusCode).toBe(200);
      const summary = response.json();
      expect(summary.totals).toMatchObject({ spend: 1.5, requests: 3, models: 2 });
      expect(summary.timeSeries[0]).toMatchObject({ requests: 3, total_tokens: 8 });
      expect(summary.byModel).toEqual([
        { id: "tavily", name: "tavily", spend: 1.5, requests: 1 },
        { id: "legacy", name: "legacy", spend: 0, requests: 1 },
        { id: "search:tavily", name: "Search · tavily", spend: 0, requests: 1 }
      ]);
      expect(summary.byTeam).toMatchObject([{ id: team, spend: 1.5, requests: 3 }]);
      expect(summary.byKey).toMatchObject([{ spend: 1.5, requests: 3 }]);
      expect(summary.recentTotal).toBe(8);
      expect(summary.failedTotal).toBe(5);
      expect(summary.failedAttempts).toEqual(expect.arrayContaining([
        expect.objectContaining({
          model: "missing-model", reason: "Auth rejected", requests: 2,
          lastSeen: summary.recent.find((row: { request_id: string }) => row.request_id === `${team}-auth2`).startTime
        }),
        expect.objectContaining({ model: "missing-model", reason: "Model not found", requests: 1 }),
        expect.objectContaining({ model: "denied", reason: "Policy blocked", requests: 1 }),
        expect.objectContaining({ model: "upstream", reason: "Provider error", requests: 1 })
      ]));
      const onlyFailed = (await read("status=failure")).json();
      expect(onlyFailed.totals).toEqual(summary.totals);
      expect(onlyFailed.failedAttempts).toEqual(summary.failedAttempts);
      expect(onlyFailed.recentTotal).toBe(5);
      expect(onlyFailed.recent.map((row: { status: string }) => row.status)).toEqual(Array(5).fill("failure"));
      expect((await read("status=success")).json().recentTotal).toBe(3);
      expect((await read("includeNonLlm=true")).json()).toMatchObject({
        totals: { requests: 4 }, failedTotal: 6, recentTotal: 10
      });
      const csv = await read("status=failure", "/export.csv");
      expect(csv.statusCode).toBe(200);
      const csvRows = csv.body.trimEnd().split("\r\n");
      expect(csvRows[0]).toMatch(/,status$/);
      expect(csvRows.slice(1)).toHaveLength(5);
      expect(csvRows.slice(1).every((row) => row.endsWith(",failure"))).toBe(true);
    } finally {
      await pool.query('DELETE FROM "LiteLLM_SpendLogs" WHERE team_id = $1', [team]);
    }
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

  it("validates team assignments, rolls back failed creates and edits, and permits retry", async () => {
    const app = await appPromise;
    const headers = { origin };
    const cookies = { maas_ui_session: adminCookie };
    const teamId = `${prefix}-team`;
    const policy = `${prefix}-team-policy`;
    const skill = `${prefix}-team-skill`;
    const create = (payload: Record<string, unknown>) => app.inject({ method: "POST", url: "/api/teams", headers, cookies,
      payload: { team_alias: "Original alias", ...payload } });
    const edit = (payload: Record<string, unknown>) => app.inject({ method: "PATCH", url: `/api/teams/${teamId}`, headers, cookies, payload });
    const status = async () => (await pool.query(`
      SELECT (SELECT count(*)::int FROM prompt_policy_assignments WHERE target_id = $1) AS policies,
             (SELECT count(*)::int FROM prompt_skill_assignments WHERE target_id = $1) AS skills
    `, [teamId])).rows[0];
    let team: Record<string, unknown> | undefined;
    let propagation: "ok" | "fail" | "external" = "ok";
    intercept = async (url, init) => {
      if (url === "/team/new") {
        team = JSON.parse(String(init?.body));
        return team;
      }
      if (url === "/team/delete") {
        expect(JSON.parse(String(init?.body)).team_ids).toEqual([team?.team_id]);
        team = undefined;
        return { ok: true };
      }
      if (url.startsWith("/team/info?")) return { team_info: team };
      if (url === "/team/update") {
        team = { ...team, ...JSON.parse(String(init?.body)) };
        return { data: team };
      }
      if (url.startsWith("/key/list?")) {
        if (propagation === "external") team = { ...team, team_alias: "External alias", metadata: { keep: true, external: true } };
        if (propagation !== "ok") throw new HttpError(502, "Injected team key propagation failure");
        return { keys: [] };
      }
    };
    const replaceSkill = vi.spyOn(PromptSkillStore.prototype, "replaceTargetAssignments");
    try {
      const previousCalls = request.mock.calls.length;
      expect((await create({ prompt_policy_ids: [`${prefix}-missing`] })).statusCode).toBe(400);
      expect((await create({ prompt_skill_ids: [3] })).statusCode).toBe(400);
      expect((await edit({ prompt_policy_ids: [false] })).statusCode).toBe(400);
      expect(request.mock.calls).toHaveLength(previousCalls);
      expect(team).toBeUndefined();

      await pool.query("INSERT INTO prompt_policies (id, name) VALUES ($1, $1)", [policy]);
      await pool.query("INSERT INTO prompt_skills (id, name, instructions) VALUES ($1, $1, 'Fixture')", [skill]);
      const assignments = { prompt_policy_ids: [policy], prompt_skill_ids: [skill] };
      replaceSkill.mockRejectedValueOnce(new HttpError(502, "Injected skill assignment failure"));
      expect((await create({ team_id: teamId, ...assignments })).statusCode).toBe(502);
      expect(team).toBeUndefined();
      expect(await status()).toEqual({ policies: 0, skills: 0 });

      expect((await create({ team_id: teamId, metadata: { keep: true } })).statusCode).toBe(200);
      const payload = { team_alias: "New alias", metadata: { added: true }, ...assignments };
      replaceSkill.mockRejectedValueOnce(new HttpError(502, "Injected skill assignment failure"));
      expect((await edit(payload)).statusCode).toBe(502);
      expect(team).toMatchObject({ team_alias: "Original alias", metadata: { keep: true } });
      expect(await status()).toEqual({ policies: 0, skills: 0 });

      propagation = "fail";
      expect((await edit(payload)).json().error).toBe("Injected team key propagation failure");
      expect(team).toMatchObject({ team_alias: "Original alias" });
      expect(team?.metadata).toEqual({ keep: true });
      expect(await status()).toEqual({ policies: 0, skills: 0 });

      propagation = "external";
      expect((await edit(payload)).json().error).toContain("Some LiteLLM changes could not be restored");
      expect(team).toMatchObject({ team_alias: "External alias", metadata: { keep: true, external: true } });
      expect(await status()).toEqual({ policies: 0, skills: 0 });

      propagation = "ok";
      expect((await edit(payload)).statusCode).toBe(200);
      expect(team).toMatchObject({ team_alias: "New alias", metadata: { keep: true, external: true, added: true } });
      expect(await status()).toEqual({ policies: 1, skills: 1 });
    } finally {
      replaceSkill.mockRestore();
      intercept = undefined;
      await pool.query("DELETE FROM prompt_policies WHERE id = $1", [policy]);
      await pool.query("DELETE FROM prompt_skills WHERE id = $1", [skill]);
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
