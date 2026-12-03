import { describe, expect, it, vi } from "vitest";
import { hasCallbackSettings, huaweiCallbackStatus } from "../src/server/capabilities";
import { LiteLLMClient } from "../src/server/litellm";

describe("Huawei capability detection", () => {
  it("recognizes the callback in the general callback list and coalesces checks", async () => {
    const liteLLM = new LiteLLMClient("http://fixture.invalid");
    const request = vi.spyOn(liteLLM, "request").mockResolvedValue({
      callbacks: [{ name: "custom_callbacks.proxy_handler_instance", type: "success_and_failure" }]
    });
    const status = huaweiCallbackStatus(liteLLM, "master-fixture");
    expect(await Promise.all([status(), status()])).toEqual(["active", "active"]);
    expect(request).toHaveBeenCalledExactlyOnceWith("/get/config/callbacks", "master-fixture",
      expect.objectContaining({ signal: expect.any(AbortSignal) }));
  });

  it.each([
    [{ callbacks: [] }, "inactive"],
    [{ callbacks: [{ name: "custom_callbacks.proxy_handler_instance", type: "success" }] }, "inactive"],
    [{ callbacks: [{ name: "other.proxy_handler_instance", type: "success_and_failure" }] }, "inactive"],
    [{ callbacks: null }, "unknown"]
  ])("classifies upstream callback information", async (response, expected) => {
    const liteLLM = new LiteLLMClient("http://fixture.invalid");
    vi.spyOn(liteLLM, "request").mockResolvedValue(response);
    await expect(huaweiCallbackStatus(liteLLM, "master-fixture")()).resolves.toBe(expected);
  });

  it("fails closed when the probe fails", async () => {
    const liteLLM = new LiteLLMClient("http://fixture.invalid");
    vi.spyOn(liteLLM, "request").mockRejectedValue(new Error("unavailable"));
    await expect(huaweiCallbackStatus(liteLLM, "master-fixture")()).resolves.toBe("unknown");
  });

  it("distinguishes native changes from Huawei setting edits and removals", () => {
    expect(hasCallbackSettings({ metadata: { owner: "fixture" }, max_budget: 10 })).toBe(false);
    expect(hasCallbackSettings({ metadata: { huawei_web_search: null } })).toBe(true);
    expect(hasCallbackSettings({ prompt_policy_ids: [] })).toBe(true);
  });
});
