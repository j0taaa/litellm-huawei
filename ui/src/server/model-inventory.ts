import type { Pool } from "pg";
import { arrayFrom, objectField, stringField } from "./http-utils.js";
import type { LiteLLMClient } from "./litellm.js";

type StoredModel = {
  model_id: string;
  model_name: string;
  model_info: Record<string, unknown>;
  blocked: boolean | null;
};

export async function readModels(pool: Pool, litellm: LiteLLMClient, token: string) {
  // The router is eventually consistent with model writes. Use PostgreSQL
  // for membership and editable metadata, and LiteLLM for decrypted params.
  const response = await litellm.request<Record<string, unknown>>("/model/info", token);
  const { rows } = await pool.query<StoredModel>(
    'SELECT model_id, model_name, model_info, blocked FROM "LiteLLM_ProxyModelTable" ORDER BY model_name, model_id'
  );
  const storedIds = new Set(rows.map((row) => row.model_id));
  const runtime = new Map<string, Record<string, unknown>>();
  const configModels = arrayFrom(response, "data").filter((model) => {
    const info = objectField(model, "model_info");
    const id = stringField(info, "id");
    if (id) runtime.set(id, model);
    return info.db_model !== true && !(id && storedIds.has(id));
  });

  const dbModels = [];
  for (const row of rows) {
    let model = runtime.get(row.model_id);
    if (!model) {
      const query = new URLSearchParams({ modelId: row.model_id });
      const detail = await litellm.request(`/v2/model/info?${query}`, token);
      model = arrayFrom(detail, "data").find((item) => objectField(item, "model_info").id === row.model_id);
    }
    const params = objectField(model ?? null, "litellm_params");
    const info = row.model_info ?? {};
    const uiModel = row.model_id.startsWith("custom-");
    const teamName = info.team_id && row.model_name.startsWith(`model_name_${info.team_id}_`)
      ? stringField(info, "team_public_model_name") : null;
    dbModels.push({
      ...model,
      model_name: teamName || row.model_name,
      litellm_params: uiModel ? {
        ...params,
        model: stringField(info, "key") || params.model,
        custom_llm_provider: stringField(info, "litellm_provider") || params.custom_llm_provider
      } : params,
      model_info: { ...objectField(model ?? null, "model_info"), ...info, id: row.model_id, db_model: true, blocked: Boolean(row.blocked) }
    });
  }
  return { ...response, data: [...configModels, ...dbModels] };
}
