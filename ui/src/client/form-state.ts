import type { ApiKeyListRow, ApiKeyRow, ModelInfo, PromptPolicy, PromptPolicyRule, PromptSkill, TeamRow } from "../shared/types";
import type { AccessRule, DurationUnit, KeyFormState, ModelFormState, PolicyFormState, PricingRangeForm, SkillFormState, TeamFormState, WebSearchFormState } from "./types";
import { clean, costPerMillionString, objectField, stringField } from "./utils";

export const weekDays = [
  { value: 1, label: "Mon" },
  { value: 2, label: "Tue" },
  { value: 3, label: "Wed" },
  { value: 4, label: "Thu" },
  { value: 5, label: "Fri" },
  { value: 6, label: "Sat" },
  { value: 7, label: "Sun" }
];

export const timezones = [
  "America/Sao_Paulo",
  "Asia/Shanghai",
  "UTC",
  "America/New_York",
  "America/Los_Angeles",
  "Europe/London",
  "Europe/Berlin",
  "Asia/Singapore",
  "Asia/Tokyo"
];

export const defaultWebSearchForm: WebSearchFormState = {
  enabled: false,
  mode: "trigger",
  searchToolName: "",
  trigger: "[SEARCH]",
  maxResults: 5,
  maxQueries: 2
};

export const defaultImageAnalysisPrompt = "Describe all visible text, objects, layout, people, charts, and important context in the image. Be factual and detailed. Do not answer the user's task; only extract image information.";

export const defaultKeyForm: KeyFormState = {
  key_alias: "",
  team_id: "",
  max_budget: "",
  resetBudget: false,
  budgetResetAmount: 30,
  budgetResetUnit: "d",
  max_tps: "",
  max_tpm: "",
  max_parallel_requests: "",
  tokenBudget: false,
  tokenBudgetTokens: "",
  tokenBudgetReset: false,
  tokenBudgetResetAmount: 30,
  tokenBudgetResetUnit: "d",
  accessSchedule: false,
  accessTimezone: "America/Sao_Paulo",
  accessRules: [{ days: [1, 2, 3, 4, 5] }],
  blocked: false,
  expires: false,
  durationAmount: 30,
  durationUnit: "d",
  models: [],
  policyIds: [],
  skillIds: [],
  webSearch: { ...defaultWebSearchForm },
  imageAnalysis: false,
  imageModel: "",
  imagePrompt: defaultImageAnalysisPrompt
};

export const defaultTeamForm: TeamFormState = {
  team_alias: "",
  max_budget: "",
  resetBudget: false,
  budgetResetAmount: 30,
  budgetResetUnit: "d",
  max_tps: "",
  max_tpm: "",
  max_parallel_requests: "",
  tokenBudget: false,
  tokenBudgetTokens: "",
  tokenBudgetReset: false,
  tokenBudgetResetAmount: 30,
  tokenBudgetResetUnit: "d",
  accessSchedule: false,
  accessTimezone: "America/Sao_Paulo",
  accessRules: [{ days: [1, 2, 3, 4, 5] }],
  blocked: false,
  models: [],
  policyIds: [],
  skillIds: [],
  webSearch: { ...defaultWebSearchForm },
  imageAnalysis: false,
  imageModel: "",
  imagePrompt: defaultImageAnalysisPrompt
};

export const defaultPolicyRule: PromptPolicyRule = {
  name: "New rule",
  enabled: true,
  pattern: "",
  flags: [],
  action: "redact",
  replacement: "[REDACTED]",
  append_text: ""
};

export const defaultPolicyForm: PolicyFormState = {
  name: "",
  description: "",
  enabled: true,
  rules: [{ ...defaultPolicyRule }],
  keyAssignments: [],
  teamAssignments: []
};

export const defaultSkillForm: SkillFormState = {
  name: "",
  description: "",
  enabled: true,
  instructions: "",
  keyAssignments: [],
  teamAssignments: []
};

