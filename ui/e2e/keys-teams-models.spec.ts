import { expect, test, type Locator, type Page } from "@playwright/test";

const exampleKey = {
  token: "fixture-key-identifier",
  key_alias: "Build key",
  key_name: "sk-...build",
  team_id: "fixture-team-id",
  team_alias: "Build team"
};
const exampleModel = {
  model_name: "example-model",
  display_name: "Example display name",
  litellm_params: { model: "openrouter/example-model", custom_llm_provider: "openrouter", api_base: "https://example.test/v1" },
  model_info: { id: "fixture-model-id", max_input_tokens: 1_000_000, input_cost_per_token: 0.0000003 }
};

test.beforeEach(async ({ page }, testInfo) => {
  await page.setViewportSize(testInfo.project.name === "mobile" ? { width: 390, height: 844 } : { width: 1440, height: 900 });
  await page.route("**/api/session", (route) => route.fulfill({ json: { userId: "fixture-admin", userRole: "proxy_admin" } }));
  await page.route("**/api/capabilities", (route) => route.fulfill({ json: { huaweiCallback: "active" } }));
  await page.route("**/api/teams", (route) => route.fulfill({ json: { teams: [{ team_id: exampleKey.team_id, team_alias: exampleKey.team_alias, rpm_limit: 31 }] } }));
  await page.route("**/api/models", (route) => route.fulfill({ json: { data: [exampleModel] } }));
  await page.route("**/api/prompt-policies", (route) => route.fulfill({ json: { policies: [] } }));
  await page.route("**/api/skills", (route) => route.fulfill({ json: { skills: [] } }));
  await page.route("**/api/search-tools", (route) => route.fulfill({ json: { search_tools: [] } }));
});

