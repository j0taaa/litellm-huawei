import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { request, type FullConfig } from "@playwright/test";

export default async function setup(config: FullConfig) {
  const baseURL = config.projects[0].use.baseURL!;
  const origin = new URL(baseURL).origin;
  const password = process.env.UI_TEST_PASSWORD ?? "sk-huawei-maas-local";
  const directory = await mkdtemp(path.join(os.tmpdir(), "maas-ui-playwright-"));
  const http = await request.newContext({ baseURL, extraHTTPHeaders: { origin } });
  try {
    const login = await http.post("/api/login", { data: { username: "admin", password } });
    if (!login.ok()) throw new Error(`Playwright setup sign-in failed with HTTP ${login.status()}`);
    const storageState = path.join(directory, "state.json");
    await http.storageState({ path: storageState });
    process.env.UI_PLAYWRIGHT_STORAGE_STATE = storageState;
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  } finally {
    await http.dispose();
  }
  return async () => {
    const authenticated = await request.newContext({ baseURL, storageState: process.env.UI_PLAYWRIGHT_STORAGE_STATE,
      extraHTTPHeaders: { origin } });
    try { await authenticated.post("/api/logout"); } finally {
      await authenticated.dispose();
      await rm(directory, { recursive: true, force: true });
    }
  };
}
