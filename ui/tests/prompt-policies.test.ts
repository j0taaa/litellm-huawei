import { describe, expect, it } from "vitest";
import { mergePolicyMetadata, ruleSchema } from "../src/server/prompt-policies";

describe("prompt policy metadata", () => {
  it("preserves existing key metadata while setting effective policies", () => {
    expect(mergePolicyMetadata({ huawei_token_budget: { max_tokens: 10 } }, [{ id: "policy-1" }])).toEqual({
      huawei_token_budget: { max_tokens: 10 },
      huawei_prompt_policies: { policies: [{ id: "policy-1" }] }
    });
  });

  it("removes prompt policy metadata when no policies apply", () => {
    expect(mergePolicyMetadata({ huawei_prompt_policies: { policies: [{ id: "old" }] }, keep: true }, [])).toEqual({ keep: true });
  });
});

describe("prompt policy regex validation", () => {
  const validRule = { name: "Detect email", action: "block", pattern: "[\\w.-]+@[\\w.-]+" };

  it.each(["[unclosed", "(a+)+", "(?i:secret)", "\\p{Letter}+", "a{500}", ".*.*.*"])(
    "rejects invalid or unsafe pattern %s",
    (pattern) => expect(ruleSchema.safeParse({ ...validRule, pattern }).success).toBe(false)
  );

  it("accepts portable character classes and explicit flags", () => {
    expect(ruleSchema.safeParse({ ...validRule, flags: ["ignore_case"] }).success).toBe(true);
  });
});
