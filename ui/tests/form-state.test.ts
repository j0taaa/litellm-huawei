import { expect, it } from "vitest";
import { teamFormFromRow, teamPayload, keyFormFromRow, keyPayload, modelFormFromInfo, modelPayload } from "../src/client/form-state";

it("keeps model aliases and only submits new model credentials when supplied", () => {
  const existing = {
    model_name: "routing-alias",
    litellm_params: { model: "openrouter/upstream", api_key: "sk-masked", custom_llm_provider: "openrouter" }
  };
  const form = modelFormFromInfo(existing);
  expect(form.api_key).toBe("");
  expect(modelPayload(form, existing)).toMatchObject({ model_name: "routing-alias" });
  expect(modelPayload(form, existing).litellm_params).not.toHaveProperty("api_key");
  expect(modelPayload({ ...form, api_key: "os.environ/NEW_KEY" }, existing).litellm_params)
    .toHaveProperty("api_key", "os.environ/NEW_KEY");
});

it("clones the remaining key validity and leaves the new key active", () => {
  const form = keyFormFromRow({ expires: new Date(Date.now() + 65_000).toISOString(), blocked: true, max_budget: 0 });
  expect(form.expires).toBe(true);
  const payload = keyPayload(form, "clone");
  expect(payload.duration).toMatch(/^6[45]s$/);
  expect(payload).not.toHaveProperty("blocked");
  expect(payload.max_budget).toBe(0);
});

it("sends both vision flags as false and gives the Huawei flag precedence", () => {
  const existing = {
    model_name: "vision-model",
    litellm_params: { model: "openai/vision-model" },
    model_info: { supports_vision: true, huawei_maas: { supports_vision: true } }
  };
  const form = modelFormFromInfo(existing);
  expect(form.supports_vision).toBe(true);
  expect(modelPayload({ ...form, supports_vision: false }, existing)).toMatchObject({
    model_info: { supports_vision: false, huawei_maas: { supports_vision: false } }
  });
  expect(modelFormFromInfo({
    ...existing, model_info: { supports_vision: true, huawei_maas: { supports_vision: false } }
  }).supports_vision).toBe(false);
  expect(modelFormFromInfo({ ...existing, model_info: { supports_vision: true } }).supports_vision).toBe(true);
});

it("preserves cached and off-peak pricing when editing a flat-rate catalog model", () => {
  const rate = [{ start: 0, end: 100, tokenPriceUsdPerMillion: 1 }];
  const pricing = { input: rate, output: rate, cachedInput: rate,
    offPeak: { startHour: 21, endHour: 8, utcOffsetHours: 8, input: rate, output: rate, cachedInput: rate } };
  const existing = {
    model_name: "catalog-model",
    litellm_params: { model: "catalog-model", custom_llm_provider: "openai" },
    model_info: { huawei_maas: { id: "catalog-model", name: "Catalog", currency: "USD", tiered_pricing: false, pricing } }
  };
  const form = modelFormFromInfo(existing);
  expect(modelPayload({ ...form, model_name: "new-alias" }, existing))
    .toMatchObject({ model_info: { huawei_maas: { pricing } } });
});

it("keeps additional access rules and second-based resets for both edit forms", () => {
  const metadata = {
    huawei_token_budget: { max_tokens: 200, reset_duration: "30s" },
    huawei_time_access: { timezone: "UTC", rules: [{ days: [1] }, { days: [2], start: "08:00", end: "12:00" }] }
  };
  expect(keyPayload(keyFormFromRow({ metadata }), "edit")).toMatchObject({ metadata });
  expect(teamPayload(teamFormFromRow({ team_id: "test", metadata }), true)).toMatchObject({ metadata });
});

it("keeps independent output tier boundaries after a display name change", () => {
  const ranges = (end: number) => [{ start: 0, end, tokenPriceUsdPerMillion: 1 }, { start: end + 1, end: 100, tokenPriceUsdPerMillion: 2 }];
  const pricing = { input: ranges(49), output: ranges(19) };
  const existing = { model_name: "test", model_info: { huawei_maas: { tiered_pricing: true, pricing } } };
  const form = { ...modelFormFromInfo(existing), display_name: "new" };
  expect(modelPayload(form, existing)).toMatchObject({ model_info: { huawei_maas: { pricing } } });
});
