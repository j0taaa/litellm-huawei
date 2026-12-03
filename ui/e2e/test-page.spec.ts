import { readFile } from "node:fs/promises";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";

const chatKey = { token: "hash-chat", key_alias: "Chat key", models: ["deepseek-v4-flash"] };
const visionKey = { token: "hash-vision", key_alias: "Vision key", models: ["vision-test"] };
const models = ["deepseek-v4-flash", "vision-test"].map((model_name) => ({ model_name }));

test.beforeEach(async ({ page, context }) => {
  const storageState = process.env.UI_PLAYWRIGHT_STORAGE_STATE;
  if (!storageState) throw new Error("Playwright authentication state was not initialized");
  const { cookies } = JSON.parse(await readFile(storageState, "utf8"));
  await context.addCookies(cookies);
  await page.route("**/api/models", (route) => route.fulfill({ json: { data: models } }));
  await page.route("**/api/keys?*", (route) => route.fulfill({ json: { keys: [chatKey, visionKey] } }));
});

for (const { width, height, labelsInFirstRow, capture } of [
  { width: 2000, height: 1000, labelsInFirstRow: 3, capture: true },
  { width: 1440, height: 900, labelsInFirstRow: 3, capture: true },
  { width: 768, height: 900, labelsInFirstRow: 2, capture: false },
  { width: 390, height: 844, labelsInFirstRow: 1, capture: true },
  { width: 320, height: 844, labelsInFirstRow: 1, capture: false }
]) {
  test(`test page aligns and fits its controls at ${width}×${height}`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height });
    await page.goto("/test");
    await expect(page.getByLabel("API key", { exact: true })).toHaveValue(chatKey.token);
    await expect(page.getByLabel("Model", { exact: true })).toHaveValue("deepseek-v4-flash");

    const fields = await Promise.all(["Search keys", "API key", "Model", "Bearer API key"].map((name) =>
      page.getByLabel(name, { exact: true }).evaluate((element) => {
        const field = element as HTMLInputElement | HTMLSelectElement;
        return {
          labelTop: field.labels![0].getBoundingClientRect().top,
          inputTop: field.getBoundingClientRect().top,
          height: field.getBoundingClientRect().height
        };
      })
    ));
    for (const field of fields.slice(0, labelsInFirstRow)) {
      expect(field.labelTop).toBe(fields[0].labelTop);
      expect(field.inputTop).toBe(fields[0].inputTop);
    }
    for (let index = labelsInFirstRow; index < fields.length; index++) {
      expect(fields[index].labelTop).toBeGreaterThanOrEqual(fields[index - 1].inputTop + fields[index - 1].height);
    }
    expect(fields.map((field) => field.height)).toEqual([44, 44, 44, 44]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await expect(page.getByLabel("Bearer API key")).toHaveAccessibleDescription(/LiteLLM shows the full key/);

    const screenshotDir = process.env.UI_TEST_PAGE_SCREENSHOT_DIR;
    if (capture && screenshotDir && testInfo.project.name === "chromium") {
      await page.screenshot({ path: path.join(screenshotDir, `test-${width}x${height}.png`), scale: "css" });
    }
  });
}