export const defaultModelForm: ModelFormState = {
  model_name: "",
  upstream_model: "",
  custom_llm_provider: "openai",
  api_base: "https://api-ap-southeast-1.modelarts-maas.com/openai/v1",
  api_key: "os.environ/HUAWEI_MAAS_API_KEY",
  display_name: "",
  max_input_tokens: "",
  max_output_tokens: "",
  input_cost_per_million: "",
  output_cost_per_million: "",
  tiered_pricing: false,
  supports_vision: false,
  pricing_ranges: { input: [], output: [] }
};

export function policyFormFromPolicy(policy: PromptPolicy): PolicyFormState {
  return {
    name: policy.name,
    description: policy.description || "",
    enabled: policy.enabled,
    rules: policy.rules.length ? policy.rules.map((rule) => ({ ...defaultPolicyRule, ...rule, flags: rule.flags || [] })) : [{ ...defaultPolicyRule }],
    keyAssignments: policy.assignments.filter((assignment) => assignment.target_type === "key").map((assignment) => assignment.target_id),
    teamAssignments: policy.assignments.filter((assignment) => assignment.target_type === "team").map((assignment) => assignment.target_id)
  };
}

export function policyPayload(form: PolicyFormState): Record<string, unknown> {
  return {
    name: form.name,
    description: form.description,
    enabled: form.enabled,
    rules: form.rules.map((rule) => clean({
      id: rule.id,
      name: rule.name,
      enabled: rule.enabled,
      pattern: rule.pattern,
      flags: rule.flags,
      action: rule.action,
      replacement: rule.action === "redact" ? rule.replacement || "[REDACTED]" : undefined,
      append_text: rule.action === "append" ? rule.append_text : undefined
    }))
  };
}

export function skillFormFromSkill(skill: PromptSkill): SkillFormState {
  return {
    name: skill.name,
    description: skill.description || "",
    enabled: skill.enabled,
    instructions: skill.instructions,
    keyAssignments: skill.assignments.filter((assignment) => assignment.target_type === "key").map((assignment) => assignment.target_id),
    teamAssignments: skill.assignments.filter((assignment) => assignment.target_type === "team").map((assignment) => assignment.target_id)
  };
}

export function skillPayload(form: SkillFormState): Record<string, unknown> {
  return {
    name: form.name,
    description: form.description,
    enabled: form.enabled,
    instructions: form.instructions
  };
}

function accessRulesFromMetadata(schedule: Record<string, unknown>): AccessRule[] {
  if (!Object.keys(schedule).length) return [{ days: [1, 2, 3, 4, 5] }];
  // An invalid stored schedule must never turn into a broad weekday grant.
  if (!Array.isArray(schedule.rules) || !schedule.rules.length) return [{ days: [] }];
  return schedule.rules.map(raw => ({
    days: Array.isArray(raw?.days) ? raw.days.filter((d: unknown) => Number.isInteger(d) && Number(d) >= 1 && Number(d) <= 7) : [],
    ...(raw?.start != null || raw?.end != null ? { start: raw.start ?? "", end: raw.end ?? "" } : {})
  }));
}

export function accessRuleError(rule: AccessRule): string {
  if (!rule.days.length) return "Select at least one allowed day.";
  if (rule.start === undefined && rule.end === undefined) return "";
  const time = /^([01]\d|2[0-3]):[0-5]\d$/;
  if (!time.test(rule.start ?? "") || !time.test(rule.end ?? "")) return "Enter both start and end times.";
  return rule.start === rule.end ? "Choose different start and end times." : "";
}

export function sharedLimitMetadata(form: KeyFormState | TeamFormState): Record<string, unknown> {
  return clean({
    huawei_token_budget: form.tokenBudget ? clean({
      max_tokens: Number(form.tokenBudgetTokens),
      reset_duration: form.tokenBudgetReset ? `${form.tokenBudgetResetAmount}${form.tokenBudgetResetUnit}` : undefined,
      counts: "total_tokens"
    }) : undefined,
    huawei_time_access: form.accessSchedule ? clean({
      timezone: form.accessTimezone,
      rules: form.accessRules
    }) : undefined,
    huawei_web_search: form.webSearch.enabled ? clean({
      enabled: true,
      mode: form.webSearch.mode,
      search_tool_name: form.webSearch.searchToolName,
      trigger: form.webSearch.mode === "trigger" ? form.webSearch.trigger || defaultWebSearchForm.trigger : undefined,
      max_results: form.webSearch.maxResults,
      max_queries: form.webSearch.maxQueries
    }) : undefined,
    huawei_image_support: form.imageAnalysis ? clean({
      enabled: true,
      vision_model: imageAnalysisModel(form.imageModel) || undefined,
      extraction_prompt: form.imagePrompt || defaultImageAnalysisPrompt
    }) : undefined
  });
}

