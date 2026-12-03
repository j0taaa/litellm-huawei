import type { HuaweiCallbackStatus } from "../shared/types.js";
import type { LiteLLMClient } from "./litellm.js";

export function huaweiCallbackStatus(litellm: LiteLLMClient, masterKey: string) {
  let expires = 0;
  let result: Promise<HuaweiCallbackStatus> | undefined;
  return () => {
    if (result && Date.now() < expires) return result;
    expires = Date.now() + 15_000;
    result = litellm.request<{ callbacks?: unknown }>("/get/config/callbacks", masterKey, {
      signal: AbortSignal.timeout(3_000)
    }).then(({ callbacks }): HuaweiCallbackStatus => {
      if (!Array.isArray(callbacks)) return "unknown";
      return callbacks.some((entry) => (
        entry?.type === "success_and_failure" &&
        typeof entry.name === "string" &&
        /(?:^|\.)custom_callbacks\.proxy_handler_instance$/.test(entry.name)
      )) ? "active" : "inactive";
    }).catch(() => "unknown");
    return result;
  };
}

const callbackFields = [
  "huawei_token_budget", "huawei_time_access", "huawei_web_search", "huawei_image_support",
  "huawei_prompt_policies", "huawei_prompt_skills"
];

export function hasCallbackSettings(body: Record<string, unknown>) {
  const metadata = body.metadata;
  return (metadata !== null && typeof metadata === "object" &&
      callbackFields.some((field) => Object.hasOwn(metadata, field))) ||
    ["prompt_policy_ids", "prompt_skill_ids"].some((field) => Object.hasOwn(body, field));
}
