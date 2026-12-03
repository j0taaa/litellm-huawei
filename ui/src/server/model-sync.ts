import { access, chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { constants } from "node:fs";
import { HttpError, type LiteLLMClient } from "./litellm.js";

type PriceRange = {
  start: number;
  end: number;
  tokenPriceUsdPerMillion: number;
};

type CatalogModel = {
  id: string;
  name: string;
  capabilities?: { toolCalling?: boolean };
  modalities?: { input?: string[] };
  pricing: {
    input: PriceRange[];
    output: PriceRange[];
  };
  limits: {
    contextWindowTokens: number;
    maxInputTokens: number;
    maxOutputTokens: number;
    maxReasoningTokens?: number;
  };
};

type HuaweiCatalog = {
  provider: string;
  service: string;
  endpoints: {
    openaiCompatible: string;
  };
  pricingUnit?: string;
  currency?: string;
  models: CatalogModel[];
};

export type ModelSyncResult = {
  catalogUrl: string;
  models: number;
  deleted: number;
  created: number;
  updated: number;
};

const defaultOpenAIBase = "https://api-ap-southeast-1.modelarts-maas.com/openai/v1";

type SyncOptions = {
  catalogUrl: string;
  generatedDir: string;
  litellm: LiteLLMClient;
  token: string;
};

let ongoing: Promise<ModelSyncResult> | undefined;

export function syncHuaweiModels(options: SyncOptions): Promise<ModelSyncResult> {
  if (ongoing) throw new HttpError(409, "A catalog sync is already running");
  ongoing = reconcile(options).finally(() => { ongoing = undefined; });
  return ongoing;
}

async function reconcile(options: SyncOptions): Promise<ModelSyncResult> {
  let catalog: HuaweiCatalog;
  let seed: ReturnType<typeof modelEntries>;
  try {
    catalog = await loadCatalog(options.catalogUrl);
    seed = modelEntries(catalog);
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(502, error instanceof Error ? `Invalid catalog: ${error.message}` : "Could not load the catalog");
  }
  const desired = new Map(seed.map((model) => {
    const id = huaweiModelId(model.model_name);
    return [id, resolveEnvRefsForLiteLLM({
      ...model,
      model_info: { ...model.model_info, id, db_model: true }
    })];
  }));
  if (desired.size !== seed.length) throw new HttpError(400, "Catalog deployment IDs overlap");
  try {
    await mkdir(options.generatedDir, { recursive: true });
    await access(options.generatedDir, constants.W_OK);
  } catch {
    throw new HttpError(503, "The UI container cannot write its generated catalog directory");
  }

  const rows = modelRows(await options.litellm.request("/model/info", options.token));
  const existing = new Map(rows.flatMap((model) => {
    const id = stringField(objectField(model, "model_info"), "id");
    return id ? [[id, model] as const] : [];
  }));
  for (const [id, model] of desired) {
    const current = existing.get(id);
    if (current && !isCatalogModel(current) && !canAdopt(current, model)) {
      throw new HttpError(409, `A custom deployment uses the catalog ID ${id}`);
    }
  }

  let created = 0;
  let updated = 0;
  let deleted = 0;
  for (const [id, model] of desired) {
    if (existing.has(id)) {
      const { id: _id, ...modelInfo } = model.model_info;
      await options.litellm.request(`/model/${encodeURIComponent(id)}/update`, options.token, {
        method: "PATCH",
        body: JSON.stringify({ ...model, model_info: modelInfo })
      });
      updated++;
    } else {
      await options.litellm.request("/model/new", options.token, {
        method: "POST", body: JSON.stringify(model)
      });
      created++;
    }
  }

  for (const [id, model] of existing) {
    if (desired.has(id) || !isCatalogModel(model)) continue;
    try {
      await options.litellm.request("/model/delete", options.token, {
        method: "POST", body: JSON.stringify({ id })
      });
      deleted++;
    } catch (error) {
      if (!(error instanceof HttpError) || error.statusCode !== 404) throw error;
    }
  }
  try {
    await writeGeneratedFiles(options.generatedDir, catalog, seed);
  } catch {
    throw new HttpError(503, "The models were synced, but the generated catalog files could not be saved. Retry the sync.");
  }

  return { catalogUrl: options.catalogUrl, models: seed.length, deleted, created, updated };
}

function isCatalogModel(model: Record<string, unknown>) {
  return objectField(model, "model_info").huawei_catalog_managed === true;
}

function canAdopt(existing: Record<string, unknown>, desired: ReturnType<typeof modelEntries>[number]) {
  const info = objectField(existing, "model_info");
  const params = objectField(existing, "litellm_params");
  const candidate = desired.litellm_params;
  return info.db_model === true &&
    info.key === desired.model_name &&
    objectField(info, "huawei_maas").id === desired.model_name &&
    existing.model_name === desired.model_name &&
    (params.model === candidate.model || params.model === `openai/${candidate.model}`) &&
    params.custom_llm_provider === candidate.custom_llm_provider &&
    params.api_base === candidate.api_base;
}

export async function loadCatalog(source: string): Promise<HuaweiCatalog> {
  if (source.startsWith("http://") || source.startsWith("https://")) {
    const response = await fetch(source, { signal: AbortSignal.timeout(15_000) });
    if (!response.ok) throw new Error(`catalog returned HTTP ${response.status}`);
    return await response.json() as HuaweiCatalog;
  }
  return JSON.parse(await readFile(source, "utf-8")) as HuaweiCatalog;
}

export function modelEntries(catalog: HuaweiCatalog) {
  validateCatalog(catalog);
  const apiBase = catalog.endpoints.openaiCompatible || defaultOpenAIBase;
  return catalog.models.map((model) => {
    const inputPrice = model.pricing.input[0].tokenPriceUsdPerMillion;
    const outputPrice = model.pricing.output[0].tokenPriceUsdPerMillion;
    const costPerToken = {
      input_cost_per_token: inputPrice / 1_000_000,
      output_cost_per_token: outputPrice / 1_000_000
    };
    const tiered = model.pricing.input.length > 1 || model.pricing.output.length > 1;
    const supportsVision = model.modalities?.input?.includes("image") ?? false;
    return {
      model_name: model.id,
      litellm_params: {
        model: model.id,
        custom_llm_provider: "openai",
        api_base: apiBase,
        api_key: "os.environ/HUAWEI_MAAS_API_KEY",
        ...costPerToken
      },
      model_info: {
        huawei_catalog_managed: true,
        key: model.id,
        litellm_provider: "openai",
        mode: "chat",
        max_tokens: model.limits.maxOutputTokens,
        max_input_tokens: model.limits.maxInputTokens,
        max_output_tokens: model.limits.maxOutputTokens,
        ...costPerToken,
        supports_system_messages: true,
        supports_function_calling: model.capabilities?.toolCalling === true,
        supports_vision: supportsVision,
        huawei_maas: {
          name: model.name,
          id: model.id,
          context_window_tokens: model.limits.contextWindowTokens,
          max_reasoning_tokens: model.limits.maxReasoningTokens,
          pricing_unit: catalog.pricingUnit || "1M tokens",
          currency: catalog.currency || "USD",
          tiered_pricing: tiered,
          supports_vision: supportsVision,
          pricing: model.pricing
        }
      }
    };
  });
}

export function validateCatalog(catalog: HuaweiCatalog): void {
  if (catalog.provider !== "Huawei Cloud") throw new Error("catalog provider must be Huawei Cloud");
  if (catalog.service !== "MaaS") throw new Error("catalog service must be MaaS");
  if (!catalog.endpoints || !catalog.endpoints.openaiCompatible) throw new Error("catalog must include endpoints.openaiCompatible");
  if (!Array.isArray(catalog.models) || !catalog.models.length) throw new Error("catalog must include at least one model");

  const seen = new Set<string>();
  for (const [index, model] of catalog.models.entries()) {
    if (!model || typeof model.id !== "string" || !model.id) throw new Error(`models[${index}].id must be a non-empty string`);
    if (seen.has(model.id)) throw new Error(`duplicate model id: ${model.id}`);
    seen.add(model.id);
    if (typeof model.name !== "string" || !model.name) throw new Error(`models[${index}].name must be a non-empty string`);
    validateRanges(model.pricing?.input, `${model.id}.pricing.input`);
    validateRanges(model.pricing?.output, `${model.id}.pricing.output`);
    for (const key of ["contextWindowTokens", "maxInputTokens", "maxOutputTokens"] as const) {
      if (!Number.isInteger(model.limits?.[key]) || model.limits[key] <= 0) throw new Error(`${model.id}.limits.${key} must be a positive integer`);
    }
  }
}

function validateRanges(ranges: PriceRange[] | undefined, label: string): void {
  if (!Array.isArray(ranges) || !ranges.length) throw new Error(`${label} must include at least one price range`);
  let previousEnd = -1;
  ranges.forEach((range, index) => {
    if (!Number.isInteger(range.start) || range.start < 0) throw new Error(`${label}[${index}].start must be a non-negative integer`);
    if (!Number.isInteger(range.end) || range.end < range.start) throw new Error(`${label}[${index}].end must be an integer >= start`);
    if (range.start <= previousEnd) throw new Error(`${label}[${index}] overlaps the previous range`);
    if (typeof range.tokenPriceUsdPerMillion !== "number" || range.tokenPriceUsdPerMillion <= 0) throw new Error(`${label}[${index}].tokenPriceUsdPerMillion must be positive`);
    previousEnd = range.end;
  });
}

async function writeGeneratedFiles(generatedDir: string, catalog: HuaweiCatalog, seed: unknown): Promise<void> {
  await mkdir(generatedDir, { recursive: true });
  await writeAtomic(path.join(generatedDir, "huawei_catalog.json"), JSON.stringify(catalog, null, 2) + "\n");
  await writeAtomic(path.join(generatedDir, "model_seed.json"), JSON.stringify(seed, null, 2) + "\n");
}

async function writeAtomic(target: string, content: string): Promise<void> {
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  try {
    await writeFile(tmp, content, { mode: 0o644, flag: "wx" });
    await chmod(tmp, 0o644);
    await rename(tmp, target);
  } finally {
    await rm(tmp, { force: true });
  }
}

function modelRows(value: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(value)) return value as Array<Record<string, unknown>>;
  if (!value || typeof value !== "object") return [];
  const data = (value as Record<string, unknown>).data;
  return Array.isArray(data) ? data as Array<Record<string, unknown>> : [];
}

function huaweiModelId(modelName: string): string {
  return `huawei-maas-${modelName.replaceAll(".", "-")}`;
}

function resolveEnvRefsForLiteLLM<T extends { litellm_params?: Record<string, unknown> }>(payload: T): T {
  const cloned = structuredClone(payload);
  const litellmParams = cloned.litellm_params;
  if (!litellmParams) return cloned;
  const apiKey = litellmParams.api_key;
  if (typeof apiKey === "string" && apiKey.startsWith("os.environ/")) {
    const envName = apiKey.split("/", 2)[1];
    const value = process.env[envName];
    if (!value) throw new HttpError(503, `${envName} is required to sync DB-backed LiteLLM models`);
    litellmParams.api_key = value;
  }
  return cloned;
}

function objectField(value: Record<string, unknown>, key: string): Record<string, unknown> {
  const field = value[key];
  return field && typeof field === "object" && !Array.isArray(field) ? field as Record<string, unknown> : {};
}

function stringField(value: Record<string, unknown>, key: string): string | null {
  return typeof value[key] === "string" && value[key] ? value[key] : null;
}