function requestsPerMinute(value: string): number {
  const requestsPerSecond = Number(value);
  const scaled = requestsPerSecond * 60;
  const nearest = Math.round(scaled);
  // Preserve saved whole RPM values when their TPS representation is a repeating decimal.
  return nearest / 60 === requestsPerSecond ? nearest : Math.ceil(scaled);
}

export function keyPayload(form: KeyFormState, mode: "create" | "edit" | "clone", huaweiCallback = true): Record<string, unknown> {
  const editing = mode === "edit";
  const metadata = sharedLimitMetadata(form);
  return clean({
    key_alias: form.key_alias || (editing ? null : undefined),
    team_id: form.team_id || (editing ? null : undefined),
    duration: !editing && form.expires ? `${form.durationAmount}${form.durationUnit}` : undefined,
    max_budget: form.max_budget ? Number(form.max_budget) : (editing ? null : undefined),
    budget_duration: form.resetBudget ? `${form.budgetResetAmount}${form.budgetResetUnit}` : (editing ? null : undefined),
    rpm_limit: form.max_tps ? requestsPerMinute(form.max_tps) : (editing ? null : undefined),
    tpm_limit: form.max_tpm ? Number(form.max_tpm) : (editing ? null : undefined),
    max_parallel_requests: form.max_parallel_requests ? Number(form.max_parallel_requests) : (editing ? null : undefined),
    metadata: huaweiCallback ? (editing ? {
      huawei_token_budget: null, huawei_time_access: null, huawei_web_search: null, huawei_image_support: null, ...metadata
    } : metadata) : undefined,
    blocked: editing ? form.blocked : undefined,
    models: form.models,
    prompt_policy_ids: huaweiCallback ? form.policyIds : undefined,
    prompt_skill_ids: huaweiCallback ? form.skillIds : undefined
  });
}

export function teamPayload(form: TeamFormState, editing: boolean, huaweiCallback = true): Record<string, unknown> {
  const metadata = sharedLimitMetadata(form);
  return clean({
    team_alias: form.team_alias || (editing ? null : undefined),
    max_budget: form.max_budget ? Number(form.max_budget) : (editing ? null : undefined),
    budget_duration: form.resetBudget ? `${form.budgetResetAmount}${form.budgetResetUnit}` : (editing ? null : undefined),
    rpm_limit: form.max_tps ? requestsPerMinute(form.max_tps) : (editing ? null : undefined),
    tpm_limit: form.max_tpm ? Number(form.max_tpm) : (editing ? null : undefined),
    max_parallel_requests: form.max_parallel_requests ? Number(form.max_parallel_requests) : (editing ? null : undefined),
    metadata: huaweiCallback ? (editing ? {
      huawei_token_budget: null, huawei_time_access: null, huawei_web_search: null, huawei_image_support: null, ...metadata
    } : metadata) : undefined,
    blocked: editing ? form.blocked : undefined,
    models: form.models,
    prompt_policy_ids: huaweiCallback ? form.policyIds : undefined,
    prompt_skill_ids: huaweiCallback ? form.skillIds : undefined
  });
}

