import { expect, it } from "vitest";
import { keyFormFromRow, keyPayload, modelFormFromInfo, modelPayload } from "../src/client/form-state";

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
