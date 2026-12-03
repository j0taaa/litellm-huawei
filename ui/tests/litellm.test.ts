import { afterEach, describe, expect, it, vi } from "vitest";
import { LiteLLMClient } from "../src/server/litellm";

describe("LiteLLMClient", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("extracts token from LiteLLM login cookie", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ redirect_url: "/ui" }), {
      status: 200,
      headers: { "set-cookie": "token=abc.def; Path=/; HttpOnly" }
    })));

    await expect(new LiteLLMClient("http://litellm").login("admin", "pass")).resolves.toEqual({ token: "abc.def" });
  });

  it("sends authenticated requests", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const body = await new LiteLLMClient("http://litellm").request("/key/list", "sk-user");
    expect(body).toEqual({ ok: true });
    expect(fetchMock).toHaveBeenCalledWith("http://litellm/key/list", expect.objectContaining({
      headers: expect.any(Headers)
    }));
    expect((fetchMock.mock.calls[0][1]?.headers as Headers).get("Authorization")).toBe("Bearer sk-user");
  });

  it("unwraps nested JSON errors and preserves the upstream response status", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      error: { message: JSON.stringify({ detail: { message: "ModelArts.81004 model service not enabled" } }) }
    }), { status: 403 })));

    await expect(new LiteLLMClient("http://litellm").request("/chat/completions", "mock-key"))
      .rejects.toMatchObject({ statusCode: 403, message: "ModelArts.81004 model service not enabled" });
  });

  it("walks every page without processing truncated lists as a complete key set", async () => {
    const fetchMock = vi.fn(async (url: string) => {
      const page = Number(new URL(url).searchParams.get("page"));
      const keys = Array.from({ length: page === 1 ? 100 : 8 }, (_, i) => ({ token: `${page}-${i}` }));
      return new Response(JSON.stringify({ keys, total_pages: 2 }));
    });
    vi.stubGlobal("fetch", fetchMock);

    const pages = [];
    for await (const keys of new LiteLLMClient("http://litellm").keyPages("mock-key")) pages.push(keys.length);
    expect(pages).toEqual([100, 8]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

});