async function expectDialogFits(page: Page, dialog: Locator, action: Locator) {
  const viewport = page.viewportSize()!;
  const box = (await dialog.boundingBox())!;
  const button = (await action.boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
  expect(box.y).toBeGreaterThanOrEqual(0);
  expect(box.y + box.height).toBeLessThanOrEqual(viewport.height);
  expect(button.y + button.height).toBeLessThanOrEqual(box.y + box.height);
  await expect.poll(() => dialog.evaluate((element) => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(0);
}

test("key search resets the page, and canceling deactivation or deletion sends no write", async ({ page }) => {
  let writes = 0;
  await page.route("**/api/keys**", (route) => {
    const params = new URL(route.request().url()).searchParams;
    if (route.request().method() !== "GET") {
      writes++;
      return route.fulfill({ json: {} });
    }
    if (params.get("search") === "missing") {
      expect(params.get("page")).toBe("1");
      return route.fulfill({ json: { keys: [], total_count: 0, total_pages: 0 } });
    }
    const key = params.get("page") === "2" ? { ...exampleKey, key_alias: "Another key", expires: "2000-01-01T00:00:00Z" } : exampleKey;
    return route.fulfill({ json: { keys: [key], total_count: 26, total_pages: 2 } });
  });
  await page.goto("/keys");
  const row = page.getByRole("row", { name: /Build key/ });
  await expect(row.getByRole("cell", { name: "Build team" })).toBeVisible();
  const cancel = async (button: Locator, text: string) => {
    const handled = page.waitForEvent("dialog").then(async (dialog) => {
      expect(dialog.message()).toContain(text);
      await dialog.dismiss();
    });
    await button.click();
    await handled;
  };
  await cancel(row.getByRole("button", { name: "Deactivate key" }), "until you reactivate it");
  await cancel(row.getByRole("button", { name: "Delete key" }), "permanently revokes access");
  expect(writes).toBe(0);
  await page.getByRole("button", { name: "Next" }).click();
  await expect(page.getByText("Page 2 of 2")).toBeVisible();
  await expect(page.getByRole("cell", { name: "Expired" })).toBeVisible();
  await page.getByRole("searchbox", { name: "Search keys" }).fill("missing");
  await expect(page.getByText("No keys match your search.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Next" })).toBeHidden();
});

test("key forms fit, restore focus on Escape, and show the generated value once", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const secret = "sk-example-fixture-key-for-layout-and-clipboard-testing-only";
  await page.route("**/api/keys**", (route) => {
    return route.fulfill({ json: route.request().method() === "POST" ? { key: secret } : { keys: [exampleKey], total_count: 1, total_pages: 1 } });
  });
  await page.goto("/keys");
  const create = page.getByRole("button", { name: "Create key" });
  await create.click();
  let dialog = page.getByRole("dialog", { name: "Create key" });
  await expect(dialog.getByLabel("Alias")).toBeFocused();
  await dialog.getByLabel("Restrict access by schedule").check();
  await dialog.getByLabel("Limit daily hours").check();
  await expectDialogFits(page, dialog, dialog.getByRole("button", { name: "Create key" }));
  await page.keyboard.press("Escape");
  await expect(create).toBeFocused();

  const clone = page.getByRole("button", { name: "Clone key" });
  await clone.click();
  dialog = page.getByRole("dialog", { name: "Clone key" });
  await expect(dialog.getByLabel("Alias")).toHaveValue("Build key copy");
  await dialog.getByRole("button", { name: "Clone key" }).click();
  const result = page.getByRole("dialog", { name: "Key created" });
  await expect(result.getByText("You can only view it once.", { exact: false })).toBeVisible();
  await expect(result.getByText(secret)).toBeVisible();
  const copy = result.getByRole("button", { name: "Copy key" });
  await expect(copy).toBeFocused();
  await copy.click();
  await expect(result.getByRole("button", { name: "Copied" })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(secret);
  await result.getByRole("button", { name: "Done" }).click();
  await expect(page.getByText(secret)).toBeHidden();
});

test("teams preserve saved rate and assignments and explain unavailable callback controls", async ({ page }) => {
  await page.route("**/api/capabilities", (route) => route.fulfill({ json: { huaweiCallback: "inactive" } }));
  let savedRate: number | undefined;
  await page.route(`**/api/teams/${exampleKey.team_id}`, (route) => {
    savedRate = route.request().postDataJSON().rpm_limit;
    return route.fulfill({ json: {} });
  });
  await page.goto("/teams");
  const edit = page.getByRole("button", { name: "Edit team" });
  await edit.click();
  const dialog = page.getByRole("dialog", { name: "Edit team" });
  await expect(dialog.getByText("require an active Huawei callback", { exact: false })).toBeVisible();
  await expect(dialog.getByLabel("Set token quota")).toBeDisabled();
  expect(await dialog.getByLabel("Max TPS").evaluate((input: HTMLInputElement) => input.validity.valid)).toBe(true);
  const [searchCard, imageCard] = await dialog.locator(".callback-controls > fieldset").evaluateAll((cards) =>
    cards.map((card) => ({ x: card.getBoundingClientRect().x, y: card.getBoundingClientRect().y }))
  );
  if (page.viewportSize()!.width > 560) {
    expect(searchCard.y).toBe(imageCard.y);
    expect(searchCard.x).toBeLessThan(imageCard.x);
  } else {
    expect(searchCard.x).toBe(imageCard.x);
    expect(searchCard.y).toBeLessThan(imageCard.y);
  }
  const models = dialog.getByRole("group", { name: "Model access" });
  await models.getByRole("button", { name: "Select all" }).click();
  await expect(models.getByRole("checkbox", { name: exampleModel.model_name })).toBeChecked();
  await models.getByRole("button", { name: "Clear" }).click();
  await expect(models.getByRole("checkbox", { name: exampleModel.model_name })).not.toBeChecked();
  await expectDialogFits(page, dialog, dialog.getByRole("button", { name: "Save changes" }));
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(edit).toBeFocused();
  await edit.click();
  await dialog.getByRole("button", { name: "Save changes" }).click();
  await expect(dialog).toBeHidden();
  expect(savedRate).toBe(31);
});

test("models format prices and limits and identify the OpenRouter preset", async ({ page }) => {
  await page.route("**/api/models/sync", (route) => route.fulfill({ json: { models: 4, created: 0, updated: 1, deleted: 2 } }));
  await page.goto("/models");
  const row = page.getByRole("row", { name: /example-model/ });
  await expect(row.getByRole("cell", { name: "$0.30" })).toBeVisible();
  await expect(row.getByText("1M", { exact: true })).toHaveAttribute("title", "1,000,000 tokens");
  await expect(row.getByText(exampleModel.display_name)).toBeVisible();
  expect((await row.getByText(exampleModel.display_name).boundingBox())!.x).toBe((await row.getByText(exampleModel.model_name, { exact: true }).boundingBox())!.x);
  const add = page.getByRole("button", { name: "Add OpenRouter" });
  await add.click();
  const dialog = page.getByRole("dialog", { name: "Add OpenRouter model" });
  await expect(dialog.getByLabel("LiteLLM provider")).toHaveValue("openrouter");
  await dialog.getByLabel("Use pricing ranges").check();
  await dialog.getByRole("button", { name: "Add range" }).click();
  await expect(dialog.getByLabel("Range 3 from tokens")).toHaveValue("1000001");
  await expect(dialog.getByLabel("Range 3 to tokens")).toHaveValue("");
  await expectDialogFits(page, dialog, dialog.getByRole("button", { name: "Add OpenRouter model" }));
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(add).toBeFocused();
  page.once("dialog", (confirmation) => confirmation.accept());
  await page.getByRole("button", { name: "Sync catalog" }).click();
  await expect(page.getByRole("status")).toContainText("4 in catalog, 0 added, 1 updated, 2 removed.");
});

test("assignment data loads before edits can replace existing assignments", async ({ page }) => {
  const policy = { id: "fixture-policy", name: "Redact fixture IDs", assignments: [{ target_type: "key", target_id: exampleKey.token }] };
  let releasePolicies!: () => void;
  const awaitPolicies = new Promise<void>((resolve) => { releasePolicies = resolve; });
  await page.route("**/api/prompt-policies", async (route) => {
    await awaitPolicies;
    await route.fulfill({ json: { policies: [policy] } });
  });
  await page.route("**/api/keys?**", (route) => route.fulfill({ json: { keys: [exampleKey] } }));
  let savedPolicies: string[] | undefined;
  await page.route(`**/api/keys/${exampleKey.token}`, (route) => {
    savedPolicies = route.request().postDataJSON().prompt_policy_ids;
    return route.fulfill({ json: {} });
  });

  await page.goto("/keys");
  const edit = page.getByRole("button", { name: "Edit key" });
  try {
    await expect(edit).toBeDisabled();
  } finally {
    releasePolicies();
  }
  await edit.click();
  const dialog = page.getByRole("dialog", { name: "Edit key" });
  await expect(dialog.getByRole("checkbox", { name: policy.name })).toBeChecked();
  await dialog.getByRole("button", { name: "Save changes" }).click();
  await expect(dialog).toBeHidden();
  expect(savedPolicies).toEqual([policy.id]);
});
