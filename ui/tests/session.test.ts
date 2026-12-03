import { describe, expect, it } from "vitest";
import { SignJWT } from "jose";
import { verifyLiteLLMToken } from "../src/server/session";

describe("LiteLLM sessions", () => {
  it("aligns to the upstream expiry and honors a password reset claim", async () => {
    const expiration = Math.floor(Date.now() / 1000) + 120;
    const token = await new SignJWT({
      user_id: "user-1",
      user_email: "user@example.com",
      user_role: "internal_user",
      key: "sk-litellm",
      password_reset_required: true
    }).setProtectedHeader({ alg: "HS256" }).setExpirationTime(expiration).sign(new TextEncoder().encode("master"));
    await expect(verifyLiteLLMToken(token, "master")).resolves.toEqual({
      userId: "user-1",
      userEmail: "user@example.com",
      userRole: "internal_user",
      litellmKey: "sk-litellm",
      requiresPasswordChange: true,
      expiresAt: new Date(expiration * 1000)
    });
  });

  it("rejects an unbounded or expired upstream JWT", async () => {
    const key = new TextEncoder().encode("master");
    const unsigned = () => new SignJWT({ user_id: "user-1", key: "sk-litellm" }).setProtectedHeader({ alg: "HS256" });
    await expect(verifyLiteLLMToken(await unsigned().sign(key), "master")).rejects.toThrow();
    await expect(verifyLiteLLMToken(await unsigned().setExpirationTime(1).sign(key), "master")).rejects.toThrow();
  });
});
