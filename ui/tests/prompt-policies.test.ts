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

  it("rejects overlapping dotall repeats separated by a newline", () => {
    const result = ruleSchema.safeParse({ ...validRule, pattern: ".*\n.*x", flags: ["dotall"] });
    expect(result.error?.issues[0].message).toContain("Separate unbounded");
  });
});

it.each(["\\w+\\w+\\d", "[a-z]+[a-z]+[0-9]", "a+aa+", "[]", "[^]"])("rejects an incompatible pattern %s", (pattern) => {
  expect(ruleSchema.safeParse({ name: "Unsafe", pattern, action: "block" }).success).toBe(false);
});

it.each(["\\9", "foo\\"])("accepts replacement %s as literal text", (replacement) => {
  expect(ruleSchema.safeParse({ name: "Literal", pattern: "secret", action: "redact", replacement }).success).toBe(true);
});
