import { expect, test } from "@playwright/test";
import { readFile } from "node:fs/promises";

test("stock LiteLLM keeps native controls available and disables Huawei settings", async ({ page, context }) => {
  const storageState = JSON.parse(await readFile(process.env.UI_PLAYWRIGHT_STORAGE_STATE!, "utf8"));
  await context.addCookies(storageState.cookies);
  if (!process.env.UI_TEST_STOCK) {
    await page.route("**/api/capabilities", (route) => route.fulfill({ json: { huaweiCallback: "inactive" } }));
  }
  await page.goto("/keys");
  await expect(page.getByText("The Huawei callback is off.", { exact: false })).toBeVisible();
  await expect(page.getByRole("link", { name: "Enable full features" })).toHaveAttribute(
    "href", "https://litellm.hwctools.site/#enable-full-features"
  );
  await page.getByRole("button", { name: "Create key" }).click();
  const modal = page.getByRole("dialog", { name: "Create key" });
  await expect(modal.getByLabel("Set token quota")).toBeDisabled();
  await expect(modal.getByLabel("Restrict access by schedule")).toBeDisabled();
  await expect(modal.getByPlaceholder("Production app")).toBeEnabled();
  await expect(modal.getByRole("button", { name: "Create key" })).toBeEnabled();

  await page.goto("/policies");
  await expect(page.getByRole("heading", { name: "Prompt policies" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Create policy" })).toHaveCount(0);
  if (process.env.UI_TEST_STOCK) {
    const response = await page.request.post("/api/prompt-policies", {
      headers: { origin: new URL(page.url()).origin }, data: {}
    });
    expect(response.status()).toBe(409);
    expect((await response.json()).code).toBe("huawei_callback_required");
  }
});