test("test page filters and pages through keys, masks the bearer value and clears it on logout", async ({ page, context, baseURL }) => {
  // Use a separate session so logout leaves the shared Playwright session usable by other tests.
  await context.clearCookies();
  const login = await context.request.post("/api/login", {
    headers: { origin: new URL(baseURL!).origin },
    data: { username: "admin", password: process.env.UI_TEST_PASSWORD ?? "sk-huawei-maas-local" }
  });
  expect(login.ok()).toBe(true);

  await page.route("**/api/keys?*", (route) => {
    const query = new URL(route.request().url()).searchParams;
    if (query.get("search") === "vision") return route.fulfill({ json: { keys: [visionKey] } });
    const key = query.get("page") === "2" ? visionKey : chatKey;
    return route.fulfill({ json: { keys: [key], total_pages: 2 } });
  });
  await page.goto("/test");
  const keySelect = page.getByLabel("API key", { exact: true });
  const modelSelect = page.getByLabel("Model", { exact: true });
  const bearer = page.getByLabel("Bearer API key");
  await expect(keySelect).toHaveValue(chatKey.token);
  await expect(modelSelect).toHaveValue("deepseek-v4-flash");
  await page.getByRole("button", { name: "Next" }).click();
  await expect(page.getByText("Page 2 of 2")).toBeVisible();
  await expect(keySelect).toHaveValue(chatKey.token);
  const filtered = page.waitForRequest((request) => {
    const url = new URL(request.url());
    return url.pathname === "/api/keys" && url.searchParams.get("search") === "vision" && url.searchParams.get("page") === "1";
  });
  await page.getByRole("searchbox", { name: "Search keys" }).fill("vision");
  await filtered;
  await expect(page.getByText("Page 2 of 2")).toHaveCount(0);
  await expect(keySelect.locator("option")).toHaveText(["Select key", "Chat key", "Vision key"]);

  const testBearer = "sk-playwright-test-bearer";
  await bearer.fill(testBearer);
  await expect(bearer).toHaveAttribute("type", "password");
  await page.getByRole("button", { name: "Reveal key" }).click();
  await expect(bearer).toHaveAttribute("type", "text");
  await expect(bearer).toHaveValue(testBearer);
  await page.getByRole("button", { name: "Hide key" }).click();
  await expect(bearer).toHaveAttribute("type", "password");
  await keySelect.selectOption(visionKey.token);
  await expect(modelSelect).toHaveValue("vision-test");
  await expect(bearer).toHaveValue("");

  await bearer.fill(testBearer);
  const saved = await page.evaluate(() => [JSON.stringify(localStorage), JSON.stringify(sessionStorage)]);
  expect(saved.join("")).not.toContain(testBearer);
  const menu = page.getByRole("button", { name: "Open navigation" });
  if (await menu.isVisible()) await menu.click();
  await page.getByRole("button", { name: "Logout" }).click();
  await expect(page.getByRole("heading", { name: "LiteLLM Access" })).toBeVisible();
  await expect(bearer).toHaveCount(0);
  await page.getByLabel("Username").fill("admin");
  await page.getByLabel("Password", { exact: true }).fill(process.env.UI_TEST_PASSWORD ?? "sk-huawei-maas-local");
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("heading", { name: "Stats" })).toBeVisible();
  await page.goto("/test");
  await expect(bearer).toHaveValue("");
  await expect(bearer).toHaveAttribute("type", "password");
  await context.request.post("/api/logout", { headers: { origin: new URL(baseURL!).origin } });
});

test("test page keeps an attached image on failure and can retry and clear the chat", async ({ page }) => {
  let attempts = 0;
  await page.route("**/api/test/chat", (route) => {
    attempts++;
    expect(route.request().postDataJSON()).toMatchObject({
      api_key: "sk-playwright-test-bearer",
      model: "deepseek-v4-flash",
      messages: [{ role: "user", content: [
        { type: "text", text: "Describe this image" },
        { type: "image_url", image_url: { url: expect.stringMatching(/^data:image\/png;base64,/) } }
      ] }]
    });
    return attempts === 1
      ? route.fulfill({ status: 422, json: { error: "Mock request failed" } })
      : route.fulfill({ json: { choices: [{ message: { role: "assistant", content: "Mock image description" } }] } });
  });
  await page.goto("/test");
  await expect(page.getByLabel("Model", { exact: true })).toHaveValue("deepseek-v4-flash");
  const upload = page.locator('input[type="file"]');
  const image = {
    name: "pixel.png", mimeType: "image/png",
    buffer: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j5xkAAAAASUVORK5CYII=", "base64")
  };
  await upload.setInputFiles(image);
  await expect(page.getByRole("img", { name: "pixel.png" })).toBeVisible();
  await page.getByRole("button", { name: "Remove image" }).click();
  await expect(page.getByRole("img", { name: "pixel.png" })).toHaveCount(0);
  await upload.setInputFiles(image);
  const prompt = page.getByPlaceholder("Send a test prompt");
  await prompt.fill("Describe this image");
  const send = page.getByRole("button", { name: "Send", exact: true });
  await expect(send).toBeDisabled();
  await page.getByLabel("Bearer API key").fill("sk-playwright-test-bearer");
  await send.click();
  await expect(page.getByText("Mock request failed")).toBeVisible();
  await expect(prompt).toHaveValue("Describe this image");
  await expect(page.getByRole("img", { name: "pixel.png" })).toBeVisible();
  await send.click();
  await expect(page.getByText("Mock image description")).toBeVisible();
  await expect(page.getByText("Mock request failed")).toHaveCount(0);
  await expect(page.getByRole("img", { name: "pixel.png" })).toHaveCount(0);
  await page.getByRole("button", { name: "Clear chat" }).click();
  await expect(page.getByText("No test messages yet")).toBeVisible();
});
