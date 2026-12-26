import { arrayFrom, objectField } from "./http-utils.js";
import { hashKey } from "./session.js";

export class HttpError extends Error {
  constructor(public readonly statusCode: number, message: string, public readonly code?: string) {
    super(message);
  }
}

export class LiteLLMClient {
  constructor(private readonly baseUrl: string) {}

  async login(username: string, password: string, clientIp?: string): Promise<{ token: string }> {
    const headers = new Headers({ "Content-Type": "application/json" });
    if (clientIp) headers.set("X-Forwarded-For", clientIp);
    const response = await fetch(`${this.baseUrl}/v2/login`, {
      method: "POST",
      headers,
      body: JSON.stringify({ username, password }),
      redirect: "manual",
      signal: AbortSignal.timeout(15_000)
    });
    if (!response.ok) {
      throw new HttpError(response.status, await errorMessage(response, "Login failed"));
    }
    const setCookie = response.headers.get("set-cookie") || "";
    const match = setCookie.match(/(?:^|,\s*)token=([^;]+)/);
    if (!match) throw new HttpError(502, "LiteLLM login did not return a UI token");
    return { token: decodeURIComponent(match[1]) };
  }

  async request<T>(path: string, token: string, init: RequestInit = {}): Promise<T> {
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${token}`);
    if (init.body && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
    const response = await fetch(`${this.baseUrl}${path}`, {
      redirect: "error", signal: AbortSignal.timeout(60_000), ...init, headers
    });
    if (!response.ok) {
      throw new HttpError(response.status, await errorMessage(response, "LiteLLM request failed"));
    }
    if (response.status === 204) return undefined as T;
    return (await response.json()) as T;
  }

  async keyInfo(token: string, id: string): Promise<Record<string, unknown>> {
    const hash = id.startsWith("sk-") ? hashKey(id) : id;
    const response = await this.request<Record<string, unknown>>(
      `/key/info?${new URLSearchParams({ key: hash })}`, token
    );
    return { ...objectField(response, "info"), token: hash };
  }

  async *keyPages(token: string) {
    for (let page = 1; ; page++) {
      const response = await this.request<{ total_pages?: number }>(
        `/key/list?page=${page}&size=100&return_full_object=true`, token
      );
      const keys = arrayFrom(response, "keys", "data");
      yield keys;
      if (response.total_pages == null ? keys.length < 100 : page >= response.total_pages) return;
    }
  }
}

async function errorMessage(response: Response, fallback: string): Promise<string> {
  let value: unknown = await response.json().catch(() => null);
  for (let depth = 0; depth < 12; depth++) {
    if (typeof value === "string") {
      const message = value;
      try { value = JSON.parse(message); continue; } catch { return message; }
    }
    if (!value || typeof value !== "object") break;
    const body = value as Record<string, unknown>;
    value = body.detail ?? body.error ?? body.message ?? body.error_msg;
  }
  return `${fallback} (${response.status})`;
}
