import { useCallback, useEffect, useState } from "react";

export class ApiError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
  }
}

export function useResource<T>(path: string | null) {
  const [result, setResult] = useState<{ path: string; data?: T; error?: Error }>();
  const [revision, setRevision] = useState(0);
  const reload = useCallback(() => {
    setResult(undefined);
    setRevision((value) => value + 1);
  }, []);
  useEffect(() => {
    if (!path) return;
    const controller = new AbortController();
    void api<T>(path, { signal: controller.signal }).then(
      (data) => { if (!controller.signal.aborted) setResult({ path, data }); },
      (error: Error) => { if (!controller.signal.aborted) setResult({ path, error }); }
    );
    return () => controller.abort();
  }, [path, revision]);
  const current = result?.path === path ? result : undefined;
  return { data: current?.data ?? null, error: current?.error, loading: Boolean(path && !current), reload };
}

export function useKeys(page: number, search: string, size = 25, enabled = true) {
  return useResource<{
    keys?: import("../shared/types").ApiKeyListRow[];
    data?: import("../shared/types").ApiKeyListRow[];
    total_count?: number;
    total_pages?: number;
  }>(enabled ? `/api/keys?${new URLSearchParams({ page: String(page), size: String(size), search })}` : null);
}

export async function api<T>(path: string, options: { method?: string; body?: unknown; signal?: AbortSignal } = {}): Promise<T> {
  const response = await fetch(path, {
    method: options.method || "GET",
    headers: options.body !== undefined ? { "Content-Type": "application/json" } : undefined,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    signal: options.signal
  });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    const authRequest = ["/api/login", "/api/session", "/api/test/chat", "/api/password/change"].includes(path);
    if (path !== "/api/session" && (body.code === "session_expired" || response.status === 401 && !authRequest)) {
      window.dispatchEvent(new Event("maas-session-expired"));
    }
    if (body.code === "password_change_required") window.dispatchEvent(new Event("maas-password-change"));
    throw new ApiError(response.status, body.message || body.error || `Request failed (${response.status})`);
  }
  if (response.status === 204) return undefined as T;
  return response.json() as Promise<T>;
}

export function messageFor(error: unknown) {
  return error instanceof Error ? error.message : "Request failed";
}
