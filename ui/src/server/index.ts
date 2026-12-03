import { randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import cookie from "@fastify/cookie";
import helmet from "@fastify/helmet";
import rateLimit from "@fastify/rate-limit";
import pg, { type PoolClient } from "pg";
import fastifyStatic from "@fastify/static";
import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import { z } from "zod";
import { hasCallbackSettings, huaweiCallbackStatus } from "./capabilities.js";
import { loadConfig, type ServerConfig } from "./config.js";
import { arrayFrom, filenamePart, normalizeModelInfoResponse, objectField, publicSearchTool, publicSession, sendCsv, stringField } from "./http-utils.js";
import { HttpError, LiteLLMClient } from "./litellm.js";
import { propagateKeyMetadata, pruneAssignments, updateKey, updateWithCompensation, withMetadataLock } from "./metadata-transaction.js";
import { readModels } from "./model-inventory.js";
import { syncHuaweiModels } from "./model-sync.js";
import { PromptPolicyStore, assignmentInputSchema, policyInputSchema } from "./prompt-policies.js";
import { PromptSkillStore, skillAssignmentInputSchema, skillInputSchema } from "./prompt-skills.js";
import { SessionStore, verifyLiteLLMToken } from "./session.js";
import { SqlStats } from "./sql-stats.js";

export async function buildApp(config: ServerConfig, pool = new pg.Pool({
  connectionString: config.databaseUrl,
  options: "-c timezone=UTC",
  statement_timeout: 15_000
}), litellm = new LiteLLMClient(config.litellmBaseUrl)) {
  const promptPolicies = new PromptPolicyStore(pool, litellm);
  const promptSkills = new PromptSkillStore(pool, litellm);
  const sessions = new SessionStore(pool, config.sessionSecret);
  const stats = new SqlStats(pool, config.litellmMasterKey);
  const callbackStatus = huaweiCallbackStatus(litellm, config.litellmMasterKey);
  const app = Fastify({
    logger: true,
    bodyLimit: config.bodyLimitBytes,
    trustProxy: config.trustProxy.length ? config.trustProxy : false,
    logController: new Fastify.LogController({ disableRequestLogging: true })
  });
  const sessionCookie = "maas_ui_session";
  const cookieOptions = { httpOnly: true, sameSite: "lax" as const, secure: config.secureCookies, path: "/" };

  app.addHook("onClose", async () => { await pool.end(); });
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof z.ZodError) {
      return reply.code(400).send({ error: error.issues.map(({ path, message }) =>
        path.length ? `${path.join(".")}: ${message}` : message).join("; ") });
    }
    const code = error && typeof error === "object" && "statusCode" in error ? error.statusCode : undefined;
    const status = typeof code === "number" && code >= 400 && code <= 599 ? code : 500;
    if (status >= 500) app.log.error({ status, name: error instanceof Error ? error.name : "Error" }, "API request failed");
    const message = status === 500 || !(error instanceof Error) ? "Internal server error"
      : error.message.replace(/\bsk-[A-Za-z0-9_-]{8,}/g, "[redacted]");
    return reply.code(status).send({ error: message, code: error instanceof HttpError ? error.code : undefined });
  });

  await app.register(cookie);
  await app.register(helmet, {
    hsts: { maxAge: 31536000, includeSubDomains: false },
    frameguard: { action: "deny" },
    referrerPolicy: { policy: "no-referrer" },
    contentSecurityPolicy: {
      directives: {
        scriptSrc: ["'self'"], scriptSrcAttr: ["'none'"],
        imgSrc: ["'self'", "data:", "blob:"], frameAncestors: ["'none'"],
        connectSrc: ["'self'"], upgradeInsecureRequests: null
      }
    }
  });
  await app.register(rateLimit, { global: false });
  try {
    await sessions.ready();
    await promptPolicies.ready();
    await promptSkills.ready();
  } catch (error) {
    await app.close();
    throw error;
  }

  app.addHook("onRequest", async (request, reply) => {
    if (!request.url.startsWith("/api/")) return;
    reply.header("Cache-Control", "no-store");
    if (request.method === "GET" || request.method === "HEAD" || request.method === "OPTIONS") return;
    const expected = config.publicOrigin || `${config.secureCookies ? "https" : request.protocol}://${request.headers.host}`;
    let origin: string | undefined;
    try {
      const source = request.headers.origin ?? request.headers.referer;
      if (source) origin = new URL(source).origin;
    } catch { /* A malformed origin fails the check below. */ }
    if (!origin || origin !== expected) throw new HttpError(403, "Request must come from this UI");
  });

  app.get("/health", async () => ({ status: "ok" }));
  app.get("/api/config", async () => ({ litellmUiUrl: config.litellmUiUrl }));

  app.get("/api/capabilities", async (request, reply) => {
    await requireSession(request, reply);
    return { huaweiCallback: await callbackStatus() };
  });

  app.post("/api/login", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (request, reply) => {
    const body = z.object({
      username: z.string().trim().min(1, "Username is required"),
      password: z.string().min(1, "Password is required")
    }).parse(request.body ?? {});
    const login = await litellm.login(body.username, body.password, request.ip);
    const verified = await verifyLiteLLMToken(login.token, config.litellmMasterKey);
    const session = { ...verified, username: verified.userEmail || body.username };
    await sessions.revoke(request.cookies[sessionCookie]);
    const id = await sessions.create(session);
    reply.setCookie(sessionCookie, id, {
      ...cookieOptions,
      maxAge: Math.max(0, Math.floor((session.expiresAt.getTime() - Date.now()) / 1000))
    });
    return publicSession(session);
  });

  app.post("/api/logout", async (request, reply) => {
    const id = request.cookies[sessionCookie];
    const session = await sessions.get(id);
    await sessions.revoke(id);
    reply.clearCookie(sessionCookie, cookieOptions);
    if (session) await revokeUpstreamSession(session.litellmKey);
    return { ok: true };
  });

  app.get("/api/session", async (request, reply) => publicSession(await requireSession(request, reply, true)));

  app.post("/api/password/change", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (request, reply) => {
    const session = await requireSession(request, reply, true);
    const body = z.object({
      current_password: z.string().min(1),
      new_password: z.string().min(1)
    }).parse(request.body ?? {});
    await litellm.request("/user/password/change", session.litellmKey, {
      method: "POST", body: JSON.stringify(body)
    });
    await sessions.revoke(request.cookies[sessionCookie]);
    reply.clearCookie(sessionCookie, cookieOptions);
    await revokeUpstreamSession(session.litellmKey);
    return { ok: true };
  });

  app.get("/api/test/models", async (request, reply) => {
    const session = await requireSession(request, reply);
    const response = await litellm.request("/models", session.litellmKey);
    return { data: arrayFrom(response, "data").map((item) => ({ model_name: item.id })) };
  });

  app.get("/api/models", async (request, reply) => {
    const session = await requireAdmin(request, reply);
    return normalizeModelInfoResponse(await readModels(pool, litellm, session.litellmKey));
  });

  app.post("/api/models", async (request, reply) => {
    const session = await requireAdmin(request, reply);
    return litellm.request("/model/new", session.litellmKey, {
      method: "POST",
      body: JSON.stringify(modelInput(request.body, true))
    });
  });

  app.post("/api/models/sync", async (request, reply) => {
    const session = await requireAdmin(request, reply);
    const client = await pool.connect();
    try {
      const lock = await client.query<{ acquired: boolean }>("SELECT pg_try_advisory_lock(1630137402) AS acquired");
      if (!lock.rows[0].acquired) throw new HttpError(409, "A catalog sync is already running");
      try {
        return await syncHuaweiModels({
          catalogUrl: config.catalogUrl,
          generatedDir: config.generatedDir,
          litellm,
          token: session.litellmKey
        });
      } finally {
        await client.query("SELECT pg_advisory_unlock(1630137402)");
      }
    } finally {
      client.release();
    }
  });

  app.patch("/api/models/:modelId", async (request, reply) => {
    const session = await requireAdmin(request, reply);
    const params = z.object({ modelId: z.string().min(1) }).parse(request.params);
    return litellm.request(`/model/${encodeURIComponent(params.modelId)}/update`, session.litellmKey, {
      method: "PATCH", body: JSON.stringify(modelInput(request.body))
    });
  });

  app.delete("/api/models/:modelId", async (request, reply) => {
    const session = await requireAdmin(request, reply);
    const params = z.object({ modelId: z.string().min(1) }).parse(request.params);
    return litellm.request("/model/delete", session.litellmKey, {
      method: "POST",
      body: JSON.stringify({ id: params.modelId })
    });
  });

  app.get("/api/keys", async (request, reply) => {
    const session = await requireSession(request, reply);
    const input = z.object({
      page: z.coerce.number().int().min(1).max(100_000).default(1),
      size: z.coerce.number().int().min(1).max(100).default(25),
      search: z.string().trim().max(256).optional()
    }).parse(request.query);
    const query = new URLSearchParams({
      page: String(input.page), size: String(input.size), return_full_object: "true"
    });
    if (input.search) query.set("search", input.search);
    if (session.userRole !== "proxy_admin") query.set("user_id", session.userId);
    const result = await litellm.request<Record<string, unknown>>(`/key/list?${query}`, session.litellmKey);
    const keys = arrayFrom(result, "keys", "data");
    const teamIds = [...new Set(keys.flatMap((key) => {
      const id = stringField(key, "team_id");
      return id ? [id] : [];
    }))];
    const teams = teamIds.length ? await pool.query<{ team_id: string; team_alias: string | null }>(
      'SELECT team_id, team_alias FROM "LiteLLM_TeamTable" WHERE team_id = ANY($1::text[])', [teamIds]
    ) : { rows: [] };
    const aliases = new Map(teams.rows.map((team) => [team.team_id, team.team_alias]));
    return { ...result, keys: keys.map((key) => ({ ...key, team_alias: aliases.get(String(key.team_id)) })) };
  });

  app.post("/api/keys", async (request, reply) => {
    const session = await requireAdmin(request, reply);
    const body = request.body as Record<string, unknown> || {};
    if (hasCallbackSettings(body)) await requireHuaweiCallback();
    const policyIds = assignmentIds(body, "prompt_policy_ids") ?? [];
    const skillIds = assignmentIds(body, "prompt_skill_ids") ?? [];
    return withMetadataLock(pool, async (client, compensate) => {
      await validateAssignments(client, policyIds, skillIds);
      const assigned = Boolean(policyIds.length || skillIds.length);
      const team = stringField(body, "team_id");
      const metadata = await metadataForKey(client, null, team, objectField(body, "metadata"));
      const payload: Record<string, unknown> = { ...body, metadata, ...(assigned ? { blocked: true } : {}) };
      delete payload.prompt_policy_ids;
      delete payload.prompt_skill_ids;
      const result = await litellm.request<Record<string, unknown>>("/key/generate", session.litellmKey, {
        method: "POST", body: JSON.stringify(payload)
      });
      const key = stringField(result, "key") || stringField(result, "token");
      if (!key) throw new HttpError(502, "LiteLLM did not return the generated key");
      compensate(() => deleteGeneratedKey(session.litellmKey, key));
      if (!assigned) return result;
      const created = await litellm.keyInfo(session.litellmKey, key);
      const id = stringField(created, "token");
      if (!id) throw new HttpError(502, "LiteLLM did not return the generated key identifier");
      await promptPolicies.replaceTargetAssignments(client, "key", id, policyIds);
      await promptSkills.replaceTargetAssignments(client, "key", id, skillIds);
      const effective = await metadataForKey(client, id, team, objectField(created, "metadata"));
      const blocked = body.blocked === true;
      await litellm.request("/key/update", session.litellmKey, {
        method: "POST", body: JSON.stringify({ key: id, metadata: effective, blocked })
      });
      return { ...result, blocked };
    });
  });

  app.patch("/api/keys/:key", async (request, reply) => {
    const session = await requireAdmin(request, reply);
    const params = z.object({ key: z.string().min(1) }).parse(request.params);
    const body = request.body as Record<string, unknown> || {};
    if (hasCallbackSettings(body)) await requireHuaweiCallback();
    const policyIds = assignmentIds(body, "prompt_policy_ids");
    const skillIds = assignmentIds(body, "prompt_skill_ids");
    return withMetadataLock(pool, async (client, compensate) => {
      await validateAssignments(client, policyIds, skillIds);
      const existing = await litellm.keyInfo(session.litellmKey, params.key);
      if (existing.deleted_at) throw new HttpError(404, "Key no longer exists");
      const id = stringField(existing, "token") || params.key;
      if (policyIds) await promptPolicies.replaceTargetAssignments(client, "key", id, policyIds);
      if (skillIds) await promptSkills.replaceTargetAssignments(client, "key", id, skillIds);
      const teamId = body.team_id === undefined ? stringField(existing, "team_id") : stringField(body, "team_id");
      const requested = mergeEditedMetadata(objectField(existing, "metadata"), objectField(body, "metadata"));
      const metadata = await metadataForKey(client, id, teamId, requested);
      const payload: Record<string, unknown> = { ...body, metadata };
      delete payload.prompt_policy_ids;
      delete payload.prompt_skill_ids;
      return updateKey(litellm, session.litellmKey, id, existing, payload, compensate);
    });
  });

  app.delete("/api/keys", async (request, reply) => {
    const session = await requireAdmin(request, reply);
    const body = z.object({ keys: z.array(z.string()).optional(), key_aliases: z.array(z.string()).optional() }).parse(request.body || {});
    if (!body.keys?.length && !body.key_aliases?.length) {
      throw new HttpError(400, "Select a key to delete");
    }
    return withMetadataLock(pool, async (client) => {
      const result = await litellm.request("/key/delete", session.litellmKey, { method: "POST", body: JSON.stringify(body) });
      await pruneDeletedTargets(client);
      return result;
    });
  });

  app.get("/api/teams", async (request, reply) => {
    const session = await requireAdmin(request, reply);
    return litellm.request("/team/list", session.litellmKey);
  });

  app.post("/api/teams", async (request, reply) => {
    const session = await requireAdmin(request, reply);
    const body = request.body as Record<string, unknown> || {};
    if (hasCallbackSettings(body)) await requireHuaweiCallback();
    const policyIds = assignmentIds(body, "prompt_policy_ids");
    const skillIds = assignmentIds(body, "prompt_skill_ids");
    const payload: Record<string, unknown> = { ...body };
    delete payload.prompt_policy_ids;
    delete payload.prompt_skill_ids;
    return withMetadataLock(pool, async (client, compensate) => {
      await validateAssignments(client, policyIds, skillIds);
      const generatedId = payload.team_id == null ? randomUUID() : undefined;
      const undoCreate = (id: string) => compensate(async () => {
        try {
          await litellm.request("/team/delete", session.litellmKey, {
            method: "POST", body: JSON.stringify({ team_ids: [id] })
          });
        } catch (error) {
          if (!(error instanceof HttpError) || error.statusCode !== 404) throw error;
        }
      });
      if (generatedId) {
        payload.team_id = generatedId;
        undoCreate(generatedId);
      }
      const result = await litellm.request<Record<string, unknown>>("/team/new", session.litellmKey, {
        method: "POST", body: JSON.stringify(payload)
      });
      const teamId = stringField(result, "team_id") || stringField(payload, "team_id");
      if (!teamId) throw new HttpError(502, "LiteLLM did not return the new team identifier");
      if (!generatedId) undoCreate(teamId);
      await replaceTeamAssignments(client, teamId, policyIds, skillIds);
      if (policyIds?.length || skillIds?.length) {
        await propagateTeamAssignments(client, session.litellmKey, teamId, compensate);
      }
      return result;
    });
  });

  app.patch("/api/teams/:teamId", async (request, reply) => {
    const session = await requireAdmin(request, reply);
    const params = z.object({ teamId: z.string() }).parse(request.params);
    const body = request.body as Record<string, unknown> || {};
    if (hasCallbackSettings(body)) await requireHuaweiCallback();
    const policyIds = assignmentIds(body, "prompt_policy_ids");
    const skillIds = assignmentIds(body, "prompt_skill_ids");
    const payload: Record<string, unknown> = { ...body };
    delete payload.team_id;
    delete payload.prompt_policy_ids;
    delete payload.prompt_skill_ids;
    const read = async () => {
      const info = await litellm.request<Record<string, unknown>>(
        `/team/info?${new URLSearchParams({ team_id: params.teamId })}`, session.litellmKey
      );
      return objectField(info, "team_info");
    };
    return withMetadataLock(pool, async (client, compensate) => {
      await validateAssignments(client, policyIds, skillIds);
      const existing = await read();
      await replaceTeamAssignments(client, params.teamId, policyIds, skillIds);
      if (body.metadata !== undefined) {
        payload.metadata = mergeEditedMetadata(objectField(existing, "metadata"), objectField(body, "metadata"));
      }
      const result = await updateWithCompensation(existing, payload, compensate, read,
        (changes) => litellm.request<Record<string, unknown>>("/team/update", session.litellmKey, {
          method: "POST", body: JSON.stringify({ ...changes, team_id: params.teamId })
        }),
        (result) => objectField(result, "data")
      );
      if (policyIds || skillIds) {
        await propagateTeamAssignments(client, session.litellmKey, params.teamId, compensate);
      }
      return result;
    });
  });

  app.delete("/api/teams/:teamId", async (request, reply) => {
    const session = await requireAdmin(request, reply);
    const params = z.object({ teamId: z.string() }).parse(request.params);
    return withMetadataLock(pool, async (client) => {
      const result = await litellm.request("/team/delete", session.litellmKey, {
        method: "POST", body: JSON.stringify({ team_ids: [params.teamId] })
      });
      await pruneDeletedTargets(client);
      return result;
    });
  });

  app.get("/api/prompt-policies", async (request, reply) => {
    await requireAdmin(request, reply);
    return promptPolicies.list();
  });

  app.post("/api/prompt-policies", async (request, reply) => {
    const session = await requireAdmin(request, reply);
    await requireHuaweiCallback();
    return promptPolicies.create(policyInputSchema.parse(request.body || {}), session.litellmKey, assignmentInputSchema.partial().parse(request.body || {}).assignments);
  });

  app.patch("/api/prompt-policies/:policyId", async (request, reply) => {
    const session = await requireAdmin(request, reply);
    await requireHuaweiCallback();
    const params = z.object({ policyId: z.string().min(1) }).parse(request.params);
    return promptPolicies.update(params.policyId, policyInputSchema.parse(request.body || {}), session.litellmKey, assignmentInputSchema.partial().parse(request.body || {}).assignments);
  });

  app.delete("/api/prompt-policies/:policyId", async (request, reply) => {
    const session = await requireAdmin(request, reply);
    await requireHuaweiCallback();
    const params = z.object({ policyId: z.string().min(1) }).parse(request.params);
    return promptPolicies.delete(params.policyId, session.litellmKey);
  });

  app.put("/api/prompt-policies/:policyId/assignments", async (request, reply) => {
    const session = await requireAdmin(request, reply);
    await requireHuaweiCallback();
    const params = z.object({ policyId: z.string().min(1) }).parse(request.params);
    const body = assignmentInputSchema.parse(request.body || {});
    return promptPolicies.setAssignments(params.policyId, body.assignments, session.litellmKey);
  });

  app.get("/api/skills", async (request, reply) => {
    await requireAdmin(request, reply);
    return promptSkills.list();
  });

  app.post("/api/skills", async (request, reply) => {
    const session = await requireAdmin(request, reply);
    await requireHuaweiCallback();
    return promptSkills.create(skillInputSchema.parse(request.body || {}), session.litellmKey, skillAssignmentInputSchema.partial().parse(request.body || {}).assignments);
  });

  app.patch("/api/skills/:skillId", async (request, reply) => {
    const session = await requireAdmin(request, reply);
    await requireHuaweiCallback();
    const params = z.object({ skillId: z.string().min(1) }).parse(request.params);
    return promptSkills.update(params.skillId, skillInputSchema.parse(request.body || {}), session.litellmKey, skillAssignmentInputSchema.partial().parse(request.body || {}).assignments);
  });

  app.delete("/api/skills/:skillId", async (request, reply) => {
    const session = await requireAdmin(request, reply);
    await requireHuaweiCallback();
    const params = z.object({ skillId: z.string().min(1) }).parse(request.params);
    return promptSkills.delete(params.skillId, session.litellmKey);
  });

  app.put("/api/skills/:skillId/assignments", async (request, reply) => {
    const session = await requireAdmin(request, reply);
    await requireHuaweiCallback();
    const params = z.object({ skillId: z.string().min(1) }).parse(request.params);
    const body = skillAssignmentInputSchema.parse(request.body || {});
    return promptSkills.setAssignments(params.skillId, body.assignments, session.litellmKey);
  });

  const searchToolSchema = z.object({
    search_tool_name: z.string().min(1),
    litellm_params: z.object({
      search_provider: z.string().min(1),
      api_key: z.string().optional(),
      api_base: z.string().optional(),
      timeout: z.number().positive().optional(),
      max_retries: z.number().int().min(0).optional()
    }).passthrough(),
    search_tool_info: z.object({
      description: z.string().optional()
    }).passthrough().optional()
  });

  app.get("/api/search-tools", async (request, reply) => {
    const session = await requireAdmin(request, reply);
    const result = await litellm.request("/search_tools/list", session.litellmKey);
    return { search_tools: arrayFrom(result, "search_tools").map(publicSearchTool) };
  });

  app.get("/api/search-tools/providers", async (request, reply) => {
    const session = await requireAdmin(request, reply);
    return litellm.request("/search_tools/ui/available_providers", session.litellmKey);
  });

  app.post("/api/search-tools", async (request, reply) => {
    const session = await requireAdmin(request, reply);
    const searchTool = searchToolSchema.parse(request.body || {});
    const result = await litellm.request<Record<string, unknown>>("/search_tools", session.litellmKey, {
      method: "POST",
      body: JSON.stringify({ search_tool: searchTool })
    });
    return publicSearchTool(result);
  });

  app.put("/api/search-tools/:searchToolId", async (request, reply) => {
    const session = await requireAdmin(request, reply);
    const params = z.object({ searchToolId: z.string().min(1) }).parse(request.params);
    const searchTool = searchToolSchema.parse(request.body || {});
    // LiteLLM replaces the complete provider configuration on update.
    if (!searchTool.litellm_params.api_key?.trim()) {
      const stored = await pool.query<{ has_key: boolean }>(`
        SELECT COALESCE(litellm_params->>'api_key', '') <> '' AS has_key
        FROM "LiteLLM_SearchToolsTable" WHERE search_tool_id = $1
      `, [params.searchToolId]);
      if (stored.rows[0]?.has_key) throw new HttpError(400, "Enter a replacement API key to save this search tool");
    }
    const result = await litellm.request<Record<string, unknown>>(`/search_tools/${encodeURIComponent(params.searchToolId)}`, session.litellmKey, {
      method: "PUT",
      body: JSON.stringify({ search_tool: searchTool })
    });
    return publicSearchTool(result);
  });

  app.delete("/api/search-tools/:searchToolId", async (request, reply) => {
    const session = await requireAdmin(request, reply);
    const params = z.object({ searchToolId: z.string().min(1) }).parse(request.params);
    return litellm.request(`/search_tools/${encodeURIComponent(params.searchToolId)}`, session.litellmKey, {
      method: "DELETE"
    });
  });

  app.post("/api/search-tools/test-connection", async (request, reply) => {
    const session = await requireAdmin(request, reply);
    const body = z.object({
      litellm_params: searchToolSchema.shape.litellm_params
    }).parse(request.body || {});
    return litellm.request("/search_tools/test_connection", session.litellmKey, {
      method: "POST",
      body: JSON.stringify(body)
    });
  });

  app.post("/api/test/chat", async (request, reply) => {
    await requireSession(request, reply);
    const messageContentSchema = z.union([
      z.string(),
      z.array(z.union([
        z.object({ type: z.literal("text"), text: z.string() }),
        z.object({
          type: z.literal("image_url"),
          image_url: z.union([
            z.string(),
            z.object({ url: z.string().min(1), detail: z.string().optional() })
          ])
        })
      ])).min(1)
    ]);
    const body = z.object({
      api_key: z.string().min(1),
      model: z.string().min(1),
      messages: z.array(z.object({
        role: z.enum(["system", "user", "assistant"]),
        content: messageContentSchema
      })).min(1),
      max_tokens: z.number().int().min(1).max(8192).optional()
    }).parse(request.body || {});
    if (!isUsableLiteLLMApiKey(body.api_key)) {
      throw new HttpError(400, "Paste the full LiteLLM API key for testing. Key hashes and masked values like sk-...1234 cannot authenticate chat requests.");
    }
    try {
      return await litellm.request("/chat/completions", body.api_key, {
        method: "POST",
        body: JSON.stringify({
          model: body.model,
          messages: body.messages,
          max_tokens: body.max_tokens || 512
        })
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Request failed";
      if (/\bModelArts\.81004\b|\bthe model service you are trying to access has not been enabled\b/i.test(message)) {
        throw new HttpError(403, "This model is not enabled in your Huawei MaaS console. Enable it in ModelArts or select another model.");
      }
      if (isHuaweiProviderAuthError(message)) {
        throw new HttpError(502, "Huawei MaaS provider API key is missing or invalid in LiteLLM. Set HUAWEI_MAAS_API_KEY and restart the stack.");
      }
      throw error;
    }
  });

  for (const [suffix, field] of [["", null], ["/keys/:id", "key"], ["/teams/:id", "team"]] as const) {
    app.get(`/api/stats${suffix}`, async (request, reply) => {
      const session = await requireSession(request, reply);
      const route = field ? { [field]: z.object({ id: z.string().min(1) }).parse(request.params).id } : {};
      return stats.read(request.query, session, route);
    });
    app.get(`/api/stats${suffix}/export.csv`, async (request, reply) => {
      const session = await requireSession(request, reply);
      const id = field ? z.object({ id: z.string().min(1) }).parse(request.params).id : "";
      const csv = await stats.read(request.query, session, field ? { [field]: id } : {}, true);
      return sendCsv(reply, `huawei-litellm-${id ? filenamePart(id) + "-" : ""}stats.csv`, csv);
    });
  }

  if (config.nodeEnv === "production") {
    const __dirname = path.dirname(fileURLToPath(import.meta.url));
    const staticRoot = path.resolve(__dirname, "../../client");
    await app.register(fastifyStatic, { root: staticRoot });
    app.get("/sitemap.xml", async (_request, reply) => reply.code(404).send());
    app.setNotFoundHandler(async (request, reply) => {
      if (request.raw.url?.startsWith("/api/")) return reply.code(404).send({ error: "not_found" });
      return reply.sendFile("index.html");
    });
  }

  return app;

  async function requireSession(request: FastifyRequest, reply: FastifyReply, allowPasswordChange = false) {
    const session = await sessions.get(request.cookies[sessionCookie]);
    if (!session) {
      reply.clearCookie(sessionCookie, cookieOptions);
      throw new HttpError(401, "Your session has expired. Sign in again.", "session_expired");
    }
    if (session.requiresPasswordChange && !allowPasswordChange) {
      throw new HttpError(403, "Your password must be changed before continuing", "password_change_required");
    }
    return session;
  }

  async function requireHuaweiCallback() {
    if (await callbackStatus() !== "active") {
      throw new HttpError(409, "These settings require the Huawei callback in LiteLLM.", "huawei_callback_required");
    }
  }

  async function requireAdmin(request: FastifyRequest, reply: FastifyReply) {
    const session = await requireSession(request, reply);
    if (session.userRole !== "proxy_admin") throw new HttpError(403, "Proxy administrator access is required");
    return session;
  }

  async function revokeUpstreamSession(key: string) {
    try {
      await litellm.request("/session/logout", key, { method: "POST", signal: AbortSignal.timeout(3_000) });
    } catch (error) {
      if (!(error instanceof HttpError) || error.statusCode >= 500) app.log.warn("Could not revoke upstream UI session");
    }
  }

  async function validateAssignments(client: PoolClient, policies: string[] = [], skills: string[] = []) {
    await promptPolicies.validateIds(client, policies);
    await promptSkills.validateIds(client, skills);
  }

  async function replaceTeamAssignments(client: PoolClient, id: string, policyIds?: string[], skillIds?: string[]) {
    if (policyIds) await promptPolicies.replaceTargetAssignments(client, "team", id, policyIds);
    if (skillIds) await promptSkills.replaceTargetAssignments(client, "team", id, skillIds);
  }

  async function propagateTeamAssignments(client: PoolClient, token: string, id: string, compensate: (run: () => Promise<unknown>) => void) {
    const withPolicies = await promptPolicies.snapshot(client);
    const withSkills = await promptSkills.snapshot(client);
    await propagateKeyMetadata(litellm, token, (key) => withSkills({ ...key, metadata: withPolicies(key) }),
      compensate, { type: "team", id });
  }

  async function pruneDeletedTargets(client: PoolClient) {
    await pruneAssignments(client, "prompt_policy_assignments");
    await pruneAssignments(client, "prompt_skill_assignments");
  }

  async function metadataForKey(client: PoolClient, keyId: string | null, teamId: string | null, existing: Record<string, unknown>) {
    const withPolicies = await promptPolicies.metadataForKey(client, keyId, teamId, existing);
    return promptSkills.metadataForKey(client, keyId, teamId, withPolicies);
  }

  async function deleteGeneratedKey(token: string, key: string) {
    try {
      await litellm.request("/key/delete", token, { method: "POST", body: JSON.stringify({ keys: [key] }) });
    } catch (error) {
      if (error instanceof HttpError && error.statusCode === 404) return;
      await litellm.request("/key/update", token, {
        method: "POST", body: JSON.stringify({ key, blocked: true })
      });
    }
  }

  function isHuaweiProviderAuthError(message: string) {
    return (
      message.includes("ModelArts.81003") ||
      message.includes("Invalid authorization header") ||
      message.includes("Huawei MaaS provider API key")
    );
  }

  function isUsableLiteLLMApiKey(value: string): boolean {
    const key = value.trim();
    return key.startsWith("sk-") && !key.includes("...") && key.length > 8;
  }

}

function assignmentIds(body: Record<string, unknown>, field: string): string[] | undefined {
  if (body[field] === undefined) return undefined;
  return z.object({ [field]: z.array(z.string().min(1)) }).parse(body)[field];
}

function mergeEditedMetadata(existing: Record<string, unknown>, incoming: Record<string, unknown>) {
  const result = { ...existing, ...incoming };
  for (const key of ["huawei_token_budget", "huawei_time_access", "huawei_web_search", "huawei_image_support"]) {
    if (result[key] === null) delete result[key];
  }
  return result;
}

function modelInput(raw: unknown, creating = false) {
  const body = z.record(z.string(), z.unknown()).parse(raw ?? {});
  const info = objectField(body, "model_info");
  delete info.huawei_catalog_managed;
  if (!creating) delete info.id;
  if (body.model_info !== undefined) body.model_info = info;
  return body;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const config = loadConfig();
  const app = await buildApp(config);
  try {
    await app.listen({ host: config.host ?? "0.0.0.0", port: config.port });
  } catch (error) {
    await app.close();
    throw error;
  }
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.once(signal, () => { void app.close().catch(() => { process.exitCode = 1; }); });
  }
}