export function teamFormFromRow(row: TeamRow, policies: PromptPolicy[] = [], skills: PromptSkill[] = []): TeamFormState {
  const metadata = row.metadata && typeof row.metadata === "object" ? row.metadata : {};
  const tokenBudget = objectField(metadata, "huawei_token_budget");
  const timeAccess = objectField(metadata, "huawei_time_access");
  const webSearch = webSearchFormFromMetadata(metadata);
  const imageSupport = objectField(metadata, "huawei_image_support");
  const budgetDuration = parseDurationValue(row.budget_duration);
  const tokenReset = parseTokenReset(stringField(tokenBudget, "reset_duration"));
  return {
    ...defaultTeamForm,
    team_alias: row.team_alias || "",
    max_budget: row.max_budget == null ? "" : String(row.max_budget),
    resetBudget: Boolean(row.budget_duration),
    budgetResetAmount: budgetDuration.amount,
    budgetResetUnit: budgetDuration.unit,
    max_tps: row.rpm_limit == null ? "" : String(row.rpm_limit / 60),
    max_tpm: row.tpm_limit == null ? "" : String(row.tpm_limit),
    max_parallel_requests: row.max_parallel_requests == null ? "" : String(row.max_parallel_requests),
    tokenBudget: tokenBudget.max_tokens != null,
    tokenBudgetTokens: tokenBudget.max_tokens == null ? "" : String(tokenBudget.max_tokens),
    tokenBudgetReset: Boolean(tokenBudget.reset_duration),
    tokenBudgetResetAmount: tokenReset.amount,
    tokenBudgetResetUnit: tokenReset.unit,
    accessSchedule: Object.keys(timeAccess).length > 0,
    accessRules: accessRulesFromMetadata(timeAccess),
    accessTimezone: stringField(timeAccess, "timezone") || defaultTeamForm.accessTimezone,
    blocked: Boolean(row.blocked),
    models: row.models || [],
    policyIds: policies
      .filter((policy) => policy.assignments.some((assignment) => assignment.target_type === "team" && assignment.target_id === row.team_id))
      .map((policy) => policy.id),
    skillIds: skills
      .filter((skill) => skill.assignments.some((assignment) => assignment.target_type === "team" && assignment.target_id === row.team_id))
      .map((skill) => skill.id),
    webSearch,
    imageAnalysis: imageSupport.enabled === true,
    imageModel: imageAnalysisModel(stringField(imageSupport, "vision_model")),
    imagePrompt: stringField(imageSupport, "extraction_prompt") || defaultImageAnalysisPrompt
  };
}

export function keyFormFromRow(row: ApiKeyRow, policies: PromptPolicy[] = [], key = "", skills: PromptSkill[] = []): KeyFormState {
  const metadata = row.metadata && typeof row.metadata === "object" ? row.metadata : {};
  const tokenBudget = objectField(metadata, "huawei_token_budget");
  const timeAccess = objectField(metadata, "huawei_time_access");
  const webSearch = webSearchFormFromMetadata(metadata);
  const imageSupport = objectField(metadata, "huawei_image_support");
  const budgetDuration = parseDurationValue(row.budget_duration);
  const tokenReset = parseTokenReset(stringField(tokenBudget, "reset_duration"));
  return {
    ...defaultKeyForm,
    expires: Boolean(row.expires),
    durationAmount: row.expires ? Math.max(1, Math.floor((Date.parse(row.expires) - Date.now()) / 1000)) : defaultKeyForm.durationAmount,
    durationUnit: row.expires ? "s" : defaultKeyForm.durationUnit,
    key_alias: row.key_alias || "",
    team_id: row.team_id || "",
    max_budget: row.max_budget == null ? "" : String(row.max_budget),
    resetBudget: Boolean(row.budget_duration),
    budgetResetAmount: budgetDuration.amount,
    budgetResetUnit: budgetDuration.unit,
    max_tps: row.rpm_limit == null ? "" : String(row.rpm_limit / 60),
    max_tpm: row.tpm_limit == null ? "" : String(row.tpm_limit),
    max_parallel_requests: row.max_parallel_requests == null ? "" : String(row.max_parallel_requests),
    tokenBudget: tokenBudget.max_tokens != null,
    tokenBudgetTokens: tokenBudget.max_tokens == null ? "" : String(tokenBudget.max_tokens),
    tokenBudgetReset: Boolean(tokenBudget.reset_duration),
    tokenBudgetResetAmount: tokenReset.amount,
    tokenBudgetResetUnit: tokenReset.unit,
    accessSchedule: Object.keys(timeAccess).length > 0,
    accessRules: accessRulesFromMetadata(timeAccess),
    accessTimezone: stringField(timeAccess, "timezone") || defaultKeyForm.accessTimezone,
    blocked: Boolean(row.blocked),
    models: row.models || [],
    policyIds: policies
      .filter((policy) => policy.assignments.some((assignment) => assignment.target_type === "key" && assignment.target_id === key))
      .map((policy) => policy.id),
    skillIds: skills
      .filter((skill) => skill.assignments.some((assignment) => assignment.target_type === "key" && assignment.target_id === key))
      .map((skill) => skill.id),
    webSearch,
    imageAnalysis: imageSupport.enabled === true,
    imageModel: imageAnalysisModel(stringField(imageSupport, "vision_model")),
    imagePrompt: stringField(imageSupport, "extraction_prompt") || defaultImageAnalysisPrompt
  };
}

