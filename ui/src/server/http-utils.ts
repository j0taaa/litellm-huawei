import type { Readable } from "node:stream";
import type { FastifyReply } from "fastify";
import type { UiSession } from "./session.js";

export function sendCsv(reply: FastifyReply, filename: string, csv: string | Readable) {
  return reply
    .header("Content-Type", "text/csv; charset=utf-8")
    .header("Content-Disposition", `attachment; filename="${filename}"`)
    .send(csv);
}

export function filenamePart(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "unknown";
}

export function publicSession(session: UiSession) {
  return {
    userId: session.userId,
    userEmail: session.userEmail,
    username: session.username,
    userRole: session.userRole,
    requiresPasswordChange: session.requiresPasswordChange
  };
}

export function normalizeModelInfoResponse(value: unknown): unknown {
  if (!value || typeof value !== "object" || !Array.isArray((value as Record<string, unknown>).data)) return value;
  return {
    ...(value as Record<string, unknown>),
    data: ((value as Record<string, unknown>).data as Array<Record<string, unknown>>).map((model) => {
      const { api_key: _credential, ...params } = objectField(model, "litellm_params");
      return {
        ...model,
        litellm_params: params,
        upstream_model: stringField(params, "model"),
        display_name: displayModelName(model)
      };
    })
  };
}

export function publicSearchTool(tool: Record<string, unknown>) {
  const params = objectField(tool, "litellm_params");
  return {
    search_tool_id: tool.search_tool_id,
    search_tool_name: tool.search_tool_name,
    litellm_params: {
      search_provider: params.search_provider,
      api_base: params.api_base,
      timeout: params.timeout,
      max_retries: params.max_retries
    },
    search_tool_info: { description: objectField(tool, "search_tool_info").description },
    has_api_key: Boolean(stringField(params, "api_key")),
    created_at: tool.created_at,
    updated_at: tool.updated_at,
    is_from_config: tool.is_from_config
  };
}

export function objectField(value: Record<string, unknown> | null, key: string): Record<string, unknown> {
  const field = value?.[key];
  return field && typeof field === "object" && !Array.isArray(field) ? field as Record<string, unknown> : {};
}

export function stringField(value: Record<string, unknown>, key: string): string | null {
  return typeof value[key] === "string" && value[key] ? value[key] as string : null;
}

export function arrayFrom(value: unknown, ...keys: string[]): Array<Record<string, unknown>> {
  if (Array.isArray(value)) return value as Array<Record<string, unknown>>;
  if (!value || typeof value !== "object") return [];
  const record = value as Record<string, unknown>;
  for (const key of keys) {
    if (Array.isArray(record[key])) return record[key] as Array<Record<string, unknown>>;
  }
  return [];
}

function displayModelName(model: Record<string, unknown>): string {
  const modelInfo = objectField(model, "model_info");
  const huaweiMaaS = objectField(modelInfo, "huawei_maas");
  const litellmParams = objectField(model, "litellm_params");
  return (
    stringField(huaweiMaaS, "name") ||
    stringField(modelInfo, "key") ||
    stripOpenAIPrefix(stringField(model, "model_name") || stringField(litellmParams, "model") || "unknown")
  );
}

function stripOpenAIPrefix(model: string): string {
  return model.startsWith("openai/") ? model.slice("openai/".length) : model;
}