function webSearchFormFromMetadata(metadata: Record<string, unknown>): WebSearchFormState {
  const webSearch = objectField(metadata, "huawei_web_search");
  return {
    ...defaultWebSearchForm,
    enabled: webSearch.enabled === true,
    mode: webSearch.mode === "automatic" ? "automatic" : "trigger",
    searchToolName: stringField(webSearch, "search_tool_name") || "",
    trigger: stringField(webSearch, "trigger") || defaultWebSearchForm.trigger,
    maxResults: numberField(webSearch, "max_results") || defaultWebSearchForm.maxResults,
    maxQueries: numberField(webSearch, "max_queries") || defaultWebSearchForm.maxQueries
  };
}

function imageAnalysisModel(value: string | null): string {
  if (!value) return "";
  const prefix = "openrouter/";
  return value.startsWith(prefix) ? value.slice(prefix.length) : value;
}

function numberField(value: Record<string, unknown>, key: string): number | null {
  const field = value[key];
  if (typeof field === "number" && Number.isFinite(field)) return field;
  if (typeof field === "string" && field) {
    const parsed = Number(field);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function parseTokenReset(value: string | null) {
  if (value && /^[1-9]\d*s$/.test(value)) return { amount: Number(value.slice(0, -1)), unit: "s" as const };
  return parseDurationValue(value);
}

export function parseDurationValue(value: unknown): { amount: number; unit: DurationUnit } {
  if (typeof value !== "string" || value.length < 2) return { amount: 30, unit: "d" };
  const unit = value.slice(-1);
  const amount = Number(value.slice(0, -1));
  if (!["m", "h", "d"].includes(unit) || !Number.isFinite(amount) || amount <= 0) return { amount: 30, unit: "d" };
  return { amount, unit: unit as DurationUnit };
}

export function modelFormFromInfo(model: ModelInfo): ModelFormState {
  const huaweiMaaS = model.model_info?.huawei_maas;

  return {
    model_name: model.model_name,
    upstream_model: model.litellm_params?.model || model.model_info?.key || model.model_name,
    custom_llm_provider: model.litellm_params?.custom_llm_provider || "openai",
    api_base: model.litellm_params?.api_base || "",
    api_key: "",
    display_name: huaweiMaaS?.name || model.model_name,
    max_input_tokens: model.model_info?.max_input_tokens == null ? "" : String(model.model_info.max_input_tokens),
    max_output_tokens: model.model_info?.max_output_tokens == null ? "" : String(model.model_info.max_output_tokens),
    input_cost_per_million: costPerMillionString(model.model_info?.input_cost_per_token),
    output_cost_per_million: costPerMillionString(model.model_info?.output_cost_per_token),
    tiered_pricing: Boolean(huaweiMaaS?.tiered_pricing),
    supports_vision: Boolean(huaweiMaaS?.supports_vision ?? model.model_info?.supports_vision),
    pricing_ranges: huaweiMaaS?.tiered_pricing ? {
      input: pricingRows(huaweiMaaS.pricing?.input),
      output: pricingRows(huaweiMaaS.pricing?.output)
    } : { input: [], output: [] }
  };
}

export function modelPayload(form: ModelFormState, existing: ModelInfo | null): Record<string, unknown> {
  const huaweiPricing = form.tiered_pricing ? {
    input: validatePricing(form.pricing_ranges.input, "Input"),
    output: validatePricing(form.pricing_ranges.output, "Output")
  } : undefined;
  function baseCost(direction: "input" | "output") {
    const info = existing?.model_info;
    const previous = info?.[`${direction}_cost_per_token`];
    const first = huaweiPricing?.[direction][0].tokenPriceUsdPerMillion;
    if (first !== undefined) {
      if (previous != null && info?.huawei_maas?.tiered_pricing &&
          info.huawei_maas.pricing?.[direction]?.[0]?.tokenPriceUsdPerMillion === first) return previous;
      return first / 1_000_000;
    }
    const price = form[`${direction}_cost_per_million`];
    if (!info?.huawei_maas?.tiered_pricing && price === costPerMillionString(previous)) return previous;
    return price ? Number(price) / 1_000_000 : undefined;
  }
  const maxInput = form.max_input_tokens ? Number(form.max_input_tokens) : undefined;
  const maxOutput = form.max_output_tokens ? Number(form.max_output_tokens) : undefined;
  const modelInfo = clean({
    ...(existing?.model_info || {}),
    id: existing?.model_info?.id || modelIdForName(form.model_name),
    db_model: true,
    key: form.upstream_model,
    mode: "chat",
    litellm_provider: form.custom_llm_provider,
    max_tokens: maxOutput,
    max_input_tokens: maxInput,
    max_output_tokens: maxOutput,
    input_cost_per_token: baseCost("input"),
    output_cost_per_token: baseCost("output"),
    huawei_maas: clean({
      ...(existing?.model_info?.huawei_maas || {}),
      id: form.upstream_model,
      name: form.display_name || form.model_name,
      tiered_pricing: form.tiered_pricing,
      supports_vision: form.supports_vision,
      currency: existing?.model_info?.huawei_maas?.currency || "USD",
      pricing_unit: existing?.model_info?.huawei_maas?.pricing_unit || "1M tokens",
      pricing: {
        ...existing?.model_info?.huawei_maas?.pricing,
        ...(form.tiered_pricing ? huaweiPricing : existing?.model_info?.huawei_maas?.tiered_pricing
          ? { input: [], output: [] } : {})
      }
    }),
    supports_vision: form.supports_vision
  });
  return {
    model_name: form.model_name,
    litellm_params: clean({
      model: form.upstream_model,
      custom_llm_provider: form.custom_llm_provider,
      api_base: form.api_base,
      api_key: form.api_key
    }),
    model_info: modelInfo
  };
}

export function modelIdForName(modelName: string): string {
  return `custom-${modelName.trim().replace(/[^A-Za-z0-9_-]+/g, "-")}`;
}

export function defaultPricingRanges(price: string): PricingRangeForm[] {
  return [
    { start: "0", end: "31999", price },
    { start: "32000", end: "1000000", price: "" }
  ];
}

function pricingRows(ranges: { start: number; end: number; tokenPriceUsdPerMillion: number }[] = []) {
  return ranges.map(range => ({
    start: String(range.start), end: String(range.end), price: String(range.tokenPriceUsdPerMillion)
  }));
}

function validatePricing(rows: PricingRangeForm[], direction: string) {
  if (!rows.length) throw new Error(`Add at least one ${direction.toLowerCase()} range.`);
  let next = 0;
  return rows.map((row, index) => {
    const start = Number(row.start), end = Number(row.end), price = Number(row.price);
    const label = `${direction} range ${index + 1}`;
    if (!row.start.trim() || !Number.isSafeInteger(start) || start !== next)
      throw new Error(`${label} must start at ${next} tokens.`);
    if (!row.end.trim() || !Number.isSafeInteger(end) || end < start)
      throw new Error(`${label} must end at or above ${start} tokens.`);
    if (!row.price.trim() || !Number.isFinite(price) || price < 0)
      throw new Error(`Enter a non-negative price for ${label.toLowerCase()}.`);
    next = end + 1;
    return { start, end, tokenPriceUsdPerMillion: price };
  });
}

export function normalizeKeyRow(row: ApiKeyListRow): ApiKeyRow {
  return typeof row === "string" ? { token: row } : row;
}

export function keyIdentifier(row: ApiKeyListRow): string {
  return typeof row === "string" ? row : row.token || "";
}
